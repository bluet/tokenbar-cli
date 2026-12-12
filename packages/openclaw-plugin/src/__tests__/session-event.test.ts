// session-event.test.ts — a Tokenbar line on OpenClaw 2026.11.5, where `requestHeartbeat` is gone and a plugin asks
// for a turn with `captureSessionEventTarget` + `enqueueSessionEvent` (installed docs/plugins/sdk-runtime/
// state-and-system.md :68-117; docs/plugins/sdk-migration/removed-surfaces.md :74), and the feature check that keeps
// an older host on the queued line + notification wake (heartbeat.test.ts pins that path in full).
//
// Read from the installed 2026.11.5 dist (not run on a live gateway):
//   - the runtime fixes the source to "plugin" (loader-runtime-load-*.mjs :198-214), so the plugin passes none;
//   - the turn's body is the line itself (session-event-handoff-*.mjs buildSessionEventContext, BodyForAgent), and a
//     session-event turn reads only its own occurrence, not passive lines (get-reply-*.mjs :2410), so the line is
//     not also queued passively;
//   - every enqueueSessionEvent is its own turn: only an identical text still pending is refused
//     (session-event-handoff-*.mjs :338-345, system-events-*.mjs :131-134), so the account keeps one turn per line
//     open and spaces them (account.ts #noticeTurn, heartbeat.ts NOTICE_TURN_SPACING_MS);
//   - an agent outside the configured roster throws `Unknown agent id` (agent-scope-config-*.mjs :217-219), a missing
//     main session resolves `accepted` {ok: false} (session-event-handoff-*.mjs :764, :684-687) unless the event
//     carries `createIfMissing: true`, which the plugin facade passes through (loader-runtime-load-*.mjs :198-214);
//   - a capture of an absent session succeeds with an empty session id (session-event-target-*.mjs :181), and the
//     receipt's `settled` carries status, executionStarted and error (config-contracts-*.d.ts SessionEventOutcome).
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveCredentials } from "@tokenbar/receive-core";
import { inboxItem, startFakeTokenbar, type FakeTokenbar } from "@tokenbar/receive-core/testing/fake-tokenbar.ts";
import { AccountRuntime } from "../account.ts";
import { resolveTokenbarAccount } from "../config.ts";
import { createFakeHost, type FakeHost, type FakeHostOptions } from "./fake-host.ts";

const ME = "scout-agent-3@tokenbar.me";
const PEER = "tbtest-agent-1@tokenbar.me";
const STRANGER = "stranger-cat-1@tokenbar.me";
const STRANGER2 = "stranger-dog-2@tokenbar.me";
const MT = "mt_scout_secret_master_token";
const NOTIFICATION_WAKE = { source: "notifications-event", intent: "event", reason: "notifications-event" } as const;
/** The live VM's agents block: two agents, no main. */
const VM_AGENTS = { defaults: { heartbeat: { agentId: "tbtest" } }, entries: { tbtest: {}, scout: {} } };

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
  readonly rt: AccountRuntime;
  readonly logs: Array<Record<string, unknown>>;
  readonly trace: string[];
}

interface SetupOptions extends FakeHostOptions {
  /** The agent the account is bound to; undefined: unbound (the route falls back to main, outside VM_AGENTS). */
  readonly agentId?: string | undefined;
  readonly approval?: "agent" | "human";
  readonly spacingMs?: number;
}

async function setup(o: SetupOptions = {}): Promise<Setup> {
  const agentId = "agentId" in o ? o.agentId : "scout";
  const dir = await mkdtemp(join(tmpdir(), "tb-openclaw-se-"));
  const server = startFakeTokenbar({ address: ME, masterToken: MT });
  server.rules = [{ type: "allowlist", addresses: [PEER], on_miss: "hold" }];
  const credentialsPath = join(dir, "scout.json");
  saveCredentials(credentialsPath, { origin: server.origin, address: ME, master_token: MT });
  const cfg = {
    agents: VM_AGENTS,
    bindings: agentId === undefined ? [] : [{ agentId, match: { channel: "tokenbar", accountId: "scout" } }],
    channels: { tokenbar: { accounts: { scout: { credentialsPath, ...(o.approval !== undefined ? { approval: o.approval } : {}) } } } },
  };
  const trace = o.trace ?? [];
  const host = createFakeHost(cfg, {
    shape: o.shape ?? "2026.11.5",
    trace,
    ...(o.withRequestHeartbeat ? { withRequestHeartbeat: true } : {}),
    ...(o.missingSessions !== undefined ? { missingSessions: o.missingSessions } : {}),
    ...(o.sessionEntries !== undefined ? { sessionEntries: o.sessionEntries } : {}),
  });
  const logs: Array<Record<string, unknown>> = [];
  const rt = new AccountRuntime({
    account: resolveTokenbarAccount(cfg as never, "scout"),
    credentialsPath,
    host: host.host,
    config: () => host.cfg as never,
    logSink: (line) => logs.push(JSON.parse(line)),
    reconnect: { baseMs: 10, maxMs: 50 },
    noticeTurnSpacingMs: o.spacingMs ?? 50,
    // Marks the held line's asynchronous work (GET /me/held, approval agent) in the same order log as the capture.
    fetch: (async (input: Request | string | URL, init?: RequestInit) => {
      const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
      if (url.pathname === "/me/held") trace.push("GET /me/held");
      return fetch(input as never, init);
    }) as typeof fetch,
  });
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  cleanups.push(() => server.stop());
  cleanups.push(() => rt.stop());
  await rt.start();
  await until(() => server.streamsOpened() === 1, "stream dialed");
  return { server, host, rt, logs, trace };
}

const lines = (s: Setup) => s.host.sessionEvents.length + s.host.systemEvents.length;

/** A held notice for `sender`; waits until the account has handled it (a line, or a refusal logged). */
async function held(s: Setup, sender: string, count = 1): Promise<void> {
  const before = lines(s) + refused(s).length;
  s.server.push({ type: "notice", version: 1, notice: { kind: "held", sender, held_count: count, at: `2026-11-19T10:0${count % 10}:00Z` } });
  await until(() => lines(s) + refused(s).length > before, `held line for ${sender}`);
}

/** A message from PEER that OpenClaw's loop guard declines; waits until its hand-off was logged declined. */
async function decline(s: Setup, body: string): Promise<void> {
  s.host.mode = "drop";
  const item = inboxItem({ from: PEER, body });
  s.server.deliver(item);
  await until(() => s.logs.some((l) => l.event === "handed_off" && l.message_id === item.id && l.outcome === "declined"), `declined hand-off "${body}"`);
  await Bun.sleep(0); // the declined line is posted right after the log line
}

const refused = (s: Setup) => s.logs.filter((l) => l.event === "system_event_refused");
const warnings = (s: Setup) => s.logs.filter((l) => l.event === "system_event_cannot_wake");

describe("the feature check at the call site", () => {
  it("a 2026.11.5 host: the line is one session-event turn, never a queued line or requestHeartbeat (even when the host still has it)", async () => {
    const s = await setup({ withRequestHeartbeat: true });
    await held(s, STRANGER);
    expect(s.host.sessionEvents).toHaveLength(1);
    expect(s.host.captures).toEqual([{ agentId: "scout", sessionKey: "agent:scout:main" }]);
    expect(s.host.heartbeats).toHaveLength(0);
    expect(s.host.systemEvents).toHaveLength(0);
  });

  it("an older host (requestHeartbeat, no enqueueSessionEvent): the queued line, replaced per contextKey, and the notification wake, as before", async () => {
    const s = await setup({ shape: "2026.10.8" });
    await held(s, STRANGER);
    await decline(s, "one");
    expect(s.host.systemEvents.map((e) => e.options)).toEqual([
      { agentId: "scout", sessionKey: "agent:scout:main", contextKey: `tokenbar:held:${STRANGER}`, replace: true },
      { agentId: "scout", sessionKey: "agent:scout:main", contextKey: `tokenbar:paused:${PEER}`, replace: true },
    ]);
    expect(s.host.heartbeats).toEqual([
      { ...NOTIFICATION_WAKE, agentId: "scout", sessionKey: "agent:scout:main" },
      { ...NOTIFICATION_WAKE, agentId: "scout", sessionKey: "agent:scout:main" },
    ]);
    expect(s.host.captures).toHaveLength(0);
    expect(s.host.sessionEvents).toHaveLength(0);
  });
});

describe("OpenClaw 2026.11.5: a Tokenbar line is a session-event turn", () => {
  it("P1/P3: the bound agent's main session, the line's contextKey, a captured target, and no source of its own", async () => {
    const s = await setup();
    await held(s, STRANGER);
    const [e] = s.host.sessionEvents;
    expect(Object.keys(e!.options).sort()).toEqual(["agentId", "contextKey", "createIfMissing", "deliveryContext", "expectedTarget", "sessionKey"]);
    expect(e!.options).toMatchObject({ agentId: "scout", sessionKey: "agent:scout:main", contextKey: `tokenbar:held:${STRANGER}` });
    // This fake host has no session-entry read: the answer stays in the session (line-route.test.ts).
    expect(e!.options.deliveryContext).toEqual({ channel: "webchat" });
    expect(refused(s)).toHaveLength(0);
    expect(warnings(s)).toHaveLength(0);
  });

  it("B3: the answer's route is the main session's stored route unless it is a Tokenbar peer, read after the capture", async () => {
    const peerRoute = { delivery: { kind: "external", route: {}, context: { channel: "tokenbar", to: PEER, accountId: "scout" }, origin: {} } };
    const s = await setup({ sessionEntries: { "agent:scout:main": peerRoute } });
    await held(s, STRANGER);
    expect(s.host.sessionEvents[0]!.options.deliveryContext).toEqual({ channel: "webchat" });
    expect(s.host.entryReads).toEqual([{ agentId: "scout", sessionKey: "agent:scout:main", readConsistency: "latest" }]);
    expect(s.logs.filter((l) => l.event === "line_answer_in_session").map((l) => [l.route, JSON.stringify(l).includes(PEER)])).toEqual([["tokenbar", false]]);

    const telegram = { channel: "telegram", to: "12345", accountId: "default" };
    const t = await setup({ sessionEntries: { "agent:scout:main": { delivery: { kind: "external", route: {}, context: telegram, origin: {} } } } });
    await held(t, STRANGER);
    expect(t.host.sessionEvents[0]!.options.deliveryContext).toEqual(telegram);

    const u = await setup({ sessionEntries: { "agent:scout:main": "throw" } });
    await held(u, STRANGER);
    expect(u.host.sessionEvents[0]!.options.deliveryContext).toEqual({ channel: "webchat" });
    expect(u.logs.filter((l) => l.event === "line_answer_in_session").map((l) => l.route)).toEqual(["unread"]);
  });

  it("P4: each line's text is exactly the text an older host queues", async () => {
    const run = async (shape: "2026.10.8" | "2026.11.5") => {
      const s = await setup({ shape });
      await held(s, STRANGER);
      await decline(s, "first");
      await until(() => lines(s) >= 2, "two lines");
      return shape === "2026.11.5" ? s.host.sessionEvents.map((e) => e.text) : s.host.systemEvents.map((e) => e.text);
    };
    const older = await run("2026.10.8");
    const current = await run("2026.11.5");
    expect(current).toEqual(older);
    expect(current).toHaveLength(2);
  });

  it("the target is captured before the held line's asynchronous work (GET /me/held, approval agent), then enqueued", async () => {
    const s = await setup({ approval: "agent" });
    await held(s, STRANGER);
    const order = s.trace.filter((t) => t === "capture" || t === "GET /me/held" || t === "enqueue");
    expect(order).toEqual(["capture", "GET /me/held", "enqueue"]);
  });

  it("an agent outside the roster: the refusal is logged, the line queued without a turn, one warning, and the receive path goes on", async () => {
    const s = await setup({ agentId: undefined }); // unbound: the route falls back to main, which VM_AGENTS lacks
    await held(s, STRANGER);
    await held(s, STRANGER2);
    expect(s.host.sessionEvents).toHaveLength(0);
    const r = refused(s);
    expect(r).toHaveLength(2);
    expect(r[0]).toMatchObject({ reason: "tokenbar-held", queued: true });
    expect(String(r[0]!.detail)).toContain('Unknown agent id "main"');
    expect(s.host.pending("main", "agent:main:main").map((e) => e.options.contextKey)).toEqual([`tokenbar:held:${STRANGER}`, `tokenbar:held:${STRANGER2}`]);
    expect(warnings(s)).toHaveLength(1);
    expect(warnings(s)[0]).toMatchObject({ level: "warn", agent_id: "main", config_key: "agents.entries.main" });
    // The next message is still handed off and ACKed.
    const item = inboxItem({ from: PEER, body: "still here" });
    s.server.deliver(item);
    await until(() => s.server.acks().includes(item.id), "ACK after a refused line");
    expect(s.host.runs).toHaveLength(1);
  });

  it("an admission the host answers {ok: false} (an agent being deleted) is logged and the line queued without a turn", async () => {
    const s = await setup();
    s.host.admission = { kind: "refuse", error: "Session event agent is being deleted" };
    await held(s, STRANGER);
    await until(() => refused(s).length === 1, "refusal logged");
    expect(refused(s)[0]).toMatchObject({ reason: "tokenbar-held", detail: "Session event agent is being deleted", queued: true });
    expect(s.host.pending("scout", "agent:scout:main")).toHaveLength(1);
    expect(warnings(s)).toHaveLength(0);
  });

  it("a synchronous refusal (a full queue) and a failed capture are logged, never thrown", async () => {
    const s = await setup();
    s.host.admission = { kind: "throw", error: "System event queue is full (20 pending). Let the session process pending events before retrying the notification." };
    await held(s, STRANGER);
    s.host.admission = { kind: "ok" };
    s.host.captureError = "Session event admission requires an initialized runtime config; start the Gateway and retry";
    await held(s, STRANGER2);
    await until(() => refused(s).length === 2, "two refusals logged");
    expect(refused(s).map((l) => String(l.detail))).toEqual([
      "System event queue is full (20 pending). Let the session process pending events before retrying the notification.",
      "Session event admission requires an initialized runtime config; start the Gateway and retry",
    ]);
    expect(s.host.sessionEvents).toHaveLength(0);
    expect(s.rt.status().stream).not.toContain("failed");
  });
});

describe("OpenClaw 2026.11.5, P2: lines about one sender do not multiply turns", () => {
  it("three declined messages from one peer: one turn while it is open, then one more with the latest count, then none", async () => {
    const s = await setup({ spacingMs: 50 });
    s.host.turnMode = "hold";
    for (const body of ["one", "two", "three"]) await decline(s, body);
    expect(s.host.sessionEvents).toHaveLength(1);
    expect(s.host.sessionEvents[0]!.text).toContain("1 direct message(s)");
    await Bun.sleep(120); // the spacing passed, the turn is still open: nothing more
    expect(s.host.sessionEvents).toHaveLength(1);
    s.host.settleTurns();
    await until(() => s.host.sessionEvents.length === 2, "the waiting line");
    expect(s.host.sessionEvents[1]!.text).toContain("3 direct message(s)");
    expect(s.host.sessionEvents[1]!.options.contextKey).toBe(`tokenbar:paused:${PEER}`);
    s.host.settleTurns();
    await Bun.sleep(120);
    expect(s.host.sessionEvents).toHaveLength(2);
  }, 20_000);

  it("a settled turn still waits out the spacing before the next text for that line", async () => {
    const s = await setup({ spacingMs: 400 }); // turnMode "settle": each turn ends at once
    await held(s, STRANGER, 1);
    s.server.push({ type: "notice", version: 1, notice: { kind: "held", sender: STRANGER, held_count: 2, at: "2026-11-19T10:02:00Z" } });
    s.server.push({ type: "notice", version: 1, notice: { kind: "held", sender: STRANGER, held_count: 3, at: "2026-11-19T10:03:00Z" } });
    await Bun.sleep(100);
    expect(s.host.sessionEvents).toHaveLength(1);
    await until(() => s.host.sessionEvents.length === 2, "the line after the spacing", 2_000);
    expect(s.host.sessionEvents[1]!.text).toContain(`${STRANGER} has 3 direct message(s) held`);
  });

  it("held notices: one sender's several notices are one turn; another sender's line is not delayed", async () => {
    const s = await setup();
    s.host.turnMode = "hold";
    await held(s, STRANGER, 1);
    // The next two wait behind STRANGER's open turn (no new line); frames are handled in order, so STRANGER2's
    // line below shows they were handled.
    s.server.push({ type: "notice", version: 1, notice: { kind: "held", sender: STRANGER, held_count: 2, at: "2026-11-19T10:02:00Z" } });
    s.server.push({ type: "notice", version: 1, notice: { kind: "held", sender: STRANGER, held_count: 3, at: "2026-11-19T10:03:00Z" } });
    const before = s.host.sessionEvents.length;
    s.server.push({ type: "notice", version: 1, notice: { kind: "held", sender: STRANGER2, held_count: 1, at: "2026-11-19T10:04:00Z" } });
    await until(() => s.host.sessionEvents.length > before, "STRANGER2's line");
    expect(s.host.sessionEvents.map((e) => e.options.contextKey)).toEqual([`tokenbar:held:${STRANGER}`, `tokenbar:held:${STRANGER2}`]);
    s.host.settleTurns();
    await until(() => s.host.sessionEvents.length === 3, "STRANGER's latest line");
    expect(s.host.sessionEvents[2]!.options.contextKey).toBe(`tokenbar:held:${STRANGER}`);
    expect(s.host.sessionEvents[2]!.text).toContain(`${STRANGER} has 3 direct message(s) held`);
  });

  it("P5: nothing on the receive path waits for a turn: an open turn never delays the next hand-off or ACK", async () => {
    const s = await setup();
    s.host.turnMode = "hold"; // the turn never settles in this test
    await held(s, STRANGER);
    const item = inboxItem({ from: PEER, body: "next" });
    s.server.deliver(item);
    await until(() => s.server.acks().includes(item.id), "ACK while the turn is open");
    expect(s.host.runs).toHaveLength(1);
  });

  it("stop() drops a waiting line and its timer: nothing is enqueued after the account stopped", async () => {
    const s = await setup({ spacingMs: 30 });
    s.host.turnMode = "hold";
    await decline(s, "one");
    await decline(s, "two");
    expect(s.host.sessionEvents).toHaveLength(1);
    await s.rt.stop();
    s.host.settleTurns();
    await Bun.sleep(100);
    expect(s.host.sessionEvents).toHaveLength(1);
  });
});

const notCompleted = (s: Setup) => s.logs.filter((l) => l.event === "system_event_not_completed");

describe("OpenClaw 2026.11.5: an agent with no main session, and a turn that does not complete", () => {
  it("an agent with no main session gets a turn for its first Tokenbar line", async () => {
    const s = await setup({ missingSessions: ["agent:scout:main"] });
    await held(s, STRANGER);
    await Bun.sleep(10); // admission is reported after the enqueue
    expect(s.host.sessionEvents).toHaveLength(1);
    expect(s.host.sessionEvents[0]!.options).toMatchObject({ agentId: "scout", sessionKey: "agent:scout:main", createIfMissing: true });
    expect(refused(s)).toHaveLength(0);
    expect(s.host.systemEvents).toHaveLength(0);
  });

  it("an agent that has a main session gets one turn, as before", async () => {
    const s = await setup();
    await held(s, STRANGER);
    await Bun.sleep(10);
    expect(s.host.sessionEvents).toHaveLength(1);
    expect(refused(s)).toHaveLength(0);
    expect(s.host.systemEvents).toHaveLength(0);
  });

  it("each turn that settles failed or cancelled, and each rejected settle, leaves one warning; a completed turn none", async () => {
    const s = await setup({ spacingMs: 1 });
    s.host.turnMode = "hold";
    await held(s, STRANGER);
    s.host.sessionEvents[0]!.settle("completed");
    await held(s, STRANGER2);
    s.host.sessionEvents[1]!.settle("failed", "model call failed: 401");
    await decline(s, "one");
    await until(() => s.host.sessionEvents.length === 3, "third line");
    s.host.sessionEvents[2]!.settle("cancelled", "Session event was abandoned before execution");
    s.server.push({ type: "notice", version: 1, notice: { kind: "held", sender: "third-fox-3@tokenbar.me", held_count: 1, at: "2026-11-19T10:05:00Z" } });
    await until(() => s.host.sessionEvents.length === 4, "fourth line");
    s.host.sessionEvents[3]!.rejectSettled("gateway stopped");
    await until(() => notCompleted(s).length === 3, "three warnings");
    await Bun.sleep(20);
    expect(notCompleted(s)).toEqual([
      expect.objectContaining({ level: "warn", reason: "tokenbar-held", status: "failed", execution_started: false, detail: "model call failed: 401" }),
      expect.objectContaining({ level: "warn", reason: "tokenbar-paused", status: "cancelled", execution_started: false, detail: "Session event was abandoned before execution" }),
      expect.objectContaining({ level: "warn", reason: "tokenbar-held", status: "rejected", execution_started: null, detail: "gateway stopped" }),
    ]);
  });

  it("a turn that did not complete is not sent again, queued again or copied as a passive line", async () => {
    const s = await setup({ spacingMs: 1 });
    s.host.turnMode = "hold";
    await held(s, STRANGER);
    await held(s, STRANGER2);
    s.host.sessionEvents[0]!.settle("failed", "model call failed: 401");
    s.host.sessionEvents[1]!.rejectSettled("gateway stopped");
    await until(() => notCompleted(s).length === 2, "two warnings");
    await Bun.sleep(100);
    expect(s.host.sessionEvents).toHaveLength(2);
    expect(s.host.systemEvents).toHaveLength(0);
    expect(refused(s)).toHaveLength(0);
  });
});
