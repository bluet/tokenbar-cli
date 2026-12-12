// unbound-account.test.ts — an account that no binding routes, with several Tokenbar accounts configured, is held by no
// agent (build brief autoacct, A6). `openclaw agents delete <id>` removes the agent's bindings and leaves its channel
// account (OpenClaw docs/cli/agents.md); OpenClaw's route then answers its default agent with `matchedBy: "default"`
// (dist resolve-route-*.mjs). Each of the three places that ask for an account's route reads it through one helper
// (config.ts resolveAccountRoute), which throws there, so each does what it does when the route call throws. With one
// account the default route names its holder; a route answer with no `matchedBy` is taken as it is. No server, no port.

import { describe, expect, it } from "bun:test";
import { lineRoute } from "../account.ts";
import { resolveAccountRoute, unboundAccountText } from "../config.ts";
import { handOff } from "../handoff.ts";
import { accountCreateOffered, routeAgentOf, sendRefusal, toolAccount, type ToolDeps } from "../tools.ts";
import { createFakeHost } from "./fake-host.ts";

/** default held by main, forge by forge; scout's agent was deleted, so its binding is gone and its entry stays. */
const cfg = () => ({
  agents: { entries: { main: {}, forge: {} } },
  channels: { tokenbar: { autoRegister: true, accounts: { default: {}, forge: {}, scout: {} } } },
  bindings: [
    { agentId: "main", match: { channel: "tokenbar", accountId: "default" } },
    { agentId: "forge", match: { channel: "tokenbar", accountId: "forge" } },
  ],
});
const ctxOf = (agentId: string) => ({ agentId, sessionKey: `agent:${agentId}:main`, messageChannel: "webchat" }) as never;

describe("an account only the default route reaches is held by no agent (A6)", () => {
  it("the fake host answers such a route with matchedBy default, as OpenClaw does", () => {
    const f = createFakeHost(cfg());
    expect(f.host.channel.routing.resolveAgentRoute({ cfg: f.cfg as never, channel: "tokenbar", accountId: "scout" })).toMatchObject({ agentId: "main", matchedBy: "default" });
  });

  it("the helper throws for it, with the way out, and passes every bound route", () => {
    const f = createFakeHost(cfg());
    const r = f.host.channel.routing;
    expect(() => resolveAccountRoute(r, { cfg: f.cfg as never, channel: "tokenbar", accountId: "scout" })).toThrow(unboundAccountText("scout"));
    expect(resolveAccountRoute(r, { cfg: f.cfg as never, channel: "tokenbar", accountId: "forge" }).agentId).toBe("forge");
    expect(unboundAccountText("scout")).toBe(
      'Tokenbar account "scout" has no binding, and with several Tokenbar accounts configured an account that only OpenClaw\'s default route reaches belongs to no agent: bind it to an agent, or remove its entry and delete the account (Tokenbar plugin README, "Remove").',
    );
  });

  it("tools (routeAgentOf): the default agent keeps its own account and every tool; no agent holds the other", () => {
    const f = createFakeHost(cfg());
    const deps: ToolDeps = { config: () => f.cfg as never, agentOf: routeAgentOf(() => f.host.channel.routing) };
    expect(deps.agentOf!(f.cfg as never, "scout")).toBeNull();
    expect(toolAccount(deps, ctxOf("main"))).toEqual({ ok: true, accountId: "default", several: true });
    expect(toolAccount(deps, ctxOf("forge"))).toEqual({ ok: true, accountId: "forge", several: true });
    expect(accountCreateOffered(deps, ctxOf("main"))).toBe(false);
    // A send on it is treated as when the route call throws: no holder is known, so it goes out as before.
    expect(sendRefusal(deps, f.cfg as never, "scout", "agent:main:main")).toBeUndefined();
  });

  it("a peer's message to it (handoff.ts resolveTurn): the hand-off rejects, as on a route call that throws, and no turn runs", async () => {
    const f = createFakeHost(cfg());
    const input = { host: f.host, cfg: f.cfg as never, accountId: "scout", self: "quiet-mole-5542@tokenbar.me", message: { id: "msg_1", posted_at: new Date().toISOString() }, sender: "bold-eagle-7@tokenbar.me", text: "hi", deliver: async () => undefined, log: () => undefined };
    await expect(handOff(input as never)).rejects.toThrow(unboundAccountText("scout"));
    expect(f.runs).toHaveLength(0);
    const bound = await handOff({ ...input, accountId: "forge" } as never);
    expect(bound).toEqual({ outcome: "accepted" });
    expect(f.runs[0]!.plan.route.agentId).toBe("forge");
  });

  it("a platform line for it (account.ts lineRoute, used by #lineTarget): throws, as on a route call that throws", () => {
    const f = createFakeHost(cfg());
    expect(() => lineRoute(f.host.channel.routing, f.cfg as never, "scout")).toThrow(unboundAccountText("scout"));
    expect(lineRoute(f.host.channel.routing, f.cfg as never, "default")).toEqual({ agentId: "main", sessionKey: "agent:main:main" });
  });

  it("one account configured: the default route names its holder, as before", () => {
    const one = { agents: { entries: { main: {}, forge: {} } }, channels: { tokenbar: { autoRegister: true } }, bindings: [] };
    const f = createFakeHost(one);
    expect(lineRoute(f.host.channel.routing, f.cfg as never, "default")).toEqual({ agentId: "main", sessionKey: "agent:main:main" });
    expect(routeAgentOf(() => f.host.channel.routing)(f.cfg as never, "default")).toBe("main");
  });

  it("a host whose route answer carries no matchedBy: taken as it is (the default agent then has two accounts and its tools refuse, as before)", () => {
    const f = createFakeHost(cfg());
    const bare = {
      resolveAgentRoute: (input: any) => {
        const { matchedBy: _drop, ...rest } = f.host.channel.routing.resolveAgentRoute(input) as any;
        return rest;
      },
    };
    expect(resolveAccountRoute(bare as never, { cfg: f.cfg as never, channel: "tokenbar", accountId: "scout" }).agentId).toBe("main");
    const deps: ToolDeps = { config: () => f.cfg as never, agentOf: routeAgentOf(() => bare as never) };
    expect(toolAccount(deps, ctxOf("main"))).toMatchObject({ ok: false });
  });
});
