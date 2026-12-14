// one-account.test.ts — one Tokenbar account (no `accounts`) on a gateway with several agents belongs to one agent:
// the agent OpenClaw's account-level route on (tokenbar, accountId) gives (tools.ts header, "One account configured").
// Every other agent gets no tokenbar_* tool, and a call that reaches one anyway refuses. Only a known mismatch is
// refused, except while no agent holds the account (several agents, the route call throws): then every tool is offered
// and every call refuses. The tools are assembled through registerTokenbarTools, so every registered factory is covered,
// with the routing double the several-accounts tests use (fake-host resolveAgentRoute through routeAgentOf). No account
// runtime is started and no server is opened: the account is a stub that counts every access.

import { describe, expect, it } from "bun:test";
import { effectiveApproval, type ApprovalMode } from "@tokenbar/receive-core";
import type { AccountRuntime } from "../account.ts";
import { ACCOUNT_CREATE_DESCRIPTION, TOKENBAR_ACCOUNT_GUIDANCE, configuredAgentCount, inPeerSession, noHolderText, registerTokenbarTools, routeAgentOf, toolAccount, type ToolDeps } from "../tools.ts";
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
/** The one tool an agent without the account is offered (tools.ts accountCreateOffered); the other 47 act on the account. */
const CREATE = "tokenbar_account_create";
const onlyCreate = [{ name: CREATE, description: ACCOUNT_CREATE_DESCRIPTION }];
const accountTools = <T extends { name: string }>(tools: T[]) => tools.filter((t) => t.name !== CREATE);

describe("one account, several agents: the account belongs to the agent its account-level route gives", () => {
  it("registers 48 tool factories, every one a tokenbar_* tool: the 47 of the account (tokenbar_account_register included) and tokenbar_account_create (the set the checks below cover)", () => {
    const g = gateway();
    expect(g.factories).toHaveLength(48);
    expect(g.factories.filter((f) => f.name === CREATE)).toHaveLength(1);
    for (const { name } of g.factories) expect(name).toStartWith("tokenbar_");
  });

  it("A1: the agent the route gives (main, no binding; forge, bound) has every tool exactly as with no agent named", async () => {
    for (const [bindings, holder] of [
      [[], "main"],
      [[{ agentId: "forge", match: { channel: "tokenbar", accountId: "default" } }], "forge"],
    ] as const) {
      const g = gateway({ bindings: [...bindings] });
      const asHolder = shown(assemble(g, holder));
      expect(asHolder).toHaveLength(47);
      expect(asHolder).toEqual(shown(assembleIn(g, ctxIn(undefined, `agent:${holder}:main`, "telegram"))));
      const list = assemble(g, holder).find((t) => t.name === "tokenbar_held_list")!.tool;
      expect(textOf(await list.execute("t1", {}))).toBe("No held messages.");
      expect(toolAccount(g.deps, ctxOf(holder))).toEqual({ ok: true, accountId: "default", several: false });
    }
  });

  it("A1: a holder whose configured id has capital letters keeps its tools", async () => {
    const g = gateway({ agents: { entries: { Main: {}, Forge: {} } }, bindings: [{ agentId: "Forge", match: { channel: "tokenbar", accountId: "default" } }] });
    for (const agent of ["forge", "Forge"]) {
      expect(shown(assemble(g, agent))).toHaveLength(47);
      const list = assemble(g, agent).find((t) => t.name === "tokenbar_held_list")!.tool;
      expect(textOf(await list.execute("t1", {}))).toBe("No held messages.");
    }
    expect(shown(assemble(g, "main"))).toEqual(onlyCreate);
  });

  it("A2: any other agent of the gateway gets none of the 47 tools, only tokenbar_account_create", () => {
    const g = gateway(); // no binding: main holds it
    for (const agent of ["forge", "scout", "FORGE"]) {
      expect(assemble(g, agent).filter((t) => t.tool !== null && t.tool !== undefined).map((t) => t.name)).toEqual([CREATE]);
    }
    expect(g.accessed).toEqual([]);
  });

  it("A2: a call that arrives all the same (rebound after assembly) acts on nothing and names the holder and the way to an address", async () => {
    const g = gateway({ bindings: [{ agentId: "forge", match: { channel: "tokenbar", accountId: "default" } }] });
    const tools = accountTools(assemble(g, "forge"));
    expect(tools).toHaveLength(47);
    expect(tools.every((t) => t.tool !== null && t.tool !== undefined)).toBe(true);
    g.cfg.bindings = []; // the account now routes to main
    g.accessed.length = 0;
    for (const { name, tool } of tools) {
      const out = await tool.execute("t1", {});
      const text = textOf(out);
      expect({ name, text }).toEqual({
        name,
        text: `Refused: the Tokenbar account of this gateway belongs to agent "main", the agent OpenClaw routes the account to, not to agent "forge"; nothing was done. For an address of its own, agent "forge" creates its own Tokenbar account with tokenbar_account_create.`,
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
        expect(shown(assemble(g, agent))).toHaveLength(47);
        const list = assemble(g, agent).find((t) => t.name === "tokenbar_held_list")!.tool;
        expect(textOf(await list.execute("t1", {}))).toBe("No held messages.");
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
      expect({ why, offered: shown(assemble(g, agent)).length }).toEqual({ why, offered: 47 });
      const list = assemble(g, agent).find((t) => t.name === "tokenbar_held_list")!.tool;
      expect({ why, text: textOf(await list.execute("t1", {})) }).toEqual({ why, text: "No held messages." });
      expect(g.accessed).toContain("default");
    }
  });
});

describe("one account that no agent holds: several agents, the routing API is there, and the route call throws", () => {
  it("every tool is still offered to every agent, every call refuses, touches nothing and names the two ways out", async () => {
    for (const approval of ["agent", "human"] as const) {
      const g = gateway({ routing: "throws", approval });
      // approve and reject exist with approval=agent only, as always; tokenbar_comm_prefs_set is offered in human mode for preset-only narrowing
      const offered = approval === "agent" ? 47 : 45; // tokenbar_account_register is offered in both modes (it refuses with approval=human)
      for (const agent of ["main", "forge", undefined]) {
        const tools = assemble(g, agent);
        // tokenbar_account_create is offered too where the agent is named (accountCreateOffered); its calls are in account-create.test.ts.
        expect({ approval, agent, offered: shown(tools).length }).toEqual({ approval, agent, offered: agent === undefined ? 0 : offered + 1 });
        g.accessed.length = 0; // assembly reads the account's mode (approvalNow); no call below may reach the account
        for (const { name, tool } of accountTools(tools).filter((t) => t.tool !== null && t.tool !== undefined)) {
          const out = await tool.execute("t1", {});
          expect({ name, text: textOf(out) }).toEqual({ name, text: noHolderText("default") });
          expect(out.details).toEqual({ refused: true });
        }
        expect(g.accessed).toEqual([]);
      }
    }
    expect(noHolderText("default")).toBe(
      'Refused: no agent holds the Tokenbar account of this gateway; nothing was done. The gateway has several agents and OpenClaw routes the account to none of them (no binding for it and no default agent). Either bind it to one agent, {agentId: "<agent>", match: {channel: "tokenbar", accountId: "default"}} in bindings, or name a default agent with agents.defaults.systemAgent.agentId (Tokenbar plugin README, "Install"); an agent can also create an account of its own with tokenbar_account_create. After a binding is added, call again from a session of the agent it names. tokenbar_held_list shows senders already held: no new notice comes for them. If messages that waited do not arrive, see "Install" in the Tokenbar plugin README.',
    );
  });

  it("a sole named entry under accounts is one account too", async () => {
    const g = gateway({ routing: "throws" });
    g.cfg.channels.tokenbar.accounts = { alpha: {} };
    const list = assemble(g, "forge").find((t) => t.name === "tokenbar_held_list")!.tool;
    expect(textOf(await list.execute("t1", {}))).toBe(noHolderText("alpha"));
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
  it("names only registered tools, says what the tools and their absence mean, and gives the recipe per approval mode", () => {
    const g = gateway();
    const registered = new Set(g.factories.map((f) => f.name));
    const named = TOKENBAR_ACCOUNT_GUIDANCE.match(/tokenbar_[a-z_]+/g) ?? [];
    expect(named.length).toBeGreaterThan(3);
    for (const n of named) expect(registered.has(n)).toBe(true);
    expect(TOKENBAR_ACCOUNT_GUIDANCE).not.toContain("you already have a Tokenbar account");
    expect(TOKENBAR_ACCOUNT_GUIDANCE).toContain("where you have the Tokenbar tools, they act on your own Tokenbar account");
    expect(TOKENBAR_ACCOUNT_GUIDANCE).toContain("you have no Tokenbar account of your own on this gateway");
    expect(TOKENBAR_ACCOUNT_GUIDANCE).toContain("With approval=agent: tokenbar_allowlist_get, then tokenbar_allowlist_set");
    expect(TOKENBAR_ACCOUNT_GUIDANCE).toContain('With approval=human (tokenbar_whoami shows the mode), adding an address and creating an invite are for the person you work for, with "/tokenbar allow <address>" and "/tokenbar invite [purpose]"');
    expect(TOKENBAR_ACCOUNT_GUIDANCE).toContain("instead of HTTP or a new registration");
    expect(TOKENBAR_ACCOUNT_GUIDANCE).toContain(
      "Anywhere else, if a search of your tools finds no tokenbar_whoami, you have no Tokenbar account of your own on this gateway; you get one by calling tokenbar_account_create, which exists only where you have none.",
    );
    expect(TOKENBAR_ACCOUNT_GUIDANCE).not.toContain("one entry per agent");
  });
});

const bind = (agentId: string, accountId: string) => ({ agentId, match: { channel: "tokenbar", accountId } });
const offeredNames = (g: ReturnType<typeof gateway>, agentId: string | undefined) => assemble(g, agentId).filter((t) => t.tool !== null && t.tool !== undefined).map((t) => t.name).sort();
/**
 * Where the caller's account cannot be told its approval mode cannot either: no approve or reject, as always, and no
 * tokenbar_comm_prefs_set (it exists with approval=agent only, as approve does; audit H1).
 */
const withoutDecisions = (names: string[]) => names.filter((n) => n !== "tokenbar_held_approve" && n !== "tokenbar_held_reject" && n !== "tokenbar_comm_prefs_set");

describe("several accounts (A5, K1)", () => {
  it("an agent bound to no account is offered tokenbar_account_create only, and a call that arrives anyway refuses with the same text as before", async () => {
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
    const tools = accountTools(assemble(g, "scout"));
    expect(tools.every((t) => t.tool !== null && t.tool !== undefined)).toBe(true);
    g.cfg.bindings = [bind("main", "main"), bind("forge", "forge")];
    g.accessed.length = 0; // assembly reads the account's mode (approvalNow); no call below may reach the account
    const list = tools.find((t) => t.name === "tokenbar_held_list")!.tool;
    expect(textOf(await list.execute("t1", {}))).toBe(
      'Refused: agent "scout" has no Tokenbar account on this gateway (configured: forge, main). Create one with tokenbar_account_create.',
    );
    expect(g.accessed).toEqual([]);
    expect(toolAccount(g.deps, ctxOf("scout"))).toEqual({
      ok: false,
      reason: 'Refused: agent "scout" has no Tokenbar account on this gateway (configured: forge, main). Create one with tokenbar_account_create.',
    });
    expect(toolAccount(g.deps, ctxOf("forge"))).toEqual({ ok: true, accountId: "forge", several: true });
  });

  it("an agent with an account holds the same tool names before and after another account is added to the config", () => {
    // One account (no `accounts`), bound to forge; then a second account for scout.
    const one = gateway({ bindings: [bind("forge", "default")] });
    const before = offeredNames(one, "forge");
    expect(before).toEqual(accountTools(one.factories).map((f) => f.name).sort());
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
    expect(offeredNames(g, "forge")).toEqual(withoutDecisions(accountTools(g.factories).map((f) => f.name).sort()));
    const list = assemble(g, "forge").find((t) => t.name === "tokenbar_held_list")!.tool;
    expect(textOf(await list.execute("t1", {}))).toBe('Refused: agent "forge" is bound to several Tokenbar accounts (forge, main); the held tools need exactly one.');
  });

  it("with no routing API, a route that names no agent, or no agent named, today's offering stays", () => {
    const all = (g: ReturnType<typeof gateway>) => withoutDecisions(g.factories.map((f) => f.name).sort());
    for (const routing of ["none", "blank"] as const) {
      const g = gateway({ routing, bindings: [bind("main", "main"), bind("forge", "forge")] });
      g.cfg.channels.tokenbar.accounts = { main: {}, forge: {} };
      // Every tool but approve and reject, tokenbar_account_create included (no account can be told to route to scout).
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
    it(`OpenClaw ${shape} host shape: the main session whose message channel is tokenbar gets all 47 tools, and a call works`, async () => {
      for (const [bindings, holder] of [
        [[], "main"],
        [[{ agentId: "forge", match: { channel: "tokenbar", accountId: "default" } }], "forge"],
      ] as const) {
        const g = gateway({ bindings: [...bindings], shape });
        const key = `agent:${holder}:main`;
        const tools = assembleIn(g, ctxIn(holder, key));
        expect({ key, offered: shown(tools).length }).toEqual({ key, offered: 47 });
        expect(shown(tools)).toEqual(shown(assembleIn(g, ctxIn(holder, key, "telegram"))));
        const list = tools.find((t) => t.name === "tokenbar_held_list")!.tool;
        expect(textOf(await list.execute("t1", {}))).toBe("No held messages.");
      }
    });
  }

  it("with a configured session.mainKey the main session is the key OpenClaw builds from it, and only that key", () => {
    const g = gateway();
    g.cfg.session = { mainKey: " Home " };
    expect(shown(assembleIn(g, ctxIn("main", "agent:main:home"))).length).toBe(47);
    expect(shown(assembleIn(g, ctxIn(undefined, "agent:main:home"))).length).toBe(47);
    expect(shown(assembleIn(g, ctxIn("main", "agent:main:main"))).length).toBe(0);
    expect(shown(assembleIn(g, ctxIn("main", "agent:main:main", "telegram"))).length).toBe(47);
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
        expect({ key, offered: shown(assembleIn(g, ctxIn(holder, key))).length }).toEqual({ key, offered: 0 });
        if (!key.startsWith("agent:scout:")) expect({ key, offered: shown(assembleIn(g, ctxIn(holder, key, "telegram"))).length }).toEqual({ key, offered: 47 });
      }
    }
  });

  it("while any account has peerSessionCrossTalk on, the main session keeps the message channel test too", () => {
    for (const set of [
      (cfg: Record<string, any>) => (cfg.channels.tokenbar.peerSessionCrossTalk = "on"),
      (cfg: Record<string, any>) => (cfg.channels.tokenbar.accounts = { default: {}, other: { peerSessionCrossTalk: "ON" } }),
    ]) {
      const g = gateway();
      expect(shown(assembleIn(g, ctxIn("main", "agent:main:main"))).length).toBe(47);
      set(g.cfg);
      expect(shown(assembleIn(g, ctxIn("main", "agent:main:main"))).length).toBe(0);
      expect(shown(assembleIn(g, ctxIn("main", "agent:main:main", "telegram"))).length).toBeGreaterThan(0);
    }
  });

  it("with a peer-level binding that gives one peer's turns to another agent, the holder's main session still keeps every tool", () => {
    const g = gateway({
      bindings: [
        { agentId: "forge", match: { channel: "tokenbar", accountId: "default", peer: { kind: "direct", id: PEER_ADDRESS } } },
        { agentId: "main", match: { channel: "tokenbar", accountId: "default" } },
      ],
    });
    expect(shown(assembleIn(g, ctxIn("main", "agent:main:main"))).length).toBe(47);
  });

  it("a binding whose session.dmScope keeps the channel in a peer's key (per-channel-peer) changes nothing", () => {
    const g = gateway({ bindings: [{ agentId: "main", match: { channel: "tokenbar", accountId: "default" }, session: { dmScope: "per-channel-peer" } }] });
    expect(shown(assembleIn(g, ctxIn("main", "agent:main:main"))).length).toBe(47);
  });

  it("an agent that does not hold the account still gets none of the account's tools, only tokenbar_account_create", () => {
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
          expect({ dmScope, key, offered: shown(assembleIn(g, ctxIn("main", key))).length }).toEqual({ dmScope, key, offered: 0 });
        }
        expect(shown(assembleIn(g, ctxIn("main", "agent:main:main", "telegram"))).length).toBe(47);
      }
    }
  });

  it("a run on behalf of a peer session (Skill Workshop's review, a sub-agent), or no session key, with the tokenbar message channel", () => {
    const g = gateway();
    for (const key of ["agent:main:internal-session-effects:workshop-review-1", "agent:main:subagent:3f2a", undefined, "global"]) {
      expect({ key, offered: shown(assembleIn(g, ctxIn("main", key))).length }).toEqual({ key, offered: 0 });
    }
  });

  it("a main session key the hand-off routed a peer's turn to keeps the message channel test, whatever the bindings say now", async () => {
    // Its own agent id: what the hand-off learns lasts for this process, so no other test's key is touched.
    const g = gateway({ agents: { entries: { main: {}, relay: {} } }, bindings: [{ agentId: "relay", match: { channel: "tokenbar", accountId: "default" } }] });
    expect(shown(assembleIn(g, ctxIn("relay", "agent:relay:main"))).length).toBe(47);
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
    expect(shown(assembleIn(g, ctxIn("relay", "agent:relay:main"))).length).toBe(0);
    expect(shown(assembleIn(g, ctxIn("relay", "agent:relay:main", "telegram"))).length).toBe(47);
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
