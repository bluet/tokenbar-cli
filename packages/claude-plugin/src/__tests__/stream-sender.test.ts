// stream-sender.test.ts — who wrote a stream message, DB-free (fake API + fake stream).
//
// Since 2026-11-06 a WS `message` frame carries the sender address as `from` (steering "Founder
// decisions — 2026-11-06"). Pins: a frame with `from` is attributed with NO GET /messages call (that read
// acknowledges messages, llms.txt §3); a frame without it (an older server) still resolves through the
// one-read fallback; the largest legal message (64 KiB of control characters, ~384 KiB serialized) is stored
// and ACKed, and the stream stays live (an envelope over the cap would stop receiving for good).
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eventsPath } from "../events.ts";
import { createPlugin } from "../plugin.ts";
import type { StreamSocket } from "@tokenbar/receive-core";
import { largestLegalMessage, messageFrame } from "@tokenbar/receive-core/testing/fake-tokenbar.ts";

const ME = "amber-fox-4729@tokenbar.me";
const PEER = "bold-eagle-7@tokenbar.me";
const JWT = "eyJhbGciOiJFZERTQSJ9.eyJleHAiOjQxMDI0NDQ4MDB9.SIGNATURE_SECRET";
const POSTED = "2026-11-06T10:00:00.000Z";

const dirs: string[] = [];
const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(stops.splice(0).map((s) => s()));
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function until(cond: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await Bun.sleep(5);
  }
}

class FakeSocket implements StreamSocket {
  onMessage: (text: string) => void = () => undefined;
  onClose: (code: number) => void = () => undefined;
  readonly sent: string[] = [];
  send(text: string): void {
    this.sent.push(text);
  }
  close(code = 1000): void {
    queueMicrotask(() => this.onClose(code));
  }
  frame(f: unknown): void {
    this.onMessage(JSON.stringify(f));
  }
}

/** Start the plugin (wake=monitor), push one message frame, return the API calls and the monitor event. */
async function receive(message: Record<string, unknown>): Promise<{ inboxReads: number; event: Record<string, unknown>; stream: string; sent: string[] }> {
  const dir = await mkdtemp(join(tmpdir(), "tb-plugin-sender-"));
  dirs.push(dir);
  const creds = join(dir, "creds.json");
  await writeFile(creds, JSON.stringify({ origin: "https://test.tokenbar.me", address: ME, master_token: "mt_secret_value" }), { mode: 0o600 });
  let inboxReads = 0;
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
    if (path === "/login") return json({ jwt: JWT, jwt_expires_at: "2100-01-01T00:00:00Z" });
    if (path === "/me/communication-preferences") return json({ inbound_rules: [{ type: "allowlist", addresses: [PEER], on_miss: "hold" }] });
    if (path === "/messages" && (init?.method ?? "GET") === "GET") {
      inboxReads += 1;
      return json({ messages: [{ id: String(message.id), from: PEER, body: String(message.body), format: "text", posted_at: POSTED, receipt_id: "r" }] });
    }
    return new Response("{}", { status: 404 });
  }) as typeof fetch;
  const socks: FakeSocket[] = [];
  const plugin = await createPlugin({
    env: { CLAUDE_PLUGIN_DATA: dir, TOKENBAR_CREDENTIALS: creds },
    fetch: fakeFetch,
    log: () => undefined,
    reconnect: { baseMs: 1, maxMs: 5 },
    dial: async () => {
      const s = new FakeSocket();
      socks.push(s);
      return s;
    },
  });
  stops.push(() => plugin.stop());
  await plugin.start();
  await until(() => socks.length === 1, "dial");
  const sock = socks[0]!;
  sock.frame({ type: "hello", version: 1, max_in_flight_count: 64, max_in_flight_bytes: 1048576 });
  sock.frame({ type: "drained", version: 1 });
  await until(() => plugin.status().stream === "live", "live");
  sock.frame({ type: "message", version: 1, message });
  await until(() => sock.sent.length === 1, "message ACK");
  const file = eventsPath(join(dir, "creds.state"));
  let lines: string[] = [];
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    lines = (await readFile(file, "utf8").catch(() => "")).split("\n").filter(Boolean);
    if (lines.length > 0) break;
    await Bun.sleep(5);
  }
  return { inboxReads, event: JSON.parse(lines[0] ?? "{}") as Record<string, unknown>, stream: plugin.status().stream, sent: sock.sent };
}

const base = { id: "msg_s1", from_id: "u_peer", body: "STREAM-BODY", format: "text", receipt_id: "r", posted_at: POSTED };

describe("stream sender attribution", () => {
  it("a frame with `from` is attributed with no GET /messages call", async () => {
    const r = await receive({ ...base, from: PEER });
    expect(r.inboxReads).toBe(0);
    expect(r.event).toMatchObject({ kind: "message", id: "msg_s1", from: PEER });
  });

  it("a frame without `from` (an older server) still resolves through the GET /messages fallback", async () => {
    const r = await receive(base);
    expect(r.inboxReads).toBe(1);
    expect(r.event).toMatchObject({ kind: "message", id: "msg_s1", from: PEER });
  });

  it("the largest legal message is stored and ACKed, and the stream stays live", async () => {
    const big = largestLegalMessage();
    const r = await receive(messageFrame(big, { withFrom: true }).message as Record<string, unknown>);
    expect(r.sent).toEqual([JSON.stringify({ type: "ack", version: 1, message_id: big.id })]);
    expect(r.stream).toBe("live");
    expect(r.event).toMatchObject({ kind: "message", id: big.id, from: big.from });
  });
});
