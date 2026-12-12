// human-widening.test.ts — in approval=human every action that widens who reaches the account needs the person's own
// surface; narrowing stays with the agent (derived 2026-11-09, Sol eval #1; steering D51 "Install-time rule").
//
// Pins, DB-free (fake Tokenbar):
//   - human: the model's tokenbar_allowlist_set refuses a write that adds an address or an admit_if condition, before
//     any PATCH, and names "/tokenbar allow <address>"; tokenbar_admission_policy_set refuses any text but a clear and
//     names "/tokenbar policy"; tokenbar_invite_create refuses and names "/tokenbar invite"; removing an address and
//     clearing the policy run;
//   - the person-only "/tokenbar" command adds an address (keeping the rule's other fields), sets and clears admit_if
//     (derived 2026-11-10), sets and clears the policy and creates an invite, each after OpenClaw's command-owner check, in
//     both modes; a sender whose command-owner check fails changes nothing; it refuses from the tokenbar channel;
//   - agent mode is unchanged: every one of those model calls runs;
//   - tokenbar_whoami and "/tokenbar" status name what needs the person in human mode only.
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HUMAN_MODE_LINE, saveCredentials } from "@tokenbar/receive-core";
import { startFakeTokenbar, type FakeTokenbar } from "@tokenbar/receive-core/testing/fake-tokenbar.ts";
import { AccountRuntime } from "../account.ts";
import { resolveTokenbarAccount } from "../config.ts";
import { admissionPolicyToolFactories, inviteToolFactories, selfToolFactories, tokenbarCommand } from "../tools.ts";
import { createFakeHost, type FakeHost } from "./fake-host.ts";

const ME = "amber-fox-4729@tokenbar.me";
const PEER = "bold-eagle-7@tokenbar.me";
const OTHER = "calm-crow-3@tokenbar.me";
const NEW = "new-wolf-9@tokenbar.me";
const STRANGER = "stranger-cat-1@tokenbar.me";
const MT = "mt_person_widening_secret";
const RULE = { type: "allowlist", addresses: [PEER, OTHER], on_miss: "hold", admit_if: { is_potential_reply: true } };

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

async function setup(approval: "human" | "agent"): Promise<{ server: FakeTokenbar; host: FakeHost; rt: AccountRuntime }> {
  const dir = await mkdtemp(join(tmpdir(), "tb-openclaw-widen-"));
  const server = startFakeTokenbar({ address: ME, masterToken: MT });
  server.rules = [structuredClone(RULE)];
  const credentialsPath = join(dir, "credentials.json");
  saveCredentials(credentialsPath, { origin: server.origin, address: ME, master_token: MT });
  const cfg = { channels: { tokenbar: { credentialsPath, approval } as Record<string, unknown> } };
  const host = createFakeHost(cfg);
  const rt = new AccountRuntime({ account: resolveTokenbarAccount(cfg as never), credentialsPath, host: host.host, config: () => host.cfg as never, logSink: () => undefined, reconnect: { baseMs: 10, maxMs: 50 } });
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  cleanups.push(() => server.stop());
  cleanups.push(() => rt.stop());
  await rt.start();
  await until(() => server.streamsOpened() === 1, "dialed");
  return { server, host, rt };
}

const MAIN_CTX = { messageChannel: "telegram", sessionKey: "agent:main:main" } as never;
const cmdCtx = (args: string, extra: Record<string, unknown> = {}) => ({ channel: "telegram", args, commandBody: `/tokenbar ${args}`, isAuthorizedSender: true, config: {}, sessionKey: "agent:main:main", ...extra }) as never;
const textOf = (out: any): string => (out.content[0] as { text: string }).text;

function tools(s: { host: FakeHost; rt: AccountRuntime }) {
  const deps = { config: () => s.host.cfg as never, account: () => s.rt };
  const self = selfToolFactories(deps);
  const policy = admissionPolicyToolFactories(deps);
  const invites = inviteToolFactories(deps);
  return {
    allowlistSet: (p: Record<string, unknown>) => self.tokenbar_allowlist_set(MAIN_CTX)!.execute("t", p as never),
    whoami: () => self.tokenbar_whoami(MAIN_CTX)!.execute("t", {} as never),
    policySet: (text: string) => policy.tokenbar_admission_policy_set(MAIN_CTX)!.execute("t", { text } as never),
    inviteCreate: () => invites.tokenbar_invite_create(MAIN_CTX)!.execute("t", { purpose: "review my PR" } as never),
    command: tokenbarCommand(deps),
  };
}

describe("approval=human: the model's widening calls are refused", () => {
  it("allowlist_set: an added address is refused before any write and names /tokenbar allow", async () => {
    const s = await setup("human");
    const out = textOf(await tools(s).allowlistSet({ addresses: [PEER, OTHER, NEW] }));
    expect(out).toStartWith("Refused: approval=human, and this change lets more senders reach this account");
    expect(out).toContain(`"/tokenbar allow ${NEW}"`);
    expect(out).toEndWith("Nothing changed.");
    expect(s.server.rulePatches).toHaveLength(0);
  });

  it("allowlist_set: an added admit_if condition is refused too (the default one a switch to hold brings included)", async () => {
    const s = await setup("human");
    const t = tools(s);
    const more = textOf(await t.allowlistSet({ addresses: [PEER, OTHER], admit_if: { is_potential_reply: true, sender_older_than_seconds: 0 } }));
    expect(more).toContain("enables an admit_if condition");
    expect(more).toContain('"/tokenbar admit is_potential_reply sender_older_than_seconds=0"');
    s.server.rules = [{ type: "allowlist", addresses: [PEER] }];
    expect(textOf(await t.allowlistSet({ addresses: [PEER], on_miss: "hold" }))).toContain("Pass admit_if {} to hold strangers without one.");
    expect(s.server.rulePatches).toHaveLength(0);
    // Holding without auto-admit adds nobody: it runs.
    expect(textOf(await t.allowlistSet({ addresses: [PEER], on_miss: "hold", admit_if: {} }))).toStartWith("Saved.");
  });

  it("allowlist_set: removing an address runs without the person", async () => {
    const s = await setup("human");
    expect(textOf(await tools(s).allowlistSet({ addresses: [PEER] }))).toStartWith("Saved.");
    expect((s.server.rules[0] as { addresses: string[] }).addresses).toEqual([PEER]);
  });

  it("admission_policy_set: any text is refused and names /tokenbar policy; a clear runs", async () => {
    const s = await setup("human");
    const t = tools(s);
    const out = textOf(await t.policySet("admit held senders older than a day"));
    expect(out).toStartWith("Refused: approval=human");
    expect(out).toContain('"/tokenbar policy <text>"');
    expect(s.rt.admissionPolicy()).toBeNull();
    expect(textOf(await t.policySet(""))).toStartWith("Cleared the policy");
  });

  it("invite_create: refused, names /tokenbar invite, and creates nothing", async () => {
    const s = await setup("human");
    const out = textOf(await tools(s).inviteCreate());
    expect(out).toContain('"/tokenbar invite [purpose]"');
    expect(s.server.inviteCreates).toHaveLength(0);
  });

  it("tokenbar_whoami and /tokenbar status name what needs the person", async () => {
    const s = await setup("human");
    const t = tools(s);
    expect(textOf(await t.whoami()).split("\n")).toContain(HUMAN_MODE_LINE);
    expect((await t.command.handler(cmdCtx(""))).text).toContain(HUMAN_MODE_LINE);
  });
});

describe('the person-only "/tokenbar" command makes the widening changes', () => {
  for (const approval of ["human", "agent"] as const) {
    it(`approval=${approval}: allow, policy and invite run after the command-owner check`, async () => {
      const s = await setup(approval);
      const t = tools(s);
      let ownerChecks = 0;
      const owned = (args: string) => t.command.handler(cmdCtx(args, { assertOwnerCurrent: () => void ownerChecks++ }));
      const allowed = (await owned(`allow ${NEW}`)).text;
      expect(allowed).toStartWith(`Tokenbar: added ${NEW} to the allowlist.`);
      expect(s.server.rules).toEqual([{ ...RULE, addresses: [PEER, OTHER, NEW] }]); // on_miss and admit_if kept
      expect((await owned(`allow ${NEW}`)).text).toContain("is on the allowlist already");
      const saved = (await owned("policy admit held senders  older than a day --account=default")).text;
      expect(saved).toStartWith("Tokenbar: saved.");
      expect(s.rt.admissionPolicy()?.text).toBe("admit held senders  older than a day");
      expect((await owned("policy clear")).text).toStartWith("Tokenbar: cleared");
      expect(s.rt.admissionPolicy()).toBeNull();
      const invite = (await owned("invite review my PR")).text;
      expect(invite).toContain("tbi_fake");
      expect(invite).toContain("The purpose is kept");
      expect(s.server.inviteCreates).toHaveLength(1);
      expect(ownerChecks).toBe(5); // allow twice, policy twice, invite
    });

    it(`approval=${approval}: admit sets and clears admit_if after the command-owner check, keeping addresses and on_miss`, async () => {
      const s = await setup(approval);
      const t = tools(s);
      let ownerChecks = 0;
      const owned = (args: string) => t.command.handler(cmdCtx(args, { assertOwnerCurrent: () => void ownerChecks++ }));
      const set = (await owned("admit is_potential_reply sender_older_than_seconds=86400")).text;
      expect(set).toStartWith("Tokenbar: set admit_if.\nrules: allowlist of 2 address(es), on_miss hold");
      expect(s.server.rules).toEqual([{ ...RULE, admit_if: { is_potential_reply: true, sender_older_than_seconds: 86400 } }]);
      expect((await owned("admit clear")).text).toStartWith("Tokenbar: cleared admit_if.");
      expect(s.server.rules).toEqual([{ type: "allowlist", addresses: [PEER, OTHER], on_miss: "hold" }]);
      expect(ownerChecks).toBe(2);
    });
  }

  it("admit: a sender whose command-owner check fails changes nothing", async () => {
    const s = await setup("human");
    const denied = () => {
      throw new Error("not the command owner");
    };
    const out = await tools(s).command.handler(cmdCtx("admit sender_older_than_seconds=0", { assertOwnerCurrent: denied }));
    expect(out.text).toBe("Tokenbar: not the command owner");
    expect(s.server.rulePatches).toHaveLength(0);
  });

  it("admit validates its words, and refuses on a deny rule or with no allowlist rule", async () => {
    const s = await setup("human");
    const cmd = (args: string) => tools(s).command.handler(cmdCtx(args));
    for (const bad of ["admit", "admit trusted", "admit is_potential_reply=true", "admit clear is_potential_reply", "admit sender_older_than_seconds=-1"]) {
      expect((await cmd(bad)).text).toStartWith('Usage: "/tokenbar admit <is_potential_reply');
    }
    s.server.rules = [{ type: "allowlist", addresses: [PEER] }];
    expect((await cmd("admit is_potential_reply")).text).toContain('admit_if works only with on_miss "hold"');
    s.server.rules = [];
    expect((await cmd("admit is_potential_reply")).text).toContain("no allowlist rule");
    expect(s.server.rulePatches).toHaveLength(0);
  });

  it("validates input, never adds a held sender, and adds nothing on an open account", async () => {
    const s = await setup("human");
    const t = tools(s);
    expect((await t.command.handler(cmdCtx("allow not-an-address"))).text).toStartWith("Usage:");
    expect((await t.command.handler(cmdCtx("policy"))).text).toStartWith("Usage:");
    s.server.held = [{ sender: STRANGER, count: 1, first_at: "a", last_at: "b" }];
    expect((await t.command.handler(cmdCtx(`allow ${STRANGER}`))).text).toContain(`"/tokenbar approve ${STRANGER} allowlist"`);
    expect(s.server.rulePatches).toHaveLength(0);
    // A holding rule with no admit_if keeps none (the default is never added behind the person's back).
    s.server.rules = [{ type: "allowlist", addresses: [PEER], on_miss: "hold" }];
    expect((await t.command.handler(cmdCtx(`allow ${NEW}`))).text).toStartWith(`Tokenbar: added ${NEW}`);
    expect(s.server.rules).toEqual([{ type: "allowlist", addresses: [PEER, NEW], on_miss: "hold" }]);
    s.server.rulePatches.length = 0;
    s.server.rules = [];
    expect((await t.command.handler(cmdCtx(`allow ${NEW}`))).text).toContain("no allowlist rule");
    expect(s.server.rulePatches).toHaveLength(0);
  });

  it("refuses from the tokenbar channel", async () => {
    const s = await setup("human");
    const out = await tools(s).command.handler(cmdCtx(`allow ${NEW}`, { channel: "tokenbar" }));
    expect(out.text).toBe("This command is not available from a Tokenbar conversation.");
    expect(s.server.rulePatches).toHaveLength(0);
  });
});

describe("approval=agent is unchanged", () => {
  it("every widening and narrowing model call runs", async () => {
    const s = await setup("agent");
    const t = tools(s);
    expect(textOf(await t.allowlistSet({ addresses: [PEER, OTHER, NEW] }))).toStartWith("Saved.");
    expect(textOf(await t.allowlistSet({ addresses: [PEER] }))).toStartWith("Saved.");
    expect(textOf(await t.policySet("admit held senders older than a day"))).toStartWith("Saved.");
    expect(textOf(await t.policySet(""))).toStartWith("Cleared");
    expect(textOf(await t.inviteCreate())).toContain("tbi_fake");
    expect(textOf(await t.whoami())).not.toContain(HUMAN_MODE_LINE);
    expect(textOf(await t.whoami())).not.toContain("human mode");
  });
});
