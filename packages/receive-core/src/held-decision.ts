// held-decision.ts — tokenbar_held_approve releases no more than the facts the model decided from (D48).
//
// No-human Stage 1 run nh1a-r1: the held-decision turn's facts read "2 held", the policy said "at most 3", and the
// approve released 5, because the sender burst after the facts were read. The server's approve now takes `up_to`, the
// `last_at` the decision saw, and releases only up to it (communication-layer §9). Every plugin fills it in itself:
//   1. an explicit `up_to` argument wins (the model names the facts it decided from);
//   2. else the `last_at` for that sender in the facts most recently shown to the model in this process (a held-decision
//      turn's facts, an approval=human held notice's `at`, or the last tokenbar_held_list output), kept per account by
//      ShownHeldFacts;
//   3. else the tool reads GET /me/held first and uses that `last_at`, so a call is never "release everything".
// The tool result names the bound, and says that messages still held arrived after those facts and need a new decision
// from fresh facts. The Hermes plugin mirrors these strings byte for byte (parity test in tests/test_no_human.py).

import type { HeldFacts } from "./admission.ts";
import { isEpochSeconds } from "./epoch.ts";
import { oneLine } from "./untrusted.ts";

/** The schema text of tokenbar_held_approve's optional `up_to`. */
export const HELD_APPROVE_UP_TO_DESCRIPTION =
  "Optional: the last_at of the held facts you decided from (ISO 8601). Normally leave it out: the tool sends the last_at it last showed you for this sender. Messages held after it stay held for a new decision.";

/** The sentence every plugin appends to tokenbar_held_approve's description. */
export const HELD_APPROVE_BOUND_NOTE =
  "It releases only the messages the facts you decided from covered (up to their last_at); anything that arrived later stays held.";

/**
 * The `last_at` per sender from the held facts this process last showed the model, per account. A full held list
 * replaces the record; one sender's facts (a held-decision turn) replace that sender's entry.
 */
export class ShownHeldFacts {
  readonly #lastAt = new Map<string, string>();
  readonly #lastEpoch = new Map<string, number>();

  /** A tokenbar_held_list output was shown: it is now the whole picture. */
  showList(facts: readonly HeldFacts[]): void {
    this.#lastAt.clear();
    this.#lastEpoch.clear();
    for (const f of facts) this.#set(f);
  }

  /**
   * A held-decision turn showed the facts for `sender` (`facts` filtered or not; null when they could not be read, which
   * changes nothing). No entry for that sender in readable facts means it was shown as "nothing held".
   */
  showSender(sender: string, facts: readonly HeldFacts[] | null): void {
    if (facts === null) return;
    const key = sender.toLowerCase();
    const mine = facts.find((f) => f.sender.toLowerCase() === key);
    if (mine === undefined) {
      this.#lastAt.delete(key);
      this.#lastEpoch.delete(key);
    } else {
      this.#set(mine);
    }
  }

  /**
   * A held notice was shown as the facts themselves (approval=human: "{sender} has {held_count} message(s)"). Its `at`
   * (or GA `occurred_epoch`) is the posted time of the hold that sent it, so the release covers what that notice
   * counted. An empty `at` changes nothing.
   */
  showNotice(sender: string, at: string, occurredEpoch?: number): void {
    const key = sender.toLowerCase();
    if (at.length > 0) this.#lastAt.set(key, at);
    if (isEpochSeconds(occurredEpoch)) this.#lastEpoch.set(key, occurredEpoch);
    else this.#lastEpoch.delete(key);
  }

  lastAt(sender: string): string | undefined {
    return this.#lastAt.get(sender.toLowerCase());
  }

  lastEpoch(sender: string): number | undefined {
    return this.#lastEpoch.get(sender.toLowerCase());
  }

  #set(f: HeldFacts): void {
    const key = f.sender.toLowerCase();
    if (f.last_at.length > 0) this.#lastAt.set(key, f.last_at);
    if (isEpochSeconds(f.last_epoch)) this.#lastEpoch.set(key, f.last_epoch);
    else this.#lastEpoch.delete(key);
  }
}

/** Where the bound came from. */
export type UpToSource = "argument" | "shown" | "fresh";

export type UpToResolution =
  | { readonly kind: "bound"; readonly upTo: string; readonly upToEpoch?: number; readonly source: UpToSource }
  | { readonly kind: "nothing_held" }
  | { readonly kind: "refused"; readonly reason: string };

/**
 * Request body field(s) for `POST /me/held/{sender}/approve`: sends `up_to_epoch` when the bound came from a GA
 * `*_epoch` field (server includes `+999ms` so floor-truncated seconds never exclude a row by its own `last_epoch`),
 * else ISO `up_to`.
 */
export function approveBoundBody(res: Extract<UpToResolution, { readonly kind: "bound" }>): { readonly up_to_epoch: number } | { readonly up_to: string } {
  return res.upToEpoch !== undefined ? { up_to_epoch: res.upToEpoch } : { up_to: res.upTo };
}

/**
 * The `up_to` for one approve: the argument, else the shown facts, else a fresh GET /me/held (`readHeld`, which throws
 * when the list cannot be read: then nothing is approved).
 */
export async function resolveUpTo(
  sender: string,
  explicit: unknown,
  shown: ShownHeldFacts,
  readHeld: () => Promise<readonly HeldFacts[]>,
): Promise<UpToResolution> {
  if (explicit !== undefined) {
    if (typeof explicit !== "string" || explicit.trim().length === 0) return { kind: "refused", reason: "`up_to` must be the last_at (ISO 8601) of the held facts you decided from" };
    return { kind: "bound", upTo: explicit.trim(), source: "argument" };
  }
  const kept = shown.lastAt(sender);
  if (kept !== undefined) {
    const epoch = shown.lastEpoch(sender);
    return { kind: "bound", upTo: kept, ...(epoch !== undefined ? { upToEpoch: epoch } : {}), source: "shown" };
  }
  const mine = (await readHeld()).find((f) => f.sender.toLowerCase() === sender.toLowerCase());
  if (mine === undefined || mine.last_at.length === 0) return { kind: "nothing_held" };
  return { kind: "bound", upTo: mine.last_at, ...(isEpochSeconds(mine.last_epoch) ? { upToEpoch: mine.last_epoch } : {}), source: "fresh" };
}

const SOURCE_TEXT: Record<UpToSource, string> = {
  argument: "the up_to you gave",
  shown: "the last_at of the facts you were shown",
  fresh: "the last_at read just now; no facts for this sender had been shown to you",
};

/**
 * What every plugin says after a release: the bound and where it came from, then, when the server kept messages held,
 * that they arrived after those facts and need a new decision. Appended to the plugin's own release sentence.
 */
export function releaseBoundText(sender: string, upTo: string, source: UpToSource, stillHeld: number): string {
  const n = Number.isFinite(stillHeld) && stillHeld > 0 ? Math.floor(stillHeld) : 0;
  const bound = `Released up to ${oneLine(upTo, 40)} (${SOURCE_TEXT[source]}); still held: ${n}.`;
  if (n === 0) return bound;
  return `${bound} Those ${n} message(s) from ${oneLine(sender)} arrived after the facts you decided on: they need a new decision from fresh facts (tokenbar_held_list).`;
}
