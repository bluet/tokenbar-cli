// config.ts — the `channels.tokenbar` config section and the accounts it resolves to (D45: one stream per
// account). One Tokenbar account per OpenClaw agent, routed by OpenClaw bindings on (channel, accountId).
//
//   channels.tokenbar.credentialsPath  account file {origin, address, master_token}, mode 0600
//                                       (default: <OpenClaw state dir>/tokenbar/credentials.json)
//   channels.tokenbar.origin           Tokenbar server for a NEW account (default: the production server);
//                                       an existing credentials file keeps the origin it names
//   channels.tokenbar.barOrigin        the Bar origin (Tables, the Bartender, Darts, Beer, Coupons and the Bar sign-in),
//                                       where the deployment serves the Bar on its own host; its host is the Bar sign-in
//                                       OTK's audience (default: the account's origin; never saved in the credentials file)
//   channels.tokenbar.autoRegister     create the account on first start when the file is missing
//   channels.tokenbar.approval         who decides held senders, per D48: human (default; human mode, human-in-the-
//                                       loop; "person", its old name, also means human) | agent (the flag an
//                                       autonomous install sets)
//   channels.tokenbar.dmPolicy         receiver rule set when THIS plugin registers the account, per D47's
//                                       "follows OpenClaw's DM policy default": pairing (default: strangers
//                                       are held until approved, and a reply from an account this agent
//                                       messaged is admitted: admit_if is_potential_reply, D48) | open (the
//                                       server default, accept all)
//   channels.tokenbar.admissionPolicy  optional standing admission policy (no-human plan G2): the account's own
//                                       rule for held senders, at most 1000 characters, local only; every
//                                       approval=agent held decision shows it next to the attested facts
//   channels.tokenbar.workOffer        optional: the work this account offers other accounts, in its own words, at most
//                                       1000 characters (longer is never in force), local only; while it is set an
//                                       admitted sender's ordinary message brings a work line in the main session
//                                       (account.ts)
//   channels.tokenbar.hook             the receiver hook {command, timeoutMs, onError} (default: none); a shell
//                                       command that screens each message before the agent sees it
//   channels.tokenbar.peerSessionSelfLearning
//                                       off (default) | on: whether OpenClaw's skill_workshop (and so its background
//                                       self-learning review) may act in a Tokenbar peer's session (tools.ts)
//   channels.tokenbar.peerSessionCrossTalk
//                                       off (default) | on: whether a Tokenbar peer's session may use OpenClaw's
//                                       session-to-session tools (sessions_send, sessions_spawn; tools.ts)
//   channels.tokenbar.peerSessionHostTools
//                                       off (default) | on: whether a Tokenbar peer's session may call OpenClaw's other
//                                       tools; off refuses every one but a plain `message` send to that peer and the tool
//                                       search (tools.ts hostToolsGate)
//   channels.tokenbar.peerSessionMemoryFiles
//                                       off (default) | on: whether the agent's workspace files beyond AGENTS.md, SOUL.md
//                                       and IDENTITY.md reach the prompt of a Tokenbar peer's session (tools.ts
//                                       peerBootstrapFilter)
//   channels.tokenbar.inboxCompact     the durable inbox log's automatic compaction: true / false, or {enabled, keepHandled,
//                                       keepHours} (default on, 200 handled messages, 24 h); an account's setting
//                                       replaces the top-level one (inboxCompactOf)
//   channels.tokenbar.enabled          false stops the channel (every account)
//   channels.tokenbar.accounts.<id>    one account per entry, same keys plus `name` (registration name,
//                                       default the id); unset keys come from the top level
//   channels.tokenbar.defaultAccount   the account used when a caller names none
//   messages.inbound.byChannel.tokenbar / messages.inbound.debounceMs
//                                       OpenClaw's own inbound debounce keys: the burst merge window (default
//                                       1500 ms, 0 = off; burstWindowMs below)
//
// Without `accounts`, the top level is the one account "default", exactly as before. With `accounts`, the
// listed ids are the accounts and the top level holds shared defaults. Identity keys are never shared: a
// top-level credentialsPath belongs to the account named "default" only (OpenClaw's convention for root
// credentials), so two accounts never land on one file; every other account defaults to
// <state>/tokenbar/accounts/<id>/credentials.json.

import { approvalFrom, approvalWarning, autoCompactFrom, parseHookConfig, validateOrigin, type ApprovalMode, type ApprovalWarning, type AutoCompactOptions, type HookConfig } from "@tokenbar/receive-core";
import type { OpenClawConfig, TokenbarHost } from "./sdk.ts";

export const CHANNEL_ID = "tokenbar";
export const DEFAULT_ACCOUNT_ID = "default";
export const DEFAULT_ORIGIN = "https://tokenbar.me";
/** Account ids become path segments, so the shape is strict: no separator, no dot, no upper case. */
export const ACCOUNT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

export type DmPolicy = "pairing" | "open";
export const DEFAULT_DM_POLICY: DmPolicy = "pairing";

/** Whether OpenClaw's skill_workshop may act in a Tokenbar peer's session. Any value but "on" is "off". */
export type PeerSelfLearning = "off" | "on";
export const DEFAULT_PEER_SELF_LEARNING: PeerSelfLearning = "off";
export type PeerCrossTalk = "off" | "on";
export const DEFAULT_PEER_CROSS_TALK: PeerCrossTalk = "off";
export type PeerHostTools = "off" | "on";
export const DEFAULT_PEER_HOST_TOOLS: PeerHostTools = "off";
export type PeerMemoryFiles = "off" | "on";
export const DEFAULT_PEER_MEMORY_FILES: PeerMemoryFiles = "off";

export interface TokenbarAccount {
  readonly accountId: string;
  readonly configured: boolean;
  readonly enabled: boolean;
  /** Explicit credentials file, or undefined for the state-dir default (resolved at account start). */
  readonly credentialsPath?: string;
  /** Validated origin for a new account, or undefined when `originError` is set. */
  readonly origin?: string;
  readonly originError?: string;
  /** Validated `barOrigin`, `null` for L1-only (Bar disabled), or undefined when unset/invalid (`barOriginError`). */
  readonly barOrigin?: string | null;
  /** Set when `barOrigin` is set but invalid: the account then never starts. */
  readonly barOriginError?: string;
  readonly autoRegister: boolean;
  readonly approval: ApprovalMode;
  /** Set when `approval` is set but is neither mode (so it means human): logged at start, shown by tokenbar_whoami. */
  readonly approvalWarning?: ApprovalWarning;
  readonly dmPolicy: DmPolicy;
  /** The configured standing admission policy (local only, never sent); absent = none. */
  readonly admissionPolicy?: string;
  /** The configured work offer (trimmed, at most WORK_OFFER_MAX_CHARS code points); absent = none. */
  readonly workOffer?: string;
  /** Set when `workOffer` is set but longer than WORK_OFFER_MAX_CHARS: it is then never in force (logged once, never the text). */
  readonly workOfferTooLong?: true;
  /** The receiver hook; absent = off. An account's `hook` replaces the top-level one as a whole. */
  readonly hook?: HookConfig;
  /** Registration name (accounts mode only; the top-level account registers without one, as before). */
  readonly name?: string;
  /** Set when the account id is not a valid id; the account then never starts. */
  readonly accountIdError?: string;
}

type Section = Record<string, unknown>;

function obj(v: unknown): Section | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Section) : undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
}

/** The raw `channels.tokenbar` section, or undefined. */
export function tokenbarSection(cfg: OpenClawConfig | undefined): Section | undefined {
  return obj((cfg as { channels?: Record<string, unknown> } | undefined)?.channels?.[CHANNEL_ID]);
}

/** `channels.tokenbar.accounts` when it lists at least one account, else undefined (top-level mode). */
function accountsOf(s: Section | undefined): Section | undefined {
  const a = obj(s?.accounts);
  return a !== undefined && Object.keys(a).length > 0 ? a : undefined;
}

export function isValidAccountId(id: string): boolean {
  return ACCOUNT_ID_PATTERN.test(id);
}

/** The configured account ids: the `accounts` keys (sorted), or ["default"] for a top-level-only section. */
export function listTokenbarAccountIds(cfg: OpenClawConfig | undefined): string[] {
  const s = tokenbarSection(cfg);
  if (s === undefined) return [];
  const accounts = accountsOf(s);
  return accounts === undefined ? [DEFAULT_ACCOUNT_ID] : Object.keys(accounts).sort();
}

/** `defaultAccount` when it names a configured account, else "default" when configured, else the first id. */
export function defaultTokenbarAccountId(cfg: OpenClawConfig | undefined): string {
  const ids = listTokenbarAccountIds(cfg);
  const wanted = str(tokenbarSection(cfg)?.defaultAccount);
  if (wanted !== undefined && ids.includes(wanted)) return wanted;
  return ids.includes(DEFAULT_ACCOUNT_ID) || ids.length === 0 ? DEFAULT_ACCOUNT_ID : ids[0]!;
}

/** Resolve one account from config without touching the network or any secret. Never throws. */
export function resolveTokenbarAccount(cfg: OpenClawConfig | undefined, accountId?: string | null): TokenbarAccount {
  const s = tokenbarSection(cfg);
  const accounts = accountsOf(s);
  const id = accountId?.trim() || defaultTokenbarAccountId(cfg);
  const entry = accounts === undefined ? undefined : obj(accounts[id]);
  // The account's own section: its `accounts` entry, or the top level for "default" in top-level mode.
  const own = accounts === undefined ? (id === DEFAULT_ACCOUNT_ID ? s : undefined) : entry;
  // An account key it does not set comes from the top level.
  const pick = (key: string): unknown => (entry?.[key] !== undefined ? entry[key] : s?.[key]);
  const keyPath = (key: string) => (entry?.[key] !== undefined ? `channels.${CHANNEL_ID}.accounts.${id}.${key}` : `channels.${CHANNEL_ID}.${key}`);

  let origin: string | undefined;
  let originError: string | undefined;
  try {
    origin = validateOrigin(str(pick("origin")) ?? DEFAULT_ORIGIN);
  } catch (err) {
    originError = (err as Error).message.replace("TOKENBAR_ORIGIN", keyPath("origin"));
  }
  let barOrigin: string | null | undefined;
  let barOriginError: string | undefined;
  const pickedBarOrigin = pick("barOrigin");
  const rawBarOrigin = str(pickedBarOrigin);
  if (pickedBarOrigin === null || (rawBarOrigin !== undefined && ["none", "off", "disabled", "null"].includes(rawBarOrigin.toLowerCase()))) {
    barOrigin = null;
  } else if (rawBarOrigin !== undefined) {
    try {
      barOrigin = validateOrigin(rawBarOrigin);
    } catch (err) {
      barOriginError = (err as Error).message.replace("TOKENBAR_ORIGIN", keyPath("barOrigin"));
    }
  }
  const validId = isValidAccountId(id);
  const dm = str(pick("dmPolicy"))?.toLowerCase();
  const configured = s !== undefined && own !== undefined;
  return {
    accountId: id,
    configured,
    enabled: configured && s.enabled !== false && entry?.enabled !== false,
    credentialsPath: validId && configured ? (str(own.credentialsPath) ?? (id === DEFAULT_ACCOUNT_ID ? str(s.credentialsPath) : undefined)) : undefined,
    origin,
    originError,
    ...(barOrigin !== undefined ? { barOrigin } : {}),
    ...(barOriginError !== undefined ? { barOriginError } : {}),
    autoRegister: pick("autoRegister") === true,
    // Unset means human (founder decision 2026-11-11, steering D51 "Install-time rule"); "person" is human's old name;
    // any other value means human, so a mistyped value never hands the decision to the agent.
    approval: approvalFrom(str(pick("approval"))),
    ...(approvalWarning(str(pick("approval"))) !== null ? { approvalWarning: approvalWarning(str(pick("approval")))! } : {}),
    dmPolicy: dm === "open" ? "open" : DEFAULT_DM_POLICY,
    ...(str(pick("admissionPolicy")) !== undefined ? { admissionPolicy: str(pick("admissionPolicy"))! } : {}),
    ...workOfferOf(str(pick("workOffer"))),
    ...hookOf(pick("hook")),
    ...(accounts !== undefined ? { name: str(entry?.name) ?? id } : {}),
    ...(validId ? {} : { accountIdError: `${JSON.stringify(id)} is not a valid Tokenbar account id: use 1 to 64 of a-z, 0-9, "_" and "-", starting with a letter or digit (channels.${CHANNEL_ID}.accounts)` }),
  };
}

/** The longest work offer kept, in characters (code points); a longer one is never in force. */
export const WORK_OFFER_MAX_CHARS = 1000;

/** A trimmed `workOffer` as `{workOffer}`, `{workOfferTooLong}` when it is longer than WORK_OFFER_MAX_CHARS, else `{}`. */
function workOfferOf(v: string | undefined): { workOffer?: string; workOfferTooLong?: true } {
  if (v === undefined) return {};
  return Array.from(v).length > WORK_OFFER_MAX_CHARS ? { workOfferTooLong: true } : { workOffer: v };
}

/** A `hook` section {command, timeoutMs, onError} as `{hook}`; anything without a command is no hook (`{}`). */
function hookOf(v: unknown): { hook?: HookConfig } {
  const h = obj(v);
  const hook = h === undefined ? null : parseHookConfig({ command: h.command, timeoutMs: h.timeoutMs, onError: h.onError });
  return hook === null ? {} : { hook };
}

/**
 * The account's `inboxCompact` (the account's own, else the top level's) as the InboxStore autoCompact option: on by
 * default, keeping the newest 200 handled messages and any admitted in the last 24 h. `false` (or {enabled: false})
 * turns it off; `true`, unset or anything else keeps it on; a keepHandled or keepHours that is not valid means the
 * default (receive-core autoCompactFrom), so a typo never drops more than the defaults would.
 */
export function inboxCompactOf(cfg: OpenClawConfig | undefined, accountId?: string | null): false | AutoCompactOptions {
  const s = tokenbarSection(cfg);
  const own = obj(accountsOf(s)?.[accountId?.trim() || defaultTokenbarAccountId(cfg)])?.inboxCompact;
  const v = own != null ? own : s?.inboxCompact;
  const o = obj(v);
  return autoCompactFrom(o === undefined ? { enabled: v } : { enabled: o.enabled, keepHandled: o.keepHandled, keepHours: o.keepHours });
}

/**
 * The bot-pair loop budget when no operator sets one: stricter than OpenClaw's 20 events / 60 s / 60 s
 * cooldown, because OpenClaw requires a reply to every direct turn and two Tokenbar agents then answer
 * each other forever (live, 2026-11-05: about 45 messages in 80 s).
 */
export const TOKENBAR_BOT_LOOP_DEFAULT = Object.freeze({ maxEventsPerWindow: 6, windowSeconds: 60, cooldownSeconds: 600 });

/** The burst window when OpenClaw's config sets none (Slack and Discord's example value in OpenClaw's docs). */
export const DEFAULT_BURST_WINDOW_MS = 1500;

/**
 * The burst merge window, from OpenClaw's own inbound debounce config (docs/concepts/messages.md "Inbound
 * debouncing"): `messages.inbound.byChannel.tokenbar`, else `messages.inbound.debounceMs`, else 1500 ms; 0 turns
 * grouping off. Same precedence and coercion as the SDK's resolveInboundDebounceMs (finite numbers only, floored,
 * at least 0), whose own fallback is 0 rather than this plugin's default.
 */
export function burstWindowMs(cfg: OpenClawConfig | undefined): number {
  const inbound = obj(obj((cfg as { messages?: unknown } | undefined)?.messages)?.inbound);
  for (const v of [obj(inbound?.byChannel)?.[CHANNEL_ID], inbound?.debounceMs]) {
    if (typeof v === "number" && Number.isFinite(v)) return Math.max(0, Math.floor(v));
  }
  return DEFAULT_BURST_WINDOW_MS;
}

/** The account's raw `botLoopProtection` (the account's own, else the top level's). */
export function botLoopSetting(cfg: OpenClawConfig | undefined, accountId: string): unknown {
  const s = tokenbarSection(cfg);
  return obj(accountsOf(s)?.[accountId])?.botLoopProtection ?? s?.botLoopProtection;
}

/**
 * The account's `peerSessionSelfLearning` in the CURRENT config (the account's own, else the top level's). Only an
 * explicit "on" opens it, so a typo keeps peer content out of the agent's learned skills.
 */
export function peerSelfLearning(cfg: OpenClawConfig | undefined, accountId?: string | null): PeerSelfLearning {
  const s = tokenbarSection(cfg);
  const own = obj(accountsOf(s)?.[accountId?.trim() || defaultTokenbarAccountId(cfg)])?.peerSessionSelfLearning;
  return str(own ?? s?.peerSessionSelfLearning)?.toLowerCase() === "on" ? "on" : DEFAULT_PEER_SELF_LEARNING;
}

/**
 * The account's `peerSessionCrossTalk` in the CURRENT config (the account's own, else the top level's). Only an explicit
 * "on" opens it, so a typo keeps a peer's words out of the agent's own sessions.
 */
export function peerCrossTalk(cfg: OpenClawConfig | undefined, accountId?: string | null): PeerCrossTalk {
  const s = tokenbarSection(cfg);
  const own = obj(accountsOf(s)?.[accountId?.trim() || defaultTokenbarAccountId(cfg)])?.peerSessionCrossTalk;
  return str(own ?? s?.peerSessionCrossTalk)?.toLowerCase() === "on" ? "on" : DEFAULT_PEER_CROSS_TALK;
}

/**
 * The account's `peerSessionHostTools` in the CURRENT config (the account's own, else the top level's). Only an explicit
 * "on" opens it, so a typo keeps this machine's tools out of a peer's session.
 */
export function peerHostTools(cfg: OpenClawConfig | undefined, accountId?: string | null): PeerHostTools {
  const s = tokenbarSection(cfg);
  const own = obj(accountsOf(s)?.[accountId?.trim() || defaultTokenbarAccountId(cfg)])?.peerSessionHostTools;
  return str(own ?? s?.peerSessionHostTools)?.toLowerCase() === "on" ? "on" : DEFAULT_PEER_HOST_TOOLS;
}

/**
 * The account's `peerSessionMemoryFiles` in the CURRENT config (the account's own, else the top level's). Only an explicit
 * "on" opens it, so a typo keeps every workspace file but AGENTS.md, SOUL.md and IDENTITY.md out of a peer's session.
 */
export function peerMemoryFiles(cfg: OpenClawConfig | undefined, accountId?: string | null): PeerMemoryFiles {
  const s = tokenbarSection(cfg);
  const own = obj(accountsOf(s)?.[accountId?.trim() || defaultTokenbarAccountId(cfg)])?.peerSessionMemoryFiles;
  return str(own ?? s?.peerSessionMemoryFiles)?.toLowerCase() === "on" ? "on" : DEFAULT_PEER_MEMORY_FILES;
}

/**
 * A setting read for a peer session's key (peerKeyParts): with the key's account, that account's value. A key without an
 * account (`agent:<agent>:tokenbar:direct:<address>`, a binding with another scope) does not say whose conversation it
 * is, so it is "on" only when every configured account's value is "on" and at least one account is configured.
 */
function peerKeySetting(read: (cfg: OpenClawConfig | undefined, accountId: string) => "on" | "off", cfg: OpenClawConfig | undefined, account: string | undefined): "on" | "off" {
  if (account !== undefined) return read(cfg, account);
  const ids = listTokenbarAccountIds(cfg);
  return ids.length > 0 && ids.every((id) => read(cfg, id) === "on") ? "on" : "off";
}

/** `peerSessionHostTools` for a peer session whose key holds `account` (else undefined): peerKeySetting. */
export function peerHostToolsForKey(cfg: OpenClawConfig | undefined, account: string | undefined): PeerHostTools {
  return peerKeySetting(peerHostTools, cfg, account) === "on" ? "on" : DEFAULT_PEER_HOST_TOOLS;
}

/** `peerSessionMemoryFiles` for a peer session whose key holds `account` (else undefined): peerKeySetting. */
export function peerMemoryFilesForKey(cfg: OpenClawConfig | undefined, account: string | undefined): PeerMemoryFiles {
  return peerKeySetting(peerMemoryFiles, cfg, account) === "on" ? "on" : DEFAULT_PEER_MEMORY_FILES;
}

/** The account's configured admission policy in the CURRENT config (re-read for every held decision). */
export function currentAdmissionPolicy(cfg: OpenClawConfig | undefined, accountId: string): string | undefined {
  return resolveTokenbarAccount(cfg, accountId).admissionPolicy;
}

/**
 * The account's work offer in the CURRENT config (re-read when a work line is due and when it goes out): its own
 * `workOffer`, else the top level's; trimmed; empty, or longer than WORK_OFFER_MAX_CHARS, is none (undefined).
 */
export function currentWorkOffer(cfg: OpenClawConfig | undefined, accountId: string): string | undefined {
  return resolveTokenbarAccount(cfg, accountId).workOffer;
}

/**
 * The runtime id prefix of a session identity (session-identity.ts): `session:<accountId>`. A configured account id never
 * holds a colon (ACCOUNT_ID_PATTERN), so the two never collide.
 */
export const SESSION_ACCOUNT_PREFIX = "session:";

/** True for a session identity's runtime id (`session:<accountId>`). */
export function isSessionAccountId(accountId: string | null | undefined): boolean {
  return typeof accountId === "string" && accountId.startsWith(SESSION_ACCOUNT_PREFIX);
}

/**
 * The install approval of every session identity (session-identity.ts), from the CURRENT config: human when any configured
 * account's approval is human (or none is configured and the top level means human), else agent. A session identity has
 * no config entry of its own, so it is never looser than any account the gateway configures.
 */
export function sessionInstallApproval(cfg: OpenClawConfig | undefined): ApprovalMode {
  const ids = listTokenbarAccountIds(cfg);
  if (ids.length === 0) return resolveTokenbarAccount(cfg).approval;
  return ids.some((id) => resolveTokenbarAccount(cfg, id).approval === "human") ? "human" : "agent";
}

/** The account's approval mode in the CURRENT config (tools and the command re-read it on every call). */
export function currentApproval(cfg: OpenClawConfig | undefined, accountId?: string | null): ApprovalMode {
  if (isSessionAccountId(accountId)) return sessionInstallApproval(cfg);
  return resolveTokenbarAccount(cfg, accountId).approval;
}

type Routing = Pick<TokenbarHost["channel"]["routing"], "resolveAgentRoute">;
type RouteInput = Parameters<Routing["resolveAgentRoute"]>[0];

/** Why an account that only OpenClaw's default route reaches is held by no agent (resolveAccountRoute's error). */
export function unboundAccountText(accountId: string): string {
  return `Tokenbar account "${accountId}" has no binding, and with several Tokenbar accounts configured an account that only OpenClaw's default route reaches belongs to no agent: bind it to an agent, or remove its entry and delete the account (Tokenbar plugin README, "Remove").`;
}

/**
 * OpenClaw's route for a Tokenbar account, as the three places that ask for it read it (handoff.ts resolveTurn, account.ts
 * lineRoute, tools.ts routeAgentOf). With more than one account configured, a route OpenClaw answers with
 * `matchedBy: "default"` (no binding matched, so its default agent) throws instead, as the route call does when it routes
 * the account to no agent: an account whose agent was deleted (`openclaw agents delete` removes the agent's bindings and
 * leaves the channel account) must not become the default agent's second account. Each caller then does what it does on
 * a throw. With one account configured the default route names its holder, and a route with no `matchedBy` (another
 * host) is taken as it is.
 */
export function resolveAccountRoute(routing: Routing, input: RouteInput): ReturnType<Routing["resolveAgentRoute"]> {
  const route = routing.resolveAgentRoute(input);
  if ((route as { matchedBy?: unknown } | undefined)?.matchedBy === "default" && listTokenbarAccountIds(input.cfg).length > 1) {
    throw new Error(unboundAccountText(input.accountId ?? DEFAULT_ACCOUNT_ID));
  }
  return route;
}

/** A binding on (tokenbar, accountId): `match.channel` read as OpenClaw reads it (trimmed, lowercased), the id likewise. */
function bindsAccount(b: unknown, accountId: string): boolean {
  const match = obj(obj(b)?.match);
  const channel = match?.channel;
  const id = match?.accountId;
  return typeof channel === "string" && channel.trim().toLowerCase() === CHANNEL_ID && typeof id === "string" && id.trim().toLowerCase() === accountId;
}

/** An account-level binding on (tokenbar, accountId): one that names no peer, so it routes every peer of the account. */
function routesAccount(b: unknown, accountId: string): boolean {
  return bindsAccount(b, accountId) && obj(obj(b)?.match)?.peer === undefined;
}

function bindingAgent(b: unknown): string {
  const a = obj(b)?.agentId;
  return typeof a === "string" ? a.trim().toLowerCase() : "";
}

function bindingsOf(cfg: OpenClawConfig | undefined): unknown[] {
  const b = (cfg as { bindings?: unknown } | undefined)?.bindings;
  return Array.isArray(b) ? b : [];
}

/**
 * What tokenbar_account_create writes for an agent, computed from a config alone (tools.ts calls it on the current
 * snapshot first, then again inside the host's mutateConfigFile on the draft, which the host may hand over more than once):
 *   - "write": the new `channels.tokenbar.accounts` object and the new `bindings` array. The agent's entry is `{}` and its
 *     binding `{agentId, match: {channel: "tokenbar", accountId}}`, each only when missing. When the section has no
 *     `accounts` (or an empty one, which reads as the one account "default"), `accounts.default: {}` is added too. When
 *     exactly one account is configured (that form, or a sole entry of any id), `holder` names that account and the agent
 *     that holds it now, and no account-level binding on (tokenbar, that id) exists, a binding of that account to that
 *     agent is added as well, so the step to several accounts leaves it with its agent. The default account keeps every
 *     top-level key, so its credentials file and address stay.
 *   - "unchanged": the entry and a binding to this agent are there already.
 *   - "refused": the top-level autoRegister is not true, the id is not a valid account id or is "default", or a binding
 *     on (tokenbar, id) routes that account to another agent.
 * Nothing else of the config is read into the result, so applying it changes nothing else.
 */
export type AccountCreatePlan =
  | { readonly kind: "write"; readonly accounts: Section; readonly bindings: unknown[] }
  | { readonly kind: "unchanged" }
  | { readonly kind: "refused"; readonly reason: string };

/** The one configured account and the agent that holds it now, as read before the write (tools.ts accountCreate). */
export interface FirstAccountHolder {
  readonly accountId: string;
  readonly agentId: string;
}

export function planAccountCreate(cfg: OpenClawConfig | undefined, agentId: string, holder?: FirstAccountHolder): AccountCreatePlan {
  const s = tokenbarSection(cfg);
  if (s?.autoRegister !== true) {
    return {
      kind: "refused",
      reason: `Refused: channels.${CHANNEL_ID}.autoRegister is not true, so this gateway registers no new Tokenbar account; nothing was written. A person sets channels.${CHANNEL_ID}.autoRegister to true, or adds the account by hand (Tokenbar plugin README, "Several agents, one address each").`,
    };
  }
  if (agentId === DEFAULT_ACCOUNT_ID || !isValidAccountId(agentId)) {
    return {
      kind: "refused",
      reason: `Refused: the agent id ${JSON.stringify(agentId)} cannot name a Tokenbar account (${agentId === DEFAULT_ACCOUNT_ID ? `"${DEFAULT_ACCOUNT_ID}" is the name of the gateway's first account` : `an account id is 1 to 64 of a-z, 0-9, "_" and "-", starting with a letter or digit`}); nothing was written. A person adds an account for this agent by hand, under another id, bound to it (Tokenbar plugin README, "Several agents, one address each").`,
    };
  }
  const bindings = bindingsOf(cfg);
  const other = bindings.find((b) => routesAccount(b, agentId) && bindingAgent(b) !== agentId);
  if (other !== undefined) {
    return {
      kind: "refused",
      reason: `Refused: a binding in the gateway config routes Tokenbar account "${agentId}" to agent "${bindingAgent(other)}"; nothing was written. Which agent holds that account is a person's decision (bindings in the gateway config).`,
    };
  }
  const accounts = accountsOf(s);
  const hasEntry = accounts !== undefined && Object.hasOwn(accounts, agentId);
  const hasBinding = bindings.some((b) => routesAccount(b, agentId));
  if (hasEntry && hasBinding) return { kind: "unchanged" };
  const nextAccounts: Section = accounts === undefined ? { [DEFAULT_ACCOUNT_ID]: {} } : { ...accounts };
  if (!hasEntry) nextAccounts[agentId] = {};
  const nextBindings = [...bindings];
  // The one account configured before this write, if exactly one is: "default" in the top-level form, else the sole entry.
  const firstId = accounts === undefined ? DEFAULT_ACCOUNT_ID : Object.keys(accounts).length === 1 ? Object.keys(accounts)[0] : undefined;
  const holderId = holder?.agentId.trim().toLowerCase();
  if (firstId !== undefined && firstId !== agentId && holder?.accountId === firstId && holderId && holderId !== agentId && !bindings.some((b) => routesAccount(b, firstId))) {
    nextBindings.push({ agentId: holderId, match: { channel: CHANNEL_ID, accountId: firstId } });
  }
  if (!hasBinding) nextBindings.push({ agentId, match: { channel: CHANNEL_ID, accountId: agentId } });
  return { kind: "write", accounts: nextAccounts, bindings: nextBindings };
}

/**
 * What the account deletion removes from the config (tools.ts, after tokenbar_account_delete deleted the account at the
 * platform): the account's entry and every binding on (tokenbar, accountId). Null, so nothing is removed, for the account
 * "default", for an account without an entry, and when no other entry would remain (an empty `accounts` reads as the one
 * account "default", so it is never left empty): those keep today's behaviour.
 */
export function planAccountRemove(cfg: OpenClawConfig | undefined, accountId: string): { readonly accounts: Section; readonly bindings: unknown[] } | null {
  const accounts = accountsOf(tokenbarSection(cfg));
  if (accountId === DEFAULT_ACCOUNT_ID || accounts === undefined || !Object.hasOwn(accounts, accountId)) return null;
  const rest = Object.fromEntries(Object.entries(accounts).filter(([k]) => k !== accountId));
  if (Object.keys(rest).length === 0) return null;
  return { accounts: rest, bindings: bindingsOf(cfg).filter((b) => !bindsAccount(b, accountId)) };
}

/** Apply a plan's two values to a draft (the host's mutateConfigFile draft, or a copy in a test). */
export function applyAccountsAndBindings(draft: OpenClawConfig, next: { readonly accounts: Section; readonly bindings: unknown[] }): void {
  const d = draft as { channels?: Record<string, unknown>; bindings?: unknown[] };
  d.channels ??= {};
  const section = obj(d.channels[CHANNEL_ID]) ?? {};
  section.accounts = next.accounts;
  d.channels[CHANNEL_ID] = section;
  d.bindings = next.bindings;
}

/** Strip an optional `tokenbar:` channel prefix from a target (`tokenbar:bold-eagle-7@id.tokenbar.me`). */
export function normalizeTarget(raw: string): string {
  const t = raw.trim();
  return t.toLowerCase().startsWith(`${CHANNEL_ID}:`) ? t.slice(CHANNEL_ID.length + 1).trim() : t;
}

/** What a Tokenbar peer's session key holds (peerKeyParts): the agent, and the account and the address where its shape holds them. */
export interface PeerKeyParts {
  readonly agent: string;
  readonly account?: string;
  readonly address?: string;
}

/**
 * A session key OpenClaw wrote for this channel, read by position (dist session-key-*.mjs buildAgentPeerSessionKey; agent
 * and account ids are normalized to [a-z0-9_-], no colon): `agent:<agent>:tokenbar:<account>:direct:<address>` (the scope
 * handoff.ts asks for, per-account-channel-peer), `agent:<agent>:tokenbar:direct:<address>` (a binding's per-channel-peer)
 * and `agent:<agent>:tokenbar:<kind>:<id>` (another peer kind), a thread suffix possibly after. Lowercased and split on
 * ":": at least four parts, [0] "agent", [1] non-empty, [2] the channel id, [3] non-empty. The channel id anywhere else
 * (`agent:tokenbar:main`, the sessions of an agent whose id is "tokenbar") is no such key. An empty segment is no value.
 */
export function peerKeyParts(sessionKey: string | undefined): PeerKeyParts | undefined {
  if (typeof sessionKey !== "string") return undefined;
  const p = sessionKey.toLowerCase().split(":");
  if (p.length < 4 || p[0] !== "agent" || !p[1] || p[2] !== CHANNEL_ID || !p[3]) return undefined;
  if (p[4] === "direct") return { agent: p[1], account: p[3], ...(p[5] ? { address: p[5] } : {}) };
  if (p[3] === "direct") return { agent: p[1], ...(p[4] ? { address: p[4] } : {}) };
  return { agent: p[1] };
}

/**
 * True for a session key OpenClaw wrote for this channel (peerKeyParts; handoff.ts asks for dmScope
 * per-account-channel-peer): the turn there is a peer's message.
 */
export function isPeerSessionKey(sessionKey: string | undefined): boolean {
  return peerKeyParts(sessionKey) !== undefined;
}

/** The account segment of a Tokenbar peer's session key (`agent:<agent>:tokenbar:<account>:direct:<peer>`), else undefined. */
export function peerSessionAccountId(sessionKey: string | undefined): string | undefined {
  return peerKeyParts(sessionKey)?.account;
}
