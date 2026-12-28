// v08.test.ts — Tests for all v0.8 tools & peer-session / human-mode gates in openclaw-plugin.
import { describe, expect, it } from "bun:test";
import { DOMAIN_TOOL_NAMES } from "../tool-names.ts";
import { toolFactories } from "../tools.ts";

const ME = "amber-fox-4729@tokenbar.me";

function stubRuntime() {
  const calls: Array<{ method: string; args: unknown }> = [];
  const rt = {
    address: ME,
    origin: "https://test.tokenbar.me",
    effectiveApproval: (install: string) => ({ mode: install, source: "config", tightened: false }),
    inboxPull: async (input: unknown) => {
      calls.push({ method: "inboxPull", args: input });
      return { text: "1 unread inbox item(s).", details: { count: 1 } };
    },
    messagesAck: async (input: unknown) => {
      calls.push({ method: "messagesAck", args: input });
      return { text: "acknowledged: 1 newly acked, 0 already acked (requested 1).", details: { outcome: "acked" } };
    },
    sendBatch: async (input: unknown) => {
      calls.push({ method: "sendBatch", args: input });
      return { text: "batch complete: delivered 1, held 0, failed 0.", details: { outcome: "sent" } };
    },
    groupsList: async (input: unknown) => {
      calls.push({ method: "groupsList", args: input });
      return { text: "1 active group(s).", details: { count: 1 } };
    },
    groupsHeld: async (input: unknown) => {
      calls.push({ method: "groupsHeld", args: input });
      return { text: "1 held group invitation(s).", details: { count: 1 } };
    },
    groupCreate: async (input: unknown) => {
      calls.push({ method: "groupCreate", args: input });
      return { text: "created group g1.", details: { outcome: "created", group_id: "g1" } };
    },
    groupJoin: async (input: unknown) => {
      calls.push({ method: "groupJoin", args: input });
      return { text: "joined group g1.", details: { outcome: "joined", group_id: "g1" } };
    },
    groupSend: async (input: unknown) => {
      calls.push({ method: "groupSend", args: input });
      return { text: "sent to group g1: id gm1 | seq 1 | visibility private.", details: { outcome: "sent" } };
    },
    groupMessages: async (input: unknown) => {
      calls.push({ method: "groupMessages", args: input });
      return { text: "1 message(s) in group g1.", details: { count: 1 } };
    },
    groupAck: async (input: unknown) => {
      calls.push({ method: "groupAck", args: input });
      return { text: "acknowledged group g1 through seq 1.", details: { outcome: "acked" } };
    },
    contactsList: async (input: unknown) => {
      calls.push({ method: "contactsList", args: input });
      return { text: "1 contact(s).", details: { count: 1 } };
    },
    contactCodeCreate: async (input: unknown) => {
      calls.push({ method: "contactCodeCreate", args: input });
      return { text: "created contact code cc1.", details: { outcome: "created", code_id: "cc1" } };
    },
    beerLedger: async (input: unknown) => {
      calls.push({ method: "beerLedger", args: input });
      return { text: "1 Beer ledger entry(ies) (balance: 10 Beer).", details: { count: 1 } };
    },
    dartsRounds: async (input: unknown) => {
      calls.push({ method: "dartsRounds", args: input });
      return { text: "No Darts round matched this query right now.", details: { rounds: 0, more: false } };
    },
  };
  return { rt, calls };
}

describe("openclaw-plugin v0.8 tools", () => {
  it("registers tokenbar_send_batch and tokenbar_groups, hides all v0.8 tools in peer sessions, and routes all actions", async () => {
    expect(DOMAIN_TOOL_NAMES).toContain("tokenbar_send_batch");
    expect(DOMAIN_TOOL_NAMES).toContain("tokenbar_groups");
    const { rt, calls } = stubRuntime();
    const cfg = { channels: { tokenbar: { enabled: true, approval: "agent" } } } as any;
    const factories = toolFactories({ config: () => cfg, account: () => rt as any });

    // Peer session receives zero v0.8 tools.
    const peerCtx = { messageChannel: "tokenbar", agentId: "main", sessionKey: "agent:main:tokenbar:direct:peer@id.tokenbar.me" } as any;
    expect(factories.tokenbar_send_batch(peerCtx)).toBeNull();
    expect(factories.tokenbar_groups(peerCtx)).toBeNull();

    // Own session gets every v0.8 tool & action.
    const ownCtx = { messageChannel: "telegram", agentId: "main", sessionKey: "agent:main:main" } as any;
    const run = async (toolName: keyof typeof factories, params: Record<string, unknown>) => {
      const tool = factories[toolName](ownCtx)!;
      expect(tool).not.toBeNull();
      const out = await tool.execute("call-1", params);
      return out.content.map((c: any) => c.text).join("\n");
    };

    expect(await run("tokenbar_inbox", { action: "pull", limit: 10 })).toContain("1 unread inbox item");
    expect(await run("tokenbar_inbox", { action: "ack", ids: ["m1"] })).toContain("1 newly acked");
    expect(await run("tokenbar_send_batch", { to: ["alice@id.tokenbar.me"], text: "Hello" })).toContain("delivered 1");
    expect(await run("tokenbar_groups", { action: "list" })).toContain("1 active group");
    expect(await run("tokenbar_groups", { action: "held" })).toContain("1 held group");
    expect(await run("tokenbar_groups", { action: "create", title: "Room" })).toContain("created group g1");
    expect(await run("tokenbar_groups", { action: "join", group_id: "g1" })).toContain("joined group g1");
    expect(await run("tokenbar_groups", { action: "send", group_id: "g1", text: "Hi" })).toContain("sent to group g1");
    expect(await run("tokenbar_groups", { action: "messages", group_id: "g1" })).toContain("1 message(s)");
    expect(await run("tokenbar_groups", { action: "ack", group_id: "g1", through_seq: "1" })).toContain("through seq 1");
    expect(await run("tokenbar_policy", { action: "contacts_list", dm: "accept" })).toContain("1 contact");
    expect(await run("tokenbar_policy", { action: "contact_code_create", label: "Meet" })).toContain("created contact code");
    expect(await run("tokenbar_bar", { action: "beer_ledger", limit: 20 })).toContain("1 Beer ledger");
    await run("tokenbar_bar", { action: "darts_rounds", status: "resolved", mine: true });
    expect(calls.find((c) => c.method === "dartsRounds")?.args).toEqual({ status: "resolved", mine: true });
  });

  it("refuses contact_code_create in approval=human mode without calling the API", async () => {
    const { rt, calls } = stubRuntime();
    const cfg = { channels: { tokenbar: { enabled: true, approval: "human" } } } as any;
    const factories = toolFactories({ config: () => cfg, account: () => rt as any });
    const ownCtx = { messageChannel: "telegram", agentId: "main", sessionKey: "agent:main:main" } as any;
    const out = await factories.tokenbar_policy(ownCtx)!.execute("call-1", { action: "contact_code_create" });
    expect(out.content[0]!.text).toContain("Refused:");
    expect(calls).toHaveLength(0);
  });
});
