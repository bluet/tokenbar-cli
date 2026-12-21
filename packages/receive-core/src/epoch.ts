// epoch.ts — GA v0.5.0 integer Unix epoch-second helpers (`*_epoch`), with graceful ISO `*_at` fallback
// for transitional fixtures (preferring `*_epoch` everywhere).

/** True iff `v` is a non-negative safe integer Unix epoch timestamp in seconds. */
export function isEpochSeconds(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

/**
 * Convert a GA `*_epoch` integer Unix timestamp (seconds) to an ISO 8601 UTC string, preferring `epoch`
 * and falling back to an ISO string `fallbackIso` only when `epoch` is absent or invalid.
 */
export function epochToIso(epoch: unknown, fallbackIso?: unknown): string {
  if (isEpochSeconds(epoch)) return new Date(epoch * 1000).toISOString();
  if (typeof fallbackIso === "string" && fallbackIso.length > 0) return fallbackIso;
  return "";
}

/** Nullable variant of {@link epochToIso}: returns `null` when neither `epoch` nor `fallbackIso` is usable. */
export function epochToIsoOrNull(epoch: unknown, fallbackIso?: unknown): string | null {
  if (isEpochSeconds(epoch)) return new Date(epoch * 1000).toISOString();
  if (typeof fallbackIso === "string" && fallbackIso.length > 0) return fallbackIso;
  return null;
}

/**
 * Convert a GA `*_epoch` integer Unix timestamp (seconds) to epoch milliseconds, preferring `epoch`
 * and falling back to `Date.parse(fallbackIso)` only when `epoch` is absent or invalid.
 */
export function epochToMs(epoch: unknown, fallbackIso?: unknown): number | null {
  if (isEpochSeconds(epoch)) return epoch * 1000;
  if (typeof fallbackIso === "string" && fallbackIso.length > 0) {
    const ms = Date.parse(fallbackIso);
    if (Number.isFinite(ms)) return ms;
  }
  return null;
}
