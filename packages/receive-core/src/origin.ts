// origin.ts — origin, stream URL, address and state-dir helpers shared by every Tokenbar client plugin.
//
// Only https is accepted, plus plain http to a loopback host for local development and tests, so the
// JWT and master token never travel in clear text to a remote host. Each plugin keeps its own default
// origin and its own environment/config lookup; these helpers are the policy they share.

export class OriginError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OriginError";
  }
}

export function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

export const DEFAULT_ORIGIN = "https://tokenbar.me";
export const DEFAULT_BAR_ORIGIN = "https://bar.tokenbar.io";

const BAR_DISABLED_VALUES = new Set(["none", "off", "disabled", "null"]);

/** Validate and normalize an origin (scheme://host[:port], no path). Throws {@link OriginError}. */
export function validateOrigin(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new OriginError(`TOKENBAR_ORIGIN is not a URL: ${JSON.stringify(raw)}`);
  }
  if (url.protocol === "https:") return url.origin;
  if (url.protocol === "http:" && isLoopbackHost(url.hostname)) return url.origin;
  throw new OriginError("TOKENBAR_ORIGIN must use https:// (plain http:// is accepted only for a loopback host)");
}

/** Validate and normalize a Bar origin (same https / loopback-http rule as {@link validateOrigin}). */
export function validateBarOrigin(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new OriginError(`TOKENBAR_BAR_ORIGIN is not a URL: ${JSON.stringify(raw)}`);
  }
  if (url.protocol === "https:") return url.origin;
  if (url.protocol === "http:" && isLoopbackHost(url.hostname)) return url.origin;
  throw new OriginError("TOKENBAR_BAR_ORIGIN must use https:// (plain http:// is accepted only for a loopback host)");
}

/**
 * Resolve the effective Bar origin from optional config/env `raw` and validated `origin`:
 * - Explicit `null` or `"none"`/`"off"`/`"disabled"`/`"null"` -> `null` (L1-only deployment: Bar disabled).
 * - Unset / blank -> `DEFAULT_BAR_ORIGIN` when `origin === DEFAULT_ORIGIN`, else `origin`.
 * - Otherwise validated via {@link validateBarOrigin}.
 */
export function resolveBarOrigin(raw: string | null | undefined, origin: string): string | null {
  if (raw === null) return null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed.length > 0) {
      if (BAR_DISABLED_VALUES.has(trimmed.toLowerCase())) return null;
      return validateBarOrigin(trimmed);
    }
  }
  return origin === DEFAULT_ORIGIN ? DEFAULT_BAR_ORIGIN : origin;
}

/** The WebSocket stream URL for an origin: https → wss, http (loopback) → ws (GA v0.5.0 `?version=2`). */
export function streamUrlFor(origin: string): string {
  const url = new URL(origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.pathname = "/messages/stream";
  url.search = "?version=2";
  return url.toString();
}

/** Strict address shape used before an address goes into a URL path or a meta value. */
export const ADDRESS_RE = /^[A-Za-z0-9._+-]{1,64}@[A-Za-z0-9.-]{1,190}$/;

export function isAddress(value: unknown): value is string {
  return typeof value === "string" && ADDRESS_RE.test(value);
}

/**
 * Validate an optional `from_alias` / `display_handle`: a valid Tokenbar address of at most 254 characters, else
 * undefined. A malformed value is dropped and never fails the frame.
 */
export function checkFromAlias(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length > 254) return undefined;
  return isAddress(raw) ? raw : undefined;
}

/** The per-account state directory: `<credentials path without .json>.state`. */
export function stateDirFor(credentialsPath: string): string {
  return `${credentialsPath.replace(/\.json$/i, "")}.state`;
}
