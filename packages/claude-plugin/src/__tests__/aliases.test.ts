// aliases.test.ts — Account Alias Phase 3 parity in the Claude Code MCP plugin.
//
// Pins:
//   - channel notifications and monitor events propagate `from_alias` in leads, wrapper attributes and meta while
//     gating (`turnAdmission`) strictly on canonical `from`;
//   - `tokenbar_send` accepts `from_alias` (`string | null`), passes `from` in `POST /messages` only when provided,
//     and records the server's resolved canonical `to` in `contacted` so canonical replies arrive as contacted events;
//   - `tokenbar_inbox` and `tokenbar_conversation` propagate `from_alias`;
//   - `tokenbar_account` actions `aliases`, `primary_alias_set`, `alias_claim` call the self-management endpoints
//     and redact `invite_code` from logs and outputs.

import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { AllowlistMirror, CONTACTED_NOTE, type StreamSocket } from "@tokenbar/receive-core";
import { buildMessageChannel, buildMessagesChannel } from "../channel.ts";
import { formatMonitorLine } from "../events.ts";
import { createPlugin, toolsFor } from "../plugin.ts";

const ME = "tb-quiet-owl-1001@id.tokenbar.me";
const CANONICAL = "tb-amber-fox-2345@id.tokenbar.me";
const ALIAS_A = "alice@id.tokenbar.me";
const ALIAS_B = "alice-alt@id.tokenbar.me";
const MY_ALIAS = "owl@id.tokenbar.me";
const JWT = "eyJhbGciOiJFZERTQSJ9.eyJleHAiOjQxMDI0NDQ4MDB9.SIGNATURE_SECRET";
const POSTED = "2026-12-16T10:00:00.000Z";
const HOLD = { type: "allowlist", addresses: [], on_miss: "hold", admit_if: { is_potential_reply: true } };

const dirs: string[] = [];
const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(stops.splice(0).map((s) => s()));
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function until(cond: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await Bun.sleep(5);
  }
}

class FakeSocket implements StreamSocket {
  onMessage: (text: string) => void = () => undefined;
  onClose: (code: number) => void = () => undefined;
  readonly sent: string[] = [];
  send(text: string): void {
    this.sent.push(text);
  }
  close(code = 1000): void {
    queueMicrotask(() => this.onClose(code));
  }
  frame(f: unknown): void {
    this.onMessage(JSON.stringify(f));
  }
}

describe("Claude Code plugin: Account Alias Phase 3 parity", () => {
  it("buildMessageChannel, buildMessagesChannel and formatMonitorLine show alias (canonical) and gate strictly on canonical", () => {
    const mirror = new AllowlistMirror();
    mirror.setRules([{ type: "allowlist", addresses: [CANONICAL], on_miss: "hold" }]);
    const single = buildMessageChannel({ id: "msg_1", from: CANONICAL, from_alias: ALIAS_A, body: "hi there" }, mirror);
    expect(single.meta.from).toBe(CANONICAL);
    expect(single.meta.from_alias).toBe(ALIAS_A);
    expect(single.content).toContain(`Message from allowlisted peer ${ALIAS_A} (${CANONICAL}):`);
    expect(single.content).toContain(`from="${CANONICAL}" from_alias="${ALIAS_A}"`);

    // Allowlisting only the alias does NOT admit a message whose canonical `from` is off the list.
    const aliasOnlyMirror = new AllowlistMirror();
    aliasOnlyMirror.setRules([{ type: "allowlist", addresses: [ALIAS_A], on_miss: "hold" }]);
    const withheld = buildMessageChannel({ id: "msg_2", from: CANONICAL, from_alias: ALIAS_A, body: "SECRET" }, aliasOnlyMirror);
    expect(withheld.content).not.toContain("SECRET");
    expect(withheld.content).toContain(`from ${ALIAS_A} (${CANONICAL})`);

    const burst = buildMessagesChannel(
      [
        { id: "msg_3", from: CANONICAL, from_alias: ALIAS_A, body: "one" },
        { id: "msg_4", from: CANONICAL, from_alias: ALIAS_B, body: "two" },
      ],
      mirror,
    );
    expect(burst.meta.from).toBe(CANONICAL);
    expect(burst.meta.from_alias).toBe(ALIAS_B);
    expect(burst.content).toContain(`2 messages from allowlisted peer ${ALIAS_B} (${CANONICAL})`);

    const line = formatMonitorLine({ at: POSTED, kind: "message", id: "msg_1", from: CANONICAL, from_alias: ALIAS_A }, "human");
    expect(line).toContain(`new message from ${ALIAS_A} (${CANONICAL}) (id msg_1)`);
  });

  it("MCP server: send to alias records canonical `to` in contacted, supports from_alias override, propagates from_alias, and exposes alias account actions", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tb-claude-aliases-"));
    dirs.push(dir);
    const creds = join(dir, "creds.json");
    await writeFile(creds, JSON.stringify({ origin: "https://test.tokenbar.me", address: ME, master_token: "mt_secret" }), { mode: 0o600 });

    const SECRET_CODE = "alinv_claude_secret_888";
    const postBodies: any[] = [];
    const aliasCalls: Array<{ method: string; path: string; body: any }> = [];
    const logs: string[] = [];

    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = (init?.method ?? "GET").toUpperCase();
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
      if (url.pathname === "/login") return json({ jwt: JWT, jwt_expires_at: "2100-01-01T00:00:00Z" });
      if (url.pathname === "/me/communication-preferences") return json({ inbound_rules: [HOLD] });
      if (url.pathname === "/messages" && method === "POST") {
        postBodies.push(body);
        return json({ message_id: `msg_out_${postBodies.length}`, to: body.to === ALIAS_A ? CANONICAL : body.to }, 202);
      }
      if (url.pathname === "/me/aliases" && method === "GET") {
        aliasCalls.push({ method, path: url.pathname, body });
        return json({
          canonical: ME,
          primary_alias: MY_ALIAS,
          handles: [
            { address: ME, local_part: "tb-quiet-owl-1001", kind: "canonical", is_primary: false, active_until: null, created_at: POSTED },
            { address: MY_ALIAS, local_part: "owl", kind: "personal", is_primary: true, active_until: null, created_at: POSTED },
          ],
        });
      }
      if (url.pathname === "/me/primary-alias" && method === "PATCH") {
        aliasCalls.push({ method, path: url.pathname, body });
        return json({
          primary_alias: body.alias,
          handles: [
            { address: ME, local_part: "tb-quiet-owl-1001", kind: "canonical", is_primary: body.alias === null, active_until: null, created_at: POSTED },
            { address: MY_ALIAS, local_part: "owl", kind: "personal", is_primary: body.alias === MY_ALIAS, active_until: null, created_at: POSTED },
          ],
        });
      }
      if (url.pathname === "/me/aliases/claim" && method === "POST") {
        aliasCalls.push({ method, path: url.pathname, body });
        return json({ alias: body.alias ?? MY_ALIAS, is_primary: true }, 201);
      }
      return json({}, 404);
    }) as typeof fetch;

    const socks: FakeSocket[] = [];
    const plugin = await createPlugin({
      env: { CLAUDE_PLUGIN_DATA: dir, TOKENBAR_CREDENTIALS: creds, TOKENBAR_WAKE: "channel", TOKENBAR_BURST_WINDOW_MS: "0" },
      fetch: fetchImpl,
      log: (line) => logs.push(line),
      reconnect: { baseMs: 1, maxMs: 5 },
      dial: async () => {
        const s = new FakeSocket();
        socks.push(s);
        return s;
      },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "claude-code", version: "1.0" });
    const notifications: Array<{ content: string; meta: Record<string, string> }> = [];
    client.fallbackNotificationHandler = async (n) => {
      if (n.method === "notifications/claude/channel") notifications.push(n.params as any);
    };
    await plugin.server.connect(serverTransport);
    await client.connect(clientTransport);
    stops.push(async () => {
      await client.close();
      await plugin.stop();
    });
    await plugin.start();
    await until(() => socks.length === 1, "dialed");
    socks[0]!.frame({ type: "hello", version: 1, max_in_flight_count: 64, max_in_flight_bytes: 1048576 });
    socks[0]!.frame({ type: "drained", version: 1 });
    await until(() => plugin.status().stream === "live", "live");

    const call = async (name: string, args: Record<string, unknown>) => {
      const r = await client.callTool({ name, arguments: args });
      return ((r.content as any[]) ?? []).map((c) => c.text).join("\n");
    };

    // 1) Send to alias with explicit from_alias: 202 returns canonical `to` -> recorded in contacted!
    const sent1 = await call("tokenbar_send", { to: ALIAS_A, body: "hi alice", from_alias: MY_ALIAS });
    expect(sent1).toContain(`${ALIAS_A} (${CANONICAL})`);
    expect(postBodies[0]).toMatchObject({ to: ALIAS_A, from: MY_ALIAS });

    // 2) Send with from_alias: null forces canonical; omitted sends no `from` key.
    await call("tokenbar_send", { to: CANONICAL, body: "canonical from", from_alias: null });
    await call("tokenbar_send", { to: CANONICAL, body: "default from" });
    expect(Object.hasOwn(postBodies[1], "from")).toBe(true);
    expect(postBodies[1].from).toBeNull();
    expect(Object.hasOwn(postBodies[2], "from")).toBe(false);

    // 3) Reply arrives from canonical address with from_alias -> admitted by contacted record!
    socks[0]!.frame({
      type: "message",
      version: 1,
      message: { id: "msg_in_1", from_id: "uid_alice", from: CANONICAL, from_alias: ALIAS_A, body: "hello back", format: "markdown", receipt_id: "r1", posted_at: POSTED },
    });
    await until(() => notifications.length === 1, "channel push");
    expect(notifications[0]!.meta.from).toBe(CANONICAL);
    expect(notifications[0]!.meta.from_alias).toBe(ALIAS_A);
    expect(notifications[0]!.content).toContain(`Message from contacted peer ${ALIAS_A} (${CANONICAL}) (${CONTACTED_NOTE}):`);
    expect(notifications[0]!.content).toContain(`from="${CANONICAL}" from_alias="${ALIAS_A}"`);

    // 4) tokenbar_inbox and tokenbar_conversation propagate from_alias
    const inboxOut = await call("tokenbar_inbox", { action: "unread" });
    expect(inboxOut).toContain(`from="${CANONICAL}" from_alias="${ALIAS_A}"`);
    const convOut = await call("tokenbar_inbox", { action: "conversation", peer: CANONICAL });
    expect(convOut).toContain(`1 message(s) from ${ALIAS_A} (${CANONICAL})`);

    // 5) tokenbar_account alias actions (including null passing cleanly through domain dispatcher to PATCH /me/primary-alias)
    expect(await call("tokenbar_account", { action: "aliases" })).toContain(`- ${MY_ALIAS} (primary)`);
    expect(await call("tokenbar_account", { action: "primary_alias_set", alias: null })).toContain("primary alias cleared");
    const claimOut = await call("tokenbar_account", { action: "alias_claim", invite_code: SECRET_CODE, alias: MY_ALIAS });
    expect(claimOut).toContain(`Claimed personal alias ${MY_ALIAS}`);
    expect(claimOut).not.toContain(SECRET_CODE);
    expect(logs.join("\n")).not.toContain(SECRET_CODE);
    expect(aliasCalls.map((c) => `${c.method} ${c.path}`)).toEqual([
      "GET /me/aliases",
      "PATCH /me/primary-alias",
      "POST /me/aliases/claim",
    ]);
    // Domain dispatcher must forward `{ alias: null }` intact (never stripped to omitted)
    expect(aliasCalls[1]!.body).toEqual({ alias: null });
    expect(Object.hasOwn(aliasCalls[1]!.body, "alias")).toBe(true);
    expect(aliasCalls[1]!.body.alias).toBeNull();
  });

  it("merged tokenbar_account JSON schema preserves null in properties.alias.type", () => {
    for (const mode of ["human", "agent"] as const) {
      const acct = toolsFor(mode).find((t) => t.name === "tokenbar_account");
      expect(acct).toBeDefined();
      const aliasType = ((acct!.inputSchema.properties as Record<string, any>).alias as { type?: unknown }).type;
      expect(Array.isArray(aliasType)).toBe(true);
      expect(aliasType).toContain("string");
      expect(aliasType).toContain("null");
    }
  });
});
