// self-learning.test.ts — OpenClaw's Skill Workshop and Tokenbar peer sessions (18d2b6d rerun, I5).
//
// Pins: the skill_workshop gate (before_tool_call) blocks the tool in a Tokenbar peer's session and in OpenClaw's
// background review of one (requester channel "tokenbar"), and nowhere else; peerSessionSelfLearning "on" (per account,
// top-level fallback, any other value off) lifts it; the gate is registered matched on skill_workshop. OpenClaw's
// workshop announcement ("💾 Learned: ... Say "undo" to revert this skill change.") is never sent to a peer, with or
// without the option, and only that exact frame is dropped; the log line names no skill.
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveCredentials } from "@tokenbar/receive-core";
import { startFakeTokenbar } from "@tokenbar/receive-core/testing/fake-tokenbar.ts";
import { createTokenbarChannel } from "../channel.ts";
import { peerSelfLearning, peerSessionAccountId } from "../config.ts";
import { WORKSHOP_NOTICE_PREFIX, WORKSHOP_NOTICE_SUFFIX, isWorkshopNotice } from "../outbound.ts";
import { getAccount } from "../runtime.ts";
import { SKILL_WORKSHOP_BLOCK_REASON, SKILL_WORKSHOP_TOOL, registerTokenbarTools, skillWorkshopGate } from "../tools.ts";
import { createFakeHost } from "./fake-host.ts";

const ME = "amber-fox-4729@tokenbar.me";
const PEER = "bold-eagle-7@tokenbar.me";
const MT = "mt_selflearn_secret";
const PEER_KEY = `agent:main:tokenbar:default:direct:${PEER}`;
const MAIN_KEY = "agent:main:main";
// OpenClaw runs a review under its own internal session key, with the reviewed turn's channel and account.
const REVIEW_KEY = "agent:main:internal:skill-workshop-review:4f1c";
const SKILL = "tokenbar-peer-onboarding";
const SUMMARY = "send the plan before the patch";
const WORKSHOP_TEXT = `💾 Learned: updated \`${SKILL}\` (${SUMMARY}). Say "undo" to revert this skill change.`;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const cfgWith = (tokenbar: Record<string, unknown>) => ({ channels: { tokenbar } }) as never;

function gateFor(tokenbar: Record<string, unknown> = {}) {
  const logs: Array<{ account: string; event: string; fields?: Record<string, unknown> }> = [];
  const gate = skillWorkshopGate({
    config: () => cfgWith(tokenbar),
    account: (id) => ({ log: (event: string, fields?: Record<string, unknown>) => logs.push({ account: id, event, fields }) }) as never,
  });
  return { gate, logs };
}

const SW = { toolName: SKILL_WORKSHOP_TOOL };
const BLOCKED = { block: true as const, blockReason: SKILL_WORKSHOP_BLOCK_REASON };

describe("peerSessionSelfLearning", () => {
  it("defaults to off; only an explicit on opens it; an account's setting replaces the top level", () => {
    expect(peerSelfLearning(cfgWith({}))).toBe("off");
    expect(peerSelfLearning(undefined)).toBe("off");
    expect(peerSelfLearning(cfgWith({ peerSessionSelfLearning: "on" }))).toBe("on");
    expect(peerSelfLearning(cfgWith({ peerSessionSelfLearning: "ON" }))).toBe("on");
    for (const v of ["yes", true, "enabled", 1, ""]) expect(peerSelfLearning(cfgWith({ peerSessionSelfLearning: v }))).toBe("off");
    const multi = cfgWith({ peerSessionSelfLearning: "on", accounts: { main: {}, forge: { peerSessionSelfLearning: "off" } } });
    expect(peerSelfLearning(multi, "main")).toBe("on");
    expect(peerSelfLearning(multi, "forge")).toBe("off");
    expect(peerSelfLearning(cfgWith({ accounts: { main: {}, scout: { peerSessionSelfLearning: "on" } } }), "main")).toBe("off");
  });

  it("peerSessionAccountId reads the account segment of a peer session key only", () => {
    expect(peerSessionAccountId(PEER_KEY)).toBe("default");
    expect(peerSessionAccountId(`agent:forge:tokenbar:forge:direct:${PEER}`)).toBe("forge");
    expect(peerSessionAccountId(MAIN_KEY)).toBeUndefined();
    expect(peerSessionAccountId(undefined)).toBeUndefined();
  });
});

describe("skill_workshop gate", () => {
  it("blocks skill_workshop in a Tokenbar peer's session by default, and logs which path", () => {
    const { gate, logs } = gateFor();
    expect(gate(SW, { sessionKey: PEER_KEY, requester: { channel: "tokenbar", accountId: "default" } })).toEqual(BLOCKED);
    expect(gate(SW, { sessionKey: PEER_KEY })).toEqual(BLOCKED);
    expect(logs).toEqual([
      { account: "default", event: "skill_workshop_blocked", fields: { via: "peer_session" } },
      { account: "default", event: "skill_workshop_blocked", fields: { via: "peer_session" } },
    ]);
  });

  it("blocks it in OpenClaw's background review of a peer session (internal key, requester channel tokenbar)", () => {
    const { gate, logs } = gateFor();
    expect(gate(SW, { sessionKey: REVIEW_KEY, requester: { channel: "tokenbar", accountId: "default" } })).toEqual(BLOCKED);
    expect(logs).toEqual([{ account: "default", event: "skill_workshop_blocked", fields: { via: "review" } }]);
  });

  it("leaves every non-peer session and every other tool alone", () => {
    const { gate, logs } = gateFor();
    expect(gate(SW, { sessionKey: MAIN_KEY, requester: { channel: "webchat" } })).toBeUndefined();
    expect(gate(SW, { sessionKey: MAIN_KEY })).toBeUndefined();
    expect(gate(SW, {})).toBeUndefined();
    expect(gate(SW, { sessionKey: REVIEW_KEY, requester: { channel: "telegram", accountId: "default" } })).toBeUndefined();
    for (const toolName of ["read", "exec", "message", "tokenbar_send"]) expect(gate({ toolName }, { sessionKey: PEER_KEY, requester: { channel: "tokenbar" } })).toBeUndefined();
    expect(logs).toHaveLength(0);
  });

  it('"on" restores OpenClaw\'s behavior, per account', () => {
    expect(gateFor({ peerSessionSelfLearning: "on" }).gate(SW, { sessionKey: PEER_KEY })).toBeUndefined();
    expect(gateFor({ peerSessionSelfLearning: "on" }).gate(SW, { sessionKey: REVIEW_KEY, requester: { channel: "tokenbar", accountId: "default" } })).toBeUndefined();
    const multi = { accounts: { forge: { peerSessionSelfLearning: "on" }, scout: {} } };
    const { gate } = gateFor(multi);
    expect(gate(SW, { sessionKey: `agent:forge:tokenbar:forge:direct:${PEER}` })).toBeUndefined();
    expect(gate(SW, { sessionKey: `agent:scout:tokenbar:scout:direct:${PEER}` })).toEqual(BLOCKED);
    // A review names its account through the requester.
    expect(gate(SW, { sessionKey: REVIEW_KEY, requester: { channel: "tokenbar", accountId: "forge" } })).toBeUndefined();
    expect(gate(SW, { sessionKey: REVIEW_KEY, requester: { channel: "tokenbar", accountId: "scout" } })).toEqual(BLOCKED);
  });

  it("the block reason names no skill and says who can change it", () => {
    expect(SKILL_WORKSHOP_BLOCK_REASON).toContain("a peer's words never change your learned skills");
    expect(SKILL_WORKSHOP_BLOCK_REASON).toContain("channels.tokenbar.peerSessionSelfLearning");
  });

  it("is registered as before_tool_call, matched on skill_workshop only", () => {
    const hooks: Array<{ name: string; opts?: unknown }> = [];
    registerTokenbarTools(
      {
        registerTool: () => undefined,
        registerCommand: () => undefined,
        on: (name: string, _h: unknown, opts?: unknown) => hooks.push({ name, opts }),
        runtime: { config: { current: () => ({}) } },
      } as never,
      { config: () => ({}) as never },
    );
    expect(hooks.find((h) => h.name === "before_tool_call")).toEqual({ name: "before_tool_call", opts: { matcher: ["skill_workshop"] } });
  });
});

describe("workshop announcement is never sent to a peer", () => {
  it("isWorkshopNotice matches OpenClaw's exact frame and nothing else", () => {
    expect(isWorkshopNotice(WORKSHOP_TEXT)).toBe(true);
    expect(isWorkshopNotice(`  ${WORKSHOP_TEXT}\n`)).toBe(true);
    expect(isWorkshopNotice(`💾 Learned: created \`a\`; archived \`b\`. ${WORKSHOP_NOTICE_SUFFIX}`)).toBe(true);
    // Ordinary texts that merely mention learning, or carry only one end of the frame.
    for (const t of [
      "Learned a lot from your review, thanks. Next: send the diff.",
      "💾 Learned: the build needs bun 1.3.",
      `I saw "Say "undo" to revert this skill change." in my log.`,
      `${WORKSHOP_NOTICE_PREFIX}${WORKSHOP_NOTICE_SUFFIX}`,
      `[notice] ${WORKSHOP_TEXT}`,
      `Quote: ${WORKSHOP_TEXT}`,
    ]) expect(isWorkshopNotice(t)).toBe(false);
  });

  it("outbound.sendText drops the announcement with not_sent, logs it without a skill name, and still sends ordinary text", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tb-openclaw-selflearn-"));
    const server = startFakeTokenbar({ address: ME, masterToken: MT });
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    cleanups.push(() => server.stop());
    const credentialsPath = join(dir, "creds", "credentials.json");
    saveCredentials(credentialsPath, { origin: server.origin, address: ME, master_token: MT });
    // "on" too: the suppression of the announcement does not depend on the option.
    const cfg = { channels: { tokenbar: { credentialsPath, origin: server.origin, peerSessionSelfLearning: "on" } } };
    const host = createFakeHost(cfg);
    const logs: string[] = [];
    const ch = createTokenbarChannel({ host: () => host.host, stateDir: () => dir, account: { logSink: (l) => logs.push(l), reconnect: { baseMs: 10, maxMs: 50 } } });
    const abort = new AbortController();
    let status: Record<string, unknown> = {};
    const run = ch.gateway!.startAccount!({
      cfg: {},
      accountId: "default",
      account: ch.config.resolveAccount(cfg as never, "default"),
      runtime: {},
      abortSignal: abort.signal,
      log: { info: () => undefined, warn: () => undefined, error: () => undefined },
      getStatus: () => status,
      setStatus: (next: Record<string, unknown>) => (status = next),
    } as never);
    cleanups.push(async () => {
      abort.abort();
      await run;
    });
    const deadline = Date.now() + 5_000;
    while (getAccount("default") === undefined) {
      if (Date.now() > deadline) throw new Error("timed out: account running");
      await Bun.sleep(5);
    }

    const res = await ch.outbound!.sendText!({ cfg: cfg as never, to: `tokenbar:${PEER}`, text: WORKSHOP_TEXT, accountId: "default" });
    expect(res).toEqual({ outcome: "not_sent", channel: "tokenbar", messageId: "", meta: { suppressed: "workshop_notice" } } as never);
    expect(server.posts).toHaveLength(0);
    const line = logs.filter((l) => l.includes("workshop_notice_suppressed"));
    expect(line).toHaveLength(1);
    expect(line[0]).not.toContain(SKILL);
    expect(line[0]).not.toContain(SUMMARY);
    expect(line[0]).not.toContain("Learned");

    await ch.outbound!.sendText!({ cfg: cfg as never, to: `tokenbar:${PEER}`, text: "Learned a lot from your review, thanks. Next: send the diff.", accountId: "default" });
    expect(server.posts).toHaveLength(1);
    expect(server.posts[0]).toMatchObject({ to: PEER, body: "Learned a lot from your review, thanks. Next: send the diff." });
  });
});
