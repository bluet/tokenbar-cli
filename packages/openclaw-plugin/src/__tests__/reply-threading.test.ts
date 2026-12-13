// reply-threading.test.ts — a reply joins the thread of the message it answers (communication-layer §9 "Threads"),
// against the loopback Tokenbar fake and fake-host.ts. Hermes adapter.py send() does the same (parity).
//
// Pins: a turn's reply goes out with reply_to = the turn's message id (a msg_ id of the server's shape only) under the
// key reply:<id>:<index>; a host message-tool send from the session a peer's latest turn was routed to answers that
// turn's message, a send from any other session carries none; when the pair shares no such message (the uniform 400,
// nothing sent) the reply goes once more, unthreaded, under a key of its own; when the key holds another body (409) the
// same body again without reply_to, under the same key, so the server replays its answer instead of sending twice; any
// other refusal is reported as it is, never resent.

import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveCredentials, UNKNOWN_THREAD_DETAIL, type TokenbarApi } from "@tokenbar/receive-core";
import { inboxItem, startFakeTokenbar, type FakeTokenbar } from "@tokenbar/receive-core/testing/fake-tokenbar.ts";
import { AccountRuntime } from "../account.ts";
import { createTokenbarChannel } from "../channel.ts";
import { resolveTokenbarAccount } from "../config.ts";
import { MAX_BODY_BYTES, sendDirect } from "../outbound.ts";
import { registerAccount, unregisterAccount } from "../runtime.ts";
import { createFakeHost, type FakeHost } from "./fake-host.ts";

const ME = "amber-fox-4729@tokenbar.me";
const PEER = "bold-eagle-7@tokenbar.me";
const MT = "mt_reply_threading_secret";
const PEER_KEY = `agent:main:tokenbar:default:direct:${PEER}`;
const MAIN_KEY = "agent:main:main";
const ID_1 = `msg_${"A".repeat(24)}`;
const ID_2 = `msg_${"B".repeat(24)}`;
const THD = `thd_${"T".repeat(24)}`;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function until(cond: () => boolean, what: string, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await Bun.sleep(5);
  }
}

async function setup(): Promise<{ server: FakeTokenbar; host: FakeHost; rt: AccountRuntime; events: string[] }> {
  const dir = await mkdtemp(join(tmpdir(), "tb-openclaw-reply-thread-"));
  const server = startFakeTokenbar({ address: ME, masterToken: MT });
  server.rules = [{ type: "allowlist", addresses: [PEER], on_miss: "hold" }];
  const credentialsPath = join(dir, "credentials.json");
  saveCredentials(credentialsPath, { origin: server.origin, address: ME, master_token: MT });
  const cfg = { channels: { tokenbar: { credentialsPath } }, messages: { inbound: { debounceMs: 0 } } };
  const host = createFakeHost(cfg);
  const events: string[] = [];
  const rt = new AccountRuntime({
    account: resolveTokenbarAccount(cfg as never),
    credentialsPath,
    host: host.host,
    config: () => host.cfg as never,
    logSink: (line) => events.push(String(JSON.parse(line).event ?? "")),
    reconnect: { baseMs: 10, maxMs: 50 },
  });
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  cleanups.push(() => server.stop());
  cleanups.push(() => rt.stop());
  await rt.start();
  await until(() => server.streamsOpened() === 1, "dialed");
  return { server, host, rt, events };
}

/** One message from PEER with id `id`, handed off as one turn whose agent replies `replies`. */
async function turn(s: { server: FakeTokenbar; host: FakeHost }, id: string, replies: string[] = []) {
  s.host.replies = replies;
  const before = s.host.runs.length;
  s.server.deliver(inboxItem({ from: PEER, id, body: "Can you review this?" }), { withFrom: true });
  await until(() => s.host.runs.length > before && s.host.runs.at(-1)!.deliveries.length + s.host.runs.at(-1)!.deliveryErrors.length === replies.length, "turn delivered");
  return s.host.runs.at(-1)!;
}

const problem = (status: number, body: Record<string, unknown>) => () => Response.json({ status, ...body }, { status });

describe("a turn's reply answers the turn's message", () => {
  it("goes out with reply_to = the message id, under the key reply:<id>:<index>", async () => {
    const s = await setup();
    const run = await turn(s, ID_1, ["Looks good.", "[notice] merged"]);
    expect(run.deliveryErrors).toEqual([]);
    expect(s.server.posts.map((p) => [p.body, p.reply_to, p.kind])).toEqual([
      ["Looks good.", ID_1, null],
      ["merged", ID_1, "notice"],
    ]);
    expect(s.server.posts[0]!.idempotencyKey).toStartWith(`openclaw:reply:${ID_1}:0:`);
    expect(s.server.posts[1]!.idempotencyKey).toStartWith(`openclaw:reply:${ID_1}:1:`);
  });

  it("a message id not of the server's shape sends no reply_to (as before threads)", async () => {
    const s = await setup();
    await turn(s, "msg_short123", ["ok"]);
    expect(s.server.posts).toHaveLength(1);
    expect(s.server.posts[0]!.reply_to).toBeUndefined();
  });

  it("the pair shares no such message (uniform 400): sent once more, unthreaded, under a key of its own", async () => {
    const s = await setup();
    s.server.postAnswers.push(problem(400, { type: "validation_error", detail: UNKNOWN_THREAD_DETAIL }));
    const run = await turn(s, ID_1, ["Looks good."]);
    expect(run.deliveryErrors).toEqual([]);
    expect(run.deliveries).toMatchObject([{ visibleReplySent: true }]);
    const [first, second] = s.server.posts;
    expect(s.server.posts).toHaveLength(2);
    expect(first!.reply_to).toBe(ID_1);
    expect(second!.reply_to).toBeUndefined();
    expect(second!.body).toBe("Looks good.");
    expect(second!.idempotencyKey).toStartWith(`openclaw:reply:${ID_1}:0:unthreaded:`);
    expect(s.events).toContain("reply_thread_unknown");
  });

  it("the key holds another body (409): the same body without reply_to, under the same key (the server replays)", async () => {
    const s = await setup();
    s.server.postAnswers.push(problem(409, { type: "conflict", reason: "idempotency_key_conflict" }));
    const run = await turn(s, ID_1, ["Looks good."]);
    expect(run.deliveryErrors).toEqual([]);
    const [first, second] = s.server.posts;
    expect(s.server.posts).toHaveLength(2);
    expect(first!.reply_to).toBe(ID_1);
    expect(second!.reply_to).toBeUndefined();
    expect(second!.idempotencyKey).toBe(first!.idempotencyKey);
    expect(s.events).toContain("reply_key_conflict_unthreaded");
  });

  it("a 409 that names no reason is the key conflict too (replayed unthreaded, same key)", async () => {
    const s = await setup();
    s.server.postAnswers.push(() => Response.json({}, { status: 409 }));
    const run = await turn(s, ID_1, ["Looks good."]);
    expect(run.deliveryErrors).toEqual([]);
    expect(s.server.posts).toHaveLength(2);
    expect(s.server.posts[1]!.reply_to).toBeUndefined();
    expect(s.server.posts[1]!.idempotencyKey).toBe(s.server.posts[0]!.idempotencyKey);
  });

  it("a 409 with another reason is the server's refusal: reported as it is, never replayed", async () => {
    const s = await setup();
    s.server.postAnswers.push(problem(409, { type: "conflict", reason: "conflict" }));
    const run = await turn(s, ID_1, ["Looks good."]);
    expect(run.deliveryErrors).toHaveLength(1);
    expect(run.deliveryErrors[0]).toContain("refused by");
    expect(s.server.posts).toHaveLength(1);
    expect(s.events).not.toContain("reply_key_conflict_unthreaded");
  });

  it("the 409 replay of a split reply keeps sendDirect's continuation: later pieces carry the replayed thread_id", async () => {
    const s = await setup();
    s.server.postAnswers.push(problem(409, { type: "conflict", reason: "idempotency_key_conflict" }));
    s.server.postAnswers.push(() => Response.json({ message_id: `msg_${"C".repeat(24)}`, thread_id: THD }, { status: 202 }));
    const long = "y".repeat(MAX_BODY_BYTES + 10);
    const run = await turn(s, ID_1, [long]);
    expect(run.deliveryErrors).toEqual([]);
    expect(s.server.posts.map((p) => [p.reply_to, p.thread_id])).toEqual([
      [ID_1, undefined], // conflict
      [undefined, undefined], // first piece replayed unthreaded
      [undefined, THD], // the second piece continues the thread the replay named, as its first attempt did
    ]);
  });

  it("any other refusal is reported as it is and never resent", async () => {
    const s = await setup();
    s.server.postAnswers.push(problem(403, { type: "forbidden", reason: "blocked" }));
    const run = await turn(s, ID_1, ["Looks good."]);
    expect(run.deliveryErrors).toHaveLength(1);
    expect(run.deliveryErrors[0]).toContain("refused by");
    expect(s.server.posts).toHaveLength(1);
  });
});

describe("a host message-tool send inside the peer's conversation answers its latest turn", () => {
  it("from the session the turn was routed to: reply_to = that turn's message, then the newer one", async () => {
    const s = await setup();
    registerAccount("default", s.rt);
    cleanups.push(() => unregisterAccount("default", s.rt));
    const ch = createTokenbarChannel();
    const send = (text: string, sessionKey?: string) =>
      ch.outbound!.sendText!({ cfg: s.host.cfg, to: `tokenbar:${PEER}`, text, accountId: "default", ...(sessionKey !== undefined ? { sessionKey } : {}) } as never);
    await send("before any turn", PEER_KEY);
    await turn(s, ID_1);
    await send("in the conversation", PEER_KEY);
    await send("from the main session", MAIN_KEY);
    await send("no session named");
    await turn(s, ID_2);
    await send("after the newer message", PEER_KEY.toUpperCase());
    expect(s.server.posts.map((p) => [p.body, p.reply_to])).toEqual([
      ["before any turn", undefined],
      ["in the conversation", ID_1],
      ["from the main session", undefined],
      ["no session named", undefined],
      ["after the newer message", ID_2],
    ]);
  });
});

describe("reply parents: pinned per queued delivery, cleared by a notice or an unthreadable id", () => {
  function sender(s: { rt: AccountRuntime; host: FakeHost }) {
    registerAccount("default", s.rt);
    cleanups.push(() => unregisterAccount("default", s.rt));
    const ch = createTokenbarChannel();
    return (text: string, deliveryQueueId?: string) =>
      ch.outbound!.sendText!({ cfg: s.host.cfg, to: `tokenbar:${PEER}`, text, accountId: "default", sessionKey: PEER_KEY, ...(deliveryQueueId !== undefined ? { deliveryQueueId } : {}) } as never);
  }

  it("a retry of the same queued delivery reuses its first attempt's reply_to after a newer message arrives", async () => {
    const s = await setup();
    const send = sender(s);
    await turn(s, ID_1);
    s.server.postAnswers.push(problem(503, { type: "service_unavailable", reason: "service_unavailable" }));
    await expect(send("queued answer", "q1")).rejects.toThrow();
    await turn(s, ID_2); // a newer message from the peer, before the retry
    await send("queued answer", "q1"); // the host's retry of the same delivery
    await send("fresh answer", "q2");
    expect(s.server.posts.map((p) => [p.body, p.reply_to])).toEqual([
      ["queued answer", ID_1],
      ["queued answer", ID_1],
      ["fresh answer", ID_2],
    ]);
  });

  it("a delivery first sent with no parent stays without one on retry", async () => {
    const s = await setup();
    const send = sender(s);
    await send("before any turn", "q0");
    await turn(s, ID_1);
    await send("before any turn", "q0");
    expect(s.server.posts.map((p) => p.reply_to)).toEqual([undefined, undefined]);
  });

  it("a notice turn or a message id of another shape clears the peer's earlier parent", async () => {
    const s = await setup();
    const send = sender(s);
    await turn(s, ID_1);
    const before = s.host.runs.length;
    s.server.deliver(inboxItem({ from: PEER, id: "msg_short123", body: "hi" }), { withFrom: true });
    await until(() => s.host.runs.length > before, "second turn");
    await send("after an unthreadable id");
    await turn(s, ID_2);
    s.server.deliver({ ...inboxItem({ from: PEER, id: `msg_${"N".repeat(24)}`, body: "fyi" }), kind: "notice" } as never, { withFrom: true });
    await until(() => s.events.includes("notice_reply_suppressed") || s.host.runs.length >= before + 3, "notice turn", 2_000).catch(() => undefined);
    await Bun.sleep(50);
    await send("after a notice");
    expect(s.server.posts.map((p) => [p.body, p.reply_to])).toEqual([
      ["after an unthreadable id", undefined],
      ["after a notice", undefined],
    ]);
  });
});

describe("sendDirect continueThread: false (the 409 resend)", () => {
  it("later pieces carry no thread_id even when the first answer names one; by default they continue it", async () => {
    const posts: any[] = [];
    const api = {
      call: async (_m: string, _p: string, opts: { body: any }) => {
        posts.push(opts.body);
        return { status: 202, body: { message_id: `msg_${String(posts.length).padStart(24, "0")}`, thread_id: THD }, headers: new Headers() };
      },
    } as unknown as TokenbarApi;
    const long = "x".repeat(MAX_BODY_BYTES + 10);
    await sendDirect(api, PEER, long, { key: "k", continueThread: false });
    expect(posts.map((b) => b.thread_id)).toEqual([undefined, undefined]);
    posts.length = 0;
    await sendDirect(api, PEER, long, { key: "k" });
    expect(posts.map((b) => b.thread_id)).toEqual([undefined, THD]);
  });
});
