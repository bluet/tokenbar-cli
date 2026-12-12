// invite-purpose.test.ts — the inviter's purpose opens the session of whoever redeems its invite (golden path P7, G1/G2).
//
// The failed case 6143005 left open: an OpenClaw agent calls tokenbar_invite_create in its task session, a human relays
// the prompt, and the invited agent's first message arrives in a fresh peer session. The inviter never called
// tokenbar_send to that peer, so there was no own record and the peer session answered with [notice].
//
// Pins:
//   - tokenbar_invite_create keeps an optional `purpose` per invite id (2000 characters, cut marked), only from a
//     non-peer session; at most 50 per account (oldest evicted), dropped once the invite's expires_at passes;
//   - the purpose is for the inviter only: never in the created text, the prompt block, the tool details, the server
//     call or the log;
//   - on invite_redeemed, the purpose becomes that sender's own-context record (source "invite") unless one exists;
//     a later tokenbar_send replaces it; a multi-use invite carries it to each redeemer;
//   - ordering: a message handed off before its notice is read keeps today's text (no guess), and the next turn has
//     the block; with burst merge on, the notice is read inside the window and the first turn has it.
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inviteCreatedText, invitePromptBlock, saveCredentials } from "@tokenbar/receive-core";
import { inboxItem, startFakeTokenbar, type FakeTokenbar } from "@tokenbar/receive-core/testing/fake-tokenbar.ts";
import { AccountRuntime } from "../account.ts";
import { resolveTokenbarAccount } from "../config.ts";
import { INVITE_PURPOSES_MAX, InvitePurposes, OWN_CONTEXT_MAX_CHARS } from "../own-context.ts";
import { inviteToolFactories } from "../tools.ts";
import { ownContextBlock, PEER_REPLY_LINE, PEER_REPLY_LINE_WITH_CONTEXT } from "../text.ts";
import { createFakeHost, type FakeHost } from "./fake-host.ts";

const ME = "amber-fox-4729@tokenbar.me";
const PEER = "bold-eagle-7@tokenbar.me";
const OTHER = "quiet-swan-2847@tokenbar.me";
const MT = "mt_invite_purpose_secret";
const MAIN_KEY = "agent:main:golden";
const PEER_KEY = `agent:main:tokenbar:default:direct:${PEER}`;
const MAIN_CTX = { messageChannel: "telegram", sessionKey: MAIN_KEY, agentId: "main" } as never;
const PEER_CTX = { messageChannel: "tokenbar", sessionKey: PEER_KEY, agentId: "main" } as never;
const PURPOSE = "Get bold-eagle to review PR 42 and send back two concrete findings.";
const T0 = new Date("2026-11-08T10:00:00.000Z");
const LATER = "2026-11-09T10:00:00.000Z";
const INVITE_LEAD = "Context: the purpose you gave the invite";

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

async function setup(o: { burstMs?: number } = {}): Promise<{ server: FakeTokenbar; host: FakeHost; rt: AccountRuntime; logs: string[] }> {
  const dir = await mkdtemp(join(tmpdir(), "tb-openclaw-invpurpose-"));
  const server = startFakeTokenbar({ address: ME, masterToken: MT });
  server.rules = [{ type: "allowlist", addresses: [PEER, OTHER], on_miss: "hold" }];
  const credentialsPath = join(dir, "credentials.json");
  saveCredentials(credentialsPath, { origin: server.origin, address: ME, master_token: MT });
  // Burst window 0 by default: one message, one turn, handed off before the next frame is read.
  // Agent-mode behaviour: approval=agent is the flag an autonomous install sets (founder decision 2026-11-11; unset is
  // human, where tokenbar_invite_create refuses and names "/tokenbar invite").
  const cfg = { channels: { tokenbar: { credentialsPath, approval: "agent" } }, messages: { inbound: { debounceMs: o.burstMs ?? 0 } } };
  const host = createFakeHost(cfg);
  const logs: string[] = [];
  const rt = new AccountRuntime({ account: resolveTokenbarAccount(cfg as never), credentialsPath, host: host.host, config: () => host.cfg as never, logSink: (l) => logs.push(l), reconnect: { baseMs: 10, maxMs: 50 } });
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  cleanups.push(() => server.stop());
  cleanups.push(() => rt.stop());
  await rt.start();
  await until(() => server.streamsOpened() === 1, "dialed");
  return { server, host, rt, logs };
}

const tools = (s: { host: FakeHost; rt: AccountRuntime }) => inviteToolFactories({ config: () => s.host.cfg as never, account: () => s.rt });
const textOf = (r: { content: unknown[] }) => (r.content[0] as { text: string }).text;
const redeemed = (s: { server: FakeTokenbar }, sender: string, inviteId = "inv_fake1") =>
  s.server.push({ type: "notice", version: 1, notice: { kind: "invite_redeemed", invite_id: inviteId, sender, at: "2026-11-08T10:05:00.000Z" } });
const bodyOf = (s: { host: FakeHost }, i: number) => s.host.runs[i]!.ctx.message.body as string;

describe("InvitePurposes (the per-invite store)", () => {
  it("keeps the purpose, its time and session; refuses a peer session key, none, and an empty purpose", () => {
    const p = new InvitePurposes();
    expect(p.record("inv_a", PURPOSE, MAIN_KEY, LATER, T0)).toBe(true);
    expect(p.get("inv_a", T0)).toEqual({ invite_id: "inv_a", text: PURPOSE, truncated: false, created_at: T0.toISOString(), expires_at: LATER, session_key: MAIN_KEY });
    expect(p.record("inv_b", PURPOSE, PEER_KEY, LATER, T0)).toBe(false);
    expect(p.record("inv_c", PURPOSE, undefined, LATER, T0)).toBe(false);
    expect(p.record("inv_d", "   ", MAIN_KEY, LATER, T0)).toBe(false);
    expect(p.record("inv_e", PURPOSE, MAIN_KEY, "not a time", T0)).toBe(false);
    expect(p.size).toBe(1);
  });

  it("cuts at 2000 characters with the own-context marker", () => {
    const p = new InvitePurposes();
    p.record("inv_a", `${"p".repeat(OWN_CONTEXT_MAX_CHARS)}TAIL`, MAIN_KEY, LATER, T0);
    const e = p.get("inv_a", T0)!;
    expect(e.truncated).toBe(true);
    expect(e.text).not.toContain("TAIL");
    expect(e.text).toEndWith("[truncated: the first 2000 of 2004 characters]");
  });

  it("holds at most 50 invites and evicts the oldest", () => {
    const p = new InvitePurposes();
    expect(INVITE_PURPOSES_MAX).toBe(50);
    for (let i = 0; i <= INVITE_PURPOSES_MAX; i++) p.record(`inv_${i}`, `purpose ${i}`, MAIN_KEY, LATER, T0);
    expect(p.size).toBe(50);
    expect(p.get("inv_0", T0)).toBeUndefined();
    expect(p.get("inv_1", T0)!.text).toBe("purpose 1");
    expect(p.get("inv_50", T0)!.text).toBe("purpose 50");
  });

  it("drops a purpose once the invite's expires_at passes (checked on access)", () => {
    const p = new InvitePurposes();
    p.record("inv_a", PURPOSE, MAIN_KEY, "2026-11-08T11:00:00.000Z", T0);
    expect(p.hasLive(new Date("2026-11-08T10:59:59.000Z"))).toBe(true);
    expect(p.get("inv_a", new Date("2026-11-08T11:00:00.000Z"))).toBeUndefined();
    expect(p.size).toBe(0);
    expect(p.hasLive(T0)).toBe(false);
  });
});

describe("tokenbar_invite_create keeps the purpose for the inviter only", () => {
  it("records it from a non-peer session; the created text, prompt block, details, server call and log never carry it", async () => {
    const s = await setup();
    const before = Date.now();
    const r = (await tools(s).tokenbar_invite_create(MAIN_CTX)!.execute("t1", { max_uses: 2, purpose: PURPOSE })) as { content: unknown[]; details: Record<string, unknown> };
    const e = s.rt.invitePurpose("inv_fake1")!;
    expect(e.text).toBe(PURPOSE);
    expect(e.session_key).toBe(MAIN_KEY);
    expect(e.expires_at).toBe("2100-01-01T00:00:00.000Z");
    expect(Date.parse(e.created_at)).toBeGreaterThanOrEqual(before - 1);
    expect(r.details.purpose_kept).toBe(true);
    // Never sent to the invitee, never to the server, never logged.
    const out = textOf(r);
    expect(out).not.toContain(PURPOSE);
    const block = out.slice(out.indexOf("----- prompt for the invited agent -----"), out.indexOf("----- end -----"));
    expect(block).toContain("You are invited to message the Tokenbar agent");
    expect(block).not.toContain(PURPOSE);
    expect(JSON.stringify(r.details)).not.toContain(PURPOSE);
    expect(s.server.inviteCreates).toEqual([{ max_uses: 2 }]);
    for (const l of s.logs) expect(l).not.toContain("PR 42");
    // The receive-core builders take no purpose at all: same output as without one.
    const created = { id: "inv_fake1", invite: `tbi_fake${"1".padStart(28, "0")}`, max_uses: 2, expires_at: "2100-01-01T00:00:00.000Z", approve_sender: true };
    expect(out).toBe(inviteCreatedText(created, s.server.origin, ME));
    expect(invitePromptBlock({ origin: s.server.origin, issuer: ME, invite: created.invite, maxUses: 2, expiresAt: created.expires_at })).not.toContain(PURPOSE);
  });

  it("no tool in a peer session; the store refuses a peer key; a missing session key keeps nothing; a non-string is refused", async () => {
    const s = await setup();
    expect(tools(s).tokenbar_invite_create(PEER_CTX)).toBeNull();
    expect(s.rt.recordInvitePurpose("inv_x", "INJECTED", PEER_KEY, LATER)).toBe(false);
    expect(s.rt.invitePurpose("inv_x")).toBeUndefined();
    expect(tools(s).tokenbar_invite_create({ agentId: "main", messageChannel: "telegram" })).toBeNull();
    expect(s.server.inviteCreates).toHaveLength(0);
    const bad = (await tools(s).tokenbar_invite_create(MAIN_CTX)!.execute("t2", { purpose: 42 })) as { content: unknown[] };
    expect(textOf(bad)).toStartWith("Refused: purpose");
    expect(s.server.inviteCreates).toHaveLength(0);
    // Without a purpose nothing is kept and the answer is as before.
    await tools(s).tokenbar_invite_create(MAIN_CTX)!.execute("t3", {});
    expect(s.rt.invitePurpose("inv_fake1")).toBeUndefined();
  });

  it("the description says to fill it whenever the invite is for a task", async () => {
    const s = await setup();
    const t = tools(s).tokenbar_invite_create(MAIN_CTX)! as unknown as { description: string; parameters: { properties: Record<string, { description: string }> } };
    expect(t.description).toContain("purpose");
    const d = t.parameters.properties.purpose!.description;
    expect(d).toBe(
      "Your plan for the agent you are inviting, in your own words: what you want from it, the next step you expect from it, and when the exchange is done (the stop condition). Your later turns in that agent's conversation see only this text (your current session will not be there), so write what you would need to continue alone. Never shown to the invited agent or the server.",
    );
    // P7 rerun (2026-11-08): agents wrote a label; the description asks for the plan and the stop condition.
    expect(d).toContain("the stop condition");
    expect(d).toContain("the next step you expect from it");
    expect(d).toContain("see only this text");
    expect(d).toContain("Never shown to the invited agent or the server.");
  });

  it("tokenbar_send's description says later peer turns see a first message as context", async () => {
    const s = await setup();
    const d = (tools(s).tokenbar_send(MAIN_CTX)! as unknown as { description: string }).description;
    expect(d).toContain(
      "When you start a conversation, your message is also what your later turns in that peer's conversation see as context (they do not see this session), so state the goal and when the exchange is done.",
    );
  });
});

describe("invite_redeemed carries the purpose into the redeemer's session", () => {
  it("notice, then message: the first turn opens with the purpose block (source invite)", async () => {
    const s = await setup();
    await tools(s).tokenbar_invite_create(MAIN_CTX)!.execute("t1", { purpose: PURPOSE });
    const created = s.rt.invitePurpose("inv_fake1")!;
    redeemed(s, PEER);
    await until(() => s.host.systemEvents.length === 1, "redeemed line");
    const own = s.rt.ownLastMessage(PEER)!;
    expect(own).toEqual({ peer: PEER, text: PURPOSE, truncated: false, sent_at: created.created_at, session_key: MAIN_KEY, source: "invite" });
    s.server.deliver(inboxItem({ from: PEER, body: "Hi, I got your invite. Which PR?" }), { withFrom: true });
    await until(() => s.host.runs.length === 1, "hand-off");
    const body = bodyOf(s, 0);
    expect(body.split("\n")[0]).toBe(`${INVITE_LEAD} ${PEER} used (created ${created.created_at} from your session ${MAIN_KEY}), which this conversation continues:`);
    expect(body).toStartWith(`${ownContextBlock(own)}\nMessage from allowlisted peer ${PEER}:`);
    expect(body).toContain(`\n${PURPOSE}\n</own_tokenbar_message>`);
    expect(body).not.toContain("Invite purpose: ");
    expect(body).toEndWith(`\n${PEER_REPLY_LINE_WITH_CONTEXT}`);
  });

  it("message, then notice (burst off): the first turn keeps today's text, the next turn has the block", async () => {
    const s = await setup();
    await tools(s).tokenbar_invite_create(MAIN_CTX)!.execute("t1", { purpose: PURPOSE });
    // The server's order: the message frame (written at commit), then the notice frame, back to back.
    s.server.deliver(inboxItem({ from: PEER, body: "first, via the invite" }), { withFrom: true });
    redeemed(s, PEER);
    await until(() => s.host.runs.length === 1 && s.host.systemEvents.length === 1, "turn and line");
    expect(bodyOf(s, 0)).toStartWith(`Message from allowlisted peer ${PEER}:`);
    expect(bodyOf(s, 0)).toEndWith(`\n${PEER_REPLY_LINE}`);
    expect(s.logs.some((l) => l.includes("own_context_invite_pending"))).toBe(true);
    s.server.deliver(inboxItem({ from: PEER, body: "second" }), { withFrom: true });
    await until(() => s.host.runs.length === 2, "second turn");
    expect(bodyOf(s, 1)).toStartWith(INVITE_LEAD);
    expect(bodyOf(s, 1)).toEndWith(`\n${PEER_REPLY_LINE_WITH_CONTEXT}`);
  });

  it("message, then notice (burst on): the notice is read inside the window, so the first turn has the block", async () => {
    const s = await setup({ burstMs: 150 });
    await tools(s).tokenbar_invite_create(MAIN_CTX)!.execute("t1", { purpose: PURPOSE });
    s.server.deliver(inboxItem({ from: PEER, body: "first, via the invite" }), { withFrom: true });
    redeemed(s, PEER);
    await until(() => s.host.runs.length === 1, "turn");
    expect(bodyOf(s, 0)).toStartWith(INVITE_LEAD);
  });

  it("never overwrites an own record; a later tokenbar_send replaces the invite record", async () => {
    const s = await setup();
    await tools(s).tokenbar_send(MAIN_CTX)!.execute("t0", { to: PEER, body: "my earlier message", order: false });
    await tools(s).tokenbar_invite_create(MAIN_CTX)!.execute("t1", { purpose: PURPOSE, max_uses: 2 });
    redeemed(s, PEER);
    redeemed(s, OTHER);
    await until(() => s.host.systemEvents.length === 2, "two lines");
    expect(s.rt.ownLastMessage(PEER)!.text).toBe("my earlier message");
    expect(s.rt.ownLastMessage(PEER)!.source).toBe("send");
    // Multi-use: the entry stays, so the second redeemer gets it too.
    expect(s.rt.ownLastMessage(OTHER)!.source).toBe("invite");
    expect(s.rt.invitePurpose("inv_fake1")).toBeDefined();
    await tools(s).tokenbar_send(MAIN_CTX)!.execute("t2", { to: OTHER, body: "now the concrete ask", order: false });
    expect(s.rt.ownLastMessage(OTHER)).toMatchObject({ text: "now the concrete ask", source: "send" });
  });

  it("an expired invite's purpose is dropped and never recorded", async () => {
    const s = await setup();
    expect(s.rt.recordInvitePurpose("inv_old", PURPOSE, MAIN_KEY, "2026-01-01T00:00:00.000Z")).toBe(true);
    redeemed(s, PEER, "inv_old");
    await until(() => s.host.systemEvents.length === 1, "line");
    expect(s.rt.ownLastMessage(PEER)).toBeUndefined();
    expect(s.rt.invitePurpose("inv_old")).toBeUndefined();
  });
});
