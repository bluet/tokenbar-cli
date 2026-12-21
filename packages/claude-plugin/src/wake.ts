// wake.ts — the session-CLI waker (steering "Session-CLI waker (2026-11-06)"): keep a Codex or headless Claude Code
// participant reachable by running its resume command once per wake-worthy event.
//
//   node dist/wake.js [--events message,held,table] [--timeout S] -- <command> <args…>
//
// Codex has no push surface and `codex exec` is one-shot, so a long-running process must start each turn. This is
// that process: the same credentials, state directory and receive loop + core as the MCP server (persist before ACK,
// burst merge, receiver hook screening, notices recorded and never woken), but instead of pushing into an open
// session it runs the operator's command, with the argument `{line}` replaced by the event's content-free monitor
// line (formatMonitorLine). The agent then reads the bodies itself with tokenbar_inbox, through the MCP server the
// runtime starts; that server finds the consumer lock held, does not dial, and reads the same store (refresh()).
//
// connector.md behaviors 3–9 bind it (D46: every rung that wakes an agent):
//   - no shell: argv exactly as given, `{line}` only ever the content-free line, never a body or anything derived
//     from one (9); the line names ids, addresses and counts only;
//   - at most one run in flight; events during a run coalesce into ONE more run after it, whose line is computed
//     from the durable store then (how many messages from whom, or the backlog form) (6);
//   - a failed or timed-out run is retried once after 60 s; the messages stay in the store regardless;
//   - durability (6): `<state dir>/woken.jsonl` records the ids a successful run covered. At start, every message
//     that was handed off (`notified`) but is unread, not quarantined, not a notice and not woken is woken once.
//     Why not the store's `notified` record: the core writes it as soon as the hand-off returns, and some hand-offs
//     hold the frame chain (drained backlog, notices), so it cannot wait for a run that may last 600 s. Why a
//     separate file: an older reader of the inbox store fails closed on an unknown record.
//   - a message the agent read meanwhile (tokenbar_inbox in the runtime's MCP server) is not woken again.

import { spawn } from "node:child_process";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import {
  RedactingLogger,
  APPROVAL_UNRECOGNIZED_EVENT,
  ApprovalStateStore,
  DEFAULT_BURST_MAX_MESSAGES,
  DEFAULT_MAX_ENVELOPE_BYTES,
  InboxStore,
  ReceiveCore,
  ReceiveLoop,
  TokenbarApi,
  acquireConsumerLock,
  commandScreen,
  loadCredentials,
  type ApprovalMode,
  type Credentials,
  type Logger,
  type ReceiveEvent,
  type StoredMessage,
  type dialStream,
} from "@tokenbar/receive-core";
import { nodeHookRunner } from "@tokenbar/receive-core/src/hook-runner.ts";
import { explicitApproval, resolveBarOrigin, resolveWakerApproval, resolveBurstWindow, resolveCredentialsPath, resolveHook, resolveInboxCompact, stateDirFor, streamUrlFor, validateOrigin, type Env } from "./config.ts";
import { formatMonitorLine, toMonitorEvent, type MonitorEvent } from "./events.ts";
import { pullSenderResolver } from "./sender.ts";

export const LINE_PLACEHOLDER = "{line}";
export const DEFAULT_WAKE_TIMEOUT_S = 600;
export const WAKE_RETRY_DELAY_MS = 60_000;
/** After a timeout: SIGTERM to the command's process group, then SIGKILL this much later. */
export const KILL_GRACE_MS = 5_000;

export const WAKE_USAGE = "usage: node dist/wake.js [--events message,held,table] [--timeout S] -- <command> <args…> (one argument may be {line})";

/** What may cause a run: admitted messages (default), held notices, Table notices (activity, join requests and decisions). */
export type WakeEventClass = "message" | "held" | "table";
const EVENT_CLASSES: readonly WakeEventClass[] = ["message", "held", "table"];

export interface WakeArgs {
  readonly events: ReadonlySet<WakeEventClass>;
  readonly timeoutMs: number;
  readonly argv: readonly string[];
}

/** Parse the command line. Everything after `--` is the command, kept verbatim; at most one argument is `{line}`. */
export function parseWakeArgs(args: readonly string[]): { readonly ok: true; readonly value: WakeArgs } | { readonly ok: false; readonly error: string } {
  const sep = args.indexOf("--");
  if (sep < 0) return { ok: false, error: "missing -- before the command" };
  const argv = args.slice(sep + 1);
  if (argv.length === 0) return { ok: false, error: "no command after --" };
  if (argv.filter((a) => a === LINE_PLACEHOLDER).length > 1) return { ok: false, error: `at most one argument may be ${LINE_PLACEHOLDER}` };
  let events: Set<WakeEventClass> = new Set(["message"]);
  let timeoutMs = DEFAULT_WAKE_TIMEOUT_S * 1000;
  const opts = args.slice(0, sep);
  for (let i = 0; i < opts.length; i += 1) {
    const value = opts[i + 1];
    if (opts[i] === "--events" && value !== undefined) {
      const list = value.split(",").map((v) => v.trim());
      const bad = list.find((v) => !EVENT_CLASSES.includes(v as WakeEventClass));
      if (bad !== undefined) return { ok: false, error: `--events takes ${EVENT_CLASSES.join(", ")} (got "${bad}")` };
      events = new Set(list as WakeEventClass[]);
      i += 1;
    } else if (opts[i] === "--timeout" && value !== undefined) {
      const s = Number(value);
      if (!Number.isFinite(s) || s <= 0) return { ok: false, error: `--timeout takes a positive number of seconds (got "${value}")` };
      timeoutMs = Math.round(s * 1000);
      i += 1;
    } else {
      return { ok: false, error: `unknown option ${opts[i]}` };
    }
  }
  return { ok: true, value: { events, timeoutMs, argv } };
}

/** The argv to run: an argument exactly equal to `{line}` becomes the line; every other argument is kept as is. */
export function substituteLine(argv: readonly string[], line: string): string[] {
  return argv.map((a) => (a === LINE_PLACEHOLDER ? line : a));
}

export interface RunResult {
  /** The exit code; null when killed by a signal or when the command could not start. */
  readonly code: number | null;
  readonly signal: string | null;
  readonly timedOut: boolean;
}

export type CommandRunner = (argv: readonly string[], o: { readonly timeoutMs: number; readonly signal?: AbortSignal; readonly killGraceMs?: number }) => Promise<RunResult>;

/**
 * Run argv with no shell, the waker's own environment (the runtime needs it: PATH, HOME, its API keys), stdin
 * closed, stdout and stderr to the waker's stderr (its log), in a new process group. A timeout or an abort sends
 * SIGTERM to the whole group, then SIGKILL after the grace period, so the CLI and everything it started stop.
 */
export const nodeCommandRunner: CommandRunner = (argv, o) =>
  new Promise<RunResult>((resolve) => {
    const [cmd, ...args] = argv;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(cmd!, args, { stdio: ["ignore", 2, 2], detached: true });
    } catch {
      resolve({ code: null, signal: null, timedOut: false });
      return;
    }
    let timedOut = false;
    let settled = false;
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const signalGroup = (sig: NodeJS.Signals) => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, sig);
      } catch {
        /* already gone */
      }
    };
    const stop = () => {
      signalGroup("SIGTERM");
      killTimer ??= setTimeout(() => signalGroup("SIGKILL"), o.killGraceMs ?? KILL_GRACE_MS);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, o.timeoutMs);
    const onAbort = () => stop();
    o.signal?.addEventListener("abort", onAbort);
    const finish = (code: number | null, signal: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      o.signal?.removeEventListener("abort", onAbort);
      // The group may outlive its leader: make sure nothing it started keeps running.
      if (timedOut || o.signal?.aborted) signalGroup("SIGKILL");
      if (killTimer !== undefined) clearTimeout(killTimer);
      resolve({ code, signal, timedOut });
    };
    child.on("error", () => finish(null, null));
    child.on("exit", (code, signal) => finish(code, signal));
  });

/** The ids a successful run covered: `<state dir>/woken.jsonl`, one `{id, at}` per line, fsync'd per append. */
export class WokenLog {
  readonly path: string;
  readonly #ids = new Set<string>();

  constructor(stateDir: string) {
    this.path = join(stateDir, "woken.jsonl");
    if (!existsSync(this.path)) return;
    for (const line of readFileSync(this.path, "utf8").split("\n")) {
      try {
        const id = (JSON.parse(line) as { id?: unknown }).id;
        if (typeof id === "string") this.#ids.add(id);
      } catch {
        /* a torn line: that id is woken again, at worst once more */
      }
    }
  }

  has(id: string): boolean {
    return this.#ids.has(id);
  }

  add(ids: readonly string[]): void {
    const fresh = ids.filter((id) => !this.#ids.has(id));
    if (fresh.length === 0) return;
    const at = new Date().toISOString();
    const fd = openSync(this.path, "a", 0o600);
    try {
      writeSync(fd, fresh.map((id) => `${JSON.stringify({ id, at })}\n`).join(""));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    for (const id of fresh) this.#ids.add(id);
  }
}

/** The class of a receive event, or null for lines that never cause a run (gap, quarantined). */
export function wakeClassOf(e: ReceiveEvent): WakeEventClass | null {
  switch (e.kind) {
    case "message":
    case "messages":
    case "invite_redeemed":
    case "backlog":
      return "message";
    case "held":
    case "held_overflow":
    case "held_reconcile":
      return "held";
    case "table":
    case "table_join_requested":
    case "table_join_decided":
      return "table";
    case "gap":
    case "quarantined":
      return null;
  }
}

export interface WakerOptions {
  readonly store: InboxStore;
  readonly woken: WokenLog;
  readonly argv: readonly string[];
  readonly events: ReadonlySet<WakeEventClass>;
  readonly timeoutMs: number;
  readonly run: CommandRunner;
  /** Delay before the one retry of a failed run (default 60 s). */
  readonly retryDelayMs?: number;
  /** The approval mode a held line names the next step for: a mode, or a reader called per event (in-session switch). */
  readonly approval: ApprovalMode | (() => ApprovalMode);
  readonly log: Logger;
}

/** The scheduler: one run in flight, events during it coalesced into one follow-up, one retry, durable woken ids. */
export class Waker {
  readonly #o: WakerOptions;
  /** Message ids from events since the last run started (the core marks them notified right after). */
  readonly #pendingIds = new Set<string>();
  /** Non-message lines since the last run started, latest per key (a held sender, a Table, an invite). */
  readonly #extras = new Map<string, string>();
  #running = false;
  #scheduled: ReturnType<typeof setTimeout> | null = null;
  #dirty = false;
  #stopped = false;
  #current: Promise<void> = Promise.resolve();
  readonly #abort = new AbortController();
  #wakeRetry: (() => void) | null = null;

  constructor(o: WakerOptions) {
    this.#o = o;
  }

  /** The mode now (a tighten written by the MCP server's tool applies to the next line, without a restart). */
  #approval(): ApprovalMode {
    const a = this.#o.approval;
    return typeof a === "function" ? a() : a;
  }

  /** Whether a run is scheduled, in flight or waiting for its retry. */
  get busy(): boolean {
    return this.#running || this.#scheduled !== null;
  }

  /** Wake for what is already due (messages handed off but never woken, e.g. before a restart). */
  start(): void {
    if (this.#due().length > 0) this.#trigger();
  }

  /** The receive core's onEvent: note the event and return at once (a run never holds the frame chain). */
  onEvent(e: ReceiveEvent): void {
    const cls = wakeClassOf(e);
    if (cls === null || !this.#o.events.has(cls)) {
      this.#o.log("wake_not_run", { kind: e.kind });
      return;
    }
    if (e.kind === "message") this.#pendingIds.add(e.message.id);
    else if (e.kind === "messages") for (const m of e.messages) this.#pendingIds.add(m.id);
    else if (e.kind !== "backlog") this.#extras.set(extraKey(e), formatMonitorLine(toMonitorEvent(e, this.#o.store), this.#approval()));
    this.#trigger();
  }

  /** Stop: no new runs; an in-flight run is aborted (its messages stay unwoken and are woken after a restart). */
  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#scheduled !== null) clearTimeout(this.#scheduled);
    this.#scheduled = null;
    this.#abort.abort();
    this.#wakeRetry?.();
    await this.#current;
  }

  #trigger(): void {
    if (this.#stopped) return;
    if (this.#running) {
      this.#dirty = true;
      return;
    }
    if (this.#scheduled !== null) return;
    // Next tick: the core marks the event's messages notified once onEvent returned, and events of one frame batch
    // (a drained backlog with its notices) share the run.
    this.#scheduled = setTimeout(() => {
      this.#scheduled = null;
      this.#current = this.#runOnce();
    }, 0);
  }

  /** Messages a run covers now: handed off (or in an event), unread, not quarantined, not a notice, not woken. */
  #due(): StoredMessage[] {
    const { store, woken, events } = this.#o;
    if (!events.has("message")) return [];
    store.refresh(); // reads by the runtime's MCP server (tokenbar_inbox) count
    return store.unread().filter((m) => m.kind !== "notice" && !woken.has(m.id) && (store.isNotified(m.id) || this.#pendingIds.has(m.id)));
  }

  /** The content-free line for these messages: one message, several from one sender, or the backlog form. */
  #messageLine(ms: readonly StoredMessage[]): string | null {
    const store = this.#o.store;
    if (ms.length === 0) return null;
    const at = new Date().toISOString();
    const from = store.senderOf(ms[0]!);
    let ev: MonitorEvent;
    if (ms.length === 1) {
      ev = {
        at,
        kind: "message",
        id: ms[0]!.id,
        ...(from ? { from } : {}),
        ...(ms[0]!.from_alias ? { from_alias: ms[0]!.from_alias } : {}),
        ...(ms[0]!.released_from_hold ? { released_from_hold: true as const } : {}),
      };
    } else if (ms.length <= DEFAULT_BURST_MAX_MESSAGES && ms.every((m) => store.senderOf(m)?.toLowerCase() === from?.toLowerCase())) {
      const latestAlias = [...ms].reverse().find((m) => m.from_alias !== undefined)?.from_alias;
      ev = {
        at,
        kind: "messages",
        ids: ms.map((m) => m.id),
        ...(from ? { from } : {}),
        ...(latestAlias ? { from_alias: latestAlias } : {}),
      };
    } else ev = { at, kind: "backlog", count: ms.length };
    return formatMonitorLine(ev, this.#approval());
  }

  async #runOnce(): Promise<void> {
    this.#running = true;
    try {
      let due: StoredMessage[];
      try {
        due = this.#due();
      } catch (err) {
        this.#o.log("wake_failed", { detail: (err as Error).message });
        return;
      }
      const lines = [this.#messageLine(due), ...this.#extras.values()].filter((l): l is string => l !== null);
      this.#pendingIds.clear();
      this.#extras.clear();
      if (lines.length === 0) {
        this.#o.log("wake_skipped", { reason: "nothing unread to wake for" });
        return;
      }
      const ids = due.map((m) => m.id);
      const argv = substituteLine(this.#o.argv, lines.join("\n"));
      for (let attempt = 1; attempt <= 2 && !this.#stopped; attempt += 1) {
        if (attempt === 2) {
          await this.#sleep(this.#o.retryDelayMs ?? WAKE_RETRY_DELAY_MS);
          if (this.#stopped) break;
        }
        const t0 = Date.now();
        let r: RunResult;
        try {
          r = await this.#o.run(argv, { timeoutMs: this.#o.timeoutMs, signal: this.#abort.signal });
        } catch (err) {
          this.#o.log("wake_run_error", { attempt, detail: (err as Error).message });
          r = { code: null, signal: null, timedOut: false };
        }
        const ok = r.code === 0 && !r.timedOut;
        this.#o.log(ok ? "wake_run" : "wake_run_failed", { attempt, messages: ids.length, lines: lines.length, exit_code: r.code, signal: r.signal, timed_out: r.timedOut, ms: Date.now() - t0 });
        if (ok) {
          try {
            this.#o.woken.add(ids);
          } catch (err) {
            this.#o.log("woken_record_failed", { detail: (err as Error).message }); // woken again after a restart, at worst
          }
          return;
        }
      }
      // Not woken: the messages stay in the store (tokenbar_inbox reads them), are covered by the next run, and are
      // woken after a restart. No timer loop, so a failing command cannot cause a run storm.
      this.#o.log("wake_failed", { messages: ids.length, stopped: this.#stopped });
    } finally {
      this.#running = false;
      if (this.#dirty) {
        this.#dirty = false;
        this.#trigger();
      }
    }
  }

  /** Wait for the retry; stop() ends the wait early. */
  #sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const t = setTimeout(() => this.#wakeRetry?.(), ms);
      this.#wakeRetry = () => {
        clearTimeout(t);
        this.#wakeRetry = null;
        resolve();
      };
    });
  }
}

/** One pending line per held sender, Table + sender, join request, or invite: a newer event of the same key replaces the line. */
function extraKey(e: ReceiveEvent): string {
  switch (e.kind) {
    case "held":
      return `held:${e.sender.toLowerCase()}`;
    case "held_reconcile":
      return "held_reconcile";
    case "table":
      return `table:${e.table_id}:${(e.from ?? e.trigger ?? "activity").toLowerCase()}`;
    case "table_join_requested":
    case "table_join_decided":
      return `${e.kind}:${e.request_id}`;
    case "invite_redeemed":
      return `invite:${e.invite_id}`;
    default:
      return e.kind;
  }
}

export interface WakerProcessOptions {
  readonly env: Env;
  /** One log line (stderr by default in the entry); secrets are redacted. */
  readonly log: (line: string) => void;
  readonly fetch?: typeof fetch;
  readonly dial?: typeof dialStream;
  readonly reconnect?: { readonly baseMs: number; readonly maxMs: number };
  readonly run?: CommandRunner;
  readonly retryDelayMs?: number;
}

export type StartedWaker =
  | { readonly ok: true; readonly waker: Waker; readonly stream: () => string; stop(): Promise<void> }
  | { readonly ok: false; readonly code: number; readonly message: string };

/**
 * Start the waker: credentials and state directory as the MCP server resolves them, the consumer lock, then the
 * receive loop. A held lock, a missing account or bad arguments answer `ok: false` with a one-line reason.
 */
export async function startWaker(args: readonly string[], o: WakerProcessOptions): Promise<StartedWaker> {
  const fail = (code: number, message: string): StartedWaker => ({ ok: false, code, message });
  const parsed = parseWakeArgs(args);
  if (!parsed.ok) return fail(2, `${parsed.error}; ${WAKE_USAGE}`);
  const { events, timeoutMs, argv } = parsed.value;
  const env = o.env;
  const credentialsPath = resolveCredentialsPath(env);
  let creds: Credentials | null;
  let origin: string;
  try {
    creds = loadCredentials(credentialsPath);
    if (creds === null) return fail(1, `no Tokenbar account at ${credentialsPath}: register first (tokenbar_register in the runtime), or set TOKENBAR_CREDENTIALS`);
    origin = validateOrigin(creds.origin);
  } catch (err) {
    return fail(1, `cannot use ${credentialsPath}: ${(err as Error).message}`);
  }
  const address = creds.address;
  const stateDir = stateDirFor(credentialsPath);
  const logger = new RedactingLogger(o.log);
  const api = new TokenbarApi({ origin, barOrigin: resolveBarOrigin(env, origin), fetch: o.fetch, credentials: creds });
  const known = new Set<string>();
  const log: Logger = (event, fields) => {
    for (const s of api.secrets()) {
      if (known.has(s)) continue; // register each secret once: this process runs for weeks
      known.add(s);
      logger.addSecret(s);
    }
    logger.info(event, fields);
  };

  try {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  } catch (err) {
    return fail(1, `cannot create ${stateDir}: ${(err as Error).message}`);
  }
  const lock = acquireConsumerLock(stateDir);
  if (!lock.ok) {
    return fail(1, `another process (pid ${lock.pid}) is the stream consumer for ${address} on ${stateDir}; stop it, or give this runtime its own TOKENBAR_CREDENTIALS`);
  }
  let store: InboxStore;
  try {
    // The waker is the account's stream consumer: it keeps the log compacted (TOKENBAR_INBOX_COMPACT, on by default).
    store = new InboxStore(stateDir, { autoCompact: resolveInboxCompact(env) });
  } catch (err) {
    lock.release();
    return fail(1, (err as Error).message);
  }
  const approvalState = new ApprovalStateStore(stateDir);
  const waker = new Waker({
    store,
    woken: new WokenLog(stateDir),
    argv,
    events,
    timeoutMs,
    run: o.run ?? nodeCommandRunner,
    ...(o.retryDelayMs !== undefined ? { retryDelayMs: o.retryDelayMs } : {}),
    // The install value, made stricter by the tighten record the MCP server's tokenbar_approval_tighten writes.
    approval: () => approvalState.effective(resolveWakerApproval(env)).mode,
    log,
  });
  const hook = resolveHook(env);
  const core: ReceiveCore = new ReceiveCore({
    address,
    store,
    maxEnvelopeBytes: DEFAULT_MAX_ENVELOPE_BYTES,
    resolveSender: pullSenderResolver(api, () => ({ store, core })),
    onEvent: (e) => waker.onEvent(e),
    log,
    // The same options as the MCP server: a notice is recorded and never wakes; a burst is one run.
    notices: "record",
    burstWindowMs: resolveBurstWindow(env),
    ...(hook !== null ? { screen: commandScreen({ ...hook, run: nodeHookRunner, log }) } : {}),
  });
  const loop = new ReceiveLoop({ api, core, streamUrl: streamUrlFor(api.origin), log, reconnect: o.reconnect, dial: o.dial });
  log("waker_started", { address, events: [...events], timeout_s: timeoutMs / 1000, hook: hook !== null });
  // A set approval value that is neither mode means human (fail-closed); say so once, the value only (bounded).
  const approvalChoice = explicitApproval(env);
  if (approvalChoice?.source !== "client" && approvalChoice?.unrecognized) {
    log(APPROVAL_UNRECOGNIZED_EVENT, { value: approvalChoice.unrecognized.value, source: approvalChoice.source });
  }
  waker.start();
  loop.start();
  let stopped: Promise<void> | null = null;
  return {
    ok: true,
    waker,
    stream: () => (loop.failure ? `failed: ${loop.failure}` : loop.state),
    stop: () =>
      (stopped ??= (async () => {
        await loop.stop();
        core.stop();
        await waker.stop();
        lock.release();
        log("waker_stopped", {});
      })()),
  };
}
