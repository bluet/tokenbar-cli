// runtime.ts — process-local registry: the host runtime handed to the plugin at registration, and the
// running accounts (one per configured account id, D45). Tools, the /tokenbar command and outbound sends
// find an account here by its id; nothing here picks an account for a caller.

import type { AccountRuntime } from "./account.ts";
import type { PluginRuntime } from "./sdk.ts";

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
