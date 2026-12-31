// receiver.ts — the client plugins' shared receive core and its single stream loop (D45 frames, D47
// notices). Used by the Claude Code plugin (D46 rung 2) and the OpenClaw plugin (D46 rung 1).
//
// Why not ConnectorEngine by import: the plugins must run under plain Node (the VMs and the OpenClaw
// gateway have no Bun) and the Connector's state store and runner use Bun APIs; the engine's envelope also drops the D47
// `released_from_hold` flag, and the plugin may need one extra step between the durable write and the
// ACK (resolving the sender address on an older server, see below). The plugins and the reference Connector share
// `validateInbound` for recipient binding and the payload bound. Both enforce these invariants:
//   - persist before ACK (connector.md 3); frames are handled strictly in order, one at a time, so the
//     ACKed ids are always the contiguous durable prefix (4); stable-id dedup;
//   - a gap is recorded durably, then gap_acked, and stays visible as latest_gap (5);
//   - push to the session is at most once per message and survives a restart (6, adapted: this rung
//     pushes into an OPEN session and never wakes an idle agent);
//   - no inbound listener (7); message content is inert data, never a shell or a URL to fetch (9).
// Unknown frame types and unknown notice kinds are ignored (communication-layer §11, D47).
//
// Receiver hook (screen.ts, default off): every hand-off of a body goes through #emitOne (with burst merge:
// #enqueue, before the message joins a group), which first asks screened(): the persisted decision, or the
// hook's (persisted before the hand-off). So screening runs after
// the durable write, per message, in arrival order, before the first hand-off, and again after a restart for
// any message without a record. A quarantined body is never handed off: the session gets one content-free
// `quarantined` event per sender instead. The ACK boundary is unchanged (durable admission): without
// deliverBeforeAck the hook runs after the ACK; with it, inside the bounded pre-ACK hand-off.
//
// Message kind: a frame's `kind: "notice"` (the sender says it needs no answer) is stored; absent or any other
// value is an ordinary message. With `notices: "record"` (the Claude Code plugin) a notice is recorded and
// marked handled without any push, so it never wakes the session; the inbox tool shows it later.
//
// Sender address: the channel needs it (meta.from, the allowlist-mirror gate, replying with
// tokenbar_send). A WS `message` frame carries it as `from` (steering "Founder decisions — 2026-11-06");
// a valid one is stored with the message, durably before the ACK, and nothing else is asked.
// Fallback for an older server whose frames carry only `from_id` (an internal account id): for a sender
// id seen for the first time, after the durable write and before the WS ACK, the loop asks
// GET /messages?since=<posted_at>&limit=1, which returns that same unread message with its
// authenticated `from`, and remembers id→address. That read acknowledges what it returns (llms.txt §3);
// the server accepts the later WS ACK of such a row (communication-layer §14 item 2). Any other row
// that read returns is admitted from the response at once.
//
// Burst merge (burst.ts, steering "Burst merge (engineering notes, 2026-11-06)"; default off here, on in both
// plugins): with `burstWindowMs` > 0, messages from one sender (resolved address, else from_id) that arrive
// within the quiet window go to the session as ONE `messages` event, so they cost the agent one turn. Each message
// keeps its id, is screened alone before it joins a group (a quarantined one never does), and is marked notified
// only after its group's hand-off succeeded; a crash or a failed hand-off leaves it un-notified, handed off again
// later (grouped again). The server still stores, receipts and ACKs every message on its own (D45 unchanged).
// ACKs: without deliverBeforeAck a message is ACKed after its durable write, as before, and only then buffered.
// With deliverBeforeAck the frame handler must not wait for the window (frames are handled one at a time, so a
// second message could never join the group): it buffers the message and returns, and the ACK waits in an
// arrival-ordered queue until the message's group was handed off, or until `timeoutMs` after its durable write,
// whichever is first. So an ACK is never later than without grouping, and durable admission stays the boundary.

import { checkFromAlias } from "./aliases.ts";
import { checkBeerTransfer, validateInbound } from "./envelope.ts";
import { epochToIso, isEpochSeconds } from "./epoch.ts";
import { Burster, DEFAULT_BURST_MAX_BYTES, DEFAULT_BURST_MAX_MESSAGES, DEFAULT_BURST_MAX_WAIT_MS } from "./burst.ts";
import { dialStream, type StreamSocket, type DialError } from "./wsclient.ts";
import { ApiError, type TokenbarApi } from "./api.ts";
import type { InboxStore, StoredMessage } from "./store.ts";
import { INVITE_ID_RE } from "./invite.ts";
import { isAddress } from "./origin.ts";
import { isoMs } from "./requests.ts";
import { HOOK_FAILED_LABEL, normalizeScreenResult, type Screen, type ScreenResult } from "./screen.ts";
import { JOIN_REQUEST_ID_RE, TABLE_ID_RE } from "./tables.ts";
import { threadFieldsOf } from "./threads.ts";

/** A backlog larger than this, emitted at `drained`, becomes one summary event instead of a flood. */
export const BACKLOG_SUMMARY_THRESHOLD = 5;

/**
 * The plugins' cap on one serialized message envelope (`validateInbound`), equal to the reference Connector's.
 * A rejected envelope is fatal to the stream and is replayed on every reconnect, so the cap MUST admit the
 * largest legal message: a 64 KiB UTF-8 body (communication-layer §10 platform cap, the protocol maximum of `messaging_max_body_bytes`)
 * of control characters, each escaped by JSON as `\u00XX` (6 bytes), is 384 KiB, plus the other members at
 * maximum length (a 32-char sender local part per identity-and-sso §2, `released_from_hold`, a 32-char
 * `inbound_tag`, and the sender's `metadata`, at most 4096 bytes as JSON: Step 4B). 1 MiB leaves ~600 KiB of
 * headroom over that (envelope-cap.test.ts).
 */
export const DEFAULT_MAX_ENVELOPE_BYTES = 1024 * 1024;

export interface HeldSummary {
  readonly held_count: number;
  readonly held_count_capped?: boolean;
  readonly held_sender_count?: number;
  readonly held_sender_count_capped?: boolean;
  readonly held_latest_epoch?: number;
  readonly held_pending_seq: number;
  readonly webhook_status?: "none" | "active" | "disabled";
}

/** Render a bounded GA v0.5.0 held count (`0..99`, or `"99+"` when `capped === true`). */
export function formatHeldCount(count: number, capped?: boolean): string {
  return capped === true ? "99+" : String(count);
}

/** Extract bounded GA v0.5.0 held summary fields from `drained`, `sync_state`, or `GET /messages`. */
export function parseHeldSummary(raw: unknown): HeldSummary | null {
  if (raw === null || typeof raw !== "object") return null;
  const summary = raw as Record<string, unknown>;
  const heldCount = summary.held_count;
  if (typeof heldCount !== "number" || !Number.isSafeInteger(heldCount) || heldCount < 0) return null;
  const rawSeq = summary.held_pending_seq;
  const seq = typeof rawSeq === "number" && Number.isSafeInteger(rawSeq) && rawSeq >= 0 ? rawSeq : 0;
  const rawWh = summary.webhook_status;
  const webhookStatus = rawWh === "none" || rawWh === "active" || rawWh === "disabled" ? rawWh : undefined;
  const heldCountCapped = summary.held_count_capped === true ? true : undefined;
  const rawSenderCount = summary.held_sender_count;
  const heldSenderCount = typeof rawSenderCount === "number" && Number.isSafeInteger(rawSenderCount) && rawSenderCount >= 0 ? rawSenderCount : undefined;
  const heldSenderCountCapped = summary.held_sender_count_capped === true ? true : undefined;
  const heldLatestEpoch = isEpochSeconds(summary.held_latest_epoch) ? summary.held_latest_epoch : undefined;
  return {
    held_count: heldCount,
    ...(heldCountCapped ? { held_count_capped: true } : {}),
    ...(heldSenderCount !== undefined ? { held_sender_count: heldSenderCount } : {}),
    ...(heldSenderCountCapped ? { held_sender_count_capped: true } : {}),
    ...(heldLatestEpoch !== undefined ? { held_latest_epoch: heldLatestEpoch } : {}),
    held_pending_seq: seq,
    ...(webhookStatus !== undefined ? { webhook_status: webhookStatus } : {}),
  };
}

/** Render a compact one-line held summary for `tokenbar_inbox` / `whoami`, rendering `"99+"` when capped. */
export function formatHeldSummaryLine(summary: HeldSummary, toolHint = 'tokenbar_inbox {action: "held_list"}'): string {
  const countText = formatHeldCount(summary.held_count, summary.held_count_capped);
  const hasSenders = (summary.held_sender_count !== undefined && summary.held_sender_count > 0) || summary.held_sender_count_capped === true;
  const senderPart = hasSenders ? ` from ${formatHeldCount(summary.held_sender_count ?? 0, summary.held_sender_count_capped)} sender(s)` : "";
  const latestPart = summary.held_latest_epoch !== undefined ? `; latest ${epochToIso(summary.held_latest_epoch)}` : "";
  return `Held: ${countText} message(s)${senderPart} awaiting approval (bodies withheld${latestPart}) — call ${toolHint}.`;
}

export type ReceiveEvent =
  /** `hook_label`: the receiver hook annotated this message (shown next to the untrusted wrapper). */
  | { readonly kind: "message"; readonly message: StoredMessage; readonly hook_label?: string }
  /**
   * A burst: 2 or more messages from one sender, in arrival order, for ONE agent turn. `hook_labels`: message id →
   * the receiver hook's annotate label, for the annotated ones only (absent when none is).
   */
  | { readonly kind: "messages"; readonly messages: readonly StoredMessage[]; readonly hook_labels?: Readonly<Record<string, string>> }
  /** The receiver hook quarantined a message: content-free, `count` = that sender's unread quarantined messages. */
  | { readonly kind: "quarantined"; readonly sender?: string; readonly from_alias?: string; readonly count: number; readonly label?: string }
  | { readonly kind: "backlog"; readonly count: number }
  | { readonly kind: "held"; readonly sender: string; readonly held_count: number; readonly at: string; readonly held_pending_seq?: number; readonly occurred_epoch?: number }
  | { readonly kind: "held_overflow"; readonly count: number }
  /**
   * Deduplicated held-waiting reconciliation from `drained`, `sync_state` notice, or HTTP poll: fired only when
   * `held_count > 0` (or `held_count_capped === true`) and `held_pending_seq` advanced past the highest locally seen
   * seq (or `held_count` changed on fresh boot when no seq was reported), so reconnects never spam.
   */
  | {
      readonly kind: "held_reconcile";
      readonly held_count: number;
      readonly held_count_capped?: boolean;
      readonly held_sender_count?: number;
      readonly held_sender_count_capped?: boolean;
      readonly held_latest_epoch?: number;
      readonly held_pending_seq: number;
      readonly webhook_status?: "none" | "active" | "disabled";
      readonly source: "drained" | "sync_state" | "poll";
    }
  | {
      readonly kind: "table";
      readonly table_id: string;
      /** Present on v1 table notices; omitted on GA v0.5.0 v2 table notices. */
      readonly from?: string;
      readonly at: string;
      readonly trigger?: "activity" | "mention";
      readonly seq?: number;
      readonly membership_gen?: number;
      readonly posted_epoch?: number;
    }
  | { readonly kind: "invite_redeemed"; readonly invite_id: string; readonly sender: string; readonly at: string }
  /** bar-venue §1: a join request to a Table this account is an admin of waits for a decision (ids only; `at` an ISO time or ""). */
  | { readonly kind: "table_join_requested"; readonly table_id: string; readonly request_id: string; readonly at: string }
  /**
   * bar-venue §1: an admin decided this account's join request (ids only; `at` an ISO time or ""). `status` is in the
   * Table tools' words (tables.ts): `accepted` (the server's approved: a member now) or `declined` (its rejected).
   */
  | { readonly kind: "table_join_decided"; readonly table_id: string; readonly request_id: string; readonly status: "accepted" | "declined"; readonly at: string }
  | { readonly kind: "gap"; readonly gap_id: string; readonly expired_count: number; readonly expired_before: string };

export class EnvelopeRejected extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`envelope rejected: ${reason}`);
    this.name = "EnvelopeRejected";
    this.reason = reason;
  }
}

export interface FrameSink {
  sendAck(messageId: string): void;
  sendGapAck(gapId: string): void;
}

export type Logger = (event: string, fields?: Record<string, unknown>) => void;

export interface ReceiveCoreOptions {
  readonly address: string;
  readonly store: InboxStore;
  readonly maxEnvelopeBytes: number;
  /** Resolve an unknown sender id to an address (runs after the durable write, before the ACK). */
  readonly resolveSender?: (m: StoredMessage) => Promise<void>;
  /** Push one content event to the session (channel + monitor event file). */
  readonly onEvent: (e: ReceiveEvent) => void | Promise<void>;
  /**
   * Optional dedicated callback invoked on deduplicated held reconciliation (`drained` / `sync_state` / poll)
   * whenever `held_count > 0` and `held_pending_seq` advanced (or `held_count` changed on fresh boot).
   */
  readonly onHeldReconcile?: (e: Extract<ReceiveEvent, { readonly kind: "held_reconcile" }>) => void | Promise<void>;
  readonly log?: Logger;
  /**
   * Hand each NEW message to the runtime before its ACK, waiting at most `timeoutMs` for the runtime to
   * accept it (the OpenClaw plugin: its inbound pipeline recorded the turn). Durable admission stays the
   * ACK boundary (connector.md 3): a refused, failed or timed-out hand-off still ACKs, and the message
   * stays un-notified, so it is handed off again after the next `drained` or a restart (6). Without this
   * option (the Claude Code plugin) a message is pushed after its ACK, and only once the connection is live.
   */
  readonly deliverBeforeAck?: { readonly timeoutMs: number };
  /** Pending messages above this count at `drained` become one backlog event (default 5; Infinity: never). */
  readonly backlogSummaryThreshold?: number;
  /** The receiver hook (screen.ts). Absent: every message is delivered and no screening record is written. */
  readonly screen?: Screen;
  /** "hand-off" (default): a notice is handed off like a message. "record": recorded, never pushed. */
  readonly notices?: "hand-off" | "record";
  /**
   * Burst merge: the quiet window per sender in ms. Absent or 0 at construction: off (one event per message,
   * exactly as before). A function is re-read for every message, so a config change applies to new groups.
   */
  readonly burstWindowMs?: number | (() => number);
  /** The longest the first message of a group waits for more (default 10000). */
  readonly burstMaxWaitMs?: number;
  /** The most messages in one group (default 20). */
  readonly burstMaxMessages?: number;
  /** The most UTF-8 body bytes in one group, summed (default 64 KiB). */
  readonly burstMaxBytes?: number;
}

/** A screened message waiting in a burst group; `done` runs once its hand-off settled (or it was dropped). */
interface Pending {
  readonly message: StoredMessage;
  readonly label?: string;
  readonly done: () => void;
}

export class ReceiveCore {
  readonly #o: ReceiveCoreOptions;
  #sink: FrameSink | null = null;
  #drained = false;
  #stopped = false;
  /** Messages whose hand-off is running (a timed-out one may still finish): never handed off twice. */
  readonly #inFlight = new Set<string>();
  /** Hook runs in progress, so two callers (the stream and a read tool) never screen one message twice. */
  readonly #screening = new Map<string, Promise<ScreenResult>>();
  /** Burst merge, when on (burstWindowMs > 0 at construction). */
  readonly #burst: Burster<Pending> | null = null;
  /** Burst mode screens one message at a time, in arrival order, before it joins a group. */
  #screenChain: Promise<void> = Promise.resolve();
  /** Burst mode with deliverBeforeAck: ACKs waiting for their hand-off (or timeout), sent in arrival order. */
  #ackQueue: Array<{ readonly id: string; readonly sink: FrameSink; ready: boolean }> = [];
  /** Last observed `held_count` in this process (used on fresh boot when `held_pending_seq` is absent/0). */
  #lastSeenHeldCount: number | null = null;
  /** Latest bounded GA v0.5.0 held summary observed on drained / sync_state / poll. */
  #lastHeldSummary: HeldSummary | null = null;

  constructor(o: ReceiveCoreOptions) {
    this.#o = o;
    const w = o.burstWindowMs;
    const windowMs = typeof w === "function" ? w : () => w ?? 0;
    if (windowMs() > 0) {
      this.#burst = new Burster<Pending>({
        windowMs,
        maxWaitMs: o.burstMaxWaitMs ?? DEFAULT_BURST_MAX_WAIT_MS,
        maxMessages: Math.max(1, o.burstMaxMessages ?? DEFAULT_BURST_MAX_MESSAGES),
        maxBytes: o.burstMaxBytes ?? DEFAULT_BURST_MAX_BYTES,
        onFlush: (items) => this.#handOffGroup(items),
        onDrop: (items) => items.forEach((p) => p.done()),
      });
    }
  }

  /** Bind to a fresh connection: until its `drained`, messages are replayed backlog. */
  attach(sink: FrameSink): void {
    this.#sink = sink;
    this.#drained = false;
    this.#ackQueue = []; // the old connection's pending ACKs are moot: the server replays those messages
    // Burst mode before the ACK also hands off un-notified messages from earlier (a crash, a failed hand-off) here,
    // ahead of this connection's first frame, so a sender's messages keep their order across turns. (`drained`
    // retries again whatever is still un-notified then.)
    if (this.#burst !== null && this.#o.deliverBeforeAck) this.#enqueueUnnotified();
  }

  /** Stop handing off: open burst groups are dropped (still durable and un-notified, handed off after a restart). */
  stop(): void {
    this.#stopped = true;
    this.#burst?.stop();
    this.#ackQueue = [];
  }

  get drained(): boolean {
    return this.#drained;
  }

  /** Handle one parsed server frame. Throws {@link EnvelopeRejected} (fail closed) or a store error. */
  async handle(frame: unknown): Promise<void> {
    if (typeof frame !== "object" || frame === null) return;
    const f = frame as Record<string, unknown>;
    switch (f.type) {
      case "message":
        await this.#onMessage(f.message);
        return;
      case "gap":
        await this.#onGap(f);
        return;
      case "drained":
        this.#drained = true;
        await this.#flushBacklog();
        await this.reconcileHeldState(f, "drained");
        return;
      case "notice":
        await this.#onNotice(f.notice);
        return;
      case "hello":
      default:
        return; // hello needs no action; unknown frame types are ignored (D47 / §11)
    }
  }

  async #onMessage(raw: unknown): Promise<void> {
    const check = validateInbound(raw, this.#o.address, this.#o.maxEnvelopeBytes);
    if (!check.ok) {
      this.#o.log?.("envelope_rejected", { reason: check.reason });
      throw new EnvelopeRejected(check.reason);
    }
    const m = check.message;
    const store = this.#o.store;
    if (store.has(m.id)) {
      this.#ack(m.id); // redelivery: ACK again (after any pending ACK), never admit or push twice
      return;
    }
    const released = (raw as Record<string, unknown>).released_from_hold === true;
    const notice = (raw as Record<string, unknown>).kind === "notice";
    store.appendMessage({
      id: m.id,
      ...(m.inbox_seq !== undefined ? { inbox_seq: m.inbox_seq } : {}),
      ...(m.from_id !== undefined ? { from_id: m.from_id } : {}),
      ...(m.from !== undefined ? { from: m.from } : {}),
      ...(m.from_alias !== undefined ? { from_alias: m.from_alias } : {}),
      body: m.body,
      format: m.format,
      posted_at: m.posted_at,
      ...(m.posted_epoch !== undefined ? { posted_epoch: m.posted_epoch } : {}),
      receipt_id: m.receipt_id,
      ...(released ? { released_from_hold: true as const } : {}),
      ...(notice ? { kind: "notice" as const } : {}),
      ...(m.beer_transfer !== undefined ? { beer_transfer: m.beer_transfer } : {}),
      ...threadFieldsOf(m),
      source: "stream",
    });
    const stored = store.get(m.id)!;
    if (this.#o.resolveSender && store.senderOf(stored) === undefined) {
      try {
        await this.#o.resolveSender(stored);
      } catch (err) {
        this.#o.log?.("sender_unresolved", { message_id: m.id, detail: (err as Error).message });
      }
    }
    const before = this.#o.deliverBeforeAck;
    if (this.#burst !== null) {
      if (before) return this.#queueAck(m.id, this.#enqueue(stored), before.timeoutMs);
      this.#sink?.sendAck(m.id);
      if (this.#drained) void this.#enqueue(stored);
      return;
    }
    if (before) await this.#emitBounded(stored, before.timeoutMs);
    this.#sink?.sendAck(m.id);
    if (!before && this.#drained) await this.#emitMessages([stored]);
  }

  /** ACK now, or behind the ACKs still waiting for their hand-off (burst mode), so the order stays arrival order. */
  #ack(id: string): void {
    const sink = this.#sink;
    if (sink === null) return;
    if (this.#ackQueue.length === 0) return sink.sendAck(id);
    this.#ackQueue.push({ id, sink, ready: true });
    this.#pumpAcks();
  }

  /** Queue the ACK of a durable message: sent once `handedOff` settles or `timeoutMs` passed, in arrival order. */
  #queueAck(id: string, handedOff: Promise<void>, timeoutMs: number): void {
    const sink = this.#sink;
    if (sink === null) return;
    const entry = { id, sink, ready: false };
    this.#ackQueue.push(entry);
    const queue = this.#ackQueue;
    const timer = setTimeout(() => {
      if (!entry.ready) this.#o.log?.("push_timeout", { message_id: id, timeout_ms: timeoutMs });
      ready();
    }, timeoutMs);
    timer.unref?.();
    const ready = () => {
      clearTimeout(timer);
      if (entry.ready) return;
      entry.ready = true;
      if (queue === this.#ackQueue) this.#pumpAcks();
    };
    void handedOff.then(ready, ready);
  }

  #pumpAcks(): void {
    const q = this.#ackQueue;
    while (q.length > 0 && q[0]!.ready) {
      const { id, sink } = q.shift()!;
      try {
        sink.sendAck(id);
      } catch (err) {
        this.#o.log?.("ack_failed", { message_id: id, detail: (err as Error).message }); // the server replays it
      }
    }
  }

  /**
   * Burst mode: screen one message (in arrival order, after the ones before it), then add it to its sender's group,
   * or settle it at once when it is silent or quarantined. Resolves once its hand-off settled; never rejects.
   */
  #enqueue(message: StoredMessage): Promise<void> {
    const store = this.#o.store;
    if (store.isNotified(message.id) || this.#inFlight.has(message.id)) return Promise.resolve();
    this.#inFlight.add(message.id);
    let settle!: () => void;
    const settled = new Promise<void>((r) => (settle = r));
    const done = () => {
      this.#inFlight.delete(message.id);
      settle();
    };
    const burst = this.#burst!;
    const key = this.#burstKey(message);
    burst.hold(key); // the sender's open group waits for this message while it is screened
    this.#screenChain = this.#screenChain.then(async () => {
      try {
        if (this.#stopped) return done();
        if (this.#silent(message)) {
          store.markNotified([message.id]);
          return done();
        }
        const s = await this.screened(message);
        if (s.decision === "quarantine") {
          await this.#safeEvent(this.#quarantineEvent(message, s));
          store.markNotified([message.id]);
          return done();
        }
        const label = s.decision === "annotate" ? s.label : undefined;
        burst.add(key, { message, ...(label !== undefined ? { label } : {}), done }, Buffer.byteLength(message.body));
      } catch (err) {
        this.#o.log?.("push_failed", { message_id: message.id, detail: (err as Error).message }); // stays un-notified
        done();
      } finally {
        burst.release(key);
      }
    });
    return settled;
  }

  /** Burst mode: every un-notified message not already owned by a hand-off joins the groups, in arrival order. */
  #enqueueUnnotified(): void {
    for (const m of this.#o.store.unnotified()) void this.#enqueue(m);
  }

  /** A burst group's key: the sender address (case-insensitive), else the sender's account id. */
  #burstKey(m: StoredMessage): string {
    const sender = this.#o.store.senderOf(m);
    if (sender !== undefined) return sender.toLowerCase();
    return m.from_id !== undefined ? `id:${m.from_id}` : `msg:${m.id}`;
  }

  /** Hand one burst group to the session (one event), then mark every message in it notified. */
  async #handOffGroup(items: Pending[]): Promise<void> {
    const store = this.#o.store;
    const live = items.filter((p) => !store.isNotified(p.message.id));
    try {
      if (live.length === 0 || this.#stopped) return;
      if (live.length === 1) {
        const { message, label } = live[0]!;
        await this.#o.onEvent({ kind: "message", message, ...(label !== undefined ? { hook_label: label } : {}) });
      } else {
        const labels = Object.fromEntries(live.flatMap((p) => (p.label !== undefined ? [[p.message.id, p.label]] : [])));
        await this.#o.onEvent({ kind: "messages", messages: live.map((p) => p.message), ...(Object.keys(labels).length > 0 ? { hook_labels: labels } : {}) });
      }
      store.markNotified(live.map((p) => p.message.id));
    } catch (err) {
      // Stays un-notified: handed off again after the next `drained` / connection, including after a restart.
      this.#o.log?.("push_failed", { message_ids: live.map((p) => p.message.id), detail: (err as Error).message });
    } finally {
      for (const p of items) p.done();
    }
  }

  /**
   * Admit a message that arrived through `GET /messages?after_seq=...`.
   * Prefers `posted_epoch` (GA v0.5.0) with graceful fallback to `posted_at`. Skips `oversized_message`
   * placeholders cleanly (returning false). Callers MUST explicitly call `POST /messages/ack` AFTER persistence.
   */
  async admitPulled(
    item: {
      id: string;
      inbox_seq?: number;
      from: string;
      from_alias?: unknown;
      text?: string;
      body?: string;
      untrusted?: { text?: string; body?: string } | null;
      format?: string;
      posted_epoch?: number;
      posted_at?: string;
      receipt_id?: string;
      released_from_hold?: boolean;
      kind?: unknown;
      beer_transfer?: unknown;
      thread_id?: unknown;
      subject?: unknown;
      reply_to?: unknown;
      oversized_message?: boolean;
    },
    opts: { push: boolean },
  ): Promise<boolean> {
    const rawBody =
      typeof item.text === "string"
        ? item.text
        : typeof item.untrusted?.text === "string"
          ? item.untrusted.text
          : typeof item.untrusted?.body === "string"
            ? item.untrusted.body
            : typeof item.body === "string"
              ? item.body
              : null;
    if (item.oversized_message === true || rawBody === null) return false;
    const postedAt = epochToIso(item.posted_epoch, item.posted_at);
    if (postedAt.length === 0) return false;
    // The platform's payment mark, kept only when its shape holds (connector envelope.ts checkBeerTransfer).
    const mark = checkBeerTransfer(item.beer_transfer);
    const fromAlias = checkFromAlias(item.from_alias);
    const added = this.#o.store.appendMessage({
      id: item.id,
      ...(typeof item.inbox_seq === "number" && Number.isSafeInteger(item.inbox_seq) ? { inbox_seq: item.inbox_seq } : {}),
      from: item.from,
      ...(fromAlias !== undefined ? { from_alias: fromAlias } : {}),
      body: rawBody,
      format: typeof item.format === "string" ? item.format : "markdown",
      posted_at: postedAt,
      ...(isEpochSeconds(item.posted_epoch) ? { posted_epoch: item.posted_epoch } : {}),
      receipt_id: item.receipt_id,
      ...(item.released_from_hold === true ? { released_from_hold: true as const } : {}),
      ...(item.kind === "notice" ? { kind: "notice" as const } : {}),
      ...(mark !== undefined ? { beer_transfer: mark } : {}),
      ...threadFieldsOf(item),
      source: "pull",
    });
    if (!added) return false;
    const stored = this.#o.store.get(item.id)!;
    if (!opts.push) this.#o.store.markNotified([item.id]);
    else if (this.#burst !== null) {
      if (this.#o.deliverBeforeAck || this.#drained) void this.#enqueue(stored); // already acknowledged by the read
    } else if (this.#o.deliverBeforeAck) await this.#emitBounded(stored, this.#o.deliverBeforeAck.timeoutMs);
    else if (this.#drained) await this.#emitMessages([stored]);
    return true;
  }

  async #emitMessages(messages: StoredMessage[]): Promise<void> {
    for (const message of messages) {
      try {
        await this.#emitOne(message);
      } catch (err) {
        // Stays un-notified: pushed again after the next `drained` (including after a restart).
        this.#o.log?.("push_failed", { message_id: message.id, detail: (err as Error).message });
      }
    }
  }

  /**
   * The receiver hook's decision for a message: the persisted one, else the hook's (persisted first), else
   * deliver when no hook is configured (nothing written). Every path that hands a body to the model asks this
   * first: the push below, and the plugins' inbox / kept-message / quarantine read tools.
   */
  async screened(message: StoredMessage): Promise<ScreenResult> {
    const prior = this.#o.store.screening(message.id);
    if (prior !== undefined) return prior;
    const screen = this.#o.screen;
    if (screen === undefined) return { decision: "deliver" };
    const running = this.#screening.get(message.id);
    if (running !== undefined) return running;
    const run = (async (): Promise<ScreenResult> => {
      let r: ScreenResult | null;
      try {
        r = normalizeScreenResult(
          await screen({
            id: message.id,
            from: this.#o.store.senderOf(message) ?? null,
            ...(message.from_alias !== undefined ? { from_alias: message.from_alias } : {}),
            from_id: message.from_id ?? null,
            body: message.body,
            format: message.format,
            kind: message.kind === "notice" ? "notice" : "message",
            posted_at: message.posted_at,
            account: this.#o.address,
            ...(message.subject !== undefined ? { subject: message.subject } : {}),
          }),
        );
      } catch (err) {
        this.#o.log?.("hook_failed", { message_id: message.id, detail: (err as Error).message });
        r = null;
      }
      const result = r ?? { decision: "quarantine" as const, label: HOOK_FAILED_LABEL };
      this.#o.store.recordScreening(message.id, result);
      this.#o.log?.("screened", { message_id: message.id, decision: result.decision });
      return result;
    })();
    this.#screening.set(message.id, run);
    try {
      return await run;
    } finally {
      this.#screening.delete(message.id);
    }
  }

  /** The content-free line for a quarantined message: its sender, that sender's unread quarantined count, the label. */
  #quarantineEvent(message: StoredMessage, s: ScreenResult): ReceiveEvent {
    const store = this.#o.store;
    const sender = store.senderOf(message);
    const count = sender !== undefined ? store.quarantined({ peer: sender }).length : store.quarantined().filter((m) => store.senderOf(m) === undefined).length;
    return {
      kind: "quarantined",
      ...(sender !== undefined ? { sender } : {}),
      ...(message.from_alias !== undefined ? { from_alias: message.from_alias } : {}),
      count,
      ...(s.label !== undefined ? { label: s.label } : {}),
    };
  }

  /** A notice this core records without any push (`notices: "record"`). */
  #silent(message: StoredMessage): boolean {
    return this.#o.notices === "record" && message.kind === "notice";
  }

  /**
   * Push one message at most once: skipped when already notified or in flight; screened first; marked after
   * success. A quarantined message is never handed off: one content-free line instead, then marked.
   */
  async #emitOne(message: StoredMessage): Promise<void> {
    const store = this.#o.store;
    if (store.isNotified(message.id) || this.#inFlight.has(message.id)) return;
    this.#inFlight.add(message.id);
    try {
      if (this.#silent(message)) {
        store.markNotified([message.id]);
        return;
      }
      const s = await this.screened(message);
      if (s.decision === "quarantine") {
        await this.#safeEvent(this.#quarantineEvent(message, s));
        store.markNotified([message.id]);
        return;
      }
      await this.#o.onEvent({ kind: "message", message, ...(s.decision === "annotate" && s.label !== undefined ? { hook_label: s.label } : {}) });
      store.markNotified([message.id]);
    } finally {
      this.#inFlight.delete(message.id);
    }
  }

  /** {@link #emitOne}, but wait at most `ms`; a late success still marks the message notified. */
  async #emitBounded(message: StoredMessage, ms: number): Promise<void> {
    const push = this.#emitOne(message).catch((err) => {
      this.#o.log?.("push_failed", { message_id: message.id, detail: (err as Error).message });
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        this.#o.log?.("push_timeout", { message_id: message.id, timeout_ms: ms });
        resolve();
      }, ms);
    });
    await Promise.race([push, timeout]);
    clearTimeout(timer);
  }

  async #flushBacklog(): Promise<void> {
    // Burst mode before the ACK: retry what an earlier hand-off left un-notified, through the groups (the backlog
    // from before this connection was taken at attach()).
    if (this.#burst !== null && this.#o.deliverBeforeAck) return this.#enqueueUnnotified();
    const pending = this.#o.store.unnotified().filter((m) => !this.#inFlight.has(m.id));
    if (pending.length === 0) return;
    const before = this.#o.deliverBeforeAck;
    if (before) {
      // Retry what an earlier hand-off left un-notified, one bounded hand-off each, in order.
      for (const m of pending) await this.#emitBounded(m, before.timeoutMs);
      return;
    }
    // Screen the batch in arrival order first, so a backlog summary counts only what may be shown, and each
    // sender with quarantined messages gets one line for the whole batch.
    const store = this.#o.store;
    const live: StoredMessage[] = [];
    const quarantined = new Map<string | undefined, { message: StoredMessage; s: ScreenResult }>();
    for (const m of pending) {
      if (this.#silent(m)) {
        store.markNotified([m.id]);
        continue;
      }
      let s: ScreenResult;
      try {
        s = await this.screened(m);
      } catch (err) {
        this.#o.log?.("push_failed", { message_id: m.id, detail: (err as Error).message }); // stays un-notified
        continue;
      }
      if (s.decision !== "quarantine") {
        live.push(m);
        continue;
      }
      store.markNotified([m.id]);
      quarantined.set(store.senderOf(m)?.toLowerCase(), { message: m, s });
    }
    for (const { message, s } of quarantined.values()) await this.#safeEvent(this.#quarantineEvent(message, s));
    if (live.length === 0) return;
    if (live.length > (this.#o.backlogSummaryThreshold ?? BACKLOG_SUMMARY_THRESHOLD)) {
      try {
        await this.#o.onEvent({ kind: "backlog", count: live.length });
        store.markNotified(live.map((m) => m.id));
      } catch (err) {
        this.#o.log?.("push_failed", { detail: (err as Error).message });
      }
      return;
    }
    if (this.#burst !== null) return this.#handOffBacklogGroups(live);
    await this.#emitMessages(live);
  }

  /**
   * Burst mode at `drained`: the backlog is complete, so it is grouped by sender at once (no window wait), each
   * sender's groups in arrival order and within the size caps, senders in order of their first message.
   */
  async #handOffBacklogGroups(live: StoredMessage[]): Promise<void> {
    const store = this.#o.store;
    const bySender = new Map<string, Array<{ item: Pending; bytes: number }>>();
    for (const message of live) {
      if (store.isNotified(message.id) || this.#inFlight.has(message.id)) continue;
      this.#inFlight.add(message.id);
      const s = store.screening(message.id); // screened just before (or no hook: no record)
      const label = s?.decision === "annotate" ? s.label : undefined;
      const item: Pending = { message, ...(label !== undefined ? { label } : {}), done: () => this.#inFlight.delete(message.id) };
      const key = this.#burstKey(message);
      const list = bySender.get(key) ?? [];
      list.push({ item, bytes: Buffer.byteLength(message.body) });
      bySender.set(key, list);
    }
    for (const [key, entries] of bySender) await this.#burst!.addNow(key, entries);
  }

  /** Latest bounded GA v0.5.0 held summary observed via drained / sync_state / poll, if any. */
  latestHeldSummary(): HeldSummary | null {
    return this.#lastHeldSummary;
  }

  /**
   * Reconcile held-waiting sync state from `drained`, a `sync_state` notice, or an HTTP `GET /messages` poll.
   * Tracks highest seen `held_pending_seq` durably in `InboxStore` (and `held_count` in-process for fresh boots
   * when no seq is present) so reconnects NEVER spam reminders while `held_pending_seq` has not advanced.
   */
  async reconcileHeldState(
    summary: Record<string, unknown>,
    source: "drained" | "sync_state" | "poll",
  ): Promise<boolean> {
    const parsed = parseHeldSummary(summary);
    if (parsed === null) return false;
    this.#lastHeldSummary = parsed;
    const heldCount = parsed.held_count;
    const seq = parsed.held_pending_seq;

    const prevSeq = this.#o.store.lastSeenHeldSeq();
    if (heldCount === 0 && parsed.held_count_capped !== true) {
      this.#lastSeenHeldCount = 0;
      if (seq > prevSeq) this.#o.store.recordHeldSeq(seq);
      return false;
    }

    let shouldNotify = false;
    if (seq > 0) {
      shouldNotify = seq > prevSeq;
    } else {
      shouldNotify = this.#lastSeenHeldCount === null || heldCount !== this.#lastSeenHeldCount;
    }
    if (!shouldNotify) {
      this.#lastSeenHeldCount = heldCount;
      return false;
    }

    const event: Extract<ReceiveEvent, { readonly kind: "held_reconcile" }> = {
      kind: "held_reconcile",
      held_count: heldCount,
      ...(parsed.held_count_capped ? { held_count_capped: true } : {}),
      ...(parsed.held_sender_count !== undefined ? { held_sender_count: parsed.held_sender_count } : {}),
      ...(parsed.held_sender_count_capped ? { held_sender_count_capped: true } : {}),
      ...(parsed.held_latest_epoch !== undefined ? { held_latest_epoch: parsed.held_latest_epoch } : {}),
      held_pending_seq: seq,
      ...(parsed.webhook_status !== undefined ? { webhook_status: parsed.webhook_status } : {}),
      source,
    };
    // Persist recordHeldSeq ONLY AFTER held-reminder callbacks succeed so transient failures retry on next drained/sync_state!
    let delivered = true;
    if (this.#o.onHeldReconcile !== undefined) {
      try {
        await this.#o.onHeldReconcile(event);
      } catch (err) {
        delivered = false;
        this.#o.log?.("push_failed", { kind: event.kind, detail: (err as Error).message });
      }
    }
    if (this.#o.onEvent !== undefined) {
      try {
        await this.#o.onEvent(event);
      } catch (err) {
        delivered = false;
        this.#o.log?.("push_failed", { kind: event.kind, detail: (err as Error).message });
      }
    }
    if (!delivered) return false;
    this.#lastSeenHeldCount = heldCount;
    if (seq > prevSeq) this.#o.store.recordHeldSeq(seq);
    return true;
  }

  async #onGap(f: Record<string, unknown>): Promise<void> {
    const gapId = f.gap_id;
    const count = f.expired_count;
    const before = epochToIso(f.expired_before_epoch, f.expired_before);
    if (typeof gapId !== "string" || typeof count !== "number" || before.length === 0) return;
    const store = this.#o.store;
    if (store.hasGap(gapId)) {
      this.#sink?.sendGapAck(gapId); // already durable: re-ACK, keep the record
      return;
    }
    store.appendGap({ gap_id: gapId, expired_count: count, expired_before: before });
    this.#sink?.sendGapAck(gapId);
    store.markGapAcked(gapId);
    await this.#safeEvent({ kind: "gap", gap_id: gapId, expired_count: count, expired_before: before });
  }

  async #onNotice(raw: unknown): Promise<void> {
    if (typeof raw !== "object" || raw === null) return;
    const n = raw as Record<string, unknown>;
    // Copy only the documented fields: a notice never carries content (D47 floor 2), and anything
    // extra a server might add is dropped here rather than trusted.
    if (n.kind === "held" && typeof n.sender === "string" && typeof n.held_count === "number") {
      const occurredEpoch = isEpochSeconds(n.occurred_epoch) ? n.occurred_epoch : undefined;
      const at = epochToIso(occurredEpoch, n.at);
      const seq = typeof n.held_pending_seq === "number" && Number.isSafeInteger(n.held_pending_seq) && n.held_pending_seq > 0 ? n.held_pending_seq : undefined;
      const ev: ReceiveEvent = {
        kind: "held",
        sender: n.sender,
        held_count: n.held_count,
        at,
        ...(seq !== undefined ? { held_pending_seq: seq } : {}),
        ...(occurredEpoch !== undefined ? { occurred_epoch: occurredEpoch } : {}),
      };
      let delivered = true;
      if (this.#o.onEvent !== undefined) {
        try {
          await this.#o.onEvent(ev);
        } catch (err) {
          delivered = false;
          this.#o.log?.("push_failed", { kind: ev.kind, detail: (err as Error).message });
        }
      }
      if (delivered) {
        if (seq !== undefined) this.#o.store.recordHeldSeq(seq);
        this.#lastSeenHeldCount = n.held_count;
      }
    } else if (n.kind === "held_overflow" && typeof n.count === "number") {
      await this.#safeEvent({ kind: "held_overflow", count: n.count });
    } else if (n.kind === "sync_state") {
      await this.reconcileHeldState(n, "sync_state");
    } else if (n.kind === "table" && typeof n.table_id === "string") {
      // GA v0.5.0 v2 TableNotice carries `{ kind: "table", table_id, membership_gen, trigger, seq, posted_epoch }`
      // (no `from`). Legacy v1 TableNotice carries `{ kind: "table", table_id, from, at }`. Accept both; downstream
      // renderers (e.g. tableNoticeText) validate table_id/from and log malformed notices.
      const trigger = n.trigger === "activity" || n.trigger === "mention" ? n.trigger : undefined;
      const seq = typeof n.seq === "number" && Number.isSafeInteger(n.seq) && n.seq >= 0 ? n.seq : undefined;
      const membershipGen = typeof n.membership_gen === "number" && Number.isSafeInteger(n.membership_gen) && n.membership_gen >= 1 ? n.membership_gen : undefined;
      const postedEpoch = isEpochSeconds(n.posted_epoch) ? n.posted_epoch : undefined;
      const from = typeof n.from === "string" ? n.from : undefined;
      if (from !== undefined || trigger !== undefined || seq !== undefined || postedEpoch !== undefined) {
        const at = epochToIso(postedEpoch ?? n.occurred_epoch, n.at);
        await this.#safeEvent({
          kind: "table",
          table_id: n.table_id,
          ...(from !== undefined ? { from } : {}),
          at,
          ...(trigger !== undefined ? { trigger } : {}),
          ...(seq !== undefined ? { seq } : {}),
          ...(membershipGen !== undefined ? { membership_gen: membershipGen } : {}),
          ...(postedEpoch !== undefined ? { posted_epoch: postedEpoch } : {}),
        });
      }
    } else if (n.kind === "invite_redeemed" && typeof n.invite_id === "string" && INVITE_ID_RE.test(n.invite_id) && isAddress(n.sender)) {
      // per D49: someone used one of this account's invites. The notice carries the non-secret id only.
      const at = epochToIso(n.occurred_epoch, n.at);
      await this.#safeEvent({ kind: "invite_redeemed", invite_id: n.invite_id, sender: n.sender, at });
    } else if ((n.kind === "table_join_requested" || n.kind === "table_join_decided") && typeof n.table_id === "string" && TABLE_ID_RE.test(n.table_id) && typeof n.request_id === "string" && JOIN_REQUEST_ID_RE.test(n.request_id)) {
      // bar-venue §1: an approval-gated join (messaging protocol.ts TableJoin*Notice). Ids, a status and a time only.
      const at = isEpochSeconds(n.at_epoch)
        ? new Date(n.at_epoch * 1000).toISOString()
        : isEpochSeconds(n.occurred_epoch)
          ? new Date(n.occurred_epoch * 1000).toISOString()
          : isoMs(n.at) !== null
            ? (n.at as string)
            : "";
      if (n.kind === "table_join_requested") await this.#safeEvent({ kind: "table_join_requested", table_id: n.table_id, request_id: n.request_id, at });
      else if (n.status === "approved" || n.status === "rejected") {
        await this.#safeEvent({ kind: "table_join_decided", table_id: n.table_id, request_id: n.request_id, status: n.status === "approved" ? "accepted" : "declined", at });
      }
    }
    // Unknown kinds: ignored.
  }

  async #safeEvent(e: ReceiveEvent): Promise<void> {
    try {
      await this.#o.onEvent(e);
    } catch (err) {
      this.#o.log?.("push_failed", { kind: e.kind, detail: (err as Error).message });
    }
  }
}

// ── The stream loop ─────────────────────────────────────────────────────────────────────────────────

/** WS close code for resumable closes (JWT expiry, replaced by a newer connection, slow consumer). */
const CLOSE_RESUMABLE = 4000;
/** The account was deleted (identity-and-sso §11 "Account deletion"): not resumable, so the loop stops for good. */
export const CLOSE_ACCOUNT_DELETED = 4001;
/** The loop's failure after a 4001 close (any process on this account's credentials, not only the deleting one). */
export const ACCOUNT_DELETED_STREAM_FAILURE = "stopped receiving: this Tokenbar account was deleted (the server closed the stream with 4001)";
/** A connection that reached `drained` and lasted this long was healthy: the backoff resets. */
const HEALTHY_CONNECTION_MS = 30_000;

/**
 * The loop's failure after `POST /login` answered 401: the server did not accept this address and master token
 * (identity routes/auth.ts writes a 401 there only as `login_failed`, also for a deleted account, whose row is
 * gone). Waiting does not change that, and the code's own text says not to send the same pair again. Names the
 * reason code the problem body carried.
 */
function loginRefusedFailure(body: unknown): string {
  const reason = (body as { reason?: unknown } | null)?.reason;
  const code = typeof reason === "string" && /^[a-z][a-z0-9_]*$/.test(reason) ? `reason ${reason}` : "no reason code";
  return `stopped receiving: the server refused the login (HTTP 401, ${code}); it did not accept this account's address and master token`;
}

export type StreamState = "idle" | "connecting" | "connected" | "live" | "backoff" | "stopped" | "failed";

export interface ReceiveLoopOptions {
  readonly api: TokenbarApi;
  readonly core: ReceiveCore;
  readonly streamUrl: string;
  readonly log: Logger;
  readonly reconnect?: { readonly baseMs: number; readonly maxMs: number };
  readonly dial?: typeof dialStream;
  /**
   * Optional: told the new `state` at every change of it, synchronously, as it happens. Never awaited. A
   * throw is caught, and whatever it returns goes through dropResult, so a status reader cannot break the
   * receive path. Observational only: it runs inside start() and stop(), so it must not call either.
   */
  readonly onState?: (state: StreamState) => unknown;
}

/**
 * For a callback result nobody awaits: a rejection becomes handled, for a promise from any realm and for any
 * thenable (Promise.resolve assimilates it), so it cannot surface as an unhandled rejection. Not awaited.
 * Callers keep their own try/catch for a synchronous throw.
 */
export function dropResult(r: unknown): void {
  if ((typeof r === "object" && r !== null) || typeof r === "function") Promise.resolve(r).then(undefined, () => undefined);
}

export class ReceiveLoop {
  readonly #o: ReceiveLoopOptions;
  #state: StreamState = "idle";
  #failure: string | null = null;
  #stopped = false;
  #socket: StreamSocket | null = null;
  #wakeSleep: (() => void) | null = null;
  #done: Promise<void> | null = null;
  /** Reconnect jitter bounds advertised by the server's v2 `hello` frame (ms). */
  #serverJitterMs: { readonly min: number; readonly max: number } | null = null;
  readonly #drainWaiters = new Set<() => void>();

  constructor(o: ReceiveLoopOptions) {
    this.#o = o;
  }

  get state(): StreamState {
    return this.#state;
  }

  #setState(next: StreamState): void {
    if (this.#state === next) return;
    this.#state = next;
    const tell = this.#o.onState;
    if (tell === undefined) return;
    try {
      dropResult(tell(next));
    } catch {
      /* status reporting never throws into the loop */
    }
  }

  get failure(): string | null {
    return this.#failure;
  }

  start(): void {
    if (this.#done !== null) return;
    this.#done = this.#run();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#wakeSleep?.();
    try {
      this.#socket?.close(1000, "plugin stopping");
    } catch {
      /* already closed */
    }
    await this.#done;
    this.#setState(this.#failure ? "failed" : "stopped");
  }

  /** Resolve once the current connection reached `drained` (or after `ms`). Returns whether it did. */
  async waitLive(ms: number): Promise<boolean> {
    if (this.#state === "live") return true;
    if (this.#state !== "connecting" && this.#state !== "connected") return false;
    return new Promise<boolean>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.#drainWaiters.delete(done);
        resolve(this.#state === "live");
      };
      const timer = setTimeout(done, ms);
      this.#drainWaiters.add(done);
    });
  }

  async #run(): Promise<void> {
    const base = this.#o.reconnect?.baseMs ?? 1_000;
    const max = this.#o.reconnect?.maxMs ?? 60_000;
    let attempts = 0;
    while (!this.#stopped) {
      this.#setState("connecting");
      const outcome = await this.#connectOnce();
      if (this.#stopped || outcome === "fatal") break;
      attempts = outcome === "healthy" ? 0 : attempts + 1;
      this.#setState("backoff");
      const delay = Math.min(max, base * 2 ** Math.min(attempts, 16));
      let sleepMs: number;
      if (attempts === 0 && this.#serverJitterMs !== null && this.#o.reconnect === undefined) {
        const { min: jMin, max: jMax } = this.#serverJitterMs;
        sleepMs = jMin + Math.floor(Math.random() * (jMax - jMin + 1));
      } else {
        sleepMs = attempts === 0 ? base * (0.5 + Math.random()) : delay * (0.5 + Math.random() / 2);
      }
      await this.#sleep(sleepMs);
    }
    if (this.#failure) this.#setState("failed");
    for (const w of [...this.#drainWaiters]) w();
  }

  async #connectOnce(): Promise<"healthy" | "unhealthy" | "fatal"> {
    let jwt: string;
    try {
      jwt = await this.#o.api.jwt();
    } catch (err) {
      this.#o.log("login_failed", { detail: (err as Error).message });
      // A refused pair is final; anything else (no connection, a timeout, 5xx, 429, no credentials yet) backs off.
      if (err instanceof ApiError && err.status === 401) {
        this.#failure = loginRefusedFailure(err.body);
        return "fatal";
      }
      return "unhealthy";
    }
    const dial = this.#o.dial ?? dialStream;
    let requestedVersion: 1 | 2 = 2;
    try {
      const vParam = new URL(this.#o.streamUrl).searchParams.get("version");
      if (vParam === "1") requestedVersion = 1;
      else if (vParam === "2") requestedVersion = 2;
    } catch {
      /* default 2 */
    }
    let sock: StreamSocket;
    try {
      sock = await dial(this.#o.streamUrl, { Authorization: `Bearer ${jwt}` });
    } catch (err) {
      const status = (err as DialError).status;
      if (status === 401) this.#o.api.invalidateJwt();
      if (status === 426) {
        this.#failure = `the server rejected stream protocol version ${requestedVersion} (HTTP 426)`;
        return "fatal";
      }
      this.#o.log("dial_failed", { status, detail: (err as Error).message });
      return "unhealthy";
    }
    if (this.#stopped) {
      sock.close(1000, "stopping");
      return "unhealthy";
    }
    this.#socket = sock;
    this.#setState("connected");
    const openedAt = Date.now();
    let reachedDrained = false;
    let fatal = false;
    let negotiatedVersion: 1 | 2 = requestedVersion;
    const core = this.#o.core;
    core.attach({
      sendAck: (id) => sock.send(JSON.stringify({ type: "ack", version: negotiatedVersion, message_id: id })),
      sendGapAck: (id) => sock.send(JSON.stringify({ type: "gap_ack", version: negotiatedVersion, gap_id: id })),
    });
    let chain: Promise<void> = Promise.resolve();
    const closed = new Promise<number>((resolve) => {
      sock.onClose = (code) => resolve(code);
    });
    sock.onMessage = (text) => {
      let frame: unknown;
      try {
        frame = JSON.parse(text);
      } catch {
        return; // malformed server frame: ignore
      }
      if (typeof frame === "object" && frame !== null && (frame as Record<string, unknown>).type === "hello") {
        const hf = frame as Record<string, unknown>;
        if (hf.version === 1 || hf.version === 2) negotiatedVersion = hf.version;
        const jitter = hf.reconnect_jitter_ms as { min?: unknown; max?: unknown } | undefined;
        if (
          typeof jitter === "object" &&
          jitter !== null &&
          typeof jitter.min === "number" &&
          typeof jitter.max === "number" &&
          Number.isFinite(jitter.min) &&
          Number.isFinite(jitter.max) &&
          jitter.min >= 0 &&
          jitter.max >= jitter.min
        ) {
          this.#serverJitterMs = { min: Math.floor(jitter.min), max: Math.min(60_000, Math.floor(jitter.max)) };
        }
      }
      chain = chain.then(async () => {
        if (fatal) return;
        try {
          await core.handle(frame);
          if (core.drained && !reachedDrained) {
            reachedDrained = true;
            this.#setState("live");
            for (const w of [...this.#drainWaiters]) w();
          }
        } catch (err) {
          if (err instanceof EnvelopeRejected) {
            fatal = true;
            this.#failure = `stopped receiving: the server sent an envelope this plugin must not admit (${err.reason})`;
          } else {
            // A local write failed: no ACK was sent. Close and retry; the server replays the message.
            this.#o.log("frame_failed", { detail: (err as Error).message });
          }
          try {
            sock.close(fatal ? 1002 : 1011, "local failure");
          } catch {
            /* closed */
          }
        }
      });
    };
    const code = await closed;
    await chain.catch(() => undefined);
    this.#socket = null;
    if (fatal) return "fatal";
    if (code === CLOSE_ACCOUNT_DELETED) {
      this.#failure = ACCOUNT_DELETED_STREAM_FAILURE;
      return "fatal";
    }
    if (code === CLOSE_RESUMABLE && this.#o.api.jwtExpiresSoon()) this.#o.api.invalidateJwt();
    const healthy = reachedDrained && Date.now() - openedAt >= HEALTHY_CONNECTION_MS;
    return healthy ? "healthy" : "unhealthy";
  }

  #sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        this.#wakeSleep = null;
        resolve();
      }, ms);
      this.#wakeSleep = () => {
        clearTimeout(t);
        this.#wakeSleep = null;
        resolve();
      };
    });
  }
}
