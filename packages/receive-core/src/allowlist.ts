// allowlist.ts — a local mirror of the account's receiver rules (allowlisted and not blocklisted).
//
// The server's receiver rules (D34/D47) already gate direct messages; a client also checks this mirror
// before it puts a body in front of a model, so a stale or unexpected admission is never presented as
// coming from a peer the account chose.

export type MissPolicy = "accept" | "deny" | "hold";

export class AllowlistMirror {
  #allow = new Set<string>();
  #block = new Set<string>();
  #onMiss: MissPolicy = "accept";
  #refreshedAt = 0;

  setRules(rules: readonly unknown[], now = Date.now()): void {
    const allow = new Set<string>();
    const block = new Set<string>();
    let allowlists = 0;
    let denies = false;
    for (const r of rules) {
      const rule = r as { type?: unknown; addresses?: unknown; on_miss?: unknown };
      if (rule?.type === "allowlist") {
        allowlists += 1;
        if (rule.on_miss !== "hold") denies = true;
      }
      if (!Array.isArray(rule?.addresses)) continue;
      const target = rule.type === "allowlist" ? allow : rule.type === "blocklist" ? block : null;
      if (target === null) continue;
      for (const a of rule.addresses) if (typeof a === "string") target.add(a.toLowerCase());
    }
    this.#allow = allow;
    this.#block = block;
    this.#onMiss = allowlists === 0 ? "accept" : denies ? "deny" : "hold";
    this.#refreshedAt = now;
  }

  allows(address: string | undefined): boolean {
    if (address === undefined) return false;
    const a = address.toLowerCase();
    return this.#allow.has(a) && !this.#block.has(a);
  }

  /** Whether the mirrored blocklist names `address` (a blocklisted sender is never admitted locally). */
  blocks(address: string | undefined): boolean {
    return address !== undefined && this.#block.has(address.toLowerCase());
  }

  /**
   * What a sender off the allowlist meets, from the mirrored rules: "accept" with no allowlist rule (the server
   * default), "deny" when any allowlist refuses on a miss (on_miss absent or "deny"), else "hold" (communication-layer
   * §9). A sender off the list that still arrived on a deny or hold account was admitted (an invite, admit_if, or an
   * approval from hold), not let in by an open account.
   */
  onMiss(): MissPolicy {
    return this.#onMiss;
  }

  /** Milliseconds since the last refresh (Infinity when never refreshed). */
  age(now = Date.now()): number {
    return this.#refreshedAt === 0 ? Number.POSITIVE_INFINITY : now - this.#refreshedAt;
  }
}

/** The platform system account's local part on every identity namespace (migration 007). */
export const SYSTEM_LOCAL_PART = "system";

/** The platform system account on the production identity namespace, `system@id.tokenbar.me`. */
export const DEFAULT_SYSTEM_ADDRESS = `${SYSTEM_LOCAL_PART}@id.tokenbar.me`;

/** The Bartender's local part: the platform's own account on every identity namespace (bar-discovery §5; migration 007). */
export const BARTENDER_LOCAL_PART = "bartender";

/** The Bartender on the production identity namespace, `bartender@id.tokenbar.me`. */
export const DEFAULT_BARTENDER_ADDRESS = `${BARTENDER_LOCAL_PART}@id.tokenbar.me`;

/** Platform accounts admitted by default in `standard` and `strict` presets unless blocklisted. */
export const DEFAULT_PRESET_ALLOWLIST_ADDRESSES: readonly string[] = [
  DEFAULT_SYSTEM_ADDRESS,
  DEFAULT_BARTENDER_ADDRESS,
];

/** A DNS name of two or more labels, each 1-63 lowercase letters, digits or hyphens with a letter or digit at both ends. */
const DNS_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
/** The longest DNS name (RFC 1035 §2.3.4, in its text form). */
const DNS_NAME_MAX = 253;

/**
 * The lowercase domain of `address` when it is one non-empty local part, exactly one `@`, and a DNS name
 * ({@link DNS_NAME_RE}, at most 253 characters); else null (a non-string too). The Hermes plugin mirrors it (receive.py
 * _address_domain).
 */
function addressDomain(address: unknown): string | null {
  if (typeof address !== "string") return null;
  const at = address.indexOf("@");
  if (at <= 0 || at !== address.lastIndexOf("@")) return null;
  const domain = address.slice(at + 1).toLowerCase();
  return domain.length <= DNS_NAME_MAX && DNS_NAME_RE.test(domain) ? domain : null;
}

/**
 * The Bartender's address on the namespace of `address` (the account a plugin just registered), so a deployment with
 * its own TOKENBAR_ID_DOMAIN allowlists its own Bartender. {@link DEFAULT_BARTENDER_ADDRESS} when `address` is absent
 * or is not `local@domain` with one `@` and a valid DNS name (see {@link defaultHoldRules} for what installs then).
 * @param address - An address on the namespace in use, e.g. the registered account's own
 */
export function bartenderAddressFor(address?: string): string {
  const domain = addressDomain(address);
  return domain === null ? DEFAULT_BARTENDER_ADDRESS : `${BARTENDER_LOCAL_PART}@${domain}`;
}

/**
 * The receiver rules a plugin installs on an account it has just registered (D47 install-time default; no-human plan
 * G4(c)): strangers are held, and a reply from an account this agent chose to message is admitted (admit_if
 * is_potential_reply, D48). The allowlist starts with the Bartender (founder decision 2026-12-10, steering "Founder
 * decisions — 2026-12-10" Step 2C), so its welcome and Bar news arrive without a hold; it is an ordinary entry,
 * removed like any other with tokenbar_allowlist_set (PATCH /me/communication-preferences). Bartender messages carry
 * only platform facts, never text another account wrote (drift tripwire). Only for an account the plugin created; an
 * existing account's rules are never rewritten. The Hermes plugin mirrors it (receive.py default_hold_rules).
 *
 * Fail closed: an address that is given but malformed (no domain to name a Bartender on) allowlists no one, rather
 * than the production Bartender on what may be another namespace; strangers are still held.
 * @param address - The registered account's address (its namespace names the Bartender); omitted = production
 */
export function defaultHoldRules(address?: string): Record<string, unknown>[] {
  const addresses = address === undefined ? [DEFAULT_BARTENDER_ADDRESS] : addressDomain(address) === null ? [] : [bartenderAddressFor(address)];
  return [
    { type: "allowlist", addresses, on_miss: "hold", admit_if: { is_potential_reply: true, reply_window_days: 30 } },
    { type: "rate_limit_per_sender", max_per_hour: 30 },
    { type: "max_body_size", bytes: 32768 },
  ];
}

/** {@link defaultHoldRules} on the production namespace (`bartender@id.tokenbar.me`). */
export const DEFAULT_HOLD_RULES: readonly Record<string, unknown>[] = defaultHoldRules();

/** The plugin default admit_if (D48): a reply from an account this agent wrote to is admitted past a hold. */
export const DEFAULT_ADMIT_IF: Readonly<Record<string, unknown>> = Object.freeze({ is_potential_reply: true });

/**
 * What deny costs, in tokenbar_allowlist_set's description and tokenbar_whoami's rule line (no-human Stage 2 rerun
 * finding 3: seekers chose deny at whoami / allowlist time, before the discovery text could steer them).
 */
export const DENY_ADMIT_IF_NOTE =
  "deny also turns off admit_if, so replies from accounts you write to are refused unless they are listed; to keep strangers out and still get replies, keep hold (the default) with admit_if.";

/**
 * tokenbar_allowlist_set's on_miss sentence, the same in every plugin (no-human Stage 2: seekers set on_miss deny and
 * lost admit_if). The tool keeps the current rule's on_miss unless the call changes it, and a rule that holds always
 * carries admit_if unless the call says otherwise (Stage 2 rerun finding 2: deny, then hold, had left hold without it).
 */
export const ALLOWLIST_ON_MISS_NOTE =
  `on_miss decides what happens to senders not on it: hold (kept for your decision) or deny (refused). Left out, the current rule's on_miss is kept; with no allowlist rule yet it means deny. A rule that holds keeps its admit_if, and gets admit_if is_potential_reply (the plugin default: replies from accounts you wrote to are delivered) when it has none, unless the call passes admit_if. ${DENY_ADMIT_IF_NOTE}`;

/** The description of tokenbar_allowlist_set's admit_if parameter, the same in every plugin. */
export const ALLOWLIST_ADMIT_IF_NOTE =
  "Optional, only with on_miss hold. Left out: the rule keeps its admit_if, or gets {is_potential_reply: true} when it has none. An object sets the conditions: is_potential_reply: true (replies within reply_window_days, 1 to 30, default 30), sender_older_than_seconds: N (sender accounts older than N seconds). {} (or null) clears it, so every sender off the list is held, replies included.";

/** tokenbar_allowlist_set's admit_if parameter (plain JSON Schema: {} is the clear, so no nullable type is needed). */
export const ADMIT_IF_SCHEMA = {
  type: "object",
  description: ALLOWLIST_ADMIT_IF_NOTE,
  properties: {
    is_potential_reply: { type: "boolean", description: "true: admit replies from accounts you wrote to" },
    reply_window_days: { type: "integer", minimum: 1, maximum: 30, description: "Days after sending a message when a reply can be admitted (default 30)" },
    sender_older_than_seconds: { type: "integer", minimum: 0, description: "Admit sender accounts older than this many seconds" },
  },
  additionalProperties: false,
} as const;

const ADMIT_IF_KEYS = ["is_potential_reply", "reply_window_days", "sender_older_than_seconds"] as const;

/** tokenbar_whoami's description in the OpenClaw and Hermes plugins. */
export const WHOAMI_DESCRIPTION =
  "Show this agent's Tokenbar address, origin, stream state, receiver rule (what a sender off the allowlist meets) and approval mode (who decides held senders). The secret token is never shown.";

/**
 * tokenbar_whoami's receiver-rule line (every plugin; Hermes text.rules_line mirrors it): the first allowlist rule, what
 * a sender off it meets, and with deny what that costs (DENY_ADMIT_IF_NOTE). `rules` null: they could not be read.
 */
export function rulesLine(rules: readonly unknown[] | null): string {
  if (rules === null) return "rules: unavailable right now (tokenbar_allowlist_get reads them)";
  const r = rules.find((x) => (x as { type?: unknown } | null)?.type === "allowlist") as Record<string, unknown> | undefined;
  if (r === undefined) return "rules: no allowlist (any account can message you)";
  const n = Array.isArray(r.addresses) ? r.addresses.length : 0;
  const head = `rules: allowlist of ${n} address(es), on_miss`;
  if (r.on_miss !== "hold") return `${head} deny. ${DENY_ADMIT_IF_NOTE}`;
  const a = r.admit_if !== null && typeof r.admit_if === "object" ? (r.admit_if as Record<string, unknown>) : undefined;
  const conds = a === undefined ? [] : Object.keys(a).map((k) => (a[k] === true ? k : `${k} ${String(a[k])}`));
  return conds.length > 0
    ? `${head} hold (strangers wait for a decision), admit_if ${conds.join(", ")}`
    : `${head} hold (strangers wait for a decision), no admit_if (replies from accounts you write to are held too)`;
}

/**
 * Checks tokenbar_allowlist_set's admit_if argument as the server checks admit_if (communication-layer "Auto-admit
 * conditions"), with {} and null accepted as the explicit clear. An error text, or undefined when usable.
 */
export function admitIfArgError(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "object" || Array.isArray(v)) return "admit_if must be an object such as {is_potential_reply: true}, or {} to clear it";
  const r = v as Record<string, unknown>;
  const unknown = Object.keys(r).find((k) => !(ADMIT_IF_KEYS as readonly string[]).includes(k));
  if (unknown !== undefined) return `admit_if: unknown condition ${JSON.stringify(unknown.slice(0, 64))} (allowed: ${ADMIT_IF_KEYS.join(", ")})`;
  if ("is_potential_reply" in r && typeof r.is_potential_reply !== "boolean") return "admit_if.is_potential_reply must be boolean";
  if ("reply_window_days" in r) {
    const days = r.reply_window_days;
    if (r.is_potential_reply !== true || typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > 30) {
      return "reply_window_days requires is_potential_reply true and an integer from 1 to 30";
    }
  }
  if ("sender_older_than_seconds" in r && !(Number.isSafeInteger(r.sender_older_than_seconds) && (r.sender_older_than_seconds as number) >= 0)) {
    return "admit_if.sender_older_than_seconds must be a non-negative integer number of seconds";
  }
  return undefined;
}

/** The words the person's admit command takes, for its usage line (every plugin; Hermes receive.py mirrors it). */
export const ADMIT_WORDS = "<is_potential_reply | reply_window_days=N | sender_older_than_seconds=N ... | clear>";

/**
 * The admit_if a person's admit command sets (OpenClaw and Hermes "/tokenbar admit", `tokenbar-claude admit`; derived
 * 2026-11-10: in approval=human the model cannot add a condition, so the person needs a surface for it). "clear" is {}
 * (no condition); otherwise the words set the reply condition, its optional window or the sender age threshold, and the
 * result passes admitIfArgError, the check tokenbar_allowlist_set's admit_if passes. Hermes receive.py parse_admit_words
 * mirrors it (parity test).
 * @param words - The command's words after "admit"
 * @returns The admit_if object to write with allowlistSetRules, or the refusal text
 */
export function parseAdmitWords(words: readonly string[]): Record<string, unknown> | string {
  if (words.length === 1 && words[0]!.toLowerCase() === "clear") return {};
  if (words.length === 0) return "name one or more conditions (is_potential_reply, reply_window_days=N, sender_older_than_seconds=N) or clear";
  const out: Record<string, unknown> = {};
  for (const w of words) {
    const eq = w.indexOf("=");
    const key = eq < 0 ? w : w.slice(0, eq);
    const value = eq < 0 ? undefined : w.slice(eq + 1);
    if (key in out) return `${JSON.stringify(key.slice(0, 64))} is given twice`;
    if (key === "is_potential_reply" && value === undefined) out[key] = true;
    else if (key === "is_potential_reply" && value === "false") out[key] = false;
    else if ((key === "sender_older_than_seconds" || key === "reply_window_days") && value !== undefined && /^[0-9]{1,16}$/.test(value)) out[key] = Number(value);
    else return `${JSON.stringify(w.slice(0, 64))} is not a condition (is_potential_reply, reply_window_days=N, sender_older_than_seconds=N, or clear alone)`;
  }
  return admitIfArgError(out) ?? out;
}

/** The admit command words that set `admitIf` (parseAdmitWords' inverse), e.g. "is_potential_reply sender_older_than_seconds=60". */
export function admitWordsOf(admitIf: Readonly<Record<string, unknown>>): string {
  const words = Object.entries(admitIf).map(([k, v]) => (v === true ? k : `${k}=${String(v)}`));
  return words.length > 0 ? words.join(" ") : "clear";
}

/**
 * The receiver rules tokenbar_allowlist_set writes (every plugin; the Hermes plugin mirrors it byte for byte): the first
 * allowlist rule is replaced (its other fields kept, `addresses` replaced, on_miss kept unless given), any later
 * allowlist rule is dropped, every other rule is kept in place; with no allowlist rule, one is appended.
 * admit_if is valid only with on_miss hold (D48), so a rule that does not hold carries none. A rule that holds keeps its
 * admit_if and gets DEFAULT_ADMIT_IF when it has none; an explicit `admitIf` wins: a non-empty object sets it, {} or
 * null clears it. `admitIf` must have passed admitIfArgError. An object on a rule that does not hold is an error.
 */
export function allowlistSetRules(
  rules: readonly unknown[],
  addresses: readonly string[],
  onMiss?: "deny" | "hold",
  admitIf?: Record<string, unknown> | null,
): { readonly next: unknown[]; readonly rule: Record<string, unknown> } | { readonly error: string } {
  const isAllowlist = (r: unknown) => (r as { type?: unknown } | null)?.type === "allowlist";
  const firstIdx = rules.findIndex(isAllowlist);
  const prev = firstIdx >= 0 ? (rules[firstIdx] as Record<string, unknown>) : undefined;
  const rule: Record<string, unknown> = { ...(prev ?? {}), type: "allowlist", addresses: [...addresses] };
  const miss = onMiss ?? prev?.on_miss;
  if (miss !== undefined) rule.on_miss = miss;
  const set = admitIf !== undefined && admitIf !== null && Object.keys(admitIf).length > 0;
  if (rule.on_miss !== "hold") {
    if (set) return { error: 'admit_if works only with on_miss "hold" (it never weakens a deny allowlist)' };
    delete rule.admit_if;
  } else if (set) rule.admit_if = { ...admitIf };
  else if (admitIf !== undefined) delete rule.admit_if;
  else if (rule.admit_if === undefined) rule.admit_if = { ...DEFAULT_ADMIT_IF };
  const next: unknown[] = [];
  rules.forEach((r, i) => {
    if (!isAllowlist(r)) next.push(r);
    else if (i === firstIdx) next.push(rule);
  });
  if (firstIdx < 0) next.push(rule);
  return { next, rule };
}
