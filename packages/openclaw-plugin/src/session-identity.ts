// session-identity.ts — per-session / per-thread Tokenbar identities (parity with the Hermes plugin's session_identity.py):
// explicit, durable, isolated.
//
// An OpenClaw session (a chat, a thread, a named session) has no Tokenbar identity of its own until it asks for one
// ("/tokenbar_account register [name]", or tokenbar_account_register with approval=agent); nothing here registers on its
// own. Once it has one, `<stateBase>/session-bindings.json` binds the session's key to that account for good: the same
// session resumes the same identity weeks later or after a gateway restart, and every Tokenbar tool and command it runs
// acts as that identity (tools.ts toolAccount). Each identity keeps its own `sessions/<accountId>/credentials.json` (0600)
// and `credentials.state/` (0700), so no inbox, mirror, approval record, policy, contacted or request record is shared,
// and each runs its own live stream (an AccountRuntime under the runtime id `session:<accountId>`, runtime.ts). A session
// without a binding keeps the configured account, exactly as before. A Tokenbar peer's session never binds.
//
// `<stateBase>` is the directory of the configured "default" account's credentials file (channels.tokenbar.credentialsPath,
// else `<OpenClaw state dir>/tokenbar`), so it does not move when defaultAccount changes.
//
// Fail-closed rules: a binding whose credentials file is missing, unreadable, or holds another address or origin is never
// used and never falls back to the configured account; a symlinked `sessions/`, account directory, credentials file or
// bindings file is refused; a null or malformed entry is never overwritten; a session key with a control character, NUL
// or more than 512 characters is refused wherever a binding could apply. Unbinding removes exactly one (key, accountId).

import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  chmodSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  ApprovalStateStore,
  TokenbarApi,
  defaultHoldRules,
  formatApprovalState,
  isAddress,
  loadCredentials,
  oneLine,
  problemSuffix,
  saveCredentials,
  stateDirFor,
  validateOrigin,
  type Credentials,
  type EffectiveApproval,
} from "@tokenbar/receive-core";
import { AccountRuntime, defaultCredentialsPath, type AccountRuntimeOptions } from "./account.ts";
import { ACCOUNT_ID_PATTERN, DEFAULT_ACCOUNT_ID, SESSION_ACCOUNT_PREFIX, isPeerSessionKey, resolveTokenbarAccount, sessionInstallApproval, type TokenbarAccount } from "./config.ts";
import { getSessionRuntime, getSessionRuntimeEnv, listSessionRuntimes, liveSessionOwner, registerSessionRuntime, removeSessionRuntime } from "./runtime.ts";
import type { OpenClawConfig, TokenbarHost } from "./sdk.ts";

export const BINDINGS_FILE = "session-bindings.json";
export const BINDINGS_VERSION = 1;
export const LOCK_FILE = "session-bindings.lock";
export const SESSIONS_DIR = "sessions";
export const CREDENTIALS_FILE = "credentials.json";
export const SESSION_KEY_MAX = 512;
/** New registrations past this many bindings are refused. */
export const MAX_SESSION_BINDINGS = 64;
/** POST /register caps `name` at 200 characters, trimmed. */
export const ACCOUNT_NAME_MAX = 200;
export const SESSION_KEY_PREFIX = "skey:";
export const REGISTER_DESCRIPTION = "OpenClaw agent session (Tokenbar channel plugin)";
/** A lock file older than this is stale whatever its pid says (a reused pid never blocks registrations for good). */
const LOCK_STALE_MS = 10 * 60 * 1000;
const UNBIND_ATTEMPTS = 10;
const UNBIND_RETRY_MS = 50;
/** A new identity's directory name is looked for this many times at most, then the registration is refused. */
export const ACCOUNT_DIR_ATTEMPTS = 100;

export const NOT_OWN_TEXT = "Refused: a Tokenbar identity is bound only from the agent's own session, never from a Tokenbar peer's conversation; nothing was registered.";
export const NO_KEY_TEXT = "Refused: this session has no key a Tokenbar identity can be bound to; nothing was registered.";
export const BUSY_TEXT = "Refused: another Tokenbar registration is changing the session bindings right now; try again in a moment.";
export const REGISTER_HUMAN_TEXT =
  'Refused: approval=human, so only the person you work for registers a Tokenbar identity for this session, with "/tokenbar_account register [name]" in their own chat; nothing was registered.';

/** A session identity cannot be used or made; the text says why and never holds a secret. */
export class SessionIdentityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionIdentityError";
  }
}

/** One binding as session-bindings.json holds it. */
export interface SessionBindingRecord {
  readonly accountId: string;
  readonly address: string;
  /** Canonical absolute path: `<realpath stateBase>/sessions/<accountId>/credentials.json`. */
  readonly credentialsPath: string;
  readonly origin: string;
  readonly boundAt: string;
}

// ── session keys ──────────────────────────────────────────────────────────────────────────────────────────────────

/** True when `raw` holds a C0 control character (NUL included) or DEL. */
function hasControl(raw: string): boolean {
  for (let i = 0; i < raw.length; i += 1) {
    const c = raw.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return true;
  }
  return false;
}

/**
 * The stored key for a session key: `skey:<trimmed>`, nothing else changed (two keys that differ only in case stay two). "" when the
 * caller has no session key at all (undefined, empty or blank). Validated BEFORE trimming, so "alice\n" never becomes
 * "alice": a control character (NUL included), DEL or more than SESSION_KEY_MAX characters throws SessionIdentityError,
 * and so does a Tokenbar peer's session key (a peer's conversation never binds).
 */
export function normalizeSessionKey(raw: unknown): string {
  if (raw === undefined || raw === null || raw === "") return "";
  if (typeof raw !== "string") throw new SessionIdentityError("this session's key is not text; no Tokenbar identity is chosen for it");
  if (raw.length > SESSION_KEY_MAX) throw new SessionIdentityError(`this session's key is longer than ${SESSION_KEY_MAX} characters; no Tokenbar identity is chosen for it (nothing falls back to the configured account)`);
  if (hasControl(raw)) throw new SessionIdentityError("this session's key holds a control character; no Tokenbar identity is chosen for it (nothing falls back to the configured account)");
  const trimmed = raw.trim();
  if (trimmed === "") return "";
  if (isPeerSessionKey(trimmed)) throw new SessionIdentityError("a Tokenbar peer's session never has a Tokenbar identity of its own");
  return `${SESSION_KEY_PREFIX}${trimmed}`;
}

/** The session key a stored key was made from (the session that owns the binding). */
export function sessionKeyOf(skey: string): string {
  return skey.startsWith(SESSION_KEY_PREFIX) ? skey.slice(SESSION_KEY_PREFIX.length) : skey;
}

// ── paths ─────────────────────────────────────────────────────────────────────────────────────────────────────────

/**
 * `<stateBase>`: the directory of the configured "default" account's credentials file, or `<stateDir>/tokenbar` when it
 * names none. Undefined when neither is known (no binding can exist then).
 */
export function sessionStateBase(cfg: OpenClawConfig | undefined, stateDir: string | undefined): string | undefined {
  const explicit = resolveTokenbarAccount(cfg, DEFAULT_ACCOUNT_ID).credentialsPath;
  if (explicit !== undefined) return dirname(resolve(explicit));
  if (stateDir === undefined || stateDir === "") return undefined;
  return dirname(resolve(defaultCredentialsPath(stateDir, DEFAULT_ACCOUNT_ID)));
}

export function bindingsPath(base: string): string {
  return join(base, BINDINGS_FILE);
}

function errCode(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | undefined)?.code;
}

/**
 * lstat-based existence: a dangling symlink exists (it is refused, never ignored). Only ENOENT is absence; any other
 * error (ELOOP, EACCES, ENOTDIR, ...) throws SessionIdentityError, so a symlink loop or a permission error is never read
 * as "free" or "absent" (and can never keep a caller looking for a free name).
 */
function lexists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch (err) {
    const code = errCode(err);
    if (code === "ENOENT") return false;
    throw new SessionIdentityError(`${p} cannot be checked (${code ?? "error"})`);
  }
}

/** Whether session-bindings.json (or anything in its place) exists under `base`. */
export function bindingsPresent(base: string | undefined): boolean {
  return base !== undefined && lexists(bindingsPath(base));
}

/**
 * `<base>/sessions` as a real directory (never a symlink) resolving to `realpath(base)/sessions`; returns that canonical
 * path. A missing `sessions/` is fine (nothing registered yet). SessionIdentityError otherwise.
 */
export function checkSessionsRoot(base: string): string {
  let canonicalBase: string;
  try {
    canonicalBase = realpathSync(base);
  } catch (err) {
    if (errCode(err) !== "ENOENT") throw new SessionIdentityError(`${base} cannot be checked (${errCode(err) ?? "error"})`);
    canonicalBase = resolve(base);
  }
  const root = join(base, SESSIONS_DIR);
  const canonical = join(canonicalBase, SESSIONS_DIR);
  let st;
  try {
    st = lstatSync(root);
  } catch (err) {
    if (errCode(err) === "ENOENT") return canonical;
    throw new SessionIdentityError(`${root} cannot be checked (${errCode(err) ?? "error"})`);
  }
  if (st.isSymbolicLink()) throw new SessionIdentityError(`${root} is a symlink; session identities are not used through it`);
  if (!st.isDirectory()) throw new SessionIdentityError(`${root} is not a directory; session identities are not used`);
  let real: string;
  try {
    real = realpathSync(root);
  } catch (err) {
    throw new SessionIdentityError(`${root} cannot be resolved (${errCode(err) ?? "error"})`);
  }
  if (real !== canonical) throw new SessionIdentityError(`${root} does not resolve to ${canonical}; session identities are not used`);
  return canonical;
}

// ── the binding registry ──────────────────────────────────────────────────────────────────────────────────────────

function plainObject(v: unknown): Record<string, unknown> | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

/**
 * Every binding in session-bindings.json ({} when the file does not exist). Throws SessionIdentityError when it is a
 * symlink (a dangling one too), not a regular file, unreadable, not JSON, or not version 1's shape: never read as empty,
 * which would hand a bound session the configured account.
 */
export function loadBindings(base: string): Record<string, unknown> {
  const path = bindingsPath(base);
  let st;
  try {
    st = lstatSync(path);
  } catch (err) {
    if (errCode(err) === "ENOENT") return {};
    throw new SessionIdentityError(`the session bindings file ${path} cannot be read (${errCode(err) ?? "error"})`);
  }
  if (st.isSymbolicLink()) throw new SessionIdentityError(`the session bindings file ${path} is a symlink; it is not used`);
  if (!st.isFile()) throw new SessionIdentityError(`the session bindings file ${path} is not a regular file; it is not used`);
  let raw: string;
  try {
    const fd = openSync(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    try {
      raw = readFileSync(fd, "utf8");
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    throw new SessionIdentityError(`the session bindings file ${path} cannot be read (${errCode(err) ?? "error"})`);
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new SessionIdentityError(`the session bindings file ${path} is not valid JSON; it is kept as it is`);
  }
  const d = plainObject(data);
  const bindings = plainObject(d?.bindings);
  if (d === undefined || d.version !== BINDINGS_VERSION || bindings === undefined) {
    throw new SessionIdentityError(`the session bindings file ${path} is not version ${BINDINGS_VERSION} of its format`);
  }
  return bindings;
}

/**
 * The account ids that more than one session key of `bindings` names. Such an entry is never used (two sessions would
 * act as one identity), in each of those sessions; the other entries stay usable.
 */
export function duplicateAccountIds(bindings: Record<string, unknown>): Set<string> {
  const seen = new Set<string>();
  const dup = new Set<string>();
  for (const rec of Object.values(bindings)) {
    const id = plainObject(rec)?.accountId;
    if (typeof id !== "string") continue;
    if (seen.has(id)) dup.add(id);
    seen.add(id);
  }
  return dup;
}

/** checkedBinding for the entry of `skey` in `bindings`, refusing an account id another session key names too. */
export function checkedBindingIn(base: string, bindings: Record<string, unknown>, skey: string): SessionBindingRecord {
  const rec = checkedBinding(base, bindings[skey]);
  if (duplicateAccountIds(bindings).has(rec.accountId)) {
    throw new SessionIdentityError(`the session binding of ${rec.accountId} names an account another session is bound to as well; it is not used`);
  }
  return rec;
}

/**
 * `rec` as a binding record when it names exactly `<realpath base>/sessions/<accountId>/credentials.json` for a safe
 * account id, with no symlink on the way (not sessions/, not the account's directory, not the file) and no NUL in any
 * field; else SessionIdentityError (a traversal, a symlink, a malformed or null entry). Never throws anything else, so
 * one corrupt entry cannot stop the others.
 */
export function checkedBinding(base: string, rec: unknown): SessionBindingRecord {
  const r = plainObject(rec);
  if (r === undefined) throw new SessionIdentityError("a session binding is malformed; it is not used");
  const { accountId, address, credentialsPath, origin, boundAt } = r;
  if (typeof accountId !== "string" || !ACCOUNT_ID_PATTERN.test(accountId)) throw new SessionIdentityError("a session binding names no safe account id; it is not used");
  if (typeof credentialsPath !== "string" || !isAbsolute(credentialsPath)) throw new SessionIdentityError(`the session binding of ${accountId} names no absolute credentials file; it is not used`);
  if (!isAddress(address)) throw new SessionIdentityError(`the session binding of ${accountId} names no Tokenbar address; it is not used`);
  if (typeof origin !== "string") throw new SessionIdentityError(`the session binding of ${accountId} names no origin; it is not used`);
  if (Object.values(r).some((v) => typeof v === "string" && v.includes("\u0000"))) throw new SessionIdentityError(`the session binding of ${accountId} holds a NUL character; it is not used`);
  const root = checkSessionsRoot(base);
  const dir = join(root, accountId);
  const expected = join(dir, CREDENTIALS_FILE);
  if (credentialsPath !== expected) throw new SessionIdentityError(`the session binding of ${accountId} points outside ${root}; it is not used`);
  for (const p of [dir, expected]) {
    try {
      if (lstatSync(p).isSymbolicLink()) throw new SessionIdentityError(`${p} is a symlink; the session binding of ${accountId} is not used`);
    } catch (err) {
      if (err instanceof SessionIdentityError) throw err;
      if (errCode(err) !== "ENOENT") throw new SessionIdentityError(`the session binding of ${accountId} cannot be resolved (${errCode(err) ?? "error"})`);
    }
  }
  try {
    if (existsSync(expected) && realpathSync(expected) !== expected) throw new SessionIdentityError(`the session binding of ${accountId} points outside ${root}; it is not used`);
  } catch (err) {
    if (err instanceof SessionIdentityError) throw err;
    throw new SessionIdentityError(`the session binding of ${accountId} cannot be resolved (${errCode(err) ?? "error"})`);
  }
  return { accountId, address, credentialsPath: expected, origin, boundAt: typeof boundAt === "string" ? boundAt : "" };
}

/**
 * The credentials file a binding names holds that binding's account: the same address (case-insensitive) on the same
 * canonical origin. SessionIdentityError else, before anything authenticates with it.
 */
export function checkBindingMatches(rec: SessionBindingRecord, creds: Credentials): void {
  let sameOrigin = false;
  try {
    sameOrigin = validateOrigin(rec.origin) === validateOrigin(creds.origin);
  } catch {
    sameOrigin = false;
  }
  if (!sameOrigin || rec.address.toLowerCase() !== creds.address.toLowerCase()) {
    throw new SessionIdentityError(`the credentials file of the session binding ${oneLine(rec.accountId, 64)} holds another account or origin than the binding names; it is not used`);
  }
}

/**
 * The bound identity's credentials, checked against the binding. A missing, unreadable or mismatched file throws
 * SessionIdentityError: a bound session never acts as another account.
 */
export function resolveBoundCredentials(rec: SessionBindingRecord): Credentials {
  if (!existsSync(rec.credentialsPath)) {
    throw new SessionIdentityError(
      `this session is bound to ${oneLine(rec.address, 200)}, whose credentials file ${rec.credentialsPath} is missing; nothing falls back to another account. "/tokenbar_account register [name]" binds a new identity to this session`,
    );
  }
  let creds: Credentials | null;
  try {
    creds = loadCredentials(rec.credentialsPath);
  } catch {
    throw new SessionIdentityError(`the credentials file ${rec.credentialsPath} of this session's binding cannot be read; nothing falls back to another account`);
  }
  if (creds === null) throw new SessionIdentityError(`the credentials file ${rec.credentialsPath} of this session's binding is missing; nothing falls back to another account`);
  checkBindingMatches(rec, creds);
  return creds;
}

/** Write `buf` to `path` atomically: temp (wx, 0600) → write → fchmod 0600 → fsync → close → rename. */
function writePrivateAtomic(path: string, buf: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const fd = openSync(tmp, "wx", 0o600);
  try {
    writeFileSync(fd, buf);
    fchmodSync(fd, 0o600);
    fsyncSync(fd);
  } catch (err) {
    closeSync(fd);
    try {
      unlinkSync(tmp);
    } catch {
      /* best effort */
    }
    throw err;
  }
  closeSync(fd);
  renameSync(tmp, path);
}

/** session-bindings.json, atomically (0600). A symlink in its place is refused. */
function writeBindings(base: string, bindings: Record<string, unknown>): void {
  const path = bindingsPath(base);
  try {
    if (lstatSync(path).isSymbolicLink()) throw new SessionIdentityError(`the session bindings file ${path} is a symlink; nothing was written`);
  } catch (err) {
    if (err instanceof SessionIdentityError) throw err;
    if (errCode(err) !== "ENOENT") throw new SessionIdentityError(`the session bindings file ${path} cannot be checked (${errCode(err) ?? "error"})`);
  }
  writePrivateAtomic(path, `${JSON.stringify({ version: BINDINGS_VERSION, bindings }, null, 2)}\n`);
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return errCode(err) === "EPERM";
  }
}

/**
 * An exclusive lock on the bindings for one read-modify-write, across processes (an O_EXCL lock file holding the pid).
 * Never waits: a lock held elsewhere (this process included) throws SessionIdentityError(BUSY_TEXT). A lock whose pid is
 * gone, or older than LOCK_STALE_MS, is stale and taken over once. A symlink in its place is refused.
 */
function acquireBindingsLock(base: string): () => void {
  mkdirSync(base, { recursive: true, mode: 0o700 });
  const path = join(base, LOCK_FILE);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(path, "wx", 0o600);
      try {
        writeFileSync(fd, `${process.pid}\n`);
      } finally {
        closeSync(fd);
      }
      return () => {
        try {
          unlinkSync(path);
        } catch {
          /* already gone */
        }
      };
    } catch (err) {
      if (errCode(err) !== "EEXIST") throw new SessionIdentityError(`the session bindings lock cannot be opened (${errCode(err) ?? "error"})`);
      let st;
      try {
        st = lstatSync(path);
      } catch {
        continue; // released in between: try again
      }
      if (st.isSymbolicLink()) throw new SessionIdentityError(`the session bindings lock ${path} is a symlink; nothing was changed`);
      let pid = Number.NaN;
      try {
        pid = Number(readFileSync(path, "utf8").trim());
      } catch {
        /* unreadable: decided by its age */
      }
      const stale = Date.now() - st.mtimeMs > LOCK_STALE_MS || (Number.isInteger(pid) && pid > 0 && pid !== process.pid && !pidAlive(pid));
      if (!stale) throw new SessionIdentityError(BUSY_TEXT);
      try {
        unlinkSync(path);
      } catch {
        /* someone else took it over */
      }
    }
  }
  throw new SessionIdentityError(BUSY_TEXT);
}

// ── lookup ────────────────────────────────────────────────────────────────────────────────────────────────────────

/** A session's binding: none (act as before), bound, or an error that must refuse (never fall back). */
export type SessionLookup =
  | { readonly kind: "none" }
  | { readonly kind: "bound"; readonly skey: string; readonly rec: SessionBindingRecord; readonly base: string }
  | { readonly kind: "error"; readonly reason: string };

const NONE: SessionLookup = Object.freeze({ kind: "none" });

/**
 * The binding of `rawSessionKey`. "none" for no session key, a Tokenbar peer's key, no state base, no bindings file, or a
 * key without an entry. "error" (fail closed, never the configured account) for an invalid key while a bindings file
 * exists, an unreadable or malformed registry, or an entry that fails checkedBinding (a null one too). Never throws.
 */
export function lookupSessionBinding(cfg: OpenClawConfig | undefined, stateDir: string | undefined, rawSessionKey: unknown): SessionLookup {
  if (typeof rawSessionKey === "string" && isPeerSessionKey(rawSessionKey.trim())) return NONE;
  // Fail closed on the live ownership index (runtime.ts): a session whose own identity runs in this process never falls
  // back to the configured account because its binding cannot be read now (the file gone, the state dir unknown).
  const none = (): SessionLookup => (liveSessionOwner(rawSessionKey) !== undefined ? { kind: "error", reason: LIVE_UNREADABLE_TEXT } : NONE);
  let base: string | undefined;
  try {
    base = sessionStateBase(cfg, stateDir);
  } catch {
    base = undefined;
  }
  if (base === undefined) return none();
  let present: boolean;
  try {
    present = bindingsPresent(base);
  } catch (err) {
    return { kind: "error", reason: `Refused: ${(err as Error).message}; nothing falls back to the configured account, and nothing was done.` };
  }
  let skey: string;
  try {
    skey = normalizeSessionKey(rawSessionKey);
  } catch (err) {
    return present ? { kind: "error", reason: `Refused: ${(err as Error).message}; nothing was done.` } : NONE;
  }
  if (skey === "" || !present) return none();
  try {
    const bindings = loadBindings(base);
    if (!Object.hasOwn(bindings, skey)) return none();
    return { kind: "bound", skey, rec: checkedBindingIn(base, bindings, skey), base };
  } catch (err) {
    return { kind: "error", reason: `Refused: ${(err as Error).message}; nothing falls back to the configured account, and nothing was done.` };
  }
}

/** The refusal while a session's own identity runs here but its binding cannot be read (lookupSessionBinding). */
export const LIVE_UNREADABLE_TEXT = "Refused: this session's binding could not be read; refusing to act as another account. Nothing was done.";

// ── live runtimes ─────────────────────────────────────────────────────────────────────────────────────────────────

/** What starting a session identity's live runtime needs (the channel's own seams; runtime.ts setSessionRuntimeEnv). */
export interface SessionRuntimeEnv {
  readonly host: () => TokenbarHost | null;
  readonly config: () => OpenClawConfig;
  /** The OpenClaw state dir (may throw when the host runtime is not available). */
  readonly stateDir: () => string;
  readonly account?: Partial<Omit<AccountRuntimeOptions, "account" | "credentialsPath" | "host" | "config" | "session">>;
  readonly log?: (line: string) => void;
}

/** The runtime id of a session identity (never a configured account id: those have no colon). */
export function sessionRuntimeId(accountId: string): string {
  return `${SESSION_ACCOUNT_PREFIX}${accountId}`;
}

/**
 * The account a session identity runs as: its own credentials file, no autoRegister, the install approval every
 * configured account's value makes (config.ts sessionInstallApproval: human when any is human), pairing rules, and the
 * configured default account's receiver hook and Bar origin.
 */
export function sessionAccount(cfg: OpenClawConfig | undefined, rec: SessionBindingRecord): TokenbarAccount {
  const parent = resolveTokenbarAccount(cfg);
  return {
    accountId: sessionRuntimeId(rec.accountId),
    configured: true,
    enabled: true,
    credentialsPath: rec.credentialsPath,
    origin: rec.origin,
    autoRegister: false,
    approval: sessionInstallApproval(cfg),
    dmPolicy: "pairing",
    ...(parent.barOrigin !== undefined ? { barOrigin: parent.barOrigin } : {}),
    ...(parent.barOriginError !== undefined ? { barOriginError: parent.barOriginError } : {}),
    ...(parent.hook !== undefined ? { hook: parent.hook } : {}),
  };
}

const starting = new Map<string, Promise<"started" | "running">>();
/** Bumped as stopAllSessionRuntimes begins: a start that began before never registers its runtime. */
let stopEpoch = 0;
/** The stop in flight, if any: a start waits for it before it begins. */
let stopping: Promise<void> | null = null;
/** Per account id, bumped when its runtime is retired (retireSessionRuntime): a start begun before is not kept. */
const retiredGen = new Map<string, number>();

export const START_CANCELLED_TEXT = "the Tokenbar channel stopped (or this identity was replaced) while its runtime started; it was not kept";

/**
 * Start the live AccountRuntime (its own WebSocket stream, inbox, consumer lock and approval record) of one binding and
 * register it as `session:<accountId>`. "running" when it runs already. Throws SessionIdentityError (or the start's
 * error) for a binding that fails its checks, a missing or mismatched credentials file, no host runtime, or no running
 * Tokenbar channel. A stop of every session runtime (or a retirement of this one) that happens while it starts wins: the
 * new runtime is stopped again and never registered.
 */
export async function startSessionRuntime(env: SessionRuntimeEnv, base: string, skey: string, rawRec: unknown): Promise<"started" | "running"> {
  while (stopping !== null) await stopping;
  const epoch = stopEpoch;
  const activeEnv = getSessionRuntimeEnv();
  if (activeEnv === null) throw new SessionIdentityError("the Tokenbar channel is not running, so no session identity's runtime starts now");
  const rec = checkedBinding(base, rawRec);
  if (getSessionRuntime(rec.accountId) !== undefined) return "running";
  const inFlight = starting.get(rec.accountId);
  if (inFlight !== undefined) return inFlight.then(() => "running" as const);
  const gen = retiredGen.get(rec.accountId) ?? 0;
  const run = (async (): Promise<"started"> => {
    resolveBoundCredentials(rec);
    const host = env.host();
    if (host === null) throw new SessionIdentityError("the OpenClaw runtime is not available to the Tokenbar plugin");
    const rt = new AccountRuntime({
      ...env.account,
      account: sessionAccount(env.config(), rec),
      credentialsPath: rec.credentialsPath,
      host,
      config: () => env.config(),
      session: { sessionKey: sessionKeyOf(skey) },
    });
    try {
      await rt.start();
      if (rt.address?.toLowerCase() !== rec.address.toLowerCase()) throw new SessionIdentityError(`the session identity ${oneLine(rec.accountId, 64)} started as another address than its binding names`);
      if (stopEpoch !== epoch || getSessionRuntimeEnv() !== activeEnv || (retiredGen.get(rec.accountId) ?? 0) !== gen) throw new SessionIdentityError(START_CANCELLED_TEXT);
    } catch (err) {
      await rt.stop().catch(() => undefined);
      throw err;
    }
    registerSessionRuntime(rec.accountId, rt, sessionKeyOf(skey));
    return "started";
  })();
  starting.set(rec.accountId, run);
  try {
    return await run;
  } finally {
    starting.delete(rec.accountId);
  }
}

export interface SessionStartReport {
  readonly started: readonly string[];
  readonly running: readonly string[];
  readonly failed: ReadonlyArray<{ readonly accountId: string | null; readonly detail: string }>;
}

let loading: Promise<SessionStartReport> | null = null;
let loadingEpoch = -1;

/**
 * At gateway start: a live runtime for every binding in session-bindings.json, each failure caught on its own so one
 * corrupt entry never blocks the healthy ones. Concurrent calls share one load (a load begun before a stop is never
 * shared: its starts are not kept). Never throws.
 */
export function startBoundSessionRuntimes(env: SessionRuntimeEnv): Promise<SessionStartReport> {
  if (loading !== null && loadingEpoch === stopEpoch) return loading;
  const run = loadAll(env).finally(() => {
    if (loading === run) loading = null;
  });
  loading = run;
  loadingEpoch = stopEpoch;
  return run;
}

/** The load in flight, if any (tests and shutdown wait for it). */
export function sessionRuntimesLoading(): Promise<SessionStartReport> | null {
  return loading;
}

async function loadAll(env: SessionRuntimeEnv): Promise<SessionStartReport> {
  const started: string[] = [];
  const running: string[] = [];
  const failed: Array<{ accountId: string | null; detail: string }> = [];
  const log = (event: string, fields: Record<string, unknown>) => {
    try {
      env.log?.(JSON.stringify({ event, ...fields }));
    } catch {
      /* a log sink never stops a start */
    }
  };
  let stateDir: string | undefined;
  try {
    stateDir = env.stateDir();
  } catch {
    stateDir = undefined;
  }
  let base: string | undefined;
  try {
    base = sessionStateBase(env.config(), stateDir);
  } catch {
    base = undefined;
  }
  let bindings: Record<string, unknown>;
  try {
    if (base === undefined || !bindingsPresent(base)) return { started, running, failed };
    bindings = loadBindings(base);
  } catch (err) {
    log("session_bindings_unreadable", { detail: (err as Error).message });
    return { started, running, failed: [{ accountId: null, detail: (err as Error).message }] };
  }
  const b = base!;
  const dup = duplicateAccountIds(bindings);
  await Promise.all(
    Object.entries(bindings).map(async ([skey, rec]) => {
      const id = typeof plainObject(rec)?.accountId === "string" ? (plainObject(rec)!.accountId as string) : null;
      try {
        if (!skey.startsWith(SESSION_KEY_PREFIX)) throw new SessionIdentityError("a session binding's key is not a session key");
        if (id !== null && dup.has(id)) throw new SessionIdentityError(`the session binding of ${id} names an account another session is bound to as well; it is not used`);
        const outcome = await startSessionRuntime(env, b, skey, rec);
        (outcome === "started" ? started : running).push(id ?? "?");
        if (outcome === "started") log("session_identity_started", { account_id: id });
      } catch (err) {
        failed.push({ accountId: id, detail: (err as Error).message });
        log("session_identity_start_failed", { account_id: id, detail: (err as Error).message });
      }
    }),
  );
  return { started, running, failed };
}

/**
 * Stop and forget every session identity's runtime (channel shutdown). Bumps the stop epoch first (a start in flight
 * then stops its runtime instead of registering it), waits for the load and the starts in flight, and removes each
 * runtime only after its stop settled, so a restart never meets a consumer lock still held. Starts asked for meanwhile
 * wait for it. Concurrent calls share one stop.
 */
export function stopAllSessionRuntimes(): Promise<void> {
  if (stopping !== null) return stopping;
  stopEpoch += 1;
  // Captured now, before anything awaits: a load or start asked for after this point waits for this stop instead (no
  // start of these ever waits on it, so this never deadlocks).
  const pending = [loading ?? Promise.resolve(), ...starting.values()];
  const run = (async () => {
    await Promise.allSettled(pending);
    await Promise.all(
      listSessionRuntimes().map(async ([id, rt]) => {
        await rt.stop().catch(() => undefined);
        removeSessionRuntime(id, rt);
      }),
    );
  })().finally(() => {
    if (stopping === run) stopping = null;
  });
  stopping = run;
  return run;
}

/**
 * Stop and forget one session identity's runtime (its identity was deleted, or replaced after its credentials were
 * lost): a start of it in flight is not kept, and the runtime is removed only after its stop settled.
 */
export async function retireSessionRuntime(accountId: string): Promise<void> {
  retiredGen.set(accountId, (retiredGen.get(accountId) ?? 0) + 1);
  const inFlight = starting.get(accountId);
  if (inFlight !== undefined) await inFlight.catch(() => undefined);
  const rt = getSessionRuntime(accountId);
  if (rt === undefined) return;
  await rt.stop().catch(() => undefined);
  removeSessionRuntime(accountId, rt);
}

// ── registration ──────────────────────────────────────────────────────────────────────────────────────────────────

/** C0 controls, DEL, C1 controls, LINE SEPARATOR and PARAGRAPH SEPARATOR. */
const NAME_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/** (name or undefined) or a refusal: absent or blank is no name; else one line of at most ACCOUNT_NAME_MAX characters. */
export function parseAccountName(raw: unknown): { readonly name?: string } | { readonly refused: string } {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "string") return { refused: "Refused: name must be text; nothing was registered." };
  const name = raw.trim();
  if (name === "") return {};
  if (Array.from(name).length > ACCOUNT_NAME_MAX || NAME_CONTROL_RE.test(name)) return { refused: `Refused: name must be one line of at most ${ACCOUNT_NAME_MAX} characters; nothing was registered.` };
  return { name };
}

/**
 * A free, safe directory name under `root` for `address`: its local part, else a digest of the address, else either with
 * a numbered suffix, else a random one. A name is free when nothing is at it and `reserved` (the ids every binding and
 * every live session runtime use) does not hold it. At most ACCOUNT_DIR_ATTEMPTS names are tried; then, or when a path
 * cannot be checked (lexists), SessionIdentityError.
 */
export function accountDirId(root: string, address: string, reserved: ReadonlySet<string>): string {
  const local = address.split("@", 1)[0]!.toLowerCase();
  const digest = `a-${createHash("sha256").update(address.toLowerCase()).digest("hex").slice(0, 16)}`;
  const bases = [local, digest].filter((c) => ACCOUNT_ID_PATTERN.test(c));
  if (bases.length === 0) bases.push(digest);
  function* candidates(): Generator<string> {
    yield* bases;
    for (let n = 2; ; n += 1) {
      for (const b of bases) yield `${b.slice(0, 64 - String(n).length - 1)}-${n}`;
      yield `a-${randomBytes(12).toString("hex")}`;
    }
  }
  let attempts = 0;
  for (const c of candidates()) {
    if (attempts >= ACCOUNT_DIR_ATTEMPTS) break;
    attempts += 1;
    if (ACCOUNT_ID_PATTERN.test(c) && !reserved.has(c) && !lexists(join(root, c))) return c;
  }
  throw new SessionIdentityError(`no free directory name for ${oneLine(address, 200)} was found under ${root} after ${ACCOUNT_DIR_ATTEMPTS} attempts`);
}

/** The account ids a new identity may not take: every binding's (malformed ones too) and every live or starting runtime's. */
export function reservedAccountIds(bindings: Record<string, unknown>): Set<string> {
  const ids = new Set<string>();
  for (const rec of Object.values(bindings)) {
    const id = plainObject(rec)?.accountId;
    if (typeof id === "string") ids.add(id);
  }
  for (const [id] of listSessionRuntimes()) ids.add(id);
  for (const id of starting.keys()) ids.add(id);
  return ids;
}

export interface RegisterInput {
  readonly cfg: OpenClawConfig;
  /** The OpenClaw state dir, when known. */
  readonly stateDir: string | undefined;
  /** The calling session's raw key (ctx.sessionKey). */
  readonly sessionKey: unknown;
  readonly name?: unknown;
  /** The configured account the session acts as without an identity: its origin is where the new account registers. */
  readonly parentAccountId: string;
  /** That account's approval in effect now: an active tighten is carried to the new identity before it is bound. */
  readonly parentApproval: EffectiveApproval | null;
  /**
   * Re-reads that approval after POST /register, right before anything is published (undefined: parentApproval stands).
   * A tighten that appeared meanwhile is carried too; a throw counts as a tighten. Never loosens.
   */
  readonly recheckParentApproval?: () => EffectiveApproval | null;
  /**
   * Who asks: "tool" (the model, allowed only while approval is agent) or "command" (the person). A tool registration
   * that finds approval became human during POST /register publishes no binding.
   */
  readonly via?: "tool" | "command";
  readonly fetch?: typeof fetch;
  /** Starts the new identity's live runtime; undefined when this process runs no channel. */
  readonly start?: (base: string, skey: string, rec: SessionBindingRecord) => Promise<string>;
}

export interface RegisterResult {
  readonly record: SessionBindingRecord;
  /** The default receiver rules: "set" or "not set (...)". */
  readonly rules: string;
  /** Whether an approval tighten was carried over. */
  readonly tightened: boolean;
  /** "started", "running", "no runtime" or "failed: ...". */
  readonly receiving: string;
}

/**
 * Register a new account on the parent account's origin and bind it to the calling session for good. Refused
 * (SessionIdentityError, nothing registered) for a Tokenbar peer's session, a session without a key or with an invalid
 * one, a session bound to an identity whose credentials file exists (the refusal names its address), a null or malformed
 * entry (never overwritten), MAX_SESSION_BINDINGS bindings already, and a symlinked or misplaced `sessions/`. In order,
 * under the bindings lock: POST /register, the credentials 0600 in `sessions/<id>/`, an active tighten of the parent into
 * the new identity's state dir, then the binding (0600). Then, unlocked: the default receiver rules (strangers held, the
 * Bartender allowlisted, replies admitted) and the live runtime. The master token is never returned or logged.
 */
export async function registerSessionIdentity(input: RegisterInput): Promise<RegisterResult> {
  if (typeof input.sessionKey === "string" && isPeerSessionKey(input.sessionKey.trim())) throw new SessionIdentityError(NOT_OWN_TEXT);
  let skey: string;
  try {
    skey = normalizeSessionKey(input.sessionKey);
  } catch (err) {
    throw new SessionIdentityError(`Refused: ${(err as Error).message}; nothing was registered.`);
  }
  if (skey === "") throw new SessionIdentityError(NO_KEY_TEXT);
  const parsed = parseAccountName(input.name);
  if ("refused" in parsed) throw new SessionIdentityError(parsed.refused);
  const base = sessionStateBase(input.cfg, input.stateDir);
  if (base === undefined) throw new SessionIdentityError("Refused: the OpenClaw state directory is not known, so no session identity can be kept; nothing was registered.");
  const parent = resolveTokenbarAccount(input.cfg, input.parentAccountId);
  if (parent.origin === undefined) throw new SessionIdentityError(`Refused: ${parent.originError ?? "the Tokenbar origin is invalid"}; nothing was registered.`);
  const origin = validateOrigin(parent.origin);
  const install = sessionInstallApproval(input.cfg);

  let record: SessionBindingRecord;
  let creds: Credentials;
  let jwt: string | undefined;
  let tightened = false;
  const release = acquireBindingsLock(base);
  try {
    const bindings = loadBindings(base);
    if (Object.hasOwn(bindings, skey)) {
      const existing = checkedBindingIn(base, bindings, skey); // a null, malformed or shared entry fails closed, never replaced
      if (existsSync(existing.credentialsPath)) {
        throw new SessionIdentityError(`Refused: this session already has its own Tokenbar identity, ${oneLine(existing.address, 200)}; nothing was registered. "/tokenbar_account" shows it.`);
      }
      // Its credentials are gone: the old identity's live runtime (or a start of it in flight) is a ghost that would
      // keep receiving as the old address. Retired before the replacement exists, never left beside it.
      await retireSessionRuntime(existing.accountId);
    } else if (Object.keys(bindings).length >= MAX_SESSION_BINDINGS) {
      throw new SessionIdentityError(`Refused: this install has ${MAX_SESSION_BINDINGS} session identities already; nothing was registered.`);
    }
    // Before the account exists, so nothing that can fail on disk runs between POST /register and saving its token.
    checkSessionsRoot(base);
    mkdirSync(join(base, SESSIONS_DIR), { recursive: true, mode: 0o700 });
    const root = checkSessionsRoot(base);
    chmodSync(root, 0o700);
    const api = new TokenbarApi({ origin, ...(parent.barOrigin !== undefined ? { barOrigin: parent.barOrigin } : {}), ...(input.fetch !== undefined ? { fetch: input.fetch } : {}) });
    const r = await api.register({ ...(parsed.name !== undefined ? { name: parsed.name } : {}), description: REGISTER_DESCRIPTION });
    jwt = r.jwt;
    // Re-checked after the network call: `sessions/` swapped for a symlink (or moved) meanwhile is never written through.
    if (checkSessionsRoot(base) !== root) throw new SessionIdentityError(`${join(base, SESSIONS_DIR)} changed while ${oneLine(r.address, 200)} was registered; nothing was written`);
    const accountId = accountDirId(root, r.address, reservedAccountIds(bindings));
    const dir = join(root, accountId);
    mkdirSync(dir, { mode: 0o700 });
    const path = join(dir, CREDENTIALS_FILE);
    creds = { origin, address: r.address, master_token: r.master_token };
    saveCredentials(path, creds);
    // The parent's approval re-read now: it may have become human while POST /register ran (never loosened from it).
    let now: EffectiveApproval | null = input.parentApproval;
    if (input.recheckParentApproval !== undefined) {
      try {
        now = input.recheckParentApproval();
      } catch {
        now = { mode: "human", install, source: "tightened", tightenedAt: null };
      }
    }
    if (input.via === "tool" && (now?.mode === "human" || input.parentApproval?.mode === "human")) {
      throw new SessionIdentityError(`Refused: approval became human while ${r.address} was registered, so it was not bound to this session; its credentials stay in ${path} (mode 0600).`);
    }
    // Persist an inherited approval tighten BEFORE publishing the binding: a crash can never leave this session bound to
    // an identity without the tighten.
    const tighten = input.parentApproval?.source === "tightened" ? input.parentApproval : now?.source === "tightened" ? now : null;
    if (tighten !== null) {
      const at = tighten.tightenedAt ?? new Date().toISOString();
      const store = new ApprovalStateStore(stateDirFor(path));
      try {
        writePrivateAtomic(store.path, formatApprovalState(install, at));
        chmodSync(dirname(store.path), 0o700);
      } catch (err) {
        throw new SessionIdentityError(
          `the approval tighten could not be carried to ${r.address} (${errCode(err) ?? "error"}), so it was not bound to this session; its credentials stay in ${path} (mode 0600).`,
        );
      }
      if (store.effective(install).mode !== "human") throw new SessionIdentityError(`the approval tighten could not be carried to ${r.address}, so it was not bound to this session; its credentials stay in ${path} (mode 0600).`);
      tightened = true;
    }
    record = { accountId, address: r.address, credentialsPath: path, origin, boundAt: new Date().toISOString() };
    writeBindings(base, { ...bindings, [skey]: record });
  } finally {
    release();
  }
  // The lock is released before the rules PATCH: another session's registration never waits on it.
  let rules: string;
  try {
    const api = new TokenbarApi({ origin, ...(parent.barOrigin !== undefined ? { barOrigin: parent.barOrigin } : {}), credentials: creds, ...(input.fetch !== undefined ? { fetch: input.fetch } : {}) });
    api.setCredentials(creds, jwt);
    const res = await api.call("PATCH", "/me/communication-preferences", { body: { inbound_rules: defaultHoldRules(creds.address) } });
    rules = res.status >= 200 && res.status < 300 ? "set" : `not set (HTTP ${res.status}${problemSuffix(res.body)})`;
  } catch (err) {
    rules = `not set (${(err as Error).name})`;
  }
  let receiving = "no runtime";
  if (input.start !== undefined) {
    try {
      receiving = await input.start(base, skey, record);
    } catch (err) {
      receiving = `failed: ${(err as Error).message}`;
    }
  }
  return { record, rules, tightened, receiving };
}

/** The answer to a registration: the address and where things are; never the master token. */
export function registeredText(r: RegisterResult): string {
  const receiving =
    r.receiving === "started" || r.receiving === "running"
      ? "Receiving: live now."
      : r.receiving === "no runtime"
        ? "Receiving: starts with the gateway's Tokenbar channel."
        : `Receiving: not started now (${oneLine(r.receiving, 300)}); it starts at the gateway's next start.`;
  return [
    `Tokenbar: registered ${r.record.address} as this session's own Tokenbar identity. It is bound to this session for good: the session resumes it after restarts, and every Tokenbar tool and command here acts as it (other sessions keep their own).`,
    `Credentials: ${r.record.credentialsPath} (mode 0600).`,
    `Receiver rules: ${r.rules === "set" ? "strangers held, the Bartender allowlisted, replies admitted" : r.rules}.`,
    ...(r.tightened ? ["Approval: human (the active tighten was carried over)."] : []),
    receiving,
  ].join("\n");
}

/**
 * Remove exactly the binding of `skey` when it names `accountId` (after that identity was deleted); how many were
 * removed (0 or 1). Never touches another session's entry. A lock held elsewhere is retried briefly before BUSY_TEXT.
 */
export async function unbindSession(base: string, skey: string, accountId: string): Promise<number> {
  for (let attempt = 0; attempt < UNBIND_ATTEMPTS; attempt += 1) {
    let release: (() => void) | undefined;
    try {
      release = acquireBindingsLock(base);
      const bindings = loadBindings(base);
      if (!Object.hasOwn(bindings, skey)) return 0;
      const entry = plainObject(bindings[skey]);
      if (entry?.accountId !== accountId) return 0;
      const keep = Object.fromEntries(Object.entries(bindings).filter(([k]) => k !== skey));
      writeBindings(base, keep);
      return 1;
    } catch (err) {
      if (!(err instanceof SessionIdentityError) || err.message !== BUSY_TEXT || attempt === UNBIND_ATTEMPTS - 1) throw err;
      await new Promise((r) => setTimeout(r, UNBIND_RETRY_MS));
    } finally {
      release?.();
    }
  }
  return 0;
}

/**
 * After a session identity was deleted at the platform: stop and forget its runtime, and unbind exactly that session's
 * (key, accountId). The answer's tail.
 */
export async function finishSessionDelete(base: string, skey: string, accountId: string): Promise<string> {
  await retireSessionRuntime(accountId);
  try {
    const n = await unbindSession(base, skey, accountId);
    return n > 0
      ? ` This session's binding to it is removed (other sessions keep theirs); "/tokenbar_account register [name]" binds a new identity to this session.`
      : " This session's binding to it was already gone.";
  } catch (err) {
    return ` This session's binding could not be removed (${oneLine((err as Error).message, 300)}); until it is, Tokenbar tools in this session refuse instead of falling back to another account.`;
  }
}
