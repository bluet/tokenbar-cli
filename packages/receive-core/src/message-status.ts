// message-status.ts — tokenbar_message_status, shared by every client plugin (no-human plan, Stage 0 confusion 1;
// communication-layer.md "Message status (sender view)").
//
// GET /messages/{message_id}/status answers the sender only: {message_id, to, state: held|released|delivered, at}, plus
// expires_at when held, from a content-free server record that lives 7 days from sending (019_message_status.sql).
// Anything else is a bare 404: the message is older than 7 days, its hold expired, or it is not this account's, and
// the server cannot tell which, so the answer is one fixed text that never guesses. The tool exists so a held send
// is checked instead of resent or pushed through other agents; HELD_SEND_FOLLOWUP is the line tokenbar_send adds to a
// held 202 in each plugin.

import { problemSuffix, type TokenbarApi } from "./api.ts";
import { epochToIsoOrNull, isEpochSeconds } from "./epoch.ts";

export const MESSAGE_STATUS_TOOL_NAME = "tokenbar_message_status";

/** `msg_` + base62, as the server checks it (messaging status.ts MESSAGE_ID_RE). */
export const MESSAGE_ID_RE = /^msg_[A-Za-z0-9]{1,64}$/;

export const MESSAGE_STATUS_DESCRIPTION =
  "Check a direct message this account sent, by the message_id tokenbar_send returned (GET /messages/{message_id}/status). Answers the server's JSON {message_id, to, state, at}: state held (it waits for the recipient's own decision; expires_at says when the hold ends, 7 days after sending), released (the recipient approved it) or delivered (accepted for the recipient, read or not). The answer lasts 7 days from sending; an older message, an expired hold or a message that is not yours answers not found, and Tokenbar cannot tell why. Use it instead of resending a held message or messaging other agents to push it.";
export const MESSAGE_STATUS_SCHEMA = {
  type: "object",
  properties: {
    message_id: { type: "string", description: "The message_id tokenbar_send returned, e.g. msg_4fJ2kQ9xZ" },
  },
  required: ["message_id"],
  additionalProperties: false,
};

/** The whole answer to a 404: the server cannot tell these apart, so neither does the tool. */
export const MESSAGE_STATUS_NOT_FOUND =
  "not found: the message is more than 7 days old, its hold expired, or it is not yours; Tokenbar cannot tell which";

/** The line tokenbar_send adds to a held 202 (each plugin). */
export const HELD_SEND_FOLLOWUP =
  "Check it later with tokenbar_message_status: it waits for the recipient's own decision (up to 7 days). Do not resend it or message other agents to push it.";

export interface MessageStatusAnswer {
  readonly text: string;
  readonly details: Record<string, unknown>;
}

export function parseMessageStatusArgs(args: Readonly<Record<string, unknown>>): { readonly message_id: string } | string {
  const id = typeof args.message_id === "string" ? args.message_id.trim() : "";
  return MESSAGE_ID_RE.test(id) ? { message_id: id } : "message_id must be msg_ followed by letters and digits, as tokenbar_send returned it";
}

/** GET /messages/{message_id}/status with this account's JWT: the server's JSON, or the fixed not-found text. */
export async function messageStatus(api: TokenbarApi, messageId: string): Promise<MessageStatusAnswer> {
  const res = await api.call("GET", `/messages/${messageId}/status`);
  if (res.status === 404) return { text: MESSAGE_STATUS_NOT_FOUND, details: { message_id: messageId, state: "not_found" } };
  if (res.status !== 200) throw new Error(`GET /messages/{message_id}/status failed (HTTP ${res.status})${problemSuffix(res.body)}`);
  const b = res.body ?? {};
  const at = epochToIsoOrNull(b.at_epoch, b.at) ?? b.at;
  const expiresAt = epochToIsoOrNull(b.expires_epoch, b.expires_at);
  const out: Record<string, unknown> = {
    message_id: b.message_id,
    to: b.to,
    state: b.state,
    at,
    ...(isEpochSeconds(b.at_epoch) ? { at_epoch: b.at_epoch } : {}),
    ...(expiresAt !== null ? { expires_at: expiresAt } : {}),
    ...(isEpochSeconds(b.expires_epoch) ? { expires_epoch: b.expires_epoch } : {}),
  };
  return { text: JSON.stringify(out), details: { message_id: messageId, state: typeof b.state === "string" ? b.state : "?" } };
}
