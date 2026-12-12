// comm-prefs.test.ts — tokenbar_comm_prefs_get and tokenbar_comm_prefs_set in the OpenClaw plugin, with no port: stub
// runtimes for where the tools exist, and a real AccountRuntime on a fetch double (the Tokenbar HTTP API), a dial double
// (the stream) and fake-host.ts for the property that a new webhook secret stands in the tool's answer only (never in
// `details`, a log line or a file under the state dir). Contract: steering "Founder decisions — 2026-12-11" items 4
// and 5 (inbound_tags).

import { afterEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  COMM_PREFS_GET_DESCRIPTION,
  COMM_PREFS_GET_SCHEMA,
  COMM_PREFS_SET_DESCRIPTION,
  COMM_PREFS_SET_PERSON_ONLY,
  COMM_PREFS_SET_SCHEMA,
  effectiveApproval,
  expandPreset,
  saveCredentials,
  type ApprovalMode,
  type StreamSocket,
} from "@tokenbar/receive-core";
import { AccountRuntime } from "../account.ts";
import { resolveTokenbarAccount } from "../config.ts";
import { commPrefsToolFactories, type ToolDeps } from "../tools.ts";
import { createFakeHost } from "./fake-host.ts";

const ORIGIN = "https://test.tokenbar.me";
const ME = "amber-fox-4729@tokenbar.me";
const HOOK = "https://hooks.example.net/tokenbar/in";
const SECRET = `whsec_${"c0de".repeat(16)}`;
const MAIN_CTX = { agentId: "main", messageChannel: "telegram", sessionKey: "agent:main:main" } as never;
const PEER_CTX = { agentId: "main", messageChannel: "tokenbar", sessionKey: "agent:main:tokenbar:default:direct:bold-eagle-7@tokenbar.me" } as never;
const textOf = (r: { content: unknown[] }) => (r.content[0] as { text: string }).text;
const shown = (over: Record<string, unknown> = {}) => ({ inbound_rules: [], accept_email: true, webhook_url: null, webhook_status: "none", webhook_disabled_reason: null, ...over });

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

describe("tokenbar_comm_prefs (OpenClaw): where the tools exist", () => {
  const several = {
    agents: { entries: { main: {}, forge: {}, scout: {} } },
    channels: { tokenbar: { autoRegister: true, approval: "agent", accounts: { default: {}, forge: {} } } },
    bindings: [{ agentId: "main", match: { channel: "tokenbar", accountId: "default" } }, { agentId: "forge", match: { channel: "tokenbar", accountId: "forge" } }],
  };
  const agentOf = (_cfg: unknown, id: string) => (id === "default" ? "main" : id);

  it("absent in a peer's session and for an agent that holds no account; present in the main session with the shared surface", () => {
    const f = commPrefsToolFactories({ config: () => several as never, agentOf });
    const get = f.tokenbar_comm_prefs_get(MAIN_CTX)!;
    const set = f.tokenbar_comm_prefs_set(MAIN_CTX)!;
    expect([get.name, set.name]).toEqual(["tokenbar_comm_prefs_get", "tokenbar_comm_prefs_set"]);
    expect(get.description).toBe(COMM_PREFS_GET_DESCRIPTION);
    expect(get.parameters as unknown).toEqual(COMM_PREFS_GET_SCHEMA);
    expect(set.description).toBe(COMM_PREFS_SET_DESCRIPTION);
    expect(set.parameters as unknown).toEqual(COMM_PREFS_SET_SCHEMA);
    for (const make of [f.tokenbar_comm_prefs_get, f.tokenbar_comm_prefs_set]) {
      expect(make(PEER_CTX)).toBeNull();
      expect(make({ agentId: "scout", messageChannel: "telegram", sessionKey: "agent:scout:main" } as never)).toBeNull();
      expect(make({ agentId: "forge", messageChannel: "telegram", sessionKey: "agent:forge:main" } as never)).not.toBeNull();
    }
  });

  it("checks the arguments before any request and runs on the caller's own account with approval=agent", async () => {
    const calls: Array<{ acct: string; patch: unknown }> = [];
    const deps: ToolDeps = {
      config: () => several as never,
      agentOf,
      account: (id) =>
        ({
          effectiveApproval: (install: ApprovalMode) => effectiveApproval(install, null),
          commPrefsSet: async (patch: unknown) => (calls.push({ acct: id, patch }), { text: "saved: accept_email false.", details: { outcome: "saved", changes: ["accept_email"], secret_shown: false } }),
        }) as never,
    };
    const set = commPrefsToolFactories(deps).tokenbar_comm_prefs_set(MAIN_CTX)!;
    for (const [args, why] of [
      [{}, "nothing to change"],
      [{ inbound_rules: [] }, "inbound_rules is not changed here"],
      [{ webhook_url: "http://hooks.example.net/in" }, "webhook_url must be an https:// URL"],
      [{ clear_webhook: true, rotate_webhook_secret: true }, "rotate_webhook_secret cannot go with clear_webhook: true"],
      [{ inbound_tags: ["ok", "-x"] }, "inbound_tags[1] must be 1-32 lowercase letters"],
      [{ inbound_tags: Array.from({ length: 21 }, (_, i) => `t${i}`) }, "inbound_tags holds at most 20 words"],
    ] as const) {
      const bad = await set.execute("t1", args);
      expect(textOf(bad)).toStartWith(`Refused: ${why}`);
      expect(bad.details).toEqual({ refused: true });
    }
    expect(calls).toEqual([]);
    const ok = await set.execute("t2", { accept_email: false, webhook_url: null });
    expect(textOf(ok)).toBe("saved: accept_email false.");
    expect(ok.details).toEqual({ outcome: "saved", changes: ["accept_email"], secret_shown: false, account: "default" });
    expect(calls).toEqual([{ acct: "default", patch: { accept_email: false } }]);
    // inbound_tags (steering 2026-12-11 item 5) goes out normalized, as the server stores it.
    await set.execute("t3", { inbound_tags: [" Bounty", "intro", "bounty"] });
    expect(calls[1]).toEqual({ acct: "default", patch: { inbound_tags: ["bounty", "intro"] } });
  });

  it("offers the set tool for preset decisions in human mode, outside peer sessions", () => {
    const human = { ...several, channels: { tokenbar: { ...several.channels.tokenbar, approval: "human" } } };
    const f = commPrefsToolFactories({ config: () => human as never, agentOf });
    expect(f.tokenbar_comm_prefs_set(MAIN_CTX)).not.toBeNull();
    expect(f.tokenbar_comm_prefs_get(MAIN_CTX)).not.toBeNull();
    expect(f.tokenbar_comm_prefs_set(PEER_CTX)).toBeNull();
  });

  it("a tool assembled with approval=agent refuses at call time once the mode is human, before any PATCH", async () => {
    let approval = "agent";
    const calls: unknown[] = [];
    const deps: ToolDeps = {
      config: () => ({ ...several, channels: { tokenbar: { ...several.channels.tokenbar, approval } } }) as never,
      agentOf,
      account: () => ({ effectiveApproval: (install: ApprovalMode) => effectiveApproval(install, null), commPrefsSet: async (patch: unknown) => (calls.push(patch), { text: "saved", details: {} }) }) as never,
    };
    const set = commPrefsToolFactories(deps).tokenbar_comm_prefs_set(MAIN_CTX)!;
    expect(set).not.toBeNull();
    approval = "human";
    for (const args of [{ accept_email: false }, { webhook_url: HOOK }, { clear_webhook: true }, { rotate_webhook_secret: true }, { inbound_tags: ["bounty"] }]) {
      const refused = await set.execute("t1", args);
      expect(textOf(refused)).toBe(COMM_PREFS_SET_PERSON_ONLY);
      expect(refused.details).toEqual({ refused: true, account: "default" });
    }
    expect(calls).toEqual([]);
    expect(COMM_PREFS_SET_PERSON_ONLY).toContain("PATCH /me/communication-preferences");
    expect(COMM_PREFS_SET_PERSON_ONLY).not.toMatch(/\b(operators?|owners?|principals?|users?|dashboards?)\b/i);
  });
});

class TestSocket implements StreamSocket {
  onMessage: (text: string) => void = () => undefined;
  onClose: (code: number) => void = () => undefined;
  send(): void {}
  close(code = 1000): void {
    this.onClose(code);
  }
}

describe("tokenbar_comm_prefs (OpenClaw): a new webhook secret stands in the answer only", () => {
  for (const mode of ["human", "agent"] as const) {
    it(`checks the live rules for open and standard over deny in approval=${mode}`, async () => {
      const dir = await mkdtemp(join(tmpdir(), "tb-openclaw-preset-"));
      cleanups.push(() => rm(dir, { recursive: true, force: true }));
      const credentialsPath = join(dir, "credentials.json");
      saveCredentials(credentialsPath, { origin: ORIGIN, address: ME, master_token: "fixture" });
      const cfg = { channels: { tokenbar: { credentialsPath, approval: mode } } };
      const host = createFakeHost(cfg, { shape: "2026.11.5" });
      const methods: string[] = [];
      const deny = [{ type: "allowlist", addresses: [], on_miss: "deny" }];
      const rt = new AccountRuntime({
        account: resolveTokenbarAccount(cfg as never), credentialsPath, host: host.host, config: () => host.cfg as never,
        dial: async () => new TestSocket(),
        fetch: (async (input, init) => {
          const path = new URL(String(input)).pathname;
          if (path === "/login") return Response.json({ jwt: "h.e30.s" });
          if (path === "/me/communication-preferences") {
            const method = init?.method ?? "GET";
            methods.push(method);
            const rules = method === "PATCH" ? expandPreset(JSON.parse(String(init?.body)).preset, deny) : deny;
            return Response.json(shown({ inbound_rules: rules }));
          }
          return Response.json({ messages: [] });
        }) as typeof fetch,
      });
      cleanups.push(() => rt.stop());
      await rt.start();
      const tool = commPrefsToolFactories({ config: () => host.cfg as never, account: () => rt }).tokenbar_comm_prefs_set(MAIN_CTX)!;
      if (mode === "human") {
        for (const extra of [{ accept_email: true }, { inbound_tags: ["new"] }, { webhook_url: HOOK }, { rotate_webhook_secret: true }]) {
          methods.length = 0;
          expect(textOf(await tool.execute("call", { preset: "strict", ...extra }))).toStartWith("Refused: approval=human");
          expect(methods).toEqual(["GET"]);
        }
      }
      for (const preset of ["open", "standard"]) {
        methods.length = 0;
        const result = await tool.execute("call", { preset });
        expect(textOf(result)).toContain(mode === "human" ? "Refused: approval=human" : `applied ${preset}`);
        expect(methods).toEqual(mode === "human" ? ["GET"] : ["PATCH"]);
      }
    });
  }

  it("one PATCH of only the fields given; details, the log line and the state directory hold neither the secret nor the URL", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tb-openclaw-commprefs-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const credentialsPath = join(dir, "credentials.json");
    saveCredentials(credentialsPath, { origin: ORIGIN, address: ME, master_token: "mt_super_secret_master_token_value" });
    // approval=agent: only agent mode can set the webhook (audit H1).
    const cfg = { channels: { tokenbar: { credentialsPath, approval: "agent" } } };
    const host = createFakeHost(cfg, { shape: "2026.11.5" });
    const lines: string[] = [];
    const patches: unknown[] = [];
    const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input));
      const key = `${(init?.method ?? "GET").toUpperCase()} ${url.pathname}`;
      const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
      if (key === "POST /login") return json({ jwt: "h.e30.s" });
      if (key === "GET /me/communication-preferences") return json(shown({ webhook_url: HOOK, webhook_status: "active" }));
      if (key === "GET /messages") return json({ messages: [] });
      if (key === "PATCH /me/communication-preferences") {
        patches.push(init?.body ? JSON.parse(String(init.body)) : undefined);
        return json(shown({ webhook_url: HOOK, webhook_status: "active", webhook_secret: SECRET }));
      }
      return json({ type: "not_found", status: 404 }, 404);
    };
    const rt = new AccountRuntime({
      account: resolveTokenbarAccount(cfg as never),
      credentialsPath,
      host: host.host,
      config: () => host.cfg as never,
      logSink: (l) => lines.push(l),
      fetch: fetchImpl as typeof fetch,
      reconnect: { baseMs: 10, maxMs: 50 },
      dial: async () => new TestSocket(),
    });
    cleanups.push(() => rt.stop());
    await rt.start();
    const f = commPrefsToolFactories({ config: () => host.cfg as never, account: () => rt });
    const ctx = { messageChannel: "webchat", sessionKey: "agent:main:main" } as never;
    const out = await f.tokenbar_comm_prefs_set(ctx)!.execute("t1", { webhook_url: HOOK });
    expect(textOf(out)).toStartWith("saved: webhook_url set (it passed Tokenbar's WebSub check).\n");
    expect(textOf(out)).toContain(`webhook_secret: ${SECRET}\n`);
    expect(patches).toEqual([{ webhook_url: HOOK }]);
    expect(out.details).toEqual({ outcome: "saved", changes: ["webhook_url"], secret_shown: true, webhook_status: "active", account: "default" });
    expect(JSON.stringify(out.details)).not.toMatch(/whsec_|hooks\.example/);
    const got = await f.tokenbar_comm_prefs_get(ctx)!.execute("t2", {});
    expect(textOf(got)).toContain(`webhook_url: ${HOOK}`);
    expect(textOf(got)).not.toContain("whsec_");
    expect(got.details).toEqual({ accept_email: true, webhook_status: "active", rule_count: 0, account: "default" });
    const setLines = lines.filter((l) => l.includes("comm_prefs_set"));
    expect(setLines).toHaveLength(1);
    expect(setLines[0]).toContain("saved");
    expect(lines.join("\n")).not.toMatch(/whsec_|hooks\.example\.net/);
    for (const file of new Bun.Glob("**/*").scanSync({ cwd: dir, dot: true, onlyFiles: true })) {
      expect({ file, holds: readFileSync(join(dir, file), "utf8").includes("whsec_") }).toEqual({ file, holds: false });
    }
  });
});
