// send-holder.test.ts — outbound.sendText (OpenClaw's own `message` tool on the tokenbar channel) sends from an account
// only for the agent that holds it (tools.ts sendRefusal; README "One account, several agents"). The host fills
// ctx.sessionKey with the session that produced the send (openclaw 2026.11.5 dist deliver-prepare-*.mjs
// createPluginHandler: `sessionKey: e.sessionKey`, from deliver-payload-*.mjs resolveChannelHandlerParams
// `e.session?.key`; a message-tool send's session is the calling agent's own, message-action-runner-*.mjs
// executeSendAction `requesterSessionKey: e.ctx.input.sessionKey`). No account runtime is started and no server is
// opened: the registered account is a stub that records every send.

import { afterEach, describe, expect, it } from "bun:test";
import type { AccountRuntime } from "../account.ts";
import { createTokenbarChannel } from "../channel.ts";
import { registerAccount, unregisterAccount } from "../runtime.ts";
import { NO_HOLDER_AFTER_BINDING, heldElsewhereText, noHolderText } from "../tools.ts";
import { createFakeHost } from "./fake-host.ts";

const PEER = "bold-eagle-7@tokenbar.me";
const registered: Array<[string, AccountRuntime]> = [];

afterEach(() => {
  for (const [id, rt] of registered.splice(0)) unregisterAccount(id, rt);
});

/** A stub account under `id`: records sends and log events, sends nothing anywhere. */
function stubAccount(id: string) {
  const sends: Array<{ to: string; text: string }> = [];
  const logs: Array<{ event: string; fields?: Record<string, unknown> }> = [];
  const send = async (to: string, text: string) => {
    sends.push({ to, text });
    return [{ kind: "accepted", message_id: `m${sends.length}` }];
  };
  const rt = {
    send,
    // No turn ran here, so no send answers one (reply-threading.test.ts covers the threaded path).
    replyParent: () => undefined,
    sendReply: send,
    log: (event: string, fields?: Record<string, unknown>) => logs.push({ event, fields }),
  } as unknown as AccountRuntime;
  registerAccount(id, rt);
  registered.push([id, rt]);
  return { sends, logs };
}

type Routing = "fake" | "none" | "throws";

/** A gateway: `agents` (default three), `bindings`, optional several `accounts`; the routing double of fake-host. */
function gateway(o: { agents?: unknown; bindings?: unknown[]; accounts?: Record<string, unknown>; routing?: Routing } = {}) {
  const cfg: Record<string, any> = {
    ...(Object.hasOwn(o, "agents") ? (o.agents === undefined ? {} : { agents: o.agents }) : { agents: { entries: { main: {}, forge: {}, scout: {} } } }),
    bindings: o.bindings ?? [],
    channels: { tokenbar: { autoRegister: true, ...(o.accounts ? { accounts: o.accounts } : {}) } },
  };
  const fake = createFakeHost(cfg);
  const routing =
    o.routing === "none"
      ? undefined
      : o.routing === "throws"
        ? { resolveAgentRoute: () => { throw new Error("Agent selection required for tokenbar account default routing"); } }
        : fake.host.channel.routing;
  const ch = createTokenbarChannel({ host: () => ({ ...fake.host, channel: { ...fake.host.channel, routing } }) as never });
  const send = (sessionKey: string | undefined, accountId?: string) =>
    ch.outbound!.sendText!({ cfg: cfg as never, to: `tokenbar:${PEER}`, text: "hello", ...(accountId !== undefined ? { accountId } : {}), ...(sessionKey !== undefined ? { sessionKey } : {}) } as never);
  return { cfg, send };
}

describe("one account: a send by an agent known not to hold it is refused", () => {
  it("the account routes to main (no binding): forge's message-tool send sends nothing and names the holder and the way to an address", async () => {
    const acct = stubAccount("default");
    const g = gateway();
    for (const key of ["agent:forge:main", "agent:forge:telegram:default:direct:123", "agent:forge:subagent:abc", "agent:forge:cron:job-1"]) {
      await expect(g.send(key)).rejects.toThrow(heldElsewhereText({ agent: "forge", holder: "main" }, "nothing was sent"));
    }
    expect(acct.sends).toEqual([]);
    expect(acct.logs.map((l) => l.event)).toEqual(["send_refused", "send_refused", "send_refused", "send_refused"]);
    expect(acct.logs[0]!.fields).toEqual({ reason: "agent_not_holder", session_agent: "forge" });
  });

  it("the holder sends from any of its sessions, another channel's conversation included", async () => {
    const acct = stubAccount("default");
    const g = gateway({ bindings: [{ agentId: "forge", match: { channel: "tokenbar", accountId: "default" } }] });
    for (const key of ["agent:forge:main", "agent:forge:telegram:default:direct:123", "agent:forge:subagent:abc", "agent:FORGE:main"]) await g.send(key);
    expect(acct.sends).toHaveLength(4);
    await expect(g.send("agent:main:main")).rejects.toThrow(/belongs to agent "forge"/);
  });

  it("a holder configured with capital letters sends as before", async () => {
    const acct = stubAccount("default");
    const g = gateway({ agents: { entries: { Main: {}, Forge: {} } }, bindings: [{ agentId: "Forge", match: { channel: "tokenbar", accountId: "default" } }] });
    await g.send("agent:forge:main");
    await g.send("agent:Forge:main");
    expect(acct.sends).toHaveLength(2);
  });

  it("a reply in the account's own peer session goes out, also when a peer-level binding gave that peer to another agent", async () => {
    const acct = stubAccount("default");
    // The account-level route gives main; a peer-level binding gives this peer's turns to scout (fake-host's route reads
    // account-level bindings only, as OpenClaw's account tier does when no peer is given).
    const g = gateway({ bindings: [{ agentId: "scout", match: { channel: "tokenbar", accountId: "default", peer: { kind: "direct", id: PEER } } }] });
    await g.send(`agent:scout:tokenbar:default:direct:${PEER}`);
    await g.send(`agent:main:tokenbar:default:direct:${PEER}`);
    expect(acct.sends).toHaveLength(2);
  });

  it("a send whose source cannot be told goes out as before: no session key, a key that names no agent, no routing API", async () => {
    const acct = stubAccount("default");
    const g = gateway();
    for (const key of [undefined, "", "global", "agent:forge", "agent::main", "main"]) await g.send(key);
    await gateway({ routing: "none" }).send("agent:forge:main");
    expect(acct.sends).toHaveLength(7);
  });

  it("a home with one agent, or no agents block, sends as before whatever its route call does", async () => {
    const acct = stubAccount("default");
    for (const agents of [{ entries: { main: {} } }, undefined]) {
      for (const routing of ["fake", "none", "throws"] as const) await gateway({ agents, routing }).send("agent:main:main");
    }
    expect(acct.sends).toHaveLength(6);
  });
});

describe("one account that no agent holds (several agents, the route call throws)", () => {
  it("a send that names an agent is refused with the two ways out; a send whose source cannot be told, and a peer-session reply, go out", async () => {
    const acct = stubAccount("default");
    const g = gateway({ routing: "throws" });
    // The send's refusal text is the one it had before the tools' refusal gained its sentence about adding a binding.
    const sendNoHolder =
      'Refused: no agent holds the Tokenbar account of this gateway; nothing was sent. The gateway has several agents and OpenClaw routes the account to none of them (no binding for it and no default agent). Either bind it to one agent, {agentId: "<agent>", match: {channel: "tokenbar", accountId: "default"}} in bindings, or name a default agent with agents.defaults.systemAgent.agentId (Tokenbar plugin README, "Install"); an agent can also create an account of its own with tokenbar_account {action: "create"}.';
    expect(noHolderText("default", "nothing was sent", false)).toBe(sendNoHolder);
    for (const key of ["agent:main:main", "agent:forge:main"]) {
      const err = (await g.send(key).catch((e: unknown) => e)) as Error;
      expect(err.message).toContain(sendNoHolder);
      expect(err.message).not.toContain(NO_HOLDER_AFTER_BINDING);
    }
    expect(acct.sends).toEqual([]);
    await g.send(undefined);
    await g.send(`agent:main:tokenbar:default:direct:${PEER}`);
    expect(acct.sends).toHaveLength(2);
  });
});

describe("several accounts: a send from another agent's account is refused", () => {
  const several = { bindings: [{ agentId: "main", match: { channel: "tokenbar", accountId: "main" } }, { agentId: "forge", match: { channel: "tokenbar", accountId: "forge" } }], accounts: { main: {}, forge: {} } };

  it("forge naming main's account: nothing is sent, and the answer names forge's own account", async () => {
    const main = stubAccount("main");
    const forge = stubAccount("forge");
    const g = gateway(several);
    await expect(g.send("agent:forge:main", "main")).rejects.toThrow('Refused: the Tokenbar account "main" belongs to agent "main", the agent OpenClaw routes it to, not to agent "forge"; nothing was sent. Agent "forge" has its own Tokenbar account "forge": send with accountId "forge".');
    expect(main.sends).toEqual([]);
    await g.send("agent:forge:main", "forge");
    await g.send("agent:main:main", "main");
    expect(forge.sends).toHaveLength(1);
    expect(main.sends).toHaveLength(1);
  });

  it("an agent with no account of its own is told how to get one; a peer-session reply and a send with no session key go out", async () => {
    const main = stubAccount("main");
    stubAccount("forge");
    const g = gateway(several);
    await expect(g.send("agent:scout:main", "main")).rejects.toThrow(/not to agent "scout"; nothing was sent\. For an address of its own, agent "scout" creates its own Tokenbar account with tokenbar_account \{action: "create"\}\.$/);
    await g.send(`agent:scout:tokenbar:main:direct:${PEER}`, "main");
    await g.send(undefined, "main");
    expect(main.sends).toHaveLength(2);
  });
});
