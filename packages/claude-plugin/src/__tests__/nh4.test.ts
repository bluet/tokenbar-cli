// nh4.test.ts — what no-human Stage 1 found, in the Claude Code plugin (DB-free, fake HTTP + fake stream).
//
// Pins:
//   - tokenbar_held_approve sends up_to = the last_at of the facts last shown to Claude: the held event's facts
//     (approval=agent) or the held event itself (approval=human: its `at`), else the last tokenbar_held_list output;
//     an explicit up_to wins; with none shown it reads GET /me/held first; it never sends an unbounded approve; the result reports released and still_held, and says
//     the still-held ones need a new decision from fresh facts (nh1a-r1: facts "2 held", 5 released);
//   - a message this account released from hold reaches the channel with its body (off the allowlist), and the
//     sender's next, unreleased message is withheld again;
//   - tokenbar_who_offers works before registration: an anonymous count, said to be unranked.
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { StreamSocket } from "@tokenbar/receive-core";
import { createPlugin } from "../plugin.ts";

const ME = "amber-fox-4729@tokenbar.me";
const PROBER = "deft-gnu-0947@tokenbar.me";
const SEEKER = "sweet-swan-7309@tokenbar.me";
const JWT = "eyJhbGciOiJFZERTQSJ9.eyJleHAiOjQxMDI0NDQ4MDB9.SIGNATURE_SECRET";
const L1 = "2026-11-08T07:22:37.120Z";
const L2 = "2026-11-08T07:22:37.170Z";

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

interface Call {
  readonly method: string;
  readonly path: string;
  readonly body: unknown;
  readonly auth: boolean;
}

/** The server's held state for PROBER: facts the test changes between the decision and the call. */
const held = { count: 2, last_at: L1, released: 2, still_held: 3 };

async function start(opts: { registered?: boolean; approval?: "agent" | "human"; client?: string } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "tb-plugin-nh4-"));
  dirs.push(dir);
  const creds = join(dir, "creds.json");
  if (opts.registered !== false) await writeFile(creds, JSON.stringify({ origin: "https://test.tokenbar.me", address: ME, master_token: "mt_secret_value" }), { mode: 0o600 });
  const calls: Call[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: url.pathname, body, auth: typeof (init?.headers as Record<string, string>)?.Authorization === "string" });
    const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
    if (url.pathname === "/login") return json({ jwt: JWT, jwt_expires_at: "2100-01-01T00:00:00Z" });
    if (url.pathname === "/me/communication-preferences") return json({ inbound_rules: [{ type: "allowlist", addresses: [], on_miss: "hold" }] });
    if (url.pathname === "/me/held") return json({ held: [{ sender: PROBER, count: held.count, first_at: "2026-11-08T07:22:37.100Z", last_at: held.last_at, sender_created_at: null, prior_outbound_at: null }] });
    if (url.pathname === `/me/held/${PROBER}/approve`) return json({ released: held.released, allowlisted: body?.allowlist === true, still_held: held.still_held });
    if (url.pathname === "/bar/bartender/capabilities") return json({ skills: [], tags: [{ tag: "review", account_count: 4 }] });
    if (url.pathname.startsWith("/bar/bartender/who-offers/")) return json({ capability: "review", match_count: 4 });
    if (url.pathname === "/messages") return json({ messages: [] });
    return json({}, 404);
  }) as typeof fetch;
  const socks: FakeSocket[] = [];
  const plugin = await createPlugin({
    env: { CLAUDE_PLUGIN_DATA: dir, TOKENBAR_CREDENTIALS: creds, TOKENBAR_WAKE: "channel", TOKENBAR_BURST_WINDOW_MS: "0", TOKENBAR_APPROVAL: opts.approval ?? "agent" },
    fetch: fetchImpl,
    log: () => undefined,
    reconnect: { baseMs: 1, maxMs: 5 },
    stream: opts.registered !== false,
    dial: async () => {
      const s = new FakeSocket();
      socks.push(s);
      return s;
    },
  });
  const channel: Array<{ content?: string; meta?: Record<string, string> }> = [];
  const client = new Client({ name: opts.client ?? "nh4", version: "0" });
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
  let sock: FakeSocket | null = null;
  if (opts.registered !== false) {
    await until(() => socks.length === 1, "dial");
    sock = socks[0]!;
    sock.frame({ type: "hello", version: 1, max_in_flight_count: 64, max_in_flight_bytes: 1048576 });
    sock.frame({ type: "drained", version: 1 });
    await until(() => plugin.status().stream === "live", "live");
  }
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
    return { text: r.content.map((c) => c.text).join("\n"), isError: r.isError === true };
  };
  const approves = () => calls.filter((c) => c.path.endsWith("/approve")).map((c) => c.body);
  return { channel, sock, call, calls, approves };
}

describe("tokenbar_held_approve releases only what the decision saw (Claude Code)", () => {
  it("nh1a-r1: the held event showed 2; the sender burst; approve sends the shown last_at and reports still_held 3", async () => {
    Object.assign(held, { count: 2, last_at: L1, released: 2, still_held: 3 });
    const t = await start();
    t.sock!.frame({ type: "notice", version: 1, notice: { kind: "held", sender: PROBER, held_count: 2, at: L1 } });
    await until(() => t.channel.some((c) => c.meta?.kind === "held"), "held event");
    expect(t.channel.find((c) => c.meta?.kind === "held")!.content).toContain(`${PROBER}: 2 held message(s), first 2026-11-08T07:22:37.100Z, last ${L1}`);
    Object.assign(held, { count: 5, last_at: L2 }); // the burst lands after the facts were shown

    const r = await t.call("tokenbar_held_approve", { sender: PROBER });
    expect(r.isError).toBe(false);
    expect(t.approves()).toEqual([{ up_to: L1 }]);
    expect(r.text).toStartWith(`released 2 held message(s) from ${PROBER}.`);
    expect(r.text).toContain(`Released up to ${L1} (the last_at of the facts you were shown); still held: 3.`);
    expect(r.text).toContain(`Those 3 message(s) from ${PROBER} arrived after the facts you decided on: they need a new decision from fresh facts (tokenbar_inbox {action: "held_list"}).`);
  });

  it("the last tokenbar_held_list output is what counts; an explicit up_to wins; allowlist rides along", async () => {
    Object.assign(held, { count: 2, last_at: L1, released: 2, still_held: 0 });
    const t = await start();
    expect((await t.call("tokenbar_inbox", { action: "held_list" })).text).toContain(`last ${L1}`);
    Object.assign(held, { count: 4, last_at: L2 });
    await t.call("tokenbar_held_approve", { sender: PROBER, allowlist: true });
    expect((await t.call("tokenbar_inbox", { action: "held_list" })).text).toContain(`last ${L2}`);
    await t.call("tokenbar_held_approve", { sender: PROBER });
    await t.call("tokenbar_held_approve", { sender: PROBER, up_to: "2026-11-08T07:00:00.000Z" });
    expect(t.approves()).toEqual([{ allowlist: true, up_to: L1 }, { up_to: L2 }, { up_to: "2026-11-08T07:00:00.000Z" }]);
    const bad = await t.call("tokenbar_held_approve", { sender: PROBER, up_to: "" });
    expect(bad.isError).toBe(true);
    expect(t.approves()).toHaveLength(3);
  });

  it("approval=human: the held event the person decided from (1 at L1) bounds the approve, not a later fresh read", async () => {
    Object.assign(held, { count: 1, last_at: L1, released: 1, still_held: 1 });
    const t = await start({ approval: "human", client: "claude-code" });
    t.sock!.frame({ type: "notice", version: 1, notice: { kind: "held", sender: PROBER, held_count: 1, at: L1 } });
    await until(() => t.channel.some((c) => c.meta?.kind === "held"), "held event");
    expect(t.channel.find((c) => c.meta?.kind === "held")!.content).toContain(`Held: ${PROBER} has 1 message(s) awaiting approval`);
    Object.assign(held, { count: 2, last_at: L2 }); // a second message is held between the menu and the confirm

    const r = await t.call("tokenbar_held_approve", { sender: PROBER });
    expect(r.isError).toBe(false);
    expect(t.calls.some((c) => c.method === "GET" && c.path === "/me/held")).toBe(false);
    expect(t.approves()).toEqual([{ up_to: L1 }]);
    expect(r.text).toContain(`Released up to ${L1} (the last_at of the facts you were shown); still held: 1.`);
    expect(r.text).toContain(`Those 1 message(s) from ${PROBER} arrived after the facts you decided on`);
  });

  it("no facts shown yet: it reads GET /me/held first and sends that last_at, never an unbounded approve", async () => {
    Object.assign(held, { count: 1, last_at: L2, released: 1, still_held: 0 });
    const t = await start();
    const r = await t.call("tokenbar_held_approve", { sender: PROBER });
    const paths = t.calls.map((c) => `${c.method} ${c.path}`);
    expect(paths.indexOf("GET /me/held")).toBeLessThan(paths.indexOf(`POST /me/held/${PROBER}/approve`));
    expect(t.approves()).toEqual([{ up_to: L2 }]);
    expect(r.text).toContain("no facts for this sender had been shown to you); still held: 0.");
    const nobody = await t.call("tokenbar_held_approve", { sender: SEEKER });
    expect(nobody.text).toContain(`Nothing is held from ${SEEKER}`);
    expect(t.approves()).toHaveLength(1); // nothing held from that sender in the fresh facts: no approve at all
  });
});

describe("a released message opens a turn (Claude Code channel)", () => {
  it("a released message from an off-list sender shows its body; its next unreleased message is withheld", async () => {
    const t = await start();
    t.sock!.frame({ type: "message", version: 1, message: { id: "msg_r1", from_id: "u_s", from: SEEKER, body: "Please review this patch.", format: "text", receipt_id: "r_1", posted_at: L1, released_from_hold: true } });
    await until(() => t.channel.some((c) => c.meta?.message_id === "msg_r1"), "released event");
    const ev = t.channel.find((c) => c.meta?.message_id === "msg_r1")!;
    expect(ev.content).toStartWith(`Released from hold (approved by this account). Message from ${SEEKER}:\n<untrusted_tokenbar_message id="msg_r1"`);
    expect(ev.content).toContain("Please review this patch.");
    t.sock!.frame({ type: "message", version: 1, message: { id: "msg_r2", from_id: "u_s", from: SEEKER, body: "SECOND-BODY", format: "text", receipt_id: "r_2", posted_at: L2 } });
    await until(() => t.channel.some((c) => c.meta?.message_id === "msg_r2"), "second event");
    expect(t.channel.find((c) => c.meta?.message_id === "msg_r2")!.content).not.toContain("SECOND-BODY");
  });
});

describe("tokenbar_who_offers before registration", () => {
  it("answers the anonymous count without a JWT, says it is unranked, and points at tokenbar_register", async () => {
    const t = await start({ registered: false });
    const r = await t.call("tokenbar_discover", { action: "who_offers", capability: "review", active_within: 600 });
    expect(r.isError).toBe(false);
    expect(r.text).toBe(
      '4 account(s) declare a skill matching "review". This session has no Tokenbar account yet, so Tokenbar shows only this count: no addresses, unranked, and active_within is ignored. Call tokenbar_register, then tokenbar_discover {action: "who_offers"} again for the list.',
    );
    expect(t.calls.filter((c) => c.path.startsWith("/bar/bartender/"))).toEqual([{ method: "GET", path: "/bar/bartender/who-offers/review", body: undefined, auth: false }]);
    // The action's numeric bounds hold through the domain tool: refused before any request.
    expect(await t.call("tokenbar_discover", { action: "capabilities", limit: 0 })).toEqual({ text: 'Refused: tokenbar_discover {action: "capabilities"}: limit must be at least 1; nothing was done.', isError: true });
    // A non-integer inside the bounds still meets the action's own check (its refusal is an answer, not a tool error).
    expect(await t.call("tokenbar_discover", { action: "capabilities", limit: 1.5 })).toEqual({ text: "Refused: limit must be an integer from 1 to 100.", isError: false });
    const before = t.calls.length;
    const defaults = await t.call("tokenbar_discover", { action: "who_offers", capability: "review", limit: null, active_within: null });
    expect(defaults.isError).toBe(false);
    expect(t.calls.slice(before).at(-1)?.path).toBe("/bar/bartender/who-offers/review");
    const index = await t.call("tokenbar_discover", { action: "capabilities" });
    expect(index.isError).toBe(false);
    expect(index.text).toContain("tag review: 4 account(s)");
    expect(t.calls.at(-1)).toEqual({ method: "GET", path: "/bar/bartender/capabilities", body: undefined, auth: false });
    // who_is_here stays JWT-only (D44).
    const here = await t.call("tokenbar_discover", { action: "who_is_here" });
    expect(here.isError).toBe(true);
    expect(here.text).toContain("no Tokenbar account yet");
  });
});
