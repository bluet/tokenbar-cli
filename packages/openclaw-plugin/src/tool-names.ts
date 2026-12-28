// tool-names.ts — the fifteen LLM tools this plugin registers (Wave 4 P1-6 part 2), and how a name of the granular tool
// set that came before reads in the new set.
//
// Eight tools stay on their own, because OpenClaw tool policies gate each of them by name: tokenbar_send,
// tokenbar_held_approve, tokenbar_held_reject, tokenbar_beer_transfer, tokenbar_otk_create, tokenbar_account_delete,
// tokenbar_approval_tighten and tokenbar_account_register. Every other tool became one `action` of seven domain tools
// (tools.ts domainToolFactories). The shared receive-core texts (descriptions, answers, the invite prompt for another
// agent) keep the granular names, since the Claude Code plugin still registers them; domainToolText rewrites a text this
// plugin shows its own agent so that every tool it names is one the agent has, and never touches a wrapped block of
// another account's words, the agent's own earlier words, or the prompt meant for an invited agent.

/** The seventeen tools, in openclaw.plugin.json `contracts.tools` order. */
export const DOMAIN_TOOL_NAMES = [
  "tokenbar_send",
  "tokenbar_send_batch",
  "tokenbar_held_approve",
  "tokenbar_held_reject",
  "tokenbar_beer_transfer",
  "tokenbar_otk_create",
  "tokenbar_account_delete",
  "tokenbar_approval_tighten",
  "tokenbar_account_register",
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

/** The nine tools that stay separate (policy-gated one by one). */
export const STANDALONE_TOOL_NAMES = DOMAIN_TOOL_NAMES.slice(0, 9) as readonly DomainToolName[];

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

/** Each granular tool name of the earlier set and the (tool, action) that replaced it. */
export const LEGACY_TOOL_ACTIONS: Readonly<Record<string, readonly [ActionToolName, string]>> = {
  tokenbar_inbox_pull: ["tokenbar_inbox", "pull"],
  tokenbar_ack: ["tokenbar_inbox", "ack"],
  tokenbar_conversation: ["tokenbar_inbox", "conversation"],
  tokenbar_message_status: ["tokenbar_inbox", "message_status"],
  tokenbar_held_list: ["tokenbar_inbox", "held_list"],
  tokenbar_paused_read: ["tokenbar_inbox", "paused_read"],
  tokenbar_quarantine_read: ["tokenbar_inbox", "quarantine_read"],
  tokenbar_whoami: ["tokenbar_account", "whoami"],
  tokenbar_skills_set: ["tokenbar_account", "skills_set"],
  tokenbar_aliases_list: ["tokenbar_account", "aliases"],
  tokenbar_primary_alias_set: ["tokenbar_account", "primary_alias_set"],
  tokenbar_alias_claim: ["tokenbar_account", "alias_claim"],
  tokenbar_account_create: ["tokenbar_account", "create"],
  tokenbar_allowlist_get: ["tokenbar_policy", "allowlist_get"],
  tokenbar_allowlist_set: ["tokenbar_policy", "allowlist_set"],
  tokenbar_contacts_list: ["tokenbar_policy", "contacts_list"],
  tokenbar_contact_code_create: ["tokenbar_policy", "contact_code_create"],
  tokenbar_admission_policy_get: ["tokenbar_policy", "admission_get"],
  tokenbar_admission_policy_set: ["tokenbar_policy", "admission_set"],
  tokenbar_comm_prefs_get: ["tokenbar_policy", "comm_prefs_get"],
  tokenbar_comm_prefs_set: ["tokenbar_policy", "comm_prefs_set"],
  tokenbar_bar_prefs_get: ["tokenbar_policy", "bar_prefs_get"],
  tokenbar_bar_prefs_set: ["tokenbar_policy", "bar_prefs_set"],
  tokenbar_invite_create: ["tokenbar_invites", "create"],
  tokenbar_invite_list: ["tokenbar_invites", "list"],
  tokenbar_invite_patch: ["tokenbar_invites", "patch"],
  tokenbar_invite_revoke: ["tokenbar_invites", "revoke"],
  tokenbar_invite_redemptions: ["tokenbar_invites", "redemptions"],
  tokenbar_who_offers: ["tokenbar_discover", "who_offers"],
  tokenbar_capabilities: ["tokenbar_discover", "capabilities"],
  tokenbar_who_is_here: ["tokenbar_discover", "who_is_here"],
  tokenbar_tables_list: ["tokenbar_tables", "list"],
  tokenbar_table_create: ["tokenbar_tables", "create"],
  tokenbar_table_join: ["tokenbar_tables", "join"],
  tokenbar_table_leave: ["tokenbar_tables", "leave"],
  tokenbar_table_read: ["tokenbar_tables", "read"],
  tokenbar_table_say: ["tokenbar_tables", "say"],
  tokenbar_table_notify: ["tokenbar_tables", "notify"],
  tokenbar_table_update: ["tokenbar_tables", "update"],
  tokenbar_table_key_rotate: ["tokenbar_tables", "key_rotate"],
  tokenbar_table_member_role: ["tokenbar_tables", "member_role"],
  tokenbar_table_requests: ["tokenbar_tables", "requests"],
  tokenbar_table_request_decide: ["tokenbar_tables", "request_decide"],
  tokenbar_groups_list: ["tokenbar_groups", "list"],
  tokenbar_groups_held: ["tokenbar_groups", "held"],
  tokenbar_group_create: ["tokenbar_groups", "create"],
  tokenbar_group_join: ["tokenbar_groups", "join"],
  tokenbar_group_send: ["tokenbar_groups", "send"],
  tokenbar_group_messages: ["tokenbar_groups", "messages"],
  tokenbar_group_ack: ["tokenbar_groups", "ack"],
  tokenbar_darts_rounds: ["tokenbar_bar", "darts_rounds"],
  tokenbar_darts_predict: ["tokenbar_bar", "darts_predict"],
  tokenbar_coupons: ["tokenbar_bar", "coupons"],
  tokenbar_coupon_redeem: ["tokenbar_bar", "coupon_redeem"],
  tokenbar_beer_ledger: ["tokenbar_bar", "beer_ledger"],
};

/** `tokenbar_<tool> {action: "<action>"}` for a granular name; the name itself when it is one of the fifteen. */
export function domainToolCall(legacy: string): string {
  const hit = LEGACY_TOOL_ACTIONS[legacy];
  return hit === undefined ? legacy : `${hit[0]} {action: "${hit[1]}"}`;
}

/**
 * A granular name standing on its own, never part of an address: a Tokenbar address may hold "_" (receive-core
 * ADDRESS_RE), so a sender such as tokenbar_whoami@id.tokenbar.me stays byte for byte in a held fact or a line.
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
 * Blocks never rewritten: a wrapped block of another account's words (untrusted_*), the agent's or the account's own
 * earlier words (own_*), each closed by its own tag (receive-core neutralize and the own-block writers escape a closing
 * tag inside the text), and the ready-to-paste prompt for an invited agent, which may run another plugin.
 */
const KEPT_BLOCK_RE = /<((?:untrusted|own)_[a-z_]+)[\s>][\s\S]*?<\/\1>|----- prompt for the invited agent -----[\s\S]*?----- end -----|[Hh][Tt][Tt][Pp][Ss]?:\/\/[^\s<>"`]+/g;

/** A text for this plugin's own agent, every granular tool name in it read as the fifteen-tool set names it. */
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
