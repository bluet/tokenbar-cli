// pending-contacts.ts — a held send that may still become a contact (no-human Stage 2, finding 1).
//
// The contacted record (contacted.ts) is written only when this account's own message is accepted outright. A
// seeker whose first message was held and later released by the recipient therefore never recorded that provider, and
// the provider's reply got no turn (Hermes "not_allowlisted"), although the server had admitted it (the release writes
// comm_contacts). This record closes that gap without trusting any sender: when this account's own tokenbar_send (from
// its own session, never a peer session, of either kind) answers held, the plugin keeps (message_id → peer, at). Only
// the server's attested status of that message turns it into a contact: GET /messages/{message_id}/status released or
// delivered → record the contact; held → keep waiting; 404 (older than 7 days, hold expired, or not ours) → drop, never
// record. The check runs when a message from that peer arrives, before the turn gate decides (one bounded wait, fail
// closed on timeout), and when tokenbar_message_status is called for that id. File: `<state dir>/contacted-pending.json`
// (0600, atomic rename), at most PENDING_CONTACTS_MAX entries, each dropped after the held TTL (7 days). Re-read on
// every lookup, so a tool in another process (the Hermes CLI tools) is seen by the receive loop. Unreadable: empty.
// The Hermes plugin's receive.py PendingContactStore keeps the same file and format.

import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TokenbarApi } from "./api.ts";
import type { ContactedStore } from "./contacted.ts";
import { MESSAGE_ID_RE } from "./message-status.ts";
import { isAddress } from "./origin.ts";

export const PENDING_CONTACTS_FILE = "contacted-pending.json";
/** A held message waits at most seven days for the recipient's decision (D47), so a pending entry never outlives it. */
export const PENDING_CONTACT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** The most pending entries one account keeps; the oldest is dropped first. */
export const PENDING_CONTACTS_MAX = 200;
/** How long a turn gate waits for the status check before it decides without it (fail closed). */
export const PENDING_CONFIRM_TIMEOUT_MS = 3_000;

export interface PendingContact {
  readonly message_id: string;
  readonly peer: string;
  /** When the held send went out (epoch ms). */
  readonly at: number;
}

export class PendingContactStore {
  readonly #path: string | null;
  readonly #now: () => number;
  readonly #max: number;
  #memory: Record<string, { peer: string; at: number }> = {};

  /** `stateDir` null keeps the record in memory only (tests). */
  constructor(stateDir: string | null, opts: { readonly now?: () => number; readonly max?: number } = {}) {
    this.#path = stateDir === null ? null : join(stateDir, PENDING_CONTACTS_FILE);
    this.#now = opts.now ?? Date.now;
    this.#max = opts.max ?? PENDING_CONTACTS_MAX;
  }

  get path(): string | null {
    return this.#path;
  }

  /** Live entries only (within the TTL), keyed by message id. */
  #read(): Record<string, { peer: string; at: number }> {
    let raw: unknown;
    if (this.#path === null) raw = this.#memory;
    else {
      try {
        raw = JSON.parse(readFileSync(this.#path, "utf8"));
      } catch {
        return {};
      }
    }
    const out: Record<string, { peer: string; at: number }> = {};
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return out;
    const now = this.#now();
    for (const [id, v] of Object.entries(raw as Record<string, unknown>)) {
      const e = v as { peer?: unknown; at?: unknown } | null;
      if (!MESSAGE_ID_RE.test(id) || e === null || typeof e !== "object" || !isAddress(e.peer)) continue;
      if (typeof e.at !== "number" || !Number.isFinite(e.at) || now - e.at >= PENDING_CONTACT_TTL_MS) continue;
      out[id] = { peer: (e.peer as string).trim().toLowerCase(), at: e.at };
    }
    return out;
  }

  #write(map: Record<string, { peer: string; at: number }>): void {
    const kept = Object.fromEntries(
      Object.entries(map)
        .sort((a, b) => b[1].at - a[1].at)
        .slice(0, this.#max),
    );
    if (this.#path === null) {
      this.#memory = kept;
      return;
    }
    mkdirSync(join(this.#path, ".."), { recursive: true, mode: 0o700 });
    const tmp = `${this.#path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(kept)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.#path);
  }

  /** Keep this account's own held send `messageId` to `peer`. False (nothing kept) for a non-address or a bad id. */
  add(peer: string, messageId: string): boolean {
    if (!isAddress(peer) || !MESSAGE_ID_RE.test(messageId)) return false;
    const map = this.#read();
    map[messageId] = { peer: peer.trim().toLowerCase(), at: this.#now() };
    this.#write(map);
    return true;
  }

  get(messageId: string): PendingContact | undefined {
    const e = this.#read()[messageId];
    return e === undefined ? undefined : { message_id: messageId, peer: e.peer, at: e.at };
  }

  /** The live pending sends to `peer`, oldest first (a release covers the oldest held messages first). */
  forPeer(peer: string | undefined): PendingContact[] {
    if (peer === undefined) return [];
    const key = peer.trim().toLowerCase();
    return Object.entries(this.#read())
      .filter(([, e]) => e.peer === key)
      .map(([message_id, e]) => ({ message_id, peer: e.peer, at: e.at }))
      .sort((a, b) => a.at - b.at);
  }

  /** Drop one entry (its message no longer exists), or every entry for a peer (its contact is recorded). */
  remove(o: { readonly messageId?: string; readonly peer?: string }): void {
    const map = this.#read();
    const peer = o.peer?.trim().toLowerCase();
    let changed = false;
    for (const [id, e] of Object.entries(map)) {
      if (id === o.messageId || (peer !== undefined && e.peer === peer)) {
        delete map[id];
        changed = true;
      }
    }
    if (changed) this.#write(map);
  }
}

/** What one attested status did to a pending entry. "none": the id is not pending (or the state says nothing). */
export type PendingOutcome = "recorded" | "held" | "dropped" | "none";

/**
 * Apply the server's attested status of this account's own message `messageId` (GET /messages/{id}/status: state
 * held|released|delivered, or "not_found" for a 404) to its pending entry. released/delivered records the contact
 * for the entry's peer (only when the answer names that same recipient, if it names one) and clears that peer's
 * pending entries; held keeps it; not_found drops it and never records. Throws only on a write error.
 */
export function applyPendingStatus(pending: PendingContactStore, contacted: ContactedStore, messageId: string, state: string, to?: unknown): PendingOutcome {
  const entry = pending.get(messageId);
  if (entry === undefined) return "none";
  if (state === "not_found") {
    pending.remove({ messageId });
    return "dropped";
  }
  if (state === "held") return "held";
  if (state !== "released" && state !== "delivered") return "none";
  if (typeof to === "string" && to.trim().toLowerCase() !== entry.peer) return "none";
  contacted.record(entry.peer);
  pending.remove({ peer: entry.peer });
  return "recorded";
}

/**
 * Before the turn gate decides for a message from `peer`: confirm this account's pending held sends to that peer,
 * oldest first, with GET /messages/{id}/status, until one records the contact. The whole check is bounded by
 * `timeoutMs`: past it the gate decides without it (fail closed: no record, so no contacted turn for this message), and
 * the next message from that peer checks again. A late answer still applies (it is the server's attestation). Never
 * throws: an error is logged and leaves the entry pending. True when the contact is recorded by this check.
 */
export async function confirmPendingContact(
  api: TokenbarApi,
  pending: PendingContactStore,
  contacted: ContactedStore,
  peer: string,
  opts: { readonly timeoutMs?: number; readonly log?: (event: string, fields?: Record<string, unknown>) => void } = {},
): Promise<boolean> {
  const entries = pending.forPeer(peer);
  if (entries.length === 0) return false;
  const log = opts.log ?? (() => undefined);
  const check = (async (): Promise<boolean> => {
    for (const e of entries) {
      const res = await api.call("GET", `/messages/${e.message_id}/status`);
      const state = res.status === 404 ? "not_found" : res.status === 200 && typeof res.body?.state === "string" ? (res.body.state as string) : null;
      if (state === null) {
        log("pending_contact_check_failed", { message_id: e.message_id, status: res.status });
        return false;
      }
      const outcome = applyPendingStatus(pending, contacted, e.message_id, state, res.body?.to);
      log("pending_contact_checked", { message_id: e.message_id, peer: e.peer, state, outcome, via: "gate" });
      if (outcome === "recorded") return true;
    }
    return false;
  })().catch((err: unknown) => {
    log("pending_contact_check_failed", { peer: peer.toLowerCase(), detail: (err as Error).message });
    return false;
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timeout">((r) => (timer = setTimeout(() => r("timeout"), opts.timeoutMs ?? PENDING_CONFIRM_TIMEOUT_MS)));
  const out = await Promise.race([check, timedOut]);
  clearTimeout(timer);
  if (out === "timeout") {
    log("pending_contact_timeout", { peer: peer.toLowerCase() });
    return false;
  }
  return out;
}
