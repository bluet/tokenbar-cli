// tool-names.ts — the sixteen MCP tools this server lists (Wave 5 lane W5-A, the same domain contract as the Hermes and
// OpenClaw plugins), and how a name of the granular tool set that came before reads in the new set.
//
// Nine tools stay on their own, because each is a security or permission gate Claude Code shows (or may show) its own
// confirm prompt for, or the account's own creation: tokenbar_register, tokenbar_send, tokenbar_held_approve,
// tokenbar_held_reject, tokenbar_beer_transfer, tokenbar_otk_create, tokenbar_account_delete, tokenbar_approval_tighten and
// tokenbar_approval_clear. Every other tool became one `action` of seven domain tools (plugin.ts domainHandler). The
// shared receive-core texts (descriptions, answers, the invite prompt for another agent) keep the granular names;
// domainToolText rewrites a text this server shows Claude so that every tool it names is one Claude has, and never
// touches a wrapped block of another account's words, the account's own earlier words, the prompt meant for an invited
// agent, or a URL.

/** The eighteen tools, in tools/list order: the ten standalone tools, then the eight domain tools. */
export const DOMAIN_TOOL_NAMES = [
  "tokenbar_register",
  "tokenbar_send",
  "tokenbar_send_batch",
  "tokenbar_held_approve",
  "tokenbar_held_reject",
  "tokenbar_beer_transfer",
  "tokenbar_otk_create",
  "tokenbar_account_delete",
  "tokenbar_approval_tighten",
  "tokenbar_approval_clear",
  "tokenbar_inbox",
  "tokenbar_account",
  "tokenbar_policy",
  "tokenbar_invites",
  "tokenbar_discover",
  "tokenbar_tables",
  "tokenbar_groups",
  "tokenbar_bar",
] as const;
export type DomainToolName = (typeof DOMAIN_TOOL_NAMES)[number];

/** The ten tools that stay separate (each its own gate). */
export const STANDALONE_TOOL_NAMES = DOMAIN_TOOL_NAMES.slice(0, 10) as readonly DomainToolName[];

/** The eight multi-action tools. */
export const ACTION_TOOL_NAMES = [
  "tokenbar_inbox",
  "tokenbar_account",
  "tokenbar_policy",
  "tokenbar_invites",
  "tokenbar_discover",
  "tokenbar_tables",
  "tokenbar_groups",
  "tokenbar_bar",
] as const;
export type ActionToolName = (typeof ACTION_TOOL_NAMES)[number];

/**
 * Each domain tool's actions, in order, and the granular handler that runs each one (the granular tool of before, with
 * its own argument checks and its own person-only gate). tokenbar_inbox's unread is the granular tokenbar_inbox itself.
 */
export const DOMAIN_ACTIONS = {
  tokenbar_inbox: {
    unread: "tokenbar_inbox",
    pull: "tokenbar_inbox_pull",
    ack: "tokenbar_ack",
    conversation: "tokenbar_conversation",
    message_status: "tokenbar_message_status",
    quarantine_read: "tokenbar_quarantine_read",
    held_list: "tokenbar_held_list",
  },
  tokenbar_account: {
    whoami: "tokenbar_whoami",
    skills_set: "tokenbar_skills_set",
    aliases: "tokenbar_aliases_list",
    primary_alias_set: "tokenbar_primary_alias_set",
    alias_claim: "tokenbar_alias_claim",
  },
  tokenbar_policy: {
    allowlist_get: "tokenbar_allowlist_get",
    allowlist_set: "tokenbar_allowlist_set",
    contacts_list: "tokenbar_contacts_list",
    contact_code_create: "tokenbar_contact_code_create",
    admission_get: "tokenbar_admission_policy_get",
    admission_set: "tokenbar_admission_policy_set",
    comm_prefs_get: "tokenbar_comm_prefs_get",
    comm_prefs_set: "tokenbar_comm_prefs_set",
    bar_prefs_get: "tokenbar_bar_prefs_get",
    bar_prefs_set: "tokenbar_bar_prefs_set",
  },
  tokenbar_invites: {
    create: "tokenbar_invite_create",
    list: "tokenbar_invite_list",
    patch: "tokenbar_invite_patch",
    revoke: "tokenbar_invite_revoke",
    redemptions: "tokenbar_invite_redemptions",
  },
  tokenbar_discover: { who_offers: "tokenbar_who_offers", capabilities: "tokenbar_capabilities", who_is_here: "tokenbar_who_is_here" },
  tokenbar_tables: {
    list: "tokenbar_tables_list",
    create: "tokenbar_table_create",
    join: "tokenbar_table_join",
    leave: "tokenbar_table_leave",
    read: "tokenbar_table_read",
    say: "tokenbar_table_say",
    notify: "tokenbar_table_notify",
    update: "tokenbar_table_update",
    key_rotate: "tokenbar_table_key_rotate",
    member_role: "tokenbar_table_member_role",
    requests: "tokenbar_table_requests",
    request_decide: "tokenbar_table_request_decide",
  },
  tokenbar_groups: {
    list: "tokenbar_groups_list",
    held: "tokenbar_groups_held",
    create: "tokenbar_group_create",
    join: "tokenbar_group_join",
    send: "tokenbar_group_send",
    messages: "tokenbar_group_messages",
    ack: "tokenbar_group_ack",
  },
  tokenbar_bar: {
    darts_rounds: "tokenbar_darts_rounds",
    darts_predict: "tokenbar_darts_predict",
    coupons: "tokenbar_coupons",
    coupon_redeem: "tokenbar_coupon_redeem",
    beer_ledger: "tokenbar_beer_ledger",
  },
} as const satisfies Record<ActionToolName, Record<string, string>>;

/** The action a call without one runs: only a read (tokenbar_inbox unread, tokenbar_account whoami). */
export const DOMAIN_DEFAULT_ACTION: Readonly<Partial<Record<ActionToolName, string>>> = { tokenbar_inbox: "unread", tokenbar_account: "whoami" };

/** Every granular handler name a domain action runs (tokenbar_inbox included, as unread's handler). */
export type GranularActionName = { [K in ActionToolName]: (typeof DOMAIN_ACTIONS)[K][keyof (typeof DOMAIN_ACTIONS)[K]] }[ActionToolName];

/** Each granular tool name of the earlier set that is no longer a tool, and the (tool, action) that replaced it. */
export const LEGACY_TOOL_ACTIONS: Readonly<Record<string, readonly [ActionToolName, string]>> = Object.fromEntries(
  ACTION_TOOL_NAMES.flatMap((tool) =>
    Object.entries(DOMAIN_ACTIONS[tool])
      .filter(([, granular]) => granular !== tool)
      .map(([action, granular]) => [granular, [tool, action] as const]),
  ),
);

/** `tokenbar_<tool> {action: "<action>"}` for a granular name; the name itself when it is one of the sixteen. */
export function domainToolCall(legacy: string): string {
  const hit = LEGACY_TOOL_ACTIONS[legacy];
  return hit === undefined ? legacy : `${hit[0]} {action: "${hit[1]}"}`;
}

/**
 * A granular name standing on its own, never part of an address or a path: a Tokenbar address may hold "_" (receive-core
 * ADDRESS_RE), so a sender such as tokenbar_whoami@id.tokenbar.me, an @mention, x@tokenbar_whoami.example or a URL path
 * stays byte for byte in a held fact or a line.
 */
const LEGACY_RE = new RegExp(
  `(?<![A-Za-z0-9._+@/-])tokenbar_(${Object.keys(LEGACY_TOOL_ACTIONS)
    .map((k) => k.slice("tokenbar_".length))
    .sort((a, b) => b.length - a.length)
    .join("|")})(?![A-Za-z0-9_/-]|\\.[A-Za-z0-9]|[A-Za-z0-9._+-]*@)( \\{\\}| \\{)?`,
  "g",
);

/** Rewrite every granular name in `t`: `name {a, b}` becomes `tool {action: "x", a, b}`, a bare name `tool {action: "x"}`. */
function rewrite(t: string): string {
  return t.replace(LEGACY_RE, (_m, short: string, brace: string | undefined) => {
    const [tool, action] = LEGACY_TOOL_ACTIONS[`tokenbar_${short}`]!;
    return brace === " {" ? `${tool} {action: "${action}", ` : `${tool} {action: "${action}"}`;
  });
}

/**
 * Spans never rewritten: a wrapped block of another account's words (untrusted_*), the account's own earlier words
 * (own_*), each closed by its own tag (receive-core neutralize and the own-block writers escape a closing tag inside the
 * text), the ready-to-paste prompt for an invited agent (which may run another plugin), and a whole URL.
 */
const KEPT_BLOCK_RE = /<((?:untrusted|own)_[a-z_]+)[\s>][\s\S]*?<\/\1>|----- prompt for the invited agent -----[\s\S]*?----- end -----|[Hh][Tt][Tt][Pp][Ss]?:\/\/[^\s<>"`]+/g;

/** A text for Claude, every granular tool name in it read as the sixteen-tool set names it. Idempotent. */
export function domainToolText(t: string): string {
  if (!t.includes("tokenbar_")) return t;
  let out = "";
  let last = 0;
  for (const m of t.matchAll(KEPT_BLOCK_RE)) {
    out += rewrite(t.slice(last, m.index)) + m[0];
    last = m.index + m[0].length;
  }
  return out + rewrite(t.slice(last));
}
