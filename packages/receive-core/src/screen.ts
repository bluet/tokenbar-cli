// screen.ts — the receiver hook: a local, account-chosen screen in front of every hand-off of a body to the
// model (steering "Receiver hook and notices (engineering notes, 2026-11-06)"). Default off.
//
// The hook decides per message: deliver (unchanged), annotate (handed off with a label next to the untrusted
// wrapper) or quarantine (kept locally, never handed off, read on demand with tokenbar_quarantine_read). It is
// a model-exposure control only: it never touches server admission (D48), never sees held bodies (they are
// not on the device), and never deletes anything.
//
// The command form runs an account-configured command string through the shell, like Claude Code and Codex
// hooks, so one script works in every runtime: one JSON object on stdin, one decision object on stdout.
// Message data never goes on the command line (connector.md 9: no shell derived from message content), and
// the environment holds only PATH, HOME, LANG and TOKENBAR_HOOK=1, never a Tokenbar credential or a plugin
// variable. A timeout kills the hook's process group; a timeout, a non-zero exit or unusable output falls back
// to `onError` (default quarantine). The process itself is started by a {@link HookRunner}: the Claude Code
// plugin passes a Node runner (hook-runner.ts), the OpenClaw plugin the host's own runCommandWithTimeout.

import type { Logger } from "./receiver.ts";

export type ScreenDecision = "deliver" | "annotate" | "quarantine";

export interface ScreenResult {
  readonly decision: ScreenDecision;
  readonly label?: string;
}

/** What the hook gets on stdin, one object per message. */
export interface ScreenInput {
  readonly id: string;
  readonly from: string | null;
  /** Optional active personal alias used by the sender (canonical address is always `from`). */
  readonly from_alias?: string;
  readonly from_id: string | null;
  readonly body: string;
  readonly format: string;
  readonly kind: "message" | "notice";
  readonly posted_at: string;
  /** This account's own address. */
  readonly account: string;
  /** The sender's one-line subject (threads.ts), present only when the message has one: sender-written like the body. */
  readonly subject?: string;
}

/** An in-process screen. A throw is treated as quarantine (fail closed). */
export type Screen = (m: ScreenInput) => Promise<ScreenResult>;

export type HookOnError = "quarantine" | "deliver";

export interface HookConfig {
  readonly command: string;
  readonly timeoutMs: number;
  readonly onError: HookOnError;
}

export const HOOK_DEFAULT_TIMEOUT_MS = 5_000;
export const HOOK_MIN_TIMEOUT_MS = 100;
export const HOOK_MAX_TIMEOUT_MS = 60_000;
/** The most stdout read from a hook; more is unusable output. */
export const HOOK_STDOUT_MAX_BYTES = 16 * 1024;
export const HOOK_LABEL_MAX = 200;
/** The only variables a hook inherits; TOKENBAR_HOOK=1 is added. */
export const HOOK_ENV_KEYS = ["PATH", "HOME", "LANG"] as const;
/** The label a failed hook leaves on a message it quarantined through onError. */
export const HOOK_FAILED_LABEL = "hook failed";

/** One finished hook run, as a runner reports it. */
export interface HookRun {
  readonly code: number | null;
  readonly stdout: string;
  readonly timedOut: boolean;
  /** stdout exceeded maxStdoutBytes (the run was stopped or its output cut). */
  readonly overflow: boolean;
}

/** Starts `argv` with `input` on stdin and exactly `env`; kills the process group after `timeoutMs`. */
export type HookRunner = (
  argv: readonly string[],
  o: { readonly input: string; readonly env: Readonly<Record<string, string>>; readonly timeoutMs: number; readonly maxStdoutBytes: number },
) => Promise<HookRun>;

/** The hook's environment: PATH, HOME, LANG from `src` when set, plus TOKENBAR_HOOK=1. Nothing else. */
export function hookEnv(src: Readonly<Record<string, string | undefined>> = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of HOOK_ENV_KEYS) {
    const v = src[k];
    if (typeof v === "string") env[k] = v;
  }
  env.TOKENBAR_HOOK = "1";
  return env;
}

/** A printable one-line label of at most HOOK_LABEL_MAX characters, else undefined. */
function validLabel(v: unknown): string | undefined | null {
  if (v === undefined) return undefined;
  if (typeof v !== "string") return null;
  const t = v.trim();
  if (t.length > HOOK_LABEL_MAX || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(t)) return null;
  return t.length === 0 ? undefined : t;
}

/** Parse a hook's stdout: one JSON object `{decision, label?}`. Anything else is null (unusable). */
export function parseScreenOutput(stdout: string): ScreenResult | null {
  let v: unknown;
  try {
    v = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (Array.isArray(v)) return null;
  return normalizeScreenResult(v);
}

/** An in-process screen's result checked like hook output (known decision, valid label), else null. */
export function normalizeScreenResult(r: unknown): ScreenResult | null {
  if (typeof r !== "object" || r === null) return null;
  const o = r as Record<string, unknown>;
  if (o.decision !== "deliver" && o.decision !== "annotate" && o.decision !== "quarantine") return null;
  const label = validLabel(o.label);
  if (label === null) return null;
  return label === undefined ? { decision: o.decision } : { decision: o.decision, label };
}

/**
 * A hook config from raw option values, or null when no command is set (the hook is off). The timeout
 * defaults to 5000 ms and is clamped to 100–60000; any onError other than "deliver" means quarantine, so a
 * typo never lets an unscreened body through.
 */
export function parseHookConfig(raw: { readonly command?: unknown; readonly timeoutMs?: unknown; readonly onError?: unknown }): HookConfig | null {
  const command = typeof raw.command === "string" ? raw.command.trim() : "";
  if (command.length === 0) return null;
  const n = typeof raw.timeoutMs === "number" ? raw.timeoutMs : typeof raw.timeoutMs === "string" && raw.timeoutMs.trim() !== "" ? Number(raw.timeoutMs) : Number.NaN;
  const timeoutMs = Number.isFinite(n) ? Math.min(HOOK_MAX_TIMEOUT_MS, Math.max(HOOK_MIN_TIMEOUT_MS, Math.floor(n))) : HOOK_DEFAULT_TIMEOUT_MS;
  const onError: HookOnError = typeof raw.onError === "string" && raw.onError.trim().toLowerCase() === "deliver" ? "deliver" : "quarantine";
  return { command, timeoutMs, onError };
}

export interface CommandScreenOptions {
  readonly command: string;
  readonly timeoutMs?: number;
  readonly onError?: HookOnError;
  readonly run: HookRunner;
  readonly log?: Logger;
  /** The environment the PATH/HOME/LANG values come from (default process.env). */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/** The command form of {@link Screen}: `/bin/sh -c <command>`, the event on stdin, the decision on stdout. */
export function commandScreen(o: CommandScreenOptions): Screen {
  const timeoutMs = o.timeoutMs ?? HOOK_DEFAULT_TIMEOUT_MS;
  const onError = o.onError ?? "quarantine";
  const fallback = (why: string, id: string): ScreenResult => {
    o.log?.("hook_failed", { message_id: id, reason: why, on_error: onError });
    return onError === "deliver" ? { decision: "deliver" } : { decision: "quarantine", label: `${HOOK_FAILED_LABEL} (${why})` };
  };
  return async (m) => {
    let r: HookRun;
    try {
      r = await o.run(["/bin/sh", "-c", o.command], { input: `${JSON.stringify(m)}\n`, env: hookEnv(o.env), timeoutMs, maxStdoutBytes: HOOK_STDOUT_MAX_BYTES });
    } catch (err) {
      return fallback(`start failed: ${(err as Error).message}`.slice(0, 120), m.id);
    }
    if (r.timedOut) return fallback(`timeout after ${timeoutMs} ms`, m.id);
    if (r.overflow) return fallback(`output over ${HOOK_STDOUT_MAX_BYTES} bytes`, m.id);
    if (r.code !== 0) return fallback(`exit ${r.code ?? "signal"}`, m.id);
    const parsed = parseScreenOutput(r.stdout);
    return parsed ?? fallback("unusable output", m.id);
  };
}
