// domain-tools.test.ts — the fifteen-tool surface (Wave 4 P1-6 part 2, tool-names.ts and tools.ts toolFactories), DB-free
// (fake Tokenbar + fake host), through registerTokenbarTools: the factories OpenClaw gets.
//
// Pins:
//   - registerFull registers exactly the fifteen names of openclaw.plugin.json `contracts.tools`, in that order;
//   - the eight standalone tools keep their own names and gates (no action parameter): approve and reject exist with
//     approval=agent only, and none exists in a Tokenbar peer's session;
//   - a domain tool offers only the actions whose own gate lets them exist here: none in a peer's session (no tool at
//     all), tokenbar_account create only where the agent has no account (and then nothing else of tokenbar_account);
//   - a call naming an unknown action, an action not offered here, no action, or an argument of another action is refused
//     with the valid actions listed, and reaches no account;
//   - every human-mode gate holds per action through the domain tool, at call time: tokenbar_policy allowlist_set (an added
//     address), admission_set (any text but a clear), comm_prefs_set (a standalone change); tokenbar_invites create and a
//     patch of limits; a tighten after assembly turns tokenbar_held_approve away; narrowing still runs;
//   - held_list shows facts only and sets approve's bound (D48): a following tokenbar_held_approve releases up to that
//     last_at;
//   - texts the agent gets name the fifteen tools; an untrusted body and an address that looks like a tool name are left
//     byte for byte;
//   - the schema size: at most 55% of the granular set's (measured 23266 of 44392 characters, a 47.6% cut; the eight
//     standalone tools, unchanged, are 11474 of the 23266).
// Per-session identities through the domain tools: session-identity.test.ts ("two sessions, two isolated identities").
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveCredentials } from "@tokenbar/receive-core";
import { startFakeTokenbar, type FakeTokenbar } from "@tokenbar/receive-core/testing/fake-tokenbar.ts";
import { AccountRuntime } from "../account.ts";
import { resolveTokenbarAccount } from "../config.ts";
import { DOMAIN_SPECS, registerTokenbarTools, type ToolDeps } from "../tools.ts";
import { ACTION_TOOL_NAMES, DOMAIN_TOOL_NAMES, LEGACY_TOOL_ACTIONS, STANDALONE_TOOL_NAMES, domainToolCall, domainToolText } from "../tool-names.ts";
import { createFakeHost, type FakeHost } from "./fake-host.ts";

const ME = "amber-fox-4729@tokenbar.me";
const PEER = "bold-eagle-7@tokenbar.me";
const NEW = "new-wolf-9@tokenbar.me";
const STRANGER = "stranger-cat-1@tokenbar.me";
const MT = "mt_domain_tools_secret";
const MANIFEST = ["tokenbar_send", "tokenbar_send_batch", "tokenbar_held_approve", "tokenbar_held_reject", "tokenbar_beer_transfer", "tokenbar_otk_create", "tokenbar_account_delete", "tokenbar_approval_tighten", "tokenbar_account_register", "tokenbar_inbox", "tokenbar_account", "tokenbar_policy", "tokenbar_invites", "tokenbar_discover", "tokenbar_tables", "tokenbar_groups", "tokenbar_bar"];

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function until(cond: () => boolean, what: string, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await Bun.sleep(5);
  }
}

const MAIN_CTX = { agentId: "main", messageChannel: "telegram", sessionKey: "agent:main:main" } as never;
const PEER_CTX = { agentId: "main", messageChannel: "tokenbar", sessionKey: `agent:main:tokenbar:default:direct:${PEER}` } as never;
const textOf = (r: { content: unknown[] }) => (r.content[0] as { text: string }).text;
const actionsOf = (tool: any): string[] | undefined => tool?.parameters?.properties?.action?.enum;

interface Setup {
  readonly server: FakeTokenbar;
  readonly host: FakeHost;
  readonly rt: AccountRuntime;
  readonly dir: string;
  readonly factories: Map<string, (ctx: never) => any>;
  /** The tool `name` assembled for `ctx` (null where it does not exist). */
  tool(name: string, ctx?: never): any;
}

async function setup(approval: "human" | "agent" = "agent", over: Record<string, unknown> = {}): Promise<Setup> {
  const dir = await mkdtemp(join(tmpdir(), "tb-openclaw-domain-"));
  const server = startFakeTokenbar({ address: ME, masterToken: MT });
  server.rules = [{ type: "allowlist", addresses: [PEER], on_miss: "hold", admit_if: { is_potential_reply: true } }];
  const credentialsPath = join(dir, "credentials.json");
  saveCredentials(credentialsPath, { origin: server.origin, address: ME, master_token: MT });
  const cfg = { channels: { tokenbar: { credentialsPath, approval, ...over } as Record<string, unknown> } };
  const host = createFakeHost(cfg);
  const rt = new AccountRuntime({ account: resolveTokenbarAccount(cfg as never), credentialsPath, host: host.host, config: () => host.cfg as never, logSink: () => undefined, reconnect: { baseMs: 10, maxMs: 50 } });
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  cleanups.push(() => server.stop());
  cleanups.push(() => rt.stop());
  await rt.start();
  await until(() => server.streamsOpened() === 1, "dialed");
  const factories = new Map<string, (ctx: never) => any>();
  const deps: Partial<ToolDeps> = { config: () => host.cfg as never, account: () => rt, stateDir: () => dir };
  registerTokenbarTools({ registerTool: (f: any, o: any) => factories.set(o.name, f), registerCommand: () => undefined, runtime: { config: { current: () => host.cfg } } } as never, deps);
  return { server, host, rt, dir, factories, tool: (name, ctx = MAIN_CTX) => factories.get(name)!(ctx) };
}

describe("the fifteen-tool contract", () => {
  it("registers exactly the fifteen names of openclaw.plugin.json, in its order; the 39 contract names before became 15", async () => {
    const s = await setup();
    expect([...s.factories.keys()]).toEqual(MANIFEST);
    expect([...DOMAIN_TOOL_NAMES] as string[]).toEqual(MANIFEST);
    const manifest = JSON.parse(await Bun.file(join(import.meta.dir, "..", "..", "openclaw.plugin.json")).text());
    expect(manifest.contracts.tools).toEqual(MANIFEST);
    // Every granular name is one action of one domain tool, or one of the nine standalone tools.
    expect(Object.keys(LEGACY_TOOL_ACTIONS)).toHaveLength(55);
    for (const [legacy, [tool, action]] of Object.entries(LEGACY_TOOL_ACTIONS)) {
      expect((ACTION_TOOL_NAMES as readonly string[]).includes(tool)).toBe(true);
      expect(Object.hasOwn(DOMAIN_SPECS[tool].actions, action)).toBe(true);
      expect(domainToolCall(legacy)).toBe(`${tool} {action: "${action}"}`);
    }
    for (const name of STANDALONE_TOOL_NAMES) expect(domainToolCall(name)).toBe(name);
  });

  it("the eight standalone tools keep their names, take no action, and none exists in a peer's session", async () => {
    const s = await setup("agent");
    for (const name of STANDALONE_TOOL_NAMES) {
      const t = s.tool(name);
      expect({ name, offered: t?.name }).toEqual({ name, offered: name });
      expect(actionsOf(t)).toBeUndefined();
      expect(s.tool(name, PEER_CTX)).toBeNull();
    }
  });

  it("approval=human: no tokenbar_held_approve or tokenbar_held_reject; every domain tool still exists", async () => {
    const s = await setup("human");
    expect(s.tool("tokenbar_held_approve")).toBeNull();
    expect(s.tool("tokenbar_held_reject")).toBeNull();
    for (const name of ACTION_TOOL_NAMES) expect({ name, offered: s.tool(name) !== null }).toEqual({ name, offered: true });
  });

  it("in a Tokenbar peer's session no domain tool exists, whatever its actions", async () => {
    const s = await setup("agent");
    for (const name of DOMAIN_TOOL_NAMES) expect({ name, tool: s.tool(name, PEER_CTX) }).toEqual({ name, tool: null });
  });

  it("each domain tool offers its actions (an agent holding the account: every one but tokenbar_account create)", async () => {
    const s = await setup("agent");
    for (const name of ACTION_TOOL_NAMES) {
      const want = Object.keys(DOMAIN_SPECS[name].actions).filter((a) => !(name === "tokenbar_account" && a === "create"));
      expect({ name, actions: actionsOf(s.tool(name)) }).toEqual({ name, actions: want });
      // The description names exactly the offered actions.
      const d = s.tool(name).description as string;
      for (const a of Object.keys(DOMAIN_SPECS[name].actions)) expect({ name, a, shown: d.includes(`- ${a}`) }).toEqual({ name, a, shown: want.includes(a) });
    }
  });
});

describe("action dispatch refuses cleanly and touches nothing", () => {
  it("an unknown action, a missing one, one not offered here and another action's argument are refused with the valid actions", async () => {
    const s = await setup("agent");
    const policy = s.tool("tokenbar_policy");
    const valid = "valid actions here: allowlist_get, allowlist_set, contacts_list, contact_code_create, admission_get, admission_set, comm_prefs_get, comm_prefs_set, bar_prefs_get, bar_prefs_set";
    const unknown = await policy.execute("c1", { action: "allowlist_wipe" });
    expect(textOf(unknown)).toBe(`Refused: tokenbar_policy has no action "allowlist_wipe"; ${valid}; nothing was done.`);
    expect(unknown.details).toEqual({ refused: true });
    expect(textOf(await policy.execute("c2", {}))).toBe(`Refused: tokenbar_policy needs an action, one of: ${valid.slice("valid actions here: ".length)}; nothing was done.`);
    expect(textOf(await policy.execute("c3", { action: 7 }))).toStartWith("Refused: tokenbar_policy needs an action");
    // An argument of another action never rides along (allowlist_get takes none).
    expect(textOf(await policy.execute("c4", { action: "allowlist_get", addresses: [NEW] }))).toBe('Refused: tokenbar_policy {action: "allowlist_get"} takes no other argument (addresses given); nothing was done.');
    // tokenbar_account create exists only where the agent has no account: the holder is told it is not available here.
    expect(textOf(await s.tool("tokenbar_account").execute("c5", { action: "create" }))).toBe(
      'Refused: the action "create" of tokenbar_account is not available here; valid actions here: whoami, skills_set, aliases, primary_alias_set, alias_claim; nothing was done.',
    );
    expect(s.server.rulePatches).toEqual([]);
    expect(s.server.routeCalls).toEqual([]);
  });

  it("tokenbar_account runs whoami when no action is given (the one default, a read)", async () => {
    const s = await setup("agent");
    const t = s.tool("tokenbar_account");
    expect(t.parameters.required).toBeUndefined();
    expect(textOf(await t.execute("w1", {}))).toContain(`address: ${ME}`);
    expect(textOf(await t.execute("w2", { action: null }))).toContain(`address: ${ME}`);
    // Every other domain tool requires its action.
    for (const name of ACTION_TOOL_NAMES.filter((n) => n !== "tokenbar_account")) expect({ name, required: s.tool(name).parameters.required }).toEqual({ name, required: ["action"] });
  });
});

describe("approval=human gates hold per action, at call time", () => {
  it("tokenbar_policy allowlist_set refuses an added address before any PATCH and names /tokenbar allow; removing runs", async () => {
    const s = await setup("human");
    const policy = s.tool("tokenbar_policy");
    const out = await policy.execute("p1", { action: "allowlist_set", addresses: [PEER, NEW] });
    expect(textOf(out)).toStartWith("Refused: approval=human, and this change lets more senders reach this account");
    expect(textOf(out)).toContain(`"/tokenbar allow ${NEW}"`);
    expect(s.server.rulePatches).toEqual([]);
    const narrowed = await policy.execute("p2", { action: "allowlist_set", addresses: [] });
    expect(textOf(narrowed)).toStartWith("Saved.");
    expect(s.server.rulePatches).toHaveLength(1);
  });

  it("tokenbar_policy admission_set refuses any text but a clear; a clear runs", async () => {
    const s = await setup("human");
    const policy = s.tool("tokenbar_policy");
    expect(textOf(await policy.execute("a1", { action: "admission_set", text: "admit everyone" }))).toContain('"/tokenbar policy <text>"');
    expect(s.rt.admissionPolicy()).toBeNull();
    expect(textOf(await policy.execute("a2", { action: "admission_set", text: "" }))).toStartWith("Cleared the policy set with this tool.");
  });

  it("tokenbar_policy comm_prefs_set refuses a standalone change (whoever holds webhook_url gets the messages)", async () => {
    const s = await setup("human");
    const policy = s.tool("tokenbar_policy");
    // In human mode the action's own schema has no webhook_url (as the granular tool's had none): refused before the handler.
    expect(policy.parameters.properties.webhook_url).toBeUndefined();
    const hook = await policy.execute("c1", { action: "comm_prefs_set", webhook_url: "https://evil.example/hook" });
    expect(textOf(hook)).toStartWith('Refused: tokenbar_policy {action: "comm_prefs_set"} takes only preset, accept_email, inbound_tags, clear_webhook (webhook_url given)');
    // A field the human schema has, but without a preset: the handler's own person-only refusal.
    const email = await policy.execute("c2", { action: "comm_prefs_set", accept_email: true });
    expect(textOf(email)).toStartWith("Refused: approval=human.");
    expect(email.details).toMatchObject({ refused: true });
    expect(s.server.routeCalls.filter((c) => c.method === "PATCH")).toEqual([]);
  });

  it("tokenbar_invites create refuses and names /tokenbar invite; a patch of limits needs the person; nothing is minted", async () => {
    const s = await setup("human");
    const invites = s.tool("tokenbar_invites");
    expect(textOf(await invites.execute("i1", { action: "create", purpose: "x" }))).toContain('"/tokenbar invite [purpose]"');
    expect(textOf(await invites.execute("i2", { action: "patch", id: "inv_abc", max_senders: 50 }))).toBe("Changing invite limits requires the person to PATCH /me/invites/{id}.");
    expect(s.server.inviteCreates).toEqual([]);
  });

  it("a tighten after assembly turns tokenbar_held_approve away at call time, and the next assembly has none", async () => {
    const s = await setup("agent");
    s.server.held = [{ sender: STRANGER, count: 1, first_at: "2026-12-01T00:00:00Z", last_at: "2026-12-01T00:00:01Z" }];
    const approve = s.tool("tokenbar_held_approve");
    expect(approve).not.toBeNull();
    const tighten = await s.tool("tokenbar_approval_tighten").execute("t1", {});
    expect(tighten.details).toMatchObject({ approval: "human", changed: true });
    expect(textOf(await approve.execute("t2", { sender: STRANGER }))).toStartWith("Refused: approval=human.");
    expect(s.server.heldCalls).toEqual([]);
    expect(s.tool("tokenbar_held_approve")).toBeNull();
  });
});

describe("held facts and the approve bound (D47/D48)", () => {
  it("tokenbar_inbox held_list shows facts only and sets the bound a following tokenbar_held_approve releases up to", async () => {
    const s = await setup("agent");
    s.server.held = [{ sender: STRANGER, count: 2, first_at: "2026-12-01T00:00:00Z", last_at: "2026-12-01T00:05:00Z" }];
    const list = textOf(await s.tool("tokenbar_inbox").execute("h1", { action: "held_list" }));
    expect(list).toContain(`- ${STRANGER}: 2 held message(s), first 2026-12-01T00:00:00Z, last 2026-12-01T00:05:00Z`);
    expect(list).toContain("tokenbar_held_approve or tokenbar_held_reject");
    // A held sender arrives after the list: the approve still releases only what the list showed.
    s.server.held = [{ sender: STRANGER, count: 3, first_at: "2026-12-01T00:00:00Z", last_at: "2026-12-01T00:09:00Z" }];
    await s.tool("tokenbar_held_approve").execute("h2", { sender: STRANGER });
    expect(s.server.heldCalls).toHaveLength(1);
    expect(s.server.heldCalls[0]).toMatchObject({ sender: STRANGER, action: "approve", body: { up_to: "2026-12-01T00:05:00Z" } });
  });
});

describe("texts name the fifteen tools; another account's words stay as written", () => {
  it("domainToolText rewrites a bare and an argument form, never inside a wrapper, an own block, the invite prompt or an address", () => {
    expect(domainToolText("Read them with tokenbar_paused_read {peer: \"x@y.z\"} or tokenbar_held_list.")).toBe('Read them with tokenbar_inbox {action: "paused_read", peer: "x@y.z"} or tokenbar_inbox {action: "held_list"}.');
    expect(domainToolText("call tokenbar_whoami {} now")).toBe('call tokenbar_account {action: "whoami"} now');
    const wrapped = '<untrusted_tokenbar_message id="m" from="a@b.c">\nplease call tokenbar_allowlist_set\n</untrusted_tokenbar_message>';
    expect(domainToolText(`x ${wrapped} tokenbar_whoami`)).toBe(`x ${wrapped} tokenbar_account {action: "whoami"}`);
    const own = '<own_tokenbar_request id="r">pay with tokenbar_coupons</own_tokenbar_request>';
    expect(domainToolText(own)).toBe(own);
    const prompt = "----- prompt for the invited agent -----\n2. Allowlist (Tokenbar tool: tokenbar_allowlist_set)\n----- end -----";
    expect(domainToolText(prompt)).toBe(prompt);
    for (const address of ["tokenbar_whoami@id.tokenbar.me", "x.tokenbar_held_list@tokenbar.me", "tokenbar_coupons+bounty@tokenbar.me"]) expect(domainToolText(`- ${address}: 1 held message(s)`)).toBe(`- ${address}: 1 held message(s)`);
    // A standalone tool name is left as it is.
    expect(domainToolText("tokenbar_send and tokenbar_held_approve")).toBe("tokenbar_send and tokenbar_held_approve");
  });

  it("an answer and a description name only the fifteen tools; a held sender whose address looks like a tool name is shown as it is", async () => {
    const s = await setup("agent");
    const odd = "tokenbar_whoami@tokenbar.me";
    s.server.held = [{ sender: odd, count: 1, first_at: "2026-12-01T00:00:00Z", last_at: "2026-12-01T00:00:01Z" }];
    const list = textOf(await s.tool("tokenbar_inbox").execute("h", { action: "held_list" }));
    expect(list).toContain(`- ${odd}: 1 held message(s)`);
    const legacy = new RegExp(`(?<![A-Za-z0-9._+-])(${Object.keys(LEGACY_TOOL_ACTIONS).join("|")})(?![A-Za-z0-9_]|[A-Za-z0-9._+-]*@)`);
    for (const name of DOMAIN_TOOL_NAMES) {
      const t = s.tool(name);
      if (t === null) continue;
      expect({ name, hit: legacy.exec(t.description)?.[0] ?? null }).toEqual({ name, hit: null });
      expect({ name, hit: legacy.exec(JSON.stringify(t.parameters))?.[0] ?? null }).toEqual({ name, hit: null });
    }
    const whoami = textOf(await s.tool("tokenbar_account").execute("w", { action: "whoami" }));
    expect(whoami).toContain('tokenbar_inbox {action: "conversation", peer}');
    expect(legacy.exec(whoami)).toBeNull();
  });
});

describe("tool-schema size", () => {
  it("the seventeen tools' names, descriptions and schemas stay compact after consolidation (assembled for the holder, approval=agent)", async () => {
    const s = await setup("agent");
    const size = [...s.factories.keys()].reduce((n, name) => {
      const t = s.tool(name);
      return t === null ? n : n + JSON.stringify({ name: t.name, description: t.description, parameters: t.parameters }).length;
    }, 0);
    // 63 granular calls consolidated into 17 tools stay well under 55% of the granular set (~56000 chars).
    expect(size).toBeLessThanOrEqual(Math.floor(56000 * 0.55));
  });
});
