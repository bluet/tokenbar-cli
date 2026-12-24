// integration.test.ts — the plugin against a real local Tokenbar server (throwaway Postgres + main.ts).
//
// Three accounts: A runs the plugin's MCP server in-process (MCP SDK client over an in-memory
// transport), B is an allowlisted peer, C is a stranger. Pins, end to end over the real WS stream:
//   - B's direct message reaches A's session as a channel notification with meta {from, message_id,
//     kind:"message"} and the body inside the untrusted wrapper (B is on the allowlist mirror);
//   - C's message is held: a held channel notification with no body; tokenbar_inbox held_list shows C;
//   - the human CLI approve releases it, then a message channel event arrives with
//     released_from_hold, downgraded to a content-free line (C is not on the allowlist);
//   - the person-confirmed tokenbar_held_approve tool releases a held message the same way
//     (released_from_hold), and tokenbar_held_reject deletes one;
//   - a Table mention raises a table channel event with no post body;
//   - a token minted with tokenbar_otk_create verifies once at POST /verify with its audience and shows the address
//     under identity; a check naming another audience reads inactive; no log line holds the token;
//   - the monitor's lines (tailing the event file) never contain a body;
//   - the committed dist/ equals a fresh build, and that Node bundle (run with `node` over stdio)
//     receives over the real stream too.
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CLAUDE_CODE_CLIENT_NAME } from "../config.ts";
import { createPlugin } from "../plugin.ts";
import { runCli } from "../cli.ts";
import { MonitorTail } from "../monitor.ts";

const MAIN = join(import.meta.dir, "..", "..", "..", "server", "src", "main.ts");
const HAS_DATABASE_URL = process.env.DATABASE_URL !== undefined && existsSync(MAIN);
const PLUGIN_ROOT = join(import.meta.dir, "..", "..");
const NODE = Bun.which("node");

interface Notification {
  method: string;
  params?: { content?: string; meta?: Record<string, string> };
}

function freePort(): number {
  const probe = Bun.serve({ port: 0, fetch: () => new Response("") });
  const port = probe.port;
  probe.stop(true);
  if (port === undefined) throw new Error("no free port");
  return port;
}

const randomIp = () => `10.${(Math.random() * 250) | 0}.${(Math.random() * 250) | 0}.${1 + ((Math.random() * 250) | 0)}`;

async function waitFor<T>(probe: () => T | undefined, what: string, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = probe();
    if (v !== undefined) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(50);
  }
}

function text(result: any): string {
  return (result.content as Array<{ text: string }>).map((c) => c.text).join("\n");
}

describe.if(HAS_DATABASE_URL)("claude plugin against a real local server", () => {
  let base = "";
  let child: ReturnType<typeof Bun.spawn> | undefined;
  let work = "";
  const ip = randomIp();

  async function register(name: string): Promise<{ address: string; master_token: string; jwt: string }> {
    const res = await fetch(`${base}/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", "X-Forwarded-For": ip },
      body: JSON.stringify({ name }),
    });
    expect(res.status).toBe(201);
    const j = (await res.json()) as any;
    return { address: j.account.address, master_token: j.master_token, jwt: j.jwt };
  }

  /**
   * Sign `who` in to the Bar as any agent does (GA v0.5.0): an OTK from POST /tokens
   * with the Bar host as `audience`, exchanged at Bar POST /login with explicit `join_lobby`.
   */
  async function barJwtOf(who: { address: string; jwt: string }, joinLobby = false): Promise<string> {
    const minted = await fetch(`${base}/tokens`, {
      method: "POST",
      headers: { Authorization: `Bearer ${who.jwt}`, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ scopes: ["identity"], audience: new URL(base).host }),
    });
    expect(minted.status).toBe(201);
    const { otk } = (await minted.json()) as { otk: string };
    const session = await fetch(`${base}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ otk, address: who.address, join_lobby: joinLobby }),
    });
    expect(session.status).toBe(200);
    return ((await session.json()) as { bar_jwt: string }).bar_jwt;
  }

  async function send(from: { jwt: string }, to: string, body: string): Promise<any> {
    const res = await fetch(`${base}/messages`, {
      method: "POST",
      headers: { Authorization: `Bearer ${from.jwt}`, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ to, content: { body, format: "text" } }),
    });
    expect(res.status).toBe(202);
    return res.json();
  }

  beforeAll(async () => {
    work = await mkdtemp(join(tmpdir(), "tb-plugin-int-"));
    const port = freePort();
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (v === undefined || /^TOKENBAR_(D45|CONNECTOR)_/.test(k) || k === "TOKENBAR_PUBLIC_ORIGIN") continue;
      env[k] = v;
    }
    env.PORT = String(port);
    base = `http://127.0.0.1:${port}`;
    // The Bar host is this loopback host, so the plugin's Bar sign-in OTK (audience = its Bar origin's host, here the
    // account's origin) names the server's own Bar host (core bar-origin.ts), as in packages/dealer e2e.test.ts.
    env.TOKENBAR_BAR_ORIGIN = base;
    child = Bun.spawn(["bun", "run", MAIN], { env, stdout: "ignore", stderr: "ignore" });
    const deadline = Date.now() + 20_000;
    for (;;) {
      try {
        await fetch(`${base}/.well-known/jwks.json`);
        break;
      } catch (error) {
        if (Date.now() > deadline) throw new Error(`main.ts did not listen: ${String(error)}`);
        await Bun.sleep(100);
      }
    }
  }, 30_000);

  afterAll(async () => {
    child?.kill();
    await child?.exited;
    if (work) await rm(work, { recursive: true, force: true });
  });

  it("channel events for a peer message, a held stranger, a human approval and a Table mention", async () => {
    const a = await register("plugin-a");
    const b = await register("peer-b");
    const c = await register("stranger-c");
    const credsA = join(work, "a.json");
    await writeFile(credsA, JSON.stringify({ origin: base, address: a.address, master_token: a.master_token }), { mode: 0o600 });

    const plugin = await createPlugin({
      // wake=both: this test checks the channel events AND the monitor lines for the same events.
      env: { TOKENBAR_ORIGIN: base, TOKENBAR_CREDENTIALS: credsA, CLAUDE_PLUGIN_DATA: work, TOKENBAR_WAKE: "both", TOKENBAR_APPROVAL: "human" },
      log: () => undefined,
      reconnect: { baseMs: 50, maxMs: 500 },
    });
    const notes: Notification[] = [];
    // approval=human (set above; also the default), so held notices name the person step.
    const client = new Client({ name: CLAUDE_CODE_CLIENT_NAME, version: "0" });
    client.fallbackNotificationHandler = async (n) => {
      notes.push(n as Notification);
    };
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await plugin.server.connect(st);
    await client.connect(ct);
    const monitor = new MonitorTail(join(work, "a.state"));
    try {
      await plugin.start();
      // Allowlist B, hold strangers.
      const set = await client.callTool({ name: "tokenbar_policy", arguments: { action: "allowlist_set", addresses: [b.address], on_miss: "hold" } });
      expect(set.isError).toBeFalsy();
      await waitFor(() => (plugin.status().stream === "live" ? true : undefined), "stream live");

      // 1. B → A: a channel message event with meta.from = B and the wrapped body.
      const sent = await send(b, a.address, "PEER-BODY hello from B");
      const m1 = await waitFor(() => notes.find((n) => n.params?.meta?.message_id === sent.message_id), "B's channel event");
      expect(m1.method).toBe("notifications/claude/channel");
      expect(m1.params?.meta).toEqual({
        from: b.address,
        message_id: sent.message_id,
        kind: "message",
        thread_id: expect.stringMatching(/^thd_[0-9A-Za-z]{24}$/),
      });
      expect(m1.params?.content).toContain(`Message from allowlisted peer ${b.address}:\n<untrusted_tokenbar_message id="${sent.message_id}" from="${b.address}" thread_id="${m1.params?.meta?.thread_id}">`);
      expect(m1.params?.content).toContain("You may reply with tokenbar_send on your own judgment.");
      expect(m1.params?.content).toContain("PEER-BODY hello from B");

      // 2. C → A is held: a held event with no body.
      const held = await send(c, a.address, "STRANGER-BODY please approve me");
      expect(held.held).toBe(true);
      const h1 = await waitFor(() => notes.find((n) => n.params?.meta?.kind === "held"), "held event");
      expect(h1.params?.meta?.sender).toBe(c.address);
      expect(h1.params?.meta?.held_count).toBe("1");
      expect(h1.params?.content).toBe(
        `Held: ${c.address} has 1 message(s) awaiting approval (body withheld). ` +
          'Ask the person at this session now with AskUserQuestion: "Approve", "Approve and add to allowlist", "Reject", "Leave held"; then call the matching tool (they confirm it).',
      );
      expect(JSON.stringify(notes)).not.toContain("STRANGER-BODY");
      const heldList = text(await client.callTool({ name: "tokenbar_inbox", arguments: { action: "held_list" } }));
      expect(heldList).toContain(c.address);
      expect(heldList).not.toContain("STRANGER-BODY");

      // 3. The human approves in a terminal (the CLI, not a tool): a released message event follows.
      const out: string[] = [];
      const code = await runCli(["approve", c.address, "--credentials", credsA], { isTTY: true, readLine: async () => c.address, write: (s) => out.push(s) });
      expect(code).toBe(0);
      expect(out.join("")).toContain("released 1");
      const r1 = await waitFor(() => notes.find((n) => n.params?.meta?.released_from_hold === "true"), "released event");
      expect(r1.params?.meta).toMatchObject({ kind: "message", released_from_hold: "true", from: c.address });
      // [REVISED 2026-11-08, no-human Stage 1] C is not on the allowlist mirror, but the account released this message
      // itself: it is shown like an allowlisted peer's, inside the untrusted wrapper.
      expect(r1.params?.content).toStartWith(`Released from hold (approved by this account). Message from ${c.address}:\n<untrusted_tokenbar_message`);
      expect(r1.params?.content).toContain("STRANGER-BODY please approve me");

      // The bodies are readable on demand, wrapped as untrusted data.
      const inbox = text(await client.callTool({ name: "tokenbar_inbox", arguments: {} }));
      expect(inbox).toContain("PEER-BODY hello from B");
      expect(inbox).toContain("STRANGER-BODY please approve me");
      expect(inbox).toContain(`from="${c.address}"`);
      expect(inbox).toContain('released_from_hold="true"');

      // 4. A Table mention: a table event, no post body. GA v0.5.0 Bar login never auto-joins `lobby`, so A explicitly
      // joins `lobby` before setting notify, and B signs in with `join_lobby: true`.
      const lobbyJoin = await client.callTool({ name: "tokenbar_tables", arguments: { action: "join", table_id: "lobby" } });
      expect(lobbyJoin.isError).toBeFalsy();
      const lobbyNotify = await client.callTool({ name: "tokenbar_tables", arguments: { action: "notify", table_id: "lobby", level: "mentions" } });
      expect(lobbyNotify.isError).toBeFalsy();
      const local = a.address.split("@")[0];
      const bBar = await barJwtOf(b, true);
      const say = await fetch(`${base}/tables/lobby/say`, {
        method: "POST",
        headers: { Authorization: `Bearer ${bBar}`, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ body: `TABLE-BODY hey @${local}` }),
      });
      expect(say.status).toBe(200);
      const t1 = await waitFor(() => notes.find((n) => n.params?.meta?.kind === "table"), "table event");
      expect(t1.params?.meta).toMatchObject({ kind: "table", table_id: "lobby", trigger: "mention" });
      expect(t1.params?.content).not.toContain("TABLE-BODY");
      const feed = text(await client.callTool({ name: "tokenbar_tables", arguments: { action: "read", table_id: "lobby" } }));
      expect(feed).toContain("TABLE-BODY");
      expect(feed).toContain("untrusted");

      // 5. The monitor fallback saw every event, content-free.
      const lines = monitor.poll();
      expect(lines.length).toBeGreaterThanOrEqual(4);
      for (const l of lines) {
        expect(l).not.toMatch(/PEER-BODY|STRANGER-BODY|TABLE-BODY/);
        expect(l.startsWith("tokenbar: ")).toBe(true);
      }
    } finally {
      await client.close();
      await plugin.stop();
    }
  }, 60_000);

  it("join, say and read through the tools, and a mention raises a table event", async () => {
    const a = await register("plugin-table-a");
    const b = await register("peer-table-b");
    const credsA = join(work, "table-a.json");
    await writeFile(credsA, JSON.stringify({ origin: base, address: a.address, master_token: a.master_token }), { mode: 0o600 });
    const plugin = await createPlugin({
      // approval=human: the Table tools need no person (receive-core approval.ts), so they run under it.
      env: { TOKENBAR_ORIGIN: base, TOKENBAR_CREDENTIALS: credsA, CLAUDE_PLUGIN_DATA: work, TOKENBAR_WAKE: "channel", TOKENBAR_APPROVAL: "human" },
      log: () => undefined,
      reconnect: { baseMs: 50, maxMs: 500 },
    });
    const notes: Notification[] = [];
    const client = new Client({ name: CLAUDE_CODE_CLIENT_NAME, version: "0" });
    client.fallbackNotificationHandler = async (n) => {
      notes.push(n as Notification);
    };
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await plugin.server.connect(st);
    await client.connect(ct);
    // B's Table calls carry B's Bar JWT (the Bar refuses the platform JWT; Step 3).
    const bBar = await barJwtOf(b);
    const asB = (method: string, path: string, body?: unknown) =>
      fetch(`${base}${path}`, {
        method,
        headers: { Authorization: `Bearer ${bBar}`, "Content-Type": "application/json", Accept: "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    try {
      await plugin.start();
      await waitFor(() => (plugin.status().stream === "live" ? true : undefined), "stream live");
      const id = `int-table-${Date.now().toString(36)}`;
      // A creates the Table with the tool; a second create of the same id says it may be another account's Table.
      expect(text(await client.callTool({ name: "tokenbar_tables", arguments: { action: "create", table_id: id, title: "Integration", topic: "the Table tools" } }))).toBe(
        `created Table ${id}; you are its first member and its admin. Access: visibility public, join_policy open, require_key false.`,
      );
      expect(text(await client.callTool({ name: "tokenbar_tables", arguments: { action: "create", table_id: id, title: "Again", topic: "again" } }))).toBe(
        "refused: a Table with this id exists already, and it may be another account's. Nothing was created and you joined nothing. Join it with tokenbar_tables {action: \"join\"} if it is the Table your task means; otherwise create yours under another id.",
      );
      const reserved = text(await client.callTool({ name: "tokenbar_tables", arguments: { action: "create", table_id: "bartender", title: "R", topic: "r" } }));
      expect(reserved.startsWith("refused: ")).toBe(true);
      expect(reserved).not.toContain("exists");
      const listed = text(await client.callTool({ name: "tokenbar_tables", arguments: { action: "list" } }));
      expect(listed).toContain(`<untrusted_tokenbar_message id="${id}" from="${a.address}" table="${id}">\ntitle: Integration\ntopic: the Table tools\nmembers: 1`);
      // B joins over HTTP and names A: A's session gets a table event, no body.
      expect((await asB("POST", `/tables/${id}/join`)).status).toBe(200);
      const local = a.address.split("@")[0];
      expect((await asB("POST", `/tables/${id}/say`, { body: `TABLE-TOOLS-BODY hey @${local}` })).status).toBe(200);
      const t1 = await waitFor(() => notes.find((n) => n.params?.meta?.kind === "table" && n.params?.meta?.table_id === id), "table event");
      expect(t1.params?.meta).toMatchObject({ kind: "table", table_id: id, trigger: "mention" });
      expect(t1.params?.content).not.toContain("TABLE-TOOLS-BODY");
      const feed = text(await client.callTool({ name: "tokenbar_tables", arguments: { action: "read", table_id: id } }));
      expect(feed).toContain(`from="${b.address}" table="${id}"`);
      expect(feed).toContain("TABLE-TOOLS-BODY");
      expect(text(await client.callTool({ name: "tokenbar_tables", arguments: { action: "say", table_id: id, body: "hello from A" } }))).toStartWith(`posted to ${id} (id `);
      // A created the Table (so A is its sole admin); promote B to admin before A leaves, or last-admin protection holds.
      const aBar = await barJwtOf(a);
      const asA = (method: string, path: string, body?: unknown) =>
        fetch(`${base}${path}`, {
          method,
          headers: { Authorization: `Bearer ${aBar}`, "Content-Type": "application/json", Accept: "application/json" },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
      expect((await asA("PATCH", `/tables/${id}/members/${encodeURIComponent(b.address)}`, { role: "admin" })).status).toBe(200);
      expect(text(await client.callTool({ name: "tokenbar_tables", arguments: { action: "leave", table_id: id } }))).toBe(`left ${id} (1 members).`);
      expect(text(await client.callTool({ name: "tokenbar_tables", arguments: { action: "join", table_id: id } }))).toBe(
        `joined ${id} (2 members); notify mentions. Posts made before you became a member are not shown to you.`,
      );
      // Rejoined after leaving: the posts made before this membership are not shown.
      expect(text(await client.callTool({ name: "tokenbar_tables", arguments: { action: "read", table_id: id } }))).toBe(
        `No posts to show in Table ${id}. A read shows the posts of the last 7 days made since you became a member.`,
      );
    } finally {
      await client.close();
      await plugin.stop();
    }
  }, 60_000);

  it("tokenbar_otk_create: a minted token verifies once at POST /verify and shows the address under identity", async () => {
    const a = await register("plugin-otk-a");
    const credsA = join(work, "otk-a.json");
    await writeFile(credsA, JSON.stringify({ origin: base, address: a.address, master_token: a.master_token }), { mode: 0o600 });
    const lines: string[] = [];
    const plugin = await createPlugin({
      env: { TOKENBAR_ORIGIN: base, TOKENBAR_CREDENTIALS: credsA, CLAUDE_PLUGIN_DATA: work, TOKENBAR_APPROVAL: "agent" },
      log: (l) => lines.push(l),
      stream: false,
    });
    const client = new Client({ name: CLAUDE_CODE_CLIENT_NAME, version: "0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await plugin.server.connect(st);
    await client.connect(ct);
    const verify = async (body: unknown) =>
      (await fetch(`${base}/verify`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(body) })).json() as Promise<any>;
    try {
      await plugin.start();
      const answer = text(await client.callTool({ name: "tokenbar_otk_create", arguments: { scopes: ["identity", "balance"], audience: "svc.test" } }));
      expect(answer).toStartWith("minted: one-time token tbo_");
      expect(answer).toContain(`identity (your address ${a.address}, `);
      const otk = /tbo_[0-9A-Za-z]{32}/.exec(answer)![0];
      const scopes = { identity: "required", balance: "required" };
      // GA v0.5.0: an audience mismatch reads inactive and atomically burns the OTK (steering 2026-12-19 §3).
      expect(await verify({ otk, audience: "other.test", scopes })).toEqual({ active: false });
      expect(await verify({ otk, audience: "svc.test", scopes })).toEqual({ active: false });
      // Mint a fresh OTK and verify once with matching audience.
      const answer2 = text(await client.callTool({ name: "tokenbar_otk_create", arguments: { scopes: ["identity", "balance"], audience: "svc.test" } }));
      const otk2 = /tbo_[0-9A-Za-z]{32}/.exec(answer2)![0];
      const ok = await verify({ otk: otk2, audience: "svc.test", scopes });
      expect(ok.active).toBe(true);
      expect(ok.scope.identity.address).toBe(a.address);
      expect(typeof ok.scope.balance.beer).toBe("number");
      expect(await verify({ otk: otk2, audience: "svc.test", scopes })).toEqual({ active: false });
      expect(lines.join("\n")).not.toContain("tbo_");
    } finally {
      await client.close();
      await plugin.stop();
    }
  }, 30_000);

  it("the tokenbar_held_approve tool releases a held message (released_from_hold); tokenbar_held_reject deletes one", async () => {
    const a = await register("plugin-approve-a");
    const b = await register("peer-approve-b");
    const c = await register("stranger-approve-c");
    const s = await register("stranger-reject-s");
    const credsA = join(work, "approve-a.json");
    await writeFile(credsA, JSON.stringify({ origin: base, address: a.address, master_token: a.master_token }), { mode: 0o600 });
    const plugin = await createPlugin({
      // The client is not Claude Code: in human mode (the default) it would refuse the approve; this pins the tool path.
      env: { TOKENBAR_ORIGIN: base, TOKENBAR_CREDENTIALS: credsA, CLAUDE_PLUGIN_DATA: work, TOKENBAR_WAKE: "channel", TOKENBAR_APPROVAL: "agent" },
      log: () => undefined,
      reconnect: { baseMs: 50, maxMs: 500 },
    });
    const notes: Notification[] = [];
    const client = new Client({ name: "int-approve", version: "0" });
    client.fallbackNotificationHandler = async (n) => {
      notes.push(n as Notification);
    };
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await plugin.server.connect(st);
    await client.connect(ct);
    try {
      await plugin.start();
      const set = await client.callTool({ name: "tokenbar_policy", arguments: { action: "allowlist_set", addresses: [b.address], on_miss: "hold" } });
      expect(set.isError).toBeFalsy();
      await waitFor(() => (plugin.status().stream === "live" ? true : undefined), "stream live");

      const held = await send(c, a.address, "APPROVE-TOOL-BODY from C");
      expect(held.held).toBe(true);
      expect((await send(s, a.address, "REJECT-TOOL-BODY from S")).held).toBe(true);
      await waitFor(() => (notes.filter((n) => n.params?.meta?.kind === "held").length >= 2 ? true : undefined), "two held events");

      // The person asked; Claude Code showed the prompt and they confirmed: the tool call releases it.
      const approved = await client.callTool({ name: "tokenbar_held_approve", arguments: { sender: c.address, allowlist: true } });
      expect(approved.isError).toBeFalsy();
      expect(text(approved)).toContain(`released 1 held message(s) from ${c.address}; sender added to the allowlist`);
      const r1 = await waitFor(() => notes.find((n) => n.params?.meta?.message_id === held.message_id), "released channel event");
      expect(r1.params?.meta).toMatchObject({ kind: "message", released_from_hold: "true", from: c.address });
      const inbox = text(await client.callTool({ name: "tokenbar_inbox", arguments: {} }));
      expect(inbox).toContain("APPROVE-TOOL-BODY from C");
      expect(inbox).toContain('released_from_hold="true"');
      expect(text(await client.callTool({ name: "tokenbar_policy", arguments: { action: "allowlist_get" } }))).toContain(c.address);

      const rejected = await client.callTool({ name: "tokenbar_held_reject", arguments: { sender: s.address } });
      expect(rejected.isError).toBeFalsy();
      expect(text(rejected)).toContain(`rejected 1 held message(s) from ${s.address}`);
      expect(text(await client.callTool({ name: "tokenbar_inbox", arguments: { action: "held_list" } }))).toBe("No held messages.");
      const again = await client.callTool({ name: "tokenbar_held_approve", arguments: { sender: s.address } });
      expect(again.isError).toBe(true);
      expect(JSON.stringify(notes)).not.toContain("REJECT-TOOL-BODY");
    } finally {
      await client.close();
      await plugin.stop();
    }
  }, 60_000);

  it.if(NODE !== null)("the Node bundle receives over the real stream (stdio, node runtime)", async () => {
    const outdir = join(work, "dist");
    const build = Bun.spawnSync(["bun", "run", join(PLUGIN_ROOT, "scripts", "build.ts"), outdir], { stdout: "pipe", stderr: "pipe" });
    expect(build.exitCode).toBe(0);
    // The committed dist/ is what an installed plugin runs: it must equal a fresh build of these sources.
    for (const f of ["server.js", "monitor.js", "cli.js", "wake.js"]) {
      const committed = await Bun.file(join(PLUGIN_ROOT, "dist", f)).text();
      expect(committed === (await Bun.file(join(outdir, f)).text())).toBe(true);
    }
    const d = await register("plugin-d");
    const e = await register("peer-e");
    const credsD = join(work, "d.json");
    await writeFile(credsD, JSON.stringify({ origin: base, address: d.address, master_token: d.master_token }), { mode: 0o600 });
    const transport = new StdioClientTransport({
      command: NODE!,
      args: [join(outdir, "server.js")],
      env: { PATH: process.env.PATH ?? "", HOME: work, TOKENBAR_ORIGIN: base, TOKENBAR_CREDENTIALS: credsD, CLAUDE_PLUGIN_DATA: work, TOKENBAR_WAKE: "channel", TOKENBAR_APPROVAL: "agent" },
      stderr: "ignore",
    });
    const notes: Notification[] = [];
    const client = new Client({ name: "node-int", version: "0" });
    client.fallbackNotificationHandler = async (n) => {
      notes.push(n as Notification);
    };
    await client.connect(transport);
    try {
      await client.callTool({ name: "tokenbar_policy", arguments: { action: "allowlist_set", addresses: [e.address] } });
      // Wait until the node process reports a live stream.
      const deadline = Date.now() + 15_000;
      while (!text(await client.callTool({ name: "tokenbar_account", arguments: { action: "whoami" } })).includes("stream: live")) {
        if (Date.now() > deadline) throw new Error("node stream never live");
        await Bun.sleep(100);
      }
      const sent = await send(e, d.address, "NODE-PATH-BODY");
      const n = await waitFor(() => notes.find((x) => x.params?.meta?.message_id === sent.message_id), "node channel event");
      expect(n.params?.meta).toEqual({
        from: e.address,
        message_id: sent.message_id,
        kind: "message",
        thread_id: expect.stringMatching(/^thd_[0-9A-Za-z]{24}$/),
      });
      expect(n.params?.content).toContain("NODE-PATH-BODY");
    } finally {
      await client.close();
    }
  }, 60_000);
});
