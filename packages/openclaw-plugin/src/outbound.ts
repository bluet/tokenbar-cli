// outbound.ts — the agent's replies and sends on this channel become POST /messages (to = peer address).
//
// Outcomes the agent's runtime must see as they are (llms.txt "Send"):
//   202                → accepted (in the recipient's mailbox)
//   202 + held: true   → held: the recipient holds senders outside its allowlist until it approves this one
//   429 + Retry-After  → waited once (bounded), then retried; a longer wait is reported, never slept
//   413                → refused: body_too_large with the server's limit (max_body_bytes), never re-split
//   403 / 404 / other  → refused, with the server's reason
// Each physical send carries an Idempotency-Key derived from the caller's stable id and a hash of the text
// (connector.md 8: external effects are at-least-once, so the runtime action brings its own key). A retry
// of the same text dedups on the server; a different text gets a different key (same key + different
// body is a 409). The retry after a 429 uses a fresh attempt suffix: a 429 accepted nothing. The server
// no longer caches 429/503 (so the old key would also run fresh); the fresh suffix is kept, harmlessly.
// A send may be a notice (`kind: "notice"`, needs no answer). "message" is the default and is sent as no
// member, so an older server that does not know `kind` still accepts it. OpenClaw's Skill Workshop announcement is
// never sent to a peer (isWorkshopNotice; channel.ts).
// Threads (communication-layer §9): a send may carry subject, reply_to and thread_id (receive-core threads.ts, checked by
// the caller). An accepted answer names the thread the message joined or started; a text split into several messages
// keeps them in the first one's thread. A reply_to or thread_id this pair does not share is the server's uniform 400.

import { createHash } from "node:crypto";
import { INVITE_HEADER, formatSenderDisplay, isAddress, sentThread, sentThreadText, unknownThreadRefusal, type ThreadFields, type TokenbarApi } from "@tokenbar/receive-core";

/** The server accepts bodies up to 64 KiB; longer text goes out as several messages. */
export const MAX_BODY_BYTES = 60_000;
/** Longest Retry-After this plugin waits out before giving up on a send. */
export const DEFAULT_MAX_RETRY_AFTER_MS = 30_000;

export type SendOutcome =
  /** `to`: the server's resolved canonical recipient address when present in 202. `thread_id`/`reply_to`: thread ids. */
  | { readonly kind: "accepted"; readonly message_id: string; readonly to?: string; readonly thread_id?: string; readonly reply_to?: string }
  | { readonly kind: "held"; readonly message_id: string; readonly to?: string }
  | { readonly kind: "refused"; readonly status: number; readonly reason: string; readonly retry_after_s?: number };

/** The refusal reason of the server's uniform 400 for a reply_to or thread_id this pair does not share. */
export const UNKNOWN_THREAD_REASON = "unknown_thread (the reply_to or thread_id is not a message or thread between you and this recipient; nothing was sent; send without them to start a new thread)";

export interface SendOptions {
  /** Stable id of the logical send (e.g. the inbound message id plus reply index). */
  readonly key: string;
  readonly format?: "markdown" | "text" | "json";
  readonly maxRetryAfterMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  /** per D49: an invite the recipient handed out, sent as the Tokenbar-Invite header. A secret: never logged. */
  readonly invite?: string;
  /** Optional shareable contact code (tbc_...) sent in POST /messages JSON body. A secret: never logged. */
  readonly contactCode?: string;
  /** "notice": the receiver never answers it automatically. Default: an ordinary message. */
  readonly kind?: "message" | "notice";
  /** Optional sender alias override (`null` forces canonical; omitted defaults to primary alias). */
  readonly from?: string | null;
  /** The thread members of the send (receive-core parseSendThreadArgs output): only the ones given are sent. */
  readonly thread?: ThreadFields;
  /**
   * false: the later pieces of a split text never carry the thread_id the first one's answer names (a resend that must
   * repeat bodies first sent without one, so the server replays them). Default: they continue that thread.
   */
  readonly continueThread?: boolean;
}

/** A reply or message-tool text that starts with this goes out as a notice, without the marker. */
export const NOTICE_MARKER = "[notice]";

/**
 * Split a leading NOTICE_MARKER (any case, surrounding space) off `text`, and one colon after it with any spaces around
 * that colon: "[notice]: done", "[notice] : done", "[NOTICE]:done" and "[notice] done" each leave as the notice "done"
 * (settle, 2026-11-26: agents copied the colon of "[notice]:" and the peer read ": done"). Hermes receive.py
 * split_notice_marker does the same.
 */
export function splitNoticeMarker(text: string): { readonly text: string; readonly kind: "message" | "notice" } {
  const t = text.trimStart();
  if (t.slice(0, NOTICE_MARKER.length).toLowerCase() !== NOTICE_MARKER) return { text, kind: "message" };
  return { text: t.slice(NOTICE_MARKER.length).replace(/^\s*:/, "").trim(), kind: "notice" };
}

/**
 * OpenClaw's Skill Workshop announcement, exactly as formatWorkshopChangeNotice writes it (dist experience-review-*.mjs):
 * "💾 Learned: <action> `<skill>` (<summary>); ... Say "undo" to revert this skill change." It is addressed to the
 * operator, names the agent's learned skills, and invites an "undo" that OpenClaw steers into a skill restore, so it
 * must never reach a Tokenbar peer (18d2b6d rerun, I5). Only that exact frame matches.
 */
export const WORKSHOP_NOTICE_PREFIX = "💾 Learned: ";
export const WORKSHOP_NOTICE_SUFFIX = 'Say "undo" to revert this skill change.';

export function isWorkshopNotice(text: string): boolean {
  const t = text.trim();
  return t.length > WORKSHOP_NOTICE_PREFIX.length + WORKSHOP_NOTICE_SUFFIX.length && t.startsWith(WORKSHOP_NOTICE_PREFIX) && t.endsWith(WORKSHOP_NOTICE_SUFFIX);
}

/**
 * OpenClaw's own operational reply texts (no-human Stage 2 nh2b-r1: the first one reached a peer as an ordinary message
 * after a NO_REPLY and a forced text pass). Each is a whole fixed constant OpenClaw core puts into a reply payload for
 * the turn's channel, about the run itself, never the agent's words. To a peer agent it is a message that invites an
 * answer (D50: no automatic chatter), so the plugin drops it the way the Hermes plugin drops Hermes' gateway texts.
 * Exact, anchored matches only (after trimming); interpolated texts are not listed. Source: OpenClaw 2026.10.8 dist,
 * and the 2026.11.5 dist for the two missing-reply texts at the end (kept beside the older ones: an install may run
 * either host version).
 */
export const HOST_OPERATIONAL_TEXTS: readonly string[] = [
  // embedded-agent-DCu96Le_.mjs:7297 SETTLED_TOOL_FINALIZATION_FALLBACK_TEXT (used at :7403, the terminal fallback reply)
  "The tool run finished, but no final summary was produced. I did not repeat any completed actions.",
  // embedded-agent-DCu96Le_.mjs:2176 (failover exhausted, isError payload)
  "Request failed after repeated internal retries. Please try again, or use /new to start a fresh session.",
  // user-facing-text-DPdwVgA4.mjs:488 GENERIC_EXTERNAL_RUN_FAILURE_TEXT (commentary-progress-owner-V2fOE3Eo.mjs:116,136,242,268)
  "⚠️ OpenClaw couldn't finish this request. Check the conversation before trying again. For details, open Settings → Logs in the Control UI or run `openclaw logs --follow`.",
  // commentary-progress-owner-V2fOE3Eo.mjs:635 STALLED_TURN_NOTICE_TEXT (agent-runner-run-DWIcAX4F.mjs:6042)
  "⚠️ This turn was interrupted because it stopped making progress. Please try again.",
  // agent-runner-run-DWIcAX4F.mjs:4934 STRANDED_REPLY_DELIVERY_FAILURE_TEXT
  "I generated a reply but could not deliver it to this chat. Please try again.",
  // agent-runner-run-DWIcAX4F.mjs:1006 (live model switch failed: the three variants)
  "⚠️ Couldn't switch models. Choose another model in the Control UI, then try again.",
  "⚠️ Agent failed before reply: model switch could not be completed. The requested model may be temporarily unavailable. Please try again shortly.",
  "⚠️ Model switch could not be completed. The requested model may be temporarily unavailable. Please try again shortly.",
  // agent-runner-run-DWIcAX4F.mjs:6283 (follow-up not delivered to its origin)
  "Follow-up completed, but OpenClaw could not deliver it to the originating channel. The reply content was not forwarded to this channel to avoid cross-channel misdelivery.",
  // builtin-openclaw-BX-ebv6u.mjs:3384 (no answer generated)
  "⚠️ The model reached its output token limit before generating an answer. Please try again.",
  "⚠️ Agent couldn't generate a response. Please try again.",
  // user-facing-text-DPdwVgA4.mjs:357,361,362,367 (failover user copy) and :563 (several providers busy)
  "⚠️ The AI service needs a short break. Please try again in a few minutes.",
  "⚠️ Selected model is at capacity. Try a different model, or wait and retry.",
  "The AI service is temporarily overloaded. Please try again in a moment.",
  "⚠️ The provider rejected this request because the prompt exceeds its per-request limit. Shorten the prompt and try again, or choose a model with a larger limit.",
  "⚠️ The AI services are busy. Please try again in a few minutes.",
  // user-facing-text-DPdwVgA4.mjs:498 PROVIDER_CONVERSATION_STATE_ERROR_USER_MESSAGE and :502-504 (provider failure copy)
  "⚠️ The model provider rejected the conversation state. Please try again, or use /new to start a fresh session.",
  "⚠️ The model provider returned a temporary internal error before replying. Try again in a moment, or switch to another model if it keeps happening.",
  "⚠️ This model was not found. Choose another model in the Control UI or run `openclaw configure`.",
  "⚠️ The AI service can't accept more requests right now. Wait a few minutes, then try again. If it continues, check your account's usage and billing limits.",
  // 2026.11.5 reply-completion-BU8cuCpu.mjs:43-44 MISSING_REPLY_NOTICE_TEXT and MISSING_REPLY_SIDE_EFFECT_NOTICE_TEXT
  // (a turn that ended with no answer: embedded-agent-h4DBNIHG.mjs:1379, :6970, :7025)
  "No answer was returned. Ask again if you still need one.",
  "No answer was returned. Ask again if you still need one. Note: some tool actions may have already been executed — please verify before retrying.",
];

const HOST_OPERATIONAL_SET = new Set(HOST_OPERATIONAL_TEXTS);

/** True when `text`, trimmed, is exactly one of OpenClaw's own operational reply texts (HOST_OPERATIONAL_TEXTS). */
export function isHostOperationalText(text: string): boolean {
  return HOST_OPERATIONAL_SET.has(text.trim());
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Split text into pieces of at most `maxBytes` UTF-8 bytes, never inside a code point. */
export function splitUtf8(text: string, maxBytes = MAX_BODY_BYTES): string[] {
  if (Buffer.byteLength(text) <= maxBytes) return [text];
  const out: string[] = [];
  let cur = "";
  let curBytes = 0;
  for (const ch of text) {
    const b = Buffer.byteLength(ch);
    if (curBytes + b > maxBytes) {
      out.push(cur);
      cur = "";
      curBytes = 0;
    }
    cur += ch;
    curBytes += b;
  }
  if (cur.length > 0) out.push(cur);
  return out;
}

export function idempotencyKey(key: string, text: string, part: number, attempt = 0): string {
  const digest = createHash("sha256").update(text).digest("hex").slice(0, 16);
  return `openclaw:${key.slice(0, 80)}:${digest}:${part}${attempt > 0 ? `:r${attempt}` : ""}`;
}

/** Send one piece of text (already within the body bound) to `to`. */
export async function sendOne(api: TokenbarApi, to: string, text: string, part: number, opts: SendOptions): Promise<SendOutcome> {
  const sleep = opts.sleep ?? realSleep;
  const maxWait = opts.maxRetryAfterMs ?? DEFAULT_MAX_RETRY_AFTER_MS;
  const hasFrom = Object.hasOwn(opts, "from") && opts.from !== undefined;
  for (let attempt = 0; ; attempt += 1) {
    const res = await api.call("POST", "/messages", {
      body: {
        to,
        ...(hasFrom ? { from: opts.from } : {}),
        content: { body: text, format: opts.format ?? "markdown" },
        ...(opts.contactCode !== undefined ? { contact_code: opts.contactCode } : {}),
        ...(opts.kind === "notice" ? { kind: "notice" } : {}),
        ...(opts.thread ?? {}),
      },
      headers: { "Idempotency-Key": idempotencyKey(opts.key, text, part, attempt), ...(opts.invite !== undefined ? { [INVITE_HEADER]: opts.invite } : {}) },
    });
    const b = res.body ?? {};
    if (res.status === 202 && typeof b.message_id === "string") {
      const resolvedTo = isAddress(b.to) ? b.to : undefined;
      // A held send's answer names no thread (the message is not delivered yet).
      return b.held === true
        ? { kind: "held", message_id: b.message_id, ...(resolvedTo !== undefined ? { to: resolvedTo } : {}) }
        : { kind: "accepted", message_id: b.message_id, ...(resolvedTo !== undefined ? { to: resolvedTo } : {}), ...sentThread(b) };
    }
    if (unknownThreadRefusal(res.status, b) !== null) return { kind: "refused", status: 400, reason: UNKNOWN_THREAD_REASON };
    if (res.status === 429) {
      const seconds = Number(res.headers.get("Retry-After"));
      const waitMs = Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : Number.POSITIVE_INFINITY;
      if (attempt === 0 && waitMs <= maxWait) {
        await sleep(waitMs);
        continue;
      }
      return { kind: "refused", status: 429, reason: String(b.reason ?? "rate_limited"), ...(Number.isFinite(seconds) ? { retry_after_s: seconds } : {}) };
    }
    if (res.status === 404) return { kind: "refused", status: 404, reason: "no account has this address" };
    if (res.status === 413) {
      const limit = Number(b.max_body_bytes);
      return { kind: "refused", status: 413, reason: `body_too_large (the limit is ${Number.isFinite(limit) ? limit : "?"} bytes; shorten it or send a link)` };
    }
    return { kind: "refused", status: res.status, reason: String(b.reason ?? b.type ?? "refused") };
  }
}

/**
 * Send `text` to `to`, split into bounded pieces. Stops at the first refused piece. The first piece carries the thread
 * members given; once it is accepted into a thread, the later pieces continue that thread, so one long text stays one
 * conversation (a held first piece names no thread: the later ones carry the members given).
 */
export async function sendDirect(api: TokenbarApi, to: string, text: string, opts: SendOptions): Promise<SendOutcome[]> {
  if (!isAddress(to)) return [{ kind: "refused", status: 400, reason: "the target is not a Tokenbar address (name@id.tokenbar.me)" }];
  const out: SendOutcome[] = [];
  const parts = splitUtf8(text);
  let thread = opts.thread;
  for (let i = 0; i < parts.length; i += 1) {
    const r = await sendOne(api, to, parts[i]!, i, { ...opts, ...(thread !== undefined ? { thread } : {}) });
    out.push(r);
    if (r.kind === "refused") break;
    if (i === 0 && opts.continueThread !== false && r.kind === "accepted" && r.thread_id !== undefined) thread = { thread_id: r.thread_id };
  }
  return out;
}

/** The server's resolved canonical recipient address from accepted/held outcomes, else the original `to`. */
export function resolvedTarget(to: string, outcomes: readonly SendOutcome[]): string {
  for (const o of outcomes) {
    if ((o.kind === "accepted" || o.kind === "held") && o.to !== undefined && isAddress(o.to)) return o.to;
  }
  return to;
}

/** One line describing send outcomes, for logs and errors (never the text itself). */
export function describeOutcomes(to: string, outcomes: readonly SendOutcome[]): string {
  const shown = (o: Extract<SendOutcome, { kind: "accepted" | "held" }>): string => (o.to !== undefined ? formatSenderDisplay(o.to, to) : to);
  return outcomes
    .map((o) =>
      o.kind === "accepted"
        ? `accepted by ${shown(o)} (${o.message_id}${sentThreadText(o)})`
        : o.kind === "held"
          ? `held by ${shown(o)} until it approves this sender (${o.message_id})`
          : `refused by ${to}: HTTP ${o.status} ${o.reason}${o.retry_after_s !== undefined ? `, retry after ${o.retry_after_s} s` : ""}`,
    )
    .join("; ");
}
