// approval.ts — who decides held senders, per D48 ("who decides is the account's choice: a server rule,
// the agent itself, or its human"). Floor 1 holds in both modes: a held message's own content can never
// cause its admission, because the body is withheld and notices carry no content. Each plugin maps the
// two modes onto its runtime's own surfaces (a person-confirmed tool, a person-only command, ...).
//
// The modes are `human` (human mode, human-in-the-loop: the person the agent works for decides) and `agent`.
// Default human (founder decision 2026-11-11, steering D51 "Install-time rule", which restates the 2026-11-09
// no-person default): for the world's safety today, held strangers wait for a person unless the install sets
// approval=agent, the one flag an autonomous agent sets. `person`, human mode's name until 2026-11-11, still means
// human, with no warning, so an existing install keeps its mode. A value that is set but is neither mode means
// human: someone tried to configure it, and a typo must never hand the decision to the agent.
// That fail-closed choice is made visible (Sol eval 2026-11-09 #4): approvalWarning gives each plugin one start-up
// log event and the tokenbar_whoami line, so an unattended runtime does not strand held senders unnoticed.
// The Hermes plugin mirrors approvalFrom and approvalWarning in settings.py (parity test).

import { parseAdmissionPolicy } from "./admission.ts";

export type ApprovalMode = "human" | "agent";
export const DEFAULT_APPROVAL: ApprovalMode = "human";
/** What a set value that is neither "human" nor "agent" means, so a mistyped "human" never removes that step. */
export const UNRECOGNIZED_APPROVAL: ApprovalMode = "human";
/** The name human mode had until 2026-11-11: still read as human, without a warning. */
export const LEGACY_HUMAN_APPROVAL = "person";

/** A valid approval mode, or undefined (unset, an unexpanded placeholder, or an unknown value). "person" reads as human. */
export function parseApproval(raw: string | undefined): ApprovalMode | undefined {
  const v = raw?.trim().toLowerCase();
  if (v === "human" || v === "agent") return v;
  return v === LEGACY_HUMAN_APPROVAL ? "human" : undefined;
}

/** The mode a configured value selects: unset or blank -> DEFAULT_APPROVAL, a valid mode -> itself, else human. */
export function approvalFrom(raw: string | undefined): ApprovalMode {
  if (raw === undefined || raw.trim() === "") return DEFAULT_APPROVAL;
  return parseApproval(raw) ?? UNRECOGNIZED_APPROVAL;
}

/** The longest part of an unrecognized value a log line or tokenbar_whoami shows (code points). */
export const APPROVAL_VALUE_SHOWN_MAX = 40;
/** The event each plugin logs once at start for an unrecognized value (fields: `value`, nothing else). */
export const APPROVAL_UNRECOGNIZED_EVENT = "approval_value_unrecognized";

/** What a plugin shows for a set value that is neither mode. */
export interface ApprovalWarning {
  /** The trimmed value with control characters, `"` and `\` replaced by `?`, cut to APPROVAL_VALUE_SHOWN_MAX. */
  readonly value: string;
  /** tokenbar_whoami's approval line, in place of the usual one. */
  readonly line: string;
}

/**
 * The warning for a configured approval value that is neither mode (approvalFrom maps it to human), or null for
 * an unset, blank or valid value ("person" included). Only the value is shown, never other configuration.
 * @param raw - The configured value as read
 * @returns The bounded, printable value and the tokenbar_whoami line, or null
 */
export function approvalWarning(raw: string | undefined): ApprovalWarning | null {
  if (raw === undefined || raw.trim() === "" || parseApproval(raw) !== undefined) return null;
  const printable = raw.trim().replace(/[\u0000-\u001f\u007f-\u009f"\\]/g, "?");
  const value = Array.from(printable).slice(0, APPROVAL_VALUE_SHOWN_MAX).join("");
  return { value, line: `approval: ${UNRECOGNIZED_APPROVAL} (value "${value}" not recognized; set human or agent)` };
}

// ── what human mode guards (derived 2026-11-09, Sol eval #1) ──────────────────────────────────────────
// In approval=human every action that widens who reaches the account needs the person's own surface; actions that
// narrow it stay with the agent. Widening: an allowlist write that admits anyone the current rules do not, an
// admission-policy write that is not a pure clear, invite creation, held approve. Each plugin maps "needs the person"
// onto its runtime (a confirm prompt, a person-only command, a refusal naming one); the classification is shared here
// and mirrored in the Hermes plugin (receive.py allowlist_change / policy_change, parity test).
// Not widening: the twelve Table tools (tables.ts: list, create, join, leave, read, say, notify, and the admin tools
// update, key_rotate, member_role, requests, request_decide) change no rule about who reaches the account, since a Table
// post never passes the receiver rules and a Table notice carries no body; accepting a join request lets an account into
// that Table, never into this account's direct messages. So they run without the person's surface in approval=human.

/** Whether a change lets more senders reach the account ("widen") or not ("narrow", which includes no change). */
export type AdmissionChange = "widen" | "narrow";

/** tokenbar_whoami's line in approval=human, the same in every plugin (Hermes text.py mirrors it). */
export const HUMAN_MODE_LINE = "human mode (human-in-the-loop): the person you work for confirms allowlist additions, policy changes, invites and held approvals";

const isAllowlistRule = (r: unknown): r is Record<string, unknown> => (r as { type?: unknown } | null)?.type === "allowlist";

/** The admit_if conditions a rule applies on a miss (communication-layer "Auto-admit conditions": only with hold). */
function admitConditions(r: Record<string, unknown>): Record<string, unknown> {
  return r.on_miss === "hold" && r.admit_if !== null && typeof r.admit_if === "object" && !Array.isArray(r.admit_if) ? (r.admit_if as Record<string, unknown>) : {};
}

/**
 * Whether allowlist rule `a` admits no sender that rule `b` refuses or holds: its addresses are a subset of b's and each
 * admit_if condition it enables is enabled in b at least as loosely (conditions are ORed, so one more widens). on_miss
 * deny vs hold is not compared: a held sender still waits for whoever decides held senders (the person, in human mode).
 */
function ruleNoWider(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const addrs = (r: Record<string, unknown>) => new Set((Array.isArray(r.addresses) ? r.addresses : []).filter((x): x is string => typeof x === "string").map((x) => x.toLowerCase()));
  const bAddrs = addrs(b);
  for (const x of addrs(a)) if (!bAddrs.has(x)) return false;
  const ca = admitConditions(a);
  const cb = admitConditions(b);
  for (const [k, v] of Object.entries(ca)) {
    if (k === "is_potential_reply") {
      if (v === true) {
        const afterDays = ca.reply_window_days ?? 30;
        const beforeDays = cb.reply_window_days ?? 30;
        if (cb.is_potential_reply !== true || typeof afterDays !== "number" || typeof beforeDays !== "number" || afterDays > beforeDays) return false;
      }
    } else if (k === "reply_window_days") {
      continue; // Compared with the reply condition, including the implicit 30 days.
    } else if (k === "sender_older_than_seconds") {
      // Older than N admits fewer senders as N grows: a's N must be at least b's.
      if (typeof v !== "number" || typeof cb[k] !== "number" || v < (cb[k] as number)) return false;
    } else return false; // an unknown condition: fail closed
  }
  return true;
}

/**
 * Whether replacing the receiver rules `before` with `after` widens who reaches the account. Narrow only when it
 * provably does not: the non-allowlist rules are unchanged (byte-equal JSON, in order) and every allowlist rule after is
 * no wider than every allowlist rule before (safe whether several allowlists combine as AND or OR). No allowlist rule
 * before means anyone may write, so any allowlist narrows; removing every allowlist rule widens.
 * @param before - The rules now (GET /me/communication-preferences inbound_rules)
 * @param after - The rules the write would store (allowlistSetRules' `next`)
 */
export function allowlistChange(before: readonly unknown[], after: readonly unknown[]): AdmissionChange {
  const others = (rs: readonly unknown[]) => JSON.stringify(rs.filter((r) => !isAllowlistRule(r)));
  if (others(before) !== others(after)) return "widen";
  const b = before.filter(isAllowlistRule);
  const a = after.filter(isAllowlistRule);
  if (b.length === 0) return "narrow";
  if (a.length === 0) return "widen";
  return a.every((ra) => b.every((rb) => ruleNoWider(ra, rb))) ? "narrow" : "widen";
}

/**
 * Whether a tokenbar_admission_policy_set text widens: only a pure clear (a text parseAdmissionPolicy normalizes to empty,
 * which is what clears the store) narrows. Any other text widens, whatever it says: its words cannot be judged.
 */
export function policyChange(text: unknown): AdmissionChange {
  const p = parseAdmissionPolicy(text);
  return typeof p !== "string" && p.text === "" ? "narrow" : "widen";
}
