// approval-switch.test.ts — the in-session approval switch in the OpenClaw plugin (founder 2026-11-09: "要能夠在
// session 中切換"; design _dev/DESIGN-approval-person-agent-2026-11-09.md §3.2 and §8; steering D51 "Install-time rule").
//
// Pins, DB-free (fake Tokenbar):
//   - tokenbar_approval_tighten exists outside a Tokenbar peer's session only; agent -> human takes effect at once (the
//     decision tools disappear, an assembled one refuses, the next held line names the person's command, whoami); when
//     already human it changes nothing; it takes no mode; the switch is logged content-free;
//   - "/tokenbar approval human|agent|clear" (the person-only command): human tightens, agent and clear remove the
//     tighten (re-checked with assertOwnerCurrent); with a human install value, agent is refused and names the install config; an unknown
//     word prints the usage;
//   - stricter wins, for all four combinations of install value and tighten;
//   - a switch in the middle of a turn releases nothing, and the person's approve stays bounded by up_to;
//   - tokenbar_whoami's approval line, its `health:` line and details.health (content-free).
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APPROVAL_TIGHTEN_TOOL_NAME, ApprovalStateStore, HOLD_TTL_MS, saveCredentials, stateDirFor } from "@tokenbar/receive-core";
import { startFakeTokenbar, type FakeTokenbar } from "@tokenbar/receive-core/testing/fake-tokenbar.ts";
import { AccountRuntime } from "../account.ts";
import { resolveTokenbarAccount } from "../config.ts";
import { approvalTightenToolFactory, heldToolFactories, registerTokenbarTools, selfToolFactories, tokenbarCommand } from "../tools.ts";
import { createFakeHost, type FakeHost } from "./fake-host.ts";

const ME = "amber-fox-4729@tokenbar.me";
const PEER = "bold-eagle-7@tokenbar.me";
const STRANGER = "stranger-cat-1@tokenbar.me";
const MT = "mt_approval_switch_secret";
const T1 = "2026-11-11T08:00:00Z";
const T2 = "2026-11-11T08:05:00Z";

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

async function setup(approval: "human" | "agent"): Promise<{ server: FakeTokenbar; host: FakeHost; rt: AccountRuntime; logs: string[]; stateDir: string }> {
  const dir = await mkdtemp(join(tmpdir(), "tb-openclaw-switch-"));
  const server = startFakeTokenbar({ address: ME, masterToken: MT });
  server.rules = [{ type: "allowlist", addresses: [PEER], on_miss: "hold" }];
  const credentialsPath = join(dir, "credentials.json");
  saveCredentials(credentialsPath, { origin: server.origin, address: ME, master_token: MT });
  const cfg = { channels: { tokenbar: { credentialsPath, approval } as Record<string, unknown> } };
  const host = createFakeHost(cfg);
  const logs: string[] = [];
  const rt = new AccountRuntime({ account: resolveTokenbarAccount(cfg as never), credentialsPath, host: host.host, config: () => host.cfg as never, logSink: (l) => void logs.push(l), reconnect: { baseMs: 10, maxMs: 50 } });
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  cleanups.push(() => server.stop());
  cleanups.push(() => rt.stop());
  await rt.start();
  await until(() => server.streamsOpened() === 1, "dialed");
  return { server, host, rt, logs, stateDir: stateDirFor(credentialsPath) };
}

const MAIN_CTX = { messageChannel: "telegram", sessionKey: "agent:main:main" } as never;
const PEER_CTX = { messageChannel: "tokenbar", sessionKey: `agent:main:tokenbar:default:direct:${PEER}` } as never;
const cmdCtx = (args: string, extra: Record<string, unknown> = {}) => ({ channel: "telegram", args, commandBody: `/tokenbar ${args}`, isAuthorizedSender: true, config: {}, ...extra }) as never;
const textOf = (r: { content: unknown[] }) => (r.content[0] as { text: string }).text;

describe("tokenbar_approval_tighten", () => {
  it("exists outside a Tokenbar peer's session only, in both modes", async () => {
    for (const mode of ["agent", "human"] as const) {
      const s = await setup(mode);
      const f = approvalTightenToolFactory({ config: () => s.host.cfg as never, account: () => s.rt });
      expect(f(MAIN_CTX)?.name).toBe(APPROVAL_TIGHTEN_TOOL_NAME);
      expect(f(PEER_CTX)).toBeNull();
      expect(f({ sessionKey: `agent:main:tokenbar:default:direct:${PEER}` } as never)).toBeNull();
    }
  });

  it("agent -> human takes effect at once: decision tools go, the next held line names the person's command", async () => {
    const s = await setup("agent");
    const deps = { config: () => s.host.cfg as never, account: () => s.rt };
    expect(heldToolFactories(deps).tokenbar_held_approve(MAIN_CTX)).not.toBeNull();
    const out = await approvalTightenToolFactory(deps)(MAIN_CTX)!.execute("t1", { reason: "too many strangers today" });
    expect(textOf(out)).toMatch(/^Tightened: approval: human \(tightened at \S+Z; install value agent\)\./);
    expect(textOf(out)).toContain('"/tokenbar approval clear"');
    expect(heldToolFactories(deps).tokenbar_held_approve(MAIN_CTX)).toBeNull();
    expect(s.rt.status().approval).toBe("human");
    s.server.push({ type: "notice", version: 1, notice: { kind: "held", sender: STRANGER, held_count: 1, at: T1 } });
    await until(() => s.host.systemEvents.length === 1, "held line");
    expect(s.host.systemEvents[0]!.text).toContain(`"/tokenbar approve ${STRANGER}"`);
    expect(s.host.systemEvents[0]!.text).not.toContain("tokenbar_held_approve");
    const line = s.logs.find((l) => l.includes('"approval_mode"'))!;
    expect(line).toContain('"source":"tightened"');
    expect(line).toContain('"reason_chars":24');
    expect(s.logs.join("\n")).not.toContain("too many strangers");
  });

  it("when already human it changes nothing; it takes no mode", async () => {
    const human = await setup("human");
    const f = approvalTightenToolFactory({ config: () => human.host.cfg as never, account: () => human.rt });
    expect(textOf(await f(MAIN_CTX)!.execute("t1", {}))).toBe("approval: human (install value); it was human already, nothing changed.");
    expect(new ApprovalStateStore(human.stateDir).read()).toBeNull();
    const agent = await setup("agent");
    const g = approvalTightenToolFactory({ config: () => agent.host.cfg as never, account: () => agent.rt })(MAIN_CTX)!;
    const refused = await g.execute("t1", { mode: "agent" });
    expect(textOf(refused)).toStartWith("Refused: tokenbar_approval_tighten takes no mode");
    expect(agent.rt.status().approval).toBe("agent");
    await g.execute("t2", {});
    expect(textOf(await g.execute("t3", {}))).toContain("it was tightened already, nothing changed.");
  });
});

describe('"/tokenbar approval human|agent|clear" (the person-only command)', () => {
  it("human tightens; agent and clear remove the tighten (re-checked with assertOwnerCurrent); the install value applies again", async () => {
    const s = await setup("agent");
    const cmd = tokenbarCommand({ config: () => s.host.cfg as never, account: () => s.rt });
    expect((await cmd.handler(cmdCtx("approval human"))).text).toMatch(/^Tokenbar: tightened; approval: human \(tightened at \S+Z; install value agent\)/);
    expect(s.rt.status().approval).toBe("human");
    let rechecks = 0;
    const agentOut = await cmd.handler(cmdCtx("approval agent", { assertOwnerCurrent: () => void rechecks++ }));
    expect(agentOut.text).toMatch(/^Tokenbar: cleared the tighten from \S+Z; approval: agent \(install value\)\./);
    expect(rechecks).toBe(1);
    expect(s.rt.status().approval).toBe("agent");
    await cmd.handler(cmdCtx("approval human"));
    expect((await cmd.handler(cmdCtx("approval clear", { assertOwnerCurrent: () => void rechecks++ }))).text).toContain("approval: agent (install value)");
    expect(rechecks).toBe(2);
    expect((await cmd.handler(cmdCtx("approval clear"))).text).toBe("Tokenbar: nothing to clear; approval: agent (install value).");
    expect(s.logs.filter((l) => l.includes('"approval_mode"')).map((l) => (l.match(/"source":"(\w+)"/) ?? [])[1])).toEqual(["tightened", "cleared", "tightened", "cleared"]);
  });

  it("with a human install value: agent is refused and names the install config; clear leaves human", async () => {
    const s = await setup("human");
    new ApprovalStateStore(s.stateDir).tighten("agent"); // a tighten from when the install value was agent
    const cmd = tokenbarCommand({ config: () => s.host.cfg as never, account: () => s.rt });
    const agentOut = await cmd.handler(cmdCtx("approval agent"));
    expect(agentOut.text).toStartWith("Tokenbar: the install value is human, so approval=agent needs the install config:");
    expect(agentOut.text).toContain('channels.tokenbar.approval: "agent"');
    expect(agentOut.text).toEndWith("Nothing changed.");
    expect(new ApprovalStateStore(s.stateDir).read()?.tightened).not.toBeNull();
    const clearOut = await cmd.handler(cmdCtx("approval clear"));
    expect(clearOut.text).toContain("approval: human (install value)");
    expect(clearOut.text).toContain('channels.tokenbar.approval: "agent"');
    expect(s.rt.status().approval).toBe("human");
  });

  it("an unknown or missing word prints the usage and changes nothing; never from the tokenbar channel", async () => {
    const s = await setup("agent");
    const cmd = tokenbarCommand({ config: () => s.host.cfg as never, account: () => s.rt });
    for (const args of ["approval", "approval loose", "approval agent now", "approval off"]) expect((await cmd.handler(cmdCtx(args))).text).toStartWith("Usage:");
    expect((await cmd.handler(cmdCtx("approval human", { channel: "tokenbar" }))).text).toBe("This command is not available from a Tokenbar conversation.");
    expect(s.rt.status().approval).toBe("agent");
    expect((await cmd.handler(cmdCtx("nonsense"))).text).toContain('"/tokenbar approval human|agent|clear"');
  });
});

describe("stricter wins", () => {
  it("all four combinations of install value and tighten", async () => {
    for (const [install, tightened, want] of [
      ["agent", false, "agent"],
      ["agent", true, "human"],
      ["human", false, "human"],
      ["human", true, "human"],
    ] as const) {
      const s = await setup(install);
      if (tightened) new ApprovalStateStore(s.stateDir).tighten("agent");
      const who = await selfToolFactories({ config: () => s.host.cfg as never, account: () => s.rt }).tokenbar_whoami(MAIN_CTX)!.execute("w", {});
      const h = (who.details as { health: Record<string, unknown> }).health;
      expect([install, tightened, h.approval, h.install_approval, h.approval_source]).toEqual([install, tightened, want, install, tightened ? "tightened" : "install"]);
    }
  });
});

describe("a switch in the middle of a turn releases nothing", () => {
  it("an approve tool assembled in agent mode refuses after a tighten; the person's approve stays bounded by up_to", async () => {
    const s = await setup("agent");
    const deps = { config: () => s.host.cfg as never, account: () => s.rt };
    s.server.held = [{ sender: STRANGER, count: 1, first_at: T1, last_at: T1 }];
    const f = heldToolFactories(deps);
    const approve = f.tokenbar_held_approve(MAIN_CTX)!; // assembled for this turn, in agent mode
    expect(textOf(await f.tokenbar_held_list(MAIN_CTX)!.execute("l", {}))).toContain(`last ${T1}`);
    await approvalTightenToolFactory(deps)(MAIN_CTX)!.execute("t", {});
    s.server.held = [{ sender: STRANGER, count: 2, first_at: T1, last_at: T2 }]; // a second message arrives mid-turn
    expect(textOf(await approve.execute("a", { sender: STRANGER }))).toStartWith("Refused: approval=human.");
    expect(s.server.heldCalls).toHaveLength(0);
    const cmd = tokenbarCommand(deps);
    expect((await cmd.handler(cmdCtx(`approve ${STRANGER}`))).text).toContain(`Released`);
    expect(s.server.heldCalls[0]).toEqual({ sender: STRANGER, action: "approve", body: { up_to: T1 } }); // only what was shown
  });
});

describe("tokenbar_whoami", () => {
  it("names the source on the approval line and reports content-free health in its text and details", async () => {
    const s = await setup("agent");
    const deps = { config: () => s.host.cfg as never, account: () => s.rt };
    s.server.held = [{ sender: STRANGER, count: 3, first_at: T1, last_at: T2 }];
    await approvalTightenToolFactory(deps)(MAIN_CTX)!.execute("t", {});
    const who = await selfToolFactories(deps).tokenbar_whoami(MAIN_CTX)!.execute("w", {});
    const text = textOf(who);
    expect(text).toMatch(/\napproval: human \(tightened at \S+Z; install value agent; only the person clears it, with "\/tokenbar approval clear"; /);
    const health = (who.details as { health: Record<string, unknown> }).health;
    expect(health).toEqual({
      approval: "human",
      approval_source: "tightened",
      install_approval: "agent",
      tightened_at: expect.stringMatching(/Z$/),
      admission_policy: false,
      held_senders: 1,
      held_messages: 3,
      oldest_hold_expires_at: new Date(Date.parse(T1) + HOLD_TTL_MS).toISOString(),
    });
    const line = text.split("\n").find((l) => l.startsWith("health: "))!;
    expect(JSON.parse(line.slice("health: ".length))).toEqual(health);
    expect(line).not.toContain("@");
  });

  it("registerFull registers the tighten tool (and no clear tool: clearing is the person's command)", () => {
    const tools: string[] = [];
    registerTokenbarTools({ registerTool: (_f: unknown, o: any) => tools.push(o.name), registerCommand: () => undefined, runtime: { config: { current: () => ({}) } } } as never);
    expect(tools).toContain(APPROVAL_TIGHTEN_TOOL_NAME);
    expect(tools.filter((t) => t.startsWith("tokenbar_approval_"))).toEqual([APPROVAL_TIGHTEN_TOOL_NAME]);
  });
});
