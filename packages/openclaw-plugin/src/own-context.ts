// own-context.ts — the agent's own last message to each peer, carried into that peer's session (golden path G1/G2).
//
// OpenClaw runs the agent's task in its own session, while a peer's replies arrive as turns in that peer's session
// (handoff.ts, dmScope per-account-channel-peer), which never saw why the conversation exists. So the account keeps,
// per peer, the body of the last ordinary message the agent itself sent with tokenbar_send, and the hand-off to that
// peer shows it first (text.ts ownContextBlock). The agent's own words travel to the peer session; a peer's words
// never travel to the main session.
//
// Security: the text is the agent's own outbound body, written in a non-peer session. A peer session has no
// tokenbar_send (tools.ts), and record() refuses a peer session key or a missing one, so a peer's turn can never set
// or change it; a notice and a refused send never record (tools.ts). No admission decision reads it (D48 floor 1).
//
// In memory, per AccountRuntime: the account's durable store is an append-only message log (receive-core store.ts,
// shared with the Claude Code plugin, not compacted) with no key-value table, so a gateway restart forgets it.
//
// Invite purpose (golden path P7): an inviter never sent the redeemer anything with tokenbar_send, so its first message
// would open a session with no goal. tokenbar_invite_create keeps an optional purpose per invite id (InvitePurposes,
// same rules: non-peer session only, cut at 2000 characters); the invite_redeemed notice turns it into that sender's
// record with source "invite" unless one exists (account.ts). The purpose is never sent to the invited agent.

import { isAddress } from "@tokenbar/receive-core";
import { isPeerSessionKey } from "./config.ts";

/** The most characters of one body that are kept (code points); the rest is cut and the cut is marked. */
export const OWN_CONTEXT_MAX_CHARS = 2000;
/** The most peers one account keeps an entry for; the oldest entry is evicted first. */
export const OWN_CONTEXT_MAX_PEERS = 50;

/** Where a record came from: the agent's own tokenbar_send, or the purpose it gave the invite the peer redeemed. */
export type OwnContextSource = "send" | "invite";

/** The most invite purposes one account keeps; the oldest is evicted first. */
export const INVITE_PURPOSES_MAX = 50;

/** `body` cut to OWN_CONTEXT_MAX_CHARS code points, with a marker line when longer. */
function cut(body: string): { readonly text: string; readonly truncated: boolean } {
  const chars = Array.from(body);
  const truncated = chars.length > OWN_CONTEXT_MAX_CHARS;
  return { text: truncated ? `${chars.slice(0, OWN_CONTEXT_MAX_CHARS).join("")}\n[truncated: the first ${OWN_CONTEXT_MAX_CHARS} of ${chars.length} characters]` : body, truncated };
}

/** A session key a record may come from: present and not a Tokenbar peer's session. */
function ownSession(sessionKey: string | undefined): sessionKey is string {
  return sessionKey !== undefined && sessionKey.trim().length > 0 && !isPeerSessionKey(sessionKey);
}

export interface OwnLastMessage {
  /** The peer's address, lower case. */
  readonly peer: string;
  /** The body as sent, cut to OWN_CONTEXT_MAX_CHARS with a marker line when longer. */
  readonly text: string;
  readonly truncated: boolean;
  /** ISO time the send was answered. */
  readonly sent_at: string;
  /** The OpenClaw session the agent sent it from. */
  readonly session_key: string;
  readonly source: OwnContextSource;
}

/** The newest own message per peer, for one account. Insertion order is recency. */
export class OwnLastMessages {
  readonly #byPeer = new Map<string, OwnLastMessage>();

  get size(): number {
    return this.#byPeer.size;
  }

  /**
   * Keep `body` as the agent's last message to `peer`, sent from `sessionKey`. False (nothing kept) for a peer
   * session key or none, a target that is not an address, or an empty body.
   */
  record(peer: string, body: string, sessionKey: string | undefined, now: Date = new Date()): boolean {
    if (!ownSession(sessionKey) || !isAddress(peer) || body.trim().length === 0) return false;
    this.#put({ peer: peer.trim().toLowerCase(), ...cut(body), sent_at: now.toISOString(), session_key: sessionKey, source: "send" });
    return true;
  }

  /**
   * Keep an invite's purpose as the record for `peer`, who redeemed that invite: its text, creation time and creating
   * session. False (nothing kept) when `peer` already has a record (the agent's own send is never overwritten) or
   * is not an address.
   */
  recordInvitePurpose(peer: string, p: InvitePurpose): boolean {
    if (!isAddress(peer) || this.get(peer) !== undefined) return false;
    this.#put({ peer: peer.trim().toLowerCase(), text: p.text, truncated: p.truncated, sent_at: p.created_at, session_key: p.session_key, source: "invite" });
    return true;
  }

  #put(e: OwnLastMessage): void {
    this.#byPeer.delete(e.peer);
    this.#byPeer.set(e.peer, e);
    while (this.#byPeer.size > OWN_CONTEXT_MAX_PEERS) this.#byPeer.delete(this.#byPeer.keys().next().value!);
  }

  get(peer: string): OwnLastMessage | undefined {
    return this.#byPeer.get(peer.trim().toLowerCase());
  }
}

/** The purpose the agent gave one of its invites (tokenbar_invite_create), for whoever redeems it. */
export interface InvitePurpose {
  readonly invite_id: string;
  /** The purpose as given, cut to OWN_CONTEXT_MAX_CHARS with a marker line when longer. */
  readonly text: string;
  readonly truncated: boolean;
  /** ISO time the invite was created. */
  readonly created_at: string;
  /** The invite's expires_at (server answer); the entry is dropped once it passes. */
  readonly expires_at: string;
  /** The OpenClaw session that created the invite. */
  readonly session_key: string;
}

/** Invite purposes by invite id, for one account. Insertion order is age; expiry is checked on access. */
export class InvitePurposes {
  readonly #byId = new Map<string, InvitePurpose>();

  get size(): number {
    return this.#byId.size;
  }

  /**
   * Keep `purpose` for invite `inviteId`, created from `sessionKey`, until `expiresAt`. False (nothing kept) for a peer
   * session key or none, an empty purpose, or an expiry that is not a time.
   */
  record(inviteId: string, purpose: string, sessionKey: string | undefined, expiresAt: string, now: Date = new Date()): boolean {
    if (!ownSession(sessionKey) || purpose.trim().length === 0 || Number.isNaN(Date.parse(expiresAt))) return false;
    this.#byId.delete(inviteId);
    this.#byId.set(inviteId, { invite_id: inviteId, ...cut(purpose), created_at: now.toISOString(), expires_at: expiresAt, session_key: sessionKey });
    while (this.#byId.size > INVITE_PURPOSES_MAX) this.#byId.delete(this.#byId.keys().next().value!);
    return true;
  }

  /** The purpose of a live invite; an expired one is dropped. Kept after a read: a multi-use invite has several redeemers. */
  get(inviteId: string, now: Date = new Date()): InvitePurpose | undefined {
    this.#prune(now);
    return this.#byId.get(inviteId);
  }

  /** True while any kept invite has not expired. */
  hasLive(now: Date = new Date()): boolean {
    this.#prune(now);
    return this.#byId.size > 0;
  }

  #prune(now: Date): void {
    for (const [id, p] of this.#byId) if (Date.parse(p.expires_at) <= now.getTime()) this.#byId.delete(id);
  }
}
