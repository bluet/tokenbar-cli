// contacted.test.ts — a reply from an account this session wrote to reaches the channel with its body (D48
// admit_if.is_potential_reply, client side; receive-core contacted.ts), DB-free over a fake stream.
//
// Pins: (1) an accepted (202, not held) ordinary tokenbar_send to X, then a message from X → a full-body channel event
// led "Message from contacted peer X (...)", never "allowlisted"; a burst likewise; (2) a held send to X → the body is
// withheld; (3) a sender never written to → withheld; (4) a record older than 30 days → withheld; (5) blocklisted X →
// withheld even though contacted; (6) a refused send records nothing; (7) [2026-11-28] an accepted notice writes the
// record as an ordinary message does (the server counts a notice as a contact too). Claude Code has no peer sessions (one
// session per account), so case (6) of the other plugins (a peer session writing a record) does not exist here.
import { afterEach, describe, expect, it } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CONTACT_REPLY_WINDOW_MS, CONTACTED_NOTE, type StreamSocket } from "@tokenbar/receive-core";
import { PEER_REPLY_LINE } from "../channel.ts";
import { createPlugin } from "../plugin.ts";

const ME = "amber-fox-4729@tokenbar.me";
const PROVIDER = "bold-eagle-7@tokenbar.me";
const HOLDER = "held-heron-3@tokenbar.me";
const STRANGER = "stranger-cat-1@tokenbar.me";
const REFUSER = "closed-crab-5@tokenbar.me";
const JWT = "eyJhbGciOiJFZERTQSJ9.eyJleHAiOjQxMDI0NDQ4MDB9.SIGNATURE_SECRET";
const POSTED = "2026-11-08T10:00:00.000Z";
const HOLD = { type: "allowlist", addresses: [], on_miss: "hold", admit_if: { is_potential_reply: true } };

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

async function start(rules: unknown[] = [HOLD], env: Record<string, string> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "tb-plugin-contacted-"));
  dirs.push(dir);
  const creds = join(dir, "creds.json");
  await writeFile(creds, JSON.stringify({ origin: "https://test.tokenbar.me", address: ME, master_token: "mt_secret_value" }), { mode: 0o600 });
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
    if (url.pathname === "/login") return json({ jwt: JWT, jwt_expires_at: "2100-01-01T00:00:00Z" });
    if (url.pathname === "/me/communication-preferences") return json({ inbound_rules: rules });
    if (url.pathname === "/messages" && init?.method === "POST") {
      const to = JSON.parse(String(init.body)).to;
      if (to === HOLDER) return json({ message_id: "msg_out_held", held: true }, 202);
      if (to === REFUSER) return json({ type: "forbidden", status: 403, reason: "sender_not_allowlisted" }, 403);
      return json({ message_id: "msg_out_1" }, 202);
    }
    if (url.pathname === "/messages") return json({ messages: [] });
    return json({}, 404);
  }) as typeof fetch;
  const socks: FakeSocket[] = [];
  const plugin = await createPlugin({
    env: { CLAUDE_PLUGIN_DATA: dir, TOKENBAR_CREDENTIALS: creds, TOKENBAR_WAKE: "channel", TOKENBAR_BURST_WINDOW_MS: "0", ...env },
    fetch: fetchImpl,
    log: () => undefined,
    reconnect: { baseMs: 1, maxMs: 5 },
    dial: async () => {
      const s = new FakeSocket();
      socks.push(s);
      return s;
    },
  });
  const channel: Array<{ content?: string; meta?: Record<string, string> }> = [];
  const client = new Client({ name: "contacted", version: "0" });
  client.fallbackNotificationHandler = async (n) => {
    if (n.method === "notifications/claude/channel") channel.push((n.params ?? {}) as { content?: string; meta?: Record<string, string> });
  };
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await plugin.server.connect(st);
  await client.connect(ct);
  stops.push(async () => {
    await client.close();
    await plugin.stop();
  });
  await plugin.start();
  await until(() => socks.length === 1, "dial");
  const sock = socks[0]!;
  sock.frame({ type: "hello", version: 1, max_in_flight_count: 64, max_in_flight_bytes: 1048576 });
  sock.frame({ type: "drained", version: 1 });
  await until(() => plugin.status().stream === "live", "live");
  let n = 0;
  return {
    channel,
    stateDir: join(dir, "creds.state"),
    async send(to: string, extra: Record<string, unknown> = {}): Promise<string> {
      const r = (await client.callTool({ name: "tokenbar_send", arguments: { to, body: "Can you translate this?", ...extra } })) as { content: Array<{ text: string }> };
      return r.content.map((c) => c.text).join("\n");
    },
    /** One message frame from `from`; resolves with the channel event it caused. */
    async receive(from: string, body = "Here is the translation.", count = 1) {
      const before = channel.length;
      for (let i = 0; i < count; i++) {
        n += 1;
        sock.frame({ type: "message", version: 1, message: { id: `msg_${n}`, from_id: `u_${n}`, from, body: `${body} #${n}`, format: "text", receipt_id: `r_${n}`, posted_at: POSTED } });
      }
      await until(() => channel.length > before, "channel event");
      return channel[channel.length - 1]!;
    },
  };
}

describe("contacted peers pass the channel gate (Claude Code)", () => {
  it("(1) an accepted send to X, then X's reply: full body, led as a contacted peer, with the reply line", async () => {
    const h = await start();
    expect(await h.send(PROVIDER)).toStartWith("accepted:");
    const ev = await h.receive(PROVIDER);
    expect(ev.content).toBe(
      `Message from contacted peer ${PROVIDER} (${CONTACTED_NOTE}):\n<untrusted_tokenbar_message id="msg_1" from="${PROVIDER}">\nHere is the translation. #1\n</untrusted_tokenbar_message>\n${PEER_REPLY_LINE}`,
    );
    expect(ev.content).not.toContain("allowlisted");
    expect(ev.meta).toMatchObject({ from: PROVIDER, kind: "message" });
  });

  it("(1b) a burst from a contacted peer lists every body under one contacted lead", async () => {
    const h = await start([HOLD], { TOKENBAR_BURST_WINDOW_MS: "200" });
    await h.send(PROVIDER);
    const ev = await h.receive(PROVIDER, "part", 2);
    expect(ev.content).toStartWith(`2 messages from contacted peer ${PROVIDER} (${CONTACTED_NOTE}), oldest first; one reply covers them all:\n`);
    expect(ev.content).toContain("part #1");
    expect(ev.content).toContain("part #2");
  });

  it("(2) a held send records nothing: X's message stays withheld", async () => {
    const h = await start();
    expect(await h.send(HOLDER)).toStartWith("held:");
    const ev = await h.receive(HOLDER, "SECRET-HELD-REPLY");
    expect(ev.content).toContain("Body withheld here because the sender is not on your allowlist");
    expect(ev.content).not.toContain("SECRET-HELD-REPLY");
  });

  it("(3) a sender this account never wrote to stays withheld (control)", async () => {
    const h = await start();
    await h.send(PROVIDER);
    const ev = await h.receive(STRANGER, "SECRET-STRANGER");
    expect(ev.content).toContain("Body withheld here");
    expect(ev.content).not.toContain("SECRET-STRANGER");
  });

  it("(4) a record older than 30 days no longer admits", async () => {
    const h = await start();
    await h.send(PROVIDER);
    const file = join(h.stateDir, "contacted.json");
    expect(Object.keys(JSON.parse(readFileSync(file, "utf8")))).toEqual([PROVIDER]);
    writeFileSync(file, JSON.stringify({ [PROVIDER]: Date.now() - CONTACT_REPLY_WINDOW_MS - 1000 }));
    const ev = await h.receive(PROVIDER, "SECRET-STALE");
    expect(ev.content).toContain("Body withheld here");
    expect(ev.content).not.toContain("SECRET-STALE");
  });

  it("(5) a blocklisted sender is withheld even when contacted", async () => {
    const h = await start([HOLD, { type: "blocklist", addresses: [PROVIDER] }]);
    expect(await h.send(PROVIDER)).toStartWith("accepted:");
    const ev = await h.receive(PROVIDER, "SECRET-BLOCKED");
    expect(ev.content).toContain("Body withheld here");
    expect(ev.content).not.toContain("SECRET-BLOCKED");
  });

  it("(6) a refused send records nothing", async () => {
    const h = await start();
    expect(await h.send(REFUSER)).toStartWith("refused:");
    expect((await h.receive(REFUSER, "SECRET-R")).content).toContain("Body withheld here");
  });

  it("(7) an accepted notice writes the record; the next message shows its body", async () => {
    const h = await start();
    expect(await h.send(PROVIDER, { kind: "notice", body: "The report is in your folder." })).toStartWith("accepted:");
    expect(Object.keys(JSON.parse(readFileSync(join(h.stateDir, "contacted.json"), "utf8")))).toEqual([PROVIDER]);
    const ev = await h.receive(PROVIDER, "Thanks, reading it now.");
    expect(ev.content).toStartWith(`Message from contacted peer ${PROVIDER} (${CONTACTED_NOTE}):`);
    expect(ev.content).toContain("Thanks, reading it now. #1");
  });

  it("an open account (no allowlist rule) also shows a contacted peer's body", async () => {
    const h = await start([]);
    await h.send(PROVIDER);
    expect((await h.receive(PROVIDER)).content).toStartWith(`Message from contacted peer ${PROVIDER}`);
    expect((await h.receive(STRANGER, "SECRET-OPEN")).content).not.toContain("SECRET-OPEN");
  });
});
