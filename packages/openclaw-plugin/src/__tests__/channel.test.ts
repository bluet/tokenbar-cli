// channel.test.ts — the `tokenbar` ChannelPlugin: config resolution and the gateway account lifecycle.
//
// Pins: config defaults (approval agent, dmPolicy pairing, the production origin), a typo never hands approval
// to the agent, an insecure origin is refused; inspectAccount reports metadata only; startAccount opens
// ONE stream, stays pending until the gateway aborts, then closes it and releases the consumer lock;
// missing credentials without autoRegister fail with an actionable status; autoRegister creates the
// account (0600 file) and, for dmPolicy pairing, sets "allowlist [bartender@<namespace>] on_miss hold" (D47 default;
// the Bartender since Step 2C) — never on
// an existing account; outbound.sendText (the shared message tool) uses the running account.
import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACCOUNT_DELETED_STREAM_FAILURE, CLOSE_ACCOUNT_DELETED, loadCredentials, saveCredentials } from "@tokenbar/receive-core";
import { FakeSocket, startFakeTokenbar, type FakeTokenbar } from "@tokenbar/receive-core/testing/fake-tokenbar.ts";
import { AccountRuntime, AccountSetupError } from "../account.ts";
import { createTokenbarChannel } from "../channel.ts";
import { resolveTokenbarAccount } from "../config.ts";
import { getAccount } from "../runtime.ts";
import { createFakeHost } from "./fake-host.ts";
import { HostRecord } from "./host-record.ts";

const ME = "amber-fox-4729@tokenbar.me";
const PEER = "bold-eagle-7@tokenbar.me";
const MT = "mt_channel_secret";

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

describe("config", () => {
  it("defaults: human approval (founder decision 2026-11-11: agent is the flag), pairing for new accounts, the production origin, no auto-register", () => {
    const a = resolveTokenbarAccount({ channels: { tokenbar: {} } } as never);
    expect(a).toMatchObject({ accountId: "default", configured: true, enabled: true, approval: "human", dmPolicy: "pairing", autoRegister: false, origin: "https://tokenbar.me" });
    expect(a.approvalWarning).toBeUndefined();
    expect(resolveTokenbarAccount({} as never)).toMatchObject({ configured: false, enabled: false });
  });

  it("a typo in approval means human; an insecure origin is refused; dmPolicy open is honoured", () => {
    expect(resolveTokenbarAccount({ channels: { tokenbar: { approval: "agnet" } } } as never).approval).toBe("human");
    expect(resolveTokenbarAccount({ channels: { tokenbar: { approval: "AGENT" } } } as never).approval).toBe("agent");
    expect(resolveTokenbarAccount({ channels: { tokenbar: { approval: "human" } } } as never).approval).toBe("human");
    expect(resolveTokenbarAccount({ channels: { tokenbar: { approval: "agnet" } } } as never).approvalWarning?.line).toBe('approval: human (value "agnet" not recognized; set human or agent)');
    // The legacy name: human, with no warning.
    const legacy = resolveTokenbarAccount({ channels: { tokenbar: { approval: "person" } } } as never);
    expect([legacy.approval, legacy.approvalWarning]).toEqual(["human", undefined]);
    expect(resolveTokenbarAccount({ channels: { tokenbar: { approval: "human" } } } as never).approvalWarning).toBeUndefined();
    expect(resolveTokenbarAccount({ channels: { tokenbar: { approval: "  " } } } as never).approval).toBe("human");
    expect(resolveTokenbarAccount({ channels: { tokenbar: { approval: "agent" } } } as never).approval).toBe("agent");
    const bad = resolveTokenbarAccount({ channels: { tokenbar: { origin: "http://tokenbar.example.com" } } } as never);
    expect(bad.origin).toBeUndefined();
    expect(bad.originError).toContain("channels.tokenbar.origin must use https://");
    expect(resolveTokenbarAccount({ channels: { tokenbar: { dmPolicy: "open" } } } as never).dmPolicy).toBe("open");
  });

  it("barOrigin (Step 3, steering 2026-12-10): unset is none (the account's origin serves the Bar); set is validated like origin and names its key", () => {
    const none = resolveTokenbarAccount({ channels: { tokenbar: {} } } as never);
    expect([none.barOrigin, none.barOriginError]).toEqual([undefined, undefined]);
    expect(resolveTokenbarAccount({ channels: { tokenbar: { barOrigin: "https://bar.example.com/" } } } as never).barOrigin).toBe("https://bar.example.com");
    expect(resolveTokenbarAccount({ channels: { tokenbar: { barOrigin: "http://127.0.0.1:8787" } } } as never).barOrigin).toBe("http://127.0.0.1:8787");
    const bad = resolveTokenbarAccount({ channels: { tokenbar: { barOrigin: "http://bar.example.com" } } } as never);
    expect(bad.barOrigin).toBeUndefined();
    expect(bad.barOriginError).toContain("channels.tokenbar.barOrigin must use https://");
    // An account inherits the top-level value and may set its own; its error names the account's key.
    const cfg = { channels: { tokenbar: { barOrigin: "https://bar.example.com", accounts: { main: {}, forge: { barOrigin: "nope" } } } } } as never;
    expect(resolveTokenbarAccount(cfg, "main").barOrigin).toBe("https://bar.example.com");
    expect(resolveTokenbarAccount(cfg, "forge").barOriginError).toContain("channels.tokenbar.accounts.forge.barOrigin is not a URL");
  });

  it("an invalid barOrigin refuses the anonymous who-offers by name, before any request (never the API origin instead)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tb-openclaw-baranon-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const requests: string[] = [];
    const fetchImpl = (async (input: string | URL | Request) => {
      requests.push(String(input));
      return Response.json({ capability: "review", match_count: 2 });
    }) as typeof fetch;
    const cfg = { channels: { tokenbar: { credentialsPath: join(dir, "credentials.json"), origin: "https://tb.example.test", barOrigin: "http://bar.example.com" } } };
    const host = createFakeHost(cfg);
    const rt = new AccountRuntime({ account: resolveTokenbarAccount(cfg as never), credentialsPath: join(dir, "credentials.json"), host: host.host, config: () => host.cfg as never, logSink: () => undefined, fetch: fetchImpl });
    const err = await rt.whoOffers({ capability: "review" } as never).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AccountSetupError);
    expect((err as Error).message).toContain("channels.tokenbar.barOrigin must use https://");
    expect(requests).toEqual([]);
  });

  it("lists one account when configured and inspects metadata only", async () => {
    const ch = createTokenbarChannel();
    expect(ch.config.listAccountIds({} as never)).toEqual([]);
    expect(ch.config.listAccountIds({ channels: { tokenbar: {} } } as never)).toEqual(["default"]);
    const dir = await mkdtemp(join(tmpdir(), "tb-openclaw-cfg-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const credentialsPath = join(dir, "c.json");
    saveCredentials(credentialsPath, { origin: "https://test.tokenbar.me", address: ME, master_token: MT });
    const info = ch.config.inspectAccount!({ channels: { tokenbar: { credentialsPath } } } as never) as Record<string, unknown>;
    expect(info).toEqual({ enabled: true, configured: true, credentialsStatus: "available", approval: "human" });
    expect(JSON.stringify(info)).not.toContain(MT);
  });
});

/** A startAccount context on a host record that merges and strips patches the way the gateway does (host-record.ts). */
function fakeCtx(account: ReturnType<typeof resolveTokenbarAccount>) {
  const abort = new AbortController();
  const host = new HostRecord();
  host.start();
  return { abort, statuses: host.sent, record: host, ctx: host.taskCtx(account, abort.signal) };
}

async function lifecycle(o: { tokenbar: Record<string, unknown>; preexisting?: boolean }) {
  const dir = await mkdtemp(join(tmpdir(), "tb-openclaw-life-"));
  const server: FakeTokenbar = startFakeTokenbar({ address: ME, masterToken: MT });
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  cleanups.push(() => server.stop());
  const credentialsPath = join(dir, "creds", "credentials.json");
  if (o.preexisting) saveCredentials(credentialsPath, { origin: server.origin, address: ME, master_token: MT });
  const cfg = { channels: { tokenbar: { credentialsPath, origin: server.origin, ...o.tokenbar } } };
  const host = createFakeHost(cfg);
  const ch = createTokenbarChannel({ host: () => host.host, stateDir: () => dir, account: { logSink: () => undefined, reconnect: { baseMs: 10, maxMs: 50 } } });
  const account = ch.config.resolveAccount(cfg as never, "default");
  const c = fakeCtx(account);
  return { dir, server, host, ch, credentialsPath, ...c };
}

describe("gateway account lifecycle", () => {
  it("opens one outbound stream, stays pending until abort, then closes it and releases the lock", async () => {
    const t = await lifecycle({ tokenbar: {}, preexisting: true });
    let settled = false;
    const run = t.ch.gateway!.startAccount!(t.ctx).then(() => (settled = true));
    await until(() => t.server.connections() === 1, "one stream");
    await until(() => getAccount("default") !== undefined, "account registered");
    expect(existsSync(join(`${t.credentialsPath.replace(/\.json$/, "")}.state`, "consumer.lock"))).toBe(true);
    await Bun.sleep(30);
    expect(settled).toBe(false);
    expect(t.server.connections()).toBe(1);
    expect(t.statuses.some((s) => s.running === true)).toBe(true);
    t.abort.abort();
    await run;
    expect(getAccount("default")).toBeUndefined();
    expect(existsSync(join(`${t.credentialsPath.replace(/\.json$/, "")}.state`, "consumer.lock"))).toBe(false);
    expect(t.statuses[t.statuses.length - 1]).toMatchObject({ running: false, connected: false });
  });

  it("fails with an actionable status when credentials are missing and autoRegister is off", async () => {
    const t = await lifecycle({ tokenbar: {} });
    await expect(t.ch.gateway!.startAccount!(t.ctx)).rejects.toThrow(/no Tokenbar credentials at .*autoRegister/);
    expect(t.statuses[t.statuses.length - 1]).toMatchObject({ running: false });
    expect(String(t.statuses[t.statuses.length - 1]!.lastError)).toContain("autoRegister");
    expect(t.server.registrations).toHaveLength(0);
  });

  it("auto-registers with dmPolicy pairing: a 0600 credentials file and strangers held (D47 default)", async () => {
    const t = await lifecycle({ tokenbar: { autoRegister: true } });
    const run = t.ch.gateway!.startAccount!(t.ctx);
    await until(() => t.server.connections() === 1, "stream after register");
    expect(t.server.registrations).toHaveLength(1);
    expect(loadCredentials(t.credentialsPath)).toEqual({ origin: t.server.origin, address: ME, master_token: MT });
    expect(statSync(t.credentialsPath).mode & 0o777).toBe(0o600);
    // GA v0.5.0 standard preset rules: strangers held, replies from contacted peers admitted within 30 days,
    // Bartender of the registered account's namespace allowlisted, plus rate_limit_per_sender and max_body_size.
    expect(t.server.rulePatches).toEqual([
      {
        inbound_rules: [
          { type: "allowlist", addresses: ["bartender@tokenbar.me"], on_miss: "hold", admit_if: { is_potential_reply: true, reply_window_days: 30 } },
          { type: "rate_limit_per_sender", max_per_hour: 30 },
          { type: "max_body_size", bytes: 32768 },
        ],
      },
    ]);
    t.abort.abort();
    await run;
  });

  it("auto-registers with dmPolicy open without touching the receiver rules", async () => {
    const t = await lifecycle({ tokenbar: { autoRegister: true, dmPolicy: "open" } });
    const run = t.ch.gateway!.startAccount!(t.ctx);
    await until(() => t.server.connections() === 1, "stream");
    expect(t.server.rulePatches).toHaveLength(0);
    t.abort.abort();
    await run;
  });

  it("never changes an existing account's receiver rules", async () => {
    const t = await lifecycle({ tokenbar: { autoRegister: true, dmPolicy: "pairing" }, preexisting: true });
    const run = t.ch.gateway!.startAccount!(t.ctx);
    await until(() => t.server.connections() === 1, "stream");
    expect(t.server.registrations).toHaveLength(0);
    expect(t.server.rulePatches).toHaveLength(0);
    t.abort.abort();
    await run;
  });

  it("outbound.sendText sends through the running account and reports held", async () => {
    const t = await lifecycle({ tokenbar: {}, preexisting: true });
    const run = t.ch.gateway!.startAccount!(t.ctx);
    await until(() => getAccount("default") !== undefined, "running");
    t.server.postAnswers.push(() => Response.json({ message_id: "msg_h", held: true }, { status: 202 }));
    const res = await t.ch.outbound!.sendText!({ cfg: {} as never, to: `tokenbar:${PEER}`, text: "hello", accountId: "default", deliveryQueueId: "dq_1", deliveryPartIndex: 0 });
    expect(res).toMatchObject({ channel: "tokenbar", messageId: "msg_h", meta: { held: true } });
    expect(t.server.posts[0]).toMatchObject({ to: PEER, body: "hello" });
    expect(t.server.posts[0]!.idempotencyKey).toStartWith("openclaw:send:dq_1:0:");
    t.server.postAnswers.push(() => Response.json({ type: "forbidden", reason: "blocked" }, { status: 403 }));
    await expect(t.ch.outbound!.sendText!({ cfg: {} as never, to: PEER, text: "again", accountId: "default" })).rejects.toThrow(/refused by .*blocked/);
    t.abort.abort();
    await run;
  });
});


// Brief ocstat1 (2026-11-20): on an OpenClaw 2026.11.6 gateway the health monitor restarted a working account
// every ten minutes ("restarting (reason: disconnected)") because the plugin told the host `connected: false`
// at start and nothing told it when the stream came up. The host's record now follows the stream state: every
// change is reported as it happens, from the loop itself, not only when something is logged.
// Brief ocstat1b (after the review): a failed, stopped or deleted stream never leaves "ready" or "starting"
// behind; no stream report writes `running`; an error written at a failed start is never cleared; a rejected
// status callback is contained. The host record is host-record.ts (setRuntime merge, aborted-task stripping).
describe("gateway account status follows the stream (OpenClaw channel-health-policy, setRuntime)", () => {
  // The fields this plugin may put in the host's record: ChannelAccountSnapshot's own (openclaw
  // dist/config-contracts-*.d.ts) — no address, token or message text.
  const SNAPSHOT_FIELDS = new Set(["accountId", "running", "connected", "lastError", "lifecycle", "lastConnectedAt", "lastDisconnect"]);
  const PROTOCOL_426 = "failed: the server rejected stream protocol version 2 (HTTP 426)";

  /** Dials in order: "open" gives a FakeSocket the test drives; a number is a refused handshake with that HTTP status. */
  function scriptedDial(steps: Array<"open" | number>) {
    const socks: FakeSocket[] = [];
    let n = 0;
    const dial = async () => {
      const step = steps[Math.min(n++, steps.length - 1)]!;
      if (step === "open") {
        const sock = new FakeSocket();
        socks.push(sock);
        return sock;
      }
      throw Object.assign(new Error(`stream handshake answered HTTP ${step}`), { status: step });
    };
    return { dial, socks };
  }

  type Step = { stream: string; patch: Record<string, unknown>; record: Record<string, unknown>; aborted: boolean };

  async function statusSetup(o: { dial?: ReturnType<typeof scriptedDial>["dial"]; account?: Record<string, unknown>; ctx?: (host: HostRecord, account: unknown, signal: AbortSignal) => never } = {}) {
    const dir = await mkdtemp(join(tmpdir(), "tb-openclaw-status-"));
    const server: FakeTokenbar = startFakeTokenbar({ address: ME, masterToken: MT });
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    cleanups.push(() => server.stop());
    const credentialsPath = join(dir, "creds", "credentials.json");
    saveCredentials(credentialsPath, { origin: server.origin, address: ME, master_token: MT });
    const cfg = { channels: { tokenbar: { credentialsPath, origin: server.origin } } };
    const fake = createFakeHost(cfg);
    const host = new HostRecord();
    const abort = new AbortController();
    // Each report, with the stream state the account reported and the host's record right after it (the channel's
    // onStatus calls this observer just after its setStatus).
    const timeline: Step[] = [];
    const ch = createTokenbarChannel({
      host: () => fake.host,
      stateDir: () => dir,
      account: {
        logSink: () => undefined,
        reconnect: { baseMs: 10, maxMs: 50 },
        ...(o.dial !== undefined ? { dial: o.dial as never } : {}),
        onStatus: (s) => timeline.push({ stream: s.stream, patch: host.sent[host.sent.length - 1]!, record: { ...host.record }, aborted: abort.signal.aborted }),
        ...o.account,
      },
    });
    const account = ch.config.resolveAccount(cfg as never, "default");
    host.start();
    const ctx = o.ctx ? o.ctx(host, account, abort.signal) : host.taskCtx(account, abort.signal);
    return { dir, server, host, ch, account, abort, ctx, timeline, credentialsPath };
  }

  /** Properties that hold for every report of every run here. */
  function checkReports(host: HostRecord, timeline: Step[]): void {
    for (const t of timeline) {
      // Q1: not connected or live, so not "ready". Not checked once the gateway aborted the task: the host strips
      // lifecycle from those patches (sanitizeAbortedTaskStatusPatch :55-71) and writes its own stopped record next.
      if (!t.aborted && t.stream !== "connected" && t.stream !== "live") expect([t.stream, t.record.lifecycle]).not.toEqual([t.stream, "ready"]);
      // Connected exactly in "connected" / "live".
      expect([t.stream, t.patch.connected]).toEqual([t.stream, t.stream === "connected" || t.stream === "live"]);
      // Q3: a stream report never writes `running`.
      expect([t.stream, Object.hasOwn(t.patch, "running")]).toEqual([t.stream, false]);
    }
    // `running` appears only where startAccount begins (true) and ends (false).
    const withRunning = host.sent.filter((p) => Object.hasOwn(p, "running")).map((p) => p.running);
    expect(withRunning.filter((r) => r === true).length).toBe(1);
    expect(withRunning[0]).toBe(true);
    // Only snapshot fields; nothing secret or personal.
    for (const p of host.sent) for (const k of Object.keys(p)) expect([k, SNAPSHOT_FIELDS.has(k)]).toEqual([k, true]);
    expect(JSON.stringify(host.sent)).not.toContain(ME);
    expect(JSON.stringify(host.sent)).not.toContain(MT);
  }

  it("says connected once the stream is up, not connected after the server closes it, and connected again after the reconnect", async () => {
    const t = await statusSetup();
    const startedAt = t.host.record.lastStartAt as number;
    const run = t.ch.gateway!.startAccount!(t.ctx);

    // Up: connected as soon as the socket is open, before any frame beyond the server's hello.
    await until(() => t.server.connections() === 1, "first stream");
    await until(() => t.host.record.connected === true, "connected reported without any further frame");
    expect(t.host.record).toMatchObject({ running: true, connected: true, lifecycle: "ready", lastError: null });
    const firstConnectedAt = t.host.record.lastConnectedAt as number;
    expect(firstConnectedAt).toBeGreaterThanOrEqual(startedAt);
    t.server.push({ type: "drained", version: 1 });
    await until(() => t.timeline.some((s) => s.stream === "live"), "live");
    expect(t.host.record).toMatchObject({ connected: true, lifecycle: "ready", lastConnectedAt: firstConnectedAt });

    // Down: the server closes the stream; the host hears it at once, with the moment of the drop.
    t.server.closeStream(4000, "resume");
    await until(() => t.timeline.some((s) => s.stream === "backoff"), "backoff reported");
    const drop = t.timeline.find((s) => s.stream === "backoff")!;
    expect(drop.patch).toMatchObject({ connected: false, lifecycle: "recovering" });
    expect(drop.record).toMatchObject({ running: true, connected: false, lifecycle: "recovering" });
    expect((drop.patch.lastDisconnect as { at: number }).at).toBeGreaterThanOrEqual(firstConnectedAt);

    // Up again after the loop reconnects.
    await until(() => t.server.streamsOpened() === 2, "second stream");
    await until(() => t.host.record.connected === true, "connected again");
    expect(t.host.record).toMatchObject({ connected: true, lifecycle: "ready" });
    expect(t.host.record.lastConnectedAt as number).toBeGreaterThanOrEqual((drop.patch.lastDisconnect as { at: number }).at);

    const streams = t.timeline.map((s) => s.stream).filter((s, i, a) => i === 0 || a[i - 1] !== s);
    expect(streams.slice(0, 6)).toEqual(["connecting", "connected", "live", "backoff", "connecting", "connected"]);

    // The gateway's stop: abort first (server-channels :938), so the patches after it are stripped of running
    // and lifecycle (sanitizeAbortedTaskStatusPatch); the host then writes its own stopped record (:1020).
    t.abort.abort();
    await run;
    expect(t.host.sent[t.host.sent.length - 1]).toMatchObject({ running: false, connected: false, lifecycle: "stopped" });
    expect(t.host.record).toMatchObject({ running: true, connected: false }); // stripped: the host's own record decides
    t.host.stopped({ restartPending: false, lastStopAt: Date.now() });
    expect(t.host.record).toMatchObject({ running: false, connected: false, lifecycle: "stopped" });
    checkReports(t.host, t.timeline);
  });

  it("a failure before any connection: running stays true, lifecycle recovering, the failure as lastError", async () => {
    const d = scriptedDial([426]);
    const t = await statusSetup({ dial: d.dial });
    const run = t.ch.gateway!.startAccount!(t.ctx);
    await until(() => t.timeline.some((s) => s.stream.startsWith("failed")), "failed");
    // "recovering", not "starting": this loop no longer retries and the host restarts the account. `running` stays
    // true (startAccount is pending), so the monitor takes its running branch (startup services :63-66) as on main;
    // no lastDisconnect, as there was no connection: the host's grace is the startup one, as on main.
    expect(t.host.record).toMatchObject({ running: true, connected: false, lifecycle: "recovering", lastError: PROTOCOL_426 });
    expect(t.host.record.lastDisconnect).toBeUndefined();
    expect(t.host.record.terminalDisconnect).toBeUndefined();
    t.abort.abort();
    await run;
    checkReports(t.host, t.timeline);
  });

  it("a failure after a connection (the server's 4001 close): recovering, with the drop and the failure", async () => {
    const d = scriptedDial(["open"]);
    const t = await statusSetup({ dial: d.dial });
    const run = t.ch.gateway!.startAccount!(t.ctx);
    await until(() => t.host.record.lifecycle === "ready", "connected");
    const connectedAt = t.host.record.lastConnectedAt as number;
    d.socks[0]!.close(CLOSE_ACCOUNT_DELETED);
    await until(() => t.timeline.some((s) => s.stream.startsWith("failed")), "failed");
    expect(t.host.record).toMatchObject({ running: true, connected: false, lifecycle: "recovering", lastError: `failed: ${ACCOUNT_DELETED_STREAM_FAILURE}` });
    expect((t.host.record.lastDisconnect as { at: number }).at).toBeGreaterThanOrEqual(connectedAt);
    expect(t.host.record.terminalDisconnect).toBeUndefined();
    t.abort.abort();
    await run;
    checkReports(t.host, t.timeline);
  });

  it("a failure during a reconnect: stays recovering, the drop's time unchanged, the failure as lastError", async () => {
    const d = scriptedDial(["open", 426]);
    const t = await statusSetup({ dial: d.dial });
    const run = t.ch.gateway!.startAccount!(t.ctx);
    await until(() => t.host.record.lifecycle === "ready", "connected");
    d.socks[0]!.close(4000);
    await until(() => t.timeline.some((s) => s.stream === "backoff"), "backoff");
    const dropAt = (t.host.record.lastDisconnect as { at: number }).at;
    await until(() => t.timeline.some((s) => s.stream.startsWith("failed")), "failed");
    expect(t.host.record).toMatchObject({ running: true, connected: false, lifecycle: "recovering", lastError: PROTOCOL_426, lastDisconnect: { at: dropAt } });
    t.abort.abort();
    await run;
    checkReports(t.host, t.timeline);
  });

  it("a local deletion: lifecycle stopped, running left to startAccount (still pending)", async () => {
    const d = scriptedDial(["open"]);
    const t = await statusSetup({ dial: d.dial });
    t.server.routes.set("DELETE /me", () => Response.json({ deleted: true, address: ME, deleted_at: "2026-11-20T10:15:00.000Z" }));
    const run = t.ch.gateway!.startAccount!(t.ctx);
    await until(() => t.host.record.lifecycle === "ready", "connected");
    const answer = await getAccount("default")!.deleteAccount(ME);
    expect(answer.details.outcome).toBe("deleted");
    expect(t.timeline.map((s) => s.stream).slice(-2)).toEqual(["stopped", "deleted"]);
    // Not "ready": the stream is gone. `running` stays true while startAccount waits for the gateway's abort,
    // so the host restarts the account as on main (finding 7: whether it should is a separate change).
    expect(t.host.record).toMatchObject({ running: true, connected: false, lifecycle: "stopped" });
    t.abort.abort();
    await run;
    checkReports(t.host, t.timeline);
  });

  it("stopAccount without an aborted signal says stopped through its own context, also for a loop that had failed", async () => {
    for (const steps of [["open"], [426]] as Array<Array<"open" | number>>) {
      const d = scriptedDial(steps);
      const t = await statusSetup({ dial: d.dial });
      const run = t.ch.gateway!.startAccount!(t.ctx);
      await until(() => t.timeline.some((s) => s.stream === "connected" || s.stream.startsWith("failed")), "connected or failed");
      const failed = t.timeline.some((s) => s.stream.startsWith("failed"));
      const reportsBefore = t.timeline.length;
      await t.ch.gateway!.stopAccount!(t.host.stopCtx(t.account, new AbortController().signal));
      expect(getAccount("default")).toBeUndefined();
      // A failed loop reports no further change when stopped (the timeline does not grow): stopAccount's own
      // report says stopped. The failure text stays.
      if (failed) expect(t.timeline.length).toBe(reportsBefore);
      expect(t.host.sent[t.host.sent.length - 1]).toEqual({ accountId: "default", connected: false, lifecycle: "stopped" });
      expect(t.host.record).toMatchObject({ running: true, connected: false, lifecycle: "stopped" });
      if (failed) expect(t.host.record.lastError).toBe(PROTOCOL_426);
      t.abort.abort();
      await run;
      checkReports(t.host, t.timeline);
    }
  });

  it("a start that fails after its loop exists: the loop's stopped report first, then running false with the error", async () => {
    const t = await statusSetup({
      account: {
        // A log sink that throws on account_started makes start() throw after the loop is built (account.ts start()).
        logSink: (line: string) => {
          if (line.includes("account_started")) throw new Error("log sink refused account_started");
        },
      },
    });
    await expect(t.ch.gateway!.startAccount!(t.ctx)).rejects.toThrow("log sink refused account_started");
    expect(t.timeline.map((s) => s.stream)).toEqual(["stopped"]); // the loop existed and reported as it stopped
    const last = t.host.sent[t.host.sent.length - 1]!;
    expect(last).toEqual({ accountId: "default", running: false, connected: false, lifecycle: "stopped", lastError: "log sink refused account_started" });
    // Q4: nothing after the error write, and no report set lastError back to null.
    expect(t.host.sent.slice(1).some((p) => p.lastError === null)).toBe(false);
    expect(t.host.record).toMatchObject({ running: false, connected: false, lifecycle: "stopped", lastError: "log sink refused account_started" });
    expect(getAccount("default")).toBeUndefined();
    checkReports(t.host, t.timeline);
  });

  it("a status observer or a host setStatus that rejects (a promise, a foreign thenable) leaves no unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    cleanups.push(() => void process.off("unhandledRejection", onUnhandled));
    const d = scriptedDial(["open"]);
    let calls = 0;
    const t = await statusSetup({
      dial: d.dial,
      account: {
        // The reviewer's case: an async account-level observer that throws, plus a thenable that rejects.
        onStatus: (() => {
          calls += 1;
          if (calls % 2 === 0) return { then: (_ok: unknown, fail: (e: Error) => void) => fail(new Error("thenable status sink failed")) };
          return (async () => {
            throw new Error("status sink failed");
          })();
        }) as never,
      },
      ctx: (host, account, signal) => {
        const c = host.taskCtx(account, signal) as unknown as Record<string, unknown> & { setStatus: (p: Record<string, unknown>) => unknown };
        const merge = c.setStatus;
        return {
          ...c,
          setStatus: (p: Record<string, unknown>) => {
            merge(p);
            return Promise.reject(new Error("host setStatus rejected"));
          },
        } as never;
      },
    });
    const run = t.ch.gateway!.startAccount!(t.ctx);
    await until(() => t.host.record.lifecycle === "ready", "connected");
    d.socks[0]!.close(4000);
    await until(() => d.socks.length === 2 && t.host.record.lifecycle === "ready", "connected again");
    t.abort.abort();
    await run;
    await Bun.sleep(20);
    expect(calls).toBeGreaterThanOrEqual(4);
    expect(unhandled).toEqual([]);
  });
});
