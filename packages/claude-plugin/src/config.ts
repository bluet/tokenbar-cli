// config.ts — paths and origin for the Claude Code plugin (D46 rung 2).
//
// Identity is one Tokenbar account per Claude Code session-identity, never shared: the credentials file
// defaults to ${CLAUDE_PLUGIN_DATA}/credentials.json and TOKENBAR_CREDENTIALS selects another file, so
// two sessions can each run their own account. Everything local to that account (inbox store, event
// file for the monitor, consumer lock) lives in a state directory derived from the credentials path.
//
// The origin defaults to the production server and is overridden by TOKENBAR_ORIGIN. Only https is
// accepted, plus plain http to a loopback host for local development and tests, so the JWT and master
// token never travel in clear text to a remote host. The Bar origin (TOKENBAR_BAR_ORIGIN, same rules) is
// where the Bar routes and the Bar sign-in go; unset, the account's origin serves the Bar too.

import { homedir } from "node:os";
import { join } from "node:path";
import {
  approvalWarning,
  autoCompactFrom,
  DEFAULT_APPROVAL,
  DEFAULT_BAR_ORIGIN,
  OriginError,
  parseApproval,
  parseHookConfig,
  resolveBarOrigin as resolveBarOriginCore,
  UNRECOGNIZED_APPROVAL,
  validateBarOrigin,
  validateOrigin,
  type ApprovalMode,
  type ApprovalWarning,
  type AutoCompactOptions,
  type HookConfig,
} from "@tokenbar/receive-core";

// Shared with the other client plugins (packages/receive-core); re-exported so this package's modules
// keep one config import.
export {
  ADDRESS_RE,
  approvalFrom,
  DEFAULT_APPROVAL,
  OriginError,
  isAddress,
  isLoopbackHost,
  parseApproval,
  stateDirFor,
  streamUrlFor,
  validateOrigin,
  type ApprovalMode,
} from "@tokenbar/receive-core";

export const DEFAULT_ORIGIN = "https://tokenbar.me";

export type Env = Readonly<Record<string, string | undefined>>;

/**
 * Read one environment value. Empty strings count as unset, and so does a value that still contains a
 * `${` placeholder: if Claude Code ever passes an unexpanded `${VAR}` through, the default applies.
 */
export function envValue(env: Env, key: string): string | undefined {
  const raw = env[key];
  if (typeof raw !== "string") return undefined;
  const v = raw.trim();
  if (v.length === 0 || v.includes("${")) return undefined;
  return v;
}

export function resolveDataDir(env: Env): string {
  return envValue(env, "CLAUDE_PLUGIN_DATA") ?? join(envValue(env, "HOME") ?? homedir(), ".tokenbar-claude");
}

export function resolveCredentialsPath(env: Env): string {
  return envValue(env, "TOKENBAR_CREDENTIALS") ?? join(resolveDataDir(env), "credentials.json");
}

export function resolveOrigin(env: Env): string {
  return validateOrigin(envValue(env, "TOKENBAR_ORIGIN") ?? DEFAULT_ORIGIN);
}

/**
 * The Bar origin from TOKENBAR_BAR_ORIGIN:
 * - `"none"` / `"off"` / `"disabled"` / `"null"` -> `null` (L1-only deployment: Bar disabled).
 * - Unset: when `origin` is passed and equals `DEFAULT_ORIGIN` (`https://tokenbar.me`), defaults to
 *   `DEFAULT_BAR_ORIGIN` (`https://bar.tokenbar.io`); otherwise `undefined` (single-host / test origin).
 * - Any other non-empty string -> validated https (or loopback http) origin.
 * Never saved in the credentials file.
 * @throws {OriginError} When the value is not an https origin (or http to a loopback host)
 */
export function resolveBarOrigin(env: Env, origin?: string): string | null | undefined {
  const raw = envValue(env, "TOKENBAR_BAR_ORIGIN");
  if (raw === undefined) {
    return origin === DEFAULT_ORIGIN ? DEFAULT_BAR_ORIGIN : undefined;
  }
  if (origin !== undefined) return resolveBarOriginCore(raw, origin);
  const trimmed = raw.trim();
  if (["none", "off", "disabled", "null"].includes(trimmed.toLowerCase())) return null;
  return validateBarOrigin(trimmed);
}

/**
 * How new events wake the open session (plugin option `wake`, D46 rung 2). Claude Code documents no
 * signal telling a server it was loaded as a channel ("If the session hasn't loaded your server as a
 * channel, or the organization policy blocks it, Claude Code drops the events silently and returns no
 * error to your server."), so the account picks one surface, and each event wakes the session once:
 *   - "monitor" (default): the monitor prints a content-free line; the MCP server pushes no channel event.
 *     Works on every model provider and needs no research-preview flag.
 *   - "channel": the MCP server pushes channel events; the monitor prints nothing. For sessions launched
 *     with --channels or --dangerously-load-development-channels.
 *   - "both": both surfaces; a channel-enabled session sees every event twice.
 */
export type WakeMode = "channel" | "monitor" | "both";
export const DEFAULT_WAKE: WakeMode = "monitor";

/** A valid wake mode, or undefined (unset, unexpanded `${user_config.wake}`, or an unknown value). */
export function parseWake(raw: string | undefined): WakeMode | undefined {
  const v = raw?.trim().toLowerCase();
  return v === "channel" || v === "monitor" || v === "both" ? v : undefined;
}

/**
 * The MCP server's wake mode: TOKENBAR_WAKE (the manifest sets it from `${user_config.wake}`), then
 * CLAUDE_PLUGIN_OPTION_WAKE (Claude Code exports plugin options to plugin subprocesses), else the default.
 */
export function resolveWake(env: Env): WakeMode {
  return parseWake(envValue(env, "TOKENBAR_WAKE")) ?? parseWake(envValue(env, "CLAUDE_PLUGIN_OPTION_WAKE")) ?? DEFAULT_WAKE;
}

/** The file where the MCP server records its wake mode for the monitor: `<state dir>/wake`. */
export function wakeFileFor(stateDir: string): string {
  return join(stateDir, "wake");
}

/**
 * Who decides held senders (plugin option `approval`, D48: "who decides is the account's choice: a server
 * rule, the agent itself, or its human"). Floor 1 holds in both modes: a held message's own content can
 * never cause its admission, because the body is withheld and notices carry no content.
 *   - "human" (the default; human mode, human-in-the-loop; "person" is its legacy name): Claude asks the person at this
 *     session with AskUserQuestion, then calls the approval tool; the tool carries
 *     `anthropic/requiresUserInteraction`, so Claude Code also asks the person to confirm the call.
 *   - "agent" (the flag an autonomous install sets): Claude decides from the facts tokenbar_inbox held_list shows (sender, count, times,
 *     account age, contacted before) and the standing admission policy; the approval tools carry no confirm
 *     annotation.
 */
export type ApprovalVariable = "TOKENBAR_APPROVAL" | "CLAUDE_PLUGIN_OPTION_APPROVAL";

/**
 * The mode in effect and why: a variable set it, or nothing did and the MCP client's default applies. `pluginDefault`
 * marks TOKENBAR_APPROVAL from the plugin manifest holding the userConfig default (pluginDefaultApproval);
 * `pluginOption` marks any other recognized value in a plugin launch: the person set the plugin option, not a variable.
 */
export type ApprovalChoice =
  | {
      readonly mode: ApprovalMode;
      readonly source: ApprovalVariable;
      readonly unrecognized?: ApprovalWarning;
      readonly pluginDefault?: true;
      readonly pluginOption?: true;
    }
  | { readonly mode: ApprovalMode; readonly source: "client"; readonly client?: string };

/** The `approval` userConfig default in .claude-plugin/plugin.json (a test keeps the two equal). */
export const PLUGIN_APPROVAL_DEFAULT: ApprovalMode = DEFAULT_APPROVAL;

/**
 * Whether TOKENBAR_APPROVAL is the plugin manifest's `${user_config.approval}` holding the userConfig default, so
 * tokenbar_account whoami says "default", not "set by". The manifest always passes that variable, so its presence alone is no
 * choice. Claude Code 2.1.319 starts a plugin's stdio MCP server with env `{CLAUDE_PLUGIN_ROOT, CLAUDE_PLUGIN_DATA,
 * ...manifest env}`: CLAUDE_PLUGIN_ROOT marks a manifest launch, and the manifest's TOKENBAR_APPROVAL replaces any
 * value inherited from the shell. A person who sets approval=agent explicitly also reads as the default: the
 * expanded value is the same, and it is the default value.
 */
export function pluginDefaultApproval(env: Env): boolean {
  return envValue(env, "CLAUDE_PLUGIN_ROOT") !== undefined && parseApproval(envValue(env, "TOKENBAR_APPROVAL")) === PLUGIN_APPROVAL_DEFAULT;
}

/**
 * The `clientInfo.name` Claude Code sends in the MCP initialize request. Verified in the Claude Code 2.1.318
 * binary: `new Client({name: "claude-code", title: "Claude Code", ...})`.
 */
export const CLAUDE_CODE_CLIENT_NAME = "claude-code";

/** Whether an MCP client name is Claude Code's (trimmed, case-insensitive). */
export function isClaudeCodeClient(name: string | undefined): boolean {
  return name?.trim().toLowerCase() === CLAUDE_CODE_CLIENT_NAME;
}

/**
 * The approval mode a variable sets: TOKENBAR_APPROVAL (the manifest sets it from `${user_config.approval}`),
 * then CLAUDE_PLUGIN_OPTION_APPROVAL. A value that is set but is neither human nor agent (nor the legacy "person")
 * means human, so a mistyped "human" never removes the person's confirm prompt; `unrecognized` then carries the
 * receive-core warning (start-up log and tokenbar_account whoami line). Undefined when neither is set (unset, empty, or an unexpanded placeholder).
 */
export function explicitApproval(env: Env): ApprovalChoice | undefined {
  const keys = ["TOKENBAR_APPROVAL", "CLAUDE_PLUGIN_OPTION_APPROVAL"] as const;
  for (const source of keys) {
    const mode = parseApproval(envValue(env, source));
    if (mode === undefined) continue;
    if (source === "TOKENBAR_APPROVAL" && pluginDefaultApproval(env)) return { mode, source, pluginDefault: true };
    // In a plugin launch both variables carry the plugin option (the manifest's `${user_config.approval}`, or Claude
    // Code's CLAUDE_PLUGIN_OPTION_APPROVAL), so tokenbar_account whoami names the option, not a variable never set.
    return envValue(env, "CLAUDE_PLUGIN_ROOT") !== undefined ? { mode, source, pluginOption: true } : { mode, source };
  }
  const typo = keys.find((k) => envValue(env, k) !== undefined);
  const warning = typo !== undefined ? approvalWarning(envValue(env, typo)) : null;
  return typo !== undefined && warning !== null ? { mode: UNRECOGNIZED_APPROVAL, source: typo, unrecognized: warning } : undefined;
}

/**
 * The MCP server's approval mode for a connected client: a variable wins (explicitApproval); otherwise human for
 * every client (founder decision 2026-11-11, steering D51 "Install-time rule"; an autonomous install sets
 * approval=agent). Outside Claude Code, human mode refuses the widening calls and names the tokenbar-claude CLI line
 * (plugin.ts personOnly). Agent mode decides from tokenbar_inbox held_list facts and the standing admission policy only and
 * leaves a sender held when unsure (D48). The client name is kept for tokenbar_account whoami's reason.
 */
export function resolveClientApproval(env: Env, clientName: string | undefined): ApprovalChoice {
  return explicitApproval(env) ?? { mode: DEFAULT_APPROVAL, source: "client", ...(clientName ? { client: clientName } : {}) };
}

/** The approval mode from variables alone: a variable, else human (DEFAULT_APPROVAL). */
export function resolveApproval(env: Env): ApprovalMode {
  return explicitApproval(env)?.mode ?? DEFAULT_APPROVAL;
}

/**
 * The session-CLI waker's approval mode, the same rule as resolveApproval. The waker resumes Codex or headless
 * Claude Code (`claude -p`), where no AskUserQuestion menu exists: in human mode the server instructions then say to
 * tell the person the held sender and leave it held. An unattended waker that should decide sets TOKENBAR_APPROVAL=agent.
 */
export const resolveWakerApproval = resolveApproval;

/**
 * The install's approval state file, `<state dir>/approval` (receive-core approval-state.ts): line 1 is the install
 * value the MCP server resolved, for the monitor (monitor commands cannot safely reference ${user_config.*}, the same
 * reason as the wake file); line 2, `tightened <ISO>`, is written by tokenbar_approval_tighten and removed only by
 * tokenbar_approval_clear (the person's confirm prompt) or by hand.
 */
export function approvalFileFor(stateDir: string): string {
  return join(stateDir, "approval");
}

/** The burst merge window when no option sets one. */
export const DEFAULT_BURST_WINDOW_MS = 1500;
const BURST_WINDOW_MAX_MS = 60_000;

/**
 * Burst merge (plugin option burst_window_ms; steering "Burst merge"): messages from one sender that arrive within
 * this many ms of each other become one event (one wake). TOKENBAR_BURST_WINDOW_MS (the manifest sets it from
 * `${user_config.burst_window_ms}`), then CLAUDE_PLUGIN_OPTION_BURST_WINDOW_MS, else 1500. 0 turns it off; a number
 * outside 0–60000 is clamped; anything else means the default. A group never waits more than 10 s in total.
 */
export function resolveBurstWindow(env: Env): number {
  const raw = envValue(env, "TOKENBAR_BURST_WINDOW_MS") ?? envValue(env, "CLAUDE_PLUGIN_OPTION_BURST_WINDOW_MS");
  const n = raw === undefined ? Number.NaN : Number(raw);
  return Number.isFinite(n) ? Math.min(BURST_WINDOW_MAX_MS, Math.max(0, Math.floor(n))) : DEFAULT_BURST_WINDOW_MS;
}

/**
 * The inbox's automatic compaction for the session-CLI waker (the account's stream consumer): TOKENBAR_INBOX_COMPACT
 * (default on; 0, false, off or no turns it off), TOKENBAR_INBOX_KEEP_HANDLED (handled messages kept by count, default
 * 200), TOKENBAR_INBOX_KEEP_HOURS (handled messages admitted within this many hours are kept, default 24). A value
 * that is not valid means the default (receive-core autoCompactFrom).
 */
export function resolveInboxCompact(env: Env): false | AutoCompactOptions {
  return autoCompactFrom({
    enabled: envValue(env, "TOKENBAR_INBOX_COMPACT"),
    keepHandled: envValue(env, "TOKENBAR_INBOX_KEEP_HANDLED"),
    keepHours: envValue(env, "TOKENBAR_INBOX_KEEP_HOURS"),
  });
}

/**
 * The receiver hook (plugin options hook_command, hook_timeout_ms, hook_on_error; steering "Receiver hook and
 * notices"), or null when no command is set (the default: off). Each value is read like the other options:
 * TOKENBAR_HOOK_* (the manifest sets it from `${user_config.*}`), then CLAUDE_PLUGIN_OPTION_HOOK_*. The timeout
 * defaults to 5000 ms (100–60000); any onError other than "deliver" means quarantine.
 */
export function resolveHook(env: Env): HookConfig | null {
  const pick = (suffix: string) => envValue(env, `TOKENBAR_HOOK_${suffix}`) ?? envValue(env, `CLAUDE_PLUGIN_OPTION_HOOK_${suffix}`);
  return parseHookConfig({ command: pick("COMMAND"), timeoutMs: pick("TIMEOUT_MS"), onError: pick("ON_ERROR") });
}

/**
 * The configured standing admission policy (no-human plan G2): TOKENBAR_ADMISSION_POLICY, then
 * CLAUDE_PLUGIN_OPTION_ADMISSION_POLICY. Local only, never sent to Tokenbar; a policy set with
 * tokenbar_policy admission_set (a file in the state directory) takes its place until cleared.
 */
export function resolveAdmissionPolicy(env: Env): string | undefined {
  return envValue(env, "TOKENBAR_ADMISSION_POLICY") ?? envValue(env, "CLAUDE_PLUGIN_OPTION_ADMISSION_POLICY");
}
