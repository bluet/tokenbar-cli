// approval-switch.test.ts — the in-session approval switch in the Claude Code plugin (founder 2026-11-09: "要能夠在
// session 中切換"; design _dev/DESIGN-approval-person-agent-2026-11-09.md §3.2 and §8; steering D51 "Install-time rule").
//
// Pins, DB-free (fake Tokenbar HTTP API):
//   - tokenbar_approval_tighten (no confirm prompt): agent -> human takes effect without a restart (tools/list `_meta`,
//     a tools/list_changed notice, held guidance, the monitor's mode, whoami); when already human it changes nothing; it
//     takes no mode, so it cannot produce agent; the switch is logged content-free (the reason's length only);
//   - tokenbar_approval_clear carries anthropic/requiresUserInteraction in every mode, so Claude Code asks the person;
//     under another MCP client it refuses and names the state file and the config; clearing never goes below the
//     install value;
//   - stricter wins, for all four combinations of install value and tighten;
//   - a switch in the middle of a turn releases nothing: Claude Code's tool list from agent mode has no confirm prompt,
//     so a held approve is refused until the list is read again, and the approve stays bounded by the facts shown (up_to);
//   - tokenbar_whoami's approval line and its content-free `health:` JSON line.
// The session-CLI waker's per-event read is pinned in waker.test.ts.
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { APPROVAL_TIGHTEN_TOOL_NAME, ApprovalStateStore, HOLD_TTL_MS, stateDirFor } from "@tokenbar/receive-core";
import { approvalFileFor, CLAUDE_CODE_CLIENT_NAME } from "../config.ts";
import { monitorApproval } from "../monitor.ts";
import { APPROVAL_CLEAR_TOOL_NAME, createPlugin } from "../plugin.ts";

const ME = "amber-fox-4729@tokenbar.me";
const STRANGER = "stranger-cat-1@tokenbar.me";
const CODEX = "codex-mcp-client";
const JWT = "eyJhbGciOiJFZERTQSJ9.eyJleHAiOjQxMDI0NDQ4MDB9.SIGNATURE_SECRET";
const CONFIRM = { "anthropic/requiresUserInteraction": true };
const T1 = "2026-11-11T08:00:00Z";
const T2 = "2026-11-11T08:05:00Z";

const dirs: string[] = [];
const stops: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(stops.splice(0).map((s) => s()));
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

/** A fake API with one held sender whose facts the test moves (a second message arriving mid-turn). */
function fakeApi() {
  const calls: Array<{ method: string; path: string; body: any }> = [];
  let held = [{ sender: STRANGER, count: 1, first_at: T1, last_at: T1 }];
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: url.pathname, body });
    const key = `${method} ${url.pathname}`;
    if (key === "POST /login") return json(200, { jwt: JWT, jwt_expires_at: "2100-01-01T00:00:00Z" });
    if (key === "GET /me/communication-preferences") return json(200, { inbound_rules: [{ type: "allowlist", addresses: [], on_miss: "hold" }] });
    if (key === "GET /me/held") return json(200, { held });
    if (key === `POST /me/held/${STRANGER}/approve`) return json(200, { released: 1, still_held: 1 });
    return json(404, { type: "not_found", status: 404 });
  }) as typeof fetch;
  return { calls, fetchImpl, setHeld: (h: typeof held) => void (held = h), approves: () => calls.filter((c) => c.path === `/me/held/${STRANGER}/approve`) };
}

async function connect(approval: "human" | "agent", clientName: string, extraEnv: Record<string, string> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "tb-approval-switch-"));
  dirs.push(dir);
  const creds = join(dir, "creds.json");
  await writeFile(creds, JSON.stringify({ origin: "https://test.tokenbar.me", address: ME, master_token: "mt_secret_value" }), { mode: 0o600 });
  const api = fakeApi();
  const logs: string[] = [];
  const plugin = await createPlugin({
    env: { CLAUDE_PLUGIN_DATA: dir, TOKENBAR_CREDENTIALS: creds, TOKENBAR_APPROVAL: approval, ...extraEnv },
    fetch: api.fetchImpl,
    log: (l) => void logs.push(l),
    stream: false,
    cliCommand: "node /opt/tokenbar/dist/cli.js",
  });
  stops.push(() => plugin.stop());
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: clientName, version: "0" });
  let listChanged = 0;
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => void (listChanged += 1));
  await plugin.server.connect(st);
  await client.connect(ct);
  stops.push(() => client.close());
  await plugin.start();
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError?: boolean };
    return { text: r.content.map((c) => c.text).join("\n"), isError: r.isError === true };
  };
  const metaOf = async (name: string) => ((await client.listTools()).tools.find((t) => t.name === name) as { _meta?: unknown } | undefined)?._meta;
  const health = async () => JSON.parse((await call("tokenbar_account", { action: "whoami" })).text.split("\n").find((l) => l.startsWith("health: "))!.slice("health: ".length));
  const stateDir = stateDirFor(creds);
  return { client, api, call, metaOf, health, logs, stateDir, plugin, listChanged: () => listChanged };
}

describe("tokenbar_approval_tighten", () => {
  it("is offered in both modes without a confirm prompt; the clear tool always carries one", async () => {
    for (const mode of ["agent", "human"] as const) {
      const s = await connect(mode, CLAUDE_CODE_CLIENT_NAME);
      expect(await s.metaOf(APPROVAL_TIGHTEN_TOOL_NAME)).toBeUndefined();
      expect(await s.metaOf(APPROVAL_CLEAR_TOOL_NAME)).toEqual(CONFIRM);
    }
  });

  it("agent -> human takes effect at once: tools/list, the list_changed notice, held guidance, monitor and whoami", async () => {
    const s = await connect("agent", CLAUDE_CODE_CLIENT_NAME);
    expect(await s.metaOf("tokenbar_held_approve")).toBeUndefined();
    expect((await s.health()).approval).toBe("agent");
    const r = await s.call(APPROVAL_TIGHTEN_TOOL_NAME, { reason: "a burst of strangers from new accounts" });
    expect(r.isError).toBe(false);
    expect(r.text).toMatch(/^Tightened: approval: human \(tightened at \S+Z; install value agent\)\./);
    expect(r.text).toContain("tokenbar_approval_clear"); // where the person changes it back
    await Bun.sleep(10);
    expect(s.listChanged()).toBe(1);
    expect(await s.metaOf("tokenbar_held_approve")).toEqual(CONFIRM);
    expect((await s.call("tokenbar_inbox", { action: "held_list" })).text).toContain("approval=human: the person at this session decides");
    expect(monitorApproval(s.stateDir, {})).toBe("human");
    expect((await readFile(approvalFileFor(s.stateDir), "utf8")).split("\n")[0]).toBe("agent"); // line 1 stays the install value
    const h = await s.health();
    expect(h).toMatchObject({ approval: "human", approval_source: "tightened", install_approval: "agent" });
    expect(s.plugin.status().approval).toBe("human");
    // Logged content-free: mode, source, time, the reason's length; never the reason itself.
    const line = s.logs.find((l) => l.includes('"approval_mode"') && l.includes("tightened"))!;
    expect(line).toContain('"reason_chars":38');
    expect(s.logs.join("\n")).not.toContain("burst of strangers");
  });

  it("tightening when already human changes nothing (human install; or tightened before)", async () => {
    const human = await connect("human", CLAUDE_CODE_CLIENT_NAME);
    expect((await human.call(APPROVAL_TIGHTEN_TOOL_NAME)).text).toBe("approval: human (install value); it was human already, nothing changed.");
    expect(new ApprovalStateStore(human.stateDir).read()?.tightened ?? null).toBeNull();
    const agent = await connect("agent", CLAUDE_CODE_CLIENT_NAME);
    await agent.call(APPROVAL_TIGHTEN_TOOL_NAME);
    const at = (await agent.health()).tightened_at;
    expect((await agent.call(APPROVAL_TIGHTEN_TOOL_NAME)).text).toContain("it was tightened already, nothing changed.");
    expect((await agent.health()).tightened_at).toBe(at);
    await Bun.sleep(10);
    expect(agent.listChanged()).toBe(1);
  });

  it("cannot produce agent: a mode argument is refused and nothing changes", async () => {
    const s = await connect("agent", CLAUDE_CODE_CLIENT_NAME);
    await s.call(APPROVAL_TIGHTEN_TOOL_NAME);
    for (const args of [{ mode: "agent" }, { approval: "agent" }, { reason: "x", mode: "agent" }]) {
      const r = await s.call(APPROVAL_TIGHTEN_TOOL_NAME, args);
      expect(r.isError).toBe(true);
      expect(r.text).toContain("takes no mode");
    }
    expect((await s.health()).approval).toBe("human");
  });

  it("under another MCP client a tighten takes effect for the next widening call without a restart", async () => {
    const s = await connect("agent", CODEX);
    await s.call(APPROVAL_TIGHTEN_TOOL_NAME);
    const r = await s.call("tokenbar_held_approve", { sender: STRANGER });
    expect(r.isError).toBe(true);
    expect(r.text).toStartWith("Refused: approval=human");
    expect(s.api.approves()).toEqual([]);
  });
});

describe("tokenbar_approval_clear (the person's surface)", () => {
  it("in Claude Code (which asks the person to confirm): clears back to the install value", async () => {
    const s = await connect("agent", CLAUDE_CODE_CLIENT_NAME);
    await s.call(APPROVAL_TIGHTEN_TOOL_NAME);
    const r = await s.call(APPROVAL_CLEAR_TOOL_NAME);
    expect(r.isError).toBe(false);
    expect(r.text).toStartWith("Cleared the tighten from ");
    expect(r.text).toContain("approval: agent (install value)");
    expect((await s.health()).approval).toBe("agent");
    expect(await s.metaOf("tokenbar_held_approve")).toBeUndefined();
    expect(monitorApproval(s.stateDir, {})).toBe("agent");
    expect(s.logs.some((l) => l.includes('"approval_mode"') && l.includes('"source":"cleared"'))).toBe(true);
    expect((await s.call(APPROVAL_CLEAR_TOOL_NAME)).text).toStartWith("Nothing to clear: approval: agent (install value).");
  });

  it("never goes below the install value: with a human install it stays human", async () => {
    const s = await connect("human", CLAUDE_CODE_CLIENT_NAME);
    new ApprovalStateStore(s.stateDir).tighten("agent"); // a tighten from when the install value was agent
    const r = await s.call(APPROVAL_CLEAR_TOOL_NAME);
    expect(r.text).toContain("approval: human (install value)");
    expect(r.text).toContain("/plugin configure");
    expect((await s.health()).approval).toBe("human");
  });

  it("under another MCP client it refuses, naming the state file and the config, and nothing changes", async () => {
    const s = await connect("agent", CODEX);
    await s.call(APPROVAL_TIGHTEN_TOOL_NAME);
    const r = await s.call(APPROVAL_CLEAR_TOOL_NAME);
    expect(r.isError).toBe(true);
    expect(r.text).toStartWith(`Refused: this MCP client ("${CODEX}") does not show Claude Code's confirm prompt`);
    expect(r.text).toContain(approvalFileFor(s.stateDir));
    expect(r.text).toContain("TOKENBAR_APPROVAL");
    expect(r.text).toEndWith("Nothing changed.");
    expect((await s.health()).approval).toBe("human");
  });
});

describe("stricter wins", () => {
  it("all four combinations of install value and tighten", async () => {
    for (const [install, tightened, want] of [
      ["agent", false, "agent"],
      ["agent", true, "human"],
      ["human", false, "human"],
      ["human", true, "human"],
    ] as const) {
      const s = await connect(install, CLAUDE_CODE_CLIENT_NAME);
      if (tightened) new ApprovalStateStore(s.stateDir).tighten("agent");
      const h = await s.health();
      expect([install, tightened, h.approval, h.install_approval, h.approval_source]).toEqual([install, tightened, want, install, tightened ? "tightened" : "install"]);
    }
  });

  it("a tighten from an earlier session applies when the server starts (instructions and the first tools/list)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tb-approval-switch-"));
    dirs.push(dir);
    const creds = join(dir, "creds.json");
    await writeFile(creds, JSON.stringify({ origin: "https://test.tokenbar.me", address: ME, master_token: "mt_secret_value" }), { mode: 0o600 });
    new ApprovalStateStore(stateDirFor(creds)).tighten("agent");
    const plugin = await createPlugin({ env: { CLAUDE_PLUGIN_DATA: dir, TOKENBAR_CREDENTIALS: creds, TOKENBAR_APPROVAL: "agent" }, fetch: fakeApi().fetchImpl, log: () => undefined, stream: false });
    stops.push(() => plugin.stop());
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: CLAUDE_CODE_CLIENT_NAME, version: "0" });
    await plugin.server.connect(st);
    await client.connect(ct);
    stops.push(() => client.close());
    await plugin.start();
    expect(client.getInstructions()).toContain("Held senders (approval=human)");
    expect(((await client.listTools()).tools.find((t) => t.name === "tokenbar_held_approve") as { _meta?: unknown })._meta).toEqual(CONFIRM);
    // The server's start-up write keeps the tighten (line 1 is rewritten, line 2 kept).
    expect((await readFile(approvalFileFor(stateDirFor(creds)), "utf8")).split("\n").slice(0, 2)[0]).toBe("agent");
    expect(monitorApproval(stateDirFor(creds), {})).toBe("human");
  });
});

describe("a switch in the middle of a turn releases nothing", () => {
  it("Claude Code's agent-mode tool list has no confirm prompt: approve is refused until the list is read again, then stays bounded by up_to", async () => {
    const s = await connect("agent", CLAUDE_CODE_CLIENT_NAME);
    await s.client.listTools(); // the list Claude Code holds: agent mode, no _meta
    expect((await s.call("tokenbar_inbox", { action: "held_list" })).text).toContain(`last ${T1}`); // the facts this turn decides from
    await s.call(APPROVAL_TIGHTEN_TOOL_NAME);
    s.api.setHeld([{ sender: STRANGER, count: 2, first_at: T1, last_at: T2 }]); // a second message arrives mid-turn
    const r = await s.call("tokenbar_held_approve", { sender: STRANGER });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("read in agent mode");
    expect(s.api.approves()).toEqual([]);
    // Claude Code reads the list again (tools/list_changed); now each approve shows the person's confirm prompt.
    expect(await s.metaOf("tokenbar_held_approve")).toEqual(CONFIRM);
    expect((await s.call("tokenbar_held_approve", { sender: STRANGER })).isError).toBe(false);
    expect(s.api.approves().map((c) => c.body)).toEqual([{ up_to: T1 }]); // only what the decision saw
  });
});

describe("tokenbar_whoami", () => {
  it("names the source on the approval line and prints a content-free health line", async () => {
    const s = await connect("agent", CLAUDE_CODE_CLIENT_NAME, { TOKENBAR_ADMISSION_POLICY: "admit agents older than a week" });
    await s.call(APPROVAL_TIGHTEN_TOOL_NAME);
    const text = (await s.call("tokenbar_account", { action: "whoami" })).text;
    expect(text).toMatch(/\napproval: human \(tightened at \S+Z; install value agent; /);
    const h = await s.health();
    expect(h).toEqual({
      approval: "human",
      approval_source: "tightened",
      install_approval: "agent",
      tightened_at: expect.stringMatching(/Z$/),
      admission_policy: true,
      held_senders: 1,
      held_messages: 1,
      oldest_hold_expires_at: new Date(Date.parse(T1) + HOLD_TTL_MS).toISOString(),
    });
    expect(text.split("\n").find((l) => l.startsWith("health: "))).not.toContain("@");
  });
});
