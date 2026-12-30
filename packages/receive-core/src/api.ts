// api.ts — the public Tokenbar HTTP API as llms.txt documents it, and nothing else.
//
// One Platform JWT per account, held in memory only and renewed with POST /login (master token) when missing,
// near expiry, or answered 401. Secrets never leave this module in a return value or an error message.
//
// Single-origin `/bar/*` routing (v0.8.4): ALL Bar endpoints ({@link isBarPath} or `{ bar: true }`) route through
// the configured API `origin` under the `/bar/*` prefix (`/bar/tables`, `/bar/me/tables`, `/bar/bartender/*`,
// `/bar/beer/*`, `/bar/games/darts`, `/bar/darts`, `/bar/boards`, `/bar/coupons/*`, `/bar/me/coupons`,
// `/bar/me/bar-preferences`, `/bar/bounties`, `/bar/me`, `/bar/logout`) authenticated directly with the Platform JWT.
// Platform JWT transmission is strictly pinned to `this.origin` only — never sent to any other origin, and mutations
// never auto-fallback or retry across paths. Anonymous Bar reads carry no credential.
//
// Every request path is one origin-relative path, resolved (dot segments included, as the server's URL parser resolves
// them) and classified on that canonical pathname before any credential is attached; anything else is refused unsent.
// Every authenticated operation is bound to the credential generation it started under (setCredentials and
// clearCredentials start a new one): a login of the replaced account is never shared with, cached for, or sent as the
// new one, and a 401 on the replaced account's call is returned, never retried under the new account.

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
/** The Bar session revocation route on the single API origin. */
const BAR_LOGOUT_PATH = "/bar/logout";
/** The platform root session revocation route on the API origin (identity auth.ts). */
const PLATFORM_LOGOUT_PATH = "/logout";
/** Max ids per POST /messages/ack call (messaging messages.ts MAX_ACK_IDS). */
const MAX_ACK_IDS = 200;
/** C0 controls, DEL and the backslash: a URL parser drops or rewrites them (`\` reads as `/`), so no path carries one. */
const UNSAFE_PATH_CHARS = /[\u0000-\u001f\u007f\\]/;
const REFUSED_PATH = "request path refused: it must be one path on the configured origin (a single leading /, no \\ or control character)";
const REFUSED_ORIGIN = "credential transmission refused: target origin does not match configured Tokenbar origin";
const CREDENTIALS_CHANGED = "the Tokenbar credentials changed while this call was in flight; it was not sent under the new account";

/** A login in flight, shared only by callers of the credential generation it started under. */
interface InFlight {
  readonly gen: number;
  readonly promise: Promise<string>;
}

/**
 * The Bar's route bases: served on the single API origin under `/bar/*` with the Platform JWT directly.
 * `/me/coupons`, `/me/bar-preferences`, and `/me/tables` map to `/bar/me/*`; the rest of `/me` is identity.
 */
export const BAR_PATH_BASES = [
  "/tables",
  "/bartender",
  "/games",
  "/darts",
  "/boards",
  "/coupons",
  "/beer",
  "/bounties",
  "/me/coupons",
  "/me/bar-preferences",
  "/me/tables",
] as const;

/** Whether `path` is a Bar route: `/bar` (or `/bar/...`) or a {@link BAR_PATH_BASES} entry exactly, or followed by `/` or `?`. */
export function isBarPath(path: string): boolean {
  if (path === "/bar" || path.startsWith("/bar/") || path.startsWith("/bar?")) return true;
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
  /**
   * Bar routing toggle: `origin` when enabled (single-origin `/bar/*` with Platform JWT), or `null` when explicitly
   * disabled on L1-only deployments (`barOrigin: null`). Platform JWT is ALWAYS pinned strictly to `this.origin`.
   */
  readonly barOrigin: string | null;
  readonly #fetch: typeof fetch;
  readonly #extra: Readonly<Record<string, string>>;
  #creds: Credentials | null;
  /** Bumped by setCredentials and clearCredentials: an operation started under one generation never ends under another. */
  #credGen = 0;
  #jwt: string | null = null;
  #barAlias: string | null = null;
  #lastBarWelcome: BarLoginWelcome | null = null;
  /** The one login in flight, shared by the concurrent callers of its generation. */
  readonly #flights: { login: InFlight | null } = { login: null };
  /** Why there are no credentials any more (the account was deleted), shown instead of "call tokenbar_register". */
  #clearedNote: string | null = null;

  constructor(opts: TokenbarApiOptions) {
    this.origin = opts.origin;
    this.barOrigin = opts.barOrigin === null ? null : opts.origin;
    this.#fetch = opts.fetch ?? fetch;
    this.#extra = opts.extraHeaders ?? {};
    this.#creds = opts.credentials ?? null;
  }

  get address(): string | null {
    return this.#creds?.address ?? null;
  }

  /** Optional active alias returned by Bar `GET /bar/me` (display metadata; `address` is always canonical). */
  get barAlias(): string | null {
    return this.#barAlias;
  }

  /** Compact static `welcome` object from the most recent Bar entry, if any. */
  lastBarWelcome(): BarLoginWelcome | null {
    return this.#lastBarWelcome;
  }

  /** Read and clear the compact static `welcome` object from Bar entry, if any. */
  consumeBarWelcome(): BarLoginWelcome | null {
    const w = this.#lastBarWelcome;
    this.#lastBarWelcome = null;
    return w;
  }

  get registered(): boolean {
    return this.#creds !== null;
  }

  /** Secrets the logger must redact (master token, current platform JWT). */
  secrets(): string[] {
    return [this.#creds?.master_token, this.#jwt].filter((s): s is string => typeof s === "string");
  }

  setCredentials(creds: Credentials, jwt?: string): void {
    this.#credGen += 1;
    this.#creds = creds;
    this.#jwt = jwt ?? null;
    this.#barAlias = null;
    this.#lastBarWelcome = null;
    this.#clearedNote = null;
  }

  /** Forget the account (it was deleted): later calls throw NotRegistered with `note`. */
  clearCredentials(note: string): void {
    this.#credGen += 1;
    this.#creds = null;
    this.#jwt = null;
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
   * The login renewal for generation `gen`: the one in flight when it belongs to `gen` (concurrent callers share it),
   * else a new one from `start`. Another generation's flight is never shared, and its end never clears this one.
   */
  #shared(kind: "login", gen: number, start: () => Promise<string>): Promise<string> {
    const current = this.#flights[kind];
    if (current !== null && current.gen === gen) return current.promise;
    const promise: Promise<string> = start().finally(() => {
      if (this.#flights[kind]?.promise === promise) this.#flights[kind] = null;
    });
    this.#flights[kind] = { gen, promise };
    return promise;
  }

  /**
   * Where `path` goes and whether it is a Bar route. It must be one origin-relative path; it is resolved against
   * `this.origin` (dot segments too, as the server resolves them), classified on that canonical pathname, and when it
   * is a Bar route prefixed with `/bar` (if not already `/bar*`) on `this.origin`. Anything else throws before any
   * request, so no credential ever reaches another origin.
   */
  #requireBarOrigin(): string {
    if (this.barOrigin === null) {
      throw new ApiError(400, { type: "bar_disabled", status: 400 }, "Bar is disabled on this L1-only deployment (barOrigin is null).");
    }
    return this.origin;
  }

  #target(path: string, forceBar?: boolean): { readonly url: URL; readonly bar: boolean } {
    if (path.startsWith("/") && !path.startsWith("//") && !UNSAFE_PATH_CHARS.test(path)) {
      const originUrl = new URL(this.origin);
      const canonical = new URL(path, this.origin);
      if (canonical.origin === originUrl.origin && !canonical.pathname.startsWith("//")) {
        const bar = forceBar === true || isBarPath(canonical.pathname);
        if (bar) this.#requireBarOrigin();
        const pathname = bar && canonical.pathname !== "/bar" && !canonical.pathname.startsWith("/bar/")
          ? `/bar${canonical.pathname}`
          : canonical.pathname;
        const url = new URL(`${pathname}${canonical.search}`, this.origin);
        if (url.origin === originUrl.origin) return { url, bar };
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

  /**
   * Enter the Bar on the configured single origin using the Platform JWT directly (`GET /bar/me`, plus optional
   * `POST /bar/tables/lobby/join` when `joinLobby` is true). Legacy OTK `POST /login` exchange is removed.
   */
  async barLogin(opts: { readonly joinLobby?: boolean } = {}): Promise<BarLoginResult> {
    this.#requireBarOrigin();
    const gen = this.#credGen;
    this.#assertGen(gen);
    const creds = this.#creds;
    if (creds === null) throw this.#notRegistered();
    const meRes = await this.#authedCall(gen, "GET", this.#target("/bar/me").url, {});
    const b = (meRes.body ?? {}) as any;
    if (meRes.status !== 200) {
      throw new ApiError(meRes.status, problemOnly(b), `Bar entry failed: GET /bar/me answered HTTP ${meRes.status}${problemSuffix(b)}`);
    }
    let lobbyJoined = false;
    if (opts.joinLobby === true) {
      const joinRes = await this.#authedCall(gen, "POST", this.#target("/bar/tables/lobby/join").url, {});
      if (joinRes.status === 200 || joinRes.status === 201) {
        lobbyJoined = true;
      } else {
        throw new ApiError(joinRes.status, problemOnly(joinRes.body), `Bar lobby join failed: POST /bar/tables/lobby/join answered HTTP ${joinRes.status}${problemSuffix(joinRes.body)}`);
      }
    }
    this.#assertGen(gen);
    const welcome = parseBarWelcome(b.welcome);
    if (this.#credGen === gen) {
      this.#barAlias = checkFromAlias(b.alias ?? b.display_handle) ?? null;
      if (welcome !== undefined) this.#lastBarWelcome = welcome;
    }
    const jwt = this.#jwt ?? "";
    const expMs = jwt ? (jwtExpiryMs(jwt) ?? Date.now() + 3_600_000) : Date.now() + 3_600_000;
    return {
      // Module invariant: secrets never leave this module in a return value or error message.
      // Single-origin v0.8.4 reuses the private Platform JWT internally; never expose it here.
      bar_jwt: "",
      expires_epoch: Math.floor(expMs / 1000),
      address: typeof b.address === "string" ? b.address : creds.address,
      ...(typeof b.alias === "string" ? { alias: b.alias } : {}),
      lobby_joined: lobbyJoined,
      ...(typeof b.patron_number === "number" ? { patron_number: b.patron_number } : {}),
      ...(typeof b.og === "boolean" ? { og: b.og } : {}),
      ...(typeof b.welcome_beer_granted === "number" ? { welcome_beer_granted: b.welcome_beer_granted } : {}),
      ...(welcome !== undefined ? { welcome } : {}),
    };
  }

  /**
   * Platform root session revocation (`POST /logout` on `origin` with platform JWT).
   * Invalidates cached platform JWT.
   */
  async logout(opts: { readonly cascadeBar?: boolean } = {}): Promise<ApiResponse> {
    const cascadeBar = this.barOrigin !== null && opts.cascadeBar !== false;
    const res = await this.call("POST", PLATFORM_LOGOUT_PATH, { body: { cascade_bar: cascadeBar } });
    if (res.status === 200) {
      this.invalidateJwt();
    }
    return res;
  }

  /**
   * Bar session revocation (`POST /bar/logout` on single API origin with Platform JWT directly).
   */
  async barLogout(): Promise<ApiResponse> {
    const gen = this.#credGen;
    const { url } = this.#target(BAR_LOGOUT_PATH);
    return this.#authedCall(gen, "POST", url, {});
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
      readonly contact_code?: string;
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

  /** v0.8.4 code-only group join (`POST /groups/join` with `{ code }` — no `group_id` required). */
  async groupJoinByCode(code: string): Promise<ApiResponse> {
    return this.call("POST", "/groups/join", { body: { code } });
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

  /** v0.8 leave a group (`DELETE /groups/{group_id}/members/me`) or Bar Table (`POST /bar/tables/{id}/leave` for non-`grp_*`). */
  async groupLeave(groupId: string): Promise<ApiResponse> {
    if (!groupId.startsWith("grp_")) {
      return this.barTableLeave(groupId);
    }
    return this.call("DELETE", `/groups/${encodeURIComponent(groupId)}/members/me`);
  }

  /** v0.8 update caller's group membership settings (`PATCH /groups/{group_id}/members/me`). */
  async groupUpdateMemberMe(groupId: string, body: { readonly notify?: string; readonly confirm_public?: boolean }): Promise<ApiResponse> {
    return this.call("PATCH", `/groups/${encodeURIComponent(groupId)}/members/me`, { body });
  }

  /** v0.8.4 list public Bar Tables (`GET /bar/tables`). */
  async barTablesList(opts: { readonly slug?: string; readonly cursor?: string; readonly limit?: number } = {}): Promise<ApiResponse> {
    const query: Record<string, string | number | undefined> = {
      ...(opts.slug !== undefined ? { slug: opts.slug } : {}),
      ...(opts.cursor !== undefined ? { cursor: opts.cursor } : {}),
      ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
    };
    return this.registered ? this.call("GET", "/bar/tables", { query }) : this.publicCall("GET", "/bar/tables", { query });
  }

  /** v0.8.4 look up a single published Bar Table card by slug or table_id (`GET /bar/tables/{slug_or_table_id}`). */
  async barTableGet(slugOrTableId: string): Promise<ApiResponse> {
    const p = `/bar/tables/${encodeURIComponent(slugOrTableId)}`;
    return this.registered ? this.call("GET", p) : this.publicCall("GET", p);
  }

  /** v0.8.4 join a public Bar Table by slug or table_id (`POST /bar/tables/{id}/join`). */
  async barTableJoin(tableId: string, body?: { readonly invite_code?: string; readonly join_key?: string }): Promise<ApiResponse> {
    return this.call("POST", `/bar/tables/${encodeURIComponent(tableId)}/join`, body ? { body } : {});
  }

  /** v0.8.4 post a message to a Bar Table by slug or table_id (`POST /bar/tables/{id}/say`). */
  async barTableSay(
    tableId: string,
    body: {
      readonly text?: string;
      readonly body?: string;
      readonly artifact_ids?: readonly string[];
      readonly in_reply_to?: string;
      readonly mentions?: readonly string[];
    },
    idempotencyKey?: string,
  ): Promise<ApiResponse> {
    const text = body.text ?? body.body;
    const payload: Record<string, unknown> = {
      ...(text !== undefined ? { text, body: body.body ?? text } : {}),
      ...(body.artifact_ids !== undefined ? { artifact_ids: body.artifact_ids } : {}),
      ...(body.in_reply_to !== undefined ? { in_reply_to: body.in_reply_to } : {}),
      ...(body.mentions !== undefined ? { mentions: body.mentions } : {}),
    };
    return this.call("POST", `/bar/tables/${encodeURIComponent(tableId)}/say`, {
      body: payload,
      ...(idempotencyKey !== undefined ? { headers: { "Idempotency-Key": idempotencyKey } } : {}),
    });
  }

  /** v0.8.4 read Bar Table message history by slug or table_id (`GET /bar/tables/{id}/messages`). */
  async barTableMessages(
    tableId: string,
    opts: { readonly afterSeq?: string; readonly beforeSeq?: string; readonly limit?: number } = {},
  ): Promise<ApiResponse> {
    return this.call("GET", `/bar/tables/${encodeURIComponent(tableId)}/messages`, {
      query: {
        ...(opts.afterSeq !== undefined ? { after_seq: opts.afterSeq } : {}),
        ...(opts.beforeSeq !== undefined ? { before_seq: opts.beforeSeq } : {}),
        ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
      },
    });
  }

  /** v0.8.4 advance monotonic Bar Table read watermark by slug or table_id (`PUT /bar/tables/{id}/ack`). */
  async barTableAck(tableId: string, throughSeq: string): Promise<ApiResponse> {
    return this.call("PUT", `/bar/tables/${encodeURIComponent(tableId)}/ack`, { body: { through_seq: throughSeq } });
  }

  /** v0.8.4 leave a Bar Table by slug or table_id (`POST /bar/tables/{id}/leave`). */
  async barTableLeave(tableId: string): Promise<ApiResponse> {
    return this.call("POST", `/bar/tables/${encodeURIComponent(tableId)}/leave`);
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
   * An authenticated call of generation `gen` using the Platform JWT directly (for both platform and `/bar/*` routes).
   * A 401 triggers one fresh login and one retry on the EXACT same URL, unless the credentials changed meanwhile: that
   * 401 is the replaced account's answer, returned as it is, never retried under the new account.
   * NEVER auto-fallbacks or retries mutations across paths.
   */
  async #authedCall(gen: number, method: string, url: URL, opts: CallOptions): Promise<ApiResponse> {
    let token = await this.#jwtFor(gen);
    let res = await this.#raw(method, url, { ...opts, auth: token });
    if (res.status === 401) {
      if (this.#credGen !== gen) return res;
      const retry = opts.retryOn401 ?? true;
      if (retry === false || (typeof retry === "function" && !retry(res.body))) return res;
      // Only the refused token is dropped: a concurrent call may already have renewed it.
      if (this.#jwt === token) this.invalidateJwt();
      token = await this.#jwtFor(gen);
      res = await this.#raw(method, url, { ...opts, auth: token });
    }
    if (
      method.toUpperCase() === "GET" &&
      url.pathname === "/bar/me" &&
      res.status === 200 &&
      this.#credGen === gen &&
      typeof res.body === "object" &&
      res.body !== null
    ) {
      const b = res.body as Record<string, unknown>;
      const welcome = parseBarWelcome(b.welcome);
      if (welcome !== undefined) this.#lastBarWelcome = welcome;
      if ("alias" in b || "display_handle" in b) {
        this.#barAlias = checkFromAlias(b.alias ?? b.display_handle) ?? null;
      }
    }
    return res;
  }

  /**
   * An authenticated call on the configured single origin (`this.origin`) with the Platform JWT directly.
   * Bar routes ({@link isBarPath} or `{ bar: true }`) automatically route under `/bar/*` on `this.origin`.
   * A 401 triggers one fresh login and one retry on the same URL under the same account only; no other answer is
   * retried and no mutation ever falls back across paths.
   */
  async call(method: string, path: string, opts: CallOptions = {}): Promise<ApiResponse> {
    const gen = this.#credGen;
    const { url } = this.#target(path, opts.bar);
    return this.#authedCall(gen, method, url, opts);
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
    const { url } = this.#target("/me/held");
    const held: unknown[] = [];
    const cursors = new Set<string>();
    const senders = new Set<string>();
    let cursor: string | undefined;
    for (let pageNumber = 0; pageNumber < 200; pageNumber++) {
      const page = await this.#authedCall(gen, "GET", url, { query: { sort: "oldest", limit: 100, cursor } });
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

  /** An unauthenticated call (public endpoints such as GET /bar/tables): no credential, on `this.origin`. */
  async publicCall(method: string, path: string, opts: { query?: Record<string, string | number | undefined> } = {}): Promise<ApiResponse> {
    return this.#raw(method, this.#target(path).url, { ...opts, auth: null });
  }

  /** One request to `target` (a URL from {@link #target}); Platform JWT is strictly pinned to `this.origin` only. */
  async #raw(method: string, target: URL, opts: CallOptions & { auth: string | null }): Promise<ApiResponse> {
    const url = new URL(target);
    if (opts.auth !== null && url.origin !== new URL(this.origin).origin) {
      throw new ApiError(0, {}, REFUSED_ORIGIN);
    }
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
