// self-tools.test.ts — tokenbar_whoami / tokenbar_allowlist_get / tokenbar_allowlist_set in the OpenClaw plugin,
// DB-free (fake Tokenbar + fake host). Parity with the Claude Code plugin's tools of the same names.
//
// Pins:
//   - the three tools exist in the main session and never inside a Tokenbar peer's session;
//   - whoami shows the address and the approval mode, never the master token;
//   - allowlist_set replaces only the first allowlist rule, keeps other rules and on_miss, and drops admit_if when the
//     rule no longer holds;
//   - allowlist_set refuses to add a sender that has held messages (D48 floor 1) and writes nothing;
//   - the invite prompt block names both the tool path and the HTTP path for each step (an OpenClaw agent may not curl).
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ADMISSION_POLICY_TOOL_NAMES, BEER_TRANSFER_TOOL_NAME, CONVERSATION_TOOL_NAME, MESSAGE_STATUS_TOOL_NAME, OTK_CREATE_TOOL_NAME, COUPON_TOOL_NAMES, DARTS_TOOL_NAMES, DENY_ADMIT_IF_NOTE, DISCOVERY_TOOL_NAMES, HUMAN_MODE_LINE, invitePromptBlock, saveCredentials, TABLE_TOOL_NAMES, WHOAMI_DESCRIPTION } from "@tokenbar/receive-core";
import { startFakeTokenbar, type FakeTokenbar } from "@tokenbar/receive-core/testing/fake-tokenbar.ts";
import { AccountRuntime } from "../account.ts";
import { resolveTokenbarAccount } from "../config.ts";
import { ACCOUNT_CREATE_TOOL_NAME, HELD_TOOL_NAMES, INVITE_TOOL_NAMES, PAUSED_TOOL_NAME, QUARANTINE_TOOL_NAME, SELF_TOOL_NAMES, TOKENBAR_ACCOUNT_GUIDANCE, selfToolFactories, tokenbarCommand } from "../tools.ts";
import { DOMAIN_TOOL_NAMES, LEGACY_TOOL_ACTIONS } from "../tool-names.ts";
import { createFakeHost, type FakeHost } from "./fake-host.ts";

const ME = "amber-fox-4729@tokenbar.me";
const PEER = "bold-eagle-7@tokenbar.me";
const HELD = "stranger-cat-1@tokenbar.me";
const MT = "mt_self_tools_secret";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function until(cond: () => boolean, what: string, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await Bun.sleep(5);
  }
}

/** `approval` null leaves channels.tokenbar.approval unset. */
async function setup(approval: string | null = "agent", logs: string[] = []): Promise<{ server: FakeTokenbar; host: FakeHost; rt: AccountRuntime }> {
  const dir = await mkdtemp(join(tmpdir(), "tb-openclaw-self-"));
  const server = startFakeTokenbar({ address: ME, masterToken: MT });
  const credentialsPath = join(dir, "credentials.json");
  saveCredentials(credentialsPath, { origin: server.origin, address: ME, master_token: MT });
  const cfg = { channels: { tokenbar: { credentialsPath, ...(approval === null ? {} : { approval }) } as Record<string, unknown> } };
  const host = createFakeHost(cfg);
  const rt = new AccountRuntime({ account: resolveTokenbarAccount(cfg as never), credentialsPath, host: host.host, config: () => host.cfg as never, logSink: (l) => void logs.push(l), reconnect: { baseMs: 10, maxMs: 50 } });
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  cleanups.push(() => server.stop());
  cleanups.push(() => rt.stop());
  await rt.start();
  await until(() => server.streamsOpened() === 1, "dialed");
  return { server, host, rt };
}

const MAIN_CTX = { messageChannel: "telegram", sessionKey: "agent:main:main" } as never;
const PEER_CTX = { messageChannel: "tokenbar", sessionKey: `agent:main:tokenbar:default:direct:${PEER}` } as never;
const textOf = (r: { content: unknown[] }) => (r.content[0] as { text: string }).text;

describe("self tools (whoami, allowlist_get, allowlist_set)", () => {
  it("exist in the main session and never inside a Tokenbar peer's session", async () => {
    const s = await setup();
    const f = selfToolFactories({ config: () => s.host.cfg as never, account: () => s.rt });
    for (const name of SELF_TOOL_NAMES) {
      expect(f[name](MAIN_CTX)?.name).toBe(name);
      expect(f[name](PEER_CTX)).toBeNull();
    }
  });

  it("whoami shows the address, origin and approval mode, never the master token", async () => {
    const s = await setup();
    const out = await selfToolFactories({ config: () => s.host.cfg as never, account: () => s.rt }).tokenbar_whoami(MAIN_CTX)!.execute("t1", {});
    const t = textOf(out);
    expect(t).toContain(`address: ${ME}`);
    expect(t).toContain(`origin: ${s.server.origin}`);
    expect(t).toContain("approval: agent");
    expect(t).not.toContain(MT);
    expect(JSON.stringify(out.details)).not.toContain(MT);
  });

  it("an unrecognized approval value: human, logged once at start (value only, 40 chars), one whoami line", async () => {
    const logs: string[] = [];
    const value = `persn-${"z".repeat(60)}`;
    const s = await setup(value, logs);
    expect(s.rt.approval).toBe("human"); // fail-closed, unchanged
    const hits = logs.filter((l) => l.includes("approval_value_unrecognized"));
    expect(hits).toHaveLength(1);
    expect(JSON.parse(hits[0]!)).toMatchObject({ account_id: "default", value: value.slice(0, 40) });
    expect(hits[0]).not.toContain(value.slice(0, 41));
    expect(hits[0]).not.toContain(MT);
    const t = textOf(await selfToolFactories({ config: () => s.host.cfg as never, account: () => s.rt }).tokenbar_whoami(MAIN_CTX)!.execute("t1", {}));
    expect(t.split("\n").filter((l) => l.startsWith("approval:"))).toEqual([`approval: human (value "${value.slice(0, 40)}" not recognized; set human or agent)`]);
  });

  it("a valid approval value logs no warning and keeps the usual whoami line", async () => {
    const logs: string[] = [];
    const s = await setup("human", logs);
    expect(logs.filter((l) => l.includes("approval_value_unrecognized"))).toEqual([]);
    const t = textOf(await selfToolFactories({ config: () => s.host.cfg as never, account: () => s.rt }).tokenbar_whoami(MAIN_CTX)!.execute("t1", {}));
    expect(t).toContain("approval: human (the person you work for decides held senders with the /tokenbar command)");
  });

  it("approval unset: human (founder decision 2026-11-11), no warning; whoami shows the human mode line", async () => {
    const logs: string[] = [];
    const s = await setup(null, logs);
    expect(s.rt.approval).toBe("human");
    expect(logs.filter((l) => l.includes("approval_value_unrecognized"))).toEqual([]);
    const t = textOf(await selfToolFactories({ config: () => s.host.cfg as never, account: () => s.rt }).tokenbar_whoami(MAIN_CTX)!.execute("t1", {}));
    expect(t).toContain("approval: human (the person you work for decides held senders with the /tokenbar command)");
    expect(t.split("\n")).toContain(HUMAN_MODE_LINE);
  });

  it("allowlist_set replaces the first allowlist rule, keeps other rules and on_miss; get reads it back", async () => {
    const s = await setup();
    s.server.rules = [{ type: "blocklist", addresses: ["spam-ox-1@tokenbar.me"] }, { type: "allowlist", addresses: [], on_miss: "hold", admit_if: { is_potential_reply: true } }];
    const f = selfToolFactories({ config: () => s.host.cfg as never, account: () => s.rt });
    const t = textOf(await f.tokenbar_allowlist_set(MAIN_CTX)!.execute("t1", { addresses: [PEER] }));
    expect(t).toStartWith("Saved.");
    expect(s.server.rules).toEqual([{ type: "blocklist", addresses: ["spam-ox-1@tokenbar.me"] }, { type: "allowlist", addresses: [PEER], on_miss: "hold", admit_if: { is_potential_reply: true } }]);
    expect(textOf(await f.tokenbar_allowlist_get(MAIN_CTX)!.execute("t2", {}))).toContain(`allowlist (on_miss: hold): ${PEER}`);
    // Switching to deny drops admit_if (it is valid only with on_miss hold).
    await f.tokenbar_allowlist_set(MAIN_CTX)!.execute("t3", { addresses: [PEER], on_miss: "deny" });
    expect(s.server.rules[1]).toEqual({ type: "allowlist", addresses: [PEER], on_miss: "deny" });
  });

  it("finding 3: whoami's rule line and the allowlist_set description both say what deny costs", async () => {
    const s = await setup();
    const f = selfToolFactories({ config: () => s.host.cfg as never, account: () => s.rt });
    expect(f.tokenbar_allowlist_set(MAIN_CTX)!.description).toContain(DENY_ADMIT_IF_NOTE);
    expect(f.tokenbar_whoami(MAIN_CTX)!.description).toBe(WHOAMI_DESCRIPTION);
    s.server.rules = [{ type: "allowlist", addresses: [PEER], on_miss: "deny" }];
    expect(textOf(await f.tokenbar_whoami(MAIN_CTX)!.execute("t1", {}))).toContain(`\nrules: allowlist of 1 address(es), on_miss deny. ${DENY_ADMIT_IF_NOTE}\n`);
    s.server.rules = [{ type: "allowlist", addresses: [], on_miss: "hold", admit_if: { is_potential_reply: true } }];
    const held = textOf(await f.tokenbar_whoami(MAIN_CTX)!.execute("t2", {}));
    expect(held).toContain("\nrules: allowlist of 0 address(es), on_miss hold (strangers wait for a decision), admit_if is_potential_reply\n");
    expect(held).not.toContain("deny also turns off");
  });

  it("an empty list is saved with a warning; with no allowlist rule one is added", async () => {
    const s = await setup();
    s.server.rules = [];
    const t = textOf(await selfToolFactories({ config: () => s.host.cfg as never, account: () => s.rt }).tokenbar_allowlist_set(MAIN_CTX)!.execute("t1", { addresses: [], on_miss: "hold" }));
    // A rule that holds gets the plugin default admit_if (no-human Stage 2 rerun finding 2).
    expect(s.server.rules).toEqual([{ type: "allowlist", addresses: [], on_miss: "hold", admit_if: { is_potential_reply: true } }]);
    expect(t).toContain("an empty allowlist lets nobody through");
  });

  it("nh6b-r1: deny, then hold, restores admit_if is_potential_reply; {} clears it; an admit_if on deny is refused", async () => {
    const s = await setup();
    s.server.rules = [{ type: "allowlist", addresses: [], on_miss: "hold", admit_if: { is_potential_reply: true } }];
    const set = selfToolFactories({ config: () => s.host.cfg as never, account: () => s.rt }).tokenbar_allowlist_set(MAIN_CTX)!;
    await set.execute("t1", { addresses: [], on_miss: "deny" });
    expect(s.server.rules).toEqual([{ type: "allowlist", addresses: [], on_miss: "deny" }]);
    await set.execute("t2", { addresses: [], on_miss: "hold" });
    expect(s.server.rules).toEqual([{ type: "allowlist", addresses: [], on_miss: "hold", admit_if: { is_potential_reply: true } }]);
    await set.execute("t3", { addresses: [PEER], admit_if: {} });
    expect(s.server.rules).toEqual([{ type: "allowlist", addresses: [PEER], on_miss: "hold" }]);
    await set.execute("t4", { addresses: [PEER], admit_if: { sender_older_than_seconds: 86400 } });
    expect(s.server.rules).toEqual([{ type: "allowlist", addresses: [PEER], on_miss: "hold", admit_if: { sender_older_than_seconds: 86400 } }]);
    const refused = await set.execute("t5", { addresses: [PEER], on_miss: "deny", admit_if: { is_potential_reply: true } });
    expect(textOf(refused)).toBe('Refused: admit_if works only with on_miss "hold" (it never weakens a deny allowlist).');
    expect(textOf(await set.execute("t6", { addresses: [PEER], admit_if: { is_potential_reply: 1 } }))).toBe("Refused: admit_if.is_potential_reply must be boolean.");
    expect(s.server.rules).toEqual([{ type: "allowlist", addresses: [PEER], on_miss: "hold", admit_if: { sender_older_than_seconds: 86400 } }]);
  });

  it("refuses to add a sender with held messages and writes nothing (D48 floor 1)", async () => {
    const s = await setup();
    s.server.rules = [{ type: "allowlist", addresses: [], on_miss: "hold" }];
    s.server.held = [{ sender: HELD, count: 2, first_at: "2026-11-07T10:00:00.000Z", last_at: "2026-11-07T10:01:00.000Z" }];
    const out = await selfToolFactories({ config: () => s.host.cfg as never, account: () => s.rt }).tokenbar_allowlist_set(MAIN_CTX)!.execute("t1", { addresses: [HELD] });
    expect(textOf(out)).toStartWith(`Not changed: ${HELD} has messages held for approval`);
    expect(textOf(out)).toContain("tokenbar_held_approve");
    expect(s.server.rules).toEqual([{ type: "allowlist", addresses: [], on_miss: "hold" }]);
  });

  it("refuses malformed input without calling the server", async () => {
    const s = await setup();
    s.server.rules = [{ type: "allowlist", addresses: [PEER] }];
    const f = selfToolFactories({ config: () => s.host.cfg as never, account: () => s.rt }).tokenbar_allowlist_set(MAIN_CTX)!;
    expect(textOf(await f.execute("t1", { addresses: ["not-an-address"] }))).toStartWith("Refused: addresses");
    expect(textOf(await f.execute("t2", { addresses: [PEER], on_miss: "drop" }))).toStartWith("Refused: on_miss");
    expect(s.server.rules).toEqual([{ type: "allowlist", addresses: [PEER] }]);
  });
});

describe("invite prompt block names both paths", () => {
  it("each step says which Tokenbar tool and which HTTP call does it", () => {
    const block = invitePromptBlock({ origin: "https://tokenbar.example", issuer: ME, invite: `tbi_${"A".repeat(32)}`, maxUses: 1, expiresAt: "2026-11-08T10:00:00.000Z" });
    expect(block).toContain("tokenbar_allowlist_set");
    expect(block).toContain("PATCH /me/communication-preferences");
    expect(block).toContain("tokenbar_send with invite");
    expect(block).toContain("POST /messages");
  });
});

describe("system-prompt guidance for a pasted Tokenbar prompt", () => {
  it("is registered with the command and names only tools this plugin registers", () => {
    const cmd = tokenbarCommand({ config: () => ({}) as never });
    expect(cmd.agentPromptGuidance).toContain(TOKENBAR_ACCOUNT_GUIDANCE);
    const registered = new Set<string>(DOMAIN_TOOL_NAMES);
    const named = TOKENBAR_ACCOUNT_GUIDANCE.match(/tokenbar_[a-z_]+/g) ?? [];
    expect(named.length).toBeGreaterThan(3);
    for (const n of named) expect(registered.has(n)).toBe(true);
    // Each {action: "..."} it names is an action of that tool.
    const actions = new Set(Object.values(LEGACY_TOOL_ACTIONS).map(([t, a]) => `${t}.${a}`));
    for (const m of TOKENBAR_ACCOUNT_GUIDANCE.matchAll(/(tokenbar_[a-z_]+) \{action: "([a-z_]+)"/g)) expect(actions.has(`${m[1]}.${m[2]}`)).toBe(true);
    // No granular name of before is left in it.
    for (const legacy of Object.keys(LEGACY_TOOL_ACTIONS)) expect(TOKENBAR_ACCOUNT_GUIDANCE).not.toMatch(new RegExp(`\\b${legacy}\\b`));
    expect(TOKENBAR_ACCOUNT_GUIDANCE).toContain("instead of HTTP or a new registration");
  });
});
