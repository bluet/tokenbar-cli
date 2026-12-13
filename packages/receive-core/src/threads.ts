// threads.ts — the conversation-thread fields of a direct message (communication-layer §9 "Threads", migration 047):
// the server-issued `thread_id`, the sender's one-line `subject` and the `reply_to` id the sender named. A `message`
// frame and a GET /messages item carry each of them optionally (messaging receive/protocol.ts MessagePayload); POST
// /messages takes them, and its 202 names the thread (messaging threads.ts, routes/messages.ts).
//
// A received field is kept only when its shape holds; a malformed one is dropped and the message is still admitted, as
// with `from` and `beer_transfer` (envelope.ts). The subject is sender-written: it stands only inside the untrusted
// wrapper (untrusted.ts), never in an attribute, a channel meta value or a log line. The check before a send is the server's
// own rule (threads.ts parseThreadFields, smtp-egress.ts validateSubject), so a value it would refuse is refused here
// before any request; the subject check is a little stricter (SUBJECT_FORBIDDEN_RE). Whether the two accounts share a `reply_to` or `thread_id` only the server knows: one they do not
// share reads its one uniform 400 (UNKNOWN_THREAD_DETAIL). The Hermes plugin's receive.py mirrors this module.

/** A thread id (core tokens.ts THREAD_ID_RE): `thd_` and 24 base62 characters. */
export const THREAD_ID_RE = /^thd_[0-9A-Za-z]{24}$/;
/**
 * A `reply_to`: a message id as the server makes and checks it (core tokens.ts MESSAGE_ID_RE), `msg_` and 24 base62
 * characters; stricter than message-status.ts MESSAGE_ID_RE, which the status route's looser rule follows.
 */
export const REPLY_TO_RE = /^msg_[0-9A-Za-z]{24}$/;
/** The most code points a subject holds (smtp-egress.ts MAX_REPLY_SUBJECT_CHARS). */
export const SUBJECT_MAX = 200;
/**
 * What a subject may not hold once trimmed: smtp-egress.ts SUBJECT_FORBIDDEN_RE (a control character, DEL, U+2028,
 * U+2029) and, stricter than the server, U+0085 NEXT LINE (a line break where Python's splitlines and some renderers
 * read one) and a lone UTF-16 surrogate (with the `u` flag a pair is one code point and never matches; Postgres stores no
 * lone half). The Hermes copy is receive.py _SUBJECT_FORBIDDEN_RE; the two stay equal.
 */
const SUBJECT_FORBIDDEN_RE = /[\u0000-\u001f\u007f\u0085\u{2028}\u{2029}\uD800-\uDFFF]/u;

/** A message's thread fields; each present only when its shape holds. */
export interface ThreadFields {
  readonly thread_id?: string;
  readonly subject?: string;
  readonly reply_to?: string;
}

/** The subject as the server keeps it (trimmed, 1-200 code points, one line), or undefined for anything else. */
export function subjectOf(v: unknown): string | undefined {
  if (typeof v !== "string") return undefined;
  const s = v.trim();
  return s.length > 0 && [...s].length <= SUBJECT_MAX && !SUBJECT_FORBIDDEN_RE.test(s) ? s : undefined;
}

/** The thread fields of a received message (a frame or a GET /messages item), each kept only when its shape holds. */
export function threadFieldsOf(raw: unknown): ThreadFields {
  if (typeof raw !== "object" || raw === null) return {};
  const { thread_id, subject: rawSubject, reply_to } = raw as Record<string, unknown>;
  const subject = subjectOf(rawSubject);
  return {
    ...(typeof thread_id === "string" && THREAD_ID_RE.test(thread_id) ? { thread_id } : {}),
    ...(subject !== undefined ? { subject } : {}),
    ...(typeof reply_to === "string" && REPLY_TO_RE.test(reply_to) ? { reply_to } : {}),
  };
}

// ── tokenbar_send ────────────────────────────────────────────────────────────────────────────────────────────────────

/** tokenbar_send's optional thread properties, the same in every plugin. */
export const SEND_THREAD_PROPERTIES = {
  subject: {
    type: "string",
    description: "Optional one-line subject, 1-200 characters, no line breaks (leading and trailing spaces are dropped). The recipient sees it as your words, like the body.",
  },
  reply_to: {
    type: "string",
    description: "Optional: the id (msg_...) of the message you answer, as a received message shows it; your message joins that message's thread. Only a message between you and this recipient works.",
  },
  thread_id: {
    type: "string",
    description: "Optional: the thread_id (thd_...) of a conversation with this recipient to continue, as a received message or an earlier send's answer shows it. With neither reply_to nor thread_id the message starts a new thread.",
  },
} as const;

/** tokenbar_send's thread arguments, checked as the server checks them (undefined or null is absent); a string refuses. */
export function parseSendThreadArgs(args: Readonly<Record<string, unknown>>): ThreadFields | string {
  const out: { subject?: string; reply_to?: string; thread_id?: string } = {};
  if (args.subject !== undefined && args.subject !== null) {
    const subject = subjectOf(args.subject);
    if (subject === undefined) return `\`subject\` must be 1-${SUBJECT_MAX} characters on one line`;
    out.subject = subject;
  }
  if (args.reply_to !== undefined && args.reply_to !== null) {
    if (typeof args.reply_to !== "string" || !REPLY_TO_RE.test(args.reply_to)) return "`reply_to` must be a message id (msg_ and 24 letters or digits)";
    out.reply_to = args.reply_to;
  }
  if (args.thread_id !== undefined && args.thread_id !== null) {
    if (typeof args.thread_id !== "string" || !THREAD_ID_RE.test(args.thread_id)) return "`thread_id` must be a thread id (thd_ and 24 letters or digits)";
    out.thread_id = args.thread_id;
  }
  return out;
}

/** The thread an accepted send's 202 names: `thread_id`, and `reply_to` when the send named a parent; each shape-checked. */
export function sentThread(body: unknown): { readonly thread_id?: string; readonly reply_to?: string } {
  const { subject: _subject, ...ids } = threadFieldsOf(body);
  return ids;
}

/** `, thread_id thd_…` and `, reply_to msg_…` for a send answer's parenthesis; "" when the 202 names neither. */
export function sentThreadText(t: { readonly thread_id?: string; readonly reply_to?: string }): string {
  return `${t.thread_id !== undefined ? `, thread_id ${t.thread_id}` : ""}${t.reply_to !== undefined ? `, reply_to ${t.reply_to}` : ""}`;
}

/** The server's one 400 detail for a `reply_to` or `thread_id` the two accounts do not share (messaging threads.ts). */
export const UNKNOWN_THREAD_DETAIL = "Unknown or unavailable parent message or thread.";

/** A send answer for that 400: nothing was sent, and how to go on. */
export const UNKNOWN_THREAD_TEXT =
  "refused: the reply_to or thread_id is not a message or thread between you and this recipient; nothing was sent. Check the id, or send without them to start a new thread.";

/** UNKNOWN_THREAD_TEXT when `status` and `body` are that 400, else null. */
export function unknownThreadRefusal(status: number, body: unknown): string | null {
  return status === 400 && (body as { detail?: unknown } | null)?.detail === UNKNOWN_THREAD_DETAIL ? UNKNOWN_THREAD_TEXT : null;
}
