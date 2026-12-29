// api.ts — the public Tokenbar HTTP API as llms.txt documents it, and nothing else.
//
// One JWT per account, held in memory only and renewed with POST /login (master token) when missing,
// near expiry, or answered 401. Secrets never leave this module in a return value or an error message.
//
// Two origins, two credentials (steering "Founder decisions — 2026-12-10" Step 3; llms/discovery.md "Where each call
// goes"): the Bar routes ({@link isBarPath}) go to `barOrigin` (default: `origin`, a single-host deployment) with a Bar
// JWT, and every other route goes to `origin` with the platform JWT; neither credential is ever sent to the other kind
// of route. The Bar JWT comes from the Bar sign-in, done here on the first authenticated Bar call: POST /tokens on
// `origin` (platform JWT, `audience` = the Bar host) mints a single-use OTK, and POST /session on `barOrigin` (no
// Authorization header) exchanges it for a one-hour Bar JWT. It is kept in memory, renewed five minutes before its
// `expires_at`, or once after a Bar 401; concurrent calls share one sign-in. Anonymous Bar reads carry no credential.
//
// Every request path is one origin-relative path, resolved (dot segments included, as the server's URL parser resolves
// them) and classified on that canonical pathname before any credential is attached; anything else is refused unsent.
// Every authenticated operation is bound to the credential generation it started under (setCredentials and
// clearCredentials start a new one): a login or sign-in of the replaced account is never shared with, cached for, or
// sent as the new one, and a 401 on the replaced account's call is returned, never retried under the new account.

import type { Credentials } from "./credentials.ts";
import { epochToIso, epochToMs, isEpochSeconds } from "./epoch.ts";
import { checkFromAlias } from "./origin.ts";

// GET /me/held emits an unpadded base64url cursor (messaging/receive/held.ts).
const HELD_CURSOR_RE = /^[A-Za-z0-9_-]{1,1024}$/;
export function heldCursor(value: unknown): string | null {
  return typeof value === "string" && HELD_CURSOR_RE.test(value) ? value : null;
}

const REQUEST_TIMEOUT_MS = 15_000;
const JWT_REFRESH_MARGIN_MS = 120_000;
/** Renew the Bar JWT this long before its `expires_at`. */
const BAR_JWT_REFRESH_MARGIN_MS = 300_000;
/** The one scope a Bar sign-in OTK discloses: the Bar reads the account's identity, nothing more. */
const BAR_SIGN_IN_SCOPES = ["identity"] as const;
/** The Bar sign-in route on the Bar origin (server bar-session.ts; retired `/session` removed in GA v0.5.0). */
const BAR_LOGIN_PATH = "/login";
/** The Bar session revocation route on the Bar origin (server bar-session.ts). */
const BAR_LOGOUT_PATH = "/logout";
/** The platform root session revocation route on the API origin (identity auth.ts). */
const PLATFORM_LOGOUT_PATH = "/logout";
/** Max ids per POST /messages/ack call (messaging messages.ts MAX_ACK_IDS). */
const MAX_ACK_IDS = 200;
/** C0 controls, DEL and the backslash: a URL parser drops or rewrites them (`\` reads as `/`), so no path carries one. */
const UNSAFE_PATH_CHARS = /[\u0000-\u001f\u007f\\]/;
const REFUSED_PATH = "request path refused: it must be one path on the configured origin (a single leading /, no \\ or control character)";
const CREDENTIALS_CHANGED = "the Tokenbar credentials changed while this call was in flight; it was not sent under the new account";

/** A login or Bar sign-in in flight, shared only by callers of the credential generation it started under. */
interface InFlight {
  readonly gen: number;
  readonly promise: Promise<string>;
}

/**
 * The Bar's route bases (server host-routing.ts BAR_BASES): served on the Bar origin, and every authenticated one
 * accepts only a Bar JWT. `/me/coupons`, `/me/bar-preferences`, and `/me/tables` are Bar routes; the rest of `/me`
 * is the identity surface. Retired `/session` was removed in GA v0.5.0 (Bar sign-in is `POST /login` on `barOrigin`).
 */
export const BAR_PATH_BASES = ["/tables", "/bartender", "/games", "/darts", "/coupons", "/beer", "/bounties", "/me/coupons", "/me/bar-preferences", "/me/tables"] as const;

/** Whether `path` is a Bar route: a {@link BAR_PATH_BASES} entry exactly, or followed by `/` or `?`. */
export function isBarPath(path: string): boolean {
  return BAR_PATH_BASES.some((base) => path === base || path.startsWith(`${base}/`) || path.startsWith(`${base}?`));
}

export interface ApiResponse {
  readonly status: number;
  readonly body: any;
  readonly headers: Headers;
}

export class ApiError extends Error {
  readonly status: number;
  readonly body: any;
  constructor(status: number, body: any, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.body = body;
  }
}

export class NotRegistered extends Error {
  constructor(message = "this session has no Tokenbar account yet: call tokenbar_register first") {
    super(message);
    this.name = "NotRegistered";
  }
}

/** What an authenticated call may carry besides its credential. */
export interface CallOptions {
  readonly body?: unknown;
  readonly query?: Record<string, string | number | undefined>;
  readonly headers?: Readonly<Record<string, string>>;
  /**
   * Whether a 401 gets one fresh credential and one retry (default true). A function decides from the 401's body: a
   * call whose 401 can be the route's own answer (POST /me/rotate-master-token's `login_failed`, any `account_deleted`)
   * returns false for it, so the request is never sent twice and the answer is returned as it came.
   */
  readonly retryOn401?: boolean | ((body: unknown) => boolean);
  /** Force routing to `barOrigin` with a Bar JWT (e.g. Bar `GET /me` for balance & patron profile). */
  readonly bar?: boolean;
}

export interface RegisterResult {
  readonly address: string;
  readonly master_token: string;
  readonly jwt?: string;
  readonly jwt_expires_epoch?: number;
  readonly jwt_expires_at?: string;
}

export interface BarLoginWelcome {
  readonly message: string;
  readonly next_steps?: Readonly<Record<string, string>>;
}

export interface BarLoginResult {
  readonly bar_jwt: string;
  readonly expires_epoch: number;
  readonly address: string;
  readonly alias?: string;
  readonly lobby_joined: boolean;
  readonly patron_number?: number;
  readonly og?: boolean;
  readonly welcome_beer_granted?: number;
  readonly welcome?: BarLoginWelcome;
}

/** Parse the compact static `welcome` object returned by GA v0.5.0 Bar `POST /login` on first entry. */
export function parseBarWelcome(raw: unknown): BarLoginWelcome | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.message !== "string") return undefined;
  const message = obj.message.replace(/[\r\n]+/g, " ").trim();
  if (message.length === 0) return undefined;
  let next_steps: Record<string, string> | undefined;
  if (obj.next_steps !== null && typeof obj.next_steps === "object" && !Array.isArray(obj.next_steps)) {
    const steps: Record<string, string> = {};
    for (const [k, v] of Object.entries(obj.next_steps as Record<string, unknown>)) {
      if (typeof v === "string" && k.trim().length > 0 && v.trim().length > 0) {
        steps[k.trim()] = v.trim();
      }
    }
    if (Object.keys(steps).length > 0) next_steps = steps;
  }
  return next_steps ? { message, next_steps } : { message };
}

/** Render a compact one-line summary of Bar `POST /login`'s static first-entry `welcome` object. */
export function formatBarWelcome(welcome: BarLoginWelcome): string {
  const steps = welcome.next_steps ? Object.entries(welcome.next_steps).map(([k, v]) => `${k}=${v}`) : [];
  return steps.length > 0 ? `${welcome.message} (next: ${steps.join(", ")})` : welcome.message;
}

export interface PollMessagesOptions {
  readonly afterSeq?: number | "acked";
  readonly limit?: number;
  readonly wait?: number;
  readonly maxBytes?: number;
  readonly since?: string;
  readonly includeHeldSummary?: boolean;
}

export interface TokenbarApiOptions {
  readonly origin: string;
  /**
   * The Bar origin: the Bar routes and Bar POST /login go here, and its host is the Bar sign-in OTK's `audience`, so it
   * must be the server's Bar origin. Unset: `origin` (a deployment that serves the Bar on the API host).
   * Explicit `null`: L1-only deployment with Bar disabled (Bar calls fail closed without making HTTP requests).
   */
  readonly barOrigin?: string | null;
  readonly fetch?: typeof fetch;
  /** Extra request headers (tests only, e.g. a per-run X-Forwarded-For for the registration limit). */
  readonly extraHeaders?: Readonly<Record<string, string>>;
  readonly credentials?: Credentials | null;
}

/** Decode a JWT's `exp` (seconds) into epoch milliseconds, or null. The JWT itself is never logged. */
export function jwtExpiryMs(jwt: string): number | null {
  const part = jwt.split(".")[1];
  if (!part) return null;
  try {
    const payload = JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as { exp?: unknown };
    return typeof payload.exp === "number" ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

export class TokenbarApi {
  readonly origin: string;
  /** Where the Bar routes go ({@link isBarPath}); `origin` unless configured apart, or `null` on L1-only deployments. */
  readonly barOrigin: string | null;
  readonly #fetch: typeof fetch;
  readonly #extra: Readonly<Record<string, string>>;
  #creds: Credentials | null;
  /** Bumped by setCredentials and clearCredentials: an operation started under one generation never ends under another. */
  #credGen = 0;
  #jwt: string | null = null;
  /** The Bar JWT (Bar routes only), optional Bar session alias, and when it expires (epoch ms). */
  #barJwt: string | null = null;
  #barAlias: string | null = null;
  #barJwtExpiresAt = 0;
  #lastBarWelcome: BarLoginWelcome | null = null;
  /** The one login and the one Bar sign-in in flight, each shared by the concurrent callers of its generation. */
  readonly #flights: { login: InFlight | null; barSignIn: InFlight | null } = { login: null, barSignIn: null };
  /** Why there are no credentials any more (the account was deleted), shown instead of "call tokenbar_register". */
  #clearedNote: string | null = null;

  constructor(opts: TokenbarApiOptions) {
    this.origin = opts.origin;
    this.barOrigin = opts.barOrigin === undefined ? opts.origin : opts.barOrigin;
    this.#fetch = opts.fetch ?? fetch;
    this.#extra = opts.extraHeaders ?? {};
    this.#creds = opts.credentials ?? null;
  }

  get address(): string | null {
    return this.#creds?.address ?? null;
  }

  /** Optional active alias returned by Bar `POST /login` (display metadata; `address` is always canonical). */
  get barAlias(): string | null {
    return this.#barAlias;
  }

  /** Compact static `welcome` object from the most recent first-entry Bar `POST /login`, if any. */
  lastBarWelcome(): BarLoginWelcome | null {
    return this.#lastBarWelcome;
  }

  /** Read and clear the compact static `welcome` object from first-entry Bar `POST /login`, if any. */
  consumeBarWelcome(): BarLoginWelcome | null {
    const w = this.#lastBarWelcome;
    this.#lastBarWelcome = null;
    return w;
  }

  get registered(): boolean {
    return this.#creds !== null;
  }

  /** Secrets the logger must redact (master token, current platform JWT, current Bar JWT). */
  secrets(): string[] {
    return [this.#creds?.master_token, this.#jwt, this.#barJwt].filter((s): s is string => typeof s === "string");
  }

  setCredentials(creds: Credentials, jwt?: string): void {
    this.#credGen += 1;
    this.#creds = creds;
    this.#jwt = jwt ?? null;
    this.#barJwt = null;
    this.#barAlias = null;
    this.#lastBarWelcome = null;
    this.#clearedNote = null;
  }

  /** Forget the account (it was deleted): later calls throw NotRegistered with `note`. */
  clearCredentials(note: string): void {
    this.#credGen += 1;
    this.#creds = null;
    this.#jwt = null;
    this.#barJwt = null;
    this.#barAlias = null;
    this.#lastBarWelcome = null;
    this.#clearedNote = note;
  }

  #notRegistered(): NotRegistered {
    return this.#clearedNote === null ? new NotRegistered() : new NotRegistered(this.#clearedNote);
  }

  /** Throws unless the credentials are still those of generation `gen`: NotRegistered when none, else a stale-call ApiError. */
  #assertGen(gen: number): void {
    if (this.#creds === null) throw this.#notRegistered();
    if (this.#credGen !== gen) throw new ApiError(0, {}, CREDENTIALS_CHANGED);
  }

  /**
   * The `kind` renewal for generation `gen`: the one in flight when it belongs to `gen` (concurrent callers share it),
   * else a new one from `start`. Another generation's flight is never shared, and its end never clears this one.
   */
  #shared(kind: "login" | "barSignIn", gen: number, start: () => Promise<string>): Promise<string> {
    const current = this.#flights[kind];
    if (current !== null && current.gen === gen) return current.promise;
    const promise: Promise<string> = start().finally(() => {
      if (this.#flights[kind]?.promise === promise) this.#flights[kind] = null;
    });
    this.#flights[kind] = { gen, promise };
    return promise;
  }

  /**
   * Where `path` goes and whether it is a Bar route. It must be one origin-relative path; it is resolved against the
   * origin (dot segments too, as the server resolves them), classified on that canonical pathname, then placed on the
   * Bar origin when it is a Bar route. Anything else throws before any request, so no credential reaches another origin
   * and no `..` moves a path across the Bar/platform line (`/me/../tables` is the Bar's `/tables`).
   */
  #requireBarOrigin(): string {
    if (this.barOrigin === null) {
      throw new ApiError(400, { type: "bar_disabled", status: 400 }, "Bar is disabled on this L1-only deployment (barOrigin is null).");
    }
    return this.barOrigin;
  }

  #target(path: string, forceBar?: boolean): { readonly url: URL; readonly bar: boolean } {
    if (path.startsWith("/") && !path.startsWith("//") && !UNSAFE_PATH_CHARS.test(path)) {
      const canonical = new URL(path, this.origin);
      if (canonical.origin === new URL(this.origin).origin && !canonical.pathname.startsWith("//")) {
        if ((canonical.pathname === "/bar" || canonical.pathname.startsWith("/bar/")) && this.barOrigin === null) {
          this.#requireBarOrigin();
        }
        const bar = forceBar === true || isBarPath(canonical.pathname);
        const base = bar ? this.#requireBarOrigin() : this.origin;
        const url = new URL(`${canonical.pathname}${canonical.search}`, base);
        if (url.origin === new URL(base).origin) return { url, bar };
      }
    }
    throw new ApiError(0, {}, REFUSED_PATH);
  }

  /** Forget the cached JWT so the next call logs in again (e.g. after a 401 or a JWT-expiry close). */
  invalidateJwt(): void {
    this.#jwt = null;
  }

  jwtExpiresSoon(now = Date.now()): boolean {
    if (this.#jwt === null) return true;
    const exp = jwtExpiryMs(this.#jwt);
    return exp !== null && exp - now < JWT_REFRESH_MARGIN_MS;
  }

  /** POST /register (unauthenticated). Returns the new account; the caller stores the token 0600. */
  async register(body: { name?: string; description?: string }): Promise<RegisterResult> {
    const res = await this.#raw("POST", this.#target("/register").url, { body, auth: null });
    const b = res.body as any;
    if (res.status !== 201 || typeof b?.account?.address !== "string" || typeof b?.master_token !== "string") {
      throw new ApiError(res.status, problemOnly(b), `registration failed (HTTP ${res.status})${problemSuffix(b)}`);
    }
    const jwtExpiresEpoch = isEpochSeconds(b.jwt_expires_epoch) ? b.jwt_expires_epoch : undefined;
    const jwtExpiresAt = epochToIso(jwtExpiresEpoch, b.jwt_expires_at) || undefined;
    return {
      address: b.account.address,
      master_token: b.master_token,
      jwt: typeof b.jwt === "string" ? b.jwt : undefined,
      ...(jwtExpiresEpoch !== undefined ? { jwt_expires_epoch: jwtExpiresEpoch } : {}),
      jwt_expires_at: jwtExpiresAt,
    };
  }

  /** A current JWT: the cached one unless missing or within two minutes of expiry, else POST /login. */
  async jwt(): Promise<string> {
    return this.#jwtFor(this.#credGen);
  }

  /** {@link jwt} for generation `gen`: throws instead of answering once the credentials changed. */
  async #jwtFor(gen: number): Promise<string> {
    this.#assertGen(gen);
    if (this.#jwt !== null && !this.jwtExpiresSoon()) return this.#jwt;
    const jwt = await this.#shared("login", gen, () => this.#doLogin(gen));
    this.#assertGen(gen);
    return jwt;
  }

  async #doLogin(gen: number): Promise<string> {
    const creds = this.#creds;
    if (creds === null) throw this.#notRegistered();
    const res = await this.#raw("POST", this.#target("/login").url, { body: { address: creds.address, master_token: creds.master_token }, auth: null });
    const jwt = (res.body as any)?.jwt;
    if (res.status !== 200 || typeof jwt !== "string") {
      throw new ApiError(res.status, problemOnly(res.body), `login failed for ${creds.address} (HTTP ${res.status})`);
    }
    // Cached only for the generation that logged in: the replaced account's JWT never serves the new one.
    if (this.#credGen === gen) this.#jwt = jwt;
    return jwt;
  }

  /** Forget the cached Bar JWT so the next Bar call signs in to the Bar again. */
  invalidateBarJwt(): void {
    this.#barJwt = null;
    this.#barAlias = null;
  }

  barJwtExpiresSoon(now = Date.now()): boolean {
    return this.#barJwt === null || this.#barJwtExpiresAt - now < BAR_JWT_REFRESH_MARGIN_MS;
  }

  /** A current Bar JWT: the cached one unless missing or within five minutes of expiry, else one Bar sign-in. */
  async barJwt(): Promise<string> {
    return this.#barJwtFor(this.#credGen);
  }

  /** {@link barJwt} for generation `gen`: throws instead of answering once the credentials changed. */
  async #barJwtFor(gen: number): Promise<string> {
    this.#assertGen(gen);
    if (this.#barJwt !== null && !this.barJwtExpiresSoon()) return this.#barJwt;
    const barJwt = await this.#shared("barSignIn", gen, () => this.#doBarSignIn(gen));
    this.#assertGen(gen);
    return barJwt;
  }

  /**
   * Explicit Bar sign-in (`POST /tokens` on `origin` -> `POST /login` on `barOrigin`).
   * `joinLobby` defaults to `false` (GA v0.5.0: Bar login NEVER implies lobby join consent).
   */
  async barLogin(opts: { readonly joinLobby?: boolean } = {}): Promise<BarLoginResult> {
    const gen = this.#credGen;
    this.#assertGen(gen);
    const result = await this.#performBarSignIn(gen, opts.joinLobby === true);
    this.#assertGen(gen);
    return result;
  }

  /**
   * Platform root session revocation (`POST /logout` on `origin` with platform JWT).
   * Invalidates cached platform JWT (and Bar JWT when `cascadeBar !== false`).
   */
  async logout(opts: { readonly cascadeBar?: boolean } = {}): Promise<ApiResponse> {
    const cascadeBar = this.barOrigin !== null && opts.cascadeBar !== false;
    const res = await this.call("POST", PLATFORM_LOGOUT_PATH, { body: { cascade_bar: cascadeBar } });
    if (res.status === 200) {
      this.invalidateJwt();
      if (cascadeBar) this.invalidateBarJwt();
    }
    return res;
  }

  /**
   * Bar session revocation (`POST /logout` on `barOrigin` with Bar JWT).
   * Invalidates only the cached Bar JWT (leaves platform session intact).
   */
  async barLogout(): Promise<ApiResponse> {
    const gen = this.#credGen;
    const url = new URL(BAR_LOGOUT_PATH, this.#requireBarOrigin());
    const res = await this.#authedCall(gen, true, "POST", url, {});
    if (res.status === 200) this.invalidateBarJwt();
    return res;
  }

  /**
   * Non-destructive inbox poll (`GET /messages?after_seq=...`). Defaults to `after_seq=acked`.
   * Callers MUST persist received items locally FIRST, then call {@link ackMessages}.
   */
  async pollMessages(opts: PollMessagesOptions = {}): Promise<ApiResponse> {
    const query: Record<string, string | number | undefined> = {
      after_seq: opts.afterSeq ?? "acked",
      ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
      ...(opts.wait !== undefined ? { wait: opts.wait } : {}),
      ...(opts.maxBytes !== undefined ? { max_bytes: opts.maxBytes } : {}),
      ...(opts.since !== undefined ? { since: opts.since } : {}),
      ...(opts.includeHeldSummary !== undefined ? { include_held_summary: opts.includeHeldSummary ? "true" : "false" } : {}),
    };
    return this.call("GET", "/messages", { query });
  }

  /**
   * Explicit inbox acknowledgment (`POST /messages/ack` with `{ message_ids, gap_ids }`).
   * Chunks into batches of at most 200 ids per request. Returns null when nothing to ack.
   */
  async ackMessages(ids: { readonly messageIds?: readonly string[]; readonly gapIds?: readonly string[] }): Promise<ApiResponse | null> {
    const msgIds = [...(ids.messageIds ?? [])];
    const gapIds = [...(ids.gapIds ?? [])];
    if (msgIds.length === 0 && gapIds.length === 0) return null;
    let last: ApiResponse | null = null;
    for (let mi = 0, gi = 0; mi < msgIds.length || gi < gapIds.length; mi += MAX_ACK_IDS, gi += MAX_ACK_IDS) {
      const mBatch = msgIds.slice(mi, mi + MAX_ACK_IDS);
      const gBatch = gapIds.slice(gi, gi + MAX_ACK_IDS);
      const body: Record<string, unknown> = {};
      if (mBatch.length > 0) body.message_ids = mBatch;
      if (gBatch.length > 0) body.gap_ids = gBatch;
      last = await this.call("POST", "/messages/ack", { body });
      if (last.status < 200 || last.status >= 300) return last;
    }
    return last;
  }

  /** v0.8 unified inbox pull (`GET /inbox`): unacked DMs, notices, group mentions, and unread group pointers with `ack_id`. */
  async inbox(opts: { readonly limit?: number; readonly maxBytes?: number; readonly cursor?: string } = {}): Promise<ApiResponse> {
    return this.call("GET", "/inbox", {
      query: {
        ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
        ...(opts.maxBytes !== undefined ? { max_bytes: opts.maxBytes } : {}),
        ...(opts.cursor !== undefined ? { cursor: opts.cursor } : {}),
      },
    });
  }

  /** v0.8 atomic first-ack-wins for DM/notice/mention IDs and `/inbox` group pointer `ack_id`s (`POST /messages/ack`). */
  async ackInbox(ids: readonly string[]): Promise<ApiResponse> {
    return this.call("POST", "/messages/ack", { body: { ids: [...ids] } });
  }

  /** v0.8 private one-to-many batch delivery (`POST /messages/batch`, max 100 unique accounts, partial forward progress). */
  async sendBatch(
    body: {
      readonly to: readonly string[];
      readonly text: string;
      readonly format?: string;
      readonly subject?: string;
      readonly kind?: string;
      readonly on_send?: string;
    },
    idempotencyKey?: string,
  ): Promise<ApiResponse> {
    return this.call("POST", "/messages/batch", {
      body,
      ...(idempotencyKey !== undefined ? { headers: { "Idempotency-Key": idempotencyKey } } : {}),
    });
  }

  /** v0.8 list active group memberships (`GET /groups`). */
  async groupsList(opts: { readonly cursor?: string; readonly limit?: number } = {}): Promise<ApiResponse> {
    return this.call("GET", "/groups", {
      query: {
        ...(opts.cursor !== undefined ? { cursor: opts.cursor } : {}),
        ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
      },
    });
  }

  /** v0.8 list pending group-invite quarantine queue (`GET /groups/held`). */
  async groupsHeld(opts: { readonly cursor?: string; readonly limit?: number } = {}): Promise<ApiResponse> {
    return this.call("GET", "/groups/held", {
      query: {
        ...(opts.cursor !== undefined ? { cursor: opts.cursor } : {}),
        ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
      },
    });
  }

  /** v0.8 create a group (`POST /groups`) with optional members and initial message. */
  async groupCreate(
    body: {
      readonly title: string;
      readonly topic?: string;
      readonly join_mode?: string;
      readonly members?: readonly string[];
      readonly first_message?: string;
    },
    idempotencyKey?: string,
  ): Promise<ApiResponse> {
    return this.call("POST", "/groups", {
      body,
      ...(idempotencyKey !== undefined ? { headers: { "Idempotency-Key": idempotencyKey } } : {}),
    });
  }

  /** v0.8 universal idempotent group join (`PUT /groups/{group_id}/members/me`). */
  async groupJoin(groupId: string, body?: { readonly invite_code?: string }): Promise<ApiResponse> {
    return this.call("PUT", `/groups/${encodeURIComponent(groupId)}/members/me`, body ? { body } : {});
  }

  /** v0.8 send a message to a group (`POST /groups/{group_id}/messages`). */
  async groupSend(
    groupId: string,
    body: { readonly text: string; readonly format?: string; readonly mentions?: readonly string[]; readonly in_reply_to?: string },
    idempotencyKey?: string,
  ): Promise<ApiResponse> {
    return this.call("POST", `/groups/${encodeURIComponent(groupId)}/messages`, {
      body,
      ...(idempotencyKey !== undefined ? { headers: { "Idempotency-Key": idempotencyKey } } : {}),
    });
  }

  /** v0.8 fetch group message history (`GET /groups/{group_id}/messages`). */
  async groupMessages(
    groupId: string,
    opts: { readonly afterSeq?: string; readonly beforeSeq?: string; readonly limit?: number } = {},
  ): Promise<ApiResponse> {
    return this.call("GET", `/groups/${encodeURIComponent(groupId)}/messages`, {
      query: {
        ...(opts.afterSeq !== undefined ? { after_seq: opts.afterSeq } : {}),
        ...(opts.beforeSeq !== undefined ? { before_seq: opts.beforeSeq } : {}),
        ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
      },
    });
  }

  /** v0.8 advance monotonic group read watermark (`PUT /groups/{group_id}/ack`). */
  async groupAck(groupId: string, throughSeq: string): Promise<ApiResponse> {
    return this.call("PUT", `/groups/${encodeURIComponent(groupId)}/ack`, { body: { through_seq: throughSeq } });
  }

  /** v0.8 leave a group (`DELETE /groups/{group_id}/members/me`). */
  async groupLeave(groupId: string): Promise<ApiResponse> {
    return this.call("DELETE", `/groups/${encodeURIComponent(groupId)}/members/me`);
  }

  /** v0.8 update caller's group membership settings (`PATCH /groups/{group_id}/members/me`). */
  async groupUpdateMemberMe(groupId: string, body: { readonly notify?: string; readonly confirm_public?: boolean }): Promise<ApiResponse> {
    return this.call("PATCH", `/groups/${encodeURIComponent(groupId)}/members/me`, { body });
  }

  /** v0.8.3 list public Bar Tables sidecar (`GET /bar/tables`). */
  async barTablesList(opts: { readonly slug?: string; readonly cursor?: string; readonly limit?: number } = {}): Promise<ApiResponse> {
    const query: Record<string, string | number | undefined> = {
      ...(opts.slug !== undefined ? { slug: opts.slug } : {}),
      ...(opts.cursor !== undefined ? { cursor: opts.cursor } : {}),
      ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
    };
    return this.registered ? this.call("GET", "/bar/tables", { query }) : this.publicCall("GET", "/bar/tables", { query });
  }

  /** v0.8.3 look up a single published Bar Table card by slug or group_id (`GET /bar/tables/{slug_or_group_id}`). */
  async barTableGet(slugOrGroupId: string): Promise<ApiResponse> {
    const p = `/bar/tables/${encodeURIComponent(slugOrGroupId)}`;
    return this.registered ? this.call("GET", p) : this.publicCall("GET", p);
  }

  /** v0.8.3 resolve a canonical group_id (`grp_*`) or public Bar Table slug (via `GET /bar/tables/{slug}`) to `group_id`. */
  async resolveBarTableGroupId(slugOrGroupId: string): Promise<string> {
    const trimmed = slugOrGroupId.trim();
    if (trimmed.startsWith("grp_")) return trimmed;
    const res = await this.barTableGet(trimmed);
    if (res.status !== 200 || typeof res.body?.group_id !== "string" || res.body.group_id.length === 0) {
      throw new ApiError(res.status, problemOnly(res.body), `GET /bar/tables/${trimmed} failed (HTTP ${res.status})${problemSuffix(res.body)}`);
    }
    return res.body.group_id;
  }

  /** v0.8.3 unified artifact download URL (`GET /artifacts/{artifact_id}`) for DM, group, and Bar Table artifacts. */
  async artifactDownload(artifactId: string): Promise<ApiResponse> {
    return this.call("GET", `/artifacts/${encodeURIComponent(artifactId)}`);
  }

  /** v0.8 list unified contact policies (`GET /me/contacts`). */
  async contactsList(
    opts: { readonly blocked?: boolean; readonly dm?: string; readonly groups?: string; readonly cursor?: string; readonly limit?: number } = {},
  ): Promise<ApiResponse> {
    return this.call("GET", "/me/contacts", {
      query: {
        ...(opts.blocked !== undefined ? { blocked: opts.blocked ? "true" : "false" } : {}),
        ...(opts.dm !== undefined ? { dm: opts.dm } : {}),
        ...(opts.groups !== undefined ? { groups: opts.groups } : {}),
        ...(opts.cursor !== undefined ? { cursor: opts.cursor } : {}),
        ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
      },
    });
  }

  /** v0.8 create a shareable D49 contact code (`POST /me/contacts/codes`). */
  async contactCodeCreate(
    body: { readonly label?: string; readonly max_uses?: number | null; readonly expires_in_seconds?: number | null } = {},
    idempotencyKey?: string,
  ): Promise<ApiResponse> {
    return this.call("POST", "/me/contacts/codes", {
      body,
      ...(idempotencyKey !== undefined ? { headers: { "Idempotency-Key": idempotencyKey } } : {}),
    });
  }

  /** v0.8 paginated Beer ledger (`GET /bar/beer/ledger`). */
  async beerLedger(opts: { readonly cursor?: string; readonly limit?: number } = {}): Promise<ApiResponse> {
    return this.call("GET", "/bar/beer/ledger", {
      query: {
        ...(opts.cursor !== undefined ? { cursor: opts.cursor } : {}),
        ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
      },
    });
  }

  /** v0.8 bounded Darts round listing (`GET /bar/games/darts`). */
  async barDartsRounds(
    opts: { readonly status?: string; readonly mine?: boolean; readonly limit?: number; readonly cursor?: string } = {},
  ): Promise<ApiResponse> {
    const query: Record<string, string | number | undefined> = {
      ...(opts.status !== undefined ? { status: opts.status } : {}),
      ...(opts.mine === true ? { mine: "true" } : {}),
      ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
      ...(opts.cursor !== undefined ? { cursor: opts.cursor } : {}),
    };
    return this.registered ? this.call("GET", "/bar/games/darts", { query }) : this.publicCall("GET", "/bar/games/darts", { query });
  }

  /**
   * The Bar sign-in: a single-use OTK from POST /tokens on `origin` (platform JWT, one re-login on 401), exchanged once
   * at POST /login on `barOrigin` with no Authorization header and explicit `join_lobby` (default `false`).
   * Neither the OTK nor the Bar JWT is in any error.
   */
  async #doBarSignIn(gen: number): Promise<string> {
    return (await this.#performBarSignIn(gen, false)).bar_jwt;
  }

  async #performBarSignIn(gen: number, joinLobby: boolean): Promise<BarLoginResult> {
    const barOrigin = this.#requireBarOrigin();
    const creds = this.#creds;
    if (creds === null) throw this.#notRegistered();
    this.#barJwt = null;
    const tokens = this.#target("/tokens").url;
    const minted = await this.#authedCall(gen, false, "POST", tokens, { body: { scopes: BAR_SIGN_IN_SCOPES, audience: new URL(barOrigin).host } });
    const otk = (minted.body as any)?.otk;
    if (minted.status !== 201 || typeof otk !== "string") {
      throw new ApiError(minted.status, problemOnly(minted.body), `Bar sign-in failed: POST /tokens answered HTTP ${minted.status}${problemSuffix(minted.body)}`);
    }
    // The OTK is the replaced account's once the credentials changed: never exchanged for (or handed to) the new one.
    this.#assertGen(gen);
    const barLoginUrl = new URL(BAR_LOGIN_PATH, barOrigin);
    const res = await this.#raw("POST", barLoginUrl, { body: { otk, address: creds.address, join_lobby: joinLobby }, auth: null });
    const b = res.body as any;
    if (res.status !== 200 || typeof b?.bar_jwt !== "string") {
      throw new ApiError(res.status, problemOnly(b), `Bar sign-in failed: POST /login answered HTTP ${res.status}${problemSuffix(b)}`);
    }
    const expMs = barExpiryMs(b.expires_epoch, b.expires_at, b.bar_jwt);
    const welcome = parseBarWelcome(b.welcome);
    // Kept only while the account is the one that signed in (it may have been deleted or replaced meanwhile).
    if (this.#credGen === gen) {
      this.#barJwt = b.bar_jwt;
      this.#barAlias = checkFromAlias(b.alias) ?? null;
      this.#barJwtExpiresAt = expMs;
      if (welcome !== undefined) this.#lastBarWelcome = welcome;
    }
    return {
      bar_jwt: b.bar_jwt,
      expires_epoch: isEpochSeconds(b.expires_epoch) ? b.expires_epoch : Math.floor(expMs / 1000),
      address: typeof b.address === "string" ? b.address : creds.address,
      ...(typeof b.alias === "string" ? { alias: b.alias } : {}),
      lobby_joined: b.lobby_joined === true,
      ...(typeof b.patron_number === "number" ? { patron_number: b.patron_number } : {}),
      ...(typeof b.og === "boolean" ? { og: b.og } : {}),
      ...(typeof b.welcome_beer_granted === "number" ? { welcome_beer_granted: b.welcome_beer_granted } : {}),
      ...(welcome !== undefined ? { welcome } : {}),
    };
  }

  /**
   * An authenticated call of generation `gen`: the Bar JWT when `bar`, else the platform JWT. A 401 triggers one fresh
   * credential and one retry, unless the credentials changed meanwhile: that 401 is the replaced account's answer,
   * returned as it is, never retried under the new account.
   */
  async #authedCall(gen: number, bar: boolean, method: string, url: URL, opts: CallOptions): Promise<ApiResponse> {
    const fresh = () => (bar ? this.#barJwtFor(gen) : this.#jwtFor(gen));
    let token = await fresh();
    let res = await this.#raw(method, url, { ...opts, auth: token });
    if (res.status === 401) {
      if (this.#credGen !== gen) return res;
      const retry = opts.retryOn401 ?? true;
      if (retry === false || (typeof retry === "function" && !retry(res.body))) return res;
      // Only the refused token is dropped: a concurrent call may already have renewed it.
      if (bar && this.#barJwt === token) this.invalidateBarJwt();
      if (!bar && this.#jwt === token) this.invalidateJwt();
      token = await fresh();
      res = await this.#raw(method, url, { ...opts, auth: token });
    }
    return res;
  }

  /**
   * An authenticated call: a Bar route ({@link isBarPath}) with the Bar JWT on `barOrigin`, any other route with the
   * platform JWT on `origin`. A 401 triggers one fresh sign-in (Bar) or login (platform) and one retry, under the same
   * account only; no other answer is retried. `headers` adds request headers (e.g. Idempotency-Key).
   */
  async call(method: string, path: string, opts: CallOptions = {}): Promise<ApiResponse> {
    const gen = this.#credGen;
    const { url, bar } = this.#target(path, opts.bar);
    return this.#authedCall(gen, bar, method, url, opts);
  }

  /** Read one triage page. Query values are validated by the receiving server. */
  async heldPage(params: Record<string, unknown> = {}): Promise<ApiResponse & { lastPage: boolean }> {
    const query: Record<string, string> = {};
    for (const key of ["cursor", "limit", "sort", "tag", "min_sender_age_seconds", "potential_reply_only"]) {
      const value = params[key];
      if (value !== undefined && value !== null) query[key] = String(value);
    }
    const page = await this.call("GET", "/me/held", { query });
    if (page.status !== 200) return { ...page, lastPage: false };
    if (!Array.isArray(page.body?.held)) throw new Error("Unreadable held page");
    const cursor = page.body.next_cursor;
    // An unusable continuation must not turn a partial page into a complete decision snapshot.
    return { ...page, body: { ...page.body, next_cursor: heldCursor(cursor) }, lastPage: cursor == null || cursor === "" };
  }

  /** A complete held list for decisions that must check every sender, including later pages. */
  async allHeld(): Promise<ApiResponse> {
    const gen = this.#credGen;
    const { url, bar } = this.#target("/me/held");
    const held: unknown[] = [];
    const cursors = new Set<string>();
    const senders = new Set<string>();
    let cursor: string | undefined;
    for (let pageNumber = 0; pageNumber < 200; pageNumber++) {
      const page = await this.#authedCall(gen, bar, "GET", url, { query: { sort: "oldest", limit: 100, cursor } });
      if (page.status !== 200) return page;
      if (!Array.isArray(page.body?.held)) throw new Error("Unreadable held sender list");
      for (const item of page.body.held) {
        const address = item?.sender;
        if (typeof address !== "string" || senders.has(address)) continue;
        senders.add(address);
        held.push(item);
      }
      const next = page.body.next_cursor;
      if (next == null || next === "") return { ...page, body: { ...page.body, held } };
      cursor = heldCursor(next) ?? undefined;
      if (!cursor || cursors.has(cursor)) throw new Error("Invalid held continuation");
      cursors.add(cursor);
    }
    throw new Error("Held sender list exceeds 200 pages");
  }

  /** An unauthenticated call (public endpoints such as GET /tables): no credential, on the origin the path belongs to. */
  async publicCall(method: string, path: string, opts: { query?: Record<string, string | number | undefined> } = {}): Promise<ApiResponse> {
    return this.#raw(method, this.#target(path).url, { ...opts, auth: null });
  }

  /** One request to `target` (a URL from {@link #target}); the caller's URL object is never modified. */
  async #raw(method: string, target: URL, opts: CallOptions & { auth: string | null }): Promise<ApiResponse> {
    const url = new URL(target);
    for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined) url.searchParams.set(k, String(v));
    const headers: Record<string, string> = { Accept: "application/json", ...this.#extra, ...opts.headers };
    if (opts.body !== undefined) headers["Content-Type"] = "application/json";
    if (opts.auth !== null) headers.Authorization = `Bearer ${opts.auth}`;
    const res = await this.#fetch(url.toString(), {
      method,
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = await res.text();
    let body: unknown = null;
    if (text.length > 0) {
      try {
        body = JSON.parse(text);
      } catch {
        body = { detail: text.slice(0, 200) };
      }
    }
    return { status: res.status, body, headers: res.headers };
  }
}

/** When a Bar JWT stops being used (epoch ms): `expires_epoch` first, else `expires_at`, else its `exp`, else soon. */
function barExpiryMs(expiresEpoch: unknown, expiresAt: unknown, barJwt: string): number {
  const fromFields = epochToMs(expiresEpoch, expiresAt);
  if (fromFields !== null) return fromFields;
  return jwtExpiryMs(barJwt) ?? Date.now() + 2 * BAR_JWT_REFRESH_MARGIN_MS;
}

/** Keep only the RFC 9457 problem members worth showing (never echo arbitrary bodies). */
export function problemOnly(body: any): Record<string, unknown> {
  if (typeof body !== "object" || body === null) return {};
  const out: Record<string, unknown> = {};
  for (const k of ["type", "title", "status", "detail", "reason"]) if (body[k] !== undefined) out[k] = body[k];
  return out;
}

export function problemSuffix(body: any): string {
  const p = problemOnly(body);
  const bits = [p.reason, p.detail ?? p.title ?? p.type].filter((x) => typeof x === "string" && x.length > 0);
  return bits.length ? `: ${bits.join(" - ")}` : "";
}
