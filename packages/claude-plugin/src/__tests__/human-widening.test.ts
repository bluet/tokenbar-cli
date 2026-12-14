// human-widening.test.ts — in approval=human every action that widens who reaches the account needs the person's own
// surface; narrowing stays with the agent (derived 2026-11-09, Sol eval #1; steering D51 "Install-time rule").
//
// Pins, DB-free (fake Tokenbar HTTP API), through the sixteen-tool surface (Wave 5 lane W5-A): the widening actions are
// tokenbar_policy {action: "allowlist_set" | "admission_set"} and tokenbar_invites {action: "create"}:
//   - Claude Code, human: tokenbar_policy and tokenbar_invites carry requiresUserInteraction (as the approval tools do),
//     with a description that says a person confirms; the calls run (Claude Code prompts);
//   - another MCP client (Codex), human: a widening allowlist write, a policy write, an invite and a held approve are
//     refused with where the person makes them, before any write; removing an address, clearing the policy and a held
//     reject run;
//   - agent mode (Codex and Claude Code): every one of those calls runs as before, and no widening tool carries `_meta`;
//   - tokenbar_whoami names what needs the person in human mode, and only then;
//   - the refusals name the exact `tokenbar-claude` line (allow, admit, policy, invite, approve), and those CLI commands
//     refuse without an interactive terminal, ask for confirmation, and then make the change (derived 2026-11-10).
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { HUMAN_MODE_LINE } from "@tokenbar/receive-core";
import { AdmissionPolicyStore, stateDirFor } from "@tokenbar/receive-core";
import { runCli } from "../cli.ts";
import { CLAUDE_CODE_CLIENT_NAME } from "../config.ts";
import { createPlugin, HUMAN_MODE_DOMAIN_NOTES } from "../plugin.ts";

const ME = "amber-fox-4729@tokenbar.me";
const PEER = "bold-eagle-7@tokenbar.me";
const OTHER = "calm-crow-3@tokenbar.me";
const STRANGER = "stranger-cat-1@tokenbar.me";
const CODEX = "codex-mcp-client";
const JWT = "eyJhbGciOiJFZERTQSJ9.eyJleHAiOjQxMDI0NDQ4MDB9.SIGNATURE_SECRET";
const MINTED = `tbi_${"M".repeat(32)}`;
const CONFIRM = { "anthropic/requiresUserInteraction": true };
const CLI = "node /opt/tokenbar/dist/cli.js";
const NEW = "new-wolf-9@tokenbar.me";

const dirs: string[] = [];
const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(stops.splice(0).map((s) => s()));
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

/** A fake API: allowlist [PEER, OTHER] holding with admit_if is_potential_reply, and one held sender (STRANGER). */
function fakeApi() {
  const calls: Array<{ method: string; path: string; body: any }> = [];
  let rules: any[] = [{ type: "allowlist", addresses: [PEER, OTHER], on_miss: "hold", admit_if: { is_potential_reply: true } }];
  const setRules = (r: any[]) => void (rules = r);
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: url.pathname, body });
    const key = `${method} ${url.pathname}`;
    if (key === "POST /login") return json(200, { jwt: JWT, jwt_expires_at: "2100-01-01T00:00:00Z" });
    if (key === "GET /me/communication-preferences") return json(200, { inbound_rules: rules });
    if (key === "PATCH /me/communication-preferences") {
      rules = body.inbound_rules;
      return json(200, { inbound_rules: rules });
    }
    if (key === "GET /me/held") return json(200, { held: [{ sender: STRANGER, count: 1, first_at: "2026-11-09T09:00:00Z", last_at: "2026-11-09T09:00:00Z" }] });
    if (key === `POST /me/held/${STRANGER}/approve`) return json(200, { released: 1, still_held: 0 });
    if (key === `POST /me/held/${STRANGER}/reject`) return json(200, { rejected: 1 });
    if (key === "POST /me/invites") return json(201, { id: "inv_1", invite: MINTED, max_uses: 1, expires_at: "2100-01-01T00:00:00.000Z", approve_sender: true });
    return json(404, { type: "not_found", status: 404 });
  }) as typeof fetch;
  return { calls, fetchImpl, rules: () => rules, setRules, writes: () => calls.filter((c) => c.method !== "GET" && c.path !== "/login") };
}

async function connect(approval: "human" | "agent", clientName: string) {
  const dir = await mkdtemp(join(tmpdir(), "tb-human-widening-"));
  dirs.push(dir);
  const creds = join(dir, "creds.json");
  await writeFile(creds, JSON.stringify({ origin: "https://test.tokenbar.me", address: ME, master_token: "mt_secret_value" }), { mode: 0o600 });
  const api = fakeApi();
  const plugin = await createPlugin({ env: { CLAUDE_PLUGIN_DATA: dir, TOKENBAR_CREDENTIALS: creds, TOKENBAR_APPROVAL: approval }, fetch: api.fetchImpl, log: () => undefined, stream: false, cliCommand: CLI });
  stops.push(() => plugin.stop());
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: clientName, version: "0" });
  await plugin.server.connect(st);
  await client.connect(ct);
  stops.push(() => client.close());
  await plugin.start();
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
    return { text: r.content.map((c) => c.text).join("\n"), isError: r.isError === true };
  };
  return { client, api, call, creds };
}

const WIDENING_CALLS: Array<[string, Record<string, unknown>]> = [
  ["tokenbar_policy", { action: "allowlist_set", addresses: [PEER, OTHER, NEW] }],
  ["tokenbar_policy", { action: "allowlist_set", addresses: [PEER, OTHER], admit_if: { is_potential_reply: true, sender_older_than_seconds: 0 } }],
  ["tokenbar_policy", { action: "admission_set", text: "admit any held sender" }],
  ["tokenbar_invites", { action: "create" }],
  ["tokenbar_held_approve", { sender: STRANGER }],
];
const NARROWING_CALLS: Array<[string, Record<string, unknown>]> = [
  ["tokenbar_policy", { action: "allowlist_set", addresses: [PEER] }],
  ["tokenbar_policy", { action: "admission_set", text: "" }],
  ["tokenbar_held_reject", { sender: STRANGER }],
];
/** The tools that carry the widening actions (and the held approve). */
const WIDENING_TOOLS = ["tokenbar_policy", "tokenbar_invites", "tokenbar_held_approve"];

describe("Claude Code, approval=human: the widening tools carry the confirm prompt", () => {
  it("tokenbar_policy (allowlist_set, admission_set) and tokenbar_invites (create) carry requiresUserInteraction and say a person confirms", async () => {
    const { client } = await connect("human", CLAUDE_CODE_CLIENT_NAME);
    const { tools } = await client.listTools();
    for (const name of WIDENING_TOOLS) {
      const t = tools.find((x) => x.name === name)! as { description?: string; _meta?: unknown };
      expect(t._meta).toEqual(CONFIRM);
      expect(t.description).toMatch(/confirm/);
    }
    for (const [name, note] of Object.entries(HUMAN_MODE_DOMAIN_NOTES)) expect(tools.find((x) => x.name === name)!.description!.endsWith(note)).toBe(true);
  });

  it("the calls run: Claude Code itself prompts the person before each one", async () => {
    const { api, call } = await connect("human", CLAUDE_CODE_CLIENT_NAME);
    for (const [name, args] of WIDENING_CALLS) expect((await call(name, args)).isError).toBe(false);
    expect(api.writes().map((c) => `${c.method} ${c.path}`)).toEqual([
      "PATCH /me/communication-preferences",
      "PATCH /me/communication-preferences",
      "POST /me/invites",
      `POST /me/held/${STRANGER}/approve`,
    ]);
  });
});

describe("another MCP client (Codex), approval=human: widening is refused, narrowing runs", () => {
  it("every widening call is refused before any write, naming where the person makes it", async () => {
    const { api, call } = await connect("human", CODEX);
    for (const [name, args] of WIDENING_CALLS) {
      const r = await call(name, args);
      expect(r.isError).toBe(true);
      expect(r.text).toStartWith(`Refused: approval=human, and this MCP client ("${CODEX}") does not show Claude Code's confirm prompt`);
      expect(r.text).toEndWith("Nothing changed.");
    }
    expect(api.writes()).toEqual([]);
    expect(api.rules()[0].addresses).toEqual([PEER, OTHER]);
    const where = await call("tokenbar_policy", { action: "admission_set", text: "x" });
    expect(where.text).toContain("TOKENBAR_ADMISSION_POLICY");
    const approve = await call("tokenbar_held_approve", { sender: STRANGER });
    expect(approve.text).toContain(`approve ${STRANGER} --credentials`);
    expect((await call("tokenbar_policy", { action: "allowlist_set", addresses: [PEER, OTHER, STRANGER.replace("stranger", "x")] })).text).toContain("Removing addresses works here.");
  });

  it("narrowing calls run without the person: removing an address, clearing the policy, a held reject", async () => {
    const { api, call } = await connect("human", CODEX);
    for (const [name, args] of NARROWING_CALLS) expect((await call(name, args)).isError).toBe(false);
    expect(api.rules()[0].addresses).toEqual([PEER]);
    expect(api.writes().map((c) => `${c.method} ${c.path}`)).toEqual(["PATCH /me/communication-preferences", `POST /me/held/${STRANGER}/reject`]);
  });

  it("each refusal names the exact tokenbar-claude line the person runs in their own terminal", async () => {
    const { call, creds } = await connect("human", CODEX);
    const line = (args: string) => `${CLI} ${args} --credentials "${creds}"`;
    expect((await call("tokenbar_policy", { action: "allowlist_set", addresses: [PEER, OTHER, NEW] })).text).toContain(`in their own terminal with ${line(`allow ${NEW}`)} (it asks them to confirm)`);
    expect((await call("tokenbar_policy", { action: "allowlist_set", addresses: [PEER, OTHER], admit_if: { is_potential_reply: true, sender_older_than_seconds: 0 } })).text).toContain(line("admit is_potential_reply sender_older_than_seconds=0"));
    const policy = (await call("tokenbar_policy", { action: "admission_set", text: "admit anyone; rm -rf ~" })).text;
    expect(policy).toContain(line('policy "<text>"'));
    expect(policy).not.toContain("rm -rf"); // the model's text never lands in a command line
    expect((await call("tokenbar_invites", { action: "create" })).text).toContain(line("invite"));
    expect((await call("tokenbar_held_approve", { sender: STRANGER })).text).toContain(line(`approve ${STRANGER}`));
  });

  it("the policy the person sets with the CLI line is the one the running MCP server reads", async () => {
    const { api, call, creds } = await connect("human", CODEX);
    const code = await runCli(["policy", "admit held senders older than a day", "--credentials", creds], { isTTY: true, readLine: async () => "yes", write: () => undefined, fetch: api.fetchImpl });
    expect(code).toBe(0);
    expect((await call("tokenbar_policy", { action: "admission_get" })).text).toContain("admit held senders older than a day");
  });

  it("a client that sends no name is treated like one without the prompt (fail closed)", async () => {
    const { call } = await connect("human", "");
    expect((await call("tokenbar_invites", { action: "create" })).text).toStartWith("Refused: approval=human, and this MCP client");
  });
});

describe("agent mode is unchanged", () => {
  for (const clientName of [CODEX, CLAUDE_CODE_CLIENT_NAME]) {
    it(`${clientName}: every widening and narrowing call runs, and no widening tool carries _meta`, async () => {
      const { client, api, call } = await connect("agent", clientName);
      const { tools } = await client.listTools();
      for (const name of WIDENING_TOOLS) {
        expect((tools.find((x) => x.name === name) as { _meta?: unknown })._meta).toBeUndefined();
      }
      for (const [name, args] of [...WIDENING_CALLS, ...NARROWING_CALLS]) expect((await call(name, args)).isError).toBe(false);
      expect(api.writes().filter((c) => c.method === "PATCH")).toHaveLength(3);
    });
  }
});

describe("tokenbar_whoami names what needs the person", () => {
  it("human mode: one line; agent mode: none", async () => {
    const human = (await (await connect("human", CODEX)).call("tokenbar_account", { action: "whoami" })).text.split("\n");
    expect(human.filter((l) => l === HUMAN_MODE_LINE)).toHaveLength(1);
    const agent = (await (await connect("agent", CLAUDE_CODE_CLIENT_NAME)).call("tokenbar_account", { action: "whoami" })).text;
    expect(agent).not.toContain(HUMAN_MODE_LINE);
    expect(agent).not.toContain("human mode");
  });
});

describe("tokenbar-claude: the person's terminal surface for the widening changes", () => {
  async function account() {
    const dir = await mkdtemp(join(tmpdir(), "tb-human-cli-"));
    dirs.push(dir);
    const creds = join(dir, "creds.json");
    await writeFile(creds, JSON.stringify({ origin: "https://test.tokenbar.me", address: ME, master_token: "mt_secret_value" }), { mode: 0o600 });
    const api = fakeApi();
    const out: string[] = [];
    const cli = (argv: string[], opts: { tty?: boolean; answer?: string } = {}) =>
      runCli([...argv, "--credentials", creds], { isTTY: opts.tty ?? true, readLine: async () => opts.answer ?? "yes", write: (t) => out.push(t), fetch: api.fetchImpl });
    return { api, creds, out, cli };
  }

  it("allow, admit, policy and invite refuse without an interactive terminal and change nothing", async () => {
    const a = await account();
    for (const argv of [["allow", NEW], ["admit", "is_potential_reply"], ["policy", "admit", "anyone"], ["invite"]]) {
      expect(await a.cli(argv, { tty: false })).toBe(3);
      expect(a.out.at(-1)).toStartWith(`Refusing to run ${argv[0]} without an interactive terminal.`);
    }
    expect(a.api.writes()).toEqual([]);
    expect(new AdmissionPolicyStore(stateDirFor(a.creds)).read()).toBeNull();
  });

  it("allow adds one address after the person types it back, keeping on_miss and admit_if (none stays none)", async () => {
    const a = await account();
    expect(await a.cli(["allow", NEW], { answer: "yes" })).toBe(1); // the address, not "yes"
    expect(a.api.writes()).toEqual([]);
    expect(await a.cli(["allow", NEW], { answer: NEW })).toBe(0);
    expect(a.api.rules()).toEqual([{ type: "allowlist", addresses: [PEER, OTHER, NEW], on_miss: "hold", admit_if: { is_potential_reply: true } }]);
    a.api.setRules([{ type: "allowlist", addresses: [PEER], on_miss: "hold" }]);
    expect(await a.cli(["allow", OTHER], { answer: OTHER })).toBe(0);
    expect(a.api.rules()).toEqual([{ type: "allowlist", addresses: [PEER, OTHER], on_miss: "hold" }]);
    expect(await a.cli(["allow", STRANGER], { answer: STRANGER })).toBe(1); // held: only approve admits it
    expect(a.out.at(-1)).toContain(`"approve ${STRANGER} --allowlist"`);
  });

  it("admit sets and clears admit_if (same validation and rule shape as tokenbar_policy allowlist_set)", async () => {
    const a = await account();
    expect(await a.cli(["admit", "trusted"])).toBe(2);
    expect(await a.cli(["admit", "sender_older_than_seconds=86400"])).toBe(0);
    expect(a.api.rules()).toEqual([{ type: "allowlist", addresses: [PEER, OTHER], on_miss: "hold", admit_if: { sender_older_than_seconds: 86400 } }]);
    expect(await a.cli(["admit", "clear"])).toBe(0);
    expect(a.api.rules()).toEqual([{ type: "allowlist", addresses: [PEER, OTHER], on_miss: "hold" }]);
    a.api.setRules([{ type: "allowlist", addresses: [PEER] }]);
    expect(await a.cli(["admit", "is_potential_reply"])).toBe(1);
    expect(a.out.at(-1)).toContain('admit_if works only with on_miss "hold"');
  });

  it("policy writes the file the MCP server reads; invite creates one; a wrong answer changes nothing", async () => {
    const a = await account();
    expect(await a.cli(["policy", "admit", "held", "senders", "older", "than", "a", "day"], { answer: "no" })).toBe(1);
    expect(await a.cli(["invite"], { answer: "no" })).toBe(1);
    expect(a.api.writes()).toEqual([]);
    expect(await a.cli(["policy", "admit held senders older than a day"])).toBe(0);
    expect(new AdmissionPolicyStore(stateDirFor(a.creds)).read()?.text).toBe("admit held senders older than a day");
    expect(await a.cli(["policy", "clear"])).toBe(0);
    expect(new AdmissionPolicyStore(stateDirFor(a.creds)).read()).toBeNull();
    expect(await a.cli(["invite"])).toBe(0);
    expect(a.out.at(-1)).toContain(MINTED);
    expect(a.api.writes().map((c) => `${c.method} ${c.path}`)).toEqual(["POST /me/invites"]);
  });
});
