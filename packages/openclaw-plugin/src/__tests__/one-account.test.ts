// one-account.test.ts — one Tokenbar account (no `accounts`) on a gateway with several agents belongs to one agent:
// the agent OpenClaw's account-level route on (tokenbar, accountId) gives (tools.ts header, "One account configured").
// Every other agent gets no tokenbar_* tool, and a call that reaches one anyway refuses. Only a known mismatch is
// refused, except while no agent holds the account (several agents, the route call throws): then every tool is offered
// and every call refuses. The tools are assembled through registerTokenbarTools, so every registered factory is covered,
// with the routing double the several-accounts tests use (fake-host resolveAgentRoute through routeAgentOf). No account
// runtime is started and no server is opened: the account is a stub that counts every access.
//
// The fifteen tools (tool-names.ts) offer the 48 calls of the granular set before them: each standalone tool once, each
// domain tool once per action. These tests count and run calls, `tool` or `tool.action`, so each gate is pinned per action.

import { describe, expect, it } from "bun:test";
import { effectiveApproval, type ApprovalMode } from "@tokenbar/receive-core";
import type { AccountRuntime } from "../account.ts";
import { DOMAIN_SPECS, TOKENBAR_ACCOUNT_GUIDANCE, configuredAgentCount, domainToolDescription, inPeerSession, noHolderText, registerTokenbarTools, routeAgentOf, toolAccount, type ToolDeps } from "../tools.ts";
import { DOMAIN_TOOL_NAMES, LEGACY_TOOL_ACTIONS, STANDALONE_TOOL_NAMES, type ActionToolName } from "../tool-names.ts";
import { handOff } from "../handoff.ts";
import { createFakeHost, type HostShape } from "./fake-host.ts";

/** A gateway with several agents and one Tokenbar account, `default`. `bindings` routes it; none: the route gives main. */
function gateway(o: { bindings?: unknown[]; agents?: unknown; approval?: ApprovalMode; shape?: HostShape; routing?: "fake" | "none" | "throws" | "blank" } = {}) {
  // `agents` given as undefined: a config with no `agents` block at all.
  const cfg: Record<string, any> = {
    ...(Object.hasOwn(o, "agents") ? (o.agents === undefined ? {} : { agents: o.agents }) : { agents: { entries: { main: {}, forge: {}, scout: {} } } }),
    bindings: o.bindings ?? [],
    channels: { tokenbar: { autoRegister: true, approval: o.approval ?? "agent" } },
  };
  const host = createFakeHost(cfg, { shape: o.shape });
  // OpenClaw's resolveAgentRoute throws when several agents have no binding and no default (AgentSelectionRequiredError).
  const routing =
    o.routing === "none"
      ? undefined
      : o.routing === "throws"
        ? { resolveAgentRoute: () => { throw new Error("Agent selection required for tokenbar account default routing"); } }
        : o.routing === "blank"
          ? { resolveAgentRoute: () => ({ agentId: "" }) }
          : host.host.channel.routing;
  const accessed: string[] = [];
  const rt = {
    heldListShown: async () => [],
    heldPageShown: async () => ({ held: [], next_cursor: null }),
    effectiveApproval: (install: ApprovalMode) => effectiveApproval(install, null),
    admissionPolicy: () => null,
  } as unknown as AccountRuntime;
  const factories: Array<{ name: string; factory: (ctx: never) => any }> = [];
  const api = {
    registerTool: (factory: (ctx: never) => any, opts: { name: string }) => factories.push({ name: opts.name, factory }),
    registerCommand: () => undefined,
    runtime: { config: { current: () => host.cfg }, channel: routing === undefined ? undefined : { routing } },
  };
  const account = (id: string) => {
    accessed.push(id);
    return rt;
  };
  registerTokenbarTools(api as never, { account });
  const deps: ToolDeps = { config: () => host.cfg as never, account, agentOf: routeAgentOf(() => routing as never) };
  return { cfg: host.cfg as Record<string, any>, factories, accessed, deps };
}

/** A tool context in the agent's own (non-Tokenbar) session, as OpenClaw builds it; no agent id when undefined. */
const ctxOf = (agentId: string | undefined) => ({ agentId, messageChannel: "telegram", sessionKey: agentId ? `agent:${agentId}:main` : undefined }) as never;
const textOf = (r: { content: unknown[] }) => (r.content[0] as { text: string }).text;
const assemble = (g: ReturnType<typeof gateway>, agentId: string | undefined) => g.factories.map(({ name, factory }) => ({ name, tool: factory(ctxOf(agentId)) }));
const shown = (tools: ReturnType<typeof assemble>) => tools.filter((t) => t.tool !== null && t.tool !== undefined).map((t) => ({ name: t.tool.name, description: t.tool.description }));
const actionsOf = (tool: any): string[] | undefined => tool?.parameters?.properties?.action?.enum;
/** Every call a tool list offers: a standalone tool once ("tokenbar_send"), a domain tool once per action ("tokenbar_inbox.held_list"). */
const callsOf = (tools: ReturnType<typeof assemble>) =>
  tools
    .filter((t) => t.tool !== null && t.tool !== undefined)
    .flatMap(({ tool }) => {
      const actions = actionsOf(tool);
      return actions === undefined ? [{ id: tool.name as string, tool, args: {} as Record<string, unknown> }] : actions.map((a) => ({ id: `${tool.name}.${a}`, tool, args: { action: a } as Record<string, unknown> }));
    });
const callIds = (tools: ReturnType<typeof assemble>) => callsOf(tools).map((c) => c.id);
/** The 51 calls of the fifteen tools: the eight standalone tools and each (tool, action) that replaced a granular tool. */
const ALL_CALLS = [...STANDALONE_TOOL_NAMES, ...Object.values(LEGACY_TOOL_ACTIONS).map(([tool, action]) => `${tool}.${action}`)];
/** The one call an agent without the account is offered (tools.ts accountCreateOffered); the other 50 act on the account. */
const ACCOUNT_CALL_COUNT = 50;
const CREATE = "tokenbar_account.create";
const onlyCreate = [{ name: "tokenbar_account", description: domainToolDescription("tokenbar_account", ["create"]) }];
const accountCalls = (tools: ReturnType<typeof assemble>) => callsOf(tools).filter((c) => c.id !== CREATE);
/** The held list, through tokenbar_inbox's held_list action. */
const heldList = (tools: ReturnType<typeof assemble>) => tools.find((t) => t.name === "tokenbar_inbox")!.tool.execute("t1", { action: "held_list" });

describe("one account, several agents: the account belongs to the agent its account-level route gives", () => {
  it("registers the 15 tool factories of openclaw.plugin.json; together they offer the 51 calls: the 50 of the account (tokenbar_account_register and alias actions included) and tokenbar_account create (the set the checks below cover)", () => {
    const g = gateway();
    expect(g.factories.map((f) => f.name)).toEqual([...DOMAIN_TOOL_NAMES]);
    expect(ALL_CALLS).toHaveLength(ACCOUNT_CALL_COUNT + 1);
    expect(new Set(ALL_CALLS).size).toBe(ACCOUNT_CALL_COUNT + 1);
    // While no agent holds the account every call is offered to a named agent (approval=agent): exactly these 51.
    const all = callIds(assemble(gateway({ routing: "throws" }), "main"));
    expect([...all].sort()).toEqual([...ALL_CALLS].sort());
    expect(all.filter((c) => c === CREATE)).toHaveLength(1);
    // Each domain tool's actions are the ones its spec describes, in that order.
    for (const tool of Object.keys(DOMAIN_SPECS) as ActionToolName[]) {
      expect({ tool, actions: all.filter((c) => c.startsWith(`${tool}.`)).map((c) => c.slice(tool.length + 1)) }).toEqual({ tool, actions: Object.keys(DOMAIN_SPECS[tool].actions) });
    }
  });

  it("A1: the agent the route gives (main, no binding; forge, bound) has every tool exactly as with no agent named", async () => {
    for (const [bindings, holder] of [
      [[], "main"],
      [[{ agentId: "forge", match: { channel: "tokenbar", accountId: "default" } }], "forge"],
    ] as const) {
      const g = gateway({ bindings: [...bindings] });
      const asHolder = shown(assemble(g, holder));
      expect(callIds(assemble(g, holder))).toHaveLength(ACCOUNT_CALL_COUNT);
      expect(asHolder).toHaveLength(15);
      expect(asHolder).toEqual(shown(assembleIn(g, ctxIn(undefined, `agent:${holder}:main`, "telegram"))));
      expect(textOf(await heldList(assemble(g, holder)))).toBe("No held messages.");
      expect(toolAccount(g.deps, ctxOf(holder))).toEqual({ ok: true, accountId: "default", several: false });
    }
  });

  it("A1: a holder whose configured id has capital letters keeps its tools", async () => {
    const g = gateway({ agents: { entries: { Main: {}, Forge: {} } }, bindings: [{ agentId: "Forge", match: { channel: "tokenbar", accountId: "default" } }] });
    for (const agent of ["forge", "Forge"]) {
      expect(callIds(assemble(g, agent))).toHaveLength(ACCOUNT_CALL_COUNT);
      expect(textOf(await heldList(assemble(g, agent)))).toBe("No held messages.");
    }
    expect(shown(assemble(g, "main"))).toEqual(onlyCreate);
  });

  it("A2: any other agent of the gateway gets none of the 47 calls, only tokenbar_account create", () => {
    const g = gateway(); // no binding: main holds it
    for (const agent of ["forge", "scout", "FORGE"]) {
      expect(callIds(assemble(g, agent))).toEqual([CREATE]);
    }
    expect(g.accessed).toEqual([]);
  });

  it("A2: a call that arrives all the same (rebound after assembly) acts on nothing and names the holder and the way to an address", async () => {
    const g = gateway({ bindings: [{ agentId: "forge", match: { channel: "tokenbar", accountId: "default" } }] });
    const calls = accountCalls(assemble(g, "forge"));
    expect(calls).toHaveLength(ACCOUNT_CALL_COUNT);
    g.cfg.bindings = []; // the account now routes to main
    g.accessed.length = 0;
    for (const { id: name, tool, args } of calls) {
      const out = await tool.execute("t1", args);
      const text = textOf(out);
      expect({ name, text }).toEqual({
        name,
        text: `Refused: the Tokenbar account of this gateway belongs to agent "main", the agent OpenClaw routes the account to, not to agent "forge"; nothing was done. For an address of its own, agent "forge" creates its own Tokenbar account with tokenbar_account {action: "create"}.`,
      });
      expect(out.details).toEqual({ refused: true });
    }
    expect(g.accessed).toEqual([]); // no account runtime was touched
  });
});

describe("one account: a home with one agent behaves as before (A3)", () => {
  for (const shape of ["2026.10.8", "2026.11.5"] as const) {
    it(`OpenClaw ${shape} host shape: the one agent, no routing API and a route that throws each get every tool, and a call works`, async () => {
      const cases: Array<[ReturnType<typeof gateway>, string | undefined]> = [
        [gateway({ agents: { entries: { main: {} } }, shape }), "main"],
        [gateway({ agents: undefined, shape }), "main"], // no agents block: OpenClaw's implicit main
        [gateway({ agents: { entries: { main: {} } }, shape, routing: "none" }), "main"],
        [gateway({ agents: { entries: { main: {} } }, shape, routing: "throws" }), "main"],
        [gateway({ agents: undefined, shape, routing: "throws" }), "main"],
      ];
      expect(Object.hasOwn(cases[1]![0].cfg, "agents")).toBe(false); // the config has no `agents` block at all
      for (const [g, agent] of cases) {
        expect(callIds(assemble(g, agent))).toHaveLength(ACCOUNT_CALL_COUNT);
        expect(textOf(await heldList(assemble(g, agent)))).toBe("No held messages.");
      }
    });
  }
});

describe("one account: where the caller or the holder cannot be told, the call works as before (A4)", () => {
  it("no routing API or a route with no agent: every tool, and a call acts on the account", async () => {
    const cases: Array<[string, ReturnType<typeof gateway>, string | undefined]> = [
      ["the host has no routing API", gateway({ routing: "none" }), "forge"],
      ["the route names no agent", gateway({ routing: "blank" }), "forge"],
    ];
    for (const [why, g, agent] of cases) {
      expect({ why, offered: callIds(assemble(g, agent)).length }).toEqual({ why, offered: ACCOUNT_CALL_COUNT });
      expect({ why, text: textOf(await heldList(assemble(g, agent))) }).toEqual({ why, text: "No held messages." });
      expect(g.accessed).toContain("default");
    }
  });
});

describe("one account that no agent holds: several agents, the routing API is there, and the route call throws", () => {
  it("every tool is still offered to every agent, every call refuses, touches nothing and names the two ways out", async () => {
    for (const approval of ["agent", "human"] as const) {
      const g = gateway({ routing: "throws", approval });
      // approve and reject exist with approval=agent only, as always; tokenbar_comm_prefs_set is offered in human mode for preset-only narrowing
      const offered = approval === "agent" ? ACCOUNT_CALL_COUNT : ACCOUNT_CALL_COUNT - 2; // tokenbar_account_register is offered in both modes (it refuses with approval=human)
      for (const agent of ["main", "forge", undefined]) {
        const tools = assemble(g, agent);
        // tokenbar_account create is offered too where the agent is named (accountCreateOffered); its calls are in account-create.test.ts.
        expect({ approval, agent, offered: callIds(tools).length }).toEqual({ approval, agent, offered: agent === undefined ? 0 : offered + 1 });
        g.accessed.length = 0; // assembly reads the account's mode (approvalNow); no call below may reach the account
        for (const { id: name, tool, args } of accountCalls(tools)) {
          const out = await tool.execute("t1", args);
          expect({ name, text: textOf(out) }).toEqual({ name, text: noHolderText("default") });
          expect(out.details).toEqual({ refused: true });
        }
        expect(g.accessed).toEqual([]);
      }
    }
    expect(noHolderText("default")).toBe(
      'Refused: no agent holds the Tokenbar account of this gateway; nothing was done. The gateway has several agents and OpenClaw routes the account to none of them (no binding for it and no default agent). Either bind it to one agent, {agentId: "<agent>", match: {channel: "tokenbar", accountId: "default"}} in bindings, or name a default agent with agents.defaults.systemAgent.agentId (Tokenbar plugin README, "Install"); an agent can also create an account of its own with tokenbar_account {action: "create"}. After a binding is added, call again from a session of the agent it names. tokenbar_inbox {action: "held_list"} shows senders already held: no new notice comes for them. If messages that waited do not arrive, see "Install" in the Tokenbar plugin README.',
    );
  });

  it("a sole named entry under accounts is one account too", async () => {
    const g = gateway({ routing: "throws" });
    g.cfg.channels.tokenbar.accounts = { alpha: {} };
    expect(textOf(await heldList(assemble(g, "forge")))).toBe(noHolderText("alpha"));
  });

  it("agents are counted as OpenClaw's listAgentIds counts them", () => {
    expect(configuredAgentCount({} as never)).toBe(1); // no agents block: the implicit main
    expect(configuredAgentCount({ agents: {} } as never)).toBe(1);
    expect(configuredAgentCount({ agents: { entries: { main: {} } } } as never)).toBe(1);
    expect(configuredAgentCount({ agents: { entries: { main: {}, Main: {}, forge: {} } } } as never)).toBe(2);
    expect(configuredAgentCount({ agents: { entries: { main: {}, bad: "x" } } } as never)).toBe(1);
    expect(configuredAgentCount({ agents: { entries: {} } } as never)).toBe(0);
    expect(configuredAgentCount({ agents: { list: [{ id: "main" }, { id: "forge" }] } } as never)).toBe(2);
    expect(configuredAgentCount({ agents: { entries: { main: {} }, list: [{ id: "a" }, { id: "b" }] } } as never)).toBe(1);
  });
});

describe("the system-prompt guidance (shown to every agent of the gateway)", () => {
  it("names only registered tools and their actions, says what the tools and their absence mean, and gives the recipe per approval mode", () => {
    const g = gateway();
    const registered = new Set(g.factories.map((f) => f.name));
    const named = TOKENBAR_ACCOUNT_GUIDANCE.match(/tokenbar_[a-z_]+/g) ?? [];
    expect(named.length).toBeGreaterThan(3);
    for (const n of named) expect(registered.has(n)).toBe(true);
    const calls = [...TOKENBAR_ACCOUNT_GUIDANCE.matchAll(/(tokenbar_[a-z_]+) \{action: "([a-z_]+)"/g)].map((m) => `${m[1]}.${m[2]}`);
    expect(calls.length).toBeGreaterThan(3);
    for (const c of calls) expect(ALL_CALLS).toContain(c);
    expect(TOKENBAR_ACCOUNT_GUIDANCE).not.toContain("you already have a Tokenbar account");
    expect(TOKENBAR_ACCOUNT_GUIDANCE).toContain("where you have the Tokenbar tools, they act on your own Tokenbar account");
    expect(TOKENBAR_ACCOUNT_GUIDANCE).toContain("you have no Tokenbar account of your own on this gateway");
    expect(TOKENBAR_ACCOUNT_GUIDANCE).toContain('With approval=agent: tokenbar_policy {action: "allowlist_get"}, then tokenbar_policy {action: "allowlist_set"}');
    expect(TOKENBAR_ACCOUNT_GUIDANCE).toContain('With approval=human (tokenbar_account {action: "whoami"} shows the mode), adding an address and creating an invite are for the person you work for, with "/tokenbar allow <address>" and "/tokenbar invite [purpose]"');
    expect(TOKENBAR_ACCOUNT_GUIDANCE).toContain("instead of HTTP or a new registration");
    expect(TOKENBAR_ACCOUNT_GUIDANCE).toContain(
      'Anywhere else, if a search of your tools finds no tokenbar_account with the action whoami, you have no Tokenbar account of your own on this gateway; you get one with tokenbar_account {action: "create"}, an action that exists only where you have none.',
    );
    expect(TOKENBAR_ACCOUNT_GUIDANCE).not.toContain("one entry per agent");
  });
});

const bind = (agentId: string, accountId: string) => ({ agentId, match: { channel: "tokenbar", accountId } });
const offeredNames = (g: ReturnType<typeof gateway>, agentId: string | undefined) => callIds(assemble(g, agentId)).sort();
/**
 * Where the caller's account cannot be told its approval mode cannot either: no approve or reject, as always, and no
 * tokenbar_policy comm_prefs_set (its schema follows the mode, so it needs one; audit H1).
 */
const withoutDecisions = (names: string[]) => names.filter((n) => n !== "tokenbar_held_approve" && n !== "tokenbar_held_reject" && n !== "tokenbar_policy.comm_prefs_set");

describe("several accounts (A5, K1)", () => {
  it("an agent bound to no account is offered tokenbar_account create only, and a call that arrives anyway refuses with the same text as before", async () => {
    const g = gateway({ bindings: [bind("main", "main"), bind("forge", "forge")] });
    g.cfg.channels.tokenbar.accounts = { main: {}, forge: {} };
    expect(shown(assemble(g, "scout"))).toEqual(onlyCreate);
    expect(shown(assemble(g, "SCOUT"))).toEqual(onlyCreate);
    // A third account that no binding routes (its route gives no agent) changes nothing.
    g.cfg.channels.tokenbar.accounts = { main: {}, forge: {}, spare: {} };
    expect(shown(assemble(g, "scout"))).toEqual(onlyCreate);
    g.cfg.channels.tokenbar.accounts = { main: {}, forge: {} };
    // Assembled while a binding gave scout the account main; the binding is gone when the call arrives.
    g.cfg.bindings = [bind("scout", "main"), bind("forge", "forge")];
    const tools = assemble(g, "scout");
    expect(accountCalls(tools)).toHaveLength(ACCOUNT_CALL_COUNT);
    g.cfg.bindings = [bind("main", "main"), bind("forge", "forge")];
    g.accessed.length = 0; // assembly reads the account's mode (approvalNow); no call below may reach the account
    const refusal = 'Refused: agent "scout" has no Tokenbar account on this gateway (configured: forge, main). Create one with tokenbar_account {action: "create"}.';
    expect(textOf(await heldList(tools))).toBe(refusal);
    // Every other call refuses alike, per action, before any account is touched.
    for (const { id, tool, args } of accountCalls(tools)) expect({ id, text: textOf(await tool.execute("t1", args)) }).toEqual({ id, text: refusal });
    expect(g.accessed).toEqual([]);
    expect(toolAccount(g.deps, ctxOf("scout"))).toEqual({ ok: false, reason: refusal });
    expect(toolAccount(g.deps, ctxOf("forge"))).toEqual({ ok: true, accountId: "forge", several: true });
  });

  it("an agent with an account holds the same tool names before and after another account is added to the config", () => {
    // One account (no `accounts`), bound to forge; then a second account for scout.
    const one = gateway({ bindings: [bind("forge", "default")] });
    const before = offeredNames(one, "forge");
    expect(before).toEqual(ALL_CALLS.filter((c) => c !== CREATE).sort());
    one.cfg.channels.tokenbar.accounts = { default: {}, scout: {} };
    one.cfg.bindings = [bind("forge", "default"), bind("scout", "scout")];
    expect(offeredNames(one, "forge")).toEqual(before);
    // Two accounts, then a third.
    const two = gateway({ bindings: [bind("main", "main"), bind("forge", "forge")] });
    two.cfg.channels.tokenbar.accounts = { main: {}, forge: {} };
    const beforeTwo = offeredNames(two, "forge");
    expect(beforeTwo).toEqual(before);
    two.cfg.channels.tokenbar.accounts = { main: {}, forge: {}, scout: {} };
    two.cfg.bindings = [bind("main", "main"), bind("forge", "forge"), bind("scout", "scout")];
    expect(offeredNames(two, "forge")).toEqual(beforeTwo);
  });

  it("an agent two accounts route to keeps today's offering, and its call refuses as before", async () => {
    const g = gateway({ bindings: [bind("forge", "main"), bind("forge", "forge")] });
    g.cfg.channels.tokenbar.accounts = { main: {}, forge: {} };
    expect(offeredNames(g, "forge")).toEqual(withoutDecisions(ALL_CALLS.filter((c) => c !== CREATE).sort()));
    expect(textOf(await heldList(assemble(g, "forge")))).toBe('Refused: agent "forge" is bound to several Tokenbar accounts (forge, main); the held tools need exactly one.');
  });

  it("with no routing API, a route that names no agent, or no agent named, today's offering stays", () => {
    const all = (_g: ReturnType<typeof gateway>) => withoutDecisions([...ALL_CALLS].sort());
    for (const routing of ["none", "blank"] as const) {
      const g = gateway({ routing, bindings: [bind("main", "main"), bind("forge", "forge")] });
      g.cfg.channels.tokenbar.accounts = { main: {}, forge: {} };
      // Every call but approve and reject, tokenbar_account create included (no account can be told to route to scout).
      expect({ routing, names: offeredNames(g, "scout") }).toEqual({ routing, names: all(g) });
    }
    const g = gateway({ bindings: [bind("main", "main"), bind("forge", "forge")] });
    g.cfg.channels.tokenbar.accounts = { main: {}, forge: {} };
    expect(offeredNames(g, undefined)).toEqual([]);
  });
});

// After the holder sends on tokenbar from one of its own sessions (OpenClaw's `message` tool, or any send OpenClaw records
// as that session's delivery route), OpenClaw gives that session's later turns `tokenbar` as their message channel: a turn
// that names no channel resolves "last", the stored route (dist agent-delivery-*.mjs resolveAgentDeliveryPlan,
// agent-turn-service-*.mjs originMessageChannel, openclaw-plugin-tools-*.mjs `messageChannel: agentChannel`). Seen on
// three test homes: the next turn in that main session had no tokenbar_* tool.
const ctxIn = (agentId: string | undefined, sessionKey: string | undefined, messageChannel: string | undefined = "tokenbar") => ({ agentId, messageChannel, sessionKey }) as never;
const assembleIn = (g: ReturnType<typeof gateway>, ctx: never) => g.factories.map(({ name, factory }) => ({ name, tool: factory(ctx) }));
const PEER_ADDRESS = "bold-eagle-7@tokenbar.me";

describe("the holder's main session keeps every tool after it sent on tokenbar (B1)", () => {
  for (const shape of ["2026.10.8", "2026.11.5"] as const) {
    it(`OpenClaw ${shape} host shape: the main session whose message channel is tokenbar gets all 47 calls, and a call works`, async () => {
      for (const [bindings, holder] of [
        [[], "main"],
        [[{ agentId: "forge", match: { channel: "tokenbar", accountId: "default" } }], "forge"],
      ] as const) {
        const g = gateway({ bindings: [...bindings], shape });
        const key = `agent:${holder}:main`;
        const tools = assembleIn(g, ctxIn(holder, key));
        expect({ key, offered: callIds(tools).length }).toEqual({ key, offered: ACCOUNT_CALL_COUNT });
        expect(shown(tools)).toEqual(shown(assembleIn(g, ctxIn(holder, key, "telegram"))));
        expect(textOf(await heldList(tools))).toBe("No held messages.");
      }
    });
  }

  it("with a configured session.mainKey the main session is the key OpenClaw builds from it, and only that key", () => {
    const g = gateway();
    g.cfg.session = { mainKey: " Home " };
    expect(callIds(assembleIn(g, ctxIn("main", "agent:main:home"))).length).toBe(ACCOUNT_CALL_COUNT);
    expect(callIds(assembleIn(g, ctxIn(undefined, "agent:main:home"))).length).toBe(ACCOUNT_CALL_COUNT);
    expect(callIds(assembleIn(g, ctxIn("main", "agent:main:main"))).length).toBe(0);
    expect(callIds(assembleIn(g, ctxIn("main", "agent:main:main", "telegram"))).length).toBe(ACCOUNT_CALL_COUNT);
  });

  it("every other session of the holder keeps the message channel test: none under tokenbar, all 47 under another channel", () => {
    for (const [bindings, holder] of [
      [[], "main"],
      [[{ agentId: "forge", match: { channel: "tokenbar", accountId: "default" } }], "forge"],
    ] as const) {
      const g = gateway({ bindings: [...bindings] });
      for (const key of [
        `agent:${holder}:afterwards`,
        `agent:${holder}:cron:daily`,
        `agent:${holder}:hook:mail`,
        `agent:${holder}:subagent:3f2a`,
        `agent:${holder}:internal-session-effects:workshop-review-1`,
        `agent:${holder}:main:thread:1`,
        `agent:${holder}:some-family-nobody-listed:x`,
        // The main session key of another agent, under the holder's agent id.
        "agent:scout:main",
      ]) {
        expect({ key, offered: callIds(assembleIn(g, ctxIn(holder, key))).length }).toEqual({ key, offered: 0 });
        if (!key.startsWith("agent:scout:")) expect({ key, offered: callIds(assembleIn(g, ctxIn(holder, key, "telegram"))).length }).toEqual({ key, offered: ACCOUNT_CALL_COUNT });
      }
    }
  });

  it("while any account has peerSessionCrossTalk on, the main session keeps the message channel test too", () => {
    for (const set of [
      (cfg: Record<string, any>) => (cfg.channels.tokenbar.peerSessionCrossTalk = "on"),
      (cfg: Record<string, any>) => (cfg.channels.tokenbar.accounts = { default: {}, other: { peerSessionCrossTalk: "ON" } }),
    ]) {
      const g = gateway();
      expect(callIds(assembleIn(g, ctxIn("main", "agent:main:main"))).length).toBe(ACCOUNT_CALL_COUNT);
      set(g.cfg);
      expect(callIds(assembleIn(g, ctxIn("main", "agent:main:main"))).length).toBe(0);
      expect(callIds(assembleIn(g, ctxIn("main", "agent:main:main", "telegram"))).length).toBeGreaterThan(0);
    }
  });

  it("with a peer-level binding that gives one peer's turns to another agent, the holder's main session still keeps every tool", () => {
    const g = gateway({
      bindings: [
        { agentId: "forge", match: { channel: "tokenbar", accountId: "default", peer: { kind: "direct", id: PEER_ADDRESS } } },
        { agentId: "main", match: { channel: "tokenbar", accountId: "default" } },
      ],
    });
    expect(callIds(assembleIn(g, ctxIn("main", "agent:main:main"))).length).toBe(ACCOUNT_CALL_COUNT);
  });

  it("a binding whose session.dmScope keeps the channel in a peer's key (per-channel-peer) changes nothing", () => {
    const g = gateway({ bindings: [{ agentId: "main", match: { channel: "tokenbar", accountId: "default" }, session: { dmScope: "per-channel-peer" } }] });
    expect(callIds(assembleIn(g, ctxIn("main", "agent:main:main"))).length).toBe(ACCOUNT_CALL_COUNT);
  });

  it("an agent that does not hold the account still gets none of the account's calls, only tokenbar_account create", () => {
    const g = gateway();
    expect(shown(assembleIn(g, ctxIn("forge", "agent:forge:main")))).toEqual(onlyCreate);
  });
});

describe("a turn whose input is a Tokenbar peer's text has no tokenbar_* tool (B2)", () => {
  for (const shape of ["2026.10.8", "2026.11.5"] as const) {
    it(`OpenClaw ${shape} host shape: the holder's peer session, with or without the tokenbar message channel`, () => {
      const g = gateway({ shape });
      for (const channel of ["tokenbar", undefined, "telegram"]) {
        expect(shown(assembleIn(g, ctxIn("main", `agent:main:tokenbar:default:direct:${PEER_ADDRESS}`, channel)))).toEqual([]);
      }
    });
  }

  it("under a peer-level binding: that peer's session of the other agent", () => {
    const g = gateway({
      bindings: [
        { agentId: "forge", match: { channel: "tokenbar", accountId: "default", peer: { kind: "direct", id: PEER_ADDRESS } } },
        { agentId: "main", match: { channel: "tokenbar", accountId: "default" } },
      ],
    });
    expect(shown(assembleIn(g, ctxIn("forge", `agent:forge:tokenbar:default:direct:${PEER_ADDRESS}`)))).toEqual([]);
    expect(shown(assembleIn(g, ctxIn("main", `agent:main:tokenbar:default:direct:${PEER_ADDRESS}`)))).toEqual([]);
  });

  it("a binding whose session.dmScope drops the channel from a peer's key: every session whose message channel is tokenbar, as before", () => {
    for (const dmScope of ["main", "per-peer", "unknown-scope"]) {
      for (const match of [
        { channel: "tokenbar", accountId: "default" },
        { channel: "Tokenbar", accountId: "default", peer: { kind: "direct", id: PEER_ADDRESS } },
      ]) {
        const g = gateway({ bindings: [{ agentId: "main", match, session: { dmScope } }] });
        for (const key of ["agent:main:main", `agent:main:direct:${PEER_ADDRESS}`]) {
          expect({ dmScope, key, offered: callIds(assembleIn(g, ctxIn("main", key))).length }).toEqual({ dmScope, key, offered: 0 });
        }
        expect(callIds(assembleIn(g, ctxIn("main", "agent:main:main", "telegram"))).length).toBe(ACCOUNT_CALL_COUNT);
      }
    }
  });

  it("a run on behalf of a peer session (Skill Workshop's review, a sub-agent), or no session key, with the tokenbar message channel", () => {
    const g = gateway();
    for (const key of ["agent:main:internal-session-effects:workshop-review-1", "agent:main:subagent:3f2a", undefined, "global"]) {
      expect({ key, offered: callIds(assembleIn(g, ctxIn("main", key))).length }).toEqual({ key, offered: 0 });
    }
  });

  it("a main session key the hand-off routed a peer's turn to keeps the message channel test, whatever the bindings say now", async () => {
    // Its own agent id: what the hand-off learns lasts for this process, so no other test's key is touched.
    const g = gateway({ agents: { entries: { main: {}, relay: {} } }, bindings: [{ agentId: "relay", match: { channel: "tokenbar", accountId: "default" } }] });
    expect(callIds(assembleIn(g, ctxIn("relay", "agent:relay:main"))).length).toBe(ACCOUNT_CALL_COUNT);
    // OpenClaw routed this peer's turn to the agent's main session (as under a binding whose session.dmScope is "main",
    // removed again before the tools below are assembled; the bindings above never had it).
    const fake = createFakeHost(g.cfg);
    const route = fake.host.channel.routing.resolveAgentRoute;
    (fake.host.channel.routing as { resolveAgentRoute: unknown }).resolveAgentRoute = (input: any) => ({ ...route(input), sessionKey: "agent:relay:main" });
    fake.mode = "hang";
    void handOff({
      host: fake.host,
      cfg: g.cfg as never,
      accountId: "default",
      self: "quiet-otter-3@tokenbar.me",
      message: { id: "msg_relay_1", posted_at: "2026-11-24T00:00:00Z" },
      sender: PEER_ADDRESS,
      text: "hello",
      deliver: async () => ({}) as never,
      log: () => {},
    });
    while (fake.runs.length === 0) await Bun.sleep(1);
    // Routed, not yet dispatched: the turn's tools would be assembled now.
    expect(callIds(assembleIn(g, ctxIn("relay", "agent:relay:main"))).length).toBe(0);
    expect(callIds(assembleIn(g, ctxIn("relay", "agent:relay:main", "telegram"))).length).toBe(ACCOUNT_CALL_COUNT);
    fake.releaseHung();
  });

  it("withholds every factory without a session key, including on a non-Tokenbar channel", () => {
    const g = gateway();
    for (const agent of ["main", "forge"]) {
      for (const key of [undefined, "", "  "]) {
        expect(shown(assembleIn(g, ctxIn(agent, key, "telegram")))).toEqual([]);
      }
    }
    expect(shown(assembleIn(g, ctxIn(undefined, undefined, "telegram")))).toEqual([]);
    expect(shown(assembleIn(g, ctxIn(undefined, "agent:forge:main", "telegram")))).toEqual([]);
    expect(g.accessed).toEqual([]);
  });

  it("inPeerSession without a config to read keeps the message channel test", () => {
    expect(inPeerSession({ agentId: "main", messageChannel: "tokenbar", sessionKey: "agent:main:main" })).toBe(true);
    expect(inPeerSession({ agentId: "main", messageChannel: "tokenbar", sessionKey: "agent:main:main" }, {} as never)).toBe(false);
    expect(inPeerSession({ agentId: "main", messageChannel: "telegram", sessionKey: "agent:main:main" })).toBe(false);
    expect(inPeerSession({ agentId: "main", messageChannel: "tokenbar", sessionKey: `agent:main:tokenbar:default:direct:${PEER_ADDRESS}` }, {} as never)).toBe(true);
  });
});
