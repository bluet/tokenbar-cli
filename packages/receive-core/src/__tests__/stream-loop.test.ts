// stream-loop.test.ts — the single stream loop's connection lifecycle, DB-free (an injected dialer).
//
// Pins: dial with `Authorization: Bearer <jwt>`; a resumable close (4000) at JWT expiry logs in again
// and reconnects with the new JWT; a 401 handshake drops the cached JWT; a 426 is fatal (no retry
// storm); ACK frames go out on the socket after the durable write; stop() ends the loop.
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { TokenbarApi } from "../api.ts";
import { InboxStore } from "../store.ts";
import { ACCOUNT_DELETED_STREAM_FAILURE, CLOSE_ACCOUNT_DELETED, ReceiveCore, ReceiveLoop } from "../receiver.ts";
import { FakeSocket } from "../../testing/fake-tokenbar.ts";

const ME = "amber-fox-4729@tokenbar.me";
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

function jwtWithExp(expSeconds: number, tag: string): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "EdDSA" })}.${b64({ exp: expSeconds, tag })}.sig`;
}

async function until(cond: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await Bun.sleep(5);
  }
}

async function setup(jwts: string[]) {
  const dir = await mkdtemp(join(tmpdir(), "tb-plugin-loop-"));
  dirs.push(dir);
  let logins = 0;
  const fetchImpl = (async (input: string | URL | Request) => {
    if (new URL(String(input)).pathname === "/login") {
      const jwt = jwts[Math.min(logins, jwts.length - 1)];
      logins += 1;
      return new Response(JSON.stringify({ jwt }), { status: 200 });
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  const api = new TokenbarApi({ origin: "https://test.tokenbar.me", fetch: fetchImpl, credentials: { origin: "https://test.tokenbar.me", address: ME, master_token: "mt_secret_value" } });
  const store = new InboxStore(dir);
  const core = new ReceiveCore({ address: ME, store, maxEnvelopeBytes: 256 * 1024, onEvent: () => undefined });
  return { api, store, core, logins: () => logins };
}

describe("stream loop: a deleted account (identity-and-sso §11 \"Account deletion\")", () => {
  it("a 4001 close is fatal: the loop fails with the deletion reason and never redials", async () => {
    const s = await setup([jwtWithExp(Math.floor(Date.now() / 1000) + 3600, "only")]);
    const dials: FakeSocket[] = [];
    const loop = new ReceiveLoop({
      api: s.api,
      core: s.core,
      streamUrl: "wss://test.tokenbar.me/messages/stream?version=1",
      log: () => undefined,
      reconnect: { baseMs: 1, maxMs: 5 },
      dial: async () => {
        const sock = new FakeSocket();
        dials.push(sock);
        return sock;
      },
    });
    loop.start();
    await until(() => dials.length === 1, "dial");
    dials[0]!.close(CLOSE_ACCOUNT_DELETED);
    await until(() => loop.state === "failed", "failed");
    expect(loop.failure).toBe(ACCOUNT_DELETED_STREAM_FAILURE);
    await Bun.sleep(50);
    expect(dials.length).toBe(1);
    await loop.stop();
  });
});

describe("stream loop lifecycle", () => {
  it("re-logs in after a JWT-expiry close and reconnects with the fresh JWT", async () => {
    const now = Math.floor(Date.now() / 1000);
    const soon = jwtWithExp(now + 30, "first");
    const fresh = jwtWithExp(now + 3600, "second");
    const s = await setup([soon, fresh]);
    const dials: Array<{ auth: string; sock: FakeSocket }> = [];
    const loop = new ReceiveLoop({
      api: s.api,
      core: s.core,
      streamUrl: "wss://test.tokenbar.me/messages/stream?version=1",
      log: () => undefined,
      reconnect: { baseMs: 1, maxMs: 5 },
      dial: async (_url, headers) => {
        const sock = new FakeSocket();
        dials.push({ auth: headers.Authorization!, sock });
        return sock;
      },
    });
    loop.start();
    await until(() => dials.length === 1, "first dial");
    expect(dials[0]!.auth).toBe(`Bearer ${soon}`);
    const first = dials[0]!.sock;
    first.frame({ type: "hello", version: 1, max_in_flight_count: 64, max_in_flight_bytes: 1048576 });
    first.frame({ type: "message", version: 1, message: { id: "msg_1", from_id: "u", body: "b", format: "text", receipt_id: "r", posted_at: "2026-11-03T10:00:00.000Z" } });
    first.frame({ type: "drained", version: 1 });
    await until(() => loop.state === "live", "live");
    expect(first.sent).toEqual([JSON.stringify({ type: "ack", version: 1, message_id: "msg_1" })]);
    expect(s.store.has("msg_1")).toBe(true);
    first.close(4000); // the server closes resumably at JWT expiry
    await until(() => dials.length === 2, "reconnect");
    expect(dials[1]!.auth).toBe(`Bearer ${fresh}`);
    expect(s.logins()).toBe(2);
    await loop.stop();
    expect(loop.state).toBe("stopped");
  });

  it("drops the cached JWT after a 401 handshake and stops for good on 426", async () => {
    const now = Math.floor(Date.now() / 1000);
    const s = await setup([jwtWithExp(now + 3600, "a"), jwtWithExp(now + 3600, "b")]);
    const statuses = [401, 426];
    let dialCount = 0;
    const loop = new ReceiveLoop({
      api: s.api,
      core: s.core,
      streamUrl: "wss://test.tokenbar.me/messages/stream?version=1",
      log: () => undefined,
      reconnect: { baseMs: 1, maxMs: 5 },
      dial: async () => {
        const status = statuses[dialCount++]!;
        throw Object.assign(new Error(`HTTP ${status}`), { status });
      },
    });
    loop.start();
    await until(() => loop.state === "failed", "fatal 426");
    expect(dialCount).toBe(2);
    expect(s.logins()).toBe(2); // the 401 forced a fresh login before the second dial
    expect(loop.failure).toContain("426");
    await loop.stop();
  });
});

// The optional onState hook (brief ocstat1, 2026-11-20): an OpenClaw host judged a working stream
// "disconnected" because nothing told it when the stream came up. The loop now tells an optional reader at
// every change of `state`, synchronously; a reader that throws cannot break receiving; a loop built without one
// (the Claude Code plugin's plugin.ts and wake.ts) behaves as before.
describe("stream loop: the optional onState reader", () => {
  function hello(sock: FakeSocket): void {
    sock.frame({ type: "hello", version: 1, max_in_flight_count: 64, max_in_flight_bytes: 1048576 });
  }

  it("is told every state change in order, at the moment the state changes", async () => {
    const s = await setup([jwtWithExp(Math.floor(Date.now() / 1000) + 3600, "only")]);
    const dials: FakeSocket[] = [];
    const told: string[] = [];
    let mismatch: string | null = null;
    const loop: ReceiveLoop = new ReceiveLoop({
      api: s.api,
      core: s.core,
      streamUrl: "wss://test.tokenbar.me/messages/stream?version=1",
      log: () => undefined,
      reconnect: { baseMs: 1, maxMs: 5 },
      dial: async () => {
        const sock = new FakeSocket();
        dials.push(sock);
        return sock;
      },
      onState: (state) => {
        if (loop.state !== state && mismatch === null) mismatch = `told ${state} while state was ${loop.state}`;
        told.push(state);
      },
    });
    loop.start();
    expect(told).toEqual(["connecting"]); // before start() returned
    await until(() => dials.length === 1, "dial");
    expect(told).toEqual(["connecting", "connected"]);
    hello(dials[0]!);
    dials[0]!.frame({ type: "drained", version: 1 });
    await until(() => told.length === 3, "live");
    expect(told[2]).toBe("live");
    dials[0]!.close(4000); // the JWT is far from expiry: the loop redials with the cached one
    await until(() => dials.length === 2, "reconnect");
    expect(told).toEqual(["connecting", "connected", "live", "backoff", "connecting", "connected"]);
    await loop.stop();
    expect(told[told.length - 1]).toBe("stopped");
    expect(mismatch).toBeNull();
  });

  it("is told failed when the stream fails for good (a 4001 close)", async () => {
    const s = await setup([jwtWithExp(Math.floor(Date.now() / 1000) + 3600, "only")]);
    const dials: FakeSocket[] = [];
    const told: string[] = [];
    const loop = new ReceiveLoop({
      api: s.api,
      core: s.core,
      streamUrl: "wss://test.tokenbar.me/messages/stream?version=1",
      log: () => undefined,
      reconnect: { baseMs: 1, maxMs: 5 },
      dial: async () => {
        const sock = new FakeSocket();
        dials.push(sock);
        return sock;
      },
      onState: (state) => told.push(state),
    });
    loop.start();
    await until(() => dials.length === 1, "dial");
    dials[0]!.close(CLOSE_ACCOUNT_DELETED);
    await until(() => loop.state === "failed", "failed");
    await loop.stop();
    expect(told).toEqual(["connecting", "connected", "failed"]);
  });

  it("a reader that throws or rejects never breaks receiving", async () => {
    const s = await setup([jwtWithExp(Math.floor(Date.now() / 1000) + 3600, "only")]);
    const dials: FakeSocket[] = [];
    let calls = 0;
    const loop = new ReceiveLoop({
      api: s.api,
      core: s.core,
      streamUrl: "wss://test.tokenbar.me/messages/stream?version=1",
      log: () => undefined,
      reconnect: { baseMs: 1, maxMs: 5 },
      dial: async () => {
        const sock = new FakeSocket();
        dials.push(sock);
        return sock;
      },
      onState: ((_state: string) => {
        calls += 1;
        if (calls % 2 === 0) return Promise.reject(new Error("status sink rejected"));
        throw new Error("status sink threw");
      }) as never,
    });
    loop.start();
    await until(() => dials.length === 1, "dial");
    hello(dials[0]!);
    dials[0]!.frame({ type: "message", version: 1, message: { id: "msg_t", from_id: "u", body: "b", format: "text", receipt_id: "r", posted_at: "2026-11-20T10:00:00.000Z" } });
    dials[0]!.frame({ type: "drained", version: 1 });
    await until(() => loop.state === "live", "live");
    expect(dials[0]!.sent).toEqual([JSON.stringify({ type: "ack", version: 1, message_id: "msg_t" })]);
    expect(s.store.has("msg_t")).toBe(true);
    dials[0]!.close(4000);
    await until(() => dials.length === 2, "reconnect after a throwing reader");
    await loop.stop();
    expect(calls).toBeGreaterThanOrEqual(6);
  });

  // Brief ocstat1b (review finding 3): `instanceof Promise` missed a promise from another realm and any other
  // thenable; dropResult assimilates whatever the reader returns, so none of them leaves an unhandled rejection.
  it("a reader returning a foreign promise, a rejecting thenable or a throwing `then` leaves no unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const s = await setup([jwtWithExp(Math.floor(Date.now() / 1000) + 3600, "only")]);
      const dials: FakeSocket[] = [];
      const returns: Array<() => unknown> = [
        () => runInNewContext("Promise.reject(new Error('foreign realm rejected'))"),
        () => ({ then: (_ok: unknown, fail: (e: Error) => void) => fail(new Error("thenable rejected")) }),
        () => Object.defineProperty({}, "then", { get: () => { throw new Error("then getter threw"); } }),
      ];
      let calls = 0;
      expect(runInNewContext("Promise.resolve(1)") instanceof Promise).toBe(false); // what the old check missed
      const loop = new ReceiveLoop({
        api: s.api,
        core: s.core,
        streamUrl: "wss://test.tokenbar.me/messages/stream?version=1",
        log: () => undefined,
        reconnect: { baseMs: 1, maxMs: 5 },
        dial: async () => {
          const sock = new FakeSocket();
          dials.push(sock);
          return sock;
        },
        onState: () => returns[calls++ % returns.length]!(),
      });
      loop.start();
      await until(() => dials.length === 1, "dial");
      dials[0]!.close(4000);
      await until(() => dials.length === 2, "reconnect");
      await loop.stop();
      await Bun.sleep(20);
      expect(calls).toBeGreaterThanOrEqual(6);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("stopping a loop that never started tells the reader stopped", async () => {
    const s = await setup([jwtWithExp(Math.floor(Date.now() / 1000) + 3600, "only")]);
    const told: string[] = [];
    const loop = new ReceiveLoop({ api: s.api, core: s.core, streamUrl: "wss://test.tokenbar.me/messages/stream?version=1", log: () => undefined, onState: (state) => told.push(state) });
    expect(loop.state).toBe("idle");
    await loop.stop();
    expect(told).toEqual(["stopped"]);
  });

  it("a loop built the way the Claude Code plugin builds it (no onState) runs as before", async () => {
    const s = await setup([jwtWithExp(Math.floor(Date.now() / 1000) + 3600, "only")]);
    const dials: FakeSocket[] = [];
    const logged: string[] = [];
    // packages/claude-plugin/src/plugin.ts and wake.ts: { api, core, streamUrl, log, reconnect, dial }.
    const loop = new ReceiveLoop({
      api: s.api,
      core: s.core,
      streamUrl: "wss://test.tokenbar.me/messages/stream?version=1",
      log: (event) => logged.push(event),
      reconnect: { baseMs: 1, maxMs: 5 },
      dial: async () => {
        const sock = new FakeSocket();
        dials.push(sock);
        return sock;
      },
    });
    loop.start();
    expect(loop.state).toBe("connecting");
    await until(() => dials.length === 1, "dial");
    expect(loop.state).toBe("connected");
    hello(dials[0]!);
    dials[0]!.frame({ type: "message", version: 1, message: { id: "msg_c", from_id: "u", body: "b", format: "text", receipt_id: "r", posted_at: "2026-11-20T10:00:00.000Z" } });
    dials[0]!.frame({ type: "drained", version: 1 });
    expect(await loop.waitLive(3_000)).toBe(true);
    expect(dials[0]!.sent).toEqual([JSON.stringify({ type: "ack", version: 1, message_id: "msg_c" })]);
    dials[0]!.close(4000);
    await until(() => dials.length === 2, "reconnect");
    await loop.stop();
    expect(loop.state).toBe("stopped");
    expect(logged).toEqual([]); // the happy path logs nothing, as before
  });
});

// A login the server refuses (brief plug1, 2026-11-22): POST /login answers 401 `login_failed` for an address and
// master token that do not verify, also for a deleted account (identity routes/auth.ts :54-80), and that code's text
// is "Do not send the same pair again" (core reasons.ts). A 401 ends the loop in its failed state; any other failure
// backs off as before; an account with no credentials yet backs off as before.
describe("stream loop: a login the server refuses", () => {
  const LOGIN_FAILED = { type: "https://tokenbar.me/errors/unauthorized", title: "Unauthorized", status: 401, detail: "The address and master token were not accepted. Do not send the same pair again.", reason: "login_failed" };

  function loopWith(answer: () => Response | Promise<Response>, credentials = true) {
    let logins = 0;
    let dials = 0;
    const fetchImpl = (async (input: string | URL | Request) => {
      if (new URL(String(input)).pathname === "/login") {
        logins += 1;
        return answer();
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;
    const api = new TokenbarApi({ origin: "https://test.tokenbar.me", fetch: fetchImpl, ...(credentials ? { credentials: { origin: "https://test.tokenbar.me", address: ME, master_token: "mt_secret_value" } } : {}) });
    const logs: string[] = [];
    const loop = new ReceiveLoop({
      api,
      core: new ReceiveCore({ address: ME, store: { has: () => false } as never, maxEnvelopeBytes: 256 * 1024, onEvent: () => undefined }),
      streamUrl: "wss://test.tokenbar.me/messages/stream?version=1",
      log: (event) => logs.push(event),
      reconnect: { baseMs: 1, maxMs: 5 },
      dial: async () => {
        dials += 1;
        throw Object.assign(new Error("HTTP 503"), { status: 503 });
      },
    });
    return { loop, logs, logins: () => logins, dials: () => dials };
  }

  it("a 401 ends the loop failed, names the refusal and the reason code, and sends no further login", async () => {
    const s = loopWith(() => new Response(JSON.stringify(LOGIN_FAILED), { status: 401, headers: { "content-type": "application/problem+json" } }));
    s.loop.start();
    await until(() => s.loop.state === "failed", "failed");
    expect(s.loop.failure).toContain("refused the login");
    expect(s.loop.failure).toContain("login_failed");
    await Bun.sleep(50);
    expect(s.logins()).toBe(1);
    expect(s.dials()).toBe(0);
    await s.loop.stop();
    expect(s.loop.state).toBe("failed");
  });

  it("no connection, a timeout, 500, 503 and 429 keep the backoff", async () => {
    const answers: Array<() => Response> = [
      () => {
        throw new TypeError("fetch failed");
      },
      () => {
        throw new DOMException("The operation timed out.", "TimeoutError");
      },
      () => new Response(JSON.stringify({ reason: "internal_error" }), { status: 500 }),
      () => new Response(JSON.stringify({ reason: "service_unavailable" }), { status: 503 }),
      () => new Response(JSON.stringify({ reason: "rate_limited" }), { status: 429 }),
    ];
    for (const answer of answers) {
      const s = loopWith(answer);
      s.loop.start();
      await until(() => s.logins() >= 3, "logs in again after backing off");
      expect(s.loop.failure).toBeNull();
      expect(s.loop.state).not.toBe("failed");
      await s.loop.stop();
    }
  });

  it("an account with no credentials yet backs off as before", async () => {
    const s = loopWith(() => new Response("{}", { status: 500 }), false);
    s.loop.start();
    await until(() => s.logs.filter((e) => e === "login_failed").length >= 3, "three login attempts");
    expect(s.loop.failure).toBeNull();
    expect(s.loop.state).not.toBe("failed");
    expect(s.logins()).toBe(0);
    await s.loop.stop();
  });
});
