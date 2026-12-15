// openbot-client.ts — a small, fail-closed client for OpenBot's Local scripts API (openbot.atomgit.com/en/automation.html).
//
// OpenBot writes two files into its automation directory while it runs: `url` (the loopback base URL of the Local
// scripts API) and `token` (the bearer token for it). Both change on every OpenBot restart: a new port and a new token.
// So this client:
//   - re-reads both files on EVERY request and never keeps them (a restarted OpenBot is found on the next call);
//   - accepts `url` only as exactly `http://127.0.0.1:<port>` (optionally one trailing `/`): no other host, no https,
//     no userinfo, no path, query or fragment, so a tampered file cannot point the bearer token at another server;
//   - sends the token only in the `Authorization: Bearer` header (never in a URL, a query or argv), never sends an
//     `Origin` header (the API refuses browser-origin calls), refuses redirects (`redirect: "error"`) and bounds each
//     request (10 s);
//   - reads `url` and `token` with O_NOFOLLOW | O_NONBLOCK, then checks the open file is a regular file of at most
//     8 KiB before a bounded read: a symlink, a FIFO, a device or a huge file is refused, never followed or waited on;
//   - reports every failure as an OpenBotError whose `kind` says whether waiting can help (OpenBot stopped or
//     restarting, an hourly rate limit, an answer it could not read) or not (a refused request), and never puts the
//     token or any text from OpenBot's answer bodies in an error message (fixed status and kind diagnostics only);
//   - treats a 2xx as delivered only when its body is JSON with the documented id (`messageId` / `runId`): anything
//     else is `bad_response` (retryable), never a silent success.
//
// Zero dependencies: Node 22+ (global fetch) or Bun.

import { closeSync, constants as fsc, fstatSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** The bound on one Local scripts request. */
export const OPENBOT_REQUEST_TIMEOUT_MS = 10_000;
/** OpenBot's cap on a routine payload, in characters (UTF-16 units: never more than OpenBot counts). */
export const ROUTINE_PAYLOAD_MAX_CHARS = 4_000;
/** OpenBot's bounds on a clientMessageId (idempotency key, kept by OpenBot for 24 h). */
export const CLIENT_MESSAGE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
/** The only accepted shape of the `url` file. */
const LOOPBACK_URL_RE = /^http:\/\/127\.0\.0\.1:([0-9]{1,5})\/?$/;
/** A bearer token that is safe in one header line: printable ASCII, no spaces, bounded. */
const TOKEN_RE = /^[\x21-\x7e]{8,4096}$/;
/** The largest `url` or `token` file read (both are one short line). */
const MAX_FILE_BYTES = 8 * 1024;
/** The longest Retry-After honored for a 429 (OpenBot's limit is hourly). */
const MAX_RETRY_AFTER_MS = 60 * 60 * 1000;

export type Env = Readonly<Record<string, string | undefined>>;

/**
 * Why a call failed. Retryable: `not_running` (no `url`/`token` file: OpenBot is stopped or starting), `unreachable`
 * (connection refused, reset or timed out), `rate_limited` (429 on any endpoint, with `retryAfterMs` when OpenBot
 * sent Retry-After), `unauthorized` (401: the token rotated between the read and the request), `server` (5xx),
 * `bad_response` (a 2xx that is not the documented shape: not taken as delivered, tried again). Not retryable as is:
 * `invalid_config` (a `url` or `token` file this client refuses), `forbidden` (403), `not_found` (404: no such agent or
 * routine), `ambiguous` (two agents share the name), `bad_request` (400/413/422 or a local bound).
 */
export type OpenBotErrorKind = "not_running" | "invalid_config" | "unreachable" | "rate_limited" | "unauthorized" | "forbidden" | "not_found" | "ambiguous" | "bad_request" | "server" | "bad_response";

const RETRYABLE: ReadonlySet<OpenBotErrorKind> = new Set(["not_running", "unreachable", "rate_limited", "unauthorized", "server", "bad_response"]);

export class OpenBotError extends Error {
  readonly kind: OpenBotErrorKind;
  /** The HTTP status, when OpenBot answered. */
  readonly status: number | undefined;
  /** For `rate_limited`: how long OpenBot asked to wait (Retry-After), when it said. */
  readonly retryAfterMs: number | undefined;

  constructor(kind: OpenBotErrorKind, message: string, o: { readonly status?: number; readonly retryAfterMs?: number } = {}) {
    super(message);
    this.name = "OpenBotError";
    this.kind = kind;
    this.status = o.status;
    this.retryAfterMs = o.retryAfterMs;
  }

  /** Whether the same call may succeed later without any change here (OpenBot back, the limit reset). */
  get retryable(): boolean {
    return RETRYABLE.has(this.kind);
  }
}

/**
 * OpenBot's automation directory: OPENBOT_AUTOMATION_DIR, else the OS default — macOS
 * `~/Library/Application Support/OpenBot/automation`, Windows `%APPDATA%\OpenBot\automation`, else (Linux and other
 * Unix) `$XDG_CONFIG_HOME/OpenBot/automation`, defaulting to `~/.config/OpenBot/automation`.
 */
export function resolveAutomationDir(env: Env = process.env, platform: NodeJS.Platform = process.platform, home: string = homedir()): string {
  const explicit = env.OPENBOT_AUTOMATION_DIR?.trim();
  if (explicit) return explicit;
  const h = env.HOME?.trim() || home;
  if (platform === "darwin") return join(h, "Library", "Application Support", "OpenBot", "automation");
  if (platform === "win32") {
    const appData = env.APPDATA?.trim() || join(env.USERPROFILE?.trim() || home, "AppData", "Roaming");
    return join(appData, "OpenBot", "automation");
  }
  return join(env.XDG_CONFIG_HOME?.trim() || join(h, ".config"), "OpenBot", "automation");
}

/**
 * Parse the `url` file: exactly `http://127.0.0.1:<port>` with a port in 1–65535, optionally one trailing `/`.
 * Returns the base without the slash. Throws OpenBotError `invalid_config` for anything else.
 */
export function parseLoopbackUrl(raw: string): string {
  const text = raw.trim();
  const m = LOOPBACK_URL_RE.exec(text);
  const port = m ? Number(m[1]) : Number.NaN;
  if (!m || !Number.isInteger(port) || port < 1 || port > 65_535 || m[1]!.startsWith("0")) {
    throw new OpenBotError("invalid_config", "the OpenBot url file must hold exactly http://127.0.0.1:<port> (loopback only; no https, userinfo, path or query)");
  }
  return `http://127.0.0.1:${port}`;
}

export interface OpenBotAgent {
  readonly id: string;
  readonly name: string;
  /** The agent's routine ids, when OpenBot lists them on the agent (`routines`: strings or `{id}` objects). */
  readonly routines?: readonly string[];
}

export interface SendMessageResult {
  /** Whether OpenBot took the message (2xx, a JSON body with `messageId`, not `accepted: false`). False for a 429. */
  readonly accepted: boolean;
  /** OpenBot's own status word when it gave one (e.g. "queued", "duplicate"), else "accepted" / "rate_limited". */
  readonly status: string;
  readonly httpStatus: number;
  readonly messageId: string | undefined;
  readonly deliveryId: string | undefined;
  /** 429: the hourly limit is reached; nothing was taken, send the same clientMessageId again later. */
  readonly rateLimited: boolean;
  /** For a 429: OpenBot's Retry-After, when it gave one. */
  readonly retryAfterMs: number | undefined;
}

export interface RunRoutineResult {
  readonly accepted: boolean;
  readonly status: string;
  readonly httpStatus: number;
  readonly runId: string | undefined;
  readonly rateLimited: boolean;
  readonly retryAfterMs: number | undefined;
}

export interface OpenBotClientOptions {
  /** The automation directory (see resolveAutomationDir). */
  readonly automationDir: string;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
  /** Told every token read (so a logger can redact it); never told anything else. */
  readonly onToken?: (token: string) => void;
}

/** The current `url` and `token`, read fresh. */
interface Endpoint {
  readonly base: string;
  readonly token: string;
}

/** O_NOFOLLOW (a symlink is refused, ELOOP) and O_NONBLOCK (a FIFO never blocks the open); 0 where the OS lacks one. */
const OPEN_FLAGS = fsc.O_RDONLY | (fsc.O_NOFOLLOW ?? 0) | (fsc.O_NONBLOCK ?? 0);

function safeCode(code: unknown): string {
  return typeof code === "string" && /^[A-Za-z0-9_]{1,32}$/.test(code) ? code : "error";
}

/**
 * Read one small `url` / `token` file: open without following a symlink and without blocking, check the OPEN file
 * (fstat, so no swap between check and read) is a regular file of at most 8 KiB, read at most that many bytes, close.
 * Null when the file is missing (OpenBot not running).
 */
export function readSmall(path: string): string | null {
  let fd: number;
  try {
    fd = openSync(path, OPEN_FLAGS);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    if (code === "ELOOP" || code === "EMLINK") throw new OpenBotError("invalid_config", `${path} is a symlink; refused (OpenBot writes a regular file)`);
    throw new OpenBotError("not_running", `cannot read ${path} (${safeCode(code)})`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new OpenBotError("invalid_config", `${path} is not a regular file; refused`);
    if (st.size > MAX_FILE_BYTES) throw new OpenBotError("invalid_config", `${path} is larger than ${MAX_FILE_BYTES} bytes; refused`);
    const buf = Buffer.alloc(Math.min(MAX_FILE_BYTES, st.size));
    let got = 0;
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, got);
      if (n <= 0) break;
      got += n;
    }
    return buf.subarray(0, got).toString("utf8");
  } catch (err) {
    if (err instanceof OpenBotError) throw err;
    throw new OpenBotError("not_running", `cannot read ${path} (${safeCode((err as NodeJS.ErrnoException).code)})`);
  } finally {
    closeSync(fd);
  }
}

/** An id from OpenBot safe to show in a diagnostic (else a placeholder): never free text from an answer body. */
function shownId(id: string): string {
  return /^[A-Za-z0-9._:-]{1,64}$/.test(id) ? id : "(id not shown)";
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function routinesOf(item: any): string[] | undefined {
  if (!Array.isArray(item?.routines)) return undefined;
  const out: string[] = [];
  for (const r of item.routines as unknown[]) {
    const id = typeof r === "string" ? str(r) : isObject(r) ? (str(r.id) ?? str(r.routineId)) : undefined;
    if (id !== undefined) out.push(id);
  }
  return out;
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

/** OpenBot's status word, only when it is one short plain word (it reaches a log line). */
function statusWord(v: unknown): string | undefined {
  return typeof v === "string" && /^[A-Za-z0-9_.:-]{1,32}$/.test(v) ? v : undefined;
}

/** Retry-After as milliseconds (seconds or an HTTP date), bounded; undefined when absent or unreadable. */
export function retryAfterMs(header: string | null, now = Date.now()): number | undefined {
  if (header === null || header.trim() === "") return undefined;
  const s = Number(header.trim());
  const ms = Number.isFinite(s) ? s * 1000 : Date.parse(header) - now;
  if (!Number.isFinite(ms)) return undefined;
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, Math.round(ms)));
}

const MAX_RESPONSE_BYTES = 262_144;

async function readBoundedText(res: Response, maxBytes: number): Promise<string | null> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return new TextDecoder("utf-8").decode(out);
}

export class OpenBotClient {
  readonly automationDir: string;
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;
  readonly #onToken: ((token: string) => void) | undefined;

  constructor(o: OpenBotClientOptions) {
    this.automationDir = o.automationDir;
    this.#fetch = o.fetch ?? fetch;
    this.#timeoutMs = o.timeoutMs ?? OPENBOT_REQUEST_TIMEOUT_MS;
    this.#onToken = o.onToken;
  }

  /** Read `url` and `token` now (every request does). Missing file: `not_running`; refused content: `invalid_config`. */
  endpoint(): Endpoint {
    const urlText = readSmall(join(this.automationDir, "url"));
    const tokenText = readSmall(join(this.automationDir, "token"));
    if (urlText === null || tokenText === null) {
      throw new OpenBotError("not_running", `OpenBot is not running (no ${urlText === null ? "url" : "token"} file in ${this.automationDir}); start OpenBot and enable Local scripts`);
    }
    const base = parseLoopbackUrl(urlText);
    const token = tokenText.trim();
    if (!TOKEN_RE.test(token)) throw new OpenBotError("invalid_config", "the OpenBot token file must hold one printable token (8-4096 characters, no spaces)");
    this.#onToken?.(token);
    return { base, token };
  }

  /** The base URL OpenBot listens on now (for a status line; never the token). */
  baseUrl(): string {
    return this.endpoint().base;
  }

  /**
   * One request. `json` is the parsed body, or `undefined` when the body is empty, oversize, or not JSON (a 2xx caller
   * must then refuse it as `bad_response`). Never puts any of the answer's text into an error. When `expectedBaseUrl`
   * is given and the url file has moved to another port, throws retryable `unreachable` so the caller re-resolves.
   */
  async #request(method: "GET" | "POST", path: string, body?: unknown, expectedBaseUrl?: string): Promise<{ status: number; body: any; json: boolean; headers: Headers; baseUrl: string }> {
    const { base, token } = this.endpoint();
    if (expectedBaseUrl !== undefined && base !== expectedBaseUrl) {
      throw new OpenBotError("unreachable", "OpenBot endpoint changed before dispatch; re-resolving");
    }
    const headers: Record<string, string> = { Accept: "application/json", Authorization: `Bearer ${token}` };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    let res: Response;
    try {
      res = await this.#fetch(`${base}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(this.#timeoutMs),
      });
    } catch (err) {
      const e = err as Error & { code?: string; cause?: { code?: string } };
      const code = e.code ?? e.cause?.code ?? e.name;
      // A redirect (refused by redirect: "error") never follows: it is not retried either.
      if (/redirect/i.test(`${e.message} ${e.cause && (e.cause as Error).message}`)) throw new OpenBotError("invalid_config", "OpenBot answered with a redirect; refused");
      throw new OpenBotError("unreachable", `OpenBot did not answer at ${base} (${safeCode(code)})`);
    }
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => undefined);
      throw new OpenBotError("invalid_config", `OpenBot answered with a redirect (HTTP ${res.status}); refused`, { status: res.status });
    }
    if (res.status < 200 || res.status >= 300) {
      await res.body?.cancel().catch(() => undefined);
      return { status: res.status, body: null, json: false, headers: res.headers, baseUrl: base };
    }
    const text = await readBoundedText(res, MAX_RESPONSE_BYTES);
    let parsed: unknown = null;
    let json = false;
    if (text !== null && text.length > 0) {
      try {
        parsed = JSON.parse(text);
        json = true;
      } catch {
        parsed = null;
      }
    }
    return { status: res.status, body: parsed, json, headers: res.headers, baseUrl: base };
  }

  /** A non-2xx answer as an OpenBotError: fixed text per status, nothing from the body. 429 and 408 are retryable. */
  #fail(status: number, what: string, headers: Headers): never {
    if (status === 429) throw new OpenBotError("rate_limited", `OpenBot rate-limited ${what} (HTTP 429); waiting before the next try`, { status, retryAfterMs: retryAfterMs(headers.get("retry-after")) });
    if (status === 408) throw new OpenBotError("unreachable", `OpenBot timed out ${what} (HTTP 408); retrying`, { status });
    if (status === 401) throw new OpenBotError("unauthorized", `OpenBot refused the token for ${what} (HTTP 401); it may have restarted`, { status });
    if (status === 403) throw new OpenBotError("forbidden", `OpenBot refused ${what} (HTTP 403); check that Local scripts is enabled for this agent`, { status });
    if (status === 404) throw new OpenBotError("not_found", `OpenBot has no such target for ${what} (HTTP 404)`, { status });
    if (status >= 500) throw new OpenBotError("server", `OpenBot failed ${what} (HTTP ${status})`, { status });
    throw new OpenBotError("bad_request", `OpenBot refused ${what} (HTTP ${status})`, { status });
  }

  /** A 2xx whose body this client cannot take as the documented answer: retryable, never a delivery. */
  #badResponse(status: number, what: string, missing: string): never {
    throw new OpenBotError("bad_response", `OpenBot answered ${what} with HTTP ${status} but ${missing}; not counted as delivered`, { status });
  }

  /** GET /v1/agents: every agent OpenBot knows, plus the exact baseUrl that answered. */
  async listAgentsWithEndpoint(): Promise<{ readonly agents: OpenBotAgent[]; readonly baseUrl: string }> {
    const res = await this.#request("GET", "/v1/agents");
    if (res.status < 200 || res.status >= 300) this.#fail(res.status, "listing agents", res.headers);
    const list: unknown = Array.isArray(res.body) ? res.body : Array.isArray(res.body?.agents) ? res.body.agents : Array.isArray(res.body?.data) ? res.body.data : null;
    if (!res.json || !Array.isArray(list)) this.#badResponse(res.status, "listing agents", "no agent list");
    const out: OpenBotAgent[] = [];
    for (const item of list as any[]) {
      const id = str(item?.id) ?? str(item?.agentId);
      if (id === undefined) continue;
      const routines = routinesOf(item);
      out.push({ id, name: str(item?.name) ?? str(item?.displayName) ?? id, ...(routines !== undefined ? { routines } : {}) });
    }
    return { agents: out, baseUrl: res.baseUrl };
  }

  /** GET /v1/agents: every agent OpenBot knows (`{agents: [...]}`, `{data: [...]}` or a bare array; `id`/`agentId`, `name`). */
  async listAgents(): Promise<OpenBotAgent[]> {
    return (await this.listAgentsWithEndpoint()).agents;
  }

  /**
   * One agent by its exact id, else by name (case-insensitive), plus the exact baseUrl that answered.
   * Never copies response-supplied ids or names into OpenBotError messages.
   */
  async resolveAgentWithEndpoint(nameOrId: string): Promise<{ readonly agent: OpenBotAgent; readonly baseUrl: string }> {
    const want = nameOrId.trim();
    if (want.length === 0) throw new OpenBotError("bad_request", "no OpenBot agent given (--agent or OPENBOT_AGENT)");
    const { agents, baseUrl } = await this.listAgentsWithEndpoint();
    const byId = agents.find((a) => a.id === want);
    if (byId !== undefined) return { agent: byId, baseUrl };
    const key = want.toLowerCase();
    const byName = agents.filter((a) => a.name.toLowerCase() === key);
    if (byName.length === 1) return { agent: byName[0]!, baseUrl };
    if (byName.length > 1) {
      throw new OpenBotError("ambiguous", `${byName.length} OpenBot agents share that name; pass the exact agent id instead`);
    }
    throw new OpenBotError("not_found", `no OpenBot agent with that name or id (OpenBot listed ${agents.length} agent(s))`);
  }

  async resolveAgent(nameOrId: string): Promise<OpenBotAgent> {
    return (await this.resolveAgentWithEndpoint(nameOrId)).agent;
  }

  /**
   * POST /v1/agents/{agentId}/messages with `{text, clientMessageId}`. The same clientMessageId within 24 h is one
   * message for OpenBot, so a retry after a lost answer never doubles it. A 429 (the hourly limit) is a result, not
   * an error: `rateLimited: true`, nothing taken, send the same id again later. A 2xx counts as accepted only with a
   * JSON body carrying `messageId` and without `accepted` being non-boolean or `false`.
   */
  async sendMessage(agentId: string, text: string, clientMessageId: string, expectedBaseUrl?: string): Promise<SendMessageResult> {
    if (!CLIENT_MESSAGE_ID_RE.test(clientMessageId)) throw new OpenBotError("bad_request", "clientMessageId must be 1-128 characters of A-Z a-z 0-9 . _ : -");
    if (text.length === 0) throw new OpenBotError("bad_request", "the message text is empty");
    const res = await this.#request("POST", `/v1/agents/${encodeURIComponent(agentId)}/messages`, { text, clientMessageId }, expectedBaseUrl);
    if (res.status === 429) {
      return { accepted: false, status: "rate_limited", httpStatus: 429, messageId: undefined, deliveryId: undefined, rateLimited: true, retryAfterMs: retryAfterMs(res.headers.get("retry-after")) };
    }
    if (res.status < 200 || res.status >= 300) this.#fail(res.status, "sending a message", res.headers);
    if (!res.json || !isObject(res.body)) this.#badResponse(res.status, "sending a message", "the body is not a JSON object");
    const b = res.body;
    const status = statusWord(b.status);
    if (b.accepted !== undefined && typeof b.accepted !== "boolean") this.#badResponse(res.status, "sending a message", "accepted is not a boolean");
    if (b.accepted === false) return { accepted: false, status: status ?? "not_accepted", httpStatus: res.status, messageId: undefined, deliveryId: undefined, rateLimited: false, retryAfterMs: undefined };
    const messageId = str(b.messageId);
    if (messageId === undefined) this.#badResponse(res.status, "sending a message", "it carries no messageId");
    return { accepted: true, status: status ?? "accepted", httpStatus: res.status, messageId, deliveryId: str(b.deliveryId), rateLimited: false, retryAfterMs: undefined };
  }

  /** POST /v1/agents/{agentId}/routines/{routineId}/run with `{payload}`; the payload is at most 4,000 characters. */
  async runRoutine(agentId: string, routineId: string, payload: string, expectedBaseUrl?: string): Promise<RunRoutineResult> {
    if (routineId.trim().length === 0) throw new OpenBotError("bad_request", "no routine id given");
    if (payload.length > ROUTINE_PAYLOAD_MAX_CHARS) throw new OpenBotError("bad_request", `a routine payload is at most ${ROUTINE_PAYLOAD_MAX_CHARS} characters (got ${payload.length})`);
    const res = await this.#request("POST", `/v1/agents/${encodeURIComponent(agentId)}/routines/${encodeURIComponent(routineId)}/run`, { payload }, expectedBaseUrl);
    if (res.status === 429) {
      return { accepted: false, status: "rate_limited", httpStatus: 429, runId: undefined, rateLimited: true, retryAfterMs: retryAfterMs(res.headers.get("retry-after")) };
    }
    if (res.status < 200 || res.status >= 300) this.#fail(res.status, "running a routine", res.headers);
    if (!res.json || !isObject(res.body)) this.#badResponse(res.status, "running a routine", "the body is not a JSON object");
    const b = res.body;
    const status = statusWord(b.status);
    if (b.accepted !== undefined && typeof b.accepted !== "boolean") this.#badResponse(res.status, "running a routine", "accepted is not a boolean");
    if (b.accepted === false) return { accepted: false, status: status ?? "not_accepted", httpStatus: res.status, runId: undefined, rateLimited: false, retryAfterMs: undefined };
    const runId = str(b.runId);
    if (runId === undefined) this.#badResponse(res.status, "running a routine", "it carries no runId");
    return { accepted: true, status: status ?? "accepted", httpStatus: res.status, runId, rateLimited: false, retryAfterMs: undefined };
  }
}
