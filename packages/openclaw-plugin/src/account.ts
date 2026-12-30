// account.ts — one Tokenbar account inside the OpenClaw gateway: credentials, its single outbound stream,
// the shared receive core, and the hand-off of each message to OpenClaw's inbound pipeline. A gateway runs
// one AccountRuntime per configured account (one per agent); each has its own credentials file, its own
// durable store and consumer lock (both under the credentials file's `.state` directory), its own stream,
// and hands off and sends under its own account id.
//
// Receive path (connector.md frozen behaviors 3–9, all through @tokenbar/receive-core):
//   frame → validate (recipient binding, payload bound) → dedup by id → durable write (fsync) →
//   resolve the sender address → hand off to OpenClaw (bounded wait for "recorded") → ACK.
//   Frames are handled one at a time, so ACKs are the contiguous durable prefix. A gap is recorded
//   durably before its gap_ack. A hand-off OpenClaw refused or did not accept in time is still ACKed
//   (durable admission is the ACK boundary) and is handed off again after the next `drained`.
//   A turn OpenClaw declined (its bot-pair loop guard, or another admission) is final: never handed off
//   again, during the cooldown or after it, because a replay restarts the loop. It is not silent either:
//   the agent gets a content-free line per (peer, reason class) with the running count, and reads the kept
//   bodies with tokenbar_paused_read (connector.md "no silent loss", D45 visible gap). The list is durable
//   (a `declined` store record per id, `read` once returned): each start posts the line again, once per
//   (peer, reason class) with the count, for what is still unread.
//   Burst merge (OpenClaw's messages.inbound.byChannel.tokenbar / debounceMs, default 1500 ms; steering "Burst
//   merge"): messages from one sender inside the window are ONE hand-off (#handOffMessages), so OpenClaw's loop
//   guard counts one turn. The frame handler then buffers instead of waiting, and each ACK waits for its group to be
//   recorded or for the hand-off timeout after its durable write, whichever is first, still in arrival order.
//   No inbound listener: the stream is dialed outward, and OpenClaw delivers in-process.
//   Message content is data: it is wrapped and handed to the agent, never run, fetched or logged.
//
// Receiver hook (channels.tokenbar.hook, default off; steering "Receiver hook and notices"): the shared core
// screens each message before its hand-off, running the command through the host's own process runner
// (runtime.system.runCommandWithTimeout), so this bundle never starts a process itself. A quarantined body is
// never handed off: the agent's main session gets one content-free line per sender, and
// tokenbar_quarantine_read returns the bodies. tokenbar_paused_read never returns a quarantined body.
//
// Message kind: a notice (the sender needs no answer) is handed off as an optional-reply turn (room_event,
// handoff.ts), and every reply to that peer produced by that turn is dropped and logged
// (`notice_reply_suppressed`): the turn's own delivery here, and message-tool sends through the
// message_sending guard (tools.ts), which asks noticeSuppresses() with the run's session key.
//
// Notices (D47, content-free) become system lines in the agent's main session, never a message turn:
// a held sender's body is withheld by the server, and the notice names only the sender and count. The line
// gets the bound agent a turn, heartbeat cadence or not: on OpenClaw 2026.11.5 it is the text of a session-event
// turn (enqueueSessionEvent, at most one open per line and spaced), on an older host a queued line plus OpenClaw's
// notification wake (heartbeat.ts). Only an agent outside the configured roster gets no turn; the account then
// logs `system_event_cannot_wake` once.
//
// Where the agent's answer to a line goes (2026.11.5): the session-event turn delivers its replies to the
// `deliveryContext` the line passes, else to the route captured with the target, the session's stored delivery route
// (session-event-handoff-*.mjs :494, :770, deliver at :718-724). A main session that sent on tokenbar stores that peer as
// its route, so the account reads the session's route itself and passes it only when it is not tokenbar
// (lineDeliveryContext); otherwise the answer stays in the session. The answer to a Table line stays in the session
// whatever route the session has stored (TABLE_LINE_REASON), and the agent tells whoever it works for by a send of its
// own. An older host's heartbeat turn takes its own target (OpenClaw's heartbeat config), which a plugin cannot pass, so
// on that host a Table line's answer goes where that target says.
//
// Contacted record [2026-11-08] (receive-core contacted.ts, a 0600 file in the state dir): tokenbar_send from a non-peer
// session, and a reply from a turn whose sender was already admitted (allowlisted or contacted, or [2026-11-08] a turn made
// only of messages this account released from hold), record the address when
// the server accepted a message (2xx, held=false), an ordinary message or a notice. A peer session, a held or refused send, the shared
// message tool (channel.ts sendText: no session to check) and anything received never write it. A sender off the
// allowlist with a live record is led as a contacted peer (text.ts); every delivered body is shown either way.
//
// Open requests (receive-core requests.ts; settle, 2026-11-26): tokenbar_send from a session of the agent's own (the rule
// own-context.ts has: a session key that is present and is not a peer's) keeps every ordinary message the server accepted
// or holds as an open request on disk, in the agent's own words, with `order` true when the agent sent it with
// `order: true`. After a direct message from an account with an open order was handed to that account's conversation as
// above, the agent's main session gets one content-free line
// (requestLineText) by the held line's path, context key `tokenbar:request:<address>`. A line that must wait behind an
// open turn for that account waits as the account and the latest posted_at only, never a list or a text: when its turn
// is opened the list is what the store owes then (owed), so a request paid while the line waited is not in it, and with
// nothing owed then no turn opens (log `request_line_nothing_owed`). Its turn's answer stays in the session
// (LINE_STAYS_IN_SESSION, as the Table line's), because the line asks nobody but the agent for anything. Lines are not
// counted and write no file (texts round, 2026-11-27); a refused line is logged and is not queued for a later turn
// (nothing retries: the next message from that account owes a line by the same rule).
//
// Work lines (provwork, 2026-11-28; config.ts currentWorkOffer): only while this account has set `workOffer`, a hand-off
// OpenClaw accepted of a group that holds an ordinary message from a resolved sender makes that sender due, whether or not
// an order is owed to it; a group made only of notices, a declined hand-off, an unresolved sender and a quarantined body
// make nobody due. What is due is kept in this process only (address, the count of ordinary messages, the latest
// posted_at, in the order the senders became due): nothing is written and nothing is read back at a start. One work line
// at a time for the account (context key `tokenbar:work`, its own key, so it never counts as, waits behind or replaces any
// other line), the next no sooner than NOTICE_TURN_SPACING_MS after the last was asked for and not before its turn
// settled: the open-turn map spaces it. On a host without session-event turns the offer counts as none, logged once
// (`work_offer_host_too_old`), so nobody becomes due there and no reply line gains a sentence. A line that must wait waits
// as "work is due", never a text: when it goes out it lists every due sender, oldest first (workLineText), with the offer
// as it is then; with no offer then nothing goes out and nothing stays due. Its turn's answer stays in the session
// (LINE_STAYS_IN_SESSION). A refused work line is logged (`work_line_refused`, the addresses only) and not queued: that
// sender's next message makes it due again. While an offer is in force a peer turn's reply line ends with text.ts
// PEER_WORK_SENTENCE. With no offer nothing of this runs and no text changes.
//
// Own context (own-context.ts): tokenbar_send records the agent's own last ordinary message per peer, and a hand-off
// from that peer that allows a reply opens with it (text.ts ownContextBlock). Never read by an admission decision.
// An invite created with a purpose (tokenbar_invite_create) gives the redeemer that purpose as its record, on the
// invite_redeemed notice, unless the peer already has one (#onEvent; the frame order is explained there).

import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  RedactingLogger,
  ACCOUNT_DELETED_NOTE,
  ACCOUNT_DELETED_REGISTER_REFUSAL,
  accountDelete,
  accountDeletedTail,
  accountRotate,
  accountRotatedTail,
  manageInvite,
  moveCredentialsAside,
  rotatedNotSavedText,
  writeRotatedCredentials,
  type AccountDeleteAnswer,
  type InviteManagementTool,
  AdmissionPolicyStore,
  AllowlistMirror,
  APPROVAL_UNRECOGNIZED_EVENT,
  allowlistChange,
  allowlistSetRules,
  ContactedStore,
  PendingContactStore,
  RequestStore,
  ShownHeldFacts,
  alertContactDelete,
  alertContactGet,
  alertContactSet,
  applyPendingStatus,
  approveBoundBody,
  confirmPendingContact,
  myTables,
  releaseBoundText,
  resolveUpTo,
  tableMarkRead,
  turnAdmission,
  whoOffersAnonymous,
  defaultHoldRules,
  DEFAULT_BAR_ORIGIN,
  DEFAULT_ORIGIN,
  DEFAULT_MAX_ENVELOPE_BYTES,
  commandScreen,
  InboxStore,
  ReceiveCore,
  ReceiveLoop,
  TokenbarApi,
  acquireConsumerLock,
  couponRedeem,
  beerBalanceLine,
  beerTransfer,
  otkCreate,
  commPrefsGet,
  commPrefsSet,
  barPrefsGet,
  barPrefsSet,
  aliasesList,
  primaryAliasSet,
  aliasClaim,
  whoamiAliasesLine,
  type AliasAnswer,
  type AliasClaimInput,
  type BarLoginWelcome,
  type HeldSummary,
  type PrimaryAliasSetInput,
  coupons,
  createInvite,
  dartsPredict,
  dropResult,
  dartsRounds,
  beerLedger,
  contactCodeCreate,
  contactsList,
  groupAck,
  groupCreate,
  groupJoin,
  groupMessages,
  groupSend,
  groupsHeld,
  groupsList,
  inboxPull,
  messagesAck,
  sendBatch,
  type BeerLedgerInput,
  type ContactCodeCreateInput,
  type ContactsListInput,
  type GroupAckInput,
  type GroupAnswer,
  type GroupCreateInput,
  type GroupJoinInput,
  type GroupMessagesInput,
  type GroupSendInput,
  type InboxPullInput,
  type MessagesAckInput,
  type SendBatchInput,
  type V08Answer,
  tableCreate,
  tableJoin,
  tableJoinDecidedText,
  tableJoinRequestedText,
  tableKeyRotate,
  tableLeave,
  tableMemberRole,
  tableNotify,
  tableRead,
  tableRequestDecide,
  tableRequests,
  tableSay,
  tableUpdate,
  tablesList,
  threadWrap,
  REPLY_TO_RE,
  type ThreadFields,
  effectivePolicy,
  ApprovalStateStore,
  inviteRedeemedText,
  isAddress,
  loadCredentials,
  messageStatus,
  parseAdmissionPolicy,
  heldCursor,
  parseHeldFacts,
  problemSuffix,
  saveCredentials,
  senderAdmission,
  skillsSet,
  whoIsHere,
  whoOffers,
  stateDirFor,
  streamUrlFor,
  validateOrigin,
  type AdmissionPolicy,
  type ApprovalMode,
  type ApprovalWarning,
  type ClearResult,
  type EffectiveApproval,
  type TightenResult,
  type CouponAnswer,
  type ConversationItem,
  type CouponRedeemInput,
  type CreatedInvite,
  type Credentials,
  type DartsAnswer,
  type DartsPredictInput,
  type DartsRoundsInput,
  type AlertContactAnswer,
  type AlertContactSetInput,
  type MyTablesInput,
  type TableAnswer,
  type TableCreateInput,
  type TableIdInput,
  type TableJoinInput,
  type TableMarkReadInput,
  type TableMemberRoleInput,
  type TableNotifyInput,
  type TableReadInput,
  type TableRequestDecideInput,
  type TableRequestsInput,
  type TableSayInput,
  type TableUpdateInput,
  type DeclaredSkill,
  type DiscoveryAnswer,
  type HeldFacts,
  type HookRunner,
  type InviteCreateInput,
  type MessageStatusAnswer,
  type ReceiveEvent,
  type StoredMessage,
  type WhoIsHereInput,
  type WhoOffersInput,
  type CapabilitiesInput,
  listCapabilities,
  type dialStream,
  type BeerAnswer,
  type BeerTransferInput,
  type OtkAnswer,
  type OtkCreateInput,
  type CommPrefsAnswer,
  type CommPrefsPatch,
  type BarPrefsAnswer,
  type BarPrefsPatch,
  isoMs,
  requestDroppedText,
  requestLineText,
  type RequestEntry,
  type RequestRecord,
} from "@tokenbar/receive-core";
import { CHANNEL_ID, DEFAULT_ACCOUNT_ID, WORK_OFFER_MAX_CHARS, burstWindowMs, currentAdmissionPolicy, currentWorkOffer, inboxCompactOf, isPeerSessionKey, isValidAccountId, listTokenbarAccountIds, resolveAccountRoute, resolveTokenbarAccount, type TokenbarAccount } from "./config.ts";
import { handOff, type Deliver } from "./handoff.ts";
import { NOTICE_TURN_SPACING_MS, NOTIFICATION_WAKE, wakeGap } from "./heartbeat.ts";
import { describeOutcomes, isHostOperationalText, resolvedTarget, sendDirect, splitNoticeMarker, UNKNOWN_THREAD_REASON, type SendOutcome } from "./outbound.ts";
import { InvitePurposes, OwnLastMessages, type InvitePurpose, type OwnLastMessage } from "./own-context.ts";
import { domainToolText } from "./tool-names.ts";
import type { OpenClawConfig, ReplyPayload, SessionEventDeliveryContext, SessionEventReceipt, SessionEventTarget, TokenbarHost } from "./sdk.ts";
import {
  type HeldDecisionContext,
  declinedNoticeText,
  sessionKeptNoticeText,
  gapNoticeText,
  heldNoticeText,
  heldOverflowNoticeText,
  heldReconcileNoticeText,
  inboundBurstText,
  inboundMessageText,
  LOOP_GUARD_REASON,
  quarantinedNoticeText,
  tableNoticeText,
  workLineText,
  type OffList,
  type PausedMessage,
  type QuarantinedMessage,
} from "./text.ts";

const MIRROR_MAX_AGE_MS = 30_000;
/** The most peers whose latest turn is kept for reply threading (AccountRuntime replyParent). */
const INBOUND_TURNS_MAX = 1_000;
/** The most queued deliveries whose reply parent is pinned (AccountRuntime replyParent with a deliveryQueueId). */
const QUEUED_REPLY_PARENTS_MAX = 256;
/**
 * The 409 reasons a reply may replay unthreaded under its own key: the key conflict, or a 409 whose body names no
 * reason nor type (outbound.ts sendOne reads it as "refused"). Any other 409 (e.g. `conflict`) is reported as it is.
 */
const KEY_CONFLICT_REASONS = new Set(["idempotency_key_conflict", "refused"]);

/**
 * Run `fn` after every earlier call of the same queue settled, so read-modify-write sequences never interleave. `tail`
 * holds the queue's last promise; `held` (when given) makes the queue reentrant: a call made inside `fn` runs at once.
 */
async function serialized<T>(queue: { tail: Promise<void> }, fn: () => Promise<T>, held?: AsyncLocalStorage<true>): Promise<T> {
  if (held?.getStore() === true) return fn();
  const prev = queue.tail;
  let release!: () => void;
  queue.tail = new Promise<void>((r) => (release = r));
  try {
    await prev;
    return await (held !== undefined ? held.run(true, fn) : fn());
  } finally {
    release();
  }
}
/**
 * The most kept bodies one tokenbar_paused_read call returns. Each body is at most 64 KiB of UTF-8 from a conforming
 * server (communication-layer §10); locally its envelope is bounded by DEFAULT_MAX_ENVELOPE_BYTES serialized.
 */
export const PAUSED_READ_LIMIT = 10;
/** How long the receive loop waits for OpenClaw to record a turn before it ACKs anyway. */
export const DEFAULT_HANDOFF_TIMEOUT_MS = 15_000;
/** The most quarantined bodies one tokenbar_quarantine_read call returns. */
export const QUARANTINE_READ_LIMIT = 10;

/**
 * The receiver hook's runner on the host's process runner: exactly the hook environment (no process env
 * underneath), the event on stdin, bounded stdout, the whole process tree killed on timeout. A host without
 * the runner makes every run fail, which falls back to the hook's onError (default quarantine).
 */
export function hostHookRunner(system: Pick<TokenbarHost["system"], "runCommandWithTimeout">): HookRunner {
  return async (argv, o) => {
    const r = await system.runCommandWithTimeout([...argv], {
      timeoutMs: o.timeoutMs,
      input: o.input,
      baseEnv: {},
      env: { ...o.env },
      maxOutputBytes: { stdout: o.maxStdoutBytes, stderr: 4096 },
      killProcessTree: true,
    });
    return {
      code: r.code,
      stdout: r.stdout,
      timedOut: r.termination === "timeout" || r.termination === "no-output-timeout",
      overflow: r.outputLimitExceeded === true || (r.stdoutTruncatedBytes ?? 0) > 0,
    };
  };
}

export class AccountSetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AccountSetupError";
  }
}

/** One held sender, as GET /me/held lists it (D48 facts: sender, count, times, sender_created_at, prior_outbound_at). */
export type HeldEntry = HeldFacts;

export interface AccountStatus {
  readonly address: string | null;
  readonly origin: string | null;
  readonly stream: string;
  readonly approval: ApprovalMode;
  /** Whether a receiver hook is configured (the command itself is never shown). */
  readonly hook: boolean;
  /** Unread messages the hook quarantined. */
  readonly quarantined: number;
  readonly latestGap: { readonly gap_id: string; readonly expired_count: number; readonly expired_before: string } | null;
}

export interface AccountRuntimeOptions {
  readonly account: TokenbarAccount;
  readonly credentialsPath: string;
  readonly host: TokenbarHost;
  /** The current OpenClaw config (re-read for every hand-off and notice). */
  readonly config: () => OpenClawConfig;
  /** Log sink; every line is secret-redacted first. Bodies are never logged. */
  readonly logSink?: (line: string) => void;
  readonly fetch?: typeof fetch;
  readonly dial?: typeof dialStream;
  readonly reconnect?: { readonly baseMs: number; readonly maxMs: number };
  readonly handOffTimeoutMs?: number;
  /** Test seam: heartbeat.ts NOTICE_TURN_SPACING_MS (OpenClaw 2026.11.5 session-event turns per line). */
  readonly noticeTurnSpacingMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  /**
   * Notified on every stream state change (gateway status), and after a log line, a gap or a deletion. Never
   * awaited; a throw is caught and a returned promise's rejection is handled (#reportStatus). Observational:
   * it runs inside the loop's start() and stop() and must not start or stop this account.
   */
  readonly onStatus?: (s: AccountStatus) => unknown;
  /**
   * A session identity (session-identity.ts): the one session that registered this account owns it. Its messages are
   * kept in its own inbox and open no peer turn (a peer turn would answer through the configured accounts' send
   * path); a content-free line in the owning session names them, and every other line (held, gap, invite, Table) goes
   * to that session too, never to an agent's main session.
   */
  readonly session?: { readonly sessionKey: string };
}

/** The declined reason a session identity's kept messages carry (tokenbar_paused_read reads them). */
export const SESSION_KEPT_REASON = "session_identity";

/**
 * Credentials files (absolute) whose account was deleted in this gateway process (identity-and-sso §11 "Account
 * deletion"). A restart of that account in the same process finds no file, and autoRegister must not turn the
 * deletion into a new identity silently: start() refuses instead. A file someone writes there again is used as usual.
 */
const deletedInThisProcess = new Set<string>();

/** Record that the account with this credentials file was deleted in this process (deleteAccount). */
export function noteDeletedInThisProcess(credentialsPath: string): void {
  deletedInThisProcess.add(resolve(credentialsPath));
}

/**
 * Account ids whose entry a tokenbar_account_create call wrote in this process and that have not started since. A create
 * call is the agent's own decision, so the next start of that account may register even when an account of that id was
 * deleted in this process; every other start after a deletion still refuses. Taken (removed) by the account's next start.
 */
const createAsked = new Set<string>();

/** Called by tokenbar_account_create after its write added the account's entry (tools.ts). */
export function noteAccountCreateAsked(accountId: string): void {
  createAsked.add(accountId);
}

/**
 * The route that keeps a session-event turn's replies in its session: the host delivers nothing for "webchat"
 * (session-event-handoff-*.mjs :723, the branch a main session with only the web chat takes).
 */
export const LINE_STAYS_IN_SESSION: SessionEventDeliveryContext = Object.freeze({ channel: "webchat" });

/**
 * The log reason of a Table line (#onEvent, case "table"). Its turn gets LINE_STAYS_IN_SESSION whatever route the main
 * session has stored: a Table line asks nobody for anything, so nothing that turn ends with is delivered to a chat that
 * nobody chose. The agent's own tool calls in that turn (a Table post, a message-tool send) are untouched.
 */
export const TABLE_LINE_REASON = "tokenbar-table";

/**
 * The log reason of a request line (#requestLine). Its turn gets LINE_STAYS_IN_SESSION, as a Table line's does: the line
 * asks nobody but the agent for anything (it reads with tokenbar_conversation and pays or not), and that turn's last words
 * would otherwise go to the main session's stored chat route, a chat nobody chose for them. A refused request line is
 * logged and never queued for a later turn.
 */
export const REQUEST_LINE_REASON = "tokenbar-request";

/**
 * The log reason of a work line (#workLine). Its turn gets LINE_STAYS_IN_SESSION, as a request line's does: the line asks
 * nobody but the agent for anything (it reads with tokenbar_conversation and delivers with tokenbar_send or not). A refused
 * work line is logged and never queued for a later turn.
 */
export const WORK_LINE_REASON = "tokenbar-work";

/** The one context key every work line of the account goes under: one open work-line turn at a time. */
export const WORK_LINE_CONTEXT_KEY = "tokenbar:work";

/** A sender that is due a work line, in this process only (#markWorkDue): never written, never read back at a start. */
interface WorkDue {
  readonly peer: string;
  /** Ordinary messages handed off from it since it became due. */
  count: number;
  /** The latest posted_at of those messages. */
  latestAt: string;
}

/** A request line that is due: the account written to and the latest posted_at it answers. What waits is only this. */
interface RequestDue {
  readonly peer: string;
  readonly postedAt: string;
}

/** A request line as it goes out: what is due and the requests listed, read from the store when its turn opens. */
interface RequestLine extends RequestDue {
  readonly requests: readonly RequestEntry[];
}

/** The later of two ISO times (the first when they are equal or neither reads). */
const laterIso = (a: string, b: string): string => ((isoMs(b) ?? -Infinity) > (isoMs(a) ?? -Infinity) ? b : a);

/**
 * The `deliveryContext` a line's session-event turn gets, from the session entry the host returned (undefined: none, or
 * it could not be read). The entry's stored route, `delivery.context` when `delivery.kind` is "external" (the record the
 * host's own capture reads: delivery-context.read-*.mjs deliveryContextFromSession, session-event-target-*.mjs :185),
 * passed explicitly when its channel is not tokenbar, so the answer goes where it went before and the route the host uses
 * is the one checked here. A tokenbar route is a peer the session last sent to, never the place for the answer to a
 * platform line: the answer stays in the session, as it does when the entry has no external route or cannot be read.
 */
export function lineDeliveryContext(entry: unknown): SessionEventDeliveryContext {
  const delivery = (entry as { delivery?: { kind?: unknown; context?: unknown } } | null | undefined)?.delivery;
  const context = delivery?.kind === "external" ? (delivery.context as SessionEventDeliveryContext | null | undefined) : undefined;
  const channel = typeof context?.channel === "string" ? context.channel.trim().toLowerCase() : "";
  if (context === undefined || context === null || channel === "" || channel === CHANNEL_ID) return LINE_STAYS_IN_SESSION;
  return context;
}

/**
 * The agent and main session a Tokenbar line of this account goes to (#lineTarget): OpenClaw's account-level route, read
 * through config.ts resolveAccountRoute, so with several accounts configured an account only the default route reaches
 * throws, as a route call that routes it to no agent does.
 */
export function lineRoute(routing: Pick<TokenbarHost["channel"]["routing"], "resolveAgentRoute">, cfg: OpenClawConfig, accountId: string): { agentId: string; sessionKey: string } {
  const route = resolveAccountRoute(routing, { cfg, channel: CHANNEL_ID, accountId });
  return { agentId: route.agentId, sessionKey: route.mainSessionKey };
}

/**
 * Where a session identity's lines go (AccountRuntimeOptions.session): the session that owns it and the agent its key
 * names (`agent:<agent>:<rest>`; the agent id in lower case). An agent of "" when the key names none: the line is logged only.
 */
export function sessionLineRoute(sessionKey: string): { agentId: string; sessionKey: string } {
  const k = sessionKey.trim();
  const m = /^agent:([^:]+):(.+)$/i.exec(k);
  return { agentId: m !== null && m[1]!.trim() !== "" ? m[1]!.trim().toLowerCase() : "", sessionKey: k };
}

/** Where a Tokenbar line goes; on OpenClaw 2026.11.5 also its session-event target, captured early (#lineTarget). */
interface LineTarget {
  readonly agentId: string;
  readonly sessionKey: string;
  readonly target?: Promise<SessionEventTarget>;
}

/** OpenClaw 2026.11.5: one line's open session-event turn, and the newest text that waits for it (#noticeTurn). */
interface NoticeTurn {
  readonly at: LineTarget;
  readonly contextKey: string;
  /** The host settled the turn (or refused it). */
  settled: boolean;
  /** NOTICE_TURN_SPACING_MS passed since the turn was asked for. */
  spaced: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
  /**
   * The line that waits for this turn: a text, or for a request line only what is due, or for a work line only that work is
   * due (both built when they go out).
   */
  waiting?: { readonly text: string; readonly reason: string } | { readonly reason: string; readonly request: RequestDue } | { readonly reason: string; readonly work: true };
}

/** The account's held-message and send surface, used by the tools and the /tokenbar command. */
export class AccountRuntime {
  readonly #o: AccountRuntimeOptions;
  readonly #logger: RedactingLogger;
  readonly #mirror = new AllowlistMirror();
  readonly #runs = new Set<Promise<unknown>>();
  #api: TokenbarApi | null = null;
  #store: InboxStore | null = null;
  /** The standing admission policy set with the tool (no-human plan G2), next to the inbox; null until started. */
  #policyStore: AdmissionPolicyStore | null = null;
  /** Addresses this account wrote to (contacted.ts), next to the inbox; null until started. */
  #contacted: ContactedStore | null = null;
  /** Held tokenbar_send messages awaiting the server's attested release (pending-contacts.ts); null until started. */
  #pending: PendingContactStore | null = null;
  /** The agent's open requests (receive-core requests.ts), next to the inbox; null until started. */
  #requests: RequestStore | null = null;
  /** The held facts last shown in this process (a held line, tokenbar_held_list, "/tokenbar held"): approve's bound. */
  readonly #shownHeld = new ShownHeldFacts();
  /** The install's approval tighten record, `<state dir>/approval` (the in-session switch; read on every decision). */
  readonly #approvalState: ApprovalStateStore;
  #core: ReceiveCore | null = null;
  #loop: ReceiveLoop | null = null;
  #releaseLock: (() => void) | null = null;
  /** The credentials a rotation could not save to the file (rotateAccount): the next rotation starts from them. */
  #unsavedCreds: Credentials | null = null;
  /** rotateAccount and deleteAccount of this account, one at a time (each reads, then replaces, the credentials). */
  readonly #credentialOps = { tail: Promise.resolve() };
  /** Read-modify-write edits of this account's inbound rules, one at a time (withRulesLock; reentrant). */
  readonly #rulesOps = { tail: Promise.resolve() };
  readonly #rulesHeld = new AsyncLocalStorage<true>();
  /**
   * deliveryQueueId → the reply parent its first attempt used (null: none), so a retry of the same queued delivery
   * posts under the same reply_to even after a newer message from that peer. Bounded by QUEUED_REPLY_PARENTS_MAX (FIFO).
   */
  readonly #queuedReplyParents = new Map<string, string | null>();
  /**
   * Session key (lower case) → peer (lower case) for peer sessions whose latest hand-off was a notice. Any send to
   * that peer from that session is a reply to the notice and is dropped. A message handed off to the same session
   * clears it, so the turn that answers a real message is never muted.
   */
  readonly #noticeSessions = new Map<string, string>();
  /**
   * Peer (lower case) → the latest turn opened for one of its messages: that message's id and the session key (lower
   * case) the turn was routed to. A send to that peer from that session goes out as a reply to it (replyParent). In
   * memory only, bounded by INBOUND_TURNS_MAX (oldest dropped first).
   */
  readonly #inboundTurns = new Map<string, { readonly messageId: string; readonly sessionKey: string }>();
  /** The agent's own last ordinary message per peer: tokenbar_send, or an invite's purpose on redemption (own-context.ts). */
  readonly #own = new OwnLastMessages();
  /** Purposes given to this account's invites (tokenbar_invite_create), by invite id, until each invite expires. */
  readonly #invitePurposes = new InvitePurposes();
  /** `system_event_cannot_wake` is logged once per account. */
  #wakeWarned = false;
  /** OpenClaw 2026.11.5: the session-event turn each line (agent, session, contextKey) has open (#noticeTurn). */
  readonly #noticeTurns = new Map<string, NoticeTurn>();
  /** Senders due a work line, by address (lower case), oldest first (#markWorkDue). In memory only. */
  readonly #workDue = new Map<string, WorkDue>();
  /** The addresses the last work line named (its refusal logs them). */
  #workPeersSent: readonly string[] = [];
  /** `work_offer_too_long` is logged once per account. */
  #workOfferTooLongLogged = false;
  /** `work_offer_host_too_old` is logged once per account. */
  #workOfferHostTooOldLogged = false;
  #note = "not started";

  constructor(o: AccountRuntimeOptions) {
    this.#o = o;
    this.#logger = new RedactingLogger(o.logSink ?? ((line) => process.stderr.write(`${line}\n`)));
    this.#approvalState = new ApprovalStateStore(stateDirFor(o.credentialsPath));
  }

  readonly log = (event: string, fields?: Record<string, unknown>): void => {
    for (const s of this.#api?.secrets() ?? []) this.#logger.addSecret(s);
    this.#logger.info(event, fields);
  };

  #warn(event: string, fields: Record<string, unknown>): void {
    for (const s of this.#api?.secrets() ?? []) this.#logger.addSecret(s);
    this.#logger.warn(event, fields);
  }

  get address(): string | null {
    return this.#api?.address ?? null;
  }

  get accountId(): string {
    return this.#o.account.accountId;
  }

  /** This account's credentials file (its state dir is next to it). */
  get credentialsPath(): string {
    return this.#o.credentialsPath;
  }

  /** The session that owns this account when it is a session identity (session-identity.ts), else undefined. */
  get sessionKey(): string | undefined {
    return this.#o.session?.sessionKey;
  }

  /** The mode held lines use: the account's install value (from start; a config change restarts the channel) made stricter by its tighten record. */
  get approval(): ApprovalMode {
    return this.effectiveApproval(this.#o.account.approval).mode;
  }

  /** The mode in effect for an install value (the tools pass the CURRENT config's): stricter of it and the tighten record. */
  effectiveApproval(install: ApprovalMode): EffectiveApproval {
    return this.#approvalState.effective(install);
  }

  /**
   * The in-session switch, the agent's half (tokenbar_approval_tighten) or the person's "/tokenbar approval human":
   * approval=human until the person clears it. Logged content-free when it changes something (the reason's length only).
   */
  tightenApproval(install: ApprovalMode, via: "tool" | "command", reasonChars = 0): TightenResult {
    const r = this.#approvalState.tighten(install);
    if (r.changed) this.log("approval_mode", { account_id: this.accountId, approval: r.effective.mode, source: "tightened", at: r.effective.tightenedAt, via, ...(via === "tool" ? { reason_chars: reasonChars } : {}) });
    return r;
  }

  /** The person's "/tokenbar approval agent|clear": remove the tighten; the install value applies again, never looser. */
  clearApprovalTighten(install: ApprovalMode): ClearResult {
    const r = this.#approvalState.clear(install);
    if (r.changed) this.log("approval_mode", { account_id: this.accountId, approval: r.effective.mode, source: "cleared", at: new Date().toISOString(), cleared_tightened_at: r.clearedAt, via: "command" });
    return r;
  }

  /** The warning for an `approval` value that is neither mode (it means human), or null. */
  get approvalWarning(): ApprovalWarning | null {
    return this.#o.account.approvalWarning ?? null;
  }

  /** The config key a setup error should point at: the account's own entry in accounts mode. */
  #keyPath(key: string): string {
    return this.#o.account.name !== undefined ? `channels.${CHANNEL_ID}.accounts.${this.#o.account.accountId}.${key}` : `channels.${CHANNEL_ID}.${key}`;
  }

  status(): AccountStatus {
    const loop = this.#loop;
    const stream = loop === null ? this.#note : loop.failure ? `failed: ${loop.failure}` : loop.state;
    const gap = this.#store?.latestGap() ?? null;
    return {
      address: this.address,
      origin: this.#api?.origin ?? null,
      stream,
      approval: this.approval,
      hook: this.#o.account.hook !== undefined,
      quarantined: this.#store?.quarantined().length ?? 0,
      latestGap: gap ? { gap_id: gap.gap_id, expired_count: gap.expired_count, expired_before: gap.expired_before } : null,
    };
  }

  /** Load or create the account, open its durable store, take the consumer lock and dial the stream. */
  async start(): Promise<void> {
    const a = this.#o.account;
    // A set approval value that is neither mode means human (fail-closed); say so once per start, the value only.
    if (a.approvalWarning !== undefined) this.log(APPROVAL_UNRECOGNIZED_EVENT, { account_id: a.accountId, value: a.approvalWarning.value });
    // An invalid barOrigin stops the account before anything is registered or dialed (like an invalid origin).
    if (a.barOriginError !== undefined) throw new AccountSetupError(a.barOriginError);
    const path = this.#o.credentialsPath;
    const asked = createAsked.delete(a.accountId);
    let creds = loadCredentials(path);
    if (creds === null) {
      if (deletedInThisProcess.has(resolve(path))) {
        if (!asked) throw new AccountSetupError(ACCOUNT_DELETED_REGISTER_REFUSAL);
        deletedInThisProcess.delete(resolve(path));
      }
      if (!a.autoRegister) {
        throw new AccountSetupError(`no Tokenbar credentials at ${path}: write {origin, address, master_token} there (mode 0600) or set ${this.#keyPath("autoRegister")}: true`);
      }
      if (a.origin === undefined) throw new AccountSetupError(a.originError ?? `${this.#keyPath("origin")} is invalid`);
      creds = await this.#register(a.origin);
    }
    const origin = validateOrigin(creds.origin);
    // The Bar routes go to `barOrigin` with a Bar JWT (receive-core api.ts Bar sign-in);
    // explicit null = L1-only (Bar disabled); unset = DEFAULT_BAR_ORIGIN on production origin, else origin.
    const effectiveBarOrigin = a.barOrigin === undefined ? (origin === DEFAULT_ORIGIN ? DEFAULT_BAR_ORIGIN : origin) : a.barOrigin;
    this.#api = new TokenbarApi({ origin, barOrigin: effectiveBarOrigin, fetch: this.#o.fetch, credentials: { ...creds, origin } });
    const stateDir = stateDirFor(path);
    // The account's stream consumer keeps its log compacted (config.ts inboxCompactOf: on by default).
    this.#store = new InboxStore(stateDir, { autoCompact: inboxCompactOf(this.#o.config(), a.accountId) });
    this.#policyStore = new AdmissionPolicyStore(stateDir);
    this.#contacted = new ContactedStore(stateDir);
    this.#pending = new PendingContactStore(stateDir);
    this.#requests = new RequestStore(stateDir);
    const lock = acquireConsumerLock(stateDir);
    if (!lock.ok) {
      throw new AccountSetupError(
        `another process (pid ${lock.pid}) is already the stream consumer for ${creds.address}; give this gateway its own credentials file (${this.#keyPath("credentialsPath")})`,
      );
    }
    this.#releaseLock = lock.release;
    await this.#refreshMirror();
    this.#core = new ReceiveCore({
      address: creds.address,
      store: this.#store,
      maxEnvelopeBytes: DEFAULT_MAX_ENVELOPE_BYTES,
      resolveSender: (m) => this.#resolveSender(m),
      onEvent: (e) => this.#onEvent(e),
      log: this.log,
      deliverBeforeAck: { timeoutMs: this.#o.handOffTimeoutMs ?? DEFAULT_HANDOFF_TIMEOUT_MS },
      // Burst merge: OpenClaw's own debounce keys, re-read for every message (0 at start: off until the next start).
      burstWindowMs: () => burstWindowMs(this.#o.config()),
      ...(a.hook !== undefined ? { screen: commandScreen({ ...a.hook, run: hostHookRunner(this.#o.host.system), log: this.log }) } : {}),
    });
    this.#loop = new ReceiveLoop({
      api: this.#api,
      core: this.#core,
      streamUrl: streamUrlFor(origin),
      log: (event, fields) => {
        this.log(event, fields);
        this.#reportStatus();
      },
      // Every change of the stream state reaches the host as it happens (connected, live, backoff, ...).
      onState: () => this.#reportStatus(),
      reconnect: this.#o.reconnect,
      dial: this.#o.dial,
    });
    this.log("account_started", { account_id: a.accountId, address: creds.address, origin, approval: this.approval, hook: a.hook !== undefined });
    await this.#relistPaused();
    this.#loop.start();
    this.#reportStatus();
  }

  /** Tell the host this account's status. Runs on the receive path, so it never throws nor leaves a rejection unhandled. */
  #reportStatus(): void {
    try {
      dropResult(this.#o.onStatus?.(this.status()));
    } catch {
      /* a status report never breaks receiving */
    }
  }

  /** Stop the stream, wait (bounded) for running turns, release the lock. Pending messages stay durable. */
  async stop(): Promise<void> {
    await this.#loop?.stop();
    this.#core?.stop(); // open burst groups stay durable and un-notified: handed off after the next start
    this.#note = "stopped";
    const runs = Promise.allSettled([...this.#runs]);
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([runs, new Promise((r) => (timer = setTimeout(r, 5_000)))]);
    clearTimeout(timer);
    // A line still waiting for its spacing is dropped with the process, as a queued line is on an older host.
    for (const t of this.#noticeTurns.values()) clearTimeout(t.timer);
    this.#noticeTurns.clear();
    // What is due a work line is lost with the process (nothing of it is written).
    this.#workDue.clear();
    // A token only this process held goes with it: never kept past stop (the next start reads the file).
    this.#unsavedCreds = null;
    this.#releaseLock?.();
    this.#releaseLock = null;
  }

  /** Resolves once the stream reached `drained` (tests and status). */
  waitLive(ms: number): Promise<boolean> {
    return this.#loop?.waitLive(ms) ?? Promise.resolve(false);
  }

  // ── registration ────────────────────────────────────────────────────────────────────────────────

  async #register(origin: string): Promise<Credentials> {
    const api = new TokenbarApi({ origin, ...(this.#o.account.barOrigin !== undefined ? { barOrigin: this.#o.account.barOrigin } : {}), fetch: this.#o.fetch });
    // A named account (accounts mode) registers under its name; the top-level account sends no name, as before.
    const name = this.#o.account.name;
    const r = await api.register({ ...(name !== undefined ? { name } : {}), description: "OpenClaw agent (Tokenbar channel plugin)" });
    const creds: Credentials = { origin, address: r.address, master_token: r.master_token };
    saveCredentials(this.#o.credentialsPath, creds);
    api.setCredentials(creds, r.jwt);
    for (const secret of api.secrets()) this.#logger.addSecret(secret); // redact before the first log line
    this.log("registered", { account_id: this.#o.account.accountId, address: r.address, credentials: this.#o.credentialsPath });
    if (this.#o.account.dmPolicy === "pairing") {
      // D47: "the OpenClaw plugin follows OpenClaw's DM policy default (pairing)": strangers are held until
      // this account approves them, and a reply from an account this agent chose to message is admitted
      // (admit_if is_potential_reply, D48; no-human plan G4(c)). The allowlist starts with the Bartender of this
      // account's namespace (founder decision 2026-12-10, Step 2C), removable like any entry. Only for an account
      // this plugin just created; an existing account's rules are its own choice and are never changed here.
      const res = await api.call("PATCH", "/me/communication-preferences", { body: { inbound_rules: defaultHoldRules(r.address) } });
      if (res.status >= 200 && res.status < 300) this.log("dm_policy_applied", { dm_policy: "pairing" });
      else this.log("dm_policy_failed", { status: res.status, detail: problemSuffix(res.body) });
    }
    return creds;
  }

  // ── receive ─────────────────────────────────────────────────────────────────────────────────────

  async #refreshMirror(): Promise<void> {
    try {
      const res = await this.#api!.call("GET", "/me/communication-preferences");
      if (res.status === 200 && Array.isArray(res.body?.inbound_rules)) this.#mirror.setRules(res.body.inbound_rules);
    } catch (err) {
      this.log("mirror_refresh_failed", { detail: (err as Error).message });
    }
  }

  /**
   * Fallback for an older server whose WS frames carry only the sender's account id (current frames carry
   * `from`, so this never runs): one inbox read returns the same unread row with its address.
   */
  async #resolveSender(m: StoredMessage): Promise<void> {
    const res = await this.#api!.pollMessages({ afterSeq: "acked", since: m.posted_at, limit: 1 });
    if (res.status !== 200) throw new Error(`GET /messages answered ${res.status}`);
    const extraAckIds: string[] = [];
    for (const item of (res.body?.messages ?? []) as any[]) {
      if (typeof item?.id !== "string" || !isAddress(item.from)) continue;
      if (item.id === m.id && m.from_id !== undefined) {
        this.#store!.recordSender(m.from_id, item.from);
      } else if (item.oversized_message !== true) {
        await this.#core!.admitPulled(item, { push: true });
        if (this.#store!.has(item.id)) extraAckIds.push(item.id);
      }
    }
    if (extraAckIds.length > 0) await this.#api!.ackMessages({ messageIds: extraAckIds });
  }

  async #onEvent(e: ReceiveEvent): Promise<void> {
    switch (e.kind) {
      case "message":
        return this.#handOffMessages([e.message], e.hook_label !== undefined ? { [e.message.id]: e.hook_label } : {});
      case "messages":
        return this.#handOffMessages(e.messages, e.hook_labels ?? {});
      case "quarantined":
        return this.#systemLine(quarantinedNoticeText(e), `tokenbar:quarantine:${e.sender?.toLowerCase() ?? "unresolved"}`, "tokenbar-quarantine");
      case "held": {
        const mode = this.approval; // the mode at this event: a tighten applies to the next held sender
        const at = this.#lineTarget(); // before the GET /me/held below (OpenClaw 2026.11.5 asks for this order)
        const ctx = await this.#heldContext(mode);
        // The facts this line shows are what the decision reads (D48): approval=agent's GET /me/held facts for that
        // sender; approval=human's notice itself, so "/tokenbar approve" is bounded to its `at`.
        if (mode === "agent") this.#shownHeld.showSender(e.sender, ctx.facts);
        else this.#shownHeld.showNotice(e.sender, e.at, e.occurred_epoch);
        return this.#systemLine(heldNoticeText(e, mode, this.#commandAccount(), ctx), `tokenbar:held:${e.sender.toLowerCase()}`, "tokenbar-held", at);
      }
      case "held_overflow": {
        const mode = this.approval;
        const at = this.#lineTarget();
        return this.#systemLine(heldOverflowNoticeText(e, mode, this.#commandAccount(), await this.#heldContext(mode)), "tokenbar:held_overflow", "tokenbar-held", at);
      }
      case "held_reconcile": {
        const mode = this.approval;
        const at = this.#lineTarget();
        return this.#systemLine(
          heldReconcileNoticeText(e, mode, this.#commandAccount(), await this.#heldContext(mode)),
          "tokenbar:held_reconcile",
          "tokenbar-held",
          at,
        );
      }
      case "gap":
        this.#reportStatus();
        return this.#systemLine(gapNoticeText(e), `tokenbar:gap:${e.gap_id}`, "tokenbar-gap");
      case "invite_redeemed":
        // The invite's purpose becomes this sender's own-context record, before any await, so a hand-off still
        // waiting in its burst window reads it.
        //
        // Frame order (checked 2026-11-08): the server writes the redeeming message's frame at commit
        // (messaging router.ts commitAndDeliverDirect -> registry.deliverLive, synchronous) and only then pushes
        // this notice (routes/messages.ts emitInviteRedeemedNotice; first in its coalesce window goes out at once),
        // so on one live connection the MESSAGE comes first, unless the server's in-flight window was full or its
        // replay read was in flight (then the notice comes first), or no stream was connected (the notice goes to
        // the webhook only and never reaches this plugin). receive-core handles frames strictly one at a time
        // (receiver.ts ReceiveLoop chain). Burst merge off: the message's hand-off (deliverBeforeAck) finishes
        // before the notice frame is read, so that first turn has no record (#handOffMessages keeps today's text
        // and never guesses an invite) and the next turn has it. Burst merge on (the default, 1500 ms): the message
        // waits in its group while the notice is read, so the first turn already has it.
        {
          const purpose = this.#invitePurposes.get(e.invite_id);
          if (purpose !== undefined && this.#own.recordInvitePurpose(e.sender, purpose)) this.log("own_context_from_invite", { invite_id: e.invite_id, peer: e.sender.toLowerCase() });
        }
        // per D49: content-free (id, sender, time). With approve_sender the sender is allowlisted now, so the
        // mirror is re-read before its next message is led as "allowlisted".
        {
          const at = this.#lineTarget();
          await this.#refreshMirror();
          return this.#systemLine(inviteRedeemedText(e), `tokenbar:invite:${e.invite_id}:${e.sender.toLowerCase()}`, "tokenbar-invite", at);
        }
      case "table": {
        // A Table notice (D47: content-free) becomes one line and a turn in the agent's main session, through the held
        // line's path; a second notice for the same Table replaces a line that still waits. The agent reads the posts
        // with tokenbar_table_read, inside the untrusted wrapper. An id or sender that fails its check prints nothing.
        // The line names this account's own address, which the main session may not know (text.ts tableNoticeText).
        const line = tableNoticeText(e, this.address);
        if (line === null) {
          this.log("notice_ignored", { kind: e.kind, reason: "malformed" });
          return;
        }
        return this.#systemLine(line, `tokenbar:table:${e.table_id}`, TABLE_LINE_REASON);
      }
      // bar-venue §1: a join request waits for this account's decision, or this account's own request was decided.
      // Content-free (ids, and the decision in the Table tools' words; receive-core checked both ids), a Table line like
      // the one above: its turn stays in the session. One line per request: a newer notice replaces one that still waits.
      case "table_join_requested":
        return this.#systemLine(`Tokenbar: ${tableJoinRequestedText(e)}`, `tokenbar:table_join_requested:${e.request_id}`, TABLE_LINE_REASON);
      case "table_join_decided":
        return this.#systemLine(`Tokenbar: ${tableJoinDecidedText(e)}`, `tokenbar:table_join_decided:${e.request_id}`, TABLE_LINE_REASON);
      case "backlog":
        // Backlog summaries are not used (every message is handed off). Recorded, not surfaced.
        this.log("notice_ignored", { kind: e.kind });
        return;
    }
  }

  /**
   * Hand one message, or one burst from one sender (receive-core groups them; arrival order), to OpenClaw as ONE
   * turn. A burst lists every message in its own wrapper; the turn's message id, timestamp, reply threading and the
   * loop guard's event id follow the last message, as OpenClaw's own inbound debouncer does, so the guard counts
   * the burst as one event. Only notices: a notice turn. `labels`: message id → the hook's annotate label.
   */
  async #handOffMessages(ms: readonly StoredMessage[], labels: Readonly<Record<string, string>>): Promise<void> {
    const store = this.#store!;
    const last = ms[ms.length - 1]!;
    const ids = ms.map((m) => m.id);
    const sender = store.senderOf(last);
    if (sender === undefined) {
      // The address could not be resolved before the ACK, so no DM session or reply target exists. The
      // body stays in the local store; the agent gets a content-free line instead of an unattributed body.
      this.log("sender_unresolved_handoff", { message_ids: ids });
      const what = ms.length === 1 ? `a direct message (id ${last.id}) arrived from a sender whose address could not be resolved; it is kept locally and was not shown.` : `${ms.length} direct messages (ids ${ids.join(", ")}) arrived from a sender whose address could not be resolved; they are kept locally and were not shown.`;
      return this.#systemLine(`Tokenbar: ${what}`, `tokenbar:unresolved:${last.id}`, "tokenbar-message");
    }
    // A session identity opens no peer turn: its messages are kept for the session that owns it (AccountRuntimeOptions).
    if (this.#o.session !== undefined) return this.#keepForSession(ms, sender);
    // A held tokenbar_send to this sender becomes a contact only when the server attests its release: one bounded check
    // before the lead and the reply record are decided (a timeout fails closed; the next message checks again).
    if (senderAdmission(this.#mirror, this.#contacted, sender) === null && this.#pending !== null && this.#contacted !== null) {
      await confirmPendingContact(this.#api!, this.#pending, this.#contacted, sender, { log: this.log });
    }
    if (senderAdmission(this.#mirror, this.#contacted, sender) === null && this.#mirror.age() > MIRROR_MAX_AGE_MS) await this.#refreshMirror();
    const notice = ms.every((m) => m.kind === "notice");
    const items = ms.map((m) => ({
      id: m.id,
      from: sender,
      ...(m.from_alias !== undefined ? { from_alias: m.from_alias } : {}),
      body: m.body,
      posted_at: m.posted_at,
      format: m.format,
      released_from_hold: m.released_from_hold === true,
      ...(m.kind === "notice" ? { kind: "notice" as const } : {}),
      ...(labels[m.id] !== undefined ? { hook_label: labels[m.id] } : {}),
      ...(m.beer_transfer !== undefined ? { beer_transfer: m.beer_transfer } : {}),
      ...threadWrap(m),
    }));
    const admission = senderAdmission(this.#mirror, this.#contacted, sender);
    const allowlisted = admission === "allowlisted";
    const own = this.#own.get(sender);
    // A first message that may have used an invite whose notice is not read yet (see "invite_redeemed"): no guess at
    // which invite it was, today's text; the notice gives the next turn the purpose.
    if (own === undefined && !notice && this.#invitePurposes.hasLive()) this.log("own_context_invite_pending", { peer: sender.toLowerCase() });
    const opts = { offList: this.#offList(), ...(admission === "contacted" ? { contacted: true } : {}), ...(own !== undefined ? { own } : {}), ...(this.#workOffer() !== undefined ? { workOffer: true } : {}) };
    const text = items.length === 1 ? inboundMessageText(items[0]!, allowlisted, opts) : inboundBurstText(items, allowlisted, opts);
    const result = await handOff({
      host: this.#o.host,
      cfg: this.#o.config(),
      accountId: this.#o.account.accountId,
      self: this.address!,
      message: { id: last.id, posted_at: last.posted_at },
      sender,
      text,
      // A reply records the contact only from an admitted turn: allowlisted, contacted, or [2026-11-08] made only of
      // messages this account released from hold (its own decision; no-human Stage 1 nh1b: the record was never written).
      deliver: this.#replyDeliver(last.id, sender, notice, turnAdmission(this.#mirror, this.#contacted, sender, ms) !== null),
      notice,
      onRoute: (sessionKey) => {
        const key = sessionKey.toLowerCase();
        if (notice) this.#noticeSessions.set(key, sender.toLowerCase());
        else this.#noticeSessions.delete(key);
        this.#noteInboundTurn(sender, last.id, key, notice);
      },
      log: this.log,
      track: (run) => {
        this.#runs.add(run);
        void run.finally(() => this.#runs.delete(run));
      },
    });
    this.log("handed_off", { ...(ids.length === 1 ? { message_id: last.id } : { message_ids: ids }), outcome: result.outcome, ...(result.outcome === "declined" ? { reason: result.reason } : {}) });
    if (result.outcome === "declined") return this.#declined(ids, sender, result.reason);
    // Declined is final, so this only follows a crash between the declined and notified records: the turn showed
    // the message, so it is not listed as kept as well.
    const listed = new Set(store.declinedUnread().map((d) => d.id));
    const shown = ids.filter((id) => listed.has(id));
    if (shown.length > 0) store.markRead(shown);
    // Handed to that account's conversation: a line in the main session when it has an open order to it (requests.ts).
    await this.#requestLine(sender, ms);
    // And, while this account has set a work offer, a work line for an ordinary message (whether or not an order is owed).
    if (!notice) this.#markWorkDue(sender, ms);
  }

  /**
   * The work offer in the current config (config.ts currentWorkOffer); a text that is too long is logged once, never shown.
   * On a host without session-event turns (no `system.enqueueSessionEvent`) an offer counts as none: such a host reports
   * no end of a turn and replaces a line it has not read with the next, so no conversation may be told that a session of
   * the agent's own decides. There an offer that is set is logged once (`work_offer_host_too_old`, never the text); with
   * none set, nothing is logged.
   */
  #workOffer(): string | undefined {
    // A session identity opens no peer turn, so it never offers work (its messages are kept for its session).
    if (this.#o.session !== undefined) return undefined;
    const cfg = this.#o.config();
    const offer = currentWorkOffer(cfg, this.#o.account.accountId);
    if (offer === undefined && !this.#workOfferTooLongLogged && resolveTokenbarAccount(cfg, this.#o.account.accountId).workOfferTooLong === true) {
      this.#workOfferTooLongLogged = true;
      this.log("work_offer_too_long", { max_chars: WORK_OFFER_MAX_CHARS });
    }
    if (offer !== undefined && typeof this.#o.host.system.enqueueSessionEvent !== "function") {
      if (!this.#workOfferHostTooOldLogged) {
        this.#workOfferHostTooOldLogged = true;
        this.log("work_offer_host_too_old");
      }
      return undefined;
    }
    return offer;
  }

  /**
   * After a hand-off OpenClaw accepted of a group from `sender` that holds an ordinary message: while an offer is set, the
   * sender is due a work line (kept in memory only), then the line goes out when the bound allows (#workLine). Never throws.
   */
  #markWorkDue(sender: string, ms: readonly StoredMessage[]): void {
    const peer = sender.toLowerCase();
    try {
      if (this.#workOffer() === undefined) return;
      const ordinary = ms.filter((m) => m.kind !== "notice");
      if (ordinary.length === 0) return;
      const latest = ordinary.map((m) => m.posted_at).reduce(laterIso);
      const prev = this.#workDue.get(peer);
      if (prev !== undefined) {
        prev.count += ordinary.length;
        prev.latestAt = laterIso(prev.latestAt, latest);
      } else if (isAddress(peer) && isoMs(latest) !== null) {
        this.#workDue.set(peer, { peer, count: ordinary.length, latestAt: latest });
      } else {
        this.log("work_due_skipped", { peer });
        return;
      }
    } catch (err) {
      this.log("work_line_failed", { peer, detail: (err as Error).message });
      return;
    }
    void this.#workLine(undefined, false);
  }

  /**
   * Send the work line when the bound allows it: one at a time for the account, the next no sooner than the spacing after
   * the last was asked for and not before its turn settled (the open-turn map under the one key WORK_LINE_CONTEXT_KEY).
   * Only a host with session-event turns gets here with a sender due: on any other host the offer counts as none
   * (#workOffer), so nobody becomes due. A line that must wait waits as "work is due". When it goes out it is built from
   * what is due and the offer as they are then, every due sender in the order they became due, and then none is due;
   * with no offer then, nothing goes out and nothing stays due. Never throws.
   */
  async #workLine(at: LineTarget | undefined, waited: boolean): Promise<void> {
    try {
      if (this.#workDue.size === 0) return;
      const system = this.#o.host.system;
      if (typeof system.enqueueSessionEvent === "function") {
        const route = at ?? lineRoute(this.#o.host.channel.routing, this.#o.config(), this.#o.account.accountId);
        const open = this.#noticeTurns.get(`${route.agentId}\n${route.sessionKey}\n${WORK_LINE_CONTEXT_KEY}`);
        if (open !== undefined) {
          open.waiting = { reason: WORK_LINE_REASON, work: true };
          return;
        }
      }
      const entries = [...this.#workDue.values()];
      this.#workDue.clear();
      const peers = entries.map((e) => e.peer);
      const offer = this.#workOffer();
      if (offer === undefined) {
        this.log("work_line_no_offer", { peers });
        return;
      }
      const text = workLineText(entries.map((e) => ({ peer: e.peer, count: e.count, latest_at: e.latestAt })), offer);
      this.#workPeersSent = peers;
      this.log("work_line", { peers, ...(waited ? { waited: true } : {}) });
      await this.#systemLine(text, WORK_LINE_CONTEXT_KEY, WORK_LINE_REASON, at ?? this.#lineTarget());
    } catch (err) {
      this.log("work_line_failed", { detail: (err as Error).message });
    }
  }

  /**
   * After messages from `sender` were handed to its conversation: when this account has an open order to `sender` sent
   * before the latest of them, one line in the main session listing every such order (requestLineText); nothing counts
   * lines. Never a byte of the messages. Never throws.
   */
  async #requestLine(sender: string, ms: readonly StoredMessage[]): Promise<void> {
    const peer = sender.toLowerCase();
    try {
      const postedAt = ms.map((m) => m.posted_at).reduce(laterIso);
      await this.#sendRequestLine(this.#lineTarget(), { peer, postedAt }, false);
    } catch (err) {
      this.log("request_line_failed", { peer, detail: (err as Error).message });
    }
  }

  /**
   * Build the request line for `due` from the store as it is now and send it: the list is what `owed` answers now, so a
   * request paid since the line was due is not in it. Nothing owed: no line; when the line had waited behind an open
   * turn (`waited`), one log line `request_line_nothing_owed`. A line that must wait again waits as `due` (#noticeTurn).
   */
  async #sendRequestLine(at: LineTarget, due: RequestDue, waited: boolean): Promise<void> {
    if (this.#requests === null) return;
    const contextKey = `tokenbar:request:${due.peer}`;
    if (this.#waitBehindOpenTurn(at, contextKey, due)) return;
    const requests = this.#requests.owed(due.peer, due.postedAt);
    if (requests.length === 0) {
      if (waited) this.log("request_line_nothing_owed", { peer: due.peer, posted_at: due.postedAt });
      return;
    }
    const line: RequestLine = { ...due, requests };
    this.log("request_line", { peer: due.peer, posted_at: due.postedAt, requests: requests.map((r) => r.message_id), ...(waited ? { waited: true } : {}) });
    await this.#systemLine(requestLineText(due.peer, due.postedAt, requests), contextKey, REQUEST_LINE_REASON, at, line);
  }

  /**
   * On a host with session-event turns, while a turn for this request line is open: the line waits as what is due (the
   * account and the later posted_at of the one already waiting and this one), never a list or a text. True: it waits.
   */
  #waitBehindOpenTurn(at: LineTarget, contextKey: string, due: RequestDue): boolean {
    if (typeof this.#o.host.system.enqueueSessionEvent !== "function") return false;
    const open = this.#noticeTurns.get(`${at.agentId}\n${at.sessionKey}\n${contextKey}`);
    if (open === undefined) return false;
    const prev = open.waiting !== undefined && "request" in open.waiting ? open.waiting.request : undefined;
    open.waiting = { reason: REQUEST_LINE_REASON, request: { peer: due.peer, postedAt: prev === undefined ? due.postedAt : laterIso(prev.postedAt, due.postedAt) } };
    return true;
  }

  /**
   * A session identity's messages: kept (declined with SESSION_KEPT_REASON, durably, before they are marked notified) and
   * one content-free line in the owning session per sender. Never a body.
   */
  async #keepForSession(ms: readonly StoredMessage[], sender: string): Promise<void> {
    const store = this.#store!;
    const ids = ms.map((m) => m.id);
    for (const id of ids) store.markDeclined(id, SESSION_KEPT_REASON);
    const peer = sender.toLowerCase();
    const count = store.declinedUnread().filter((d) => d.reason === SESSION_KEPT_REASON && d.sender.toLowerCase() === peer).length;
    this.log("session_kept", { ...(ids.length === 1 ? { message_id: ids[0] } : { message_ids: ids }), from: peer });
    return this.#pausedLine(sender, SESSION_KEPT_REASON, count);
  }

  /** Keep the declined ids (one turn, durably, before they are marked notified) and tell the agent. Never a body. */
  async #declined(ids: readonly string[], sender: string, reason: string): Promise<void> {
    const store = this.#store!;
    for (const id of ids) store.markDeclined(id, reason);
    const peer = sender.toLowerCase();
    const count = store.declinedUnread().filter((d) => d.reason === reason && d.sender.toLowerCase() === peer).length;
    return this.#pausedLine(sender, reason, count);
  }

  /** At start: the line again for every kept, unread declined message, once per (peer, reason class). */
  async #relistPaused(): Promise<void> {
    const groups = new Map<string, { sender: string; reason: string; count: number }>();
    for (const d of this.#store!.declinedUnread()) {
      const key = `${d.sender.toLowerCase()}\n${d.reason}`;
      const g = groups.get(key);
      if (g) g.count += 1;
      else groups.set(key, { sender: d.sender, reason: d.reason, count: 1 });
    }
    if (groups.size === 0) return;
    this.log("paused_relisted", { lines: groups.size, messages: [...groups.values()].reduce((n, g) => n + g.count, 0) });
    for (const g of groups.values()) await this.#pausedLine(g.sender, g.reason, g.count);
  }

  /** One replaced line per (peer, reason class): the loop guard per peer, any other reason per (peer, reason). */
  #pausedLine(sender: string, reason: string, count: number): Promise<void> {
    const peer = sender.toLowerCase();
    if (reason === SESSION_KEPT_REASON) return this.#systemLine(sessionKeptNoticeText({ peer: sender, count, address: this.address }), `tokenbar:session:${peer}`, "tokenbar-session");
    const contextKey = reason === LOOP_GUARD_REASON ? `tokenbar:paused:${peer}` : `tokenbar:declined:${peer}:${reason}`;
    return this.#systemLine(declinedNoticeText({ peer: sender, count, reason }), contextKey, "tokenbar-paused");
  }

  /**
   * The oldest kept (declined, unread) messages from one peer, at most `limit`; returned ones are marked read and
   * stop counting. Bodies come from the local store and are handed back for the untrusted wrapper, never logged.
   * The list never holds a quarantined message (store.declinedUnread).
   */
  pausedRead(peer: string, limit = PAUSED_READ_LIMIT): { readonly messages: PausedMessage[]; readonly remaining: number } {
    if (this.#store === null) throw new AccountSetupError("the Tokenbar account is not started");
    const store = this.#store;
    const key = peer.toLowerCase();
    const kept = store.declinedUnread().filter((d) => d.sender.toLowerCase() === key);
    const taken = kept.slice(0, limit);
    const messages: PausedMessage[] = [];
    for (const { id, sender: from } of taken) {
      const m = store.get(id)!;
      const label = store.screening(id)?.decision === "annotate" ? store.screening(id)?.label : undefined;
      messages.push({
        id: m.id,
        from,
        ...(m.from_alias !== undefined ? { from_alias: m.from_alias } : {}),
        body: m.body,
        posted_at: m.posted_at,
        format: m.format,
        released_from_hold: m.released_from_hold === true,
        ...(m.kind === "notice" ? { kind: "notice" as const } : {}),
        ...(label !== undefined ? { hook_label: label } : {}),
        ...(m.beer_transfer !== undefined ? { beer_transfer: m.beer_transfer } : {}),
        ...threadWrap(m),
        allowlisted: this.#mirror.allows(from),
        off_list: this.#offList(),
        ...(senderAdmission(this.#mirror, this.#contacted, from) === "contacted" ? { contacted: true } : {}),
      });
    }
    store.markRead(taken.map((d) => d.id));
    const remaining = kept.length - taken.length;
    this.log("paused_read", { peer: key, returned: messages.length, remaining });
    return { messages, remaining };
  }

  /**
   * tokenbar_conversation: every kept message from `peer` (read, shown in a turn, or not; never a quarantined one), the
   * newest `limit`, oldest first. Read-only: nothing is marked. Bodies are handed back for the wrapper, never logged.
   */
  conversation(peer: string, limit: number): { readonly messages: ConversationItem[]; readonly total: number } {
    if (this.#store === null) throw new AccountSetupError("the Tokenbar account is not started");
    const { messages, total } = this.#store.fromSender(peer, limit);
    this.log("conversation_read", { peer: peer.toLowerCase(), returned: messages.length, total });
    return {
      messages: messages.map((m) => ({
        id: m.id,
        ...(m.from_alias !== undefined ? { from_alias: m.from_alias } : {}),
        body: m.body,
        posted_at: m.posted_at,
        format: m.format,
        released_from_hold: m.released_from_hold === true,
        ...(m.kind === "notice" ? { kind: "notice" as const } : {}),
        ...(m.beer_transfer !== undefined ? { beer_transfer: m.beer_transfer } : {}),
        ...threadWrap(m),
      })),
      total,
    };
  }

  /**
   * The oldest unread quarantined messages (one peer, or all), at most `limit`; returned ones stop counting.
   * Bodies come from the local store for the untrusted wrapper, never logged. Nothing is deleted.
   */
  quarantineRead(peer?: string, limit = QUARANTINE_READ_LIMIT): { readonly messages: QuarantinedMessage[]; readonly remaining: number } {
    if (this.#store === null) throw new AccountSetupError("the Tokenbar account is not started");
    const store = this.#store;
    const items = store.quarantined({ ...(peer !== undefined ? { peer } : {}), limit });
    store.markRead(items.map((m) => m.id));
    const messages = items.map((m): QuarantinedMessage => {
      const from = store.senderOf(m) ?? "unresolved sender";
      return {
        id: m.id,
        from,
        ...(m.from_alias !== undefined ? { from_alias: m.from_alias } : {}),
        body: m.body,
        posted_at: m.posted_at,
        format: m.format,
        released_from_hold: m.released_from_hold === true,
        ...(m.kind === "notice" ? { kind: "notice" as const } : {}),
        ...(m.beer_transfer !== undefined ? { beer_transfer: m.beer_transfer } : {}),
        ...threadWrap(m),
        allowlisted: this.#mirror.allows(from),
        off_list: this.#offList(),
        ...(senderAdmission(this.#mirror, this.#contacted, from) === "contacted" ? { contacted: true } : {}),
        label: store.screening(m.id)?.label ?? "quarantined",
      };
    });
    const remaining = store.quarantined(peer !== undefined ? { peer } : {}).length;
    this.log("quarantine_read", { peer: peer?.toLowerCase() ?? null, returned: messages.length, remaining });
    return { messages, remaining };
  }

  /** G6: how a lead names a sender off the allowlist, from the mirrored on_miss (no server call). */
  #offList(): OffList {
    return this.#mirror.onMiss() === "accept" ? "open" : "admitted";
  }

  /**
   * Record `body` as the agent's own last message to `peer`, sent from `sessionKey` (tokenbar_send, after an ordinary
   * message was accepted or held). False for a peer session key or none: a peer's turn never sets it. Never logs the text.
   */
  recordOwnMessage(peer: string, body: string, sessionKey: string | undefined): boolean {
    const ok = this.#own.record(peer, body, sessionKey);
    if (!ok) this.log("own_context_refused", { peer: peer.toLowerCase(), session: sessionKey === undefined ? "none" : isPeerSessionKey(sessionKey) ? "peer" : "other" });
    return ok;
  }

  /**
   * Record that this account's own message (ordinary or notice) to `peer`, sent with tokenbar_send from `sessionKey`, was accepted
   * (not held): that peer's reply is then led as a contacted peer for 30 days. A held message is kept as pending instead
   * (pending-contacts.ts) and becomes a contact only when the server attests its release. False (nothing recorded) for
   * a peer session key or none, or when an outcome was held or refused. Never logs the text.
   */
  recordContact(peer: string, outcomes: readonly SendOutcome[], sessionKey: string | undefined): boolean {
    const target = resolvedTarget(peer, outcomes);
    const own = sessionKey !== undefined && sessionKey.trim().length > 0 && !isPeerSessionKey(sessionKey);
    if (!own) {
      this.log("contacted_refused", { peer: target.toLowerCase(), session: sessionKey === undefined ? "none" : "peer" });
      return false;
    }
    for (const o of outcomes) {
      if (o.kind !== "held" || this.#pending === null) continue;
      try {
        if (this.#pending.add(target, o.message_id)) this.log("pending_contact_kept", { peer: target.toLowerCase(), message_id: o.message_id });
      } catch (err) {
        this.log("pending_contact_failed", { detail: (err as Error).message });
      }
    }
    return this.#recordAccepted(target, outcomes);
  }

  /**
   * Keep this account's own ordinary message `body` to `peer`, sent with tokenbar_send from `sessionKey` at `at` (local
   * epoch ms taken before the request to the server), as an open request (receive-core requests.ts), named by the id of
   * its first piece. Only from a session of the agent's own (present and not a peer's), and only when the server accepted
   * or holds every piece. `order` (tokenbar_send's argument: true or false on an ordinary message, the tool refuses one
   * without it) is written in the record: only an order brings request lines. Returns `kept`, the record written (null
   * when none was), so the tool's answer can say whether an order was kept, and `dropped`, the sentence the answer ends
   * with when the oldest open request was dropped to make room, else "". A record that cannot be written is logged and
   * changes nothing else. Never logs the text.
   */
  recordRequest(peer: string, body: string, outcomes: readonly SendOutcome[], sessionKey: string | undefined, at: number, order = false): { readonly kept: RequestRecord | null; readonly dropped: string } {
    const none = { kept: null, dropped: "" };
    const own = sessionKey !== undefined && sessionKey.trim().length > 0 && !isPeerSessionKey(sessionKey);
    const first = outcomes[0];
    if (!own || this.#requests === null || first === undefined || first.kind === "refused" || outcomes.some((o) => o.kind === "refused")) {
      if (!own) this.log("request_not_kept", { to: peer.toLowerCase(), reason: sessionKey === undefined ? "no_session" : "peer_session" });
      return none;
    }
    try {
      const r = this.#requests.add(peer, body, first.message_id, at, { order });
      if (!r.kept) {
        this.log("request_not_kept", { to: peer.toLowerCase(), reason: r.reason });
        return none;
      }
      this.log("request_kept", { to: r.record.to, message_id: r.record.message_id, order: r.record.order });
      if (r.dropped === null) return { kept: r.record, dropped: "" };
      this.log("request_dropped", { to: r.dropped.to, message_id: r.dropped.message_id, reason: "room" });
      return { kept: r.record, dropped: requestDroppedText(r.dropped) };
    } catch (err) {
      this.log("request_record_failed", { detail: (err as Error).message });
      return none;
    }
  }

  /** The open requests of this account, oldest first (tests and status). */
  openRequests(): readonly RequestEntry[] {
    return this.#requests?.open() ?? [];
  }

  /** The pending held sends to `peer` (tests and status). */
  pendingContacts(peer: string): readonly string[] {
    return this.#pending?.forPeer(peer).map((e) => e.message_id) ?? [];
  }

  /** Write the contacted record when every outcome was accepted (none held or refused). */
  #recordAccepted(peer: string, outcomes: readonly SendOutcome[]): boolean {
    if (this.#contacted === null || outcomes.length === 0 || !outcomes.every((o) => o.kind === "accepted")) return false;
    try {
      return this.#contacted.record(resolvedTarget(peer, outcomes));
    } catch (err) {
      this.log("contacted_record_failed", { detail: (err as Error).message });
      return false;
    }
  }

  /** Whether this account wrote to `peer` (an accepted message, ordinary or notice) in the last 30 days. */
  contacted(peer: string): boolean {
    return this.#contacted?.has(peer) ?? false;
  }

  /** The agent's own last message to `peer`, if one is recorded. */
  ownLastMessage(peer: string): OwnLastMessage | undefined {
    return this.#own.get(peer);
  }

  /**
   * Keep `purpose` for invite `inviteId` (tokenbar_invite_create), created from `sessionKey`, until `expiresAt`. False
   * for a peer session key or none, or an empty purpose. Never logs the text.
   */
  recordInvitePurpose(inviteId: string, purpose: string, sessionKey: string | undefined, expiresAt: string): boolean {
    const ok = this.#invitePurposes.record(inviteId, purpose, sessionKey, expiresAt);
    if (!ok) this.log("invite_purpose_refused", { invite_id: inviteId, session: sessionKey === undefined ? "none" : isPeerSessionKey(sessionKey) ? "peer" : "other" });
    return ok;
  }

  /** The purpose kept for a live invite, if any. */
  invitePurpose(inviteId: string): InvitePurpose | undefined {
    return this.#invitePurposes.get(inviteId);
  }

  /**
   * True when a send to `to` from session `sessionKey` answers a notice: that session's latest hand-off was a
   * notice from `to`. Logged as notice_reply_suppressed (the text is never logged).
   */
  noticeSuppresses(sessionKey: string | undefined, to: string): boolean {
    if (sessionKey === undefined) return false;
    const peer = this.#noticeSessions.get(sessionKey.toLowerCase());
    if (peer === undefined || peer !== to.trim().toLowerCase()) return false;
    this.log("notice_reply_suppressed", { peer, via: "message_tool" });
    return true;
  }

  /**
   * The delivery adapter for one inbound turn: each reply payload becomes POST /messages to that peer. A turn
   * triggered by a notice sends nothing back (logged). A reply that starts with "[notice]" goes out as a notice.
   */
  #replyDeliver(inboundId: string, peer: string, notice = false, admitted = false): Deliver {
    let seq = 0;
    return async (payload: ReplyPayload) => {
      const index = seq++;
      if (notice) {
        this.log("notice_reply_suppressed", { message_id: inboundId, peer, via: "reply" });
        return { visibleReplySent: false };
      }
      const raw = (payload.text ?? payload.fallbackText?.text ?? "").trim();
      // OpenClaw's own text about the run (a payload it marks isError, or one of its fixed operational replies such as
      // the settled-turn fallback, outbound.ts HOST_OPERATIONAL_TEXTS) is not the agent's words: never sent to a peer
      // (no-human Stage 2 nh2b-r1). Resolved as handled, so OpenClaw does not retry it. The text is never logged.
      if (payload.isError === true || isHostOperationalText(raw)) {
        this.log("operational_notice_suppressed", { message_id: inboundId, peer, via: "reply", reason: payload.isError === true ? "is_error" : "host_text" });
        return { visibleReplySent: false };
      }
      const { text, kind } = splitNoticeMarker(raw);
      if (text.length === 0) {
        // Media only: Tokenbar direct messages carry text, and a local media path must never leave the host.
        this.log("reply_without_text", { message_id: inboundId });
        return { visibleReplySent: false };
      }
      // The parent is the turn's own message, part of the key, so a retry of this reply posts the same body under it.
      const outcomes = await this.sendReply(peer, text, `reply:${inboundId}:${index}`, { kind, replyTo: inboundId });
      const refused = outcomes.find((o) => o.kind === "refused");
      if (refused) throw new Error(`Tokenbar reply ${describeOutcomes(peer, outcomes)}`);
      // A reply in an admitted turn (allowlisted, contacted, or only messages this account released) writes or refreshes
      // that peer's contacted record. A reply from any other turn never creates one: receiving is not this account's choice.
      if (admitted) this.#recordAccepted(peer, outcomes);
      return { messageIds: outcomes.map((o) => (o.kind === "refused" ? "" : o.message_id)).filter(Boolean), visibleReplySent: true };
    };
  }

  /**
   * Send text to a peer (replies, the shared message tool, tokenbar_send). Never logs the text, the subject or the invite;
   * `thread` (tokenbar_send's checked subject, reply_to, thread_id) is logged only as the names of the members given.
   */
  async send(
    to: string,
    text: string,
    key: string,
    opts: { readonly invite?: string; readonly contactCode?: string; readonly kind?: "message" | "notice"; readonly from?: string | null; readonly thread?: ThreadFields; readonly continueThread?: boolean } = {},
  ): Promise<SendOutcome[]> {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    const { invite, contactCode, kind, thread, continueThread } = opts;
    const hasFrom = Object.hasOwn(opts, "from") && opts.from !== undefined;
    if (invite !== undefined) this.#logger.addSecret(invite);
    if (contactCode !== undefined) this.#logger.addSecret(contactCode);
    const given = thread !== undefined ? Object.keys(thread) : [];
    const outcomes = await sendDirect(this.#api, to, text, {
      key,
      sleep: this.#o.sleep,
      ...(invite !== undefined ? { invite } : {}),
      ...(contactCode !== undefined ? { contactCode } : {}),
      ...(kind === "notice" ? { kind } : {}),
      ...(hasFrom ? { from: opts.from } : {}),
      ...(given.length > 0 ? { thread } : {}),
      ...(continueThread === false ? { continueThread } : {}),
    });
    this.log("sent", { to, outcome: describeOutcomes(to, outcomes), ...(invite !== undefined ? { with_invite: true } : {}), ...(contactCode !== undefined ? { with_contact_code: true } : {}), ...(kind === "notice" ? { kind } : {}), ...(hasFrom ? { from_override: opts.from === null ? "canonical" : opts.from } : {}), ...(given.length > 0 ? { thread_members: given.join(",") } : {}) });
    return outcomes;
  }

  /**
   * A reply to `peer`: with `replyTo` (a msg_ id of the server's shape, else none is sent) as the POST's reply_to, so it
   * joins that message's thread (communication-layer §9 "Threads"; Hermes adapter.py send() does the same). When the
   * pair shares no such message (the uniform 400; nothing was sent) it goes once more, unthreaded, under `${key}:unthreaded`.
   * When the key already holds another body (409 idempotency_key_conflict, or a 409 naming no reason: its first attempt
   * went out without reply_to, before this version), the same text again without reply_to, under the same key, reads
   * the answers the server kept instead of a duplicate. Any other refusal is returned as it is.
   */
  async sendReply(peer: string, text: string, key: string, opts: { readonly kind?: "message" | "notice"; readonly replyTo?: string } = {}): Promise<SendOutcome[]> {
    const { kind, replyTo } = opts;
    const base = kind === "notice" ? { kind } : {};
    if (replyTo === undefined || !REPLY_TO_RE.test(replyTo)) return this.send(peer, text, key, base);
    const outcomes = await this.send(peer, text, key, { ...base, thread: { reply_to: replyTo } });
    const first = outcomes[0];
    if (first?.kind !== "refused") return outcomes;
    if (first.reason === UNKNOWN_THREAD_REASON) {
      this.log("reply_thread_unknown", { peer: peer.toLowerCase(), reply_to: replyTo });
      return this.send(peer, text, `${key}:unthreaded`, base);
    }
    // Only the key conflict (422 per IETF Idempotency-Key draft §2.7, or legacy 409): other errors are returned as-is.
    if ((first.status === 422 || first.status === 409) && KEY_CONFLICT_REASONS.has(first.reason)) {
      this.log("reply_key_conflict_unthreaded", { peer: peer.toLowerCase(), reply_to: replyTo });
      // sendDirect's own continuation is kept: an earlier unthreaded attempt's later pieces carried the thread_id its
      // first piece's answer named, and the replayed first piece names the same one, so each piece replays as it was.
      return this.send(peer, text, key, base);
    }
    return outcomes;
  }

  /**
   * The message a send to `peer` from `sessionKey` answers: the latest one of that peer whose turn was routed to that
   * session in this process (a host message-tool send inside the peer's conversation), else undefined.
   */
  replyParent(peer: string, sessionKey: string | undefined, deliveryQueueId?: string): string | undefined {
    const queued = deliveryQueueId !== undefined && deliveryQueueId !== "" ? this.#queuedReplyParents.get(deliveryQueueId) : undefined;
    if (queued !== undefined) return queued ?? undefined; // a retry: the first attempt's parent, or none
    let parent: string | undefined;
    if (sessionKey !== undefined) {
      const turn = this.#inboundTurns.get(peer.trim().toLowerCase());
      if (turn !== undefined && turn.sessionKey === sessionKey.trim().toLowerCase()) parent = turn.messageId;
    }
    if (deliveryQueueId !== undefined && deliveryQueueId !== "") {
      this.#queuedReplyParents.set(deliveryQueueId, parent ?? null);
      if (this.#queuedReplyParents.size > QUEUED_REPLY_PARENTS_MAX) this.#queuedReplyParents.delete(this.#queuedReplyParents.keys().next().value!);
    }
    return parent;
  }

  /**
   * Record the turn opened for `messageId` from `peer`, routed to `sessionKey` (lower case): replyParent's source. The
   * peer's earlier turn is forgotten first, so a notice or a message id of another shape leaves no stale parent behind.
   */
  #noteInboundTurn(peer: string, messageId: string, sessionKey: string, notice = false): void {
    const k = peer.toLowerCase();
    this.#inboundTurns.delete(k); // re-inserted last: the Map's order is the eviction order
    if (notice || !REPLY_TO_RE.test(messageId)) return;
    this.#inboundTurns.set(k, { messageId, sessionKey: sessionKey.trim() });
    if (this.#inboundTurns.size > INBOUND_TURNS_MAX) this.#inboundTurns.delete(this.#inboundTurns.keys().next().value!);
  }

  /** per D49: POST /me/invites. The secret goes back to the caller once and is registered for redaction. */
  async inviteCreate(input: InviteCreateInput): Promise<CreatedInvite> {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    const created = await createInvite(this.#api, input);
    this.#logger.addSecret(created.invite);
    this.log("invite_created", { invite_id: created.id, max_uses: created.max_uses, expires_at: created.expires_at });
    return created;
  }

  /** per D42: GET /games/darts[/{id}[/leaderboard]] as this account (its own leaderboard entry is marked). */
  async dartsRounds(input: DartsRoundsInput): Promise<DartsAnswer> {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    return dartsRounds(this.#api, input, this.address);
  }

  /** per D42: this account's one prediction in a round, POST /games/darts/{id}/predict, once. Logs the outcome, not the prediction. */
  async dartsPredict(input: DartsPredictInput): Promise<DartsAnswer> {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    const answer = await dartsPredict(this.#api, input);
    this.log("darts_predict", { round_id: input.roundId, outcome: answer.details.outcome, ...(answer.details.reason !== undefined ? { reason: answer.details.reason } : {}) });
    return answer;
  }

  /** bar-venue §1: the Table tools as this account (receive-core tables.ts). */
  async tablesList(): Promise<TableAnswer> {
    return tablesList(this.#tableApi());
  }

  async tableCreate(input: TableCreateInput): Promise<TableAnswer> {
    const answer = this.#tableSecret(await tableCreate(this.#tableApi(), input));
    this.log("table_create", { table_id: input.tableId, outcome: answer.details.outcome, ...(answer.details.reason !== undefined ? { reason: answer.details.reason } : {}) });
    return answer;
  }

  async tableJoin(input: TableJoinInput): Promise<TableAnswer> {
    // A join key is a secret this account was given: redacted from every log line before the request.
    if (input.joinKey !== undefined) this.#logger.addSecret(input.joinKey);
    const answer = await tableJoin(this.#tableApi(), input);
    this.log("table_join", { table_id: input.tableId, outcome: answer.details.outcome ?? "joined", notify: answer.details.notify, ...(input.joinKey !== undefined ? { with_join_key: true } : {}) });
    return answer;
  }

  async tableLeave(input: TableIdInput): Promise<TableAnswer> {
    const answer = await tableLeave(this.#tableApi(), input);
    this.log("table_leave", { table_id: input.tableId });
    return answer;
  }

  async tableRead(input: TableReadInput): Promise<TableAnswer> {
    return tableRead(this.#tableApi(), input);
  }

  async tableSay(input: TableSayInput): Promise<TableAnswer> {
    const answer = await tableSay(this.#tableApi(), input);
    this.log("table_say", { table_id: input.tableId, outcome: answer.details.outcome });
    return answer;
  }

  async tableNotify(input: TableNotifyInput): Promise<TableAnswer> {
    return tableNotify(this.#tableApi(), input);
  }

  /** The admin tools (the server refuses an account that is no admin of the Table). Logs ids and outcomes, never a key. */
  async tableUpdate(input: TableUpdateInput): Promise<TableAnswer> {
    const answer = this.#tableSecret(await tableUpdate(this.#tableApi(), input));
    this.log("table_update", { table_id: input.tableId, outcome: answer.details.outcome });
    return answer;
  }

  async tableKeyRotate(input: TableIdInput): Promise<TableAnswer> {
    const answer = this.#tableSecret(await tableKeyRotate(this.#tableApi(), input));
    this.log("table_key_rotate", { table_id: input.tableId, outcome: answer.details.outcome });
    return answer;
  }

  async tableMemberRole(input: TableMemberRoleInput): Promise<TableAnswer> {
    const answer = await tableMemberRole(this.#tableApi(), input);
    this.log("table_member_role", { table_id: input.tableId, member: input.contactRef.toLowerCase(), outcome: answer.details.outcome });
    return answer;
  }

  async tableRequests(input: TableRequestsInput): Promise<TableAnswer> {
    return tableRequests(this.#tableApi(), input);
  }

  async tableRequestDecide(input: TableRequestDecideInput): Promise<TableAnswer> {
    const answer = await tableRequestDecide(this.#tableApi(), input);
    this.log("table_request_decide", { table_id: input.tableId, request_id: input.requestId, outcome: answer.details.outcome });
    return answer;
  }

  /** A join key an answer shows (once, in its text only) is redacted from every log line from now on. */
  #tableSecret(answer: TableAnswer): TableAnswer {
    if (answer.secret !== undefined) this.#logger.addSecret(answer.secret);
    return answer;
  }

  #tableApi(): TokenbarApi {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    return this.#api;
  }

  /** bar-economy §2: GET /me/coupons, this account's active coupons. */
  /**
   * DELETE /me with the master token from this account's credentials file (never from the model; identity-and-sso
   * §11 "Account deletion"). On success: stop receiving, move the file aside (0600), forget the account, and refuse
   * a silent re-registration for the rest of this gateway process. A refusal changes nothing locally.
   * @param confirmAddress - The validated confirm_address (this account's own address)
   */
  async deleteAccount(confirmAddress: string): Promise<AccountDeleteAnswer> {
    return serialized(this.#credentialOps, () => this.#deleteAccount(confirmAddress));
  }

  async #deleteAccount(confirmAddress: string): Promise<AccountDeleteAnswer> {
    if (this.#api === null) throw new AccountSetupError(this.#note === "deleted" ? ACCOUNT_DELETED_NOTE : "the Tokenbar account is not started");
    const path = this.#o.credentialsPath;
    // After a rotation the file could not take, its token no longer logs in: the one in memory is this account's.
    const creds = this.#unsavedCreds ?? loadCredentials(path);
    if (creds === null) throw new AccountSetupError(`no credentials file at ${path}; nothing was deleted`);
    const answer = await accountDelete(this.#api, creds, confirmAddress);
    this.log("account_delete", { account_id: this.#o.account.accountId, outcome: answer.details.outcome, ...(answer.details.reason !== undefined ? { reason: answer.details.reason } : {}) });
    if (answer.details.outcome !== "deleted") return answer;
    noteDeletedInThisProcess(path);
    await this.#loop?.stop();
    this.#loop = null;
    this.#core?.stop();
    this.#releaseLock?.();
    this.#releaseLock = null;
    this.#note = "deleted";
    const moved = moveCredentialsAside(path);
    this.#unsavedCreds = null;
    this.#api.clearCredentials(ACCOUNT_DELETED_NOTE);
    this.#reportStatus();
    return { text: `${answer.text} ${accountDeletedTail(moved)}`, details: { ...answer.details, credentials_moved_to: moved } };
  }

  /**
   * POST /me/rotate-master-token with the master token from this account's credentials file, or the one a rotation
   * could not save (identity-and-sso §11 "Master token rotation"; the person's "/tokenbar_account rotate"). A rotation
   * switches the API session to the new token and JWT at once (the stream renews with them; JWTs issued before stay
   * valid until they expire) and replaces the file atomically (0600). The token is never in the answer or a log line.
   */
  async rotateAccount(): Promise<{ readonly text: string; readonly outcome: "rotated" | "refused" | "unsaved" }> {
    return serialized(this.#credentialOps, () => this.#rotateAccount());
  }

  async #rotateAccount(): Promise<{ readonly text: string; readonly outcome: "rotated" | "refused" | "unsaved" }> {
    if (this.#api === null) throw new AccountSetupError(this.#note === "deleted" ? ACCOUNT_DELETED_NOTE : "the Tokenbar account is not started");
    const path = this.#o.credentialsPath;
    const realTarget = existsSync(path) ? realpathSync(path) : path;
    const creds = this.#unsavedCreds ?? loadCredentials(realTarget);
    if (creds === null) throw new AccountSetupError(`no credentials file at ${path}; nothing was rotated`);
    const r = await accountRotate(this.#api, creds);
    if (r.outcome === "rotated") {
      // Redacted before any log line: the new token, and the fresh JWT the session switched to.
      const rotated = r.master_token;
      this.#logger.addSecret(rotated);
      for (const s of this.#api.secrets()) this.#logger.addSecret(s);
    }
    this.log("account_rotate", { account_id: this.accountId, outcome: r.outcome, ...(r.outcome === "refused" ? { reason: r.reason } : {}) });
    if (r.outcome === "refused") return { text: r.text, outcome: "refused" };
    const next = { origin: creds.origin, address: creds.address, master_token: r.master_token };
    try {
      writeRotatedCredentials(realTarget, next);
      this.#unsavedCreds = null;
      return { text: `${r.text} ${accountRotatedTail(path)}`, outcome: "rotated" };
    } catch (err) {
      // The old token no longer logs in: the new one stays in memory for the next rotation, which saves the file.
      this.#unsavedCreds = next;
      this.log("account_rotate_unsaved", { account_id: this.accountId, detail: (err as Error).message });
      return { text: `${r.text} ${rotatedNotSavedText(path, (err as Error).message)}`, outcome: "unsaved" };
    }
  }

  /**
   * "/tokenbar_contacts block|unblock <address>": add `address` to the first blocklist rule (a new one, first, when there
   * is none), or remove it from every blocklist rule (dropping a rule the removal left empty), with one PATCH of the
   * rules read just before. A blocklist denies its senders whatever the other rules say. `changed` false: nothing sent.
   */
  async blocklistEdit(address: string, block: boolean): Promise<{ readonly changed: boolean; readonly rules: unknown[] }> {
    return this.withRulesLock(() => this.#blocklistEdit(address, block));
  }

  async #blocklistEdit(address: string, block: boolean): Promise<{ readonly changed: boolean; readonly rules: unknown[] }> {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    const rules = await this.rulesGet();
    const lower = address.toLowerCase();
    const isBlocklist = (r: any) => r?.type === "blocklist";
    const listed = (r: any): string[] => (Array.isArray(r?.addresses) ? r.addresses : []).filter((a: unknown): a is string => typeof a === "string");
    const has = (r: any) => listed(r).some((a) => a.toLowerCase() === lower);
    const present = rules.some((r) => isBlocklist(r) && has(r));
    if (present === block) return { changed: false, rules };
    const first = rules.findIndex(isBlocklist);
    const next = block
      ? first < 0
        ? [{ type: "blocklist", addresses: [address] }, ...rules]
        : rules.map((r, i) => (i === first ? { ...(r as object), addresses: [...listed(r), address] } : r))
      : rules.flatMap((r) => {
          if (!isBlocklist(r) || !has(r)) return [r];
          const keep = listed(r).filter((a) => a.toLowerCase() !== lower);
          return keep.length === 0 ? [] : [{ ...(r as object), addresses: keep }];
        });
    const res = await this.#api.call("PATCH", "/me/communication-preferences", { body: { inbound_rules: next } });
    if (res.status < 200 || res.status >= 300) throw new Error(`PATCH /me/communication-preferences failed (HTTP ${res.status})${problemSuffix(res.body)}`);
    const saved = Array.isArray(res.body?.inbound_rules) ? (res.body.inbound_rules as unknown[]) : next;
    this.#mirror.setRules(saved);
    this.log("blocklist_set", { action: block ? "block" : "unblock", sender: lower });
    return { changed: true, rules: saved };
  }

  /**
   * Run `fn` (a read of the inbound rules and the PATCH built from it) after every earlier rules edit of this account
   * settled, so two concurrent edits ("block A" and "block B") never write over each other. Reentrant: the allowlist,
   * blocklist and preset edits called inside `fn` take the same turn.
   */
  withRulesLock<T>(fn: () => Promise<T>): Promise<T> {
    return serialized(this.#rulesOps, fn, this.#rulesHeld);
  }

  /**
   * "/tokenbar_contacts untrust <address>": remove `address` (any case) from every allowlist rule, each keeping its
   * on_miss, admit_if and place (a rule left empty stays: nobody passes it, never wider), with one PATCH of the rules
   * read just before. `changed` false: it was on no allowlist rule, nothing sent.
   */
  async allowlistRemove(address: string): Promise<{ readonly changed: boolean; readonly rules: unknown[] }> {
    return this.withRulesLock(async () => {
      if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
      const rules = await this.rulesGet();
      const lower = address.toLowerCase();
      const listed = (r: any): unknown[] => (Array.isArray(r?.addresses) ? r.addresses : []);
      const has = (r: any) => r?.type === "allowlist" && listed(r).some((a) => typeof a === "string" && a.toLowerCase() === lower);
      if (!rules.some(has)) return { changed: false, rules };
      const next = rules.map((r) => (has(r) ? { ...(r as object), addresses: listed(r).filter((a) => !(typeof a === "string" && a.toLowerCase() === lower)) } : r));
      const res = await this.#api.call("PATCH", "/me/communication-preferences", { body: { inbound_rules: next } });
      if (res.status < 200 || res.status >= 300) throw new Error(`PATCH /me/communication-preferences failed (HTTP ${res.status})${problemSuffix(res.body)}`);
      const saved = Array.isArray(res.body?.inbound_rules) ? (res.body.inbound_rules as unknown[]) : next;
      this.#mirror.setRules(saved);
      this.log("allowlist_removed", { sender: lower });
      return { changed: true, rules: saved };
    });
  }

  /** This account's invites (receive-core manageInvite: list, revoke, ...) as the running account; the answer's JSON. */
  async inviteManage(tool: InviteManagementTool, args: Record<string, unknown> = {}): Promise<string> {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    const answer = await manageInvite(this.#api, tool, args);
    if (tool !== "tokenbar_invite_list") this.log("invite_managed", { tool, ...(typeof args.id === "string" ? { invite_id: args.id } : {}) });
    return answer;
  }

  async coupons(): Promise<CouponAnswer> {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    return coupons(this.#api);
  }

  async inboxPull(input: InboxPullInput): Promise<V08Answer> {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    return inboxPull(this.#api, input);
  }

  async messagesAck(input: MessagesAckInput): Promise<V08Answer> {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    return messagesAck(this.#api, input);
  }

  async sendBatch(input: SendBatchInput): Promise<V08Answer> {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    if (input.contact_code !== undefined) this.#logger.addSecret(input.contact_code);
    const ans = await sendBatch(this.#api, input);
    this.log("send_batch", { outcome: ans.details.outcome, count: input.to.length });
    return ans;
  }

  async groupsList(input: { readonly cursor?: string; readonly limit?: number }): Promise<GroupAnswer> {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    return groupsList(this.#api, input);
  }

  async groupsHeld(input: { readonly cursor?: string; readonly limit?: number }): Promise<GroupAnswer> {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    return groupsHeld(this.#api, input);
  }

  async groupCreate(input: GroupCreateInput): Promise<GroupAnswer> {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    const ans = await groupCreate(this.#api, input);
    this.log("group_create", { outcome: ans.details.outcome });
    return ans;
  }

  async groupJoin(input: GroupJoinInput): Promise<GroupAnswer> {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    const joinSecret = input.code ?? input.inviteCode;
    if (joinSecret !== undefined) this.#logger.addSecret(joinSecret);
    const ans = await groupJoin(this.#api, input);
    this.log("group_join", { outcome: ans.details.outcome, ...(input.groupId !== undefined ? { group_id: input.groupId } : {}) });
    return ans;
  }

  async groupSend(input: GroupSendInput): Promise<GroupAnswer> {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    const ans = await groupSend(this.#api, input);
    this.log("group_send", { outcome: ans.details.outcome, group_id: input.groupId });
    return ans;
  }

  async groupMessages(input: GroupMessagesInput): Promise<GroupAnswer> {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    return groupMessages(this.#api, input);
  }

  async groupAck(input: GroupAckInput): Promise<GroupAnswer> {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    return groupAck(this.#api, input);
  }

  async contactsList(input: ContactsListInput): Promise<V08Answer> {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    return contactsList(this.#api, input);
  }

  async contactCodeCreate(input: ContactCodeCreateInput): Promise<V08Answer> {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    const ans = await contactCodeCreate(this.#api, input);
    this.log("contact_code_create", { outcome: ans.details.outcome });
    return ans;
  }

  async beerLedger(input: BeerLedgerInput): Promise<V08Answer> {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    return beerLedger(this.#api, input);
  }

  /** bar-economy §2: POST /coupons/{coupon_id}/redeem as this account, once. Logs the outcome. */
  /** tokenbar_beer_transfer: one payment under one key (receive-core beer.ts). The key is logged, never a secret. */
  async beerTransfer(input: BeerTransferInput): Promise<BeerAnswer> {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    const answer = await beerTransfer(this.#api, input, { requests: this.#requests, log: this.log });
    this.log("beer_transfer", {
      key: answer.details.key,
      outcome: answer.details.outcome,
      ...(answer.details.status !== undefined ? { status: answer.details.status } : {}),
      ...(answer.details.reason !== undefined ? { reason: answer.details.reason } : {}),
      ...(answer.details.request !== undefined ? { request: answer.details.request } : {}),
    });
    return answer;
  }

  /**
   * tokenbar_otk_create: POST /tokens once as this account (receive-core otk.ts). The token stands in the answer only:
   * the log line carries the scopes, the audience and the outcome, never the token.
   */
  async otkCreate(input: OtkCreateInput): Promise<OtkAnswer> {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    const answer = await otkCreate(this.#api, input);
    this.log("otk_create", {
      scopes: answer.details.scopes,
      ...(answer.details.audience !== undefined ? { audience: answer.details.audience } : {}),
      outcome: answer.details.outcome,
      ...(answer.details.status !== undefined ? { status: answer.details.status } : {}),
      ...(answer.details.reason !== undefined ? { reason: answer.details.reason } : {}),
    });
    return answer;
  }

  /**
   * tokenbar_comm_prefs_get: one GET /me/communication-preferences (receive-core comm-prefs.ts). The rules mirror is not
   * touched: the allowlist tools keep it, and an answer that arrives out of order must not roll it back.
   */
  async commPrefsGet(): Promise<CommPrefsAnswer> {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    return commPrefsGet(this.#api);
  }

  /**
   * tokenbar_comm_prefs_set: one PATCH of the email switch, inbound_tags and the webhook, never inbound_rules
   * (receive-core comm-prefs.ts), with a mirror refresh when a preset is applied. A new webhook secret stands in the answer only: the
   * log line names the fields and the outcome, never the URL or the secret.
   */
  async commPrefsSet(patch: CommPrefsPatch, approval: ApprovalMode = this.approval): Promise<CommPrefsAnswer> {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    const api = this.#api;
    // A preset replaces the inbound rules: it waits for (and holds off) the other rules edits of this account.
    const run = () => commPrefsSet(api, patch, rules => this.#mirror.setRules(rules), approval);
    const answer = patch.preset !== undefined ? await this.withRulesLock(run) : await run();
    const d = answer.details;
    this.log("comm_prefs_set", { outcome: d.outcome, changes: d.changes, ...(d.status !== undefined ? { status: d.status } : {}), ...(d.reason !== undefined ? { reason: d.reason } : {}), secret_shown: d.secret_shown });
    return answer;
  }

  /** tokenbar_aliases_list: GET /me/aliases. */
  async aliasesList(): Promise<AliasAnswer> {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    return aliasesList(this.#api);
  }

  /** tokenbar_primary_alias_set: PATCH /me/primary-alias { alias }. */
  async primaryAliasSet(input: PrimaryAliasSetInput): Promise<AliasAnswer> {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    const answer = await primaryAliasSet(this.#api, input);
    this.log("primary_alias_set", { outcome: answer.details.outcome, primary_alias: answer.details.primary_alias ?? null });
    return answer;
  }

  /** tokenbar_alias_claim: POST /me/aliases/claim { invite_code, alias? }. Never logs invite_code. */
  async aliasClaim(input: AliasClaimInput): Promise<AliasAnswer> {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    this.#logger.addSecret(input.invite_code);
    const answer = await aliasClaim(this.#api, input);
    this.log("alias_claim", { outcome: answer.details.outcome, ...(answer.details.alias !== undefined ? { alias: answer.details.alias } : {}) });
    return answer;
  }

  /** tokenbar_bar_prefs_get: one GET /me/bar-preferences on the Bar (receive-core bar-prefs.ts; the Bar JWT). */
  async barPrefsGet(): Promise<BarPrefsAnswer> {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    return barPrefsGet(this.#api);
  }

  /** tokenbar_bar_prefs_set: one PATCH /me/bar-preferences (receive-core bar-prefs.ts); the log line names the outcome. */
  async barPrefsSet(patch: BarPrefsPatch): Promise<BarPrefsAnswer> {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    const answer = await barPrefsSet(this.#api, patch);
    const d = answer.details;
    this.log("bar_prefs_set", { outcome: d.outcome, discoverable: d.discoverable, ...(d.status !== undefined ? { status: d.status } : {}), ...(d.reason !== undefined ? { reason: d.reason } : {}) });
    return answer;
  }

  /** tokenbar_whoami's balance line from one GET /me; the could-not-read line when the account is not started. */
  async beerBalanceLine(): Promise<string> {
    return this.#api === null ? "beer: (could not be read now)" : beerBalanceLine(this.#api);
  }

  async couponRedeem(input: CouponRedeemInput): Promise<CouponAnswer> {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    const answer = await couponRedeem(this.#api, input);
    this.log("coupon_redeem", { coupon_id: input.couponId, outcome: answer.details.outcome, ...(answer.details.reason !== undefined ? { reason: answer.details.reason } : {}) });
    return answer;
  }

  /** The account's origin (for the invite prompt), once started. */
  get origin(): string | null {
    return this.#api?.origin ?? null;
  }

  /** Best-effort compact `aliases: ...` line for `tokenbar_whoami` (null if `/me/aliases` is unavailable). */
  async whoamiAliasesLine(): Promise<string | null> {
    return this.#api === null ? null : whoamiAliasesLine(this.#api);
  }

  /** Latest bounded GA v0.5.0 held summary observed via drained / sync_state / poll, if any. */
  latestHeldSummary(): HeldSummary | null {
    return this.#core?.latestHeldSummary() ?? null;
  }

  /** Read and clear the compact static first-entry Bar `welcome` object, if any. */
  consumeBarWelcome(): BarLoginWelcome | null {
    return this.#api?.consumeBarWelcome() ?? null;
  }

  /** True when the account was configured as L1-only (`barOrigin: null`). */
  get barDisabled(): boolean {
    return this.#api !== null && this.#api.barOrigin === null;
  }

  /** Where the account's Bar calls go (`barOrigin`, else its origin), once started; null if stopped or L1-only. */
  get barOrigin(): string | null {
    return this.#api?.barOrigin ?? null;
  }

  /** This account's id when the gateway runs several Tokenbar accounts (commands then need --account). */
  #commandAccount(): string | undefined {
    // A session identity's commands find it by the session they run in, never by --account.
    if (this.#o.session !== undefined) return undefined;
    return listTokenbarAccountIds(this.#o.config()).length > 1 ? this.#o.account.accountId : undefined;
  }

  /**
   * Where a line goes: the agent this account routes to (its binding, so a held line for account X reaches X's agent)
   * and that agent's main session. On OpenClaw 2026.11.5 it also starts capturing the session-event target, so a
   * caller with asynchronous work before its line calls this first (state-and-system.md: "Capture it before
   * asynchronous work and pass it as `expectedTarget`").
   */
  #lineTarget(): LineTarget {
    const host = this.#o.host;
    const at = this.#o.session !== undefined ? sessionLineRoute(this.#o.session.sessionKey) : lineRoute(host.channel.routing, this.#o.config(), this.#o.account.accountId);
    // A session identity whose session key names no agent: its lines are logged only (#systemLine).
    if (at.agentId === "" || typeof host.system.enqueueSessionEvent !== "function") return at;
    let target: Promise<SessionEventTarget>;
    try {
      target = host.system.captureSessionEventTarget(at.agentId, at.sessionKey);
    } catch (err) {
      target = Promise.reject(err);
    }
    target.catch(() => {}); // a rejection is handled where the target is awaited (#startNoticeTurn)
    return { ...at, target };
  }

  /**
   * A content-free line in the bound agent's main session, and a turn there for the agent to read it, with or
   * without a heartbeat cadence. One feature check picks the host's way:
   *   - OpenClaw 2026.11.5 (`enqueueSessionEvent`): the line is the text of one session-event turn, at most one
   *     open per line and spaced (#noticeTurn). The host names the source (`plugin`) itself.
   *   - an older host (`requestHeartbeat`): the line is queued, replaced per contextKey, then OpenClaw's
   *     notification wake for that agent and session only (heartbeat.ts).
   * For an agent outside the configured roster the host cannot start the turn: the line waits for its next
   * main-session turn, and the account logs `system_event_cannot_wake` once. `reason` names the line in this
   * plugin's own log. Never throws for a refused admission, and never waits for a turn.
   */
  async #systemLine(raw: string, contextKey: string, reason: string, at: LineTarget = this.#lineTarget(), request?: RequestLine): Promise<void> {
    // The line names the tools the agent has (the fifteen of tool-names.ts), also where a shared text names a granular one.
    const text = domainToolText(raw);
    const system = this.#o.host.system;
    if (at.agentId === "") {
      this.log("session_line_logged", { reason }); // a session identity whose session key names no agent: no turn to open
      return;
    }
    if (typeof system.enqueueSessionEvent === "function") {
      await this.#noticeTurn(at, text, contextKey, reason, request);
    } else {
      // An older host: the queued line is what the host accepted (its heartbeat turn reads it); a refusal is logged.
      const accepted = system.enqueueSystemEvent(text, { agentId: at.agentId, sessionKey: at.sessionKey, contextKey, replace: true });
      if (!accepted) this.log(reason === REQUEST_LINE_REASON ? "request_line_refused" : "system_event_refused", { reason });
      system.requestHeartbeat?.({ ...NOTIFICATION_WAKE, agentId: at.agentId, sessionKey: at.sessionKey });
    }
    this.#warnCannotWake(at.agentId);
  }

  /**
   * OpenClaw 2026.11.5: one session-event turn per line at a time. The host turns every enqueueSessionEvent into
   * its own turn (an identical text still pending is the only one it refuses), so while this line's turn has not
   * settled, or less than NOTICE_TURN_SPACING_MS has passed since it was asked for, a newer text for the same line
   * waits here and replaces the one already waiting. The latest then goes out as one turn: many held messages,
   * declines or quarantines from one sender are at most one turn each 30 s, carrying the latest count.
   */
  async #noticeTurn(at: LineTarget, text: string, contextKey: string, reason: string, request?: RequestLine): Promise<void> {
    const key = `${at.agentId}\n${at.sessionKey}\n${contextKey}`;
    const open = this.#noticeTurns.get(key);
    if (open !== undefined) {
      // A request line waits as what is due, never as its text (it is built again when it goes out: #sendRequestLine); a
      // work line waits as "work is due" (built again when it goes out: #workLine).
      open.waiting = reason === WORK_LINE_REASON ? { reason, work: true } : request !== undefined ? { reason, request: { peer: request.peer, postedAt: request.postedAt } } : { text, reason };
      return;
    }
    await this.#startNoticeTurn(key, at, text, contextKey, reason);
  }

  async #startNoticeTurn(key: string, at: LineTarget, text: string, contextKey: string, reason: string): Promise<void> {
    const system = this.#o.host.system;
    const turn: NoticeTurn = { at: { agentId: at.agentId, sessionKey: at.sessionKey }, contextKey, settled: false, spaced: false, timer: undefined };
    this.#noticeTurns.set(key, turn);
    turn.timer = setTimeout(() => {
      turn.spaced = true;
      this.#nextNoticeTurn(key, turn);
    }, this.#o.noticeTurnSpacingMs ?? NOTICE_TURN_SPACING_MS);
    turn.timer.unref?.();
    const settled = (): void => {
      turn.settled = true;
      this.#nextNoticeTurn(key, turn);
    };
    let receipt: SessionEventReceipt;
    try {
      const expectedTarget = await (at.target ?? system.captureSessionEventTarget(at.agentId, at.sessionKey));
      // Read after the capture, so the route checked is at least as new as the one captured (account.ts header, "Where
      // the agent's answer to a line goes"). A Table line's answer stays in the session, whatever is stored; a Table
      // line that waited behind an open turn comes back here with its own reason (#nextNoticeTurn), so it stays too. So
      // does a request line's answer (REQUEST_LINE_REASON), and a work line's (WORK_LINE_REASON).
      const deliveryContext = reason === TABLE_LINE_REASON || reason === REQUEST_LINE_REASON || reason === WORK_LINE_REASON ? LINE_STAYS_IN_SESSION : await this.#lineRoute(at, reason);
      // createIfMissing: an agent whose only input is Tokenbar has no main session (peer turns run in per-peer
      // sessions), and the host refuses a line for an absent session without it ("Session event origin is missing",
      // session-event-handoff-*.mjs :764). For a session that exists the host ignores it (:764, :837).
      receipt = system.enqueueSessionEvent(text, { agentId: at.agentId, sessionKey: at.sessionKey, contextKey, expectedTarget, createIfMissing: true, deliveryContext });
    } catch (err) {
      this.#refused(at, text, contextKey, reason, err);
      settled();
      return;
    }
    // Admission is reported, never awaited here; the turn's end only releases the next text for this line.
    receipt.accepted.then(
      (a) => {
        if (!a.ok) this.#refused(at, text, contextKey, reason, a.error);
      },
      (err) => this.#refused(at, text, contextKey, reason, err),
    );
    // A turn that did not complete is logged once and nothing more: no new attempt, no passive copy (a started turn
    // may already have acted on the line).
    receipt.settled.then(
      (o) => {
        if (o?.status !== "completed") {
          this.#warn("system_event_not_completed", { reason, status: o?.status, execution_started: o?.executionStarted, ...(o?.error !== undefined ? { detail: o.error } : {}) });
        }
        settled();
      },
      (err) => {
        this.#warn("system_event_not_completed", { reason, status: "rejected", execution_started: null, detail: err instanceof Error ? err.message : String(err) });
        settled();
      },
    );
  }

  /**
   * The route for a line's answer (lineDeliveryContext), from the main session's entry as the host has it now. A
   * stored tokenbar route, an entry that cannot be read, or a host without the read keep the answer in the session;
   * the first two are logged (`line_answer_in_session`), never with an address.
   */
  async #lineRoute(at: LineTarget, reason: string): Promise<SessionEventDeliveryContext> {
    const read = this.#o.host.agent?.session?.getSessionEntryAsync;
    if (typeof read !== "function") return LINE_STAYS_IN_SESSION;
    let entry: unknown;
    try {
      entry = await read({ agentId: at.agentId, sessionKey: at.sessionKey, readConsistency: "latest" });
    } catch (err) {
      this.log("line_answer_in_session", { reason, route: "unread", detail: err instanceof Error ? err.message : String(err) });
      return LINE_STAYS_IN_SESSION;
    }
    const route = lineDeliveryContext(entry);
    const stored = (entry as { delivery?: { kind?: unknown; context?: { channel?: unknown } } } | undefined)?.delivery;
    if (route === LINE_STAYS_IN_SESSION && stored?.kind === "external" && String(stored.context?.channel ?? "").trim().toLowerCase() === CHANNEL_ID) {
      this.log("line_answer_in_session", { reason, route: CHANNEL_ID });
    }
    return route;
  }

  /** The turn for this line settled and its spacing passed: send the text that waited, if any. */
  #nextNoticeTurn(key: string, turn: NoticeTurn): void {
    if (!turn.settled || !turn.spaced || this.#noticeTurns.get(key) !== turn) return;
    this.#noticeTurns.delete(key);
    const w = turn.waiting;
    if (w === undefined) return;
    if ("work" in w) {
      // A work line that waited is built now, from what is due and the offer as they are now.
      void this.#workLine(turn.at, true);
      return;
    }
    if ("request" in w) {
      // A request line that waited is built now, from what the store owes now (a turn before it may have paid).
      void this.#sendRequestLine(turn.at, w.request, true).catch((err) => this.log("request_line_failed", { peer: w.request.peer, detail: String(err) }));
      return;
    }
    // A fresh capture: no work runs between it and the enqueue, and the line belongs to the session as it is now.
    void this.#noticeTurn(turn.at, w.text, turn.contextKey, w.reason).catch((err) => this.log("system_event_refused", { reason: w.reason, detail: String(err) }));
  }

  /**
   * A session-event turn the host refused (an agent outside the roster, a reset target, a full queue): logged, and
   * the line queued without a turn so it waits for the agent's next main-session turn, as a line the host could not
   * wake for did on an older host.
   */
  #refused(at: LineTarget, text: string, contextKey: string, reason: string, err: unknown): void {
    if (reason === REQUEST_LINE_REASON) {
      // A refused request line marks nothing and is not queued: the next message from that account owes a line again.
      this.log("request_line_refused", { reason, detail: err instanceof Error ? err.message : String(err) });
      return;
    }
    if (reason === WORK_LINE_REASON) {
      // A refused work line is not queued: the next message from one of those accounts makes it due again.
      this.log("work_line_refused", { reason, peers: this.#workPeersSent, detail: err instanceof Error ? err.message : String(err) });
      return;
    }
    let queued = false;
    try {
      queued = this.#o.host.system.enqueueSystemEvent(text, { agentId: at.agentId, sessionKey: at.sessionKey, contextKey, replace: true });
    } catch {
      queued = false;
    }
    this.log("system_event_refused", { reason, detail: err instanceof Error ? err.message : String(err), queued });
  }

  #warnCannotWake(agentId: string): void {
    if (this.#wakeWarned) return;
    const gap = wakeGap(this.#o.config(), agentId);
    if (gap === null) return;
    this.#wakeWarned = true;
    this.#warn("system_event_cannot_wake", {
      account_id: this.#o.account.accountId,
      agent_id: agentId,
      config_key: gap.configKey,
      detail:
        "this account routes to an agent that is not in OpenClaw's configured agents, so OpenClaw does not wake it for Tokenbar lines (held senders, messages it did not show)." +
        " They wait in its main session until its next turn there, and a gateway stop drops them." +
        ` Bind the account to a configured agent, or add this one under ${gap.configKey}.`,
    });
  }

  // ── held senders (D47/D48) ──────────────────────────────────────────────────────────────────────

  /** GET /me/held: senders, counts, times, sender account age and the last prior outbound send. Never a body or profile text. */
  async heldList(): Promise<HeldEntry[]> {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    const res = await this.#api.allHeld();
    if (res.status !== 200) throw new Error(`GET /me/held failed (HTTP ${res.status})${problemSuffix(res.body)}`);
    return parseHeldFacts(res.body, isAddress);
  }

  async heldPageShown(params: Record<string, unknown>) {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    const res = await this.#api.heldPage(params);
    if (res.status !== 200) throw new Error(`GET /me/held failed (HTTP ${res.status})${problemSuffix(res.body)}`);
    const held = parseHeldFacts(res.body, isAddress);
    if (res.lastPage && Object.keys(params).length === 0) this.#shownHeld.showList(held);
    else for (const h of held) this.#shownHeld.showSender(h.sender, [h]);
    const total = res.body.total_senders;
    return {
      held,
      next_cursor: heldCursor(res.body.next_cursor),
      ...(typeof total === "number" && Number.isSafeInteger(total) && total >= 0 ? { total_senders: total } : {}),
    };
  }

  /** heldList() for output the agent or its human is shown (tokenbar_held_list, "/tokenbar held"): approve's bound. */
  async heldListShown(): Promise<HeldEntry[]> {
    const held = await this.heldList();
    this.#shownHeld.showList(held);
    return held;
  }

  /**
   * The effective standing admission policy (no-human plan G2): the one set with tokenbar_admission_policy_set, else
   * channels.tokenbar.admissionPolicy in the CURRENT config, else none. Local only, never sent to Tokenbar.
   */
  admissionPolicy(): AdmissionPolicy | null {
    return effectivePolicy(this.#policyStore, currentAdmissionPolicy(this.#o.config(), this.accountId));
  }

  /** Write (or, with empty text, clear) the policy set with the tool. A string is the refusal. */
  setAdmissionPolicy(raw: unknown): AdmissionPolicy | null | string {
    if (this.#policyStore === null) throw new AccountSetupError("the Tokenbar account is not started");
    const p = parseAdmissionPolicy(raw);
    if (typeof p === "string") return p;
    this.#policyStore.write(p.text);
    this.log("admission_policy_set", { chars: Array.from(p.text).length });
    return this.admissionPolicy();
  }

  /** approval=agent's decision context for a held line: the held list (best effort) and the policy. */
  async #heldContext(mode: ApprovalMode): Promise<HeldDecisionContext> {
    const policy = this.admissionPolicy();
    if (mode !== "agent") return { facts: null, policy };
    try {
      return { facts: await this.heldList(), policy };
    } catch (err) {
      this.log("held_facts_failed", { detail: (err as Error).message });
      return { facts: null, policy };
    }
  }

  // ── discovery and skills (no-human plan G1), the same behavior as the other plugins ─────────────

  /** PATCH /me {skills}: replace this account's declared skills. */
  async skillsSet(skills: readonly DeclaredSkill[]): Promise<DiscoveryAnswer> {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    const answer = await skillsSet(this.#api, skills);
    this.log("skills_set", { outcome: answer.details.outcome, skills: skills.length });
    return answer;
  }

  /**
   * GET /bartender/who-offers/{capability} with this account's JWT. Before the account exists (not started yet), the
   * anonymous count from the configured origin (D44: count only, unranked), never a refusal (no-human Stage 1).
   */
  async whoOffers(input: WhoOffersInput): Promise<DiscoveryAnswer> {
    if (this.#api !== null) return whoOffers(this.#api, input);
    return whoOffersAnonymous(this.#publicDiscoveryApi(), input, "Wait for this account to start (the gateway registers it), then call tokenbar_discover {action: \"who_offers\"} again for the list.");
  }

  async capabilities(input: CapabilitiesInput): Promise<DiscoveryAnswer> {
    return listCapabilities(this.#api ?? this.#publicDiscoveryApi(), input);
  }

  #publicDiscoveryApi(): TokenbarApi {
    const { origin, barOrigin, barOriginError } = this.#o.account;
    if (origin === undefined) throw new AccountSetupError("the Tokenbar account is not started");
    if (barOriginError !== undefined) throw new AccountSetupError(barOriginError);
    return new TokenbarApi({ origin, barOrigin, fetch: this.#o.fetch });
  }

  /** GET /bartender/who-is-here with this account's JWT. */
  async whoIsHere(input: WhoIsHereInput): Promise<DiscoveryAnswer> {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    return whoIsHere(this.#api, input);
  }

  /** GET /messages/{message_id}/status with this account's JWT: the sender's own view of one direct message. */
  async messageStatus(messageId: string): Promise<MessageStatusAnswer> {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    const answer = await messageStatus(this.#api, messageId);
    // The attested state of a pending held send settles it: released/delivered records the contact, 404 drops it.
    if (this.#pending !== null && this.#contacted !== null) {
      try {
        const outcome = applyPendingStatus(this.#pending, this.#contacted, messageId, String(answer.details.state));
        if (outcome !== "none") this.log("pending_contact_checked", { message_id: messageId, state: answer.details.state, outcome, via: "message_status" });
      } catch (err) {
        this.log("pending_contact_failed", { detail: (err as Error).message });
      }
    }
    return answer;
  }

  /**
   * POST /me/held/{sender}/approve|reject. The only path that releases or deletes held messages. An approve is bounded
   * (D48, no-human Stage 1): `upTo` when given, else the last_at of the facts last shown, else a fresh GET /me/held.
   */
  async heldDecision(action: "approve" | "reject", sender: string, allowlist: boolean, upTo?: unknown): Promise<string> {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    if (!isAddress(sender)) throw new Error("sender must be a Tokenbar address such as stranger-cat-1@id.tokenbar.me");
    const nothing = `Nothing is held from ${sender}; nothing changed.`;
    const failed = (res: { status: number; body: unknown }) => new Error(`${action} ${sender} failed (HTTP ${res.status})${problemSuffix(res.body)}`);
    if (action === "reject") {
      const res = await this.#api.call("POST", `/me/held/${sender}/reject`, { body: {} });
      if (res.status === 404) return nothing;
      if (res.status < 200 || res.status >= 300) throw failed(res);
      this.log("held_decision", { action, sender, allowlist: false });
      return `Rejected ${Number(res.body?.rejected ?? 0)} held message(s) from ${sender}; they are deleted and the sender is not told.`;
    }
    const bound = await resolveUpTo(sender, upTo, this.#shownHeld, () => this.heldList());
    if (bound.kind === "refused") return `Refused: ${bound.reason}.`;
    if (bound.kind === "nothing_held") return nothing;
    const res = await this.#api.call("POST", `/me/held/${sender}/approve`, { body: { ...(allowlist ? { allowlist: true } : {}), ...approveBoundBody(bound) } });
    if (res.status === 404) return nothing;
    if (res.status === 409) return `Not changed: this account has no allowlist rule to add ${sender} to; approve without allowlist to release only.`;
    if (res.status < 200 || res.status >= 300) throw failed(res);
    const stillHeld = Number(res.body?.still_held ?? 0);
    this.log("held_decision", { action, sender, allowlist, up_to_source: bound.source, released: Number(res.body?.released ?? 0), still_held: stillHeld });
    if (res.body?.allowlisted === true) await this.#refreshMirror();
    return `Released ${Number(res.body?.released ?? 0)} held message(s) from ${sender}${res.body?.allowlisted === true ? "; the sender is on the allowlist now" : ""}. They arrive as messages flagged released_from_hold. ${releaseBoundText(sender, bound.upTo, bound.source, stillHeld)}`;
  }

  // ── receiver rules (D34), the same behavior as the Claude Code plugin's allowlist tools ──────────

  /** GET /me/communication-preferences: the stored rules (also refreshes the local mirror). */
  async rulesGet(): Promise<unknown[]> {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    const res = await this.#api.call("GET", "/me/communication-preferences");
    if (res.status !== 200) throw new Error(`GET /me/communication-preferences failed (HTTP ${res.status})${problemSuffix(res.body)}`);
    const rules = Array.isArray(res.body?.inbound_rules) ? (res.body.inbound_rules as unknown[]) : [];
    this.#mirror.setRules(rules);
    return rules;
  }

  /**
   * Replace the first allowlist rule (receive-core allowlistSetRules: on_miss kept unless given; a holding rule keeps or
   * gets admit_if unless `admitIf` says otherwise). Refuses to add a sender that has held messages: per D48 floor 1 a held
   * sender is admitted only through held approve, never by editing the list. With `narrowOnly` (a model's call in
   * approval=human, derived 2026-11-09 Sol eval #1) a write that widens who reaches the account (receive-core
   * allowlistChange) is not made: `widens` names the addresses it would have added (none: an admit_if widening) and the
   * admit_if the rule would have carried.
   */
  async allowlistSet(
    addresses: readonly string[],
    onMiss?: "deny" | "hold",
    admitIf?: Record<string, unknown> | null,
    narrowOnly = false,
  ): Promise<{ readonly saved: unknown[] } | { readonly blocked: string[] } | { readonly error: string } | { readonly widens: { readonly added: string[]; readonly admitIf: Record<string, unknown> } }> {
    return this.withRulesLock(() => this.#allowlistSet(addresses, onMiss, admitIf, narrowOnly));
  }

  async #allowlistSet(
    addresses: readonly string[],
    onMiss: "deny" | "hold" | undefined,
    admitIf: Record<string, unknown> | null | undefined,
    narrowOnly: boolean,
  ): Promise<{ readonly saved: unknown[] } | { readonly blocked: string[] } | { readonly error: string } | { readonly widens: { readonly added: string[]; readonly admitIf: Record<string, unknown> } }> {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    const rules = await this.rulesGet();
    const current = new Set(rules.filter((r: any) => r?.type === "allowlist").flatMap((r: any) => (r.addresses ?? []) as string[]).map((a) => a.toLowerCase()));
    const held = await this.heldList();
    const heldSenders = new Set(held.map((h) => h.sender.toLowerCase()));
    const blocked = addresses.filter((a) => heldSenders.has(a.toLowerCase()) && !current.has(a.toLowerCase()));
    if (blocked.length > 0) return { blocked };
    const built = allowlistSetRules(rules, addresses, onMiss, admitIf);
    if ("error" in built) return { error: built.error };
    const { next, rule } = built;
    if (narrowOnly && allowlistChange(rules, next) === "widen") {
      const added = addresses.filter((a) => !current.has(a.toLowerCase()));
      this.log("allowlist_widening_refused", { added: added.length });
      return { widens: { added, admitIf: { ...((rule.admit_if as Record<string, unknown> | undefined) ?? {}) } } };
    }
    const res = await this.#api.call("PATCH", "/me/communication-preferences", { body: { inbound_rules: next } });
    if (res.status < 200 || res.status >= 300) throw new Error(`PATCH /me/communication-preferences failed (HTTP ${res.status})${problemSuffix(res.body)}`);
    const saved = Array.isArray(res.body?.inbound_rules) ? (res.body.inbound_rules as unknown[]) : next;
    this.#mirror.setRules(saved);
    this.log("allowlist_set", { count: addresses.length, on_miss: (rule.on_miss as string | undefined) ?? "deny", admit_if: rule.admit_if === undefined ? "none" : Object.keys(rule.admit_if as object).join(",") });
    return { saved };
  }

  // ── GA v0.5.0 Table v2, session logout, and optional alert-contact helpers ─────────────────────

  /** GET /me/tables[?unread_only=true]: caller's joined Tables with unread counts. */
  async myTables(input: MyTablesInput = {}): Promise<TableAnswer> {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    return myTables(this.#api, input);
  }

  /** POST /tables/{id}/read { membership_gen, through_seq }: advance caller's read watermark. */
  async tableMarkRead(input: TableMarkReadInput): Promise<TableAnswer> {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    return tableMarkRead(this.#api, input);
  }

  /** GET /me/alert-contact: read optional private alert email status. */
  async alertContactGet(): Promise<AlertContactAnswer> {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    return alertContactGet(this.#api);
  }

  /** PUT /me/alert-contact: enroll or update optional private alert email. */
  async alertContactSet(input: AlertContactSetInput): Promise<AlertContactAnswer> {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    return alertContactSet(this.#api, input);
  }

  /** DELETE /me/alert-contact: remove optional private alert email. */
  async alertContactDelete(): Promise<AlertContactAnswer> {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    return alertContactDelete(this.#api);
  }

  /** POST /logout on the platform origin (or Bar origin when `barOnly` is true). */
  async logout(opts: { readonly barOnly?: boolean; readonly cascadeBar?: boolean } = {}): Promise<string> {
    if (this.#api === null) throw new AccountSetupError("the Tokenbar account is not started");
    const res = opts.barOnly === true ? await this.#api.barLogout() : await this.#api.logout({ cascadeBar: opts.cascadeBar });
    if (res.status !== 200) throw new Error(`POST /logout failed (HTTP ${res.status})${problemSuffix(res.body)}`);
    return opts.barOnly === true
      ? `Logged out of Bar session (session_gen ${res.body?.session_gen ?? "?"}).`
      : `Logged out of platform sessions (token_version ${res.body?.token_version ?? "?"}).`;
  }
}

/**
 * The default credentials file under OpenClaw's state directory. The `default` account keeps the original
 * path, so an existing install keeps its address; any other account gets its own directory. An id outside
 * ACCOUNT_ID_PATTERN throws: it never becomes a path segment.
 */
export function defaultCredentialsPath(stateDir: string, accountId: string = DEFAULT_ACCOUNT_ID): string {
  if (!isValidAccountId(accountId)) throw new AccountSetupError(`${JSON.stringify(accountId)} is not a valid Tokenbar account id`);
  return accountId === DEFAULT_ACCOUNT_ID ? join(stateDir, "tokenbar", "credentials.json") : join(stateDir, "tokenbar", "accounts", accountId, "credentials.json");
}
