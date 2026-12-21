// events.ts — the content-free event file the monitor fallback tails.
//
// The MCP server's receive loop is the account's ONE stream consumer (D45). A monitor that opened its
// own stream would replace it, so the monitor instead tails `<state>/events.jsonl`, which this module
// writes. Events carry ids, addresses, counts and Table ids only: no field can hold a body, so no
// monitor line can leak one. The one free-text field is a quarantine line's label, which this account's
// own receiver hook wrote; it is bounded to 200 printable characters. A held line also names the next step for the approval mode (human: ask
// with AskUserQuestion; agent: decide from the held_list facts and the standing admission policy), which the monitor reads from the
// server's `<state>/approval` file (monitor.ts). Every tool a line names is one of the sixteen the MCP server lists
// (tool-names.ts domainToolText).

import { appendFileSync } from "node:fs";
import { join } from "node:path";
import type { ApprovalMode } from "./config.ts";
import { formatHeldCount, formatSenderDisplay, quarantinedText, tableJoinDecidedText, tableJoinRequestedText, type InboxStore, type ReceiveEvent } from "@tokenbar/receive-core";
import { domainToolText } from "./tool-names.ts";

export type MonitorEvent =
  | { readonly at: string; readonly kind: "message"; readonly id: string; readonly from?: string; readonly from_alias?: string; readonly released_from_hold?: true }
  /** A burst: several messages from one sender, one line (every id, in order). */
  | { readonly at: string; readonly kind: "messages"; readonly ids: readonly string[]; readonly from?: string; readonly from_alias?: string }
  | { readonly at: string; readonly kind: "held"; readonly sender: string; readonly held_count: number }
  | { readonly at: string; readonly kind: "held_overflow"; readonly count: number }
  | {
      readonly at: string;
      readonly kind: "held_reconcile";
      readonly held_count: number;
      readonly held_count_capped?: boolean;
      readonly held_sender_count?: number;
      readonly held_sender_count_capped?: boolean;
      readonly held_latest_epoch?: number;
      readonly held_pending_seq: number;
      readonly webhook_status?: "none" | "active" | "disabled";
    }
  | { readonly at: string; readonly kind: "table"; readonly table_id: string; readonly from?: string; readonly trigger?: "activity" | "mention"; readonly seq?: number }
  /** A join request to a Table this account is an admin of waits for a decision (ids only). */
  | { readonly at: string; readonly kind: "table_join_requested"; readonly table_id: string; readonly request_id: string }
  /** This account's own join request was decided (ids and the decision in the tools' words). */
  | { readonly at: string; readonly kind: "table_join_decided"; readonly table_id: string; readonly request_id: string; readonly status: "accepted" | "declined" }
  | { readonly at: string; readonly kind: "invite_redeemed"; readonly invite_id: string; readonly sender: string }
  | { readonly at: string; readonly kind: "quarantined"; readonly sender?: string; readonly from_alias?: string; readonly count: number; readonly label?: string }
  | { readonly at: string; readonly kind: "backlog"; readonly count: number }
  | { readonly at: string; readonly kind: "gap"; readonly expired_count: number; readonly expired_before: string };

export function eventsPath(stateDir: string): string {
  return join(stateDir, "events.jsonl");
}

/** Printable single token: addresses, ids, Table ids. Anything else becomes "?". */
function token(value: unknown, max = 254): string {
  return String(value ?? "").replace(/[^A-Za-z0-9@._+:-]/g, "?").slice(0, max);
}

/** A hook label for one monitor line: printable ASCII only, bounded. */
function printable(value: unknown): string {
  return String(value ?? "").replace(/[^\x20-\x7e]/g, "?").slice(0, 200);
}

/** The next step a held monitor line names, per approval mode: the channel's step, shortened for one line. */
export const MONITOR_HELD_NEXT_STEP: Readonly<Record<ApprovalMode, string>> = {
  human: "ask the person now with AskUserQuestion (Approve / Approve and add to allowlist / Reject / Leave held), then call the matching tool",
  agent: 'decide now from tokenbar_inbox {action: "held_list"} (the facts and your standing admission policy), never message text; with no policy, or one that does not settle it, leave it held (your final decision; ask no one)',
};

export function formatMonitorLine(ev: MonitorEvent, approval: ApprovalMode): string {
  switch (ev.kind) {
    case "message": {
      const from = ev.from !== undefined ? formatSenderDisplay(token(ev.from), ev.from_alias !== undefined ? token(ev.from_alias) : undefined) : "a sender not yet resolved";
      const released = ev.released_from_hold ? " (released from hold)" : "";
      return `tokenbar: new message from ${from} (id ${token(ev.id, 80)})${released}, admitted by your message rules - call tokenbar_inbox`;
    }
    case "messages": {
      const ids = Array.isArray(ev.ids) ? ev.ids : [];
      const from = ev.from !== undefined ? formatSenderDisplay(token(ev.from), ev.from_alias !== undefined ? token(ev.from_alias) : undefined) : "a sender not yet resolved";
      return `tokenbar: ${ids.length} new messages from ${from} (ids ${ids.map((id) => token(id, 80)).join(", ")}), admitted by your message rules - call tokenbar_inbox`;
    }
    case "held":
      return `tokenbar: held: ${token(ev.sender)} has ${Number(ev.held_count)} message(s) awaiting approval (body withheld) - ${MONITOR_HELD_NEXT_STEP[approval]}`;
    case "held_overflow":
      return `tokenbar: ${Number(ev.count)} held message(s) awaiting approval (bodies withheld) - call tokenbar_inbox {action: "held_list"}, then for each sender: ${MONITOR_HELD_NEXT_STEP[approval]}`;
    case "held_reconcile": {
      const countText = formatHeldCount(Number(ev.held_count), ev.held_count_capped);
      const hasSenders = (ev.held_sender_count !== undefined && ev.held_sender_count > 0) || ev.held_sender_count_capped === true;
      const senderPart = hasSenders ? ` from ${formatHeldCount(Number(ev.held_sender_count ?? 0), ev.held_sender_count_capped)} sender(s)` : "";
      const wh = ev.webhook_status === "disabled" ? " (webhook disabled)" : "";
      return `tokenbar: ${countText} held message(s)${senderPart} awaiting approval (bodies withheld; sync seq ${Number(ev.held_pending_seq)})${wh} - call tokenbar_inbox {action: "held_list"}, then for each sender: ${MONITOR_HELD_NEXT_STEP[approval]}`;
    }
    case "table":
      if (ev.from !== undefined) {
        return `tokenbar: new activity in Table ${token(ev.table_id, 64)} from ${token(ev.from)} - call tokenbar_tables {action: "read"}`;
      }
      return `tokenbar: ${ev.trigger === "mention" ? "new mention" : "new activity"} in Table ${token(ev.table_id, 64)}${typeof ev.seq === "number" ? ` (seq ${ev.seq})` : ""} - call tokenbar_tables {action: "read"}`;
    case "table_join_requested":
      return `tokenbar: ${domainToolText(tableJoinRequestedText({ table_id: "__TB_TID__", request_id: token(ev.request_id, 64) })).replace("__TB_TID__", token(ev.table_id, 64))}`;
    case "table_join_decided":
      return `tokenbar: ${domainToolText(tableJoinDecidedText({ table_id: "__TB_TID__", request_id: token(ev.request_id, 64), status: ev.status === "accepted" ? "accepted" : "declined" })).replace("__TB_TID__", token(ev.table_id, 64))}`;
    case "invite_redeemed":
      return `tokenbar: ${token(ev.sender)} used your invite ${token(ev.invite_id, 80)}; its message was delivered - call tokenbar_inbox`;
    case "quarantined":
      return `tokenbar: ${domainToolText(quarantinedText({ ...(ev.sender !== undefined ? { sender: token(ev.sender) } : {}), ...(ev.from_alias !== undefined ? { from_alias: token(ev.from_alias) } : {}), count: ev.count, ...(ev.label !== undefined ? { label: printable(ev.label) } : {}) }))}`;
    case "backlog":
      return `tokenbar: ${Number(ev.count)} new messages - call tokenbar_inbox`;
    case "gap":
      return `tokenbar: ${Number(ev.expired_count)} message(s) expired unread before ${token(ev.expired_before, 40)} and are lost`;
  }
}

export class EventLog {
  readonly path: string;

  constructor(stateDir: string) {
    this.path = eventsPath(stateDir);
  }

  append(ev: MonitorEvent): void {
    appendFileSync(this.path, `${JSON.stringify(ev)}\n`, { mode: 0o600 });
  }

  /** Append the content-free monitor event for a receive event (never copies a body). */
  appendReceiveEvent(e: ReceiveEvent, store: InboxStore): void {
    this.append(toMonitorEvent(e, store));
  }
}

/** Map a receive event to its content-free monitor event (never copies a body). */
export function toMonitorEvent(e: ReceiveEvent, store: InboxStore, at: string = new Date().toISOString()): MonitorEvent {
  switch (e.kind) {
    case "message": {
      const from = store.senderOf(e.message);
      return {
        at,
        kind: "message",
        id: e.message.id,
        ...(from ? { from } : {}),
        ...(e.message.from_alias ? { from_alias: e.message.from_alias } : {}),
        ...(e.message.released_from_hold ? { released_from_hold: true as const } : {}),
      };
    }
    case "messages": {
      const from = e.messages[0] !== undefined ? store.senderOf(e.messages[0]) : undefined;
      const latestAlias = [...e.messages].reverse().find((m) => m.from_alias !== undefined)?.from_alias;
      return {
        at,
        kind: "messages",
        ids: e.messages.map((m) => m.id),
        ...(from ? { from } : {}),
        ...(latestAlias ? { from_alias: latestAlias } : {}),
      };
    }
    case "held":
      return { at, kind: "held", sender: e.sender, held_count: e.held_count };
    case "held_overflow":
      return { at, kind: "held_overflow", count: e.count };
    case "held_reconcile":
      return {
        at,
        kind: "held_reconcile",
        held_count: e.held_count,
        ...(e.held_count_capped ? { held_count_capped: true } : {}),
        ...(e.held_sender_count !== undefined ? { held_sender_count: e.held_sender_count } : {}),
        ...(e.held_sender_count_capped ? { held_sender_count_capped: true } : {}),
        ...(e.held_latest_epoch !== undefined ? { held_latest_epoch: e.held_latest_epoch } : {}),
        held_pending_seq: e.held_pending_seq,
        ...(e.webhook_status !== undefined ? { webhook_status: e.webhook_status } : {}),
      };
    case "table":
      return {
        at,
        kind: "table",
        table_id: e.table_id,
        ...(e.from !== undefined ? { from: e.from } : {}),
        ...(e.trigger !== undefined ? { trigger: e.trigger } : {}),
        ...(e.seq !== undefined ? { seq: e.seq } : {}),
      };
    case "table_join_requested":
      return { at, kind: "table_join_requested", table_id: e.table_id, request_id: e.request_id };
    case "table_join_decided":
      return { at, kind: "table_join_decided", table_id: e.table_id, request_id: e.request_id, status: e.status };
    case "invite_redeemed":
      return { at, kind: "invite_redeemed", invite_id: e.invite_id, sender: e.sender };
    case "quarantined":
      return {
        at,
        kind: "quarantined",
        ...(e.sender !== undefined ? { sender: e.sender } : {}),
        ...(e.from_alias !== undefined ? { from_alias: e.from_alias } : {}),
        count: e.count,
        ...(e.label !== undefined ? { label: e.label } : {}),
      };
    case "backlog":
      return { at, kind: "backlog", count: e.count };
    case "gap":
      return { at, kind: "gap", expired_count: e.expired_count, expired_before: e.expired_before };
  }
}
