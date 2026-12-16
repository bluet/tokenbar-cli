// contacted.ts — the client-side mirror of the server's `admit_if.is_potential_reply` (D48): the addresses this account
// itself sent an accepted direct message to (an ordinary message or a notice), and when it last did.
//
// The server admits a reply from an account this one chose to message (comm_contacts, 30-day window), but the plugin's
// local gate only knew the allowlist, so such a reply never reached a turn. This record is the one extra admitting fact
// the client can verify itself and that only the account's own action creates: a 2xx send with held=false, of either
// kind (the server counts a notice as a contact too, router.ts), from the agent's own (non-peer) session or as a reply
// inside an already-admitted peer conversation. Receiving, a held or refused send and a peer session never write it.
// Callers enforce who may write; this module keeps the record: address (lower case) → last_at (epoch ms), expiring after
// 30 days, newest CONTACTED_MAX kept, in `<state dir>/contacted.json` (0600, atomic rename). The file is re-read on every lookup, so a tool running in another
// process (the Hermes CLI tools) is seen by the receive loop. A missing or unreadable file reads as empty (fail closed).

import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AllowlistMirror } from "./allowlist.ts";
import { isAddress } from "./origin.ts";
import { formatSenderDisplay } from "./untrusted.ts";

/** The reply window, as the server's CONTACT_REPLY_WINDOW_SECONDS (messaging receive/contacts.ts). */
export const CONTACT_REPLY_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
/** The most addresses one account keeps; the oldest last_at is dropped first. */
export const CONTACTED_MAX = 500;
export const CONTACTED_FILE = "contacted.json";

export class ContactedStore {
  readonly #path: string | null;
  readonly #now: () => number;
  readonly #max: number;
  #memory: Record<string, number> = {};

  /** `stateDir` null keeps the record in memory only (tests, an account not started yet). */
  constructor(stateDir: string | null, opts: { readonly now?: () => number; readonly max?: number } = {}) {
    this.#path = stateDir === null ? null : join(stateDir, CONTACTED_FILE);
    this.#now = opts.now ?? Date.now;
    this.#max = opts.max ?? CONTACTED_MAX;
  }

  get path(): string | null {
    return this.#path;
  }

  #read(): Record<string, number> {
    if (this.#path === null) return { ...this.#memory };
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(this.#path, "utf8"));
    } catch {
      return {};
    }
    const out: Record<string, number> = {};
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return out;
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (isAddress(k) && typeof v === "number" && Number.isFinite(v)) out[k.toLowerCase()] = v;
    }
    return out;
  }

  /** The last time this account wrote to `address` within the window, else undefined. */
  lastAt(address: string | undefined): number | undefined {
    if (address === undefined) return undefined;
    const at = this.#read()[address.trim().toLowerCase()];
    return at !== undefined && this.#now() - at < CONTACT_REPLY_WINDOW_MS ? at : undefined;
  }

  /** Whether this account wrote to `address` within the last 30 days. */
  has(address: string | undefined): boolean {
    return this.lastAt(address) !== undefined;
  }

  /**
   * Record that this account's own accepted message (ordinary or notice) to `address` just went out. False for a non-address.
   * Expired entries are pruned and the newest CONTACTED_MAX kept. Throws only on a write error.
   */
  record(address: string): boolean {
    if (!isAddress(address)) return false;
    const now = this.#now();
    const map = this.#read();
    map[address.trim().toLowerCase()] = now;
    const kept = Object.entries(map)
      .filter(([, at]) => now - at < CONTACT_REPLY_WINDOW_MS)
      .sort((a, b) => b[1] - a[1])
      .slice(0, this.#max);
    const next = Object.fromEntries(kept);
    if (this.#path === null) {
      this.#memory = next;
      return true;
    }
    mkdirSync(join(this.#path, ".."), { recursive: true, mode: 0o700 });
    const tmp = `${this.#path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(next)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.#path);
    return true;
  }
}

/** Why the local gate admits a sender: on the allowlist, or an account this one wrote to; null for neither. */
export type SenderAdmission = "allowlisted" | "contacted" | null;

/**
 * The local turn gate every plugin applies before a body reaches a model. Allowlisted (and not blocklisted), or written
 * to by this account within 30 days and not blocklisted. Whatever the mirrored on_miss: with "hold" or "deny" the server
 * enforced the account's rules for this sender, and with "accept" the agent itself chose to write to that address.
 */
export function senderAdmission(mirror: AllowlistMirror, contacted: ContactedStore | null, address: string | undefined): SenderAdmission {
  if (address === undefined) return null;
  if (mirror.allows(address)) return "allowlisted";
  if (contacted !== null && !mirror.blocks(address) && contacted.has(address)) return "contacted";
  return null;
}

/** Why a turn is admitted: the sender passes the gate, or [2026-11-08] every message in it was released from hold. */
export type TurnAdmission = SenderAdmission | "released";

/**
 * The local turn gate for one hand-off (a message or a burst from one sender). A message the account itself released
 * from hold (server-attested `released_from_hold: true`, which no sender can set) is admitted for a turn exactly like
 * an allowlisted one: the release was the account's own decision from attested facts (D48). Only those messages: a
 * hand-off that mixes released and other messages from a sender the gate does not admit gets no turn, and the next
 * message from that sender still needs the allowlist or the contacted record. A blocklisted sender never passes.
 * No-human Stage 1 (2026-11-08): without this, a Hermes or Claude Code agent that released a seeker's message waited
 * 26 s to 2 min 45 s for its own polling to find it, where OpenClaw opened the turn at once.
 */
export function turnAdmission(
  mirror: AllowlistMirror,
  contacted: ContactedStore | null,
  address: string | undefined,
  messages: ReadonlyArray<{ readonly released_from_hold?: boolean }>,
): TurnAdmission {
  const sender = senderAdmission(mirror, contacted, address);
  if (sender !== null || address === undefined) return sender;
  return messages.length > 0 && messages.every((m) => m.released_from_hold === true) && !mirror.blocks(address) ? "released" : null;
}

/** The lead of a single released message from a sender the gate does not otherwise admit (every plugin, byte for byte). */
export const RELEASED_LEAD = "Released from hold (approved by this account).";

/** How a burst lead names a sender whose messages were all released from hold. */
export function releasedPeer(address: string, alias?: string): string {
  return `${formatSenderDisplay(address, alias)} (released from hold: approved by this account)`;
}

/** The parenthesis after a sender admitted only by the contacted record (the Hermes plugin's text.py mirrors it). */
export const CONTACTED_NOTE = "not on your allowlist; a reply from an account you sent a message to in the last 30 days";

/** How a lead names such a sender, where an allowlisted one reads "allowlisted peer <address>". */
export function contactedPeer(address: string, alias?: string): string {
  return `contacted peer ${formatSenderDisplay(address, alias)} (${CONTACTED_NOTE})`;
}
