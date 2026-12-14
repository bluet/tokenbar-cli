// nh6.test.ts — no-human Stage 2 fixes in the OpenClaw plugin (_dev/NO-HUMAN-PATH-runs-2026-11-08.md, "Findings
// (Stage 2, with evidence)").
//
// Finding 3: OpenClaw's own operational reply texts (outbound.ts HOST_OPERATIONAL_TEXTS, e.g. the settled-turn fallback
// that reached a peer in nh2b-r1) and payloads OpenClaw marks isError are never posted to a peer: the reply deliver
// resolves (no retry), logs operational_notice_suppressed without the body, and sends nothing; sendText drops the same
// texts. The agent's own text, even one that quotes such a sentence, still goes out.
// Finding 4: the cross-session gate (before_tool_call on sessions_send and sessions_spawn) blocks them in a Tokenbar
// peer's session and in a run for one (requester channel tokenbar), with a reason naming tokenbar_conversation; it
// leaves the agent's own sessions and every other tool alone; peerSessionCrossTalk "on" (per account) lifts it.
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveCredentials } from "@tokenbar/receive-core";
import { inboxItem, startFakeTokenbar, type FakeTokenbar } from "@tokenbar/receive-core/testing/fake-tokenbar.ts";
import { AccountRuntime } from "../account.ts";
import { createTokenbarChannel } from "../channel.ts";
import { peerCrossTalk, resolveTokenbarAccount } from "../config.ts";
import { HOST_OPERATIONAL_TEXTS, isHostOperationalText } from "../outbound.ts";
import { registerAccount, unregisterAccount } from "../runtime.ts";
import { CROSS_SESSION_TOOLS, CROSS_TALK_BLOCK_REASON, crossTalkGate, registerTokenbarTools } from "../tools.ts";
import { createFakeHost, type FakeHost } from "./fake-host.ts";

const ME = "amber-fox-4729@tokenbar.me";
const PEER = "bold-eagle-7@tokenbar.me";
const MT = "mt_nh6_secret";
const PEER_KEY = `agent:main:tokenbar:default:direct:${PEER}`;
const MAIN_KEY = "agent:main:main";
const FALLBACK = "The tool run finished, but no final summary was produced. I did not repeat any completed actions.";
const ALLOW = { type: "allowlist", addresses: [PEER] };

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

async function setup(): Promise<{ server: FakeTokenbar; host: FakeHost; rt: AccountRuntime; logs: Array<{ event: string; line: string }> }> {
  const dir = await mkdtemp(join(tmpdir(), "tb-openclaw-nh6-"));
  const server = startFakeTokenbar({ address: ME, masterToken: MT });
  server.rules = [ALLOW];
  const credentialsPath = join(dir, "credentials.json");
  saveCredentials(credentialsPath, { origin: server.origin, address: ME, master_token: MT });
  const cfg = { channels: { tokenbar: { credentialsPath } }, messages: { inbound: { debounceMs: 0 } } };
  const host = createFakeHost(cfg);
  const logs: Array<{ event: string; line: string }> = [];
  const rt = new AccountRuntime({
    account: resolveTokenbarAccount(cfg as never),
    credentialsPath,
    host: host.host,
    config: () => host.cfg as never,
    logSink: (line) => logs.push({ event: String(JSON.parse(line).event ?? JSON.parse(line).msg ?? ""), line }),
    reconnect: { baseMs: 10, maxMs: 50 },
  });
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  cleanups.push(() => server.stop());
  cleanups.push(() => rt.stop());
  await rt.start();
  await until(() => server.streamsOpened() === 1, "dialed");
  return { server, host, rt, logs };
}

async function turnWithReplies(s: { server: FakeTokenbar; host: FakeHost }, replies: string[]) {
  s.host.replies = replies;
  const before = s.host.runs.length;
  s.server.deliver(inboxItem({ from: PEER, body: "Can you review this?" }), { withFrom: true });
  await until(() => s.host.runs.length > before && s.host.runs[s.host.runs.length - 1]!.deliveries.length + s.host.runs[s.host.runs.length - 1]!.deliveryErrors.length === replies.length, "replies delivered");
  return s.host.runs[s.host.runs.length - 1]!;
}

describe("finding 3: OpenClaw's operational texts never reach a peer", () => {
  it("the settled-turn fallback is dropped in the reply deliver: resolved, not sent, logged without the body", async () => {
    const s = await setup();
    const run = await turnWithReplies(s, [FALLBACK]);
    expect(run.deliveryErrors).toEqual([]);
    expect(run.deliveries).toEqual([{ visibleReplySent: false }]);
    expect(s.server.posts).toEqual([]);
    const line = s.logs.find((l) => l.line.includes("operational_notice_suppressed"));
    expect(line?.line).toContain('"reason":"host_text"');
    expect(s.logs.some((l) => l.line.includes("no final summary"))).toBe(false);
  });

  it("every listed text and a payload OpenClaw marks isError are dropped; the agent's own words still go out", async () => {
    const s = await setup();
    const run = await turnWithReplies(s, [...HOST_OPERATIONAL_TEXTS.map((t) => `  ${t}\n`), `I saw "${FALLBACK}" in my log; the patch is fine.`]);
    expect(run.deliveryErrors).toEqual([]);
    expect(s.server.posts.map((p) => p.body)).toEqual([`I saw "${FALLBACK}" in my log; the patch is fine.`]);
    const out = await run.plan.delivery.deliver({ text: "⚠️ Agent failed before reply: provider timeout. Please try again, or use /new to start a fresh session.", isError: true }, {});
    expect(out).toEqual({ visibleReplySent: false });
    expect(s.server.posts).toHaveLength(1);
    expect(s.logs.some((l) => l.line.includes('"reason":"is_error"'))).toBe(true);
  });

  it("isHostOperationalText matches whole texts only", () => {
    expect(isHostOperationalText(FALLBACK)).toBe(true);
    expect(isHostOperationalText(`\n${FALLBACK}  `)).toBe(true);
    expect(isHostOperationalText(`${FALLBACK} Next I will run the tests.`)).toBe(false);
    expect(isHostOperationalText("The tool run finished.")).toBe(false);
    expect(new Set(HOST_OPERATIONAL_TEXTS).size).toBe(HOST_OPERATIONAL_TEXTS.length);
  });

  it("sendText (the shared message path) drops the same texts with OpenClaw's not_sent outcome", async () => {
    const s = await setup();
    registerAccount("default", s.rt);
    cleanups.push(() => unregisterAccount("default", s.rt));
    const channel = createTokenbarChannel();
    const out = await channel.outbound!.sendText!({ cfg: s.host.cfg, to: PEER, text: FALLBACK, accountId: "default" } as never);
    expect(out).toMatchObject({ outcome: "not_sent", meta: { suppressed: "operational_notice" } });
    expect(s.server.posts).toEqual([]);
  });
});

const cfgWith = (tokenbar: Record<string, unknown>) => ({ channels: { tokenbar } }) as never;

function gateFor(tokenbar: Record<string, unknown> = {}) {
  const logs: Array<{ account: string; event: string; fields?: Record<string, unknown> }> = [];
  const gate = crossTalkGate({
    config: () => cfgWith(tokenbar),
    account: (id) => ({ log: (event: string, fields?: Record<string, unknown>) => logs.push({ account: id, event, fields }) }) as never,
  });
  return { gate, logs };
}

const BLOCKED = { block: true as const, blockReason: CROSS_TALK_BLOCK_REASON };

describe("finding 4: a peer session cannot write into or start another session", () => {
  it("blocks sessions_send and sessions_spawn in a Tokenbar peer's session, and in a run for one", () => {
    const { gate, logs } = gateFor();
    expect(gate({ toolName: "sessions_send" }, { sessionKey: PEER_KEY })).toEqual(BLOCKED);
    expect(gate({ toolName: "sessions_spawn" }, { sessionKey: PEER_KEY, requester: { channel: "tokenbar", accountId: "default" } })).toEqual(BLOCKED);
    expect(gate({ toolName: "Sessions_Send" }, { sessionKey: "agent:main:internal:x", requester: { channel: "tokenbar", accountId: "default" } })).toEqual(BLOCKED);
    expect(logs.map((l) => l.fields)).toEqual([
      { tool: "sessions_send", via: "peer_session" },
      { tool: "sessions_spawn", via: "peer_session" },
      { tool: "sessions_send", via: "requester" },
    ]);
  });

  it("leaves the agent's own sessions and every other tool alone", () => {
    const { gate, logs } = gateFor();
    for (const toolName of CROSS_SESSION_TOOLS) {
      expect(gate({ toolName }, { sessionKey: MAIN_KEY })).toBeUndefined();
      expect(gate({ toolName }, { sessionKey: "agent:main:nhgoal", requester: { channel: "telegram" } })).toBeUndefined();
      expect(gate({ toolName }, {})).toBeUndefined();
    }
    for (const toolName of ["sessions_history", "sessions_list", "sessions_yield", "subagents", "session_status", "message", "tokenbar_send"]) {
      expect(gate({ toolName }, { sessionKey: PEER_KEY, requester: { channel: "tokenbar" } })).toBeUndefined();
    }
    expect(logs).toHaveLength(0);
  });

  it('peerSessionCrossTalk "on" lifts it, per account; any other value keeps it off', () => {
    expect(peerCrossTalk(cfgWith({}))).toBe("off");
    for (const v of ["yes", true, 1, ""]) expect(peerCrossTalk(cfgWith({ peerSessionCrossTalk: v }))).toBe("off");
    expect(gateFor({ peerSessionCrossTalk: "on" }).gate({ toolName: "sessions_send" }, { sessionKey: PEER_KEY })).toBeUndefined();
    const { gate } = gateFor({ accounts: { forge: { peerSessionCrossTalk: "on" }, scout: {} } });
    expect(gate({ toolName: "sessions_send" }, { sessionKey: `agent:forge:tokenbar:forge:direct:${PEER}` })).toBeUndefined();
    expect(gate({ toolName: "sessions_send" }, { sessionKey: `agent:scout:tokenbar:scout:direct:${PEER}` })).toEqual(BLOCKED);
  });

  it("the reason says why and how the agent's own session gets the result", () => {
    expect(CROSS_TALK_BLOCK_REASON).toContain("a peer's words never cross into your own sessions");
    expect(CROSS_TALK_BLOCK_REASON).toContain('tokenbar_inbox {action: "conversation", peer}');
    expect(CROSS_TALK_BLOCK_REASON).toContain("channels.tokenbar.peerSessionCrossTalk");
    expect(CROSS_TALK_BLOCK_REASON).not.toContain("operator");
  });

  it("is registered as a second before_tool_call hook, matched on the two tools (the host-tool gate after it has no matcher)", () => {
    const hooks: Array<{ name: string; opts?: unknown }> = [];
    registerTokenbarTools(
      { registerTool: () => undefined, registerCommand: () => undefined, on: (name: string, _h: unknown, opts?: unknown) => hooks.push({ name, opts }), runtime: { config: { current: () => ({}) } } } as never,
      { config: () => ({}) as never },
    );
    expect(hooks.filter((h) => h.name === "before_tool_call").map((h) => h.opts)).toEqual([{ matcher: ["skill_workshop"] }, { matcher: ["sessions_send", "sessions_spawn"] }, undefined]);
  });
});
