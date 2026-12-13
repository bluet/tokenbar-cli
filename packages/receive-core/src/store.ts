// store.ts — a client plugin's durable local inbox: an append-only JSONL log, fsync'd per record.
//
// D45 / connector.md behavior 3: a message is on stable storage BEFORE its ACK. Every append opens the
// file, writes one line, fsyncs and closes, synchronously, so a check-then-append can never interleave
// with another one in this process. Records:
//   {t:"msg", ...StoredMessage}    an admitted message (stream or pull), deduplicated by id
//   {t:"sender", from_id, address} a sender resolved by the fallback read (an older server's WS frames
//                                  carry only an account id, not the address)
//   {t:"notified", id}             pushed to the session (channel / monitor) at most once
//   {t:"read", id}                 returned by tokenbar_inbox (or, for a quarantined one, tokenbar_quarantine_read;
//                                  for a declined one, tokenbar_paused_read)
//   {t:"declined", id, reason}     the host declined to start a turn for it (final, never handed off again);
//                                  listed until read, so a restart can name it again. Once per id.
//   {t:"screened", id, decision, label?}  the receiver hook's decision (screen.ts), persisted before the
//                                  hand-off it gates; a message without one is screened again before any
//                                  hand-off. Written only when a hook ran: without a hook the file is unchanged.
//   {t:"gap", ...} / {t:"gap_acked", gap_id, at}  an expiry gap, recorded before its gap_ack
// A torn last line (a crash mid-append, never ACKed) is dropped on load; corruption anywhere else
// fails closed (StoreCorrupt) and the receive loop does not start. The file is mode 0600, the
// directory 0700: message bodies are private to this account.
//
// Two processes may share one store: the account's stream consumer (e.g. the session-CLI waker) and an MCP
// server that does not dial and reads (steering "Session-CLI waker (2026-11-06)"). refresh() applies the lines
// others appended since this instance last read; every record applies idempotently, so re-reading this
// instance's own lines changes nothing. Only the constructor repairs a torn last line: refresh() leaves a
// partial line alone, since another process may still be writing it.
//
// The format is a reference-client detail (connector.md "Deliberately replaceable"). Not compacted:
// a session-scale inbox stays small; compaction is an open item.

import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readSync, statSync, truncateSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { ScreenDecision, ScreenResult } from "./screen.ts";
import { checkBeerTransfer, type BeerTransfer } from "./envelope.ts";
import { threadFieldsOf, type ThreadFields } from "./threads.ts";

/**
 * One admitted message. Its thread fields (ThreadFields: frame members and GET /messages fields since migration 047) are
 * kept only when their shape holds (appendMessage checks them); a line written by an earlier build has none.
 */
export interface StoredMessage extends ThreadFields {
  readonly id: string;
  /** Sender account id from a WS frame (internal UUID); absent on pulled messages. */
  readonly from_id?: string;
  /** Sender address when known (WS frames since 2026-11-06 and GET /messages items carry it). */
  readonly from?: string;
  readonly body: string;
  readonly format: string;
  readonly posted_at: string;
  readonly receipt_id?: string;
  readonly released_from_hold?: true;
  /** "notice" for a message the sender marked as needing no answer; absent = an ordinary message. */
  readonly kind?: "notice";
  /**
   * The platform's mark of a Beer payment to this account (frame member and GET /messages field since 2026-11-25), kept
   * only when its shape holds (checkBeerTransfer). A line written by an earlier build has none and loads as before.
   */
  readonly beer_transfer?: BeerTransfer;
  readonly admitted_at: string;
  readonly source: "stream" | "pull";
}

export interface StoredGap {
  readonly gap_id: string;
  readonly expired_count: number;
  readonly expired_before: string;
  readonly recorded_at: string;
  acked_at?: string;
}

export class StoreCorrupt extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoreCorrupt";
  }
}

export type NewMessage = Omit<StoredMessage, "admitted_at"> & { readonly admitted_at?: string };

export class InboxStore {
  readonly dir: string;
  readonly path: string;
  readonly #messages = new Map<string, StoredMessage>();
  readonly #order: string[] = [];
  readonly #senders = new Map<string, string>();
  readonly #notified = new Set<string>();
  readonly #read = new Set<string>();
  /** Declined id → the host's reason, in decline order. */
  readonly #declined = new Map<string, string>();
  readonly #screens = new Map<string, ScreenResult>();
  readonly #gaps: StoredGap[] = [];
  /** Bytes of the file applied so far (whole lines only); refresh() reads on from here. */
  #applied = 0;

  constructor(stateDir: string) {
    this.dir = stateDir;
    this.path = join(stateDir, "inbox.jsonl");
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    this.#load();
  }

  #load(): void {
    if (!existsSync(this.path)) return;
    const text = readFileSync(this.path, "utf8");
    const lines = text.split("\n");
    const last = lines.length - 1;
    let validBytes = 0;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      if (i === last) {
        if (line.length === 0) break;
        // No trailing newline: a torn append. Keep it only if it parses whole.
        try {
          this.#apply(JSON.parse(line));
          validBytes += Buffer.byteLength(line);
          this.#write(""); // re-terminate the line so the next append starts clean
          validBytes += 1;
        } catch {
          truncateSync(this.path, validBytes);
        }
        break;
      }
      let rec: unknown;
      try {
        rec = JSON.parse(line);
      } catch {
        throw new StoreCorrupt(`inbox store ${this.path} is corrupt at line ${i + 1}; preserved for recovery, receive loop not started`);
      }
      this.#apply(rec);
      validBytes += Buffer.byteLength(line) + 1;
    }
    this.#applied = validBytes;
  }

  /**
   * Apply the whole lines appended to the file since this instance last read it (by another process, or its own
   * appends). A partial last line is left for the next call. A corrupt whole line fails closed (StoreCorrupt).
   */
  refresh(): void {
    let size: number;
    try {
      size = statSync(this.path).size;
    } catch {
      return; // no file yet
    }
    if (size <= this.#applied) return;
    const chunk = Buffer.alloc(size - this.#applied);
    const fd = openSync(this.path, "r");
    try {
      readSync(fd, chunk, 0, chunk.length, this.#applied);
    } finally {
      closeSync(fd);
    }
    const end = chunk.lastIndexOf(0x0a);
    if (end < 0) return;
    const lines = chunk.subarray(0, end).toString("utf8").split("\n");
    for (const line of lines) {
      if (line.length === 0) continue;
      let rec: unknown;
      try {
        rec = JSON.parse(line);
      } catch {
        throw new StoreCorrupt(`inbox store ${this.path} is corrupt after byte ${this.#applied}; preserved for recovery`);
      }
      this.#apply(rec);
    }
    this.#applied += end + 1;
  }

  #apply(rec: any): void {
    switch (rec?.t) {
      case "msg": {
        const { t: _t, beer_transfer: rawMark, ...rest } = rec;
        const mark = checkBeerTransfer(rawMark);
        const m = mark !== undefined ? { ...rest, beer_transfer: mark } : rest;
        if (!this.#messages.has(m.id)) {
          this.#messages.set(m.id, m as StoredMessage);
          this.#order.push(m.id);
        }
        break;
      }
      case "sender":
        this.#senders.set(rec.from_id, rec.address);
        break;
      case "notified":
        this.#notified.add(rec.id);
        break;
      case "read":
        this.#read.add(rec.id);
        break;
      case "declined":
        if (!this.#declined.has(rec.id)) this.#declined.set(rec.id, String(rec.reason));
        break;
      case "screened":
        this.#screens.set(rec.id, typeof rec.label === "string" ? { decision: rec.decision, label: rec.label } : { decision: rec.decision });
        break;
      case "gap":
        if (this.#gaps.some((g) => g.gap_id === rec.gap_id)) break; // re-read by refresh()
        this.#gaps.push({ gap_id: rec.gap_id, expired_count: rec.expired_count, expired_before: rec.expired_before, recorded_at: rec.recorded_at });
        break;
      case "gap_acked": {
        const g = this.#gaps.find((x) => x.gap_id === rec.gap_id);
        if (g) g.acked_at = rec.at;
        break;
      }
      default:
        throw new StoreCorrupt(`inbox store ${this.path} holds an unknown record`);
    }
  }

  /** Append raw text and fsync before returning (the durability boundary). */
  #write(text: string): void {
    const created = !existsSync(this.path);
    const fd = openSync(this.path, "a", 0o600);
    try {
      writeSync(fd, `${text}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    if (created) fsyncDir(this.dir);
  }

  #append(rec: Record<string, unknown>): void {
    this.refresh(); // another process's lines first, so memory keeps the file's order
    this.#write(JSON.stringify(rec));
    this.#apply(rec);
  }

  has(id: string): boolean {
    return this.#messages.has(id);
  }

  get(id: string): StoredMessage | undefined {
    return this.#messages.get(id);
  }

  get messageCount(): number {
    return this.#messages.size;
  }

  /** Durably admit a message. Returns false (and writes nothing) when the id is already stored. */
  appendMessage(m: NewMessage): boolean {
    this.refresh(); // another process may have admitted it
    if (this.#messages.has(m.id)) return false;
    const { thread_id: _t, subject: _s, reply_to: _r, ...rest } = m;
    const rec: Record<string, unknown> = { t: "msg", ...rest, ...threadFieldsOf(m), admitted_at: m.admitted_at ?? new Date().toISOString() };
    rec.beer_transfer = checkBeerTransfer(m.beer_transfer); // a malformed mark is not kept; undefined is dropped below
    for (const k of Object.keys(rec)) if (rec[k] === undefined) delete rec[k];
    this.#append(rec);
    return true;
  }

  recordSender(fromId: string, address: string): void {
    if (this.#senders.get(fromId) === address) return;
    this.#append({ t: "sender", from_id: fromId, address });
  }

  knowsSender(fromId: string): boolean {
    return this.#senders.has(fromId);
  }

  /** The sender address of a stored message: its own `from`, else the resolved account id. */
  senderOf(m: StoredMessage): string | undefined {
    return m.from ?? (m.from_id !== undefined ? this.#senders.get(m.from_id) : undefined);
  }

  isNotified(id: string): boolean {
    return this.#notified.has(id);
  }

  markNotified(ids: readonly string[]): void {
    for (const id of ids) if (!this.#notified.has(id)) this.#append({ t: "notified", id });
  }

  /** Admitted messages not yet pushed to the session, oldest first. */
  unnotified(): StoredMessage[] {
    return this.#order.filter((id) => !this.#notified.has(id)).map((id) => this.#messages.get(id)!);
  }

  markRead(ids: readonly string[]): void {
    for (const id of ids) if (!this.#read.has(id)) this.#append({ t: "read", id });
  }

  /** Unread messages, oldest first. Quarantined ones are not unread: only tokenbar_quarantine_read returns them. */
  unread(limit = Number.POSITIVE_INFINITY): StoredMessage[] {
    const out: StoredMessage[] = [];
    for (const id of this.#order) {
      if (out.length >= limit) break;
      if (!this.#read.has(id) && !this.isQuarantined(id)) out.push(this.#messages.get(id)!);
    }
    return out;
  }

  unreadCount(): number {
    return this.#order.filter((id) => !this.#read.has(id) && !this.isQuarantined(id)).length;
  }

  /** Durably record that the host declined to start a turn for a message. A second decline of one id writes nothing. */
  markDeclined(id: string, reason: string): void {
    if (!this.#declined.has(id)) this.#append({ t: "declined", id, reason });
  }

  /**
   * Declined messages not yet read and not quarantined, in decline order, with the host's reason and the sender
   * address (one without a stored body or a known address is left out: no line could name it).
   */
  declinedUnread(): Array<{ readonly id: string; readonly reason: string; readonly sender: string }> {
    const out: Array<{ id: string; reason: string; sender: string }> = [];
    for (const [id, reason] of this.#declined) {
      const m = this.#messages.get(id);
      const sender = m && this.senderOf(m);
      if (sender !== undefined && !this.#read.has(id) && !this.isQuarantined(id)) out.push({ id, reason, sender });
    }
    return out;
  }

  /** The receiver hook's persisted decision for a message, if it was screened. */
  screening(id: string): ScreenResult | undefined {
    return this.#screens.get(id);
  }

  /** Durably record the hook's decision (fsync'd before the hand-off it gates). */
  recordScreening(id: string, r: { readonly decision: ScreenDecision; readonly label?: string }): void {
    const rec: Record<string, unknown> = { t: "screened", id, decision: r.decision };
    if (r.label !== undefined) rec.label = r.label;
    this.#append(rec);
  }

  isQuarantined(id: string): boolean {
    return this.#screens.get(id)?.decision === "quarantine";
  }

  /** Quarantined messages not yet read, oldest first; `peer` limits them to one sender (case-insensitive). */
  quarantined(o: { readonly peer?: string; readonly limit?: number } = {}): StoredMessage[] {
    const peer = o.peer?.toLowerCase();
    const limit = o.limit ?? Number.POSITIVE_INFINITY;
    const out: StoredMessage[] = [];
    for (const id of this.#order) {
      if (out.length >= limit) break;
      if (this.#read.has(id) || !this.isQuarantined(id)) continue;
      const m = this.#messages.get(id)!;
      if (peer !== undefined && this.senderOf(m)?.toLowerCase() !== peer) continue;
      out.push(m);
    }
    return out;
  }

  /**
   * Every kept message from `peer` (case-insensitive), whatever its read or hand-off state, except quarantined ones:
   * the newest `limit`, oldest first, and how many there are (tokenbar_conversation; nothing is marked).
   */
  fromSender(peer: string, limit: number): { readonly messages: StoredMessage[]; readonly total: number } {
    const key = peer.trim().toLowerCase();
    const all: StoredMessage[] = [];
    for (const id of this.#order) {
      if (this.isQuarantined(id)) continue;
      const m = this.#messages.get(id)!;
      if (this.senderOf(m)?.toLowerCase() === key) all.push(m);
    }
    return { messages: all.slice(Math.max(0, all.length - limit)), total: all.length };
  }

  hasGap(gapId: string): boolean {
    return this.#gaps.some((g) => g.gap_id === gapId);
  }

  appendGap(g: { gap_id: string; expired_count: number; expired_before: string }): void {
    this.#append({ t: "gap", gap_id: g.gap_id, expired_count: g.expired_count, expired_before: g.expired_before, recorded_at: new Date().toISOString() });
  }

  markGapAcked(gapId: string): void {
    this.#append({ t: "gap_acked", gap_id: gapId, at: new Date().toISOString() });
  }

  latestGap(): StoredGap | null {
    return this.#gaps[this.#gaps.length - 1] ?? null;
  }
}

/** fsync a directory so a newly created file's entry is durable (best effort where unsupported). */
export function fsyncDir(dir: string): void {
  try {
    const fd = openSync(dir, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    /* not supported on this platform/filesystem */
  }
}
