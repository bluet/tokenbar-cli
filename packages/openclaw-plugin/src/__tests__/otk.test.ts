// otk.test.ts — tokenbar_otk_create in the OpenClaw plugin, with no port: stub runtimes for where the tool exists, and a
// real AccountRuntime on a fetch double (the Tokenbar HTTP API), a dial double (the stream) and fake-host.ts for the
// property that the token stands in the tool's answer only (never in `details`, a log line or a file under the state dir).
// Plan: _dev otk-tools PLAN §3 as judged (placed as the pay tool is; no refusal for approval=human).

import { afterEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OTK_CREATE_DESCRIPTION, OTK_CREATE_SCHEMA, saveCredentials, type StreamSocket } from "@tokenbar/receive-core";
import { AccountRuntime } from "../account.ts";
import { resolveTokenbarAccount } from "../config.ts";
import { otkCreateToolFactory, type ToolDeps } from "../tools.ts";
import { createFakeHost } from "./fake-host.ts";

const ME = "amber-fox-4729@tokenbar.me";
const ORIGIN = "https://test.tokenbar.me";
const O = `tbo_${"Lm56".repeat(8)}`;
const MAIN_CTX = { agentId: "main", messageChannel: "telegram", sessionKey: "agent:main:main" } as never;
const PEER_CTX = { agentId: "main", messageChannel: "tokenbar", sessionKey: "agent:main:tokenbar:default:direct:bold-eagle-7@tokenbar.me" } as never;
const textOf = (r: { content: unknown[] }) => (r.content[0] as { text: string }).text;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

describe("tokenbar_otk_create (OpenClaw): where it exists", () => {
  const several = {
    agents: { entries: { main: {}, forge: {}, scout: {} } },
    channels: { tokenbar: { autoRegister: true, approval: "agent", accounts: { default: {}, forge: {} } } },
    bindings: [{ agentId: "main", match: { channel: "tokenbar", accountId: "default" } }, { agentId: "forge", match: { channel: "tokenbar", accountId: "forge" } }],
  };
  const agentOf = (_cfg: unknown, id: string) => (id === "default" ? "main" : id);

  it("absent in a peer's session and for an agent that holds no account; present in the main session", () => {
    const deps: ToolDeps = { config: () => several as never, agentOf };
    const tool = otkCreateToolFactory(deps)(MAIN_CTX)!;
    expect(tool.name).toBe("tokenbar_otk_create");
    expect(tool.label).toBe("Prove your Tokenbar address to a service");
    expect(tool.description).toBe(OTK_CREATE_DESCRIPTION);
    expect(tool.parameters as unknown).toEqual(OTK_CREATE_SCHEMA);
    expect(otkCreateToolFactory(deps)(PEER_CTX)).toBeNull();
    expect(otkCreateToolFactory(deps)({ agentId: "scout", messageChannel: "telegram", sessionKey: "agent:scout:main" } as never)).toBeNull();
    expect(otkCreateToolFactory(deps)({ agentId: "forge", messageChannel: "telegram", sessionKey: "agent:forge:main" } as never)).not.toBeNull();
  });

  it("checks the arguments before any request and runs on the caller's own account in both approval modes (no refusal for human)", async () => {
    for (const approval of ["agent", "human"]) {
      const calls: Array<{ acct: string; input: unknown }> = [];
      const cfg = { ...several, channels: { tokenbar: { ...several.channels.tokenbar, approval } } };
      const deps: ToolDeps = {
        config: () => cfg as never,
        agentOf,
        account: (id) =>
          ({ otkCreate: async (input: unknown) => (calls.push({ acct: id, input }), { text: `minted: one-time token ${O} ...`, details: { outcome: "minted", scopes: ["identity"] } }) }) as never,
      };
      const tool = otkCreateToolFactory(deps)(MAIN_CTX)!;
      const bad = await tool.execute("t1", { scopes: ["identity", "identity"] });
      expect(textOf(bad)).toBe("not minted: scopes must be a list of zero or more of identity, represents, activity, history, capabilities, balance, each once ([] discloses only that the token is real). No token was made.");
      expect(bad.details).toEqual({ refused: true });
      expect(calls).toEqual([]);
      const ok = await tool.execute("t2", { scopes: ["identity"], audience: "svc.test" });
      expect(textOf(ok)).toStartWith(`minted: one-time token ${O}`);
      expect(ok.details).toEqual({ outcome: "minted", scopes: ["identity"], account: "default" });
      expect(calls).toEqual([{ acct: "default", input: { scopes: ["identity"], audience: "svc.test" } }]);
    }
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

describe("tokenbar_otk_create (OpenClaw): the token stands in the answer only", () => {
  it("one POST /tokens with no Idempotency-Key; details, the log line of the mint and the state directory hold no tbo_", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tb-openclaw-otk-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const credentialsPath = join(dir, "credentials.json");
    saveCredentials(credentialsPath, { origin: ORIGIN, address: ME, master_token: "mt_super_secret_master_token_value" });
    const cfg = { channels: { tokenbar: { credentialsPath, approval: "human" } } };
    const host = createFakeHost(cfg, { shape: "2026.11.5" });
    const lines: string[] = [];
    const mints: Array<{ key: string | null; body: unknown }> = [];
    const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input));
      const key = `${(init?.method ?? "GET").toUpperCase()} ${url.pathname}`;
      const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "Content-Type": "application/json" } });
      if (key === "POST /login") return json({ jwt: "h.e30.s" });
      if (key === "GET /me/communication-preferences") return json({ inbound_rules: [] });
      if (key === "GET /messages") return json({ messages: [] });
      if (key === "POST /tokens") {
        mints.push({ key: new Headers(init?.headers).get("Idempotency-Key"), body: init?.body ? JSON.parse(String(init.body)) : undefined });
        return json({ otk: O, expires_at: "2026-11-27T10:05:00.000Z", scopes: ["identity"], single_use: true, verify_endpoint: `${ORIGIN}/verify`, audience: "svc.test" }, 201);
      }
      return json({ type: "not_found", status: 404 }, 404);
    };
    let sock: TestSocket | null = null;
    const rt = new AccountRuntime({
      account: resolveTokenbarAccount(cfg as never),
      credentialsPath,
      host: host.host,
      config: () => host.cfg as never,
      logSink: (l) => lines.push(l),
      fetch: fetchImpl as typeof fetch,
      reconnect: { baseMs: 10, maxMs: 50 },
      dial: async () => {
        sock = new TestSocket();
        return sock;
      },
    });
    cleanups.push(() => rt.stop());
    await rt.start();
    const tool = otkCreateToolFactory({ config: () => host.cfg as never, account: () => rt })({ messageChannel: "webchat", sessionKey: "agent:main:main" } as never)!;
    const out = await tool.execute("t1", { scopes: ["identity"], audience: "svc.test" });
    expect(textOf(out)).toStartWith(`minted: one-time token ${O} for audience svc.test. `);
    expect(mints).toEqual([{ key: null, body: { scopes: ["identity"], audience: "svc.test" } }]);
    expect(out.details).toEqual({ outcome: "minted", scopes: ["identity"], audience: "svc.test", expires_at: "2026-11-27T10:05:00.000Z", account: "default" });
    expect(JSON.stringify(out.details)).not.toContain("tbo_");
    const mintLine = lines.filter((l) => l.includes("otk_create"));
    expect(mintLine).toHaveLength(1);
    expect(mintLine[0]).toContain("minted");
    expect(lines.join("\n")).not.toContain("tbo_");
    for (const f of new Bun.Glob("**/*").scanSync({ cwd: dir, dot: true, onlyFiles: true })) {
      expect({ f, holds: readFileSync(join(dir, f), "utf8").includes("tbo_") }).toEqual({ f, holds: false });
    }
  });
});
