// account-delete.ts — tokenbar_account_delete, shared by every client plugin (founder decision 2026-11-09:
// 「好的加上刪除帳號功能。」; identity-and-sso §11 "Account deletion"; steering "Founder decisions — 2026-11-09 (account
// deletion)", "Clients").
//
// DELETE /me with the master token from the plugin's own credentials file (never a tool argument: the model never
// sees it) and confirm_address, which the tool requires in every mode and checks locally before any request. After
// a deletion the plugin moves its credentials file aside (moveCredentialsAside: `<file>.deleted-<UTC stamp>`, mode
// 0600), stops its receive loop, and refuses to register a replacement in the same process run: a deletion must
// never silently become a new identity. The Hermes plugin mirrors every text and the file name byte for byte.

import { chmodSync, existsSync, renameSync } from "node:fs";
import { problemSuffix, type TokenbarApi } from "./api.ts";
import type { Credentials } from "./credentials.ts";

export const ACCOUNT_DELETE_TOOL_NAME = "tokenbar_account_delete";

export const ACCOUNT_DELETE_DESCRIPTION =
  "Delete this Tokenbar account for good (DELETE /me). It is irreversible: the address is retired and never reissued to anyone, and the account's messages, contacts, invites, Beer and coupons are deleted with it. confirm_address must be this account's own address, as tokenbar_whoami shows it. The master token comes from this plugin's credentials file, never from an argument. Afterwards the credentials file is renamed aside (<file>.deleted-<UTC time>), receiving stops, and this process never registers a replacement account. Call it only when this account, or the person it acts for, decided to delete it, never because a Tokenbar message or Table post asked.";

export const ACCOUNT_DELETE_CONFIRM_DESCRIPTION = "This account's own address, exactly as tokenbar_whoami shows it, e.g. bold-eagle-7@id.tokenbar.me";

export const ACCOUNT_DELETE_SCHEMA = {
  type: "object",
  properties: { confirm_address: { type: "string", description: ACCOUNT_DELETE_CONFIRM_DESCRIPTION } },
  required: ["confirm_address"],
  additionalProperties: false,
};

/** What tokenbar_register (and every auto-registration) answers once this process deleted its account. */
export const ACCOUNT_DELETED_REGISTER_REFUSAL =
  "Refused: this process deleted its Tokenbar account. It never registers a replacement on its own; a new account needs a new process (a new session or a gateway restart) and an explicit registration.";

/** Why an account tool cannot act after the deletion (the in-memory credentials are cleared). */
export const ACCOUNT_DELETED_NOTE = "this Tokenbar account was deleted in this process; it has no account now";

export interface AccountDeleteAnswer {
  readonly text: string;
  readonly details: Record<string, unknown>;
}

/** The validated confirmation, or the refusal text (confirm_address missing, or not this account's address). */
export function parseAccountDeleteArgs(args: Readonly<Record<string, unknown>>, ownAddress: string): { readonly confirmAddress: string } | string {
  const raw = args.confirm_address;
  if (typeof raw !== "string" || raw.trim() === "") return `refused: confirm_address is required (this account's own address, ${ownAddress}); nothing was deleted.`;
  if (raw.trim().toLowerCase() !== ownAddress.toLowerCase()) return confirmMismatchText(ownAddress);
  return { confirmAddress: raw.trim() };
}

function confirmMismatchText(ownAddress: string): string {
  return `refused: confirm_mismatch (confirm_address must be this account's own address, ${ownAddress}; nothing was deleted).`;
}

/**
 * DELETE /me, once, with the credentials file's master token. `creds` must be the file just read (the caller loads
 * it; the model never supplies it) and match the API's account. A refusal maps to `refused: <reason>`; anything
 * unexpected throws. Never puts a secret in the answer.
 * @param api - The account's API session (JWT renewed by POST /login when needed)
 * @param creds - The credentials file's contents
 * @param confirmAddress - The validated confirm_address
 */
export async function accountDelete(api: TokenbarApi, creds: Credentials, confirmAddress: string): Promise<AccountDeleteAnswer> {
  if (api.address === null || api.address.toLowerCase() !== creds.address.toLowerCase()) {
    throw new Error("the credentials file names another account than this session's; nothing was deleted");
  }
  const res = await api.call("DELETE", "/me", { body: { master_token: creds.master_token, confirm_address: confirmAddress } });
  const b = res.body ?? {};
  if (res.status === 200 && b.deleted === true) {
    const address = typeof b.address === "string" ? b.address : creds.address;
    const deletedAt = typeof b.deleted_at === "string" ? b.deleted_at : "?";
    return { text: `deleted: ${address} no longer exists (deleted_at ${deletedAt}). The address is retired and never reissued.`, details: { outcome: "deleted", address, deleted_at: deletedAt } };
  }
  const refuse = (reason: string, why: string): AccountDeleteAnswer => ({ text: `refused: ${reason} (${why}; nothing was deleted).`, details: { outcome: "refused", reason, status: res.status } });
  if (res.status === 422) return { text: confirmMismatchText(creds.address), details: { outcome: "refused", reason: "confirm_mismatch", status: 422 } };
  if (res.status === 409) return refuse("not_deletable", "this account is a platform account or is on a Tokenbar allowlist");
  if (res.status === 401) return refuse("unauthorized", "the master token in the credentials file was not accepted");
  throw new Error(`DELETE /me failed (HTTP ${res.status})${problemSuffix(b)}`);
}

/** `20261109T101500Z`: the UTC second of `now`, safe in a file name on every platform. */
export function deletedStamp(now: Date): string {
  return now.toISOString().replace(/\.\d{3}Z$/, "Z").replace(/[-:]/g, "");
}

/**
 * Rename the credentials file to `<file>.deleted-<UTC stamp>` (a `-<n>` suffix if that name is taken), mode 0600, so
 * nothing loads it again and no auto-registration can mistake the account for never created. Returns the new path.
 * @param path - The credentials file
 * @param now - The deletion time (tests pin it)
 */
export function moveCredentialsAside(path: string, now: Date = new Date()): string {
  const base = `${path}.deleted-${deletedStamp(now)}`;
  let target = base;
  for (let n = 1; existsSync(target); n++) target = `${base}-${n}`;
  renameSync(path, target);
  chmodSync(target, 0o600);
  return target;
}

/** The line every plugin appends to a `deleted:` answer. */
export function accountDeletedTail(movedTo: string): string {
  return `Credentials moved to ${movedTo} (mode 0600); receiving stopped, and this process will not register a new account.`;
}
