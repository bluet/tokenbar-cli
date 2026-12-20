// account-rotate.ts — replace this account's master token (identity-and-sso §11 "Master token rotation",
// POST /me/rotate-master-token), shared by every client plugin.
//
// The current token comes from the plugin's own credentials file (never an argument: the model never sees it) and
// travels only in the request body. The server answers the new token once (never replayed under an Idempotency-Key)
// with a fresh JWT: the API session switches to both at once, so a running stream renews with the new token, and the
// caller saves the file with writeRotatedCredentials (temp file 0600, fsync, rename, fsync of the directory). No text,
// error, detail or log line ever holds a token or a JWT, a transport exception's message, or a server body's text:
// only fixed sentences, an HTTP status and an allowlisted problem reason.

import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fchmodSync, fsyncSync, openSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { ApiError, NotRegistered, type TokenbarApi } from "./api.ts";
import type { Credentials } from "./credentials.ts";
import { epochToIsoOrNull } from "./epoch.ts";
import { fsyncDir } from "./store.ts";
import { oneLine } from "./untrusted.ts";

/** A master token as the server mints and checks it (core tokens.ts MASTER_TOKEN_RE). */
export const MASTER_TOKEN_RE = /^tbk_live_[0-9A-Za-z]{32}$/;

/**
 * What a 200's new master token must be to be kept: 16 to 256 characters, no whitespace or control character. Looser
 * than MASTER_TOKEN_RE on purpose: once the server answered 200 the old token is dead, so a token whose shape drifted
 * is still kept rather than thrown away.
 */
const USABLE_TOKEN_RE = /^[^\s\u0000-\u001f\u007f-\u009f]{16,256}$/u;

/** The problem reasons an outcome may name; any other server text is never shown. */
const SAFE_REASONS = new Set(["login_failed", "account_deleted", "unauthorized", "validation_error", "conflict", "rate_limited", "forbidden", "not_found", "internal_error", "service_unavailable"]);

/** A 401 the route itself gave (wrong token in the body, or the account is gone): never retried under a fresh login. */
const FINAL_401_REASONS = new Set(["login_failed", "account_deleted"]);

/** `, <reason>` when the body names an allowlisted reason, else nothing. */
function reasonPart(body: unknown): string {
  const reason = (body as { reason?: unknown } | null)?.reason;
  return typeof reason === "string" && SAFE_REASONS.has(reason) ? `, ${reason}` : "";
}

/** An HTTP status as a number, or 0 when it is none (never a server-supplied string). */
function safeStatus(status: unknown): number {
  return Number.isInteger(status) && (status as number) >= 100 && (status as number) <= 599 ? (status as number) : 0;
}

/** `value`'s URL origin, or null when it is no absolute URL. */
function canonicalOrigin(value: string): string | null {
  try {
    const o = new URL(value).origin;
    return o === "null" ? null : o;
  } catch {
    return null;
  }
}

/** The same account: equal ignoring case, or the same local part in the identity namespace and its legacy domain. */
function sameAddress(a: string, b: string): boolean {
  const x = a.trim().toLowerCase();
  const y = b.trim().toLowerCase();
  if (x === y) return true;
  const [xl, xd] = [x.slice(0, x.lastIndexOf("@")), x.slice(x.lastIndexOf("@") + 1)];
  const [yl, yd] = [y.slice(0, y.lastIndexOf("@")), y.slice(y.lastIndexOf("@") + 1)];
  return xl.length > 0 && xl === yl && (xd === `id.${yd}` || yd === `id.${xd}`);
}

const ROTATE_PATH = "/me/rotate-master-token";

/** Why an answer that may have rotated the token cannot be trusted: the spec's "No replay" case. */
const OUTCOME_UNKNOWN =
  "If Tokenbar rotated it, the old master token may no longer log in and only this session's current JWT works until it expires: do not restart before checking that the account still logs in.";

export type AccountRotateRefusal = "address_mismatch" | "origin_mismatch" | "unauthorized" | "account_deleted" | "not_rotatable" | "invalid_master_token";

/**
 * What accountRotate answers. `rotated.master_token` is the new secret, for writeRotatedCredentials only: never put it in
 * a text, a tool's details or a log line. `text` never holds a secret.
 */
export type AccountRotateOutcome =
  | { readonly outcome: "rotated"; readonly address: string; readonly master_token: string; readonly jwt_expires_at: string | null; readonly text: string }
  | { readonly outcome: "refused"; readonly reason: AccountRotateRefusal; readonly status: number; readonly text: string };

function refused(reason: AccountRotateRefusal, status: number, why: string): AccountRotateOutcome {
  return { outcome: "refused", reason, status, text: `refused: ${reason} (${why}; nothing was rotated).` };
}

/**
 * POST /me/rotate-master-token, with the credentials file's master token. `creds` must be the file just read and name
 * the API session's account and origin (both checked first: the account case-insensitively, the origin canonically; no
 * request otherwise, so the master token never goes to another host). A 200 switches `api` to the new token and JWT; a
 * refusal (401, 409, 400) leaves it as it was. A 401 the route gave itself (`login_failed`, `account_deleted`) is never
 * retried under a fresh login. Anything else throws a fixed, secret-free message.
 * @param api - The account's API session (JWT renewed by POST /login when needed)
 * @param creds - The credentials file's contents
 */
export async function accountRotate(api: TokenbarApi, creds: Credentials): Promise<AccountRotateOutcome> {
  if (api.address === null) return refused("address_mismatch", 0, "this session has no Tokenbar account");
  if (api.address.toLowerCase() !== creds.address.toLowerCase()) return refused("address_mismatch", 0, "the credentials file names another account than this session's");
  const credsOrigin = canonicalOrigin(creds.origin);
  const apiOrigin = typeof api.origin === "string" ? canonicalOrigin(api.origin) : null;
  if (credsOrigin === null || (typeof api.origin === "string" && credsOrigin !== apiOrigin)) {
    return refused("origin_mismatch", 0, "the credentials file names another Tokenbar origin than this session's");
  }
  let res: Awaited<ReturnType<TokenbarApi["call"]>>;
  try {
    res = await api.call("POST", ROTATE_PATH, {
      body: { master_token: creds.master_token },
      retryOn401: (body) => !FINAL_401_REASONS.has(String((body as { reason?: unknown } | null)?.reason)),
    });
  } catch (err) {
    // The client's own refusals (no account, login failed, account replaced) come before the request: no change.
    if (err instanceof NotRegistered) throw new Error("this session has no Tokenbar account; nothing was rotated.");
    if (err instanceof ApiError) {
      const status = safeStatus(err.status);
      if (status === 401 && (err.body as { reason?: unknown } | null)?.reason === "account_deleted") return refused("account_deleted", 401, "this account no longer exists");
      if (status === 0) throw new Error("the request was not sent (the session changed or the path was refused); nothing was rotated.");
      throw new Error(`login failed for ${oneLine(creds.address)} (HTTP ${status}${reasonPart(err.body)}); nothing was rotated.`);
    }
    // A transport failure's own message is never shown: it may name a host, a proxy or worse.
    throw new Error(`POST ${ROTATE_PATH} got no answer (network error or timeout). ${OUTCOME_UNKNOWN}`);
  }
  const b = (res.body !== null && typeof res.body === "object" ? res.body : {}) as Record<string, unknown>;
  if (res.status === 200) {
    const token = b.master_token;
    if (typeof token !== "string" || token.trim() !== token || !USABLE_TOKEN_RE.test(token)) {
      throw new Error(`POST ${ROTATE_PATH} answered 200 without a readable master token. ${OUTCOME_UNKNOWN}`);
    }
    if (token === creds.master_token) throw new Error(`POST ${ROTATE_PATH} answered 200 with the unchanged master token. ${OUTCOME_UNKNOWN}`);
    if (typeof b.address === "string" && !sameAddress(b.address, creds.address)) {
      throw new Error(`POST ${ROTATE_PATH} answered 200 for another account than the credentials file's. ${OUTCOME_UNKNOWN}`);
    }
    // The file's own address form is kept (a legacy form still logs in); only the token changes.
    const jwt = typeof b.jwt === "string" && b.jwt.length > 0 ? b.jwt : undefined;
    api.setCredentials({ origin: creds.origin, address: creds.address, master_token: token }, jwt);
    return {
      outcome: "rotated",
      address: creds.address,
      master_token: token,
      jwt_expires_at: epochToIsoOrNull(b.jwt_expires_epoch, b.jwt_expires_at),
      text: `rotated: ${oneLine(creds.address)} has a new master token (never shown here); the old one no longer logs in. This session uses the new one now; JWTs issued before stay valid until they expire (within the hour).`,
    };
  }
  if (res.status === 401) {
    return b.reason === "account_deleted"
      ? refused("account_deleted", 401, "this account no longer exists")
      : refused("unauthorized", 401, "the master token in the credentials file was not accepted");
  }
  if (res.status === 409) return refused("not_rotatable", 409, "this is a platform account: its master token is set from the host's secret mount");
  if (res.status === 400) return refused("invalid_master_token", 400, "the master token in the credentials file is malformed");
  throw new Error(`POST ${ROTATE_PATH} failed (HTTP ${safeStatus(res.status)}${reasonPart(b)}). ${OUTCOME_UNKNOWN}`);
}

/**
 * Replace the credentials file with `creds` ({origin, address, master_token} only): a new temp file beside the file's
 * real path (a symlinked file has its target replaced, the link stays), never an existing one, written in full,
 * fchmod 0600 and fsync on the open descriptor, then renamed onto the real path, and the directory fsynced (best effort:
 * the rename already succeeded). A failure before the rename removes the temp file and throws; the file is then left
 * as it was.
 * @param path - The credentials file (its directory exists: the file was just read)
 * @param creds - The rotated credentials
 */
export function writeRotatedCredentials(path: string, creds: Credentials): void {
  const realPath = existsSync(path) ? realpathSync(path) : path;
  const tmp = `${realPath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const buf = Buffer.from(`${JSON.stringify({ origin: creds.origin, address: creds.address, master_token: creds.master_token })}\n`, "utf8");
  const fd = openSync(tmp, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, buf); // writes the whole buffer (loops over short writes)
      fchmodSync(fd, 0o600);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, realPath);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
  try {
    fsyncDir(dirname(realPath));
  } catch {
    /* best-effort after rename already succeeded */
  }
}

/** The line a plugin appends to a `rotated:` answer once writeRotatedCredentials saved the file. */
export function accountRotatedTail(path: string): string {
  return `The new master token is saved in ${path} (mode 0600).`;
}

/** The line instead, when the file could not be written: the new token lives in this process only. */
export function rotatedNotSavedText(path: string, detail: string): string {
  return `The new master token could not be saved to ${path} (${oneLine(detail, 200)}): this process keeps it in memory only, and after a restart the file's old token no longer logs in. Keep this process running, fix the file's directory, then rotate again: the next rotation starts from the token in memory and saves the file.`;
}
