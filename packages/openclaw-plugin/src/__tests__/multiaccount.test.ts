// multiaccount.test.ts — one Tokenbar address per OpenClaw agent: `channels.tokenbar.accounts.<id>`, routed by
// OpenClaw bindings (OpenClaw docs concepts/multi-agent.md "Multiple accounts", channels/channel-routing.md).
//
// Pins:
//   - config: a top-level-only section resolves exactly as before (one account "default", today's credentials
//     path); account entries inherit unset keys from the top level, except the identity keys (a top-level
//     credentialsPath belongs to the account named "default" only; `name` is per account); an invalid account id
//     is a setup error, never a path; defaultAccount picks the default;
//   - runtime: two accounts → two streams, two stores, two consumer locks; a message to account B is handed off
//     with accountId B (B's binding routes it to B's agent); B's held line goes to B's agent; an outbound send for
//     B uses B's JWT; an account id that is not configured is refused, never sent as the default account;
//   - held tools act on the calling agent's account (host `agentId` + OpenClaw routing), refuse when that is
//     ambiguous, and never touch another account; approval is per account;
//   - the "/tokenbar" command takes --account, and refuses without it when several accounts exist.
import { afterEach, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadCredentials, saveCredentials, stateDirFor } from "@tokenbar/receive-core";
import { inboxItem, startFakeTokenbar, type FakeTokenbar } from "@tokenbar/receive-core/testing/fake-tokenbar.ts";
import { AccountRuntime, defaultCredentialsPath } from "../account.ts";
import { createTokenbarChannel } from "../channel.ts";
import { currentApproval, defaultTokenbarAccountId, listTokenbarAccountIds, resolveTokenbarAccount } from "../config.ts";
import { getAccount } from "../runtime.ts";
import { heldToolFactories, routeAgentOf, tokenbarCommand, type ToolDeps } from "../tools.ts";
import { createFakeHost, type FakeHost } from "./fake-host.ts";

const MAIN_ADDR = "main-agent-1@tokenbar.me";
const FORGE_ADDR = "forge-agent-2@tokenbar.me";
const PEER = "bold-eagle-7@tokenbar.me";
const STRANGER = "stranger-cat-1@tokenbar.me";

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

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function server(address: string, mt: string): FakeTokenbar {
  const s = startFakeTokenbar({ address, masterToken: mt });
  cleanups.push(() => s.stop());
  return s;
}

const BINDINGS = [
  { agentId: "main", match: { channel: "tokenbar", accountId: "main" } },
  { agentId: "forge", match: { channel: "tokenbar", accountId: "forge" } },
];

describe("config resolution", () => {
  it("a top-level-only section resolves exactly as before: one account `default`, today's credentials path", () => {
    const cfg = { channels: { tokenbar: { credentialsPath: "/x/c.json", origin: "https://tb.example.com", autoRegister: true, approval: "agent", dmPolicy: "open" } } } as never;
    expect(listTokenbarAccountIds(cfg)).toEqual(["default"]);
    expect(defaultTokenbarAccountId(cfg)).toBe("default");
    // The exact object today's resolver returned (toEqual ignores the new keys only while they are undefined).
    expect(resolveTokenbarAccount(cfg)).toEqual({
      accountId: "default",
      configured: true,
      enabled: true,
      credentialsPath: "/x/c.json",
      origin: "https://tb.example.com",
      originError: undefined,
      autoRegister: true,
      approval: "agent",
      dmPolicy: "open",
    } as never);
    expect(resolveTokenbarAccount(cfg, "default")).toEqual(resolveTokenbarAccount(cfg));
    expect(resolveTokenbarAccount(cfg).name).toBeUndefined(); // registration body unchanged: no name
    expect(defaultCredentialsPath("/state")).toBe(join("/state", "tokenbar", "credentials.json"));
    expect(defaultCredentialsPath("/state", "default")).toBe(join("/state", "tokenbar", "credentials.json"));
    expect(listTokenbarAccountIds({} as never)).toEqual([]);
    expect(listTokenbarAccountIds({ channels: { tokenbar: { accounts: {} } } } as never)).toEqual(["default"]);
  });

  it("accounts inherit unset keys from the top level and override the ones they set", () => {
    const cfg = {
      channels: {
        tokenbar: {
          origin: "https://tb.example.com",
          autoRegister: true,
          approval: "agent",
          dmPolicy: "open",
          accounts: { main: {}, forge: { approval: "human", origin: "https://forge.example.com", autoRegister: false, dmPolicy: "pairing", name: "Forge" } },
        },
      },
    } as never;
    expect(listTokenbarAccountIds(cfg)).toEqual(["forge", "main"]);
    expect(resolveTokenbarAccount(cfg, "main")).toMatchObject({ accountId: "main", configured: true, enabled: true, origin: "https://tb.example.com", autoRegister: true, approval: "agent", dmPolicy: "open", name: "main" });
    expect(resolveTokenbarAccount(cfg, "forge")).toMatchObject({ accountId: "forge", configured: true, origin: "https://forge.example.com", autoRegister: false, approval: "human", dmPolicy: "pairing", name: "Forge" });
    expect(currentApproval(cfg, "main")).toBe("agent");
    expect(currentApproval(cfg, "forge")).toBe("human");
    // enabled: the channel switch stops every account; an account can stop itself.
    const off = { channels: { tokenbar: { enabled: false, accounts: { main: {} } } } } as never;
    expect(resolveTokenbarAccount(off, "main").enabled).toBe(false);
    const oneOff = { channels: { tokenbar: { accounts: { main: {}, forge: { enabled: false } } } } } as never;
    expect(resolveTokenbarAccount(oneOff, "main").enabled).toBe(true);
    expect(resolveTokenbarAccount(oneOff, "forge").enabled).toBe(false);
    // A bad origin names the key it came from.
    const bad = { channels: { tokenbar: { accounts: { forge: { origin: "http://tokenbar.example.com" } } } } } as never;
    expect(resolveTokenbarAccount(bad, "forge").originError).toContain("channels.tokenbar.accounts.forge.origin must use https://");
  });

  it("each account has its own credentials file; a top-level credentialsPath belongs to `default` only", () => {
    const cfg = { channels: { tokenbar: { credentialsPath: "/old/credentials.json", accounts: { default: {}, forge: {}, scout: { credentialsPath: "/s/c.json" } } } } } as never;
    expect(resolveTokenbarAccount(cfg, "default").credentialsPath).toBe("/old/credentials.json");
    expect(resolveTokenbarAccount(cfg, "forge").credentialsPath).toBeUndefined();
    expect(resolveTokenbarAccount(cfg, "scout").credentialsPath).toBe("/s/c.json");
    expect(defaultCredentialsPath("/state", "forge")).toBe(join("/state", "tokenbar", "accounts", "forge", "credentials.json"));
    // Separate files → separate receive state directories (store + consumer lock).
    expect(stateDirFor(defaultCredentialsPath("/state", "forge"))).not.toBe(stateDirFor(defaultCredentialsPath("/state", "main")));
  });

  it("defaultAccount picks the default; else `default` when present; else the first id (sorted)", () => {
    expect(defaultTokenbarAccountId({ channels: { tokenbar: { defaultAccount: "main", accounts: { main: {}, forge: {} } } } } as never)).toBe("main");
    expect(defaultTokenbarAccountId({ channels: { tokenbar: { accounts: { forge: {}, default: {} } } } } as never)).toBe("default");
    expect(defaultTokenbarAccountId({ channels: { tokenbar: { accounts: { scout: {}, forge: {} } } } } as never)).toBe("forge");
    expect(defaultTokenbarAccountId({ channels: { tokenbar: { defaultAccount: "ghost", accounts: { scout: {}, forge: {} } } } } as never)).toBe("forge");
    const cfg = { channels: { tokenbar: { defaultAccount: "main", accounts: { main: { approval: "agent" }, forge: {} } } } } as never;
    expect(resolveTokenbarAccount(cfg).accountId).toBe("main"); // no id → the default account
    expect(resolveTokenbarAccount(cfg, "").accountId).toBe("main"); // an empty id selects the default
    expect(currentApproval(cfg)).toBe("agent");
  });

  it("an invalid account id is a setup error, never a path; an id with no entry is not configured", async () => {
    for (const id of ["../evil", "Forge", "a/b", "-x", "_x", "x".repeat(65), "a b", "ok\u0000"]) {
      const cfg = { channels: { tokenbar: { autoRegister: true, accounts: { [id]: {} } } } } as never;
      const a = resolveTokenbarAccount(cfg, id);
      expect({ id, error: a.accountIdError }).toEqual({ id, error: expect.stringContaining("is not a valid Tokenbar account id") });
      expect(a.credentialsPath).toBeUndefined();
    }
    expect(resolveTokenbarAccount({ channels: { tokenbar: { accounts: { forge: {} } } } } as never, "x".repeat(64)).accountIdError).toBeUndefined();
    expect(resolveTokenbarAccount({ channels: { tokenbar: { accounts: { forge: {} } } } } as never, "ghost")).toMatchObject({ configured: false });

    const ch = createTokenbarChannel();
    const evil = { channels: { tokenbar: { autoRegister: true, accounts: { "../evil": {} } } } } as never;
    const a = ch.config.resolveAccount(evil, "../evil");
    expect(ch.config.isConfigured!(a, evil)).toBe(false);
    expect(ch.config.unconfiguredReason!(a, evil)).toContain("is not a valid Tokenbar account id");

    const dir = await tempDir("tb-oc-badid-");
    const host = createFakeHost(evil as never);
    const started = createTokenbarChannel({ host: () => host.host, stateDir: () => dir, account: { logSink: () => undefined } });
    const { ctx } = fakeCtx("../evil", a);
    await expect(started.gateway!.startAccount!(ctx)).rejects.toThrow(/is not a valid Tokenbar account id/);
    expect(existsSync(join(dir, "tokenbar"))).toBe(false);
    expect(existsSync(join(dir, "evil"))).toBe(false);
  });
});

function fakeCtx(accountId: string, account: unknown) {
  const abort = new AbortController();
  let status: Record<string, unknown> = { accountId };
  return {
    abort,
    ctx: {
      cfg: {},
      accountId,
      account,
      runtime: {},
      abortSignal: abort.signal,
      log: { info: () => undefined, warn: () => undefined, error: () => undefined },
      getStatus: () => status,
      setStatus: (next: Record<string, unknown>) => (status = next),
    } as never,
  };
}

interface Fleet {
  readonly dir: string;
  readonly host: FakeHost;
  readonly a: FakeTokenbar; // account main
  readonly b: FakeTokenbar; // account forge
  readonly ch: ReturnType<typeof createTokenbarChannel>;
  readonly cfg: Record<string, any>;
  start(id: string): Promise<void>;
}

/** Two accounts (main → server a, forge → server b), each with credentials at its default path. */
async function fleet(o: { preexisting?: boolean; tokenbar?: Record<string, unknown>; accounts?: Record<string, Record<string, unknown>> } = {}): Promise<Fleet> {
  const dir = await tempDir("tb-oc-fleet-");
  const a = server(MAIN_ADDR, "mt_main_secret");
  const b = server(FORGE_ADDR, "mt_forge_secret");
  if (o.preexisting !== false) {
    saveCredentials(defaultCredentialsPath(dir, "main"), { origin: a.origin, address: MAIN_ADDR, master_token: "mt_main_secret" });
    saveCredentials(defaultCredentialsPath(dir, "forge"), { origin: b.origin, address: FORGE_ADDR, master_token: "mt_forge_secret" });
  }
  const cfg: Record<string, any> = {
    bindings: BINDINGS,
    channels: { tokenbar: { defaultAccount: "main", ...o.tokenbar, accounts: o.accounts ?? { main: { origin: a.origin }, forge: { origin: b.origin } } } },
  };
  const host = createFakeHost(cfg);
  const ch = createTokenbarChannel({ host: () => host.host, stateDir: () => dir, account: { logSink: () => undefined, reconnect: { baseMs: 10, maxMs: 50 } } });
  const f: Fleet = {
    dir,
    host,
    a,
    b,
    ch,
    cfg,
    async start(id) {
      const { abort, ctx } = fakeCtx(id, ch.config.resolveAccount(cfg as never, id));
      const run = ch.gateway!.startAccount!(ctx);
      cleanups.push(async () => {
        abort.abort();
        await run.catch(() => undefined);
      });
      await until(() => getAccount(id) !== undefined, `account ${id} running`);
    },
  };
  return f;
}

describe("runtime: one stream, store and identity per account", () => {
  it("two accounts → two streams and two stores; a message to forge is handed off with accountId forge to Forge", async () => {
    const f = await fleet();
    await f.start("main");
    await f.start("forge");
    await until(() => f.a.streamsOpened() === 1 && f.b.streamsOpened() === 1, "two streams");
    expect(getAccount("main")).not.toBe(getAccount("forge"));
    expect(getAccount("main")!.address).toBe(MAIN_ADDR);
    expect(getAccount("forge")!.address).toBe(FORGE_ADDR);
    for (const id of ["main", "forge"]) expect(existsSync(join(stateDirFor(defaultCredentialsPath(f.dir, id)), "consumer.lock"))).toBe(true);

    const item = inboxItem({ from: PEER, body: "for forge only" });
    f.b.deliver(item);
    await until(() => f.b.acks().includes(item.id), "forge ACK");
    expect(f.a.acks()).toHaveLength(0);
    expect(f.host.runs).toHaveLength(1);
    const run = f.host.runs[0]!;
    expect(f.host.calls[0]).toMatchObject({ channel: "tokenbar", accountId: "forge" });
    expect(f.host.routes.find((r) => r.peer?.id === PEER)).toMatchObject({ channel: "tokenbar", accountId: "forge", dmScope: "per-account-channel-peer" });
    expect(run.plan).toMatchObject({ accountId: "forge", route: { agentId: "forge", sessionKey: `agent:forge:tokenbar:forge:direct:${PEER}` } });
    expect(run.ctx).toMatchObject({ accountId: "forge", route: { agentId: "forge", accountId: "forge" } });
    expect(run.plan.botLoopProtection).toMatchObject({ scopeId: "forge", receiverId: FORGE_ADDR });
    // Forge's store has the message; main's store does not.
    const store = (id: string) => join(stateDirFor(defaultCredentialsPath(f.dir, id)), "inbox.jsonl");
    expect(existsSync(store("forge")) && (await Bun.file(store("forge")).text()).includes(item.id)).toBe(true);
    expect(existsSync(store("main")) && (await Bun.file(store("main")).text()).includes(item.id)).toBe(false);
  });

  it("a reply on forge's turn goes out with forge's JWT; a held notice on forge reaches Forge's main session", async () => {
    const f = await fleet({ tokenbar: { approval: "human" } });
    await f.start("main");
    await f.start("forge");
    await until(() => f.b.streamsOpened() === 1, "forge stream");
    f.host.replies = ["from forge"];
    f.b.deliver(inboxItem({ from: PEER }));
    await until(() => f.b.posts.length === 1, "reply posted on forge");
    expect(f.b.posts[0]).toMatchObject({ to: PEER, body: "from forge", authorization: `Bearer ${f.b.jwts[f.b.jwts.length - 1]}` });
    expect(f.a.posts).toHaveLength(0);

    f.b.push({ type: "notice", version: 1, notice: { kind: "held", sender: STRANGER, held_count: 1, at: "2026-11-05T10:00:00Z" } });
    await until(() => f.host.systemEvents.length === 1, "held line");
    expect(f.host.systemEvents[0]!.options).toMatchObject({ agentId: "forge", sessionKey: "agent:forge:main" });
    // Several accounts: the human's commands in the line name this account (the command refuses to guess).
    expect(f.host.systemEvents[0]!.text).toContain(`"/tokenbar approve ${STRANGER} --account forge"`);
    expect(f.host.systemEvents[0]!.text).toContain(`"/tokenbar reject ${STRANGER} --account forge"`);
    expect(f.host.heartbeats[0]).toMatchObject({ agentId: "forge", sessionKey: "agent:forge:main" });
  });

  it("outbound.sendText uses the account it names; no id → defaultAccount; an unknown id is refused, never sent", async () => {
    const f = await fleet();
    await f.start("main");
    await f.start("forge");
    const send = (accountId: string | undefined, text: string) => f.ch.outbound!.sendText!({ cfg: f.cfg as never, to: `tokenbar:${PEER}`, text, ...(accountId === undefined ? {} : { accountId }) });
    await send("forge", "as forge");
    expect(f.b.posts.map((p) => p.body)).toEqual(["as forge"]);
    expect(f.b.posts[0]!.authorization).toBe(`Bearer ${f.b.jwts[f.b.jwts.length - 1]}`);
    expect(f.a.posts).toHaveLength(0);
    await send(undefined, "as default");
    expect(f.a.posts.map((p) => p.body)).toEqual(["as default"]);
    await expect(send("telegram-bot", "nope")).rejects.toThrow(/no Tokenbar account "telegram-bot" is running/);
    expect(f.a.posts).toHaveLength(1);
    expect(f.b.posts).toHaveLength(1);
  });

  it("autoRegister registers each account with its own name, credentials file and pairing default", async () => {
    const f = await fleet({ preexisting: false, tokenbar: { autoRegister: true } });
    await f.start("main");
    await f.start("forge");
    expect(f.a.registrations).toEqual([{ name: "main", description: "OpenClaw agent (Tokenbar channel plugin)" }]);
    expect(f.b.registrations).toEqual([{ name: "forge", description: "OpenClaw agent (Tokenbar channel plugin)" }]);
    expect(loadCredentials(defaultCredentialsPath(f.dir, "main"))?.address).toBe(MAIN_ADDR);
    expect(loadCredentials(defaultCredentialsPath(f.dir, "forge"))?.address).toBe(FORGE_ADDR);
    // GA v0.5.0 standard preset rules: Bartender allowlisted + rate_limit_per_sender + max_body_size.
    const pairing = [
      {
        inbound_rules: [
          { type: "allowlist", addresses: ["bartender@tokenbar.me"], on_miss: "hold", admit_if: { is_potential_reply: true, reply_window_days: 30 } },
          { type: "rate_limit_per_sender", max_per_hour: 30 },
          { type: "max_body_size", bytes: 32768 },
        ],
      },
    ];
    expect(f.a.rulePatches).toEqual(pairing);
    expect(f.b.rulePatches).toEqual(pairing);
  });

  it("two accounts on one credentials file: the second refuses to start with a clear error", async () => {
    const dir = await tempDir("tb-oc-shared-");
    const a = server(MAIN_ADDR, "mt_main_secret");
    const shared = join(dir, "shared.json");
    saveCredentials(shared, { origin: a.origin, address: MAIN_ADDR, master_token: "mt_main_secret" });
    const cfg = { channels: { tokenbar: { accounts: { main: { credentialsPath: shared }, forge: { credentialsPath: shared } } } } };
    const host = createFakeHost(cfg);
    const ch = createTokenbarChannel({ host: () => host.host, stateDir: () => dir, account: { logSink: () => undefined, reconnect: { baseMs: 10, maxMs: 50 } } });
    const first = fakeCtx("main", ch.config.resolveAccount(cfg as never, "main"));
    const run = ch.gateway!.startAccount!(first.ctx);
    cleanups.push(async () => {
      first.abort.abort();
      await run.catch(() => undefined);
    });
    await until(() => getAccount("main") !== undefined, "main running");
    // main is registered before it logs in and dials: wait for its stream, so the count below
    // measures what forge did, not how far main got.
    await until(() => a.connections() === 1, "main stream");
    const second = fakeCtx("forge", ch.config.resolveAccount(cfg as never, "forge"));
    await expect(ch.gateway!.startAccount!(second.ctx)).rejects.toThrow(/accounts "forge" and "main" share the credentials file/);
    expect(a.connections()).toBe(1);
  });
});

/** Two started AccountRuntimes (main, forge) plus tool deps that route like the gateway. */
async function toolFleet(tokenbar: Record<string, unknown> = {}, accounts: Record<string, Record<string, unknown>> = { main: {}, forge: {} }) {
  const dir = await tempDir("tb-oc-tools-");
  const a = server(MAIN_ADDR, "mt_main_secret");
  const b = server(FORGE_ADDR, "mt_forge_secret");
  const servers: Record<string, FakeTokenbar> = { main: a, forge: b };
  const cfg: Record<string, any> = { bindings: BINDINGS, channels: { tokenbar: { ...tokenbar, accounts } } };
  const host = createFakeHost(cfg);
  const rts: Record<string, AccountRuntime> = {};
  for (const [id, s] of Object.entries(servers)) {
    if (!(id in accounts)) continue;
    const credentialsPath = join(dir, `${id}.json`);
    saveCredentials(credentialsPath, { origin: s.origin, address: s.address, master_token: s.masterToken });
    const rt = new AccountRuntime({ account: resolveTokenbarAccount(cfg as never, id), credentialsPath, host: host.host, config: () => host.cfg as never, logSink: () => undefined, reconnect: { baseMs: 10, maxMs: 50 } });
    cleanups.push(() => rt.stop());
    await rt.start();
    rts[id] = rt;
  }
  const accessed: string[] = [];
  const deps: ToolDeps = {
    config: () => host.cfg as never,
    account: (id) => {
      accessed.push(id);
      return rts[id];
    },
    agentOf: routeAgentOf(() => host.host.channel.routing),
  };
  return { a, b, host, cfg, rts, deps, accessed };
}

const agentCtx = (agentId: string | undefined) => ({ agentId, messageChannel: "telegram", sessionKey: agentId ? `agent:${agentId}:main` : undefined }) as never;
const textOf = (r: { content: unknown[] }) => (r.content[0] as { text: string }).text;

describe("held tools act on the calling agent's own account", () => {
  it("tokenbar_held_list reads the account bound to the calling agent, and only that one", async () => {
    const t = await toolFleet();
    t.a.held = [{ sender: STRANGER, count: 1, first_at: "a", last_at: "b" }];
    t.b.held = [{ sender: "other-dog-2@tokenbar.me", count: 4, first_at: "c", last_at: "d" }];
    const f = heldToolFactories(t.deps);
    const forge = await f.tokenbar_held_list(agentCtx("forge"))!.execute("t1", {});
    expect(textOf(forge)).toContain("- other-dog-2@tokenbar.me: 4 held message(s)");
    expect(textOf(forge)).not.toContain(STRANGER);
    const main = await f.tokenbar_held_list(agentCtx("main"))!.execute("t2", {});
    expect(textOf(main)).toContain(`- ${STRANGER}: 1 held message(s)`);
    expect(t.accessed).toEqual(["forge", "main"]);
  });

  it("refuses without touching any account when the account is ambiguous or missing", async () => {
    const t = await toolFleet();
    const f = heldToolFactories(t.deps);
    expect(f.tokenbar_held_list(agentCtx(undefined))).toBeNull();
    // An agent that holds none of the accounts is offered no held tool (tools.ts notOffered); a call that arrives anyway
    // (the tool was assembled while a binding gave it an account, removed since) refuses.
    expect(f.tokenbar_held_list(agentCtx("scout"))).toBeNull();
    t.host.cfg.bindings = [{ agentId: "scout", match: { channel: "tokenbar", accountId: "main" } }, BINDINGS[1]];
    const assembled = f.tokenbar_held_list(agentCtx("scout"))!;
    t.host.cfg.bindings = BINDINGS;
    const unbound = await assembled.execute("t2", {});
    expect(textOf(unbound)).toBe('Refused: agent "scout" has no Tokenbar account on this gateway (configured: forge, main). Create one with tokenbar_account {action: "create"}.');
    // An agent bound to two accounts is ambiguous too.
    t.host.cfg.bindings = [
      { agentId: "forge", match: { channel: "tokenbar", accountId: "main" } },
      { agentId: "forge", match: { channel: "tokenbar", accountId: "forge" } },
    ];
    const twice = await f.tokenbar_held_list(agentCtx("forge"))!.execute("t3", {});
    expect(textOf(twice)).toStartWith('Refused: agent "forge" is bound to several Tokenbar accounts (forge, main)');
    expect(t.accessed).toEqual([]); // no account runtime was touched
  });

  it("approval is per account: forge (agent) gets the decision tools, main (human) does not; a call acts on forge only", async () => {
    const t = await toolFleet({}, { main: { approval: "human" }, forge: { approval: "agent" } });
    const f = heldToolFactories(t.deps);
    expect(f.tokenbar_held_approve(agentCtx("main"))).toBeNull();
    expect(f.tokenbar_held_reject(agentCtx("main"))).toBeNull();
    expect(f.tokenbar_held_approve(agentCtx(undefined))).toBeNull(); // mode unknown → no decision tool
    t.b.held = [{ sender: STRANGER, count: 2, first_at: "a", last_at: "b" }];
    const reject = f.tokenbar_held_reject(agentCtx("forge"))!;
    const r = await f.tokenbar_held_approve(agentCtx("forge"))!.execute("t1", { sender: STRANGER });
    expect(textOf(r)).toContain(`Released 2 held message(s) from ${STRANGER}`);
    expect(t.b.heldCalls).toEqual([{ sender: STRANGER, action: "approve", body: { up_to: "b" } }]); // bounded by the facts' last_at (D48)
    expect(t.a.heldCalls).toHaveLength(0);
    // Forge switched to human mode after assembly: the call re-reads forge's mode and refuses.
    (t.host.cfg as any).channels.tokenbar.accounts.forge.approval = "human";
    expect(textOf(await reject.execute("t2", { sender: STRANGER }))).toStartWith("Refused: approval=human.");
    expect(f.tokenbar_held_reject(agentCtx("forge"))).toBeNull();
    expect(t.b.heldCalls).toHaveLength(1);
  });

  // One account configured: it belongs to the agent its route gives, and no other agent has a tool on it. Pinned with
  // this file's routing double, over every tool factory and with no server, in one-account.test.ts.
});

describe('"/tokenbar" with several accounts', () => {
  const cmdCtx = (args: string, channel = "telegram") => ({ channel, args, commandBody: `/tokenbar ${args}`, isAuthorizedSender: true, config: {} }) as never;

  it("approve/reject/held need --account; without it the command refuses and lists the ids", async () => {
    const t = await toolFleet({ approval: "human" });
    t.b.held = [{ sender: STRANGER, count: 1, first_at: "a", last_at: "b" }];
    const cmd = tokenbarCommand(t.deps);
    for (const args of [`approve ${STRANGER}`, `reject ${STRANGER}`, "held"]) {
      const out = await cmd.handler(cmdCtx(args));
      expect(out.text).toContain('2 Tokenbar accounts are configured (forge, main); add "--account <id>"');
    }
    expect(t.a.heldCalls.length + t.b.heldCalls.length).toBe(0);
    expect((await cmd.handler(cmdCtx("held --account forge"))).text).toContain('This is Tokenbar account "forge": add "--account forge" to the command.');
    const ok = await cmd.handler(cmdCtx(`approve ${STRANGER} --account forge`));
    expect(ok.text).toContain(`Released 1 held message(s) from ${STRANGER}`);
    expect(t.b.heldCalls).toEqual([{ sender: STRANGER, action: "approve", body: { up_to: "b" } }]); // bounded by the facts' last_at (D48)
    expect(t.a.heldCalls).toHaveLength(0);
    const flagFirst = await cmd.handler(cmdCtx(`--account=main reject ${STRANGER}`));
    expect(flagFirst.text).toContain(`Nothing is held from ${STRANGER}`);
    expect(t.a.heldCalls).toEqual([{ sender: STRANGER, action: "reject", body: {} }]);
    t.b.held = [{ sender: STRANGER, count: 1, first_at: "a", last_at: "b" }];
    expect((await cmd.handler(cmdCtx(`approve ${STRANGER} allowlist --account forge`))).text).toContain("Released");
    expect(t.b.heldCalls[1]).toEqual({ sender: STRANGER, action: "approve", body: { allowlist: true, up_to: "b" } });
  });

  it("refuses an unknown --account and a missing value; status without --account shows every account", async () => {
    const t = await toolFleet();
    const cmd = tokenbarCommand(t.deps);
    expect((await cmd.handler(cmdCtx(`approve ${STRANGER} --account ghost`))).text).toBe('Tokenbar: no account "ghost" is configured (forge, main).');
    expect((await cmd.handler(cmdCtx(`approve ${STRANGER} --account`))).text).toStartWith("Usage:");
    const status = (await cmd.handler(cmdCtx(""))).text;
    expect(status).toContain(`[forge] Tokenbar ${FORGE_ADDR}`);
    expect(status).toContain(`[main] Tokenbar ${MAIN_ADDR}`);
    expect((await cmd.handler(cmdCtx("--account forge"))).text).toStartWith(`Tokenbar ${FORGE_ADDR}`);
    expect((await cmd.handler(cmdCtx(`approve ${STRANGER} --account forge`, "tokenbar"))).text).toBe("This command is not available from a Tokenbar conversation.");
    expect(t.a.heldCalls.length + t.b.heldCalls.length).toBe(0);
  });
});
