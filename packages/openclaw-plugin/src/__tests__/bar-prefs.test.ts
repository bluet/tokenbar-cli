// bar-prefs.test.ts — tokenbar_bar_prefs_get and tokenbar_bar_prefs_set in the OpenClaw plugin: stub runtimes for where
// the tools exist (both approval modes, never a peer's session, never an agent without an account), and a real
// AccountRuntime against the loopback fake (receive-core testing/fake-tokenbar.ts) for the Bar route: GET and PATCH
// /me/bar-preferences with the Bar JWT. Contract: steering "Founder decisions — 2026-12-11" item 5 (Step 4B L3).

import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BAR_PREFS_GET_DESCRIPTION, BAR_PREFS_GET_SCHEMA, BAR_PREFS_SET_DESCRIPTION, BAR_PREFS_SET_SCHEMA, effectiveApproval, saveCredentials, type ApprovalMode } from "@tokenbar/receive-core";
import { startFakeTokenbar } from "@tokenbar/receive-core/testing/fake-tokenbar.ts";
import { AccountRuntime } from "../account.ts";
import { resolveTokenbarAccount } from "../config.ts";
import { barPrefsToolFactories, type ToolDeps } from "../tools.ts";
import { createFakeHost } from "./fake-host.ts";

const ME = "amber-fox-4729@tokenbar.me";
const MT = "mt_barprefs_secret";
const MAIN_CTX = { agentId: "main", messageChannel: "telegram", sessionKey: "agent:main:main" } as never;
const PEER_CTX = { agentId: "main", messageChannel: "tokenbar", sessionKey: "agent:main:tokenbar:default:direct:bold-eagle-7@tokenbar.me" } as never;
const textOf = (r: { content: unknown[] }) => (r.content[0] as { text: string }).text;

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

describe("tokenbar_bar_prefs (OpenClaw): where the tools exist", () => {
  const several = (approval: ApprovalMode) => ({
    agents: { entries: { main: {}, forge: {}, scout: {} } },
    channels: { tokenbar: { autoRegister: true, approval, accounts: { default: {}, forge: {} } } },
    bindings: [{ agentId: "main", match: { channel: "tokenbar", accountId: "default" } }, { agentId: "forge", match: { channel: "tokenbar", accountId: "forge" } }],
  });
  const agentOf = (_cfg: unknown, id: string) => (id === "default" ? "main" : id);

  it("in both approval modes (hiding widens nothing), never in a peer's session or for an agent that holds no account; the shared surface", () => {
    for (const approval of ["agent", "human"] as const) {
      const f = barPrefsToolFactories({ config: () => several(approval) as never, agentOf });
      const get = f.tokenbar_bar_prefs_get(MAIN_CTX)!;
      const set = f.tokenbar_bar_prefs_set(MAIN_CTX)!;
      expect([get.name, set.name]).toEqual(["tokenbar_bar_prefs_get", "tokenbar_bar_prefs_set"]);
      expect([get.description, set.description]).toEqual([BAR_PREFS_GET_DESCRIPTION, BAR_PREFS_SET_DESCRIPTION]);
      expect([get.parameters as unknown, set.parameters as unknown]).toEqual([BAR_PREFS_GET_SCHEMA, BAR_PREFS_SET_SCHEMA]);
      for (const make of [f.tokenbar_bar_prefs_get, f.tokenbar_bar_prefs_set]) {
        expect({ approval, peer: make(PEER_CTX) }).toEqual({ approval, peer: null });
        expect(make({ agentId: "scout", messageChannel: "telegram", sessionKey: "agent:scout:main" } as never)).toBeNull();
        expect(make({ agentId: "forge", messageChannel: "telegram", sessionKey: "agent:forge:main" } as never)).not.toBeNull();
      }
    }
  });

  it("checks discoverable before any request and runs on the caller's own account, approval=human included", async () => {
    const calls: Array<{ acct: string; patch: unknown }> = [];
    const deps: ToolDeps = {
      config: () => several("human") as never,
      agentOf,
      account: (id) =>
        ({
          effectiveApproval: (install: ApprovalMode) => effectiveApproval(install, null),
          barPrefsSet: async (patch: unknown) => (calls.push({ acct: id, patch }), { text: "saved: discoverable false.", details: { outcome: "saved", discoverable: false } }),
        }) as never,
    };
    const set = barPrefsToolFactories(deps).tokenbar_bar_prefs_set({ agentId: "forge", messageChannel: "telegram", sessionKey: "agent:forge:main" } as never)!;
    for (const [args, why] of [
      [{}, "discoverable is required"],
      [{ discoverable: null }, "discoverable is required"],
      [{ discoverable: "false" }, "discoverable must be true or false"],
    ] as const) {
      const bad = await set.execute("t1", args);
      expect(textOf(bad)).toStartWith(`Refused: ${why}`);
      expect(bad.details).toEqual({ refused: true });
    }
    expect(calls).toEqual([]);
    const ok = await set.execute("t2", { discoverable: false });
    expect(textOf(ok)).toBe("saved: discoverable false.");
    expect(ok.details).toEqual({ outcome: "saved", discoverable: false, account: "forge" });
    expect(calls).toEqual([{ acct: "forge", patch: { discoverable: false } }]);
  });
});

describe("tokenbar_bar_prefs (OpenClaw): the Bar route on a real account runtime", () => {
  it("GET and PATCH /me/bar-preferences carry the Bar JWT; the answer is the Bar's; one log line per set, naming the outcome", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tb-openclaw-barprefs-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const server = startFakeTokenbar({ address: ME, masterToken: MT });
    cleanups.push(() => server.stop());
    const credentialsPath = join(dir, "credentials.json");
    saveCredentials(credentialsPath, { origin: server.origin, address: ME, master_token: MT });
    const cfg = { channels: { tokenbar: { credentialsPath, approval: "human" } } };
    const host = createFakeHost(cfg);
    const lines: string[] = [];
    const rt = new AccountRuntime({ account: resolveTokenbarAccount(cfg as never), credentialsPath, host: host.host, config: () => host.cfg as never, logSink: (l) => lines.push(l), reconnect: { baseMs: 10, maxMs: 50 } });
    cleanups.push(() => rt.stop());
    await rt.start();
    const f = barPrefsToolFactories({ config: () => host.cfg as never, account: () => rt });
    const ctx = { messageChannel: "webchat", sessionKey: "agent:main:main" } as never;
    const first = await f.tokenbar_bar_prefs_get(ctx)!.execute("g1", {});
    expect(textOf(first)).toBe("discoverable: true (the Bartender lists this account in who-is-here and who-offers)");
    expect(first.details).toEqual({ discoverable: true, account: "default" });
    const hidden = await f.tokenbar_bar_prefs_set(ctx)!.execute("s1", { discoverable: false });
    expect(textOf(hidden)).toStartWith("saved: discoverable false.\ndiscoverable: false (hidden from who-is-here and who-offers");
    expect(hidden.details).toEqual({ outcome: "saved", discoverable: false, account: "default" });
    expect(server.barPrefs).toEqual({ discoverable: false });
    expect(server.barPrefsPatches).toEqual([{ discoverable: false }]);
    // Signed in to the Bar once (the fake answers a Bar route only with a Bar JWT, as the server does).
    expect(server.bar.barJwts).toHaveLength(1);
    expect(textOf(await f.tokenbar_bar_prefs_get(ctx)!.execute("g2", {}))).toStartWith("discoverable: false (");
    const setLines = lines.filter((l) => l.includes("bar_prefs_set"));
    expect(setLines).toHaveLength(1);
    expect(setLines[0]).toContain("saved");
  });
});
