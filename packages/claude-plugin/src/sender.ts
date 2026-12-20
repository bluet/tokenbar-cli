// sender.ts — the sender fallback for an older server whose WS frames carry only `from_id` (receiver.ts header).
// Shared by the MCP server (plugin.ts) and the session-CLI waker (wake.ts), which pass it to ReceiveCore as
// `resolveSender`.

import { isAddress, type InboxStore, type ReceiveCore, type StoredMessage, type TokenbarApi } from "@tokenbar/receive-core";

/**
 * One inbox read (it acknowledges what it returns): remembers the frame's sender address and admits any other
 * row the read returned, pushed like a stream message.
 */
export function pullSenderResolver(api: TokenbarApi, account: () => { readonly store: InboxStore; readonly core: ReceiveCore }) {
  return async (m: StoredMessage): Promise<void> => {
    const { store, core } = account();
    const res = await api.pollMessages({ afterSeq: "acked", since: m.posted_at, limit: 1 });
    if (res.status !== 200) throw new Error(`GET /messages answered ${res.status}`);
    const extraAckIds: string[] = [];
    for (const item of (res.body?.messages ?? []) as any[]) {
      if (typeof item?.id !== "string" || !isAddress(item.from)) continue;
      if (item.id === m.id && m.from_id !== undefined) {
        store.recordSender(m.from_id, item.from);
      } else if (item.oversized_message !== true) {
        await core.admitPulled(item, { push: true });
        if (store.has(item.id)) extraAckIds.push(item.id);
      }
    }
    if (extraAckIds.length > 0) await api.ackMessages({ messageIds: extraAckIds });
  };
}
