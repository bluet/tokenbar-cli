// store.ts — a client plugin's durable local inbox: an append-only JSONL log, fsync'd per record.
//
// D45 / connector.md behavior 3: a message is on stable storage BEFORE its ACK. Every append takes the log's write lock,
// opens the file, writes the whole line, fsyncs and closes, synchronously. Records:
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
// A torn last line (a crash mid-append, never ACKed) is repaired on load; corruption anywhere else fails closed
// (StoreCorrupt) and the receive loop does not start. The file is mode 0600, the directory 0700: message bodies are
// private to this account.
//
// Two processes may share one store: the account's stream consumer (e.g. the session-CLI waker) and an MCP server that
// does not dial and reads (steering "Session-CLI waker (2026-11-06)"), and the Hermes plugin's receive.py InboxStore
// on the same file. refresh() applies the lines others appended since this instance last read; every record applies
// idempotently, so re-reading this instance's own lines changes nothing.
//
// One write lock per log serializes every mutation: an append, the torn-line repair on load and a compaction. It is
// held in two layers, the same in receive.py: a per-path guard in this isolate, then the lock file `<log>.lock`
// (O_CREAT|O_EXCL|O_NOFOLLOW, 0600) holding {pid, token, at}. A contended append waits (at most 5 s, then fails before
// any ACK); a contended compaction steps aside ("busy"). A lock is stale when: another pid is not alive, an unreadable
// lock is older than a minute, a lock naming this pid whose token is not active here is older than a minute (heals
// PID-1 container restarts), or any lock whose token is not active here is older than 10 minutes (heals OS PID reuse).
// Takeover is serialized by `<log>.lock.reap` (O_CREAT|O_EXCL|O_NOFOLLOW): under `.reap`, the lock is re-read, and only
// if still stale is a new live lock atomically renamed onto `<log>.lock` (so a live lock is never moved aside and the
// lock path is never absent). Both `#replace` and `#append` also fence on the lock token before committing. State dirs
// must not be shared across Linux PID namespaces. The lock is released only by the holder of its token.
//
// Compaction (compact(), or autoCompact after a clean refresh()) holds the write lock, reads the log from byte 0,
// builds the kept set from what is on disk, writes it to a same-directory temp file (O_EXCL|O_NOFOLLOW, 0600, fsync)
// and renames it over the log, then fsyncs the directory. No append can run meanwhile, so the new log is complete
// before the rename and nothing has to be copied over afterwards. Kept unconditionally: every message not yet both
// handed off and read (unread, quarantined-unread, declined-unread, unscreened, un-notified), its screen decision,
// declined reason and markers; every unacked gap and the latest gap; every sender resolution. Of the handled messages
// (notified and read), the newest `keepHandled` (default 200) and any admitted within `keepHandledForMs` (default 24 h)
// are kept, so a redelivered id still deduplicates. A marker whose message is not kept is dropped. A corrupt log is
// never compacted (StoreCorrupt). refresh() reloads from byte 0 when the log was replaced (another dev:ino), shrank, or
// the up-to-64 bytes before its applied offset changed (a reused inode with the same size and a different prefix).
//
// The format is a reference-client detail (connector.md "Deliberately replaceable").

import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  ftruncateSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { ScreenDecision, ScreenResult } from "./screen.ts";
import { checkFromAlias } from "./aliases.ts";
import { checkBeerTransfer, type BeerTransfer } from "./envelope.ts";
import { threadFieldsOf, type ThreadFields } from "./threads.ts";

/**
 * One admitted message. Its thread fields (ThreadFields: frame members and GET /messages fields since migration 047) are
 * kept only when their shape holds (appendMessage checks them); a line written by an earlier build has none.
 */
export interface StoredMessage extends ThreadFields {
  readonly id: string;
  readonly inbox_seq?: number;
  /** Sender account id from a v1 WS frame (internal UUID); absent on v2 frames and pulled messages. */
  readonly from_id?: string;
  /** Canonical sender address when known (WS frames and GET /messages items carry it). */
  readonly from?: string;
  /** Optional active personal alias used by the sender (display only; routing and allowlists always key on `from`). */
  readonly from_alias?: string;
  readonly body: string;
  readonly format: string;
  readonly posted_at: string;
  readonly posted_epoch?: number;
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

/** What compaction keeps beyond the records it always keeps (see the file header). */
export interface CompactOptions {
  /** Handled (notified and read) messages kept by count, the newest ones. Default 200. */
  readonly keepHandled?: number;
  /** A handled message admitted less than this many ms ago is kept whatever the count. Default 24 h. */
  readonly keepHandledForMs?: number;
  /** Rewrite even when no line would be dropped. */
  readonly force?: boolean;
  /** The clock (ms since the epoch) the age test uses. Default Date.now(). */
  readonly now?: number;
  /** @internal test seam: runs after the temp file is written and fsync'd, before the rename (a crash there). */
  readonly beforeRename?: () => void;
  /** @internal test seam: runs after the rename, before this instance reloads the new log (a crash there). */
  readonly afterRename?: () => void;
}

export interface CompactResult {
  readonly compacted: boolean;
  /** Why nothing was rewritten: no log yet, nothing to drop, or another writer holds the log's write lock. */
  readonly reason?: "no_file" | "clean" | "busy";
  readonly bytesBefore: number;
  readonly bytesAfter: number;
  readonly linesBefore: number;
  readonly linesAfter: number;
  readonly droppedMessages: number;
}

/** Automatic compaction, tried at the end of a refresh() that applied cleanly. */
export interface AutoCompactOptions extends Pick<CompactOptions, "keepHandled" | "keepHandledForMs"> {
  /** Compact when the log is at least this many bytes and some line can go. Default 256 KiB. */
  readonly maxBytes?: number;
  /** Compact when at least this many lines can go. Default 500. */
  readonly maxRedundant?: number;
}

export interface InboxStoreOptions {
  /** Off unless given; the stream consumers pass autoCompactFrom(...) (on by default there). */
  readonly autoCompact?: false | AutoCompactOptions;
}

export const DEFAULT_KEEP_HANDLED = 200;
export const DEFAULT_KEEP_HOURS = 24;
export const DEFAULT_KEEP_HANDLED_FOR_MS = DEFAULT_KEEP_HOURS * 60 * 60 * 1000;
export const DEFAULT_AUTO_COMPACT_BYTES = 256 * 1024;
export const DEFAULT_AUTO_COMPACT_REDUNDANT = 500;
/** An unreadable lock younger than this may still be mid-write by its holder. */
export const COMPACT_LOCK_GRACE_MS = 60_000;
/** Absolute upper bound for any lock whose token is not active here (heals OS PID reuse across crashes). */
export const LOCK_MAX_AGE_MS = 600_000;
/** How long an append or the load repair waits for the write lock before it fails (before any ACK). */
export const WRITE_LOCK_WAIT_MS = 5_000;
/** The tail digest refresh() compares: up to this many bytes immediately before the applied offset. */
const TAIL_BYTES = 64;
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const DECIMAL_NUM_RE = /^\d+(?:\.\d+)?$/;
const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true });

/**
 * The inbox auto-compaction setting as the consumers read it (env TOKENBAR_INBOX_COMPACT / _KEEP_HANDLED / _KEEP_HOURS,
 * OpenClaw `inboxCompact`). Fail-safe: `enabled` is off only for false, 0, "0", "false", "off" or "no"; anything else
 * (unset, a typo) keeps it on. `keepHandled` is an integer >= 0, `keepHours` a finite number >= 0; any other value
 * means the default (200, 24).
 */
export function autoCompactFrom(raw: { readonly enabled?: unknown; readonly keepHandled?: unknown; readonly keepHours?: unknown } = {}): false | AutoCompactOptions {
  if (compactDisabled(raw.enabled)) return false;
  const n = numberOf(raw.keepHandled);
  const keepHandled = n !== undefined && Number.isSafeInteger(n) && n >= 0 ? n : DEFAULT_KEEP_HANDLED;
  const h = numberOf(raw.keepHours);
  const keepHours = h !== undefined && Number.isFinite(h) && h >= 0 ? h : DEFAULT_KEEP_HOURS;
  return { keepHandled, keepHandledForMs: keepHours * 60 * 60 * 1000 };
}

function compactDisabled(v: unknown): boolean {
  if (v === false || v === 0) return true;
  return typeof v === "string" && ["0", "false", "off", "no"].includes(v.trim().toLowerCase());
}

function numberOf(v: unknown): number | undefined {
  if (typeof v === "number") return v;
  if (typeof v === "string") {
    const s = v.trim();
    if (s.length > 0 && DECIMAL_NUM_RE.test(s)) return Number(s);
  }
  return undefined;
}

interface State {
  readonly messages: Map<string, StoredMessage>;
  readonly order: string[];
  readonly senders: Map<string, string>;
  readonly notified: Set<string>;
  readonly read: Set<string>;
  /** Declined id → the host's reason, in decline order. */
  readonly declined: Map<string, string>;
  readonly screens: Map<string, ScreenResult>;
  readonly gaps: StoredGap[];
  /** gap_acked times whose gap line has not been applied yet (applied when it is). */
  readonly pendingAcks: Map<string, string>;
  /** Highest seen `held_pending_seq` (migration 051), persisted so reconnects/restarts never spam reminders. */
  lastSeenHeldSeq: number;
}

function emptyState(): State {
  return { messages: new Map(), order: [], senders: new Map(), notified: new Set(), read: new Set(), declined: new Map(), screens: new Map(), gaps: [], pendingAcks: new Map(), lastSeenHeldSeq: 0 };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function errCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code;
}

// ── the write lock ───────────────────────────────────────────────────────────────────────────────────────────────

/** Logs whose write lock this isolate holds (a re-entrant attempt is refused, never deadlocked or shared). */
const heldHere = new Set<string>();
const activeTokens = new Set<string>();
const sleeper = new Int32Array(new SharedArrayBuffer(4));
let writeLockWaitMs = WRITE_LOCK_WAIT_MS;
let reapHook: (() => void) | undefined;

/** @internal test seams: the append lock wait, and a hook run in a takeover just before the stale lock is renamed. */
export const _testing = {
  setWriteLockWaitMs(ms: number): void {
    writeLockWaitMs = ms;
  },
  setReapHook(fn: (() => void) | undefined): void {
    reapHook = fn;
  },
};

function sleepMs(ms: number): void {
  Atomics.wait(sleeper, 0, 0, ms);
}

interface HeldLock {
  readonly key: string;
  readonly lockPath: string;
  readonly token: string;
}

interface LockInfo {
  readonly raw: Buffer;
  readonly ino: bigint;
  readonly dev: bigint;
  readonly mtimeMs: number;
  readonly pid: number | null;
  readonly token: string | null;
}

function readLock(path: string): LockInfo | null {
  let fd: number;
  try {
    fd = openSync(path, fsConstants.O_RDONLY | O_NOFOLLOW);
  } catch (err) {
    if (errCode(err) === "ENOENT") return null;
    throw err;
  }
  try {
    const st = fstatSync(fd, { bigint: true });
    const raw = readAt(fd, Buffer.alloc(Math.min(4096, Number(st.size))), 0);
    let pid: number | null = null;
    let token: string | null = null;
    try {
      const v = JSON.parse(raw.toString("utf8")) as { pid?: unknown; token?: unknown };
      if (typeof v.pid === "number" && Number.isSafeInteger(v.pid) && v.pid > 0) pid = v.pid;
      if (typeof v.token === "string" && v.token.length > 0) token = v.token;
    } catch {
      /* unreadable: maybe mid-write */
    }
    return { raw, ino: st.ino, dev: st.dev, mtimeMs: Number(st.mtimeMs), pid, token };
  } finally {
    closeSync(fd);
  }
}

/**
 * Whether a lock's holder is gone (see the file header): another pid that is not alive, an unreadable lock older than
 * COMPACT_LOCK_GRACE_MS, a lock naming this pid whose token is not active here and is older than COMPACT_LOCK_GRACE_MS
 * (heals PID-1 container restarts), or any lock whose token is not active here and is older than LOCK_MAX_AGE_MS
 * (heals OS PID reuse after a crash).
 */
function lockIsStale(l: LockInfo): boolean {
  const age = Date.now() - l.mtimeMs;
  if (l.pid !== null && l.token !== null) {
    if (activeTokens.has(l.token)) return false;
    if (l.pid !== process.pid) return !alive(l.pid) || age >= LOCK_MAX_AGE_MS;
    return age >= COMPACT_LOCK_GRACE_MS;
  }
  return age >= COMPACT_LOCK_GRACE_MS;
}

function writeLockPayload(fd: number, token: string): void {
  writeAll(fd, Buffer.from(JSON.stringify({ pid: process.pid, token, at: new Date().toISOString() })));
}

function stillHolds(h: HeldLock): boolean {
  try {
    const cur = readLock(h.lockPath);
    return cur !== null && cur.token === h.token;
  } catch {
    return false;
  }
}

/**
 * Serialize stale-lock takeover under `<log>.lock.reap`: re-read `<log>.lock` under the reaper lock, and only if still
 * stale atomically rename a fresh live lock onto `<log>.lock`. A live lock is never moved aside and `<log>.lock` is
 * never absent. Returns "acquired" when this caller now owns `<log>.lock` with `token`, "retry" when the lock vanished
 * or a stale `.reap` was cleared so an immediate O_EXCL attempt makes sense, or "busy" when a live holder owns it.
 */
function takeoverStale(lockPath: string, token: string): "acquired" | "retry" | "busy" {
  const seen = readLock(lockPath);
  if (seen === null) return "retry";
  if (!lockIsStale(seen)) return "busy";
  reapHook?.();
  const reapPath = `${lockPath}.reap`;
  const reapToken = randomBytes(16).toString("hex");
  let rfd: number;
  try {
    rfd = openSync(reapPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | O_NOFOLLOW, 0o600);
  } catch (err) {
    if (errCode(err) !== "EEXIST") return "busy";
    try {
      const r = readLock(reapPath);
      if (r !== null && lockIsStale(r)) {
        unlinkSync(reapPath);
        return "retry";
      }
    } catch {
      /* gone or contended */
    }
    return "busy";
  }
  try {
    try {
      writeLockPayload(rfd, reapToken);
    } catch (err) {
      closeSync(rfd);
      rmSync(reapPath, { force: true });
      throw err;
    }
    closeSync(rfd);
    const again = readLock(lockPath);
    if (again === null) return "retry";
    if (!lockIsStale(again)) return "busy";
    const nextPath = `${lockPath}.new.${process.pid}.${randomBytes(8).toString("hex")}`;
    const nfd = openSync(nextPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | O_NOFOLLOW, 0o600);
    try {
      writeLockPayload(nfd, token);
    } catch (err) {
      closeSync(nfd);
      rmSync(nextPath, { force: true });
      throw err;
    }
    closeSync(nfd);
    const reapNow = readLock(reapPath);
    if (reapNow === null || reapNow.token !== reapToken) {
      rmSync(nextPath, { force: true });
      return "busy";
    }
    activeTokens.add(token);
    try {
      renameSync(nextPath, lockPath);
    } catch (err) {
      activeTokens.delete(token);
      rmSync(nextPath, { force: true });
      throw err;
    }
    return "acquired";
  } finally {
    try {
      const cur = readLock(reapPath);
      if (cur !== null && cur.token === reapToken) unlinkSync(reapPath);
    } catch {
      /* gone */
    }
  }
}

function writeAll(fd: number, buf: Buffer): void {
  let off = 0;
  while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
}

/** Acquire the log's write lock, waiting up to `waitMs`; null when another holder keeps it (or this isolate holds it). */
function acquireWriteLock(key: string, logPath: string, waitMs: number): HeldLock | null {
  if (heldHere.has(key)) return null;
  heldHere.add(key);
  const lockPath = `${logPath}.lock`;
  const token = randomBytes(16).toString("hex");
  const deadline = Date.now() + waitMs;
  let immediateRetries = 0;
  try {
    for (;;) {
      let fd: number;
      try {
        fd = openSync(lockPath, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | O_NOFOLLOW, 0o600);
      } catch (err) {
        if (errCode(err) !== "EEXIST") throw err;
        const outcome = takeoverStale(lockPath, token);
        if (outcome === "acquired") return { key, lockPath, token };
        if (outcome === "retry" && immediateRetries < 3) {
          immediateRetries += 1;
          continue;
        }
        if (Date.now() >= deadline) {
          heldHere.delete(key);
          return null;
        }
        sleepMs(5 + Math.floor(Math.random() * 21));
        continue;
      }
      try {
        writeLockPayload(fd, token);
      } catch (err) {
        closeSync(fd);
        rmSync(lockPath, { force: true });
        throw err;
      }
      closeSync(fd);
      activeTokens.add(token);
      return { key, lockPath, token };
    }
  } catch (err) {
    heldHere.delete(key);
    throw err;
  }
}

function releaseWriteLock(h: HeldLock): void {
  try {
    const l = readLock(h.lockPath);
    if (l !== null && l.token === h.token) unlinkSync(h.lockPath);
  } catch {
    /* gone */
  } finally {
    activeTokens.delete(h.token);
    heldHere.delete(h.key);
  }
}

/** Raised when an append cannot take the write lock in time: the record is not stored (and so not ACKed). */
export class StoreBusy extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StoreBusy";
  }
}

interface Parsed {
  readonly state: State;
  readonly lines: number;
  /** Bytes of whole lines (the offset just after the last newline). */
  readonly end: number;
}

export class InboxStore {
  readonly dir: string;
  readonly path: string;
  readonly #lockKey: string;
  #s: State = emptyState();
  /** Bytes of the file applied so far (whole lines only); refresh() reads on from here. */
  #applied = 0;
  /** Whole non-empty lines applied from the file (the compaction measure). */
  #lines = 0;
  /** Identity (dev:ino, from a bigint fstat) of the file #applied counts bytes of. */
  #fileId: string | undefined;
  /** Up to TAIL_BYTES bytes of the file immediately before #applied: another prefix means another file. */
  #tail: Buffer = Buffer.alloc(0);
  readonly #auto: Required<AutoCompactOptions> | null;
  #autoNextBytes = 0;
  #autoNextLines = 0;

  constructor(stateDir: string, opts: InboxStoreOptions = {}) {
    this.dir = stateDir;
    this.path = join(stateDir, "inbox.jsonl");
    const a = opts.autoCompact;
    this.#auto =
      a !== undefined && a !== false && a !== null
        ? {
            maxBytes: a.maxBytes ?? DEFAULT_AUTO_COMPACT_BYTES,
            maxRedundant: a.maxRedundant ?? DEFAULT_AUTO_COMPACT_REDUNDANT,
            keepHandled: a.keepHandled ?? DEFAULT_KEEP_HANDLED,
            keepHandledForMs: a.keepHandledForMs ?? DEFAULT_KEEP_HANDLED_FOR_MS,
          }
        : null;
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    let key: string;
    try {
      key = join(realpathSync(dirname(this.path)), basename(this.path));
    } catch {
      key = resolve(this.path);
    }
    this.#lockKey = key;
    this.#load();
  }

  /** Whether automatic compaction is on for this instance. */
  get autoCompacting(): boolean {
    return this.#auto !== null;
  }

  #load(): void {
    let fd: number;
    try {
      fd = openSync(this.path, fsConstants.O_RDONLY | O_NOFOLLOW);
    } catch (err) {
      if (errCode(err) === "ENOENT") return;
      throw err;
    }
    let torn = false;
    try {
      const size = Number(fstatSync(fd, { bigint: true }).size);
      if (size > 0) torn = readAt(fd, Buffer.alloc(1), size - 1)[0] !== 0x0a;
      if (!torn) this.#sync(fd);
    } finally {
      closeSync(fd);
    }
    if (!torn) return;
    // A torn last line (a crash mid-append): repaired under the write lock, on the locked file itself.
    const held = acquireWriteLock(this.#lockKey, this.path, writeLockWaitMs);
    if (held === null) {
      // Another writer holds the log: apply its whole lines and leave the last one to it (never truncated unlocked).
      let ro: number;
      try {
        ro = openSync(this.path, fsConstants.O_RDONLY | O_NOFOLLOW);
      } catch (err) {
        if (errCode(err) === "ENOENT") return;
        throw err;
      }
      try {
        this.#sync(ro);
      } finally {
        closeSync(ro);
      }
      return;
    }
    try {
      let rw: number;
      try {
        rw = openSync(this.path, fsConstants.O_RDWR | fsConstants.O_APPEND | O_NOFOLLOW);
      } catch (err) {
        if (errCode(err) === "ENOENT") return;
        throw err;
      }
      try {
        this.#repairTail(rw);
        this.#sync(rw);
      } finally {
        closeSync(rw);
      }
    } finally {
      releaseWriteLock(held);
    }
  }

  /**
   * On the locked fd: when the file does not end with a newline, keep the last line if it parses whole (terminate it),
   * else cut it off (ftruncate on this fd), then fsync. Only a writer that died mid-line leaves one under the lock.
   */
  #repairTail(fd: number): void {
    const size = Number(fstatSync(fd, { bigint: true }).size);
    if (size === 0 || readAt(fd, Buffer.alloc(1), size - 1)[0] === 0x0a) return;
    let clean = 0;
    const chunk = 64 * 1024;
    for (let hi = size; hi > 0; ) {
      const lo = Math.max(0, hi - chunk);
      const b = readAt(fd, Buffer.alloc(hi - lo), lo);
      const i = b.lastIndexOf(0x0a);
      if (i >= 0) {
        clean = lo + i + 1;
        break;
      }
      hi = lo;
    }
    const fragment = readAt(fd, Buffer.alloc(size - clean), clean);
    let whole = false;
    try {
      JSON.parse(UTF8_FATAL.decode(fragment));
      whole = true;
    } catch {
      whole = false;
    }
    if (whole) writeAll(fd, Buffer.from("\n"));
    else ftruncateSync(fd, clean);
    fsyncSync(fd);
  }

  /**
   * Apply the whole lines appended to the file since this instance last read it (by another process, or its own
   * appends). A partial last line is left for the next call. A corrupt whole line fails closed (StoreCorrupt).
   * A log replaced by a compaction (another dev:ino), shrunk below what was applied, or whose bytes before the applied
   * offset changed is reloaded from byte 0.
   */
  refresh(): void {
    let fd: number;
    try {
      fd = openSync(this.path, fsConstants.O_RDONLY | O_NOFOLLOW);
    } catch (err) {
      if (errCode(err) === "ENOENT") return; // no file yet
      throw err;
    }
    try {
      this.#sync(fd);
    } finally {
      closeSync(fd);
    }
    this.#maybeAutoCompact();
  }

  /** Bring this instance up to the whole lines of the open file `fd` (refresh() without auto compaction). */
  #sync(fd: number, fromZero = false): void {
    const st = fstatSync(fd, { bigint: true });
    const id = `${st.dev}:${st.ino}`;
    const size = Number(st.size);
    let replaced = fromZero || (this.#fileId !== undefined && id !== this.#fileId) || size < this.#applied;
    if (!replaced && this.#applied > 0) {
      const n = Math.min(TAIL_BYTES, this.#applied);
      replaced = !readAt(fd, Buffer.alloc(n), this.#applied - n).equals(this.#tail);
    }
    if (replaced) {
      const p = this.#parse(readAt(fd, Buffer.alloc(size), 0), "after it was replaced");
      this.#s = p.state;
      this.#lines = p.lines;
      this.#applied = p.end;
      this.#autoNextBytes = 0;
      this.#autoNextLines = 0;
    } else if (size > this.#applied) {
      let buf: Buffer = Buffer.alloc(0);
      buf = readAt(fd, Buffer.alloc(size - this.#applied), this.#applied);
      const end = buf.lastIndexOf(0x0a);
      if (end >= 0) {
        let text: string;
        try {
          text = UTF8_FATAL.decode(buf.subarray(0, end));
        } catch {
          throw new StoreCorrupt(`inbox store ${this.path} is corrupt after byte ${this.#applied}; preserved for recovery, receive loop not started`);
        }
        const recs: unknown[] = [];
        for (const line of text.split("\n")) {
          if (line.length === 0) continue;
          try {
            recs.push(JSON.parse(line));
          } catch {
            throw new StoreCorrupt(`inbox store ${this.path} is corrupt after byte ${this.#applied}; preserved for recovery, receive loop not started`);
          }
        }
        for (const rec of recs) this.#apply(rec);
        this.#lines += recs.length;
        this.#applied += end + 1;
      }
    }
    this.#fileId = id;
    const n = Math.min(TAIL_BYTES, this.#applied);
    this.#tail = n > 0 ? Buffer.from(readAt(fd, Buffer.alloc(n), this.#applied - n)) : Buffer.alloc(0);
  }

  /** The state the whole lines of `buf` load to; a corrupt line throws StoreCorrupt and changes nothing. */
  #parse(buf: Buffer, where: string): Parsed {
    const s = emptyState();
    const end = buf.lastIndexOf(0x0a);
    let lines = 0;
    if (end >= 0) {
      let text: string;
      try {
        text = UTF8_FATAL.decode(buf.subarray(0, end));
      } catch {
        throw new StoreCorrupt(`inbox store ${this.path} has invalid UTF-8 (${where}); preserved for recovery, receive loop not started`);
      }
      const all = text.split("\n");
      for (let i = 0; i < all.length; i += 1) {
        const line = all[i]!;
        if (line.length === 0) continue;
        let rec: unknown;
        try {
          rec = JSON.parse(line);
        } catch {
          throw new StoreCorrupt(`inbox store ${this.path} is corrupt at line ${i + 1} (${where}); preserved for recovery, receive loop not started`);
        }
        this.#apply(rec, s);
        lines += 1;
      }
    }
    return { state: s, lines, end: end + 1 };
  }

  #apply(rec: any, s: State = this.#s): void {
    switch (rec?.t) {
      case "msg": {
        const { t: _t, beer_transfer: rawMark, from_alias: rawAlias, ...rest } = rec;
        const mark = checkBeerTransfer(rawMark);
        const alias = checkFromAlias(rawAlias);
        const m = {
          ...rest,
          ...(alias !== undefined ? { from_alias: alias } : {}),
          ...(mark !== undefined ? { beer_transfer: mark } : {}),
        };
        if (!s.messages.has(m.id)) {
          s.messages.set(m.id, m as StoredMessage);
          s.order.push(m.id);
        }
        break;
      }
      case "sender":
        s.senders.set(rec.from_id, rec.address);
        break;
      case "notified":
        s.notified.add(rec.id);
        break;
      case "read":
        s.read.add(rec.id);
        break;
      case "declined":
        if (!s.declined.has(rec.id)) s.declined.set(rec.id, String(rec.reason));
        break;
      case "screened":
        s.screens.set(rec.id, typeof rec.label === "string" ? { decision: rec.decision, label: rec.label } : { decision: rec.decision });
        break;
      case "gap": {
        if (s.gaps.some((g) => g.gap_id === rec.gap_id)) break; // re-read by refresh()
        const g: StoredGap = { gap_id: rec.gap_id, expired_count: rec.expired_count, expired_before: rec.expired_before, recorded_at: rec.recorded_at };
        const early = s.pendingAcks.get(rec.gap_id);
        if (early !== undefined) {
          g.acked_at = early;
          s.pendingAcks.delete(rec.gap_id);
        }
        s.gaps.push(g);
        break;
      }
      case "gap_acked": {
        const g = s.gaps.find((x) => x.gap_id === rec.gap_id);
        if (g) g.acked_at = rec.at;
        else s.pendingAcks.set(rec.gap_id, rec.at);
        break;
      }
      case "held_seq":
        if (typeof rec.seq === "number" && Number.isSafeInteger(rec.seq) && rec.seq > s.lastSeenHeldSeq) {
          s.lastSeenHeldSeq = rec.seq;
        }
        break;
      default:
        throw new StoreCorrupt(`inbox store ${this.path} holds an unknown record`);
    }
  }

  /**
   * Durably append one record under the write lock: catch up on the file first (so memory keeps the file's order and
   * `guard` sees every other writer's records), then write the whole line, fsync, and apply it. Returns false, writing
   * nothing, when `guard` says the record is no longer needed. Throws StoreBusy when the lock stays held.
   */
  #append(rec: Record<string, unknown>, guard?: () => boolean): boolean {
    this.refresh(); // another process's lines, and the auto-compaction trigger point, outside the lock
    const held = acquireWriteLock(this.#lockKey, this.path, writeLockWaitMs);
    if (held === null) throw new StoreBusy(`inbox store ${this.path} stayed locked by another writer; the record was not stored`);
    try {
      let created = false;
      let fd: number;
      try {
        fd = openSync(this.path, fsConstants.O_RDWR | fsConstants.O_APPEND | O_NOFOLLOW);
      } catch (err) {
        if (errCode(err) !== "ENOENT") throw err;
        fd = openSync(this.path, fsConstants.O_RDWR | fsConstants.O_APPEND | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW, 0o600);
        created = true;
      }
      try {
        this.#repairTail(fd);
        this.#sync(fd);
        if (guard !== undefined && !guard()) return false;
        const bytes = Buffer.from(`${JSON.stringify(rec)}\n`, "utf8");
        const before = Number(fstatSync(fd, { bigint: true }).size);
        writeAll(fd, bytes);
        fsyncSync(fd);
        if (!stillHolds(held)) throw new StoreBusy(`inbox store ${this.path} lost its write lock during append; the record was not confirmed`);
        if (before === this.#applied) {
          this.#apply(rec);
          this.#lines += 1;
          this.#applied += bytes.length;
          this.#tail = Buffer.from(Buffer.concat([this.#tail, bytes]).subarray(-TAIL_BYTES));
        } else {
          this.#sync(fd); // never expected under the lock; read it back from the file instead
        }
        return true;
      } finally {
        closeSync(fd);
        if (created) fsyncDir(this.dir);
      }
    } finally {
      releaseWriteLock(held);
    }
  }

  has(id: string): boolean {
    return this.#s.messages.has(id);
  }

  get(id: string): StoredMessage | undefined {
    return this.#s.messages.get(id);
  }

  get messageCount(): number {
    return this.#s.messages.size;
  }

  /** Durably admit a message. Returns false (and writes nothing) when the id is already stored. */
  appendMessage(m: NewMessage): boolean {
    this.refresh(); // another process may have admitted it
    if (this.#s.messages.has(m.id)) return false;
    const { thread_id: _t, subject: _s, reply_to: _r, from_alias: rawAlias, ...rest } = m;
    const rec: Record<string, unknown> = { t: "msg", ...rest, ...threadFieldsOf(m), admitted_at: m.admitted_at ?? new Date().toISOString() };
    rec.from_alias = checkFromAlias(rawAlias);
    rec.beer_transfer = checkBeerTransfer(m.beer_transfer); // a malformed mark is not kept; undefined is dropped below
    for (const k of Object.keys(rec)) if (rec[k] === undefined) delete rec[k];
    return this.#append(rec, () => !this.#s.messages.has(m.id)); // checked again under the lock
  }

  recordSender(fromId: string, address: string): void {
    if (this.#s.senders.get(fromId) === address) return;
    this.#append({ t: "sender", from_id: fromId, address }, () => this.#s.senders.get(fromId) !== address);
  }

  knowsSender(fromId: string): boolean {
    return this.#s.senders.has(fromId);
  }

  /** The sender address of a stored message: its own `from`, else the resolved account id. */
  senderOf(m: StoredMessage): string | undefined {
    return m.from ?? (m.from_id !== undefined ? this.#s.senders.get(m.from_id) : undefined);
  }

  isNotified(id: string): boolean {
    return this.#s.notified.has(id);
  }

  markNotified(ids: readonly string[]): void {
    for (const id of ids) if (!this.#s.notified.has(id)) this.#append({ t: "notified", id }, () => !this.#s.notified.has(id));
  }

  /**
   * Admitted messages not yet pushed to the session, oldest first. Quarantined ones are included: receiver.ts screens
   * each one and, for a quarantined one, emits a content-free line instead of the body before marking it.
   */
  unnotified(): StoredMessage[] {
    return this.#s.order.filter((id) => !this.#s.notified.has(id)).map((id) => this.#s.messages.get(id)!);
  }

  markRead(ids: readonly string[]): void {
    for (const id of ids) if (!this.#s.read.has(id)) this.#append({ t: "read", id }, () => !this.#s.read.has(id));
  }

  /** Unread messages, oldest first. Quarantined ones are not unread: only tokenbar_quarantine_read returns them. */
  unread(limit = Number.POSITIVE_INFINITY): StoredMessage[] {
    const out: StoredMessage[] = [];
    for (const id of this.#s.order) {
      if (out.length >= limit) break;
      if (!this.#s.read.has(id) && !this.isQuarantined(id)) out.push(this.#s.messages.get(id)!);
    }
    return out;
  }

  unreadCount(): number {
    return this.#s.order.filter((id) => !this.#s.read.has(id) && !this.isQuarantined(id)).length;
  }

  /** Durably record that the host declined to start a turn for a message. A second decline of one id writes nothing. */
  markDeclined(id: string, reason: string): void {
    if (!this.#s.declined.has(id)) this.#append({ t: "declined", id, reason }, () => !this.#s.declined.has(id));
  }

  /**
   * Declined messages not yet read and not quarantined, in decline order, with the host's reason and the sender
   * address (one without a stored body or a known address is left out: no line could name it).
   */
  declinedUnread(): Array<{ readonly id: string; readonly reason: string; readonly sender: string }> {
    const out: Array<{ id: string; reason: string; sender: string }> = [];
    for (const [id, reason] of this.#s.declined) {
      const m = this.#s.messages.get(id);
      const sender = m && this.senderOf(m);
      if (sender !== undefined && !this.#s.read.has(id) && !this.isQuarantined(id)) out.push({ id, reason, sender });
    }
    return out;
  }

  /** The receiver hook's persisted decision for a message, if it was screened. */
  screening(id: string): ScreenResult | undefined {
    return this.#s.screens.get(id);
  }

  /** Durably record the hook's decision (fsync'd before the hand-off it gates). */
  recordScreening(id: string, r: { readonly decision: ScreenDecision; readonly label?: string }): void {
    const rec: Record<string, unknown> = { t: "screened", id, decision: r.decision };
    if (r.label !== undefined) rec.label = r.label;
    this.#append(rec);
  }

  isQuarantined(id: string): boolean {
    return this.#s.screens.get(id)?.decision === "quarantine";
  }

  /** Quarantined messages not yet read, oldest first; `peer` limits them to one sender (case-insensitive). */
  quarantined(o: { readonly peer?: string; readonly limit?: number } = {}): StoredMessage[] {
    const peer = o.peer?.toLowerCase();
    const limit = o.limit ?? Number.POSITIVE_INFINITY;
    const out: StoredMessage[] = [];
    for (const id of this.#s.order) {
      if (out.length >= limit) break;
      if (this.#s.read.has(id) || !this.isQuarantined(id)) continue;
      const m = this.#s.messages.get(id)!;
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
    for (const id of this.#s.order) {
      if (this.isQuarantined(id)) continue;
      const m = this.#s.messages.get(id)!;
      if (this.senderOf(m)?.toLowerCase() === key) all.push(m);
    }
    return { messages: all.slice(Math.max(0, all.length - limit)), total: all.length };
  }

  hasGap(gapId: string): boolean {
    return this.#s.gaps.some((g) => g.gap_id === gapId);
  }

  appendGap(g: { gap_id: string; expired_count: number; expired_before: string }): void {
    this.#append({ t: "gap", gap_id: g.gap_id, expired_count: g.expired_count, expired_before: g.expired_before, recorded_at: new Date().toISOString() });
  }

  markGapAcked(gapId: string): void {
    this.#append({ t: "gap_acked", gap_id: gapId, at: new Date().toISOString() });
  }

  latestGap(): StoredGap | null {
    return this.#s.gaps[this.#s.gaps.length - 1] ?? null;
  }

  /** Highest `held_pending_seq` already surfaced for this account (persisted across restarts). */
  lastSeenHeldSeq(): number {
    this.refresh();
    return this.#s.lastSeenHeldSeq;
  }

  /** Durably advance the highest seen `held_pending_seq`. Returns true iff it advanced. */
  recordHeldSeq(seq: number): boolean {
    if (typeof seq !== "number" || !Number.isSafeInteger(seq) || seq <= 0) return false;
    this.refresh();
    if (seq <= this.#s.lastSeenHeldSeq) return false;
    return this.#append({ t: "held_seq", seq }, () => seq > this.#s.lastSeenHeldSeq);
  }

  /**
   * Rewrite the log as the records that still matter (see the file header) and swap it in atomically, under the write
   * lock, from what is on disk. Refuses a corrupt log (StoreCorrupt, the file untouched). Returns without rewriting
   * when there is no log, nothing to drop (unless `force`), or another writer holds the lock ("busy").
   */
  compact(opts: CompactOptions = {}): CompactResult {
    const held = acquireWriteLock(this.#lockKey, this.path, 0);
    if (held === null) return this.#noop("busy");
    try {
      let fd: number;
      try {
        fd = openSync(this.path, fsConstants.O_RDONLY | O_NOFOLLOW);
      } catch (err) {
        if (errCode(err) === "ENOENT") return this.#noop("no_file");
        throw err;
      }
      let disk: Parsed;
      let size: number;
      try {
        const st = fstatSync(fd, { bigint: true });
        size = Number(st.size);
        disk = this.#parse(readAt(fd, Buffer.alloc(size), 0), "before a compaction"); // a corrupt log is never rewritten
      } finally {
        closeSync(fd);
      }
      const plan = this.#plan(opts, disk.state);
      this.#sweepOrphans();
      if (!opts.force && plan.lines.length >= disk.lines) {
        return { compacted: false, reason: "clean", bytesBefore: size, bytesAfter: size, linesBefore: disk.lines, linesAfter: disk.lines, droppedMessages: 0 };
      }
      const data = plan.lines.length > 0 ? `${plan.lines.join("\n")}\n` : "";
      if (!this.#replace(Buffer.from(data, "utf8"), held, opts.beforeRename)) return this.#noop("busy");
      opts.afterRename?.();
      this.#reloadFromDisk();
      return { compacted: true, bytesBefore: size, bytesAfter: Buffer.byteLength(data), linesBefore: disk.lines, linesAfter: plan.lines.length, droppedMessages: plan.droppedMessages };
    } finally {
      releaseWriteLock(held);
    }
  }

  /** Best-effort GC of orphan `.compact.<pid>.*.tmp` / `.lock.new.<pid>.*` left by dead processes. */
  #sweepOrphans(): void {
    const base = basename(this.path);
    const prefixes = [`${base}.compact.`, `${base}.lock.new.`];
    try {
      for (const name of readdirSync(this.dir)) {
        const prefix = prefixes.find((p) => name.startsWith(p));
        if (!prefix) continue;
        const pidStr = name.slice(prefix.length).split(".")[0] ?? "";
        const pid = /^\d+$/.test(pidStr) ? Number(pidStr) : 0;
        if (pid > 0 && pid !== process.pid && !alive(pid)) {
          rmSync(join(this.dir, name), { force: true });
        }
      }
    } catch {
      /* best effort */
    }
  }

  #noop(reason: "no_file" | "clean" | "busy"): CompactResult {
    return { compacted: false, reason, bytesBefore: this.#applied, bytesAfter: this.#applied, linesBefore: this.#lines, linesAfter: this.#lines, droppedMessages: 0 };
  }

  /** Reload this instance from the log as it is now (after its own compaction). */
  #reloadFromDisk(): void {
    let fd: number;
    try {
      fd = openSync(this.path, fsConstants.O_RDONLY | O_NOFOLLOW);
    } catch (err) {
      if (errCode(err) === "ENOENT") return;
      throw err;
    }
    try {
      this.#sync(fd, true);
    } finally {
      closeSync(fd);
    }
  }

  /**
   * The kept records of `s` (a state parsed from disk), in an order that loads to the same state: messages in
   * admission order, declines in order, gaps in order, each marker only for a kept message.
   */
  #plan(opts: CompactOptions, s: State): { readonly lines: string[]; readonly droppedMessages: number } {
    const keepN = Math.max(0, opts.keepHandled ?? DEFAULT_KEEP_HANDLED);
    const keepMs = Math.max(0, opts.keepHandledForMs ?? DEFAULT_KEEP_HANDLED_FOR_MS);
    const now = opts.now ?? Date.now();
    const handled = s.order.filter((id) => s.notified.has(id) && s.read.has(id));
    const drop = new Set<string>();
    for (let i = 0; i < handled.length - keepN; i += 1) {
      const id = handled[i]!;
      const at = Date.parse(s.messages.get(id)!.admitted_at);
      if (Number.isFinite(at) && now - at >= keepMs) drop.add(id); // an unparseable time is kept
    }
    const kept = new Set(s.order.filter((id) => !drop.has(id)));
    const lines: string[] = [];
    const out = (rec: Record<string, unknown>) => lines.push(JSON.stringify(rec));
    for (const id of s.order) if (kept.has(id)) out({ t: "msg", ...s.messages.get(id)! });
    for (const [from_id, address] of s.senders) out({ t: "sender", from_id, address });
    for (const [id, r] of s.screens) {
      if (!kept.has(id)) continue;
      out(r.label !== undefined ? { t: "screened", id, decision: r.decision, label: r.label } : { t: "screened", id, decision: r.decision });
    }
    for (const id of s.order) if (kept.has(id) && s.notified.has(id)) out({ t: "notified", id });
    for (const id of s.order) if (kept.has(id) && s.read.has(id)) out({ t: "read", id });
    for (const [id, reason] of s.declined) if (kept.has(id)) out({ t: "declined", id, reason });
    const acked = s.gaps.filter((g) => g.acked_at !== undefined);
    const keptAcked = new Set(acked.slice(Math.max(0, acked.length - keepN)));
    const last = s.gaps[s.gaps.length - 1];
    for (const g of s.gaps) {
      if (g.acked_at !== undefined && !keptAcked.has(g) && g !== last) continue;
      out({ t: "gap", gap_id: g.gap_id, expired_count: g.expired_count, expired_before: g.expired_before, recorded_at: g.recorded_at });
      if (g.acked_at !== undefined) out({ t: "gap_acked", gap_id: g.gap_id, at: g.acked_at });
    }
    if (s.lastSeenHeldSeq > 0) out({ t: "held_seq", seq: s.lastSeenHeldSeq });
    return { lines, droppedMessages: drop.size };
  }

  /** temp (same directory, O_EXCL|O_NOFOLLOW, 0600) → write all → fchmod → fsync → close → fence → rename → fsync dir. */
  #replace(data: Buffer, held: HeldLock, beforeRename?: () => void): boolean {
    const tmp = `${this.path}.compact.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
    try {
      const fd = openSync(tmp, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | O_NOFOLLOW, 0o600);
      try {
        writeAll(fd, data);
        fchmodSync(fd, 0o600);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      beforeRename?.();
      if (!stillHolds(held)) {
        rmSync(tmp, { force: true });
        return false;
      }
      renameSync(tmp, this.path);
    } catch (err) {
      rmSync(tmp, { force: true });
      throw err;
    }
    fsyncDir(this.dir);
    return true;
  }

  /** After a clean refresh, compact once enough lines could go; tried again only after the log grew. */
  #maybeAutoCompact(): void {
    const a = this.#auto;
    if (a === null || heldHere.has(this.#lockKey)) return;
    if (this.#applied < a.maxBytes && this.#lines < a.maxRedundant) return;
    if (this.#applied < this.#autoNextBytes && this.#lines < this.#autoNextLines) return;
    this.#autoNextBytes = this.#applied + Math.max(1, Math.floor(a.maxBytes / 4));
    this.#autoNextLines = this.#lines + Math.max(1, Math.floor(a.maxRedundant / 4));
    try {
      const droppable = this.#lines - this.#plan(a, this.#s).lines.length;
      if (droppable >= a.maxRedundant || (this.#applied >= a.maxBytes && droppable > 0)) this.compact(a);
    } catch {
      /* never fails the caller; a corrupt log fails the next refresh() itself */
    }
  }
}

/** Read up to buf.length bytes at `position`; fewer when the file shrank meanwhile. Returns the bytes read. */
function readAt(fd: number, buf: Buffer, position: number): Buffer {
  let off = 0;
  while (off < buf.length) {
    const n = readSync(fd, buf, off, buf.length - off, position + off);
    if (n === 0) break;
    off += n;
  }
  return buf.subarray(0, off);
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
