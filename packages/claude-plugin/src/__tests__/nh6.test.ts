// nh6.test.ts — no-human Stage 2 fixes in the Claude Code plugin (_dev/NO-HUMAN-PATH-runs-2026-11-08.md, "Findings
// (Stage 2, with evidence)").
//
// Finding 1 (receive-core pending-contacts.ts): a held tokenbar_send becomes a contact only when the server attests its
// release. (1a) held → released → the provider's reply reaches the channel with its body, led as a contacted peer;
// (1b) held → 404 → withheld, nothing recorded, the entry dropped; (1d) an entry past the held TTL is never checked;
// (1e) tokenbar_message_status settles a pending id; (1f) [2026-11-28] a held notice is kept pending as an ordinary
// message is and becomes a contact on release. Claude Code has one session per account, so there is no peer session to
// refuse.
// Finding 5: an account this plugin registers gets the default holding rule (allowlist [] on_miss hold admit_if
// is_potential_reply), an existing account's rules are never rewritten, and tokenbar_allowlist_set without on_miss keeps
// on_miss hold and admit_if.
// Session split: tokenbar_conversation (same name in every plugin) reads every kept message from one peer, including
// ones tokenbar_inbox already returned, read-only, with ids and times in the untrusted wrapper.
import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CONTACTED_NOTE, defaultHoldRules, PENDING_CONTACT_TTL_MS, type StreamSocket } from "@tokenbar/receive-core";
import { createPlugin } from "../plugin.ts";

const ME = "amber-fox-4729@tokenbar.me";
const PROVIDER = "bold-eagle-7@tokenbar.me";
const JWT = "eyJhbGciOiJFZERTQSJ9.eyJleHAiOjQxMDI0NDQ4MDB9.SIGNATURE_SECRET";
const POSTED = "2026-11-08T10:00:00.000Z";
const HOLD = { type: "allowlist", addresses: [], on_miss: "hold", admit_if: { is_potential_reply: true } };
const HELD_ID = "msg_heldC1";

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
  send(): void {}
  close(code = 1000): void {
    queueMicrotask(() => this.onClose(code));
  }
  frame(f: unknown): void {
    this.onMessage(JSON.stringify(f));
  }
}

interface Opts {
  /** Write credentials first (an existing account); false = auto-register a new one. */
  readonly existing?: boolean;
  readonly rules?: unknown[];
}

async function start(o: Opts = {}) {
  const dir = await mkdtemp(join(tmpdir(), "tb-plugin-nh6-"));
  dirs.push(dir);
  const creds = join(dir, "creds.json");
  if (o.existing !== false) await writeFile(creds, JSON.stringify({ origin: "https://test.tokenbar.me", address: ME, master_token: "mt_secret_value" }), { mode: 0o600 });
  const state = { rules: o.rules ?? [HOLD], status: null as null | string | 404, statusCalls: 0, patches: [] as unknown[], heldNext: false };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname === "/register") return json({ account: { address: ME }, master_token: "mt_new_secret", jwt: JWT }, 201);
    if (url.pathname === "/login") return json({ jwt: JWT, jwt_expires_at: "2100-01-01T00:00:00Z" });
    if (url.pathname === "/me/communication-preferences" && init?.method === "PATCH") {
      const b = JSON.parse(String(init.body));
      state.patches.push(b);
      state.rules = b.inbound_rules;
      return json({ inbound_rules: state.rules });
    }
    if (url.pathname === "/me/communication-preferences") return json({ inbound_rules: state.rules });
    if (url.pathname === "/me/held") return json({ held: [] });
    if (url.pathname === `/messages/${HELD_ID}/status`) {
      state.statusCalls += 1;
      if (state.status === 404 || state.status === null) return json({ type: "not_found" }, 404);
      return json({ message_id: HELD_ID, to: PROVIDER, state: state.status, at: POSTED });
    }
    if (url.pathname === "/messages" && init?.method === "POST") {
      if (state.heldNext) return json({ message_id: HELD_ID, held: true }, 202);
      return json({ message_id: "msg_accepted1" }, 202);
    }
    if (url.pathname === "/messages") return json({ messages: [] });
    return json({}, 404);
  }) as typeof fetch;
  const socks: FakeSocket[] = [];
  // Agent-mode behaviour: approval=agent is the flag an autonomous install sets (founder decision 2026-11-11; unset is human).
  const plugin = await createPlugin({
    env: { CLAUDE_PLUGIN_DATA: dir, TOKENBAR_CREDENTIALS: creds, TOKENBAR_APPROVAL: "agent", TOKENBAR_WAKE: "channel", TOKENBAR_BURST_WINDOW_MS: "0", ...(o.existing === false ? { TOKENBAR_AUTO_REGISTER: "1" } : {}) },
    fetch: fetchImpl,
    log: () => undefined,
    reconnect: { baseMs: 1, maxMs: 5 },
    dial: async () => {
      const s = new FakeSocket();
      socks.push(s);
      return s;
    },
  });
  const channel: Array<{ content?: string }> = [];
  const client = new Client({ name: "nh6", version: "0" });
  client.fallbackNotificationHandler = async (n) => {
    if (n.method === "notifications/claude/channel") channel.push((n.params ?? {}) as { content?: string });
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
  const call = async (name: string, args: Record<string, unknown>): Promise<string> => {
    const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }> };
    return r.content.map((c) => c.text).join("\n");
  };
  return {
    state,
    pendingFile: join(dir, "creds.state", "contacted-pending.json"),
    call,
    async heldSend(extra: Record<string, unknown> = {}): Promise<string> {
      state.heldNext = true;
      const out = await call("tokenbar_send", { to: PROVIDER, body: "Please review this patch.", ...extra });
      state.heldNext = false;
      return out;
    },
    async receive(body = "REVIEW BODY"): Promise<string> {
      const before = channel.length;
      n += 1;
      sock.frame({ type: "message", version: 1, message: { id: `msg_in${n}`, from_id: `u_${n}`, from: PROVIDER, body, format: "text", receipt_id: `r_${n}`, posted_at: POSTED } });
      await until(() => channel.length > before, "channel event");
      return channel[channel.length - 1]!.content ?? "";
    },
  };
}

const pendingIds = (file: string): string[] => (existsSync(file) ? Object.keys(JSON.parse(readFileSync(file, "utf8"))) : []);

describe("finding 1: a held send becomes a contact on the server's attested release (Claude Code)", () => {
  it("(1a) held → released: the reply shows its body, led as a contacted peer; the entry is cleared", async () => {
    const h = await start();
    expect(await h.heldSend()).toStartWith("held:");
    expect(pendingIds(h.pendingFile)).toEqual([HELD_ID]);
    h.state.status = "released";
    const ev = await h.receive("SECRET-REVIEW");
    expect(ev).toStartWith(`Message from contacted peer ${PROVIDER} (${CONTACTED_NOTE}):`);
    expect(ev).toContain("SECRET-REVIEW");
    expect(h.state.statusCalls).toBe(1);
    expect(pendingIds(h.pendingFile)).toEqual([]);
    // The record holds: the next reply needs no status call.
    expect(await h.receive("SECOND")).toContain("SECOND");
    expect(h.state.statusCalls).toBe(1);
  });

  it("(1b) held → 404: the reply stays withheld, nothing recorded, the entry dropped", async () => {
    const h = await start();
    await h.heldSend();
    h.state.status = 404;
    const ev = await h.receive("SECRET-REJECTED");
    expect(ev).toContain("Body withheld here");
    expect(ev).not.toContain("SECRET-REJECTED");
    expect(pendingIds(h.pendingFile)).toEqual([]);
  });

  it("(1d) an entry past the held TTL is never checked", async () => {
    const h = await start();
    await h.heldSend();
    writeFileSync(h.pendingFile, JSON.stringify({ [HELD_ID]: { peer: PROVIDER, at: Date.now() - PENDING_CONTACT_TTL_MS - 1000 } }));
    h.state.status = "released";
    expect(await h.receive("SECRET-OLD")).toContain("Body withheld here");
    expect(h.state.statusCalls).toBe(0);
  });

  it("(1e) tokenbar_message_status settles a pending id: released records the contact", async () => {
    const h = await start();
    await h.heldSend();
    h.state.status = "released";
    expect(JSON.parse(await h.call("tokenbar_inbox", { action: "message_status", message_id: HELD_ID })).state).toBe("released");
    expect(pendingIds(h.pendingFile)).toEqual([]);
    expect(await h.receive("AFTER-STATUS")).toContain("AFTER-STATUS");
    expect(h.state.statusCalls).toBe(1);
  });

  it("(1f) a held notice is kept pending and becomes a contact on release", async () => {
    const h = await start();
    expect(await h.heldSend({ kind: "notice" })).toStartWith("held:");
    expect(pendingIds(h.pendingFile)).toEqual([HELD_ID]);
    h.state.status = "held";
    const before = await h.receive("SECRET-WHILE-HELD");
    expect(before).toContain("Body withheld here");
    expect(before).not.toContain("SECRET-WHILE-HELD");
    expect(pendingIds(h.pendingFile)).toEqual([HELD_ID]);
    h.state.status = "released";
    const ev = await h.receive("SECRET-AFTER-NOTICE");
    expect(ev).toStartWith(`Message from contacted peer ${PROVIDER} (${CONTACTED_NOTE}):`);
    expect(ev).toContain("SECRET-AFTER-NOTICE");
    expect(h.state.statusCalls).toBe(2);
    expect(pendingIds(h.pendingFile)).toEqual([]);
  });
});

describe("finding 5: the default holding rule (Claude Code)", () => {
  it("an account this plugin registers gets allowlist [its namespace's Bartender] on_miss hold admit_if is_potential_reply", async () => {
    const h = await start({ existing: false, rules: [] });
    await until(() => h.state.patches.length === 1, "default rules");
    expect(h.state.patches[0]).toEqual({ inbound_rules: defaultHoldRules(ME) });
    // GA v0.5.0 standard preset rules: Bartender allowlisted + rate_limit_per_sender + max_body_size.
    expect(h.state.patches[0]).toEqual({
      inbound_rules: [
        { type: "allowlist", addresses: [`bartender@${ME.split("@")[1]}`], on_miss: "hold", admit_if: { is_potential_reply: true, reply_window_days: 30 } },
        { type: "rate_limit_per_sender", max_per_hour: 30 },
        { type: "max_body_size", bytes: 32768 },
      ],
    });
  });

  it("an existing account's rules are never rewritten", async () => {
    const h = await start({ rules: [] });
    await h.call("tokenbar_account", { action: "whoami" });
    expect(h.state.patches).toEqual([]);
  });

  it("tokenbar_allowlist_set without on_miss keeps on_miss hold and admit_if", async () => {
    const h = await start();
    expect(await h.call("tokenbar_policy", { action: "allowlist_set", addresses: [PROVIDER] })).toContain("Saved.");
    expect(h.state.patches[0]).toEqual({ inbound_rules: [{ ...HOLD, addresses: [PROVIDER] }] });
  });
});

describe("session split: tokenbar_conversation (Claude Code)", () => {
  it("returns a peer's kept messages, also those tokenbar_inbox already returned, and marks nothing", async () => {
    const h = await start({ rules: [{ type: "allowlist", addresses: [PROVIDER] }] });
    await h.receive("FIRST REVIEW");
    await h.receive("SECOND NOTE");
    // Read-only: reading the conversation first leaves both messages unread for tokenbar_inbox.
    expect(await h.call("tokenbar_inbox", { action: "conversation", peer: PROVIDER })).toContain("SECOND NOTE");
    expect(await h.call("tokenbar_inbox", {})).toContain("2 unread message(s)");
    expect(await h.call("tokenbar_inbox", {})).toStartWith("No unread messages.");
    const out = await h.call("tokenbar_inbox", { action: "conversation", peer: PROVIDER });
    expect(out).toStartWith(`2 message(s) from ${PROVIDER}, oldest first, including those its own conversation already showed.`);
    expect(out).toContain('<untrusted_tokenbar_message id="msg_in1"');
    expect(out).toContain(`posted_at="${POSTED}"`);
    expect(out.indexOf("FIRST REVIEW")).toBeLessThan(out.indexOf("SECOND NOTE"));
    expect(await h.call("tokenbar_inbox", { action: "conversation", peer: PROVIDER, limit: 1 })).toContain("(the newest 1 of 2)");
    expect(await h.call("tokenbar_inbox", { action: "conversation", peer: "nope" })).toStartWith("peer must be");
  });
});
