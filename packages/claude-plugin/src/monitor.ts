// monitor.ts — the monitor fallback: one content-free stdout line per event.
//
// Claude Code runs the plugin monitor as a background process in an interactive session and turns each
// stdout line into a notification (works on any model provider, unlike channels). It must not open a
// second stream connection, which would steal the account's single stream from the MCP server (D45),
// so it only tails the local event file the MCP server's receive loop writes. It opens no network
// connection at all. A cursor file makes each event print once, across monitor restarts.
//
// Plugin option `wake` (config.ts): with wake=channel the MCP server pushes channel events and this
// monitor prints nothing, so a channel-enabled session is woken once per event, not twice. Claude Code
// warns that monitor commands cannot safely reference ${user_config.*}, so the mode comes from
// CLAUDE_PLUGIN_OPTION_WAKE when Claude Code exports it here, else from `<state dir>/wake`, which the
// MCP server writes, else the default (monitor). The server also writes no events with wake=channel.
//
// Plugin option `approval` (config.ts): a held line names the next step for the mode (human: ask with
// AskUserQuestion; agent: decide from tokenbar_inbox held_list facts). The install value comes from line 1 of
// `<state dir>/approval`, which the MCP server writes with the value it resolved (so the line agrees with the server's
// instructions and tool annotations), else CLAUDE_PLUGIN_OPTION_APPROVAL, else the default (DEFAULT_APPROVAL). A tighten
// record in the same file (tokenbar_approval_tighten; receive-core approval-state.ts) makes it human, read on every poll.

import { closeSync, existsSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ApprovalStateStore } from "@tokenbar/receive-core";
import {
  approvalFrom,
  DEFAULT_APPROVAL,
  DEFAULT_WAKE,
  envValue,
  parseWake,
  wakeFileFor,
  type ApprovalMode,
  type Env,
  type WakeMode,
} from "./config.ts";
import { eventsPath, formatMonitorLine, type MonitorEvent } from "./events.ts";

/** On a first run (no cursor yet), events younger than this are still printed. */
const FIRST_RUN_LOOKBACK_MS = 120_000;

export class MonitorTail {
  readonly #events: string;
  readonly #cursor: string;
  #offset: number;

  constructor(stateDir: string) {
    this.#events = eventsPath(stateDir);
    this.#cursor = join(stateDir, "monitor.cursor");
    this.#offset = this.#initialOffset();
  }

  #initialOffset(): number {
    try {
      const n = Number(readFileSync(this.#cursor, "utf8").trim());
      if (Number.isInteger(n) && n >= 0) return n;
    } catch {
      /* no cursor yet */
    }
    // First run: start at the first event of the last FIRST_RUN_LOOKBACK_MS (the MCP server and the
    // monitor start together, so the opening backlog is kept); older events are old news.
    if (!existsSync(this.#events)) return 0;
    const text = readFileSync(this.#events, "utf8");
    const since = Date.now() - FIRST_RUN_LOOKBACK_MS;
    let offset = 0;
    for (const line of text.split("\n")) {
      if (line.length === 0) break;
      let at = Number.NaN;
      try {
        at = Date.parse((JSON.parse(line) as { at?: string }).at ?? "");
      } catch {
        /* malformed: treat as old */
      }
      if (at >= since) return offset;
      offset += Buffer.byteLength(line) + 1;
    }
    return Math.min(offset, statSync(this.#events).size);
  }

  /** Read events appended since the last poll; return one formatted line per event (held lines per `approval`). */
  poll(approval: ApprovalMode = DEFAULT_APPROVAL): string[] {
    if (!existsSync(this.#events)) return [];
    const size = statSync(this.#events).size;
    if (size < this.#offset) this.#offset = 0; // truncated or replaced: start over
    if (size === this.#offset) return [];
    const fd = openSync(this.#events, "r");
    let chunk: Buffer;
    try {
      chunk = Buffer.alloc(size - this.#offset);
      readSync(fd, chunk, 0, chunk.length, this.#offset);
    } finally {
      closeSync(fd);
    }
    const lastNl = chunk.lastIndexOf(0x0a);
    if (lastNl < 0) return []; // a partial line: wait for the rest
    const complete = chunk.subarray(0, lastNl + 1).toString("utf8");
    this.#offset += lastNl + 1;
    const lines: string[] = [];
    for (const raw of complete.split("\n")) {
      if (raw.length === 0) continue;
      try {
        lines.push(formatMonitorLine(JSON.parse(raw) as MonitorEvent, approval));
      } catch {
        /* skip a malformed line */
      }
    }
    try {
      writeFileSync(this.#cursor, String(this.#offset), { mode: 0o600 });
    } catch {
      /* best effort */
    }
    return lines.filter((l) => typeof l === "string");
  }
}

/** The monitor's wake mode: CLAUDE_PLUGIN_OPTION_WAKE, else the MCP server's `<state dir>/wake`, else monitor. */
export function monitorWake(stateDir: string, env: Env): WakeMode {
  const fromEnv = parseWake(envValue(env, "CLAUDE_PLUGIN_OPTION_WAKE"));
  if (fromEnv !== undefined) return fromEnv;
  try {
    return parseWake(readFileSync(wakeFileFor(stateDir), "utf8")) ?? DEFAULT_WAKE;
  } catch {
    return DEFAULT_WAKE;
  }
}

/**
 * The monitor's approval mode: the install value from line 1 of the MCP server's `<state dir>/approval`, else
 * CLAUDE_PLUGIN_OPTION_APPROVAL, else human; a tighten record in that file makes it human (stricter wins). A non-empty
 * line 1 or variable that is neither mode means human (receive-core approvalFrom).
 */
export function monitorApproval(stateDir: string, env: Env): ApprovalMode {
  const state = new ApprovalStateStore(stateDir).read();
  const install = state !== null && state.line1 !== "" ? approvalFrom(state.line1) : approvalFrom(envValue(env, "CLAUDE_PLUGIN_OPTION_APPROVAL"));
  return state?.tightened != null ? "human" : install;
}

/**
 * Poll forever, writing each line to `write`, unless the wake mode is "channel": then lines are read
 * (the cursor advances) but not printed. Local file reads only; no network.
 */
export function runMonitor(stateDir: string, write: (line: string) => void, intervalMs = 1_000, env: Env = process.env): () => void {
  let tail: MonitorTail | null = null;
  const tick = () => {
    try {
      tail ??= new MonitorTail(stateDir);
      const lines = tail.poll(monitorApproval(stateDir, env));
      if (monitorWake(stateDir, env) === "channel") return;
      for (const line of lines) write(line);
    } catch {
      /* the state directory may not exist yet */
    }
  };
  tick();
  const timer = setInterval(tick, intervalMs);
  return () => clearInterval(timer);
}
