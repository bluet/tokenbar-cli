// heartbeat.test.ts — a Tokenbar system line (held notice, declined turn) wakes the bound agent through
// OpenClaw's notification wake, whether or not that agent has a heartbeat cadence; the operator is warned
// once only when the host still cannot wake it.
//
// Mechanism (OpenClaw 2026.10.8 dist, read 2026-11-05): the plugin's requestHeartbeat goes to the heartbeat
// scheduler (heartbeat-runner-scheduler-*.mjs run). For an agent with no cadence it answers skipped/"disabled"
// unless the agent is in the configured roster (heartbeat-wake-policy-*.mjs isConfiguredHeartbeatAgent →
// agent-roster-*.mjs listAgentIds) AND isTargetedUnscheduledWake holds. That admits source
// "notifications-event" with a sessionKey and intent "event" + reason "notifications-event", the shape the
// host itself uses for a forwarded device notification (server-node-events-*.mjs). Source "other" is never
// admitted. resolveHeartbeatWakeStage (heartbeat-runner-run-*.mjs) applies the same two checks.
//
// Pins:
//   - every wake is exactly {source: "notifications-event", intent: "event", reason: "notifications-event"}
//     for the bound agent and its main session, never another agent (the VM shape:
//     agents.defaults.heartbeat.agentId names a different agent), for declined lines and held notices;
//   - a fleet whose defaults.heartbeat has no cadence key and no agent has its own block (the shape of the
//     operator's real fleet) gets the same wake, no warning;
//   - wakeGap mirrors listAgentIds: an agent outside the configured roster is the one case still dropped,
//     and only that case logs one `system_event_cannot_wake` warning per account.
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveCredentials } from "@tokenbar/receive-core";
import { inboxItem, startFakeTokenbar, type FakeTokenbar } from "@tokenbar/receive-core/testing/fake-tokenbar.ts";
import { AccountRuntime } from "../account.ts";
import { resolveTokenbarAccount } from "../config.ts";
import { wakeGap } from "../heartbeat.ts";
import { createFakeHost, type FakeHost } from "./fake-host.ts";

const ME = "scout-agent-3@tokenbar.me";
const PEER = "tbtest-agent-1@tokenbar.me";
const STRANGER = "stranger-cat-1@tokenbar.me";
const STRANGER2 = "stranger-dog-2@tokenbar.me";
const MT = "mt_scout_secret_master_token";
const WARN = "system_event_cannot_wake";
const NOTIFICATION_WAKE = { source: "notifications-event", intent: "event", reason: "notifications-event" } as const;

/** The live VM's agents block: two agents, heartbeat ownership given to tbtest only. */
const VM_AGENTS = { defaults: { heartbeat: { agentId: "tbtest" } }, entries: { tbtest: {}, scout: {} } };
/** The operator's fleet shape: several agents, a defaults.heartbeat block with no cadence key, no per-agent block. */
const FLEET_AGENTS = { defaults: { heartbeat: { target: "none" } }, entries: Object.fromEntries(["main", "forge", "scout", "ops"].map((id) => [id, {}])) };

const cfgOf = (agents: unknown) => ({ agents }) as never;

describe("wakeGap mirrors OpenClaw's configured-agent check for an unscheduled wake", () => {
  it("any agent in the entries roster is wakeable, heartbeat-enabled or not (the live VM)", () => {
    expect(wakeGap(cfgOf(VM_AGENTS), "tbtest")).toBeNull();
    expect(wakeGap(cfgOf(VM_AGENTS), "scout")).toBeNull();
    expect(wakeGap(cfgOf(VM_AGENTS), "Scout")).toBeNull();
    for (const id of Object.keys(FLEET_AGENTS.entries)) expect(wakeGap(cfgOf(FLEET_AGENTS), id)).toBeNull();
  });

  it("a cadence of 0 does not matter: the agent is still configured", () => {
    expect(wakeGap(cfgOf({ defaults: { heartbeat: { every: "0m" } }, entries: { solo: {} } }), "solo")).toBeNull();
  });

  it("no roster at all: only the implicit main agent exists", () => {
    expect(wakeGap({} as never, "main")).toBeNull();
    expect(wakeGap({} as never, "ops")).toEqual({ configKey: "agents.entries.ops" });
  });

  it("an agent outside an owned roster (an implicit main, an empty roster) cannot be woken", () => {
    expect(wakeGap(cfgOf(VM_AGENTS), "main")).toEqual({ configKey: "agents.entries.main" });
    expect(wakeGap(cfgOf({ entries: {} }), "main")).toEqual({ configKey: "agents.entries.main" });
  });

  it("the list roster form", () => {
    const agents = { list: [{ id: "tbtest" }, { id: "scout" }] };
    expect(wakeGap(cfgOf(agents), "scout")).toBeNull();
    expect(wakeGap(cfgOf(agents), "main")).toEqual({ configKey: "agents.list" });
  });
});

// ── runtime: the line, the wake and the warning ─────────────────────────────────────────────────────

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

interface Setup {
  readonly server: FakeTokenbar;
  readonly host: FakeHost;
  readonly logs: Array<Record<string, unknown>>;
  readonly main: string;
}

/** Account "scout" bound to `agentId` (unbound when undefined: the route falls back to main). */
async function setup(agentId: string | undefined, agents: unknown = VM_AGENTS): Promise<Setup> {
  const dir = await mkdtemp(join(tmpdir(), "tb-openclaw-hb-"));
  const server = startFakeTokenbar({ address: ME, masterToken: MT });
  server.rules = [{ type: "allowlist", addresses: [PEER], on_miss: "hold" }];
  const credentialsPath = join(dir, "scout.json");
  saveCredentials(credentialsPath, { origin: server.origin, address: ME, master_token: MT });
  const cfg = {
    agents,
    bindings: agentId === undefined ? [] : [{ agentId, match: { channel: "tokenbar", accountId: "scout" } }],
    channels: { tokenbar: { accounts: { scout: { credentialsPath } } } },
  };
  const host = createFakeHost(cfg);
  const logs: Array<Record<string, unknown>> = [];
  const rt = new AccountRuntime({
    account: resolveTokenbarAccount(cfg as never, "scout"),
    credentialsPath,
    host: host.host,
    config: () => host.cfg as never,
    logSink: (line) => logs.push(JSON.parse(line)),
    reconnect: { baseMs: 10, maxMs: 50 },
  });
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  cleanups.push(() => server.stop());
  cleanups.push(() => rt.stop());
  await rt.start();
  await until(() => server.streamsOpened() === 1, "stream dialed");
  return { server, host, logs, main: `agent:${agentId ?? "main"}:main` };
}

async function decline(s: Setup, body: string): Promise<void> {
  s.host.mode = "drop";
  const before = s.host.systemEvents.length;
  const item = inboxItem({ from: PEER, body });
  s.server.deliver(item);
  await until(() => s.host.systemEvents.length > before, `declined line for ${item.id}`);
}

async function held(s: Setup, sender: string): Promise<void> {
  const before = s.host.systemEvents.length;
  s.server.push({ type: "notice", version: 1, notice: { kind: "held", sender, held_count: 1, at: "2026-11-05T23:18:00Z" } });
  await until(() => s.host.systemEvents.length > before, `held line for ${sender}`);
}

const warnings = (s: Setup) => s.logs.filter((l) => l.event === WARN);

/** One wake per line, each the notification wake for exactly this agent and its main session. */
function expectNotificationWakes(s: Setup, agentId: string, lines: number): void {
  expect(s.host.heartbeats).toHaveLength(lines);
  for (const hb of s.host.heartbeats) expect(hb).toEqual({ ...NOTIFICATION_WAKE, agentId, sessionKey: s.main });
}

describe("a system line for an agent with no heartbeat cadence", () => {
  it("declined turns: the line is queued for scout and woken with the notification wake (never tbtest), no warning", async () => {
    const s = await setup("scout");
    await decline(s, "first");
    await decline(s, "second");
    expect(s.host.pending("scout", s.main)).toHaveLength(1);
    expect(s.host.pending("scout", s.main)[0]!.text).toContain("2 direct message(s)");
    expectNotificationWakes(s, "scout", 2);
    expect(s.host.systemEvents.every((e) => e.options.agentId === "scout")).toBe(true);
    expect(warnings(s)).toHaveLength(0);
  });

  it("held notices: the same wake, no warning", async () => {
    const s = await setup("scout");
    await held(s, STRANGER);
    await held(s, STRANGER2);
    expect(s.host.pending("scout", s.main)).toHaveLength(2);
    expectNotificationWakes(s, "scout", 2);
    expect(warnings(s)).toHaveLength(0);
  });

  it("a fleet with no heartbeat cadence anywhere: the bound agent is woken, no warning", async () => {
    const s = await setup("forge", FLEET_AGENTS);
    await held(s, STRANGER);
    await decline(s, "one");
    expect(s.host.pending("forge", s.main)).toHaveLength(2);
    expectNotificationWakes(s, "forge", 2);
    expect(warnings(s)).toHaveLength(0);
  });
});

describe("a system line for a heartbeat-enabled agent", () => {
  it("uses the same notification wake, with no warning", async () => {
    const s = await setup("tbtest");
    await decline(s, "one");
    await held(s, STRANGER);
    expect(s.host.pending("tbtest", s.main)).toHaveLength(2);
    expectNotificationWakes(s, "tbtest", 2);
    expect(warnings(s)).toHaveLength(0);
  });
});

describe("a system line for an agent outside the configured roster", () => {
  it("is still queued and the wake still sent, and one warning per account names the agent and key", async () => {
    // Unbound account, roster without main: the route falls back to main, which OpenClaw cannot wake.
    const s = await setup(undefined);
    await held(s, STRANGER);
    await decline(s, "after the held line");
    expect(s.host.pending("main", s.main)).toHaveLength(2);
    expectNotificationWakes(s, "main", 2);
    const w = warnings(s);
    expect(w).toHaveLength(1);
    expect(w[0]).toMatchObject({ level: "warn", account_id: "scout", agent_id: "main", config_key: "agents.entries.main" });
  });
});
