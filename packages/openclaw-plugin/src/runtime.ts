// runtime.ts — process-local registry: the host runtime handed to the plugin at registration, the running accounts (one
// per configured account id, D45), and the running session identities (session-identity.ts: one per session that
// registered its own, keyed by its own account id and kept apart from the configured accounts). Tools, the /tokenbar
// commands and the channel's sends find an account here by its id; nothing here picks an account for a caller.

import type { AccountRuntime } from "./account.ts";
import { isPeerSessionKey } from "./config.ts";
import type { PluginRuntime } from "./sdk.ts";
import type { SessionRuntimeEnv } from "./session-identity.ts";

let hostRuntime: PluginRuntime | null = null;
const accounts = new Map<string, AccountRuntime>();

/** Called by the entry's setRuntime (every registration mode except cli-metadata / tool-discovery). */
export function setHostRuntime(runtime: PluginRuntime | null): void {
  hostRuntime = runtime;
}

export function getHostRuntime(): PluginRuntime | null {
  return hostRuntime;
}

export function registerAccount(accountId: string, account: AccountRuntime): void {
  accounts.set(accountId, account);
}

/** Remove the account only if it is still the registered one (a restart may already have replaced it). */
export function unregisterAccount(accountId: string, account: AccountRuntime): void {
  if (accounts.get(accountId) === account) accounts.delete(accountId);
}

export function getAccount(accountId: string): AccountRuntime | undefined {
  return accounts.get(accountId);
}

// ── session identities ────────────────────────────────────────────────────────────────────────────────────────────

/**
 * Session identities' live runtimes by their own account id (the `sessions/<accountId>` directory name; its runtime id,
 * what tools and logs name, is `session:<accountId>`). A separate map from the configured accounts, so neither can ever
 * stand for the other.
 */
const sessionRuntimes = new Map<string, AccountRuntime>();

/**
 * The live ownership reverse index: a session key (trimmed, as session-bindings.json stores it after `skey:`) → the
 * account id of the session identity running for it. While an entry is here, that session never falls back to the
 * configured account, even when its binding cannot be read any more (session-identity.ts lookupSessionBinding).
 */
const sessionOwners = new Map<string, string>();

function dropOwnersOf(accountId: string): void {
  for (const [k, id] of sessionOwners) if (id === accountId) sessionOwners.delete(k);
}

/** Register a session identity's runtime; `sessionKey` (default: the runtime's own) is the session that owns it. */
export function registerSessionRuntime(accountId: string, rt: AccountRuntime, sessionKey: string | undefined = rt.sessionKey): void {
  sessionRuntimes.set(accountId, rt);
  dropOwnersOf(accountId);
  const k = sessionKey?.trim();
  if (k) sessionOwners.set(k, accountId);
}

/** The account id of the session identity running for `sessionKey` in this process, if any. */
export function liveSessionOwner(sessionKey: unknown): string | undefined {
  if (typeof sessionKey !== "string") return undefined;
  const k = sessionKey.trim();
  return k === "" ? undefined : sessionOwners.get(k);
}

export function getSessionRuntime(accountId: string): AccountRuntime | undefined {
  return sessionRuntimes.get(accountId);
}

/** Remove a session identity's runtime; with `rt`, only if it is still the registered one. Returns the removed runtime. */
export function removeSessionRuntime(accountId: string, rt?: AccountRuntime): AccountRuntime | undefined {
  const cur = sessionRuntimes.get(accountId);
  if (cur === undefined || (rt !== undefined && cur !== rt)) return undefined;
  sessionRuntimes.delete(accountId);
  dropOwnersOf(accountId);
  return cur;
}

export function listSessionRuntimes(): Array<[string, AccountRuntime]> {
  return [...sessionRuntimes.entries()];
}

/** What a session identity's runtime is started with (set by the channel while it runs; null otherwise). */
let sessionEnv: SessionRuntimeEnv | null = null;

export function setSessionRuntimeEnv(env: SessionRuntimeEnv | null): void {
  sessionEnv = env;
}

export function getSessionRuntimeEnv(): SessionRuntimeEnv | null {
  return sessionEnv;
}

/**
 * Session keys a Tokenbar peer's turn was routed to in this process that are not peer keys (isPeerSessionKey already
 * tells those), lowercased. handoff.ts adds the key in resolveTurn, before OpenClaw dispatches the turn and assembles its
 * tools; tools.ts inPeerSession keeps the message channel test for every key here. Nothing is ever removed.
 */
const peerTurnKeys = new Set<string>();

/** Record the session key a peer's turn was routed to (handoff.ts resolveTurn). */
export function notePeerTurnSessionKey(sessionKey: string): void {
  peerTurnKeys.add(sessionKey.trim().toLowerCase());
}

/** True when a peer's turn was routed to this session key since this process started. */
export function peerTurnRanUnder(sessionKey: string | undefined): boolean {
  return typeof sessionKey === "string" && peerTurnKeys.has(sessionKey.trim().toLowerCase());
}

/**
 * True when this session key carries a Tokenbar peer's turn: a peer's own session key, or a key a peer's turn was routed
 * to in this process (peerTurnRanUnder). channel.ts sendText and tools.ts sessionAccountPick share it, so a peer DM
 * routed into a non-peer session key never touches that session's own identity and its replies keep the configured
 * account.
 */
export function isPeerTurn(sessionKey: string | undefined): boolean {
  return isPeerSessionKey(sessionKey) || peerTurnRanUnder(sessionKey);
}
