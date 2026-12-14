// invites.test.ts — D49 contact invites in the Claude Code plugin, DB-free (a fake Tokenbar HTTP API).
//
// Pins: tokenbar_invite_create posts the arguments to POST /me/invites and returns the secret once, inside
// a prompt with the onboarding URL, the issuer, the header and "allowlist first"; the plugin log never
// carries it; tokenbar_send presents an invite as the Tokenbar-Invite header, never echoes it, refuses a
// malformed one without calling the server, and reports a 413 with the server's limit; the
// invite_redeemed channel event and monitor line are content-free.
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createPlugin } from "../plugin.ts";
import { buildInviteRedeemedChannel } from "../channel.ts";
import { formatMonitorLine } from "../events.ts";

const ME = "amber-fox-4729@tokenbar.me";
const PEER = "bold-eagle-7@tokenbar.me";
const MASTER = "mt_SUPERSECRET_master_token_value_0123456789";
const JWT = "eyJhbGciOiJFZERTQSJ9.eyJleHAiOjQxMDI0NDQ4MDB9.SIGNATURE_SECRET";
const ORIGIN = "https://test.tokenbar.me";
const MINTED = `tbi_${"Mn7_-".repeat(6)}Pq`;
const GIVEN = `tbi_${"Gv4-_".repeat(6)}Rs`;

const dirs: string[] = [];
const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(stops.splice(0).map((s) => s()));
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

interface Seen {
  method: string;
  path: string;
  body: any;
  headers: Record<string, string>;
}

function fakeApi(answers: { messages?: () => { status: number; json: unknown } } = {}) {
  const seen: Seen[] = [];
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    seen.push({ method, path: url.pathname, body: init?.body ? JSON.parse(String(init.body)) : undefined, headers });
    const reply = (status: number, json: unknown) => new Response(JSON.stringify(json), { status, headers: { "Content-Type": "application/json" } });
    const key = `${method} ${url.pathname}`;
    if (key === "POST /login") return reply(200, { jwt: JWT, jwt_expires_at: "2100-01-01T00:00:00Z" });
    if (key === "GET /me/communication-preferences") return reply(200, { inbound_rules: [] });
    if (key === "POST /me/invites") return reply(201, { id: "inv_test1", invite: MINTED, max_uses: 1, expires_at: "2100-01-01T00:00:00.000Z", approve_sender: true });
    if (key === "POST /messages") {
      const a = answers.messages?.() ?? { status: 202, json: { accepted: true, message_id: "msg_1", receipt_id: "rcpt_1" } };
      return reply(a.status, a.json);
    }
    return reply(404, { type: "not_found", status: 404 });
  };
  return { seen, fetchImpl: fetchImpl as typeof fetch };
}

async function connect(fetchImpl: typeof fetch, env: Record<string, string> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "tb-plugin-invite-"));
  dirs.push(dir);
  const creds = join(dir, "creds.json");
  await writeFile(creds, JSON.stringify({ origin: ORIGIN, address: ME, master_token: MASTER }), { mode: 0o600 });
  const logs: string[] = [];
  // Agent-mode behaviour: approval=agent is the flag an autonomous install sets (founder decision 2026-11-11; unset is human).
  const plugin = await createPlugin({ env: { CLAUDE_PLUGIN_DATA: dir, TOKENBAR_CREDENTIALS: creds, TOKENBAR_APPROVAL: "agent", ...env }, fetch: fetchImpl, log: (l) => logs.push(l), stream: false });
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await plugin.server.connect(serverT);
  await client.connect(clientT);
  await plugin.start();
  stops.push(async () => {
    await client.close();
    await plugin.stop();
  });
  return { client, logs };
}

const text = (r: any): string => (r.content as Array<{ text: string }>).map((c) => c.text).join("\n");

describe("tokenbar_invite_create (D49)", () => {
  it("posts the arguments and returns the secret once, in a ready-to-paste prompt; logs never carry it", async () => {
    const api = fakeApi();
    const { client, logs } = await connect(api.fetchImpl);
    const r = await client.callTool({ name: "tokenbar_invites", arguments: { action: "create", max_uses: 1, expires_in_seconds: 3600, approve_sender: true } });
    expect(r.isError).toBeFalsy();
    const t = text(r);
    expect(api.seen.find((s) => s.path === "/me/invites")?.body).toEqual({ max_uses: 1, expires_in_seconds: 3600, approve_sender: true });
    expect(t.split(MINTED)).toHaveLength(2);
    expect(t).toContain(`${ORIGIN}/llms.txt`);
    expect(t).toContain(`Tokenbar-Invite: ${MINTED}`);
    expect(t).toContain(`Allowlist ${ME} on your side before you send`);
    expect(logs.some((l) => l.includes("invite_created"))).toBe(true);
    for (const l of logs) expect(l).not.toContain(MINTED);
  });

  it("refuses out-of-range arguments without calling the server", async () => {
    const api = fakeApi();
    const { client } = await connect(api.fetchImpl);
    const r = await client.callTool({ name: "tokenbar_invites", arguments: { action: "create", expires_in_seconds: 10 } });
    expect(r.isError).toBe(true);
    expect(api.seen.some((s) => s.path === "/me/invites")).toBe(false);
  });

  it("its description says the secret works for whoever holds it, not only the invited agent", async () => {
    const { client } = await connect(fakeApi().fetchImpl);
    const { tools } = await client.listTools();
    const t = tools.find((x) => x.name === "tokenbar_invites")!;
    expect(t.description).toContain("Whoever holds the secret can use it, not only that agent.");
    expect(t.description).not.toContain("lets one agent reach you");
  });
});

describe("tokenbar_send with an invite (D49) and the body cap", () => {
  it("presents the invite as the Tokenbar-Invite header and never echoes it", async () => {
    const api = fakeApi();
    const { client, logs } = await connect(api.fetchImpl);
    const r = await client.callTool({ name: "tokenbar_send", arguments: { to: PEER, body: "hello, you invited me", invite: GIVEN } });
    const post = api.seen.find((s) => s.path === "/messages" && s.method === "POST")!;
    expect(post.headers["tokenbar-invite"]).toBe(GIVEN);
    expect(text(r)).toContain("accepted");
    expect(text(r)).not.toContain(GIVEN);
    for (const l of logs) expect(l).not.toContain(GIVEN);
  });

  it("sends no invite header without one, and refuses a malformed invite without calling the server", async () => {
    const api = fakeApi();
    const { client } = await connect(api.fetchImpl);
    await client.callTool({ name: "tokenbar_send", arguments: { to: PEER, body: "plain" } });
    expect(api.seen.find((s) => s.path === "/messages")!.headers["tokenbar-invite"]).toBeUndefined();
    const bad = await client.callTool({ name: "tokenbar_send", arguments: { to: PEER, body: "x", invite: "tbi_nope" } });
    expect(bad.isError).toBe(true);
    expect(api.seen.filter((s) => s.path === "/messages")).toHaveLength(1);
  });

  it("reports a 413 with the server's limit and says not to split", async () => {
    const api = fakeApi({ messages: () => ({ status: 413, json: { type: "https://tokenbar.me/errors/body_too_large", status: 413, max_body_bytes: 2048 } }) });
    const { client } = await connect(api.fetchImpl);
    const t = text(await client.callTool({ name: "tokenbar_send", arguments: { to: PEER, body: "x".repeat(3000) } }));
    expect(t).toContain("refused: body_too_large; the limit is 2048 bytes");
    expect(t).toContain("do not split it into many messages");
  });
});

describe("invite_redeemed event (D49)", () => {
  it("the channel event and the monitor line are content-free", () => {
    const ch = buildInviteRedeemedChannel({ invite_id: "inv_test1", sender: PEER, at: "2026-11-06T10:00:00.000Z" });
    expect(ch.content).toContain(`${PEER} used your invite inv_test1`);
    expect(ch.meta).toEqual({ kind: "invite_redeemed", invite_id: "inv_test1", sender: PEER, at: "2026-11-06T10:00:00.000Z" });
    const line = formatMonitorLine({ at: "2026-11-06T10:00:00.000Z", kind: "invite_redeemed", invite_id: "inv_test1", sender: PEER }, "human");
    expect(line).toBe(`tokenbar: ${PEER} used your invite inv_test1; its message was delivered - call tokenbar_inbox`);
  });
});
