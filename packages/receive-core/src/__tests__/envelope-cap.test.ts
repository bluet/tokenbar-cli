// envelope-cap.test.ts — the default envelope cap admits the largest legal message, DB-free.
//
// An envelope `validateInbound` rejects is fatal to the stream loop and is replayed on every reconnect, so a
// cap below the largest legal message would halt an account's receiving for good. Pins: the largest legal
// message (64 KiB body of U+0001, communication-layer §10; 32-char sender local part, identity-and-sso §2) is
// larger than the old 256 KiB plugin cap, fits under DEFAULT_MAX_ENVELOPE_BYTES, and is stored and ACKed
// while the loop stays live. Step 4B adds the sender's
// metadata (at most 4096 bytes as JSON) and a 32-char inbound_tag: that frame fits every cap and window too.
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateInbound } from "../../index.ts";
import { TokenbarApi } from "../api.ts";
import { InboxStore } from "../store.ts";
import { DEFAULT_MAX_ENVELOPE_BYTES, ReceiveCore, ReceiveLoop } from "../receiver.ts";
import { MAX_MESSAGE_BYTES } from "../wsclient.ts";
import { FakeSocket, largestLegalMessage, messageFrame } from "../../testing/fake-tokenbar.ts";

const ME = "amber-fox-4729@tokenbar.me";
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function until(cond: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await Bun.sleep(5);
  }
}

/** The serialized message member, measured exactly as `validateInbound` measures it. */
function envelopeBytes(message: unknown): number {
  return new TextEncoder().encode(JSON.stringify(message)).byteLength;
}

describe("default envelope cap", () => {
  const frame = messageFrame(largestLegalMessage(), { withFrom: true });

  it("is above the largest legal message", () => {
    const bytes = envelopeBytes(frame.message);
    expect(bytes).toBeGreaterThan(64 * 1024 * 6); // every body byte escaped to 6
    expect(bytes).toBeGreaterThan(256 * 1024); // the old plugin cap rejected it
    expect(DEFAULT_MAX_ENVELOPE_BYTES).toBeGreaterThanOrEqual(bytes);
    expect(validateInbound(frame.message, ME, DEFAULT_MAX_ENVELOPE_BYTES).ok).toBe(true);
  });

  it("with the largest metadata (4096 bytes as JSON) and a 32-char inbound_tag it still fits every cap and the D45 window", () => {
    // The metadata limit is measured on the compact JSON in UTF-8, so its escapes are already counted: on the wire it
    // adds exactly its 4096 bytes plus the member name.
    const metadata = { k: "a".repeat(4096 - JSON.stringify({ k: "" }).length) };
    expect(new TextEncoder().encode(JSON.stringify(metadata)).byteLength).toBe(4096);
    const rich = { ...frame, message: { ...(frame.message as Record<string, unknown>), kind: "message", inbound_tag: "a".repeat(32), metadata } };
    const plainBytes = envelopeBytes(frame.message);
    const richBytes = envelopeBytes(rich.message);
    expect(richBytes - plainBytes).toBe(4096 + ',"metadata":'.length + ',"inbound_tag":""'.length + 32 + ',"kind":"message"'.length);
    expect(richBytes).toBeLessThan(400 * 1024);
    expect(richBytes).toBeLessThanOrEqual(DEFAULT_MAX_ENVELOPE_BYTES);
    expect(validateInbound(rich.message, ME, DEFAULT_MAX_ENVELOPE_BYTES).ok).toBe(true);
    // The whole WS text message: under the client's frame bound and the server's default in-flight byte window (the
    // hello the fake sends, 1 MiB), so one such message never blocks a window by itself.
    const wsBytes = new TextEncoder().encode(JSON.stringify(rich)).byteLength;
    expect(wsBytes).toBeLessThan(MAX_MESSAGE_BYTES);
    expect(wsBytes).toBeLessThan(1048576);
  });

  it("stores and ACKs the largest legal message over a live stream, and stays live", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tb-plugin-cap-"));
    dirs.push(dir);
    const fetchImpl = (async (input: string | URL | Request) =>
      new URL(String(input)).pathname === "/login"
        ? new Response(JSON.stringify({ jwt: "h.eyJleHAiOjQxMDI0NDQ4MDB9.s" }), { status: 200 })
        : new Response("{}", { status: 404 })) as typeof fetch;
    const api = new TokenbarApi({ origin: "https://test.tokenbar.me", fetch: fetchImpl, credentials: { origin: "https://test.tokenbar.me", address: ME, master_token: "mt_secret_value" } });
    const store = new InboxStore(dir);
    const core = new ReceiveCore({ address: ME, store, maxEnvelopeBytes: DEFAULT_MAX_ENVELOPE_BYTES, onEvent: () => undefined });
    const socks: FakeSocket[] = [];
    const loop = new ReceiveLoop({
      api,
      core,
      streamUrl: "wss://test.tokenbar.me/messages/stream?version=1",
      log: () => undefined,
      reconnect: { baseMs: 1, maxMs: 5 },
      dial: async () => {
        const s = new FakeSocket();
        socks.push(s);
        return s;
      },
    });
    loop.start();
    await until(() => socks.length === 1, "dial");
    const sock = socks[0]!;
    sock.frame({ type: "hello", version: 1, max_in_flight_count: 64, max_in_flight_bytes: 1048576 });
    sock.frame(frame);
    sock.frame({ type: "drained", version: 1 });
    await until(() => loop.state === "live" || loop.state === "failed", "live or failed");
    expect(loop.failure).toBeNull();
    expect(loop.state).toBe("live");
    const id = largestLegalMessage().id;
    expect(sock.sent).toEqual([JSON.stringify({ type: "ack", version: 1, message_id: id })]);
    expect(store.get(id)?.body).toBe(largestLegalMessage().body);
    expect(socks).toHaveLength(1); // never closed and redialed
    await loop.stop();
  });
});
