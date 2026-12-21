// account-delete.test.ts — tokenbar_account_delete in the Claude Code plugin (its MCP server also serves Codex),
// DB-free (a fake Tokenbar API and a fake stream). identity-and-sso §11 "Account deletion"; steering "Founder
// decisions — 2026-11-09 (account deletion)", "Clients".
//
// Pins: the tool takes confirm_address only (the master token comes from the credentials file, never an argument) and
// refuses a wrong one without a request; with approval=human it carries anthropic/requiresUserInteraction, with
// approval=agent it exists without it (an agent with no person may delete itself, D51); after a deletion the receive
// loop stops and never redials, the credentials file is renamed `<file>.deleted-<stamp>` with mode 0600, later tools
// say the account was deleted, and tokenbar_register refuses for the rest of the process (no new identity, no
// POST /register); the secret never appears in an answer.

import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, readdirSync, statSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ACCOUNT_DELETE_DESCRIPTION, ACCOUNT_DELETE_SCHEMA, ACCOUNT_DELETED_REGISTER_REFUSAL, type StreamSocket } from "@tokenbar/receive-core";
import { createPlugin, TOOL_NAMES } from "../plugin.ts";
import { domainToolText } from "../tool-names.ts";

const ME = "amber-fox-4729@tokenbar.me";
const MASTER = `tbk_live_${"M".repeat(32)}`;
const JWT = "eyJhbGciOiJFZERTQSJ9.eyJleHAiOjQxMDI0NDQ4MDB9.SIGNATURE_SECRET";
const ORIGIN = "https://test.tokenbar.me";

const dirs: string[] = [];
const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(stops.splice(0).map((s) => s()));
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

class FakeSocket implements StreamSocket {
  onMessage: (text: string) => void = () => undefined;
  onClose: (code: number) => void = () => undefined;
  closed = false;
  send(): void {}
  close(code = 1000): void {
    this.closed = true;
    queueMicrotask(() => this.onClose(code));
  }
  frame(f: unknown): void {
    this.onMessage(JSON.stringify(f));
  }
}

async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 200; i++) {
    if (cond()) return;
    await Bun.sleep(10);
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function setup(env: Record<string, string> = {}, deleteReply: { status: number; json?: unknown } = { status: 200, json: { deleted: true, address: ME, deleted_at: "2026-11-09T10:15:00.000Z" } }, clientName = "claude-code") {
  const dir = await mkdtemp(join(tmpdir(), "tb-plugin-del-"));
  dirs.push(dir);
  const creds = join(dir, "creds.json");
  await writeFile(creds, JSON.stringify({ origin: ORIGIN, address: ME, master_token: MASTER }), { mode: 0o600 });
  const calls: Array<{ key: string; body: any }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const key = `${(init?.method ?? "GET").toUpperCase()} ${url.pathname}`;
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    const json = (b: unknown, status = 200) => new Response(b === undefined ? null : JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
    if (key === "POST /login") return json({ jwt: JWT, jwt_expires_at: "2100-01-01T00:00:00Z" });
    calls.push({ key, body });
    if (key === "GET /me/communication-preferences") return json({ inbound_rules: [] });
    if (key === "DELETE /me") return json(deleteReply.json, deleteReply.status);
    if (key === "POST /register") return json({ account: { address: "new-one-0001@tokenbar.me" }, master_token: MASTER }, 201);
    return json({ messages: [] });
  }) as typeof fetch;
  const socks: FakeSocket[] = [];
  const plugin = await createPlugin({
    env: { CLAUDE_PLUGIN_DATA: dir, TOKENBAR_CREDENTIALS: creds, ...env },
    fetch: fetchImpl,
    log: () => undefined,
    reconnect: { baseMs: 1, maxMs: 5 },
    dial: async () => {
      const s = new FakeSocket();
      socks.push(s);
      return s;
    },
  });
  const client = new Client({ name: clientName, version: "0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await plugin.server.connect(st);
  await client.connect(ct);
  stops.push(async () => {
    await client.close();
    await plugin.stop();
  });
  await plugin.start();
  await until(() => socks.length === 1, "dial");
  socks[0]!.frame({ type: "hello", version: 1, max_in_flight_count: 64, max_in_flight_bytes: 1048576 });
  socks[0]!.frame({ type: "drained", version: 1 });
  await until(() => plugin.status().stream === "live", "live");
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
    return { text: r.content.map((c) => c.text).join("\n"), isError: r.isError === true };
  };
  return { dir, creds, calls, socks, plugin, client, call };
}

describe("tokenbar_account_delete (Claude Code plugin)", () => {
  it("is listed with the shared schema; _meta requiresUserInteraction only with approval=human", async () => {
    expect(TOOL_NAMES).toContain("tokenbar_account_delete");
    for (const [approval, meta] of [["human", { "anthropic/requiresUserInteraction": true }], ["agent", undefined]] as const) {
      const { client } = await setup({ TOKENBAR_APPROVAL: approval });
      const tool = (await client.listTools()).tools.find((t) => t.name === "tokenbar_account_delete") as any;
      expect(tool.description).toBe(domainToolText(ACCOUNT_DELETE_DESCRIPTION));
      // The shared schema, its confirm_address description read with the sixteen names (tokenbar_account whoami).
      const props = ACCOUNT_DELETE_SCHEMA.properties as unknown as Record<string, { description: string }>;
      expect(tool.inputSchema).toEqual({ ...ACCOUNT_DELETE_SCHEMA, properties: { ...props, confirm_address: { ...props.confirm_address, description: domainToolText(props.confirm_address!.description) } } });
      expect(tool.inputSchema.properties.confirm_address.description).toContain('tokenbar_account {action: "whoami"}');
      expect(tool._meta).toEqual(meta);
    }
  });

  it("refuses a missing or wrong confirm_address with no request; the account stays", async () => {
    const t = await setup();
    expect((await t.call("tokenbar_account_delete", {})).text).toStartWith("refused: confirm_address is required");
    expect((await t.call("tokenbar_account_delete", { confirm_address: "bold-eagle-7@tokenbar.me" })).text).toStartWith("refused: confirm_mismatch");
    expect(t.calls.some((c) => c.key === "DELETE /me")).toBe(false);
    expect(existsSync(t.creds)).toBe(true);
    expect(t.plugin.status().stream).toBe("live");
  });

  it("deletes with the file's master token, stops receiving, moves the credentials aside 0600, and never registers again", async () => {
    const t = await setup();
    const r = await t.call("tokenbar_account_delete", { confirm_address: ME });
    expect(r.isError).toBe(false);
    expect(r.text).toStartWith(`deleted: ${ME} no longer exists (deleted_at 2026-11-09T10:15:00.000Z). The address is retired and never reissued. Credentials moved to ${t.creds}.deleted-`);
    expect(r.text).not.toContain(MASTER);
    expect(t.calls.filter((c) => c.key === "DELETE /me")).toEqual([{ key: "DELETE /me", body: { master_token: MASTER, confirm_address: ME } }]);

    // Receiving stopped: the socket closed and no redial follows.
    expect(t.socks[0]!.closed).toBe(true);
    await Bun.sleep(100);
    expect(t.socks.length).toBe(1);
    expect(t.plugin.status().stream).toBe("stopped: this account was deleted");

    // The credentials file moved aside, mode 0600.
    expect(existsSync(t.creds)).toBe(false);
    const moved = readdirSync(t.dir).filter((f) => /^creds\.json\.deleted-\d{8}T\d{6}Z$/.test(f));
    expect(moved.length).toBe(1);
    expect(statSync(join(t.dir, moved[0]!)).mode & 0o777).toBe(0o600);

    // No replacement identity in this process: register refuses, and no POST /register is ever made.
    const reg = await t.call("tokenbar_register", { name: "again" });
    expect(reg).toEqual({ text: ACCOUNT_DELETED_REGISTER_REFUSAL, isError: true });
    expect(t.calls.some((c) => c.key === "POST /register")).toBe(false);
    expect(existsSync(t.creds)).toBe(false);
    // Other account tools say why, instead of "call tokenbar_register".
    expect((await t.call("tokenbar_send", { to: "bold-eagle-7@tokenbar.me", body: "hi" })).text).toContain("deleted");
    expect((await t.call("tokenbar_account_delete", { confirm_address: ME })).text).toContain("deleted in this process");
  });

  it("a server refusal (409) changes nothing locally", async () => {
    const t = await setup({}, { status: 409, json: { type: "account_not_deletable", status: 409 } });
    const r = await t.call("tokenbar_account_delete", { confirm_address: ME });
    expect(r.text).toStartWith("refused: not_deletable (");
    expect(existsSync(t.creds)).toBe(true);
    expect(t.plugin.status().stream).toBe("live");
  });

  it("personOnly: refuses a non-Claude-Code MCP client in approval=human before DELETE /me, allows in approval=agent", async () => {
    const human = await setup({ TOKENBAR_APPROVAL: "human" }, undefined, "autonomous-mcp-client");
    const blocked = await human.call("tokenbar_account_delete", { confirm_address: ME });
    expect(blocked.isError).toBe(true);
    expect(blocked.text).toContain("approval=human");
    expect(human.calls.some((c) => c.key === "DELETE /me")).toBe(false);
    expect(existsSync(human.creds)).toBe(true);

    const agent = await setup({ TOKENBAR_APPROVAL: "agent" }, undefined, "autonomous-mcp-client");
    const ok = await agent.call("tokenbar_account_delete", { confirm_address: ME });
    expect(ok.isError).toBe(false);
    expect(ok.text).toStartWith(`deleted: ${ME}`);
  });
});
