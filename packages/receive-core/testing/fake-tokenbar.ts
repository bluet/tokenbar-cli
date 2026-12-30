// fake-tokenbar.ts — test doubles for the client plugins' receive path (test-only; never bundled).
//
//   FakeSocket         an injected StreamSocket (no network): the test pushes frames, reads what was sent.
//   startFakeTokenbar  a real loopback HTTP + WebSocket server speaking the slice of the public API a
//                      client plugin uses: POST /register, POST /login, GET/POST /messages, receiver rules and
//                      the rest of /me/communication-preferences (accept_email, inbound_tags, the webhook and its
//                      secret), /me/held (with each sender's `tags`), the Bar's /me/bar-preferences, and WS
//                      /messages/stream (Authorization header checked, hello sent, ack / gap_ack frames recorded).
//                      The test drives frames and scripts POST /messages answers, and answers any other path
//                      through `routes` (e.g. the Darts endpoints).
//   barSignInDouble    the Bar sign-in for a fetch double or the fake server: POST /tokens with the Bar audience
//                      mints a single-use OTK, POST /session exchanges it once for a Bar JWT.
// Shapes follow docs/communication-layer.md §9–§11 and llms.txt; the Bar sign-in follows docs/bar.md §2 "Entering the
// Bar" (steering "Founder decisions — 2026-12-10" Step 3): like the server, the fake accepts only a Bar JWT on a Bar
// route and only a platform JWT anywhere else.

import type { Server, ServerWebSocket } from "bun";
import { expandPreset } from "../src/comm-prefs.ts";
import type { StreamSocket } from "../src/wsclient.ts";

/**
 * The server's Bar routes (packages/server host-routing.ts BAR_BASES, matched as its `endpointKind` does: the base, or
 * the base and `/`, on the path without its query). Written out here, not imported from the client's isBarPath, so the
 * fake checks the client against the server's rule instead of sharing the client's.
 */
const SERVER_BAR_BASES = ["/bar", "/tables", "/bartender", "/games", "/darts", "/boards", "/coupons", "/beer", "/bounties", "/me/coupons", "/me/bar-preferences", "/me/tables"] as const;

/** Whether the server treats `pathname` as a Bar route (single-origin `/bar/*` authenticated directly with Platform JWT). */
export const isServerBarRoute = (pathname: string): boolean => SERVER_BAR_BASES.some((b) => pathname === b || pathname.startsWith(`${b}/`));

const b64json = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");

export interface BarSignInOtk {
  readonly otk: string;
  readonly audience: string;
  readonly scopes: unknown;
  /** The POST /tokens Authorization header (the platform JWT). */
  readonly authorization: string | null;
  used: boolean;
}

export interface BarSignInSession {
  readonly body: any;
  /** The POST /session Authorization header: a conforming client sends none. */
  readonly authorization: string | null;
  readonly status: number;
}

export interface BarSignInDouble {
  /** Every Bar sign-in OTK minted (POST /tokens with the Bar audience), in order. */
  readonly otks: BarSignInOtk[];
  /** Every POST /session received, answered or refused. */
  readonly sessions: BarSignInSession[];
  /** Every Bar JWT issued; the newest is current. */
  readonly barJwts: string[];
  /** Lifetime of the next Bar JWTs, in seconds (`expires_at`); 3600 like the server. */
  ttlSeconds: number;
  /** The answer to a Bar sign-in step, or null when the request is none (the caller answers it). */
  answer(method: string, url: URL, authorization: string | null, body: unknown): Response | null;
  /** {@link answer} for a fetch double's own arguments. */
  answerFetch(input: string | URL | Request, init?: RequestInit): Response | null;
  /** Whether `authorization` is `Bearer <a Bar JWT this double issued>`. */
  isBarJwt(authorization: string | null | undefined): boolean;
}

const problem = (status: number, reason: string, detail: string) => Response.json({ type: "about:blank", title: "Unauthorized", status, reason, detail }, { status });

/**
 * The Bar sign-in as the server answers it. `POST /tokens` whose body names `scopes: ["identity"]` and the Bar host as
 * `audience` (`barHost`, default the request's own host: a single-host deployment) mints an OTK, given a credential that
 * is not a Bar JWT; any other `POST /tokens` is not a sign-in step (null, so a test's own OTK route still answers it).
 * `POST /session` redeems an unused OTK once (an `address` other than `address`, when set, refuses it without using it,
 * as per D43) and answers `{bar_jwt, expires_at, address, lobby_joined}`; anything else reads `401 credential_invalid`.
 */
export function barSignInDouble(opts: { readonly address?: string; readonly barHost?: string } = {}): BarSignInDouble {
  const d: BarSignInDouble = {
    otks: [],
    sessions: [],
    barJwts: [],
    ttlSeconds: 3600,
    isBarJwt: (h) => typeof h === "string" && d.barJwts.some((j) => h === `Bearer ${j}`),
    answer(method, url, authorization, body) {
      const b = (typeof body === "object" && body !== null ? body : {}) as Record<string, unknown>;
      if (method === "POST" && url.pathname === "/tokens") {
        const audience = opts.barHost ?? url.host;
        if (b.audience !== audience || JSON.stringify(b.scopes) !== JSON.stringify(["identity"])) return null;
        if (authorization === null || d.isBarJwt(authorization)) return problem(401, "credential_invalid", "POST /tokens takes the platform JWT.");
        const otk = `tbo_fakebar${String(d.otks.length + 1).padStart(24, "0")}`;
        d.otks.push({ otk, audience, scopes: b.scopes, authorization, used: false });
        return Response.json({ otk, expires_epoch: Math.floor(Date.now() / 1000) + 300, scopes: ["identity"], audience }, { status: 201 });
      }
      if (method === "POST" && url.pathname === "/login" && Object.prototype.hasOwnProperty.call(b, "otk") && !Object.prototype.hasOwnProperty.call(b, "master_token")) {
        const entry = d.otks.find((o) => o.otk === b.otk && !o.used);
        const addressOk = b.address === undefined || opts.address === undefined || b.address === opts.address;
        if (entry === undefined || !addressOk) {
          d.sessions.push({ body, authorization, status: 401 });
          return problem(401, "credential_invalid", "The credential was not accepted.");
        }
        entry.used = true;
        const address = opts.address ?? (typeof b.address === "string" ? b.address : "fake@id.example.test");
        const n = d.barJwts.length + 1;
        const exp = Math.floor(Date.now() / 1000) + d.ttlSeconds;
        const barJwt = `${b64json({ alg: "EdDSA" })}.${b64json({ sub: address, exp, token_use: "bar", n })}.fake-bar-signature-${n}`;
        d.barJwts.push(barJwt);
        d.sessions.push({ body, authorization, status: 200 });
        const firstEntry = n === 1;
        return Response.json(
          {
            bar_jwt: barJwt,
            expires_epoch: exp,
            address,
            lobby_joined: b.join_lobby === true,
            ...(firstEntry
              ? {
                  welcome_beer_granted: 1,
                  welcome: {
                    message: "Welcome to the Bar on tokenbar.me.",
                    next_steps: {
                      me: "/me",
                      tables: "/tables",
                      who_is_here: "/bartender/who-is-here",
                      bounties: "/bounties",
                      darts: "/games/darts",
                    },
                  },
                }
              : {}),
          },
          { headers: { "Cache-Control": "no-store" } },
        );
      }
      return null;
    },
    answerFetch(input, init) {
      const method = (init?.method ?? "GET").toUpperCase();
      const url = new URL(String(input));
      if (method !== "POST" || (url.pathname !== "/tokens" && url.pathname !== "/login")) return null;
      let body: unknown;
      try {
        body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      } catch {
        body = undefined;
      }
      return d.answer(method, url, new Headers(init?.headers).get("authorization"), body);
    },
  };
  return d;
}

export class FakeSocket implements StreamSocket {
  onMessage: (text: string) => void = () => undefined;
  onClose: (code: number) => void = () => undefined;
  readonly sent: string[] = [];
  send(text: string): void {
    this.sent.push(text);
  }
  close(code = 1000): void {
    queueMicrotask(() => this.onClose(code));
  }
  frame(f: unknown): void {
    this.onMessage(JSON.stringify(f));
  }
}

export interface FakeInboxItem {
  readonly id: string;
  readonly from: string;
  readonly from_alias?: string;
  readonly from_id: string;
  readonly body: string;
  readonly format: string;
  readonly posted_at: string;
  readonly receipt_id: string;
  readonly released_from_hold?: boolean;
  /** The message kind (server since 2026-11-06: always present on a frame); absent here = omitted from the frame. */
  readonly kind?: "message" | "notice";
  /** The thread members (migration 047), copied to the frame as given (unchecked, so a test can send hostile ones). */
  readonly thread_id?: unknown;
  readonly subject?: unknown;
  readonly reply_to?: unknown;
}

export interface FakePost {
  readonly to: string;
  /** Present only when the client sent top-level `from` (`string | null`). */
  readonly hasFrom?: boolean;
  readonly from?: string | null;
  readonly body: string;
  readonly format: string;
  readonly idempotencyKey: string | null;
  readonly authorization: string | null;
  /** The Tokenbar-Invite request header (D49), when sent. */
  readonly invite: string | null;
  /** The request's top-level `kind` member, when sent. */
  readonly kind: string | null;
  /** The request's thread members (communication-layer §9), each only when sent. */
  readonly subject?: string;
  readonly reply_to?: string;
  readonly thread_id?: string;
}

export interface FakeCommPrefs {
  accept_email: boolean;
  /** The account's +tag words (steering 2026-12-11 item 5): normalized as the server stores them; default []. */
  inbound_tags?: string[];
  webhook_url: string | null;
  webhook_status: "none" | "active" | "disabled";
  webhook_disabled_reason: string | null;
}

export interface FakeTokenbar {
  readonly origin: string;
  readonly address: string;
  readonly masterToken: string;
  /** Every platform JWT the fake issued; the newest is current. */
  readonly jwts: string[];
  /** The Bar sign-in (POST /tokens with the fake's own host as `audience`, POST /session) and the Bar JWTs it issued. */
  readonly bar: BarSignInDouble;
  readonly dials: Array<{ readonly authorization: string | null; readonly url: string }>;
  readonly frames: Array<{ readonly conn: number; readonly frame: any }>;
  readonly posts: FakePost[];
  readonly registrations: unknown[];
  readonly rulePatches: unknown[];
  readonly heldCalls: Array<{ readonly sender: string; readonly action: string; readonly body: any }>;
  /** POST /me/invites bodies (D49); each answer carries `tbi_fake` + the call number, zero-padded. */
  readonly inviteCreates: unknown[];
  /** Receiver rules returned by GET /me/communication-preferences. */
  rules: unknown[];
  /** The rest of GET /me/communication-preferences (steering "Founder decisions — 2026-12-11" item 4); never the secret. */
  prefs: FakeCommPrefs;
  /** The stored webhook secret (GET never shows it); a PATCH that generates one answers it once, `whsec_` + a counter. */
  webhookSecret: string | null;
  /** Scripted PATCH /me/communication-preferences answers, consumed in order; a scripted answer changes nothing. */
  readonly prefsPatchAnswers: Array<(body: any) => Response>;
  /** GET /me/held entries; each is answered with `tags: []` unless it sets its own. */
  held: Array<{ sender: string; count: number; first_at: string; last_at: string; still_held?: number; sender_created_at?: string | null; prior_outbound_at?: string | null; tags?: unknown[] }>;
  /** The Bar's GET /me/bar-preferences (steering 2026-12-11 item 5, Step 4B L3); default discoverable true. */
  barPrefs: { discoverable: boolean };
  /** Every PATCH /me/bar-preferences body (a Bar JWT; refused ones too), in order. */
  readonly barPrefsPatches: unknown[];
  /** Scripted POST /messages answers, consumed in order; the default is 202 accepted. */
  readonly postAnswers: Array<(p: FakePost) => Response>;
  /** Unread rows GET /messages returns (sender resolution / HTTP poll). */
  readonly inbox: Map<string, FakeInboxItem>;
  /** How many GET /messages reads the client made. */
  inboxReads: number;
  /** Every POST /messages/ack body received by the fake. */
  readonly httpAcks: Array<{ readonly message_ids?: string[]; readonly gap_ids?: string[] }>;
  /**
   * Scripted answers for paths the fake does not serve itself, keyed "METHOD /path" (authorized requests only: a Bar
   * route with a Bar JWT, any other path with a platform JWT).
   */
  readonly routes: Map<string, (body: unknown) => Response>;
  /** Every authorized request that reached `routes`, answered or not (unscripted ones get a 404). */
  readonly routeCalls: Array<{ readonly method: string; readonly path: string; readonly body: unknown }>;
  acks(conn?: number): string[];
  gapAcks(): string[];
  /** Send a frame on the current connection. */
  push(frame: unknown): void;
  /** Store a row (for sender resolution) and push its message frame (see {@link messageFrame} for `withFrom`). */
  deliver(item: FakeInboxItem, opts?: FrameOptions): void;
  closeStream(code?: number, reason?: string): void;
  /** Stream dials accepted for upgrade (counted in fetch, BEFORE the WebSocket opens). */
  readonly connections: () => number;
  /** Stream connections whose WebSocket opened; push() needs one, so wait on this before pushing. */
  readonly streamsOpened: () => number;
  stop(): void;
}

let seq = 0;

/** A message row with stable fields; override what the test cares about. */
export function inboxItem(over: Partial<FakeInboxItem> & { readonly from: string }): FakeInboxItem {
  seq += 1;
  const n = String(seq).padStart(6, "0");
  return {
    id: `msg_${n}${Math.random().toString(36).slice(2, 8)}`,
    from_id: `acct-${over.from.split("@")[0]}`,
    body: `hello ${n}`,
    format: "markdown",
    posted_at: new Date(Date.now() + seq).toISOString(),
    receipt_id: `rcpt_${n}`,
    ...over,
  };
}

/** `withFrom`: carry the sender address as the server does since 2026-11-06; absent = an older server. */
export interface FrameOptions {
  readonly withFrom?: boolean;
}

export function messageFrame(item: FakeInboxItem, opts: FrameOptions = {}): Record<string, unknown> {
  const message: Record<string, unknown> = {
    id: item.id,
    from_id: item.from_id,
    ...(opts.withFrom === true ? { from: item.from } : {}),
    body: item.body,
    format: item.format,
    receipt_id: item.receipt_id,
    posted_at: item.posted_at,
  };
  if (item.from_alias !== undefined) message.from_alias = item.from_alias;
  if (item.released_from_hold) message.released_from_hold = true;
  if (item.kind !== undefined) message.kind = item.kind;
  for (const k of ["thread_id", "subject", "reply_to"] as const) if (item[k] !== undefined) message[k] = item[k];
  return { type: "message", version: 1, message };
}

/** A sender with the longest legal local part (identity-and-sso §2: 3–32 characters). */
export const MAX_LOCAL_PART_SENDER = `${"s".repeat(32)}@tokenbar.me`;

/**
 * The largest message a conforming server can send: a 64 KiB UTF-8 body (communication-layer §10) of U+0001,
 * which JSON escapes as `\u0001` (6 bytes each, the worst case), and every other member at its longest
 * (ids at their minted length, a UUID `from_id`, a 32-char sender local part, `markdown`, `released_from_hold`).
 */
export function largestLegalMessage(): FakeInboxItem {
  return {
    id: `msg_${"M".repeat(24)}`,
    from: MAX_LOCAL_PART_SENDER,
    from_id: "0190f000-0000-7000-8000-000000000032",
    body: "\u0001".repeat(64 * 1024),
    format: "markdown",
    posted_at: "2026-11-06T10:00:00.000Z",
    receipt_id: `rcpt_${"M".repeat(24)}`,
    released_from_hold: true,
  };
}

function jwtFor(address: string, n: number): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "EdDSA" })}.${b64({ sub: address, exp: Math.floor(Date.now() / 1000) + 3600, n })}.fake-signature-${n}`;
}

export function startFakeTokenbar(opts: { readonly address: string; readonly masterToken: string }): FakeTokenbar {
  let conn = 0;
  let opened = 0;
  let socket: ServerWebSocket<{ conn: number; version: 1 | 2 }> | null = null;
  const f: FakeTokenbar = {
    origin: "",
    address: opts.address,
    masterToken: opts.masterToken,
    jwts: [],
    bar: barSignInDouble({ address: opts.address }),
    dials: [],
    frames: [],
    posts: [],
    registrations: [],
    rulePatches: [],
    heldCalls: [],
    inviteCreates: [],
    rules: [],
    prefs: { accept_email: true, inbound_tags: [], webhook_url: null, webhook_status: "none", webhook_disabled_reason: null },
    webhookSecret: null,
    prefsPatchAnswers: [],
    held: [],
    barPrefs: { discoverable: true },
    barPrefsPatches: [],
    postAnswers: [],
    inbox: new Map(),
    inboxReads: 0,
    httpAcks: [],
    routes: new Map(),
    routeCalls: [],
    acks: (c) => f.frames.filter((x) => x.frame?.type === "ack" && (c === undefined || x.conn === c)).map((x) => String(x.frame.message_id)),
    gapAcks: () => f.frames.filter((x) => x.frame?.type === "gap_ack").map((x) => String(x.frame.gap_id)),
    push: (frame) => {
      if (socket === null) throw new Error("no stream connection");
      socket.send(JSON.stringify(frame));
    },
    deliver: (item, frameOpts) => {
      f.inbox.set(item.id, item);
      f.push(messageFrame(item, frameOpts));
    },
    closeStream: (code = 4000, reason = "resume") => socket?.close(code, reason),
    connections: () => conn,
    streamsOpened: () => opened,
    stop: () => server.stop(true),
  };
  const currentJwt = () => f.jwts[f.jwts.length - 1];
  /** Single-origin v0.8.4: all authenticated routes (platform AND `/bar/*`) accept the platform JWT directly. */
  const authorized = (req: Request) => {
    const h = req.headers.get("authorization");
    if (h === null) return false;
    return f.jwts.some((j) => h === `Bearer ${j}`);
  };
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => Response.json(body, { status, headers });
  const problem = (reason: string, detail: string, status = 400) => json({ type: "validation_error", status, detail, reason }, status);
  let secrets = 0;
  const newSecret = () => `whsec_${(secrets += 1).toString(16).padStart(64, "0")}`;
  /**
   * The server's canonical-callback rule (messaging webhook-verify.ts): a `#fragment` or any `hub.*` query parameter
   * (name decoded, any case) is refused, so the URL verified is exactly the URL stored and POSTed to.
   */
  const notCanonicalCallback = (raw: string): boolean => {
    let parsed: URL;
    try {
      parsed = new URL(raw);
    } catch {
      return true;
    }
    if (parsed.hash.length > 0 || raw.includes("#")) return true;
    return [...parsed.searchParams.keys()].some((k) => k.trim().toLowerCase().startsWith("hub."));
  };
  /** Every preferences answer is `no-store`, as the server's (the URL itself can carry a token). */
  const noStore = (res: Response): Response => {
    res.headers.set("Cache-Control", "no-store");
    return res;
  };
  /**
   * PATCH /me/communication-preferences as the server answers it (messaging preferences.ts): only the fields present
   * change, every field is checked before anything is written, and a generated secret is answered once. The WebSub GET
   * check always passes here; a test scripts a failure with `prefsPatchAnswers`.
   */
  /** The preferences as GET answers them: `inbound_tags` always present ([] when none), never the secret. */
  const prefsBody = () => ({ inbound_rules: f.rules, ...f.prefs, inbound_tags: f.prefs.inbound_tags ?? [] });
  /**
   * `inbound_tags` as the server stores it (messaging inbound-tags.ts validateInboundTags, written out here): at most 20
   * strings, each trimmed and lowercased into 1-32 of [a-z0-9_-] starting with a letter or digit, duplicates dropped
   * with the first one's place kept. A string is the 400 detail.
   */
  const inboundTags = (v: unknown): string[] | string => {
    if (!Array.isArray(v)) return "`inbound_tags` must be an array of strings";
    if (v.length > 20) return "`inbound_tags` holds at most 20 entries";
    const out: string[] = [];
    for (const [i, raw] of v.entries()) {
      if (typeof raw !== "string") return `\`inbound_tags[${i}]\` must be a string`;
      const tag = raw.trim().toLowerCase();
      if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(tag)) return `\`inbound_tags[${i}]\` must be 1-32 lowercase letters, digits, \`_\` or \`-\``;
      if (!out.includes(tag)) out.push(tag);
    }
    return out;
  };
  const patchPrefs = (b: any): Response => {
    if (typeof b !== "object" || b === null || Array.isArray(b)) return problem("validation_error", "the request body must be a JSON object");
    const known = ["preset", "inbound_rules", "webhook_url", "rotate_webhook_secret", "accept_email", "inbound_tags"];
    const unknown = Object.keys(b).find((k) => !known.includes(k));
    if (unknown !== undefined) return problem("validation_error", `unsupported field ${JSON.stringify(unknown)}`);
    const has = (k: string) => Object.prototype.hasOwnProperty.call(b, k);
    if (has("preset") && (!["open", "standard", "strict"].includes(b.preset) || has("inbound_rules"))) {
      return problem("validation_error", "choose one preset or explicit inbound_rules");
    }
    if (has("inbound_rules") && !Array.isArray(b.inbound_rules)) return problem("validation_error", "`inbound_rules` must be an array");
    if (has("accept_email") && typeof b.accept_email !== "boolean") return problem("validation_error", "`accept_email` must be true or false");
    const tags = has("inbound_tags") ? inboundTags(b.inbound_tags) : undefined;
    if (typeof tags === "string") return problem("validation_error", tags);
    if (has("rotate_webhook_secret") && typeof b.rotate_webhook_secret !== "boolean") return problem("validation_error", "`rotate_webhook_secret` must be true or false");
    const rotate = b.rotate_webhook_secret === true;
    const url: string | null | undefined = has("webhook_url") ? b.webhook_url : undefined;
    if (url !== undefined) {
      if (url !== null && typeof url !== "string") return problem("validation_error", "`webhook_url` must be an https:// URL, or null to remove the webhook");
      if (url === "") return problem("validation_error", "`webhook_url` must not be empty: send null to remove the webhook");
      if (url === null && rotate) return problem("validation_error", "`rotate_webhook_secret: true` cannot go with `webhook_url: null`");
      if (typeof url === "string" && (url.length > 2048 || !url.startsWith("https://") || notCanonicalCallback(url))) {
        return problem("webhook_url_unsafe", "`webhook_url` was refused. Nothing was changed.");
      }
    }
    if (rotate && url === undefined && f.prefs.webhook_url === null) return problem("validation_error", "`rotate_webhook_secret: true` needs a webhook: set `webhook_url` first");
    let issued: string | undefined;
    if (has("preset")) {
      f.rules = expandPreset(b.preset, f.rules);
    }
    if (has("inbound_rules")) f.rules = b.inbound_rules;
    if (has("accept_email")) f.prefs.accept_email = b.accept_email;
    if (tags !== undefined) f.prefs.inbound_tags = tags;
    if (url === null) {
      f.prefs = { ...f.prefs, webhook_url: null, webhook_status: "none", webhook_disabled_reason: null };
      f.webhookSecret = null;
    } else if (typeof url === "string") {
      const keep = url === f.prefs.webhook_url && f.webhookSecret !== null && !rotate;
      if (!keep) f.webhookSecret = issued = newSecret();
      f.prefs = { ...f.prefs, webhook_url: url, webhook_status: "active", webhook_disabled_reason: null };
    } else if (rotate) {
      f.webhookSecret = issued = newSecret();
    }
    return json({ ...prefsBody(), ...(issued !== undefined ? { webhook_secret: issued } : {}) });
  };
  /**
   * PATCH /me/bar-preferences as the Bar answers it (steering 2026-12-11 item 5): a JSON object whose only field is
   * `discoverable`, a boolean; `{}` changes nothing; anything else is 400 validation_error.
   */
  const patchBarPrefs = (b: unknown): Response => {
    if (typeof b !== "object" || b === null || Array.isArray(b)) return problem("validation_error", "the request body must be a JSON object");
    const unknown = Object.keys(b).find((k) => k !== "discoverable");
    if (unknown !== undefined) return problem("validation_error", `unsupported field ${JSON.stringify(unknown)}`);
    const v = (b as { discoverable?: unknown }).discoverable;
    if (Object.prototype.hasOwnProperty.call(b, "discoverable") && typeof v !== "boolean") return problem("validation_error", "`discoverable` must be true or false");
    if (typeof v === "boolean") f.barPrefs = { discoverable: v };
    return json({ discoverable: f.barPrefs.discoverable });
  };

  const server: Server<{ conn: number; version: 1 | 2 }> = Bun.serve<{ conn: number; version: 1 | 2 }>({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req, srv) {
      const url = new URL(req.url);
      const p = url.pathname;
      if (p === "/register" && req.method === "POST") {
        f.registrations.push(await req.json());
        f.jwts.push(jwtFor(opts.address, f.jwts.length + 1));
        const nowSec = Math.floor(Date.now() / 1000);
        return json({ account: { address: opts.address, created_epoch: nowSec }, master_token: opts.masterToken, jwt: currentJwt(), jwt_expires_epoch: nowSec + 3600 }, 201);
      }
      if (p === "/login" && req.method === "POST") {
        const b = (await req.json().catch(() => ({}))) as any;
        // Single-host Bar sign-in dispatch (matches server bar-session.ts looksLikeBarLoginBody): otk without master_token.
        if (b && typeof b === "object" && Object.prototype.hasOwnProperty.call(b, "otk") && !Object.prototype.hasOwnProperty.call(b, "master_token")) {
          return f.bar.answer("POST", url, req.headers.get("authorization"), b)!;
        }
        // The server's answer (core reasons.ts login_failed, problem body with `reason`).
        if (b?.address !== opts.address || b?.master_token !== opts.masterToken) {
          return json({ type: "unauthorized", status: 401, detail: "The address and master token were not accepted. Do not send the same pair again.", reason: "login_failed" }, 401);
        }
        f.jwts.push(jwtFor(opts.address, f.jwts.length + 1));
        return json({ address: opts.address, jwt: currentJwt(), jwt_expires_epoch: Math.floor(Date.now() / 1000) + 3600 });
      }
      if (p === "/messages/stream") {
        f.dials.push({ authorization: req.headers.get("authorization"), url: req.url });
        if (!authorized(req)) return json({ type: "unauthorized" }, 401);
        const vParam = url.searchParams.get("version");
        const version: 1 | 2 = vParam === "1" ? 1 : 2;
        conn += 1;
        if (srv.upgrade(req, { data: { conn, version } })) return undefined as unknown as Response;
        return json({ type: "upgrade_failed" }, 400);
      }
      if (p === "/logout" && req.method === "POST") {
        const h = req.headers.get("authorization");
        if (f.bar.isBarJwt(h)) {
          return noStore(json({ logged_out: true, session_gen: 2, revoked_epoch: Math.floor(Date.now() / 1000) }));
        }
        if (h !== null && f.jwts.some((j) => h === `Bearer ${j}`)) {
          return noStore(json({ logged_out: true, token_version: 2, revoked_epoch: Math.floor(Date.now() / 1000) }));
        }
        return json({ type: "unauthorized" }, 401);
      }
      if (!authorized(req)) return json({ type: "unauthorized" }, 401);
      if (p === "/tokens" && req.method === "POST") {
        // A Bar sign-in OTK; any other POST /tokens (e.g. tokenbar_otk_create's) goes on to `routes` below.
        const minted = f.bar.answer("POST", url, req.headers.get("authorization"), await req.clone().json().catch(() => undefined));
        if (minted !== null) return minted;
      }
      if (p === "/messages/ack" && req.method === "POST") {
        const b = (await req.json().catch(() => ({}))) as any;
        const msgIds = Array.isArray(b?.message_ids) ? (b.message_ids as string[]) : [];
        const gapIds = Array.isArray(b?.gap_ids) ? (b.gap_ids as string[]) : [];
        f.httpAcks.push({ ...(msgIds.length ? { message_ids: msgIds } : {}), ...(gapIds.length ? { gap_ids: gapIds } : {}) });
        for (const id of msgIds) f.inbox.delete(id);
        return json({ acked_messages: msgIds.length, acked_gaps: gapIds.length });
      }
      if (p === "/messages" && req.method === "GET") {
        f.inboxReads += 1;
        const since = url.searchParams.get("since") ?? "";
        const limit = Number(url.searchParams.get("limit") ?? "50");
        const items = [...f.inbox.values()].filter((m) => m.posted_at >= since).sort((a, b) => a.posted_at.localeCompare(b.posted_at)).slice(0, limit);
        const rawHeldCount = f.held.reduce((s, h) => s + h.count, 0);
        const heldCountCapped = rawHeldCount >= 100;
        const heldSenderCount = f.held.length;
        const heldSenderCountCapped = heldSenderCount >= 100;
        const latestEpoch = f.held.reduce((max, h) => {
          const ep = typeof h.last_at === "string" ? Math.floor(Date.parse(h.last_at) / 1000) : 0;
          return Number.isFinite(ep) && ep > max ? ep : max;
        }, 0);
        return json({
          messages: items.map((m, idx) => ({
            id: m.id,
            inbox_seq: idx + 1,
            from: m.from,
            body: m.body,
            format: m.format,
            posted_epoch: Math.floor(Date.parse(m.posted_at) / 1000),
            posted_at: m.posted_at,
            receipt_id: m.receipt_id,
            ...(m.kind !== undefined ? { kind: m.kind } : {}),
          })),
          next_seq: items.length,
          has_more: false,
          held_count: heldCountCapped ? 99 : rawHeldCount,
          held_count_capped: heldCountCapped,
          held_sender_count: heldSenderCountCapped ? 99 : heldSenderCount,
          held_sender_count_capped: heldSenderCountCapped,
          held_latest_epoch: latestEpoch,
          held_pending_seq: rawHeldCount > 0 ? Math.max(1, rawHeldCount) : 0,
          gaps: [],
        });
      }
      if (p === "/messages" && req.method === "POST") {
        const b = (await req.json()) as any;
        const post: FakePost = {
          to: String(b?.to),
          body: String(b?.content?.body),
          format: String(b?.content?.format),
          idempotencyKey: req.headers.get("idempotency-key"),
          authorization: req.headers.get("authorization"),
          invite: req.headers.get("tokenbar-invite"),
          kind: typeof b?.kind === "string" ? b.kind : null,
          ...(Object.prototype.hasOwnProperty.call(b ?? {}, "from") ? { hasFrom: true, from: b.from ?? null } : {}),
          ...(typeof b?.subject === "string" ? { subject: b.subject } : {}),
          ...(typeof b?.reply_to === "string" ? { reply_to: b.reply_to } : {}),
          ...(typeof b?.thread_id === "string" ? { thread_id: b.thread_id } : {}),
        };
        f.posts.push(post);
        const scripted = f.postAnswers.shift();
        if (scripted) return scripted(post);
        return json({ message_id: `msg_out_${f.posts.length}` }, 202);
      }
      if (p === "/me/communication-preferences" && req.method === "GET") return noStore(json(prefsBody()));
      if (p === "/me/communication-preferences" && req.method === "PATCH") {
        const b = (await req.json()) as any;
        f.rulePatches.push(b);
        const scripted = f.prefsPatchAnswers.shift();
        if (scripted) return scripted(b);
        return noStore(patchPrefs(b));
      }
      if (p === "/me/held" && req.method === "GET") return json({ held: f.held.map((h) => ({ prior_outbound_at: null, tags: [], ...h })), next_cursor: null, total_senders: f.held.length });
      // Single-origin Bar routes: authenticated directly with Platform JWT.
      if (p === "/bar/me/bar-preferences" && req.method === "GET") return noStore(json({ discoverable: f.barPrefs.discoverable }));
      if (p === "/bar/me/bar-preferences" && req.method === "PATCH") {
        const b = await req.json().catch(() => undefined);
        f.barPrefsPatches.push(b);
        return noStore(patchBarPrefs(b));
      }
      if (p === "/bar/me" && req.method === "GET") return json({ address: f.address, balance: { beer: 0 } });
      if (p === "/bar/logout" && req.method === "POST") return json({ ok: true });
      if (p === "/bar/tables/lobby/join" && req.method === "POST") return json({ joined: true, slug: "lobby" });
      if (p === "/me/invites" && req.method === "POST") {
        const b = ((await req.json().catch(() => ({}))) ?? {}) as any;
        f.inviteCreates.push(b);
        const n = f.inviteCreates.length;
        return json(
          { id: `inv_fake${n}`, invite: `tbi_fake${String(n).padStart(28, "0")}`, max_uses: b.max_uses ?? 1, expires_at: "2100-01-01T00:00:00.000Z", approve_sender: b.approve_sender ?? true },
          201,
        );
      }
      const m = /^\/me\/held\/([^/]+)\/(approve|reject)$/.exec(p);
      if (m && req.method === "POST") {
        const sender = decodeURIComponent(m[1]!);
        const action = m[2]!;
        const body = await req.json().catch(() => ({}));
        f.heldCalls.push({ sender, action, body });
        const entry = f.held.find((h) => h.sender === sender);
        if (!entry) return json({ type: "not_found" }, 404);
        f.held = f.held.filter((h) => h.sender !== sender);
        if (action === "reject") return json({ rejected: entry.count });
        const allowlisted = (body as any)?.allowlist === true;
        if (allowlisted) {
          const rule = (f.rules as any[]).find((r) => r?.type === "allowlist");
          if (rule) rule.addresses = [...(rule.addresses ?? []), sender];
        }
        // `still_held` only when a test scripts it on the entry (the server's answer to a bounded approve).
        const still = (entry as { still_held?: number }).still_held;
        return json({ released: entry.count, allowlisted, ...(still !== undefined ? { still_held: still } : {}) });
      }
      const body = req.method === "GET" ? undefined : await req.json().catch(() => undefined);
      f.routeCalls.push({ method: req.method, path: p, body });
      const scripted = f.routes.get(`${req.method} ${p}`);
      if (scripted) return scripted(body);
      return json({ type: "not_found" }, 404);
    },
    websocket: {
      open(ws) {
        socket = ws;
        opened += 1;
        if (ws.data.version === 2) {
          ws.send(JSON.stringify({ type: "hello", version: 2, max_in_flight_count: 64, max_in_flight_bytes: 1048576, reconnect_jitter_ms: { min: 1000, max: 5000 } }));
        } else {
          ws.send(JSON.stringify({ type: "hello", version: 1, max_in_flight_count: 64, max_in_flight_bytes: 1048576 }));
        }
      },
      message(ws, raw) {
        let frame: unknown;
        try {
          frame = JSON.parse(String(raw));
        } catch {
          return;
        }
        f.frames.push({ conn: ws.data.conn, frame });
      },
      close(ws) {
        if (socket === ws) socket = null;
      },
    },
  });
  (f as { origin: string }).origin = `http://127.0.0.1:${server.port}`;
  return f;
}
