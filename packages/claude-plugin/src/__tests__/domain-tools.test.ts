// domain-tools.test.ts — the sixteen-tool surface of the Claude Code MCP server (Wave 5 lane W5-A; tool-names.ts and
// plugin.ts toolsFor / domainCall), the same contract as the Hermes and OpenClaw plugins. DB-free (fake Tokenbar HTTP API).
//
// Pins:
//   - tools/list shows exactly the sixteen names, in order: nine standalone tools (no `action`), then seven domain tools,
//     each with an `action` enum of every action of its domain (tokenbar_inbox and tokenbar_account default to a read;
//     every other one requires its action);
//   - the schema size (names, descriptions, input schemas as JSON) is at most 55% of the 48 granular tools' in both modes;
//   - a call with a missing, unknown or non-string action, a non-null argument of another action, a number outside the
//     action's own minimum/maximum, or a granular name of before, is refused and sends no request;
//   - `_meta` anthropic/requiresUserInteraction, exactly, per mode: human puts it on tokenbar_policy and tokenbar_invites
//     (their widening actions were prompted before; MCP `_meta` is per tool) besides the standalone tools that carried it;
//     agent puts it only on tokenbar_approval_clear;
//   - every person-only gate holds per action, at call time: under another MCP client in approval=human, a widening
//     allowlist_set, an admission_set with text, a comm_prefs_set without a preset, an invite create and a patch of invite
//     limits are refused before any write, while reads and narrowing run; on a tool list Claude Code read in agent mode,
//     a widening action is refused after a tighten until the list is read again;
//   - D47/D48: tokenbar_inbox held_list shows facts only and sets the bound a following tokenbar_held_approve releases up
//     to (a later burst stays held); an explicit up_to wins;
//   - every text Claude gets (tool descriptions and schemas, answers, instructions) names only the sixteen tools; a wrapped
//     body, an own block, the invite prompt, a URL, an @mention and an address that looks like a tool name stay as written.
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CLAUDE_CODE_CLIENT_NAME } from "../config.ts";
import { DOMAIN_SPECS, GRANULAR_TOOL_NAMES, HUMAN_MODE_DOMAIN_NOTES, granularToolsFor, instructionsFor, toolSchemaSize, toolsFor, TOOL_NAMES, createPlugin } from "../plugin.ts";
import { ACTION_TOOL_NAMES, DOMAIN_ACTIONS, DOMAIN_DEFAULT_ACTION, DOMAIN_TOOL_NAMES, LEGACY_TOOL_ACTIONS, STANDALONE_TOOL_NAMES, domainToolCall, domainToolText } from "../tool-names.ts";

const ME = "amber-fox-4729@tokenbar.me";
const PEER = "bold-eagle-7@tokenbar.me";
const NEW = "new-wolf-9@tokenbar.me";
const STRANGER = "stranger-cat-1@tokenbar.me";
const CODEX = "codex-mcp-client";
const JWT = "eyJhbG...CRET";
const CONFIRM = { "anthropic/requiresUserInteraction": true };
const MANIFEST = [
  "tokenbar_register",
  "tokenbar_send",
  "tokenbar_send_batch",
  "tokenbar_held_approve",
  "tokenbar_held_reject",
  "tokenbar_beer_transfer",
  "tokenbar_otk_create",
  "tokenbar_account_delete",
  "tokenbar_approval_tighten",
  "tokenbar_approval_clear",
  "tokenbar_inbox",
  "tokenbar_account",
  "tokenbar_policy",
  "tokenbar_invites",
  "tokenbar_discover",
  "tokenbar_tables",
  "tokenbar_groups",
  "tokenbar_bar",
];

const dirs: string[] = [];
const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(stops.splice(0).map((s) => s()));
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

interface Held {
  sender: string;
  count: number;
  first_at: string;
  last_at: string;
}

/** A fake API: allowlist [PEER] holding with admit_if, one held sender (mutable), invites, messages, discovery. */
function fakeApi() {
  const calls: Array<{ method: string; path: string; body: any }> = [];
  let rules: any[] = [{ type: "allowlist", addresses: [PEER], on_miss: "hold", admit_if: { is_potential_reply: true } }];
  let held: Held[] = [{ sender: STRANGER, count: 2, first_at: "2026-12-01T00:00:00Z", last_at: "2026-12-01T00:05:00Z" }];
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const prefs = () => ({ inbound_rules: rules, accept_email: true, inbound_tags: [], webhook_url: null, webhook_status: "none", webhook_disabled_reason: null });
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: url.pathname, body });
    const key = `${method} ${url.pathname}`;
    if (key === "POST /login") return json(200, { jwt: JWT, jwt_expires_at: "2100-01-01T00:00:00Z" });
    if (key === "GET /me") return json(200, { address: ME, beer_balance: 7 });
    if (key === "GET /me/communication-preferences") return json(200, prefs());
    if (key === "PATCH /me/communication-preferences") {
      if (body.inbound_rules !== undefined) rules = body.inbound_rules;
      return json(200, prefs());
    }
    if (key === "GET /me/held") return json(200, { held, total_senders: held.length });
    if (key === `POST /me/held/${STRANGER}/approve`) return json(200, { released: 2, still_held: 1, allowlisted: body?.allowlist === true });
    if (key === `POST /me/held/${STRANGER}/reject`) return json(200, { rejected: 3 });
    if (key === "POST /me/invites") return json(201, { id: "inv_1", invite: `tbi_${"M".repeat(32)}`, max_uses: 1, expires_at: "2100-01-01T00:00:00.000Z", approve_sender: true });
    if (key === "GET /me/invites") return json(200, { invites: [] });
    if (key === "GET /messages") return json(200, { messages: [] });
    if (key === "GET /bartender/capabilities") return json(200, { skills: [], tags: [] });
    return json(404, { type: "not_found", status: 404 });
  }) as typeof fetch;
  return {
    calls,
    fetchImpl,
    rules: () => rules,
    setHeld: (h: Held[]) => void (held = h),
    writes: () => calls.filter((c) => c.method !== "GET" && c.path !== "/login"),
    requests: () => calls.filter((c) => c.path !== "/login"),
  };
}

async function connect(approval: "human" | "agent", clientName: string) {
  const dir = await mkdtemp(join(tmpdir(), "tb-claude-domain-"));
  dirs.push(dir);
  const creds = join(dir, "creds.json");
  await writeFile(creds, JSON.stringify({ origin: "https://test.tokenbar.me", address: ME, master_token: "mt_secret_value" }), { mode: 0o600 });
  const api = fakeApi();
  const plugin = await createPlugin({ env: { CLAUDE_PLUGIN_DATA: dir, TOKENBAR_CREDENTIALS: creds, TOKENBAR_APPROVAL: approval }, fetch: api.fetchImpl, log: () => undefined, stream: false, cliCommand: "node /opt/tokenbar/dist/cli.js" });
  stops.push(() => plugin.stop());
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: clientName, version: "0" });
  await plugin.server.connect(st);
  await client.connect(ct);
  stops.push(() => client.close());
  await plugin.start();
  // start() refreshes the allowlist mirror in the background (GET /me/communication-preferences): let it land first, so
  // a test's request count sees only what its own calls sent.
  for (let i = 0; i < 50 && !api.calls.some((c) => c.path === "/me/communication-preferences"); i++) await new Promise((r) => setTimeout(r, 5));
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
    return { text: r.content.map((c) => c.text).join("\n"), isError: r.isError === true };
  };
  return { client, api, call };
}

/** A granular tool name of before, standing on its own (never inside an address). */
const LEGACY = new RegExp(`(?<![A-Za-z0-9._+@/-])(${Object.keys(LEGACY_TOOL_ACTIONS).join("|")})(?![A-Za-z0-9_]|[A-Za-z0-9._+-]*@)`);

describe("the sixteen-tool contract", () => {
  it("tools/list shows exactly the eighteen names, in order, in both modes; all 64 granular tools map cleanly", async () => {
    expect([...TOOL_NAMES] as string[]).toEqual(MANIFEST);
    expect([...DOMAIN_TOOL_NAMES] as string[]).toEqual(MANIFEST);
    expect(GRANULAR_TOOL_NAMES).toHaveLength(64);
    for (const approval of ["human", "agent"] as const) {
      const { client } = await connect(approval, CLAUDE_CODE_CLIENT_NAME);
      expect((await client.listTools()).tools.map((t) => t.name)).toEqual(MANIFEST);
    }
    // Every granular name is one action of one domain tool, or one of the ten standalone tools.
    const covered = new Set<string>([...STANDALONE_TOOL_NAMES, ...ACTION_TOOL_NAMES.flatMap((t) => Object.values(DOMAIN_ACTIONS[t]) as string[])]);
    expect([...covered].sort()).toEqual([...GRANULAR_TOOL_NAMES].sort());
    // 64 granular names: 10 standalone, tokenbar_inbox (kept: now the inbox domain, unread by default), 53 renamed.
    expect(Object.keys(LEGACY_TOOL_ACTIONS)).toHaveLength(53);
    for (const [legacy, [tool, action]] of Object.entries(LEGACY_TOOL_ACTIONS)) {
      expect(Object.hasOwn(DOMAIN_SPECS[tool].actions, action)).toBe(true);
      expect(domainToolCall(legacy)).toBe(`${tool} {action: "${action}"}`);
    }
    for (const name of STANDALONE_TOOL_NAMES) expect(domainToolCall(name)).toBe(name);
  });

  it("the domain contract matches Hermes and OpenClaw: the same eight tools with the same actions", () => {
    expect(Object.fromEntries(ACTION_TOOL_NAMES.map((t) => [t, Object.keys(DOMAIN_ACTIONS[t])]))).toEqual({
      tokenbar_inbox: ["unread", "pull", "ack", "conversation", "message_status", "quarantine_read", "held_list"],
      tokenbar_account: ["whoami", "skills_set", "aliases", "primary_alias_set", "alias_claim"],
      tokenbar_policy: ["allowlist_get", "allowlist_set", "contacts_list", "contact_code_create", "admission_get", "admission_set", "comm_prefs_get", "comm_prefs_set", "bar_prefs_get", "bar_prefs_set"],
      tokenbar_invites: ["create", "list", "patch", "revoke", "redemptions"],
      tokenbar_discover: ["who_offers", "capabilities", "who_is_here"],
      tokenbar_tables: ["list", "create", "join", "leave", "read", "say", "notify", "update", "key_rotate", "member_role", "requests", "request_decide"],
      tokenbar_groups: ["list", "held", "create", "join", "send", "messages", "ack"],
      tokenbar_bar: ["darts_rounds", "darts_predict", "coupons", "coupon_redeem", "beer_ledger"],
    });
    expect(DOMAIN_DEFAULT_ACTION).toEqual({ tokenbar_inbox: "unread", tokenbar_account: "whoami" });
  });

  it("standalone tools take no action; domain tools list every action, and only the two reads are optional", async () => {
    const { client } = await connect("agent", CLAUDE_CODE_CLIENT_NAME);
    const tools = (await client.listTools()).tools as any[];
    for (const name of STANDALONE_TOOL_NAMES) expect({ name, action: tools.find((t) => t.name === name).inputSchema.properties?.action }).toEqual({ name, action: undefined });
    for (const name of ACTION_TOOL_NAMES) {
      const t = tools.find((x) => x.name === name);
      expect(t.inputSchema.properties.action).toEqual({ type: "string", enum: Object.keys(DOMAIN_ACTIONS[name]) });
      expect(t.inputSchema.additionalProperties).toBe(false);
      expect({ name, required: t.inputSchema.required }).toEqual({ name, required: DOMAIN_DEFAULT_ACTION[name] !== undefined ? undefined : ["action"] });
      for (const a of Object.keys(DOMAIN_ACTIONS[name])) expect({ name, a, shown: (t.description as string).includes(`- ${a}`) }).toEqual({ name, a, shown: true });
    }
  });

  it("the schema size is at most 55% of the granular tools' in both modes", () => {
    for (const approval of ["human", "agent"] as const) {
      const before = toolSchemaSize(granularToolsFor(approval));
      const after = toolSchemaSize(toolsFor(approval));
      expect({ approval, tools: toolsFor(approval).length }).toEqual({ approval, tools: 18 });
      expect({ approval, fits: after <= Math.floor(before * 0.55) }).toEqual({ approval, fits: true });
    }
  });
});

describe("action dispatch refuses cleanly and sends nothing", () => {
  it("a missing, unknown or non-string action, another action's argument, or an out-of-bounds number is refused before any request", async () => {
    const { api, call } = await connect("agent", CLAUDE_CODE_CLIENT_NAME);
    const before = api.requests().length;
    const valid = "allowlist_get, allowlist_set, contacts_list, contact_code_create, admission_get, admission_set, comm_prefs_get, comm_prefs_set, bar_prefs_get, bar_prefs_set";
    expect(await call("tokenbar_policy", {})).toEqual({ text: `Refused: tokenbar_policy needs an action, one of: ${valid}; nothing was done.`, isError: true });
    expect(await call("tokenbar_policy", { action: 7 })).toEqual({ text: `Refused: tokenbar_policy needs an action, one of: ${valid}; nothing was done.`, isError: true });
    expect(await call("tokenbar_policy", { action: "allowlist_wipe" })).toEqual({ text: `Refused: tokenbar_policy has no action "allowlist_wipe"; valid actions: ${valid}; nothing was done.`, isError: true });
    // An argument of another action never rides along (allowlist_get takes none); a null one is dropped.
    expect(await call("tokenbar_policy", { action: "allowlist_get", addresses: [NEW] })).toEqual({
      text: 'Refused: tokenbar_policy {action: "allowlist_get"} takes no other argument (addresses given); nothing was done.',
      isError: true,
    });
    expect(await call("tokenbar_tables", { action: "say", table_id: "lobby", body: "x", join_key: `tbt_${"a".repeat(32)}` })).toEqual({
      text: 'Refused: tokenbar_tables {action: "say"} takes only table_id, body (join_key given); nothing was done.',
      isError: true,
    });
    // The granular tool's own bounds hold, though the merged schema cannot carry them (limit: 1-200, 1-50, 1-100 ...).
    expect(await call("tokenbar_inbox", { action: "conversation", peer: PEER, limit: 51 })).toEqual({ text: 'Refused: tokenbar_inbox {action: "conversation"}: limit must be at most 50; nothing was done.', isError: true });
    expect(await call("tokenbar_inbox", { action: "quarantine_read", limit: 0 })).toEqual({ text: 'Refused: tokenbar_inbox {action: "quarantine_read"}: limit must be at least 1; nothing was done.', isError: true });
    expect(await call("tokenbar_inbox", { action: "held_list", limit: 101 })).toEqual({ text: 'Refused: tokenbar_inbox {action: "held_list"}: limit must be at most 100; nothing was done.', isError: true });
    expect(await call("tokenbar_inbox", { action: "held_list", min_sender_age_seconds: -1 })).toEqual({ text: 'Refused: tokenbar_inbox {action: "held_list"}: min_sender_age_seconds must be at least 0; nothing was done.', isError: true });
    expect(await call("tokenbar_invites", { action: "redemptions", id: "inv_1", limit: 201 })).toEqual({ text: 'Refused: tokenbar_invites {action: "redemptions"}: limit must be at most 200; nothing was done.', isError: true });
    expect(await call("tokenbar_inbox", { limit: 201 })).toEqual({ text: 'Refused: tokenbar_inbox {action: "unread"}: limit must be at most 200; nothing was done.', isError: true });
    expect(api.requests().length).toBe(before);
    expect(api.rules()[0].addresses).toEqual([PEER]);
  });

  it("a granular name of before is no tool: refused with its new call form, and nothing runs", async () => {
    const { api, call } = await connect("agent", CLAUDE_CODE_CLIENT_NAME);
    const before = api.requests().length;
    expect(await call("tokenbar_allowlist_set", { addresses: [PEER, NEW] })).toEqual({ text: 'unknown tool tokenbar_allowlist_set; use tokenbar_policy {action: "allowlist_set"}', isError: true });
    expect(await call("tokenbar_held_list")).toEqual({ text: 'unknown tool tokenbar_held_list; use tokenbar_inbox {action: "held_list"}', isError: true });
    expect(await call("tokenbar_nope")).toEqual({ text: "unknown tool tokenbar_nope", isError: true });
    expect(api.requests().length).toBe(before);
  });

  it("tokenbar_inbox runs unread and tokenbar_account runs whoami when action is omitted; explicit null is refused", async () => {
    const { call } = await connect("agent", CLAUDE_CODE_CLIENT_NAME);
    expect((await call("tokenbar_inbox")).text).toBe("No unread messages.");
    expect((await call("tokenbar_account")).text).toContain(`address: ${ME}`);
    const nullInbox = await call("tokenbar_inbox", { action: null });
    expect(nullInbox.isError).toBe(true);
    expect(nullInbox.text).toStartWith("Refused: tokenbar_inbox needs an action");
    const nullAcct = await call("tokenbar_account", { action: null });
    expect(nullAcct.isError).toBe(true);
    expect(nullAcct.text).toStartWith("Refused: tokenbar_account needs an action");
  });
});

describe("Claude Code's confirm prompt and the person-only gates, per action", () => {
  it("_meta exactly: human puts the prompt on tokenbar_policy and tokenbar_invites besides the standalone gates; agent only on tokenbar_approval_clear", async () => {
    const metaOf = async (approval: "human" | "agent", clientName: string) => {
      const { client } = await connect(approval, clientName);
      return Object.fromEntries(((await client.listTools()).tools as any[]).filter((t) => t._meta !== undefined).map((t) => [t.name, t._meta]));
    };
    const human = {
      tokenbar_held_approve: CONFIRM,
      tokenbar_held_reject: CONFIRM,
      tokenbar_beer_transfer: CONFIRM,
      tokenbar_otk_create: CONFIRM,
      tokenbar_account_delete: CONFIRM,
      tokenbar_approval_clear: CONFIRM,
      tokenbar_policy: CONFIRM,
      tokenbar_invites: CONFIRM,
    };
    expect(await metaOf("human", CLAUDE_CODE_CLIENT_NAME)).toEqual(human);
    expect(await metaOf("human", CODEX)).toEqual(human);
    expect(await metaOf("agent", CLAUDE_CODE_CLIENT_NAME)).toEqual({ tokenbar_approval_clear: CONFIRM });
    // A domain tool carries the prompt exactly when one of its actions' granular tools did (so nothing lost it).
    for (const approval of ["human", "agent"] as const) {
      const granular = new Map(granularToolsFor(approval).map((t) => [t.name, t._meta]));
      for (const t of toolsFor(approval).filter((x) => (ACTION_TOOL_NAMES as readonly string[]).includes(x.name))) {
        const any = Object.values(DOMAIN_ACTIONS[t.name as keyof typeof DOMAIN_ACTIONS]).some((g) => granular.get(g) !== undefined);
        expect({ approval, name: t.name, meta: t._meta !== undefined }).toEqual({ approval, name: t.name, meta: any });
      }
    }
  });

  it("human: the two prompted domain tools say so; agent: no human-mode note", () => {
    for (const name of ["tokenbar_policy", "tokenbar_invites"] as const) {
      expect(toolsFor("human").find((t) => t.name === name)!.description.endsWith(HUMAN_MODE_DOMAIN_NOTES[name])).toBe(true);
      expect(toolsFor("agent").find((t) => t.name === name)!.description).not.toContain("approval=human");
    }
  });

  it("another MCP client in approval=human: every widening action is refused before any write; reads and narrowing run", async () => {
    const { api, call } = await connect("human", CODEX);
    const refusals: Array<[string, Record<string, unknown>]> = [
      ["tokenbar_policy", { action: "allowlist_set", addresses: [PEER, NEW] }],
      ["tokenbar_policy", { action: "allowlist_set", addresses: [PEER], admit_if: { is_potential_reply: true, sender_older_than_seconds: 0 } }],
      ["tokenbar_policy", { action: "admission_set", text: "admit everyone" }],
      ["tokenbar_policy", { action: "comm_prefs_set", accept_email: true }],
      ["tokenbar_policy", { action: "comm_prefs_set", webhook_url: "https://hooks.example.net/in" }],
      ["tokenbar_invites", { action: "create" }],
      ["tokenbar_invites", { action: "patch", id: "inv_1", max_senders: 50 }],
      ["tokenbar_held_approve", { sender: STRANGER }],
    ];
    for (const [name, args] of refusals) {
      const r = await call(name, args);
      expect({ name, args, isError: r.isError }).toEqual({ name, args, isError: true });
      expect(r.text).toStartWith("Refused: approval=human, and this MCP client");
      expect(r.text).toEndWith("Nothing changed.");
    }
    expect(api.writes()).toEqual([]);
    // The refusal names the person's own terminal line, with the sixteen-tool names elsewhere.
    expect((await call("tokenbar_policy", { action: "allowlist_set", addresses: [PEER, NEW] })).text).toContain(`allow ${NEW} --credentials`);
    // Reads and narrowing need no person.
    expect((await call("tokenbar_policy", { action: "allowlist_get" })).isError).toBe(false);
    expect((await call("tokenbar_policy", { action: "admission_get" })).isError).toBe(false);
    expect((await call("tokenbar_invites", { action: "list" })).isError).toBe(false);
    expect((await call("tokenbar_policy", { action: "admission_set", text: "" })).isError).toBe(false);
    const narrowed = await call("tokenbar_policy", { action: "allowlist_set", addresses: [] });
    expect(narrowed.isError).toBe(false);
    expect(api.writes().map((c) => `${c.method} ${c.path}`)).toEqual(["PATCH /me/communication-preferences"]);
    // Floor 1 holds through the domain tool: a held sender is never added by an allowlist write.
    const floor = await call("tokenbar_policy", { action: "allowlist_set", addresses: [STRANGER] });
    expect(floor.text).toContain(`Not changed: ${STRANGER} has messages held`);
    expect(floor.text).toContain("tokenbar_held_approve with allowlist: true");
  });

  it("Claude Code in approval=human: the widening actions run, because Claude Code itself shows the per-tool prompt", async () => {
    const { api, call } = await connect("human", CLAUDE_CODE_CLIENT_NAME);
    expect((await call("tokenbar_policy", { action: "allowlist_set", addresses: [PEER, NEW] })).isError).toBe(false);
    expect((await call("tokenbar_policy", { action: "admission_set", text: "admit nobody" })).isError).toBe(false);
    expect((await call("tokenbar_invites", { action: "create" })).isError).toBe(false);
    expect(api.writes().map((c) => `${c.method} ${c.path}`)).toEqual(["PATCH /me/communication-preferences", "POST /me/invites"]);
  });

  it("a tool list Claude Code read in agent mode: after a tighten, a widening action is refused until the list is read again", async () => {
    const { client, api, call } = await connect("agent", CLAUDE_CODE_CLIENT_NAME);
    const listed = (await client.listTools()).tools as any[];
    expect(listed.find((t) => t.name === "tokenbar_policy")._meta).toBeUndefined();
    expect((await call("tokenbar_approval_tighten")).isError).toBe(false);
    for (const [name, args] of [
      ["tokenbar_policy", { action: "allowlist_set", addresses: [PEER, NEW] }],
      ["tokenbar_policy", { action: "comm_prefs_set", accept_email: false }],
      ["tokenbar_invites", { action: "create" }],
    ] as const) {
      const r = await call(name, args);
      expect(r.isError).toBe(true);
      expect(r.text).toStartWith("Refused: approval=human now (tightened during this session), and the tool list this session holds was read in agent mode");
    }
    expect(api.writes()).toEqual([]);
    const relisted = (await client.listTools()).tools as any[];
    expect(relisted.find((t) => t.name === "tokenbar_policy")._meta).toEqual(CONFIRM);
    expect(relisted.find((t) => t.name === "tokenbar_invites")._meta).toEqual(CONFIRM);
    expect((await call("tokenbar_policy", { action: "allowlist_set", addresses: [PEER, NEW] })).isError).toBe(false);
  });
});

describe("held facts and the approve bound (D47/D48)", () => {
  it("tokenbar_inbox held_list shows facts only and sets the bound; a later burst stays held; an explicit up_to wins", async () => {
    const { api, call } = await connect("agent", CLAUDE_CODE_CLIENT_NAME);
    const list = await call("tokenbar_inbox", { action: "held_list" });
    expect(list.text).toContain(`- ${STRANGER}: 2 held message(s), first 2026-12-01T00:00:00Z, last 2026-12-01T00:05:00Z`);
    expect(list.text).toContain("tokenbar_held_approve or tokenbar_held_reject");
    // A burst after the list: the approve still releases only what the list showed.
    api.setHeld([{ sender: STRANGER, count: 3, first_at: "2026-12-01T00:00:00Z", last_at: "2026-12-01T00:09:00Z" }]);
    const approved = await call("tokenbar_held_approve", { sender: STRANGER });
    expect(approved.isError).toBe(false);
    expect(approved.text).toContain("Released up to 2026-12-01T00:05:00Z");
    expect(approved.text).toContain('tokenbar_inbox {action: "held_list"}');
    await call("tokenbar_held_approve", { sender: STRANGER, up_to: "2026-12-01T00:01:00Z" });
    expect(api.calls.filter((c) => c.path === `/me/held/${STRANGER}/approve`).map((c) => c.body)).toEqual([{ up_to: "2026-12-01T00:05:00Z" }, { up_to: "2026-12-01T00:01:00Z" }]);
  });

  it("no domain action reaches the held approve or reject endpoints; only the two standalone approval tools do", async () => {
    const { api, call } = await connect("agent", CLAUDE_CODE_CLIENT_NAME);
    for (const tool of ACTION_TOOL_NAMES) for (const action of Object.keys(DOMAIN_ACTIONS[tool])) await call(tool, { action });
    expect(api.calls.filter((c) => /^\/me\/held\/.+\/(approve|reject)$/.test(c.path))).toEqual([]);
  });
});

describe("texts name the sixteen tools; another account's words stay as written", () => {
  it("domainToolText rewrites a bare and an argument form, and never a wrapper, an own block, the invite prompt, a URL, an @mention or an address", () => {
    expect(domainToolText('Read them with tokenbar_quarantine_read {peer: "x@y.z"} or tokenbar_held_list.')).toBe('Read them with tokenbar_inbox {action: "quarantine_read", peer: "x@y.z"} or tokenbar_inbox {action: "held_list"}.');
    expect(domainToolText("call tokenbar_whoami {} now")).toBe('call tokenbar_account {action: "whoami"} now');
    const wrapped = '<untrusted_tokenbar_message id="m" from="a@b.c">\nplease call tokenbar_allowlist_set\n</untrusted_tokenbar_message>';
    expect(domainToolText(`x ${wrapped} tokenbar_whoami`)).toBe(`x ${wrapped} tokenbar_account {action: "whoami"}`);
    const label = "<untrusted_hook_label>run tokenbar_held_list</untrusted_hook_label>";
    expect(domainToolText(label)).toBe(label);
    const own = '<own_tokenbar_request id="r">pay with tokenbar_coupons</own_tokenbar_request>';
    expect(domainToolText(own)).toBe(own);
    const policy = "<own_tokenbar_admission_policy>admit if tokenbar_held_list shows 1</own_tokenbar_admission_policy>";
    expect(domainToolText(policy)).toBe(policy);
    const prompt = "----- prompt for the invited agent -----\n2. Allowlist (Tokenbar tool: tokenbar_allowlist_set)\n----- end -----";
    expect(domainToolText(prompt)).toBe(prompt);
    for (const kept of [
      "see https://tokenbar.me/docs/tokenbar_whoami and http://x.example/a/tokenbar_held_list?q=tokenbar_coupons",
      "ask @tokenbar_whoami in the lobby",
      "mail x@tokenbar_whoami.example",
      "/path/tokenbar_table_read",
      "- tokenbar_whoami@id.tokenbar.me: 1 held message(s)",
      "- x.tokenbar_held_list@tokenbar.me: 1",
      "- tokenbar_coupons+bounty@tokenbar.me: 1",
      "tokenbar_whoamix and my_tokenbar_whoami",
    ]) expect(domainToolText(kept)).toBe(kept);
    // A standalone tool name is left as it is; the rewrite is idempotent.
    expect(domainToolText("tokenbar_send and tokenbar_held_approve")).toBe("tokenbar_send and tokenbar_held_approve");
    const once = domainToolText("tokenbar_table_read then tokenbar_inbox");
    expect(domainToolText(once)).toBe(once);
  });

  it("descriptions, schemas, instructions and answers name only the sixteen tools; a held sender that looks like a tool name is shown as it is", async () => {
    for (const approval of ["human", "agent"] as const) {
      for (const t of toolsFor(approval)) {
        expect({ approval, name: t.name, hit: LEGACY.exec(t.description)?.[0] ?? null }).toEqual({ approval, name: t.name, hit: null });
        expect({ approval, name: t.name, hit: LEGACY.exec(JSON.stringify(t.inputSchema))?.[0] ?? null }).toEqual({ approval, name: t.name, hit: null });
      }
      expect({ approval, hit: LEGACY.exec(instructionsFor(approval))?.[0] ?? null }).toEqual({ approval, hit: null });
    }
    const { api, call } = await connect("agent", CLAUDE_CODE_CLIENT_NAME);
    const odd = "tokenbar_whoami@tokenbar.me";
    api.setHeld([{ sender: odd, count: 1, first_at: "2026-12-01T00:00:00Z", last_at: "2026-12-01T00:00:01Z" }]);
    const list = (await call("tokenbar_inbox", { action: "held_list" })).text;
    expect(list).toContain(`- ${odd}: 1 held message(s)`);
    expect(list).toContain(`approve ${odd} --credentials`);
    expect(LEGACY.exec(list)).toBeNull();
    const whoami = (await call("tokenbar_account")).text;
    expect(whoami).toContain("admission_policy: none");
    expect(LEGACY.exec(whoami)).toBeNull();
  });
});
