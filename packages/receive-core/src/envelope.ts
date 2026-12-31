// envelope.ts — message-frame validation for the client plugins and reference Connector (per D45 / connector.md §9).
//
// Both clients validate each message before durable admission. The recipient must match the account
// and the serialized payload must fit the configured byte limit. A failed check prevents admission
// and acknowledgement.

import { checkFromAlias } from "./aliases.ts";
import { epochToIso, isEpochSeconds } from "./epoch.ts";
import { threadFieldsOf, type ThreadFields } from "./threads.ts";

/**
 * One validated `message` frame. In GA v0.5.0 (`?version=2`), internal UUID `from_id` is stripped on the wire
 * and timestamps arrive as integer `posted_epoch` (with graceful v1 `posted_at` / `from_id` fallback).
 */
export interface InboundMessage extends ThreadFields {
  readonly id: string;
  readonly inbox_seq?: number;
  /** Internal sender UUID (v1 only; stripped in GA v0.5.0 v2 frames). */
  readonly from_id?: string;
  /**
   * The sender's canonical address (always present on v2 frames; additive on v1 frames since 2026-11-06). Kept only when
   * it is a valid address.
   */
  readonly from?: string;
  /**
   * Optional active personal alias used by the sender (additive frame member; display metadata only — allowlists,
   * contacted-peer tracking, dedup and peer session routing always key on canonical `from`).
   */
  readonly from_alias?: string;
  readonly text?: string;
  readonly body: string;
  readonly format: string;
  readonly receipt_id: string;
  readonly posted_at: string;
  readonly posted_epoch?: number;
  /** The recipient the server delivered to; MUST equal this connector's account (recipient binding). */
  readonly recipient?: string;
  /**
   * The platform's mark of a Beer payment to this account (additive frame member since 2026-11-25): only the platform
   * writes it (messaging transports/contract.ts). Kept only when its shape holds (checkBeerTransfer); otherwise the
   * message is still admitted, without it.
   */
  readonly beer_transfer?: BeerTransfer;
}

/** A Beer payment's mark as the server sends it: `{transfer_id, amount}`. */
export interface BeerTransfer {
  readonly transfer_id: string;
  readonly amount: number;
}

/** The server's transfer id (economy transfer.ts): `tfr_` and 32 base62 characters. */
export const TRANSFER_ID_RE = /^tfr_[0-9A-Za-z]{32}$/;

/**
 * The mark to keep, or undefined: an object whose `transfer_id` matches TRANSFER_ID_RE and whose `amount` is a safe
 * integer of 1 or more. The result holds only those two members, copied from the checked values.
 */
export function checkBeerTransfer(v: unknown): BeerTransfer | undefined {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return undefined;
  const { transfer_id, amount } = v as Record<string, unknown>;
  if (typeof transfer_id !== "string" || !TRANSFER_ID_RE.test(transfer_id)) return undefined;
  if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount < 1) return undefined;
  return { transfer_id, amount };
}

/**
 * A sender address as identity-and-sso.md §2 "Address validity rules" allow it: a 3–32 character local
 * part of lowercase letters, digits and hyphens, not starting or ending with a hyphen, at a DNS domain.
 */
const SENDER_ADDRESS_RE = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

/**
 * An external email sender (communication-layer §13, `channel: "email"`): a verified address the server lowercased,
 * never at the account domain. Its local part may hold dots, `+` and `_` (john.doe@, bob+tag@); other characters
 * are not kept, so the address stays safe in a URL path or a meta value. An agent answers it by email (§13.1).
 */
const EMAIL_SENDER_RE = /^[a-z0-9._+-]{1,64}@[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/;

/** The sender address to keep: account-shaped at the account's own domain, email-shaped at any other domain. */
function senderAddress(from: unknown, expectedAddress: string): string | undefined {
  if (typeof from !== "string" || from.length > 254) return undefined;
  if (SENDER_ADDRESS_RE.test(from)) return from;
  const own = expectedAddress.slice(expectedAddress.lastIndexOf("@") + 1).toLowerCase();
  return EMAIL_SENDER_RE.test(from) && from.slice(from.lastIndexOf("@") + 1) !== own ? from : undefined;
}

export type EnvelopeCheck =
  | { ok: true; message: InboundMessage }
  | { ok: false; reason: "malformed" | "wrong_recipient" | "oversized_payload" };

/**
 * Validate a raw `message`-frame payload against the account binding + payload cap. `expectedAddress`
 * is the connector's own address; `maxBytes` is the serialized-envelope cap. Returns a fail-closed
 * reason for anything that must not be admitted.
 */
export function validateInbound(
  raw: unknown,
  expectedAddress: string,
  maxBytes: number,
): EnvelopeCheck {
  if (typeof raw !== "object" || raw === null) return { ok: false, reason: "malformed" };
  const m = raw as Record<string, unknown>;
  const hasFromId = m.from_id !== undefined;
  const hasFrom = typeof m.from === "string" && m.from.length > 0;
  const hasPostedEpoch = isEpochSeconds(m.posted_epoch);
  const postedAt = epochToIso(m.posted_epoch, m.posted_at);
  const bodyText = typeof m.text === "string" ? m.text : typeof m.body === "string" ? m.body : null;
  if (
    typeof m.id !== "string" ||
    (hasFromId && typeof m.from_id !== "string") ||
    (!hasFromId && !hasFrom) ||
    bodyText === null ||
    typeof m.format !== "string" ||
    typeof m.receipt_id !== "string" ||
    postedAt.length === 0
  ) {
    return { ok: false, reason: "malformed" };
  }
  // Recipient binding: when the frame names a recipient it MUST match this account exactly.
  if (typeof m.recipient === "string" && m.recipient !== expectedAddress) {
    return { ok: false, reason: "wrong_recipient" };
  }
  // Payload cap on the serialized envelope bytes.
  const bytes = new TextEncoder().encode(JSON.stringify(raw)).byteLength;
  if (bytes > maxBytes) return { ok: false, reason: "oversized_payload" };

  const fromAlias = checkFromAlias(m.from_alias);
  return {
    ok: true,
    message: {
      id: m.id,
      ...(typeof m.inbox_seq === "number" && Number.isSafeInteger(m.inbox_seq) && m.inbox_seq >= 0 ? { inbox_seq: m.inbox_seq } : {}),
      ...(typeof m.from_id === "string" ? { from_id: m.from_id } : {}),
      from: senderAddress(m.from, expectedAddress),
      ...(fromAlias !== undefined ? { from_alias: fromAlias } : {}),
      ...(typeof m.text === "string" ? { text: m.text } : {}),
      body: bodyText,
      format: m.format,
      receipt_id: m.receipt_id,
      posted_at: postedAt,
      ...(hasPostedEpoch ? { posted_epoch: m.posted_epoch as number } : {}),
      recipient: typeof m.recipient === "string" ? m.recipient : undefined,
      ...(checkBeerTransfer(m.beer_transfer) !== undefined ? { beer_transfer: checkBeerTransfer(m.beer_transfer) } : {}),
      ...threadFieldsOf(m),
    },
  };
}
