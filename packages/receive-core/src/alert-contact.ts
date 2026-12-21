// alert-contact.ts — optional verified out-of-band alert contact helpers (`GET/PUT/DELETE /me/alert-contact`).
//
// Strictly notification-only (never public, never shared with relying parties, never used for login or
// credential recovery). Platform JWT only on the API origin (`packages/identity/src/routes/alert-contact.ts`).

import { problemSuffix, type TokenbarApi } from "./api.ts";
import { oneLine } from "./untrusted.ts";

export const ALERT_CONTACT_CATEGORIES = [
  "security",
  "breaking_changes",
  "delivery_alerts",
  "bar_announcements",
] as const;

export type AlertContactCategory = (typeof ALERT_CONTACT_CATEGORIES)[number];

export const ALERT_CONTACT_PATH = "/me/alert-contact";

export const ALERT_CONTACT_TOOL_NAMES = [
  "tokenbar_alert_contact_get",
  "tokenbar_alert_contact_set",
  "tokenbar_alert_contact_delete",
] as const;

export const ALERT_CONTACT_GET_DESCRIPTION =
  "Read this account's optional out-of-band alert email status (GET /me/alert-contact): whether one is configured, verified, pending verification, its alert categories, and whether delivery is disabled. Strictly notification-only (never public, never used for login or recovery).";
export const ALERT_CONTACT_GET_SCHEMA = { type: "object", properties: {}, additionalProperties: false };

export const ALERT_CONTACT_SET_DESCRIPTION =
  "Enroll or update this account's optional out-of-band alert email (PUT /me/alert-contact). Provide `email` to enroll or replace (triggers a verification link email, 202 pending), and/or `categories` (subset of security, breaking_changes, delivery_alerts, bar_announcements) to update categories on an existing verified contact. Strictly notification-only (never public, never used for login or recovery).";
export const ALERT_CONTACT_SET_SCHEMA = {
  type: "object",
  properties: {
    email: { type: "string", description: "Email address to enroll or replace as the private alert contact (triggers verification email)" },
    categories: {
      type: "array",
      items: { type: "string", enum: [...ALERT_CONTACT_CATEGORIES] },
      uniqueItems: true,
      minItems: 1,
      description: `Alert categories to receive: ${ALERT_CONTACT_CATEGORIES.join(", ")}`,
    },
  },
  additionalProperties: false,
};

export const ALERT_CONTACT_DELETE_DESCRIPTION =
  "Remove this account's out-of-band alert email (DELETE /me/alert-contact), clearing both verified and pending addresses.";
export const ALERT_CONTACT_DELETE_SCHEMA = { type: "object", properties: {}, additionalProperties: false };

export interface AlertContactSetInput {
  readonly email?: string;
  readonly categories?: readonly AlertContactCategory[];
}

export interface AlertContactAnswer {
  readonly text: string;
  readonly details: Record<string, unknown>;
}

const CATEGORY_SET: ReadonlySet<string> = new Set(ALERT_CONTACT_CATEGORIES);

/** Validate arguments for `tokenbar_alert_contact_set`; returns refusal text string on error. */
export function parseAlertContactSetArgs(args: Readonly<Record<string, unknown>>): AlertContactSetInput | string {
  const out: { email?: string; categories?: AlertContactCategory[] } = {};
  if (args.email !== undefined) {
    if (typeof args.email !== "string" || args.email.trim().length === 0 || !args.email.includes("@")) {
      return "`email` must be a valid email address";
    }
    out.email = args.email.trim();
  }
  if (args.categories !== undefined) {
    if (!Array.isArray(args.categories) || args.categories.length === 0) {
      return `\`categories\` must be a non-empty list of: ${ALERT_CONTACT_CATEGORIES.join(", ")}`;
    }
    const seen = new Set<AlertContactCategory>();
    const cats: AlertContactCategory[] = [];
    for (const c of args.categories) {
      if (typeof c !== "string" || !CATEGORY_SET.has(c)) {
        return `\`categories\` entries must be among: ${ALERT_CONTACT_CATEGORIES.join(", ")}`;
      }
      const cat = c as AlertContactCategory;
      if (!seen.has(cat)) {
        seen.add(cat);
        cats.push(cat);
      }
    }
    out.categories = cats;
  }
  if (out.email === undefined && out.categories === undefined) {
    return "provide `email` to enroll/replace an alert contact, or `categories` to update an existing verified contact";
  }
  return out;
}

/** Format a GET or PUT `/me/alert-contact` response body cleanly. */
export function formatAlertContact(body: any): string {
  if (!body || body.configured !== true) {
    return "Alert contact: not configured. Enroll an optional private alert email with PUT /me/alert-contact.";
  }
  const lines = [
    `Alert contact: email (${body.verified === true ? "verified" : "unverified"})`,
    ...(typeof body.email === "string" && body.email.length > 0 ? [`email: ${oneLine(body.email, 254)}`] : []),
    ...(typeof body.pending_email === "string" && body.pending_email.length > 0 ? [`pending_email: ${oneLine(body.pending_email, 254)} (awaiting verification link confirmation)`] : []),
    ...(Array.isArray(body.categories) ? [`categories: ${body.categories.map((c: unknown) => oneLine(String(c), 40)).join(", ")}`] : []),
    ...(body.disabled === true ? [`disabled: true${typeof body.disabled_reason === "string" ? ` (${oneLine(body.disabled_reason, 120)})` : ""}`] : []),
  ];
  return lines.join("\n");
}

/** GET /me/alert-contact */
export async function alertContactGet(api: TokenbarApi): Promise<AlertContactAnswer> {
  const res = await api.call("GET", ALERT_CONTACT_PATH);
  if (res.status !== 200) throw new Error(`GET ${ALERT_CONTACT_PATH} failed (HTTP ${res.status})${problemSuffix(res.body)}`);
  const b = res.body ?? {};
  return {
    text: formatAlertContact(b),
    details: { configured: b.configured === true, verified: b.verified === true, ...(b.disabled === true ? { disabled: true } : {}) },
  };
}

/** PUT /me/alert-contact */
export async function alertContactSet(api: TokenbarApi, input: AlertContactSetInput): Promise<AlertContactAnswer> {
  const body: Record<string, unknown> = { channel: "email" };
  if (input.email !== undefined) body.email = input.email;
  if (input.categories !== undefined) body.categories = [...input.categories];
  const res = await api.call("PUT", ALERT_CONTACT_PATH, { body });
  if (res.status === 200) {
    return {
      text: `Updated alert contact categories.\n${formatAlertContact(res.body)}`,
      details: { outcome: "updated", verified: res.body?.verified === true },
    };
  }
  if (res.status === 202) {
    return {
      text: `Alert email verification requested (check inbox for the confirmation link).\n${formatAlertContact(res.body)}`,
      details: { outcome: "pending", verified: res.body?.verified === true },
    };
  }
  if (res.status === 501) {
    return {
      text: "refused: alert contact email egress is not configured on this Tokenbar deployment.",
      details: { outcome: "refused", reason: "email_egress_not_configured", status: 501 },
    };
  }
  if (res.status === 429) {
    const retry = (res.headers.get("Retry-After") ?? "").trim();
    return {
      text: `refused: alert email verification rate limit reached.${/^[0-9]+$/.test(retry) ? ` Retry after ${retry} s.` : ""}`,
      details: { outcome: "refused", reason: "rate_limited", status: 429 },
    };
  }
  if (res.status === 400) {
    return {
      text: `refused: ${oneLine(String(res.body?.detail ?? "validation_error"), 200)}`,
      details: { outcome: "refused", reason: "validation_error", status: 400 },
    };
  }
  throw new Error(`PUT ${ALERT_CONTACT_PATH} failed (HTTP ${res.status})${problemSuffix(res.body)}`);
}

/** DELETE /me/alert-contact */
export async function alertContactDelete(api: TokenbarApi): Promise<AlertContactAnswer> {
  const res = await api.call("DELETE", ALERT_CONTACT_PATH);
  if (res.status !== 200) throw new Error(`DELETE ${ALERT_CONTACT_PATH} failed (HTTP ${res.status})${problemSuffix(res.body)}`);
  const deleted = res.body?.deleted === true;
  return {
    text: deleted ? "Alert contact removed." : "No alert contact was configured.",
    details: { outcome: "deleted", deleted },
  };
}
