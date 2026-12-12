// burst.ts — per-sender burst grouping for the receive core (steering "Burst merge (engineering notes, 2026-11-06)").
//
// A keyed buffer in the shape of OpenClaw's inbound debouncer (openclaw/plugin-sdk/channel-inbound-debounce
// createInboundDebouncer: a quiet window, a hard wait cap, same-key serialized flushes, `canAppend`), plus a size
// cap. A group closes when its key has been quiet for the window, when its first item has waited `maxWaitMs`, or
// when the next item would pass `maxMessages` / `maxBytes` (that item starts the next group). Quiet means no
// message of that key arrived: one still being screened (hold/release) keeps the group open, up to `maxWaitMs`. Flushes of one key
// run one after another, in order; different keys do not wait for each other. In memory only: what it holds is
// already durable in the inbox store and still un-notified, so a crash loses nothing (it is handed off again).

export const DEFAULT_BURST_MAX_WAIT_MS = 10_000;
export const DEFAULT_BURST_MAX_MESSAGES = 20;
/** The sum of UTF-8 bodies in one group: the protocol maximum of one body (communication-layer §10). */
export const DEFAULT_BURST_MAX_BYTES = 64 * 1024;

export interface BurstOptions<T> {
  /** The quiet window, read when an item is added; 0 hands the group off at once. */
  readonly windowMs: () => number;
  readonly maxWaitMs: number;
  readonly maxMessages: number;
  readonly maxBytes: number;
  /** Hand one group off. Groups of one key are serialized; a rejection is the caller's to handle. */
  readonly onFlush: (items: T[]) => Promise<void>;
  /** Items dropped by stop(), never flushed. */
  readonly onDrop: (items: T[]) => void;
}

interface OpenGroup<T> {
  readonly items: T[];
  bytes: number;
  readonly deadline: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  /** The quiet window ran out while a message of this key was still held (being screened). */
  quiet: boolean;
}

export class Burster<T> {
  readonly #o: BurstOptions<T>;
  readonly #buffers = new Map<string, OpenGroup<T>>();
  readonly #chains = new Map<string, Promise<void>>();
  /** Messages per key that arrived and are not added yet (the receiver hook is screening them). */
  readonly #holds = new Map<string, number>();
  #stopped = false;

  constructor(o: BurstOptions<T>) {
    this.#o = o;
  }

  /** Buffer one item under `key`; `bytes` counts toward the group's size cap. */
  add(key: string, item: T, bytes: number): void {
    if (this.#stopped) return this.#o.onDrop([item]);
    const window = Math.max(0, this.#o.windowMs());
    let b = this.#buffers.get(key);
    if (b !== undefined && (b.items.length >= this.#o.maxMessages || b.bytes + bytes > this.#o.maxBytes)) {
      this.#flush(key);
      b = undefined;
    }
    if (b === undefined) {
      b = { items: [], bytes: 0, deadline: Date.now() + this.#o.maxWaitMs, timer: undefined, quiet: false };
      this.#buffers.set(key, b);
    }
    b.items.push(item);
    b.bytes += bytes;
    if (window === 0 || b.items.length >= this.#o.maxMessages || b.bytes >= this.#o.maxBytes) return this.#flush(key);
    b.quiet = false;
    this.#arm(key, b, Math.min(window, b.deadline - Date.now()));
  }

  /**
   * A message of `key` arrived and is not added yet (it is being screened): an open group of that key does not
   * close on quiet until release(), so a hook slower than the window cannot split a burst. The wait cap still holds.
   */
  hold(key: string): void {
    this.#holds.set(key, (this.#holds.get(key) ?? 0) + 1);
  }

  /** The held message was added, or will never be (quarantined, silent). Call after add(). */
  release(key: string): void {
    const n = (this.#holds.get(key) ?? 1) - 1;
    if (n > 0) return void this.#holds.set(key, n);
    this.#holds.delete(key);
    if (this.#buffers.get(key)?.quiet === true) this.#flush(key);
  }

  #arm(key: string, b: OpenGroup<T>, ms: number): void {
    clearTimeout(b.timer);
    b.timer = setTimeout(() => {
      if (this.#holds.has(key) && Date.now() < b.deadline) {
        b.quiet = true; // close when the held message is settled, or at the deadline
        return this.#arm(key, b, b.deadline - Date.now());
      }
      this.#flush(key);
    }, Math.max(0, ms));
    b.timer.unref?.();
  }

  /**
   * Hand off `entries` under `key` now, without a window (a backlog that is already complete): any open group of
   * that key goes first, then the entries in groups that respect the size caps. Resolves when they are handed off.
   */
  async addNow(key: string, entries: ReadonlyArray<{ readonly item: T; readonly bytes: number }>): Promise<void> {
    if (this.#stopped) return this.#o.onDrop(entries.map((e) => e.item));
    this.#flush(key);
    let group: T[] = [];
    let bytes = 0;
    for (const e of entries) {
      if (group.length > 0 && (group.length >= this.#o.maxMessages || bytes + e.bytes > this.#o.maxBytes)) {
        this.#chain(key, group);
        group = [];
        bytes = 0;
      }
      group.push(e.item);
      bytes += e.bytes;
    }
    if (group.length > 0) this.#chain(key, group);
    await this.#chains.get(key);
  }

  /** Drop every open group (onDrop) and refuse new items. Hand-offs already started run to their end. */
  stop(): void {
    this.#stopped = true;
    this.#holds.clear();
    for (const b of this.#buffers.values()) {
      clearTimeout(b.timer);
      this.#o.onDrop(b.items);
    }
    this.#buffers.clear();
  }

  #flush(key: string): void {
    const b = this.#buffers.get(key);
    if (b === undefined) return;
    this.#buffers.delete(key);
    clearTimeout(b.timer);
    this.#chain(key, b.items);
  }

  #chain(key: string, items: T[]): void {
    const next = (this.#chains.get(key) ?? Promise.resolve()).then(() => this.#o.onFlush(items)).catch(() => undefined);
    this.#chains.set(key, next);
    void next.then(() => {
      if (this.#chains.get(key) === next) this.#chains.delete(key);
    });
  }
}
