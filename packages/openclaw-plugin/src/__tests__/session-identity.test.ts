// session-identity.test.ts — per-session / per-thread explicit, on-demand Tokenbar identities in the OpenClaw plugin
// (session-identity.ts; parity with the Hermes plugin's session_identity.py), DB-free: a loopback multi-account Tokenbar
// fake (each POST /register mints its own address and token, each account has its own stream) and the fake host.
//
// Pins:
//   1. a session without a binding never registers anything: it acts as the configured account, and no bindings file appears;
//   2. "/tokenbar_account register" binds an isolated identity (0600 credentials, its own live stream) to that session
//      only; a second session gets a distinct one; a message to one never reaches the other or the configured account;
//   3. after the channel stops and starts again (the in-memory runtimes cleared), both sessions resume their exact
//      addresses from session-bindings.json, one corrupt entry never blocking the healthy ones;
//   4. fail closed (never the configured account): a missing bound credentials file, a symlinked sessions/ or bindings
//      file, a control character in the session key, a null entry (never overwritten), a second registration in one
//      session, the 64-binding cap;
//   5. tokenbar_account_register refuses under approval=human (a tightened configured account too) and in a peer's
//      session; "/tokenbar_account register" carries an active tighten into the new identity before the binding exists;
//   6. deleting session A's identity unbinds only A and leaves session B's identity running.

import { afterEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Server, ServerWebSocket } from "bun";
import { loadCredentials, saveCredentials, stateDirFor } from "@tokenbar/receive-core";
import { createTokenbarChannel } from "../channel.ts";
import { getAccount, getSessionRuntime, getSessionRuntimeEnv, isPeerTurn, listSessionRuntimes, liveSessionOwner, notePeerTurnSessionKey, registerSessionRuntime, setSessionRuntimeEnv } from "../runtime.ts";
import { HOST_OPERATIONAL_TEXTS } from "../outbound.ts";
import {
  ACCOUNT_DIR_ATTEMPTS,
  BINDINGS_FILE,
  LIVE_UNREADABLE_TEXT,
  MAX_SESSION_BINDINGS,
  REGISTER_HUMAN_TEXT,
  START_CANCELLED_TEXT,
  SessionIdentityError,
  accountDirId,
  lookupSessionBinding,
  normalizeSessionKey,
  registerSessionIdentity,
  reservedAccountIds,
  sessionRuntimesLoading,
  startBoundSessionRuntimes,
  startSessionRuntime,
  stopAllSessionRuntimes,
} from "../session-identity.ts";
import { ACCOUNT_REGISTER_TOOL_NAME, COMMAND_CHANNEL_REFUSAL, accountRegisterToolFactory, hitlCommands, inviteToolFactories, pausedReadToolFactory, selfToolFactories, toolFactories, type ToolDeps } from "../tools.ts";
import { createFakeHost, type FakeHost } from "./fake-host.ts";
import { HostRecord } from "./host-record.ts";

const DEFAULT_ADDR = "amber-fox-4729@tokenbar.me";
const DEFAULT_MT = "mt_default_secret_value";
const PEER = "bold-eagle-7@tokenbar.me";
const KEY_A = "agent:main:telegram:direct:alice";
const KEY_B = "agent:main:discord:channel:dev:thread:42";
const KEY_C = "agent:main:main";
const PEER_KEY = `agent:main:tokenbar:default:direct:${PEER}`;

// ── a loopback Tokenbar fake with any number of accounts ───────────────────────────────────────────────────────────

interface FakeAccount {
  readonly address: string;
  token: string;
  rules: unknown[];
  deleted: boolean;
  socket: ServerWebSocket<{ address: string }> | null;
  streams: number;
}

interface MultiFake {
  readonly origin: string;
  readonly accounts: Map<string, FakeAccount>;
  readonly registrations: Array<Record<string, unknown>>;
  readonly rulePatches: Array<{ address: string; body: unknown }>;
  readonly deletes: string[];
  push(address: string, frame: unknown): void;
  stop(): void;
}

function startMultiFake(seed: { address: string; token: string }): MultiFake {
  const accounts = new Map<string, FakeAccount>();
  const jwts = new Map<string, string>();
  let n = 0;
  const add = (address: string, token: string) => {
    const a: FakeAccount = { address, token, rules: [], deleted: false, socket: null, streams: 0 };
    accounts.set(address, a);
    return a;
  };
  add(seed.address, seed.token);
  const mint = (address: string) => {
    const jwt = `jwt.${Buffer.from(address).toString("base64url")}.${(n += 1)}`;
    jwts.set(jwt, address);
    return jwt;
  };
  const json = (body: unknown, status = 200) => Response.json(body, { status });
  const who = (req: Request): FakeAccount | undefined => {
    const h = req.headers.get("authorization") ?? "";
    const address = jwts.get(h.replace(/^Bearer /, ""));
    const a = address === undefined ? undefined : accounts.get(address);
    return a !== undefined && !a.deleted ? a : undefined;
  };
  const f: MultiFake = {
    origin: "",
    accounts,
    registrations: [],
    rulePatches: [],
    deletes: [],
    push: (address, frame) => {
      const s = accounts.get(address)?.socket;
      if (!s) throw new Error(`no stream for ${address}`);
      s.send(JSON.stringify(frame));
    },
    stop: () => server.stop(true),
  };
  const server: Server<{ address: string }> = Bun.serve<{ address: string }>({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req, srv) {
      const url = new URL(req.url);
      const p = url.pathname;
      if (p === "/register" && req.method === "POST") {
        const body = (await req.json()) as Record<string, unknown>;
        f.registrations.push(body);
        const k = f.registrations.length;
        const address = `sess-${k}-${Math.random().toString(36).slice(2, 7)}@tokenbar.me`;
        const token = `mt_session_${k}_${Math.random().toString(36).slice(2, 12)}`;
        add(address, token);
        return json({ account: { address }, master_token: token, jwt: mint(address) }, 201);
      }
      if (p === "/login" && req.method === "POST") {
        const b = (await req.json()) as { address?: string; master_token?: string };
        const a = b.address === undefined ? undefined : accounts.get(b.address);
        if (a === undefined || a.deleted || a.token !== b.master_token) return json({ type: "unauthorized", status: 401, reason: "login_failed" }, 401);
        return json({ jwt: mint(a.address) });
      }
      const a = who(req);
      if (a === undefined) return json({ type: "unauthorized" }, 401);
      if (p === "/messages/stream") {
        a.streams += 1;
        if (srv.upgrade(req, { data: { address: a.address } })) return undefined as unknown as Response;
        return json({ type: "upgrade_failed" }, 400);
      }
      if (p === "/me/communication-preferences" && req.method === "GET") return json({ inbound_rules: a.rules, accept_email: true, inbound_tags: [], webhook_url: null, webhook_status: "none", webhook_disabled_reason: null });
      if (p === "/me/communication-preferences" && req.method === "PATCH") {
        const body = (await req.json()) as { inbound_rules?: unknown[] };
        f.rulePatches.push({ address: a.address, body });
        if (Array.isArray(body.inbound_rules)) a.rules = body.inbound_rules;
        return json({ inbound_rules: a.rules });
      }
      if (p === "/me/held" && req.method === "GET") return json({ held: [], next_cursor: null, total_senders: 0 });
      if (p === "/me/invites" && req.method === "GET") return json({ invites: [] });
      if (p === "/me" && req.method === "DELETE") {
        const body = (await req.json()) as { master_token?: string; confirm_address?: string };
        if (body.master_token !== a.token) return json({ type: "unauthorized" }, 401);
        if (body.confirm_address?.toLowerCase() !== a.address.toLowerCase()) return json({ type: "unprocessable" }, 422);
        a.deleted = true;
        f.deletes.push(a.address);
        a.socket?.close(4001, "deleted");
        return json({ deleted: true, address: a.address, deleted_at: "2026-12-14T10:00:00Z" });
      }
      return json({ type: "not_found" }, 404);
    },
    websocket: {
      open(ws) {
        const a = accounts.get(ws.data.address)!;
        a.socket = ws;
        ws.send(JSON.stringify({ type: "hello", version: 1, max_in_flight_count: 64, max_in_flight_bytes: 1048576 }));
        ws.send(JSON.stringify({ type: "drained", version: 1 }));
      },
      message() {},
      close(ws) {
        const a = accounts.get(ws.data.address);
        if (a?.socket === ws) a.socket = null;
      },
    },
  });
  (f as { origin: string }).origin = `http://127.0.0.1:${server.port}`;
  return f;
}

let seq = 0;
function messageFrame(from: string, body: string): Record<string, unknown> {
  seq += 1;
  return {
    type: "message",
    version: 1,
    message: { id: `msg_sess_${seq}_${Math.random().toString(36).slice(2, 8)}`, from_id: `acct-${from.split("@")[0]}`, from, body, format: "markdown", receipt_id: `rcpt_${seq}`, posted_at: new Date(Date.now() + seq).toISOString() },
  };
}

// ── harness ─────────────────────────────────────────────────────────────────────────────────────────────────────

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  await stopAllSessionRuntimes();
  setSessionRuntimeEnv(null);
});

async function until(cond: () => boolean, what: string, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await Bun.sleep(5);
  }
}

const textOf = (r: { content: unknown[] }) => (r.content[0] as { text: string }).text;
const toolCtx = (sessionKey: string | undefined, messageChannel = "telegram") => ({ agentId: "main", messageChannel, sessionKey }) as never;

interface Gateway {
  readonly dir: string;
  readonly base: string;
  readonly server: MultiFake;
  readonly host: FakeHost;
  readonly deps: ToolDeps;
  /** Start the channel's configured account (and with it every bound session identity). */
  start(): Promise<void>;
  /** Abort the channel (gateway stop): every runtime, session identities included, stops. */
  stop(): Promise<void>;
  /** `/<name> <args>` from a chat in session `sessionKey`. */
  run(name: string, args: string, sessionKey: string | undefined, extra?: Record<string, unknown>): Promise<string>;
  whoami(sessionKey: string | undefined): Promise<string>;
  register(sessionKey: string | undefined, params?: Record<string, unknown>, channel?: string): Promise<string>;
  bindings(): Record<string, any>;
}

async function gateway(o: { approval?: "human" | "agent" } = {}): Promise<Gateway> {
  const dir = await mkdtemp(join(tmpdir(), "tb-openclaw-sess-"));
  const server = startMultiFake({ address: DEFAULT_ADDR, token: DEFAULT_MT });
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  cleanups.push(() => server.stop());
  const base = join(dir, "tokenbar");
  const credentialsPath = join(base, "credentials.json");
  saveCredentials(credentialsPath, { origin: server.origin, address: DEFAULT_ADDR, master_token: DEFAULT_MT });
  const cfg = { channels: { tokenbar: { credentialsPath, origin: server.origin, approval: o.approval ?? "agent" } } };
  const host = createFakeHost(cfg);
  const deps: ToolDeps = { config: () => host.cfg as never, stateDir: () => dir };
  let abort: AbortController | null = null;
  let run: Promise<unknown> | null = null;
  const g: Gateway = {
    dir,
    base,
    server,
    host,
    deps,
    async start() {
      const ch = createTokenbarChannel({ host: () => host.host, stateDir: () => dir, account: { logSink: () => undefined, reconnect: { baseMs: 10, maxMs: 50 } } });
      const record = new HostRecord();
      record.start();
      abort = new AbortController();
      run = ch.gateway!.startAccount!(record.taskCtx(ch.config.resolveAccount(host.cfg as never, "default"), abort.signal));
      await until(() => getAccount("default")?.address === DEFAULT_ADDR, "default account started");
      await until(() => sessionRuntimesLoading() === null, "session identities loaded");
    },
    async stop() {
      abort?.abort();
      await run;
      abort = null;
      run = null;
    },
    async run(name, args, sessionKey, extra = {}) {
      const def = hitlCommands(deps).find((c) => c.name === name)!;
      const out = await def.handler({ channel: "telegram", args, commandBody: `/${name} ${args}`, isAuthorizedSender: true, config: {}, sessionKey, ...extra } as never);
      return (out as { text: string }).text;
    },
    async whoami(sessionKey) {
      return textOf(await selfToolFactories(deps).tokenbar_whoami(toolCtx(sessionKey))!.execute("t", {}));
    },
    async register(sessionKey, params = {}, channel = "telegram") {
      const tool = accountRegisterToolFactory(deps)(toolCtx(sessionKey, channel));
      if (tool === null) return "(no tool)";
      return textOf(await tool.execute("t", params));
    },
    bindings() {
      return JSON.parse(readFileSync(join(base, BINDINGS_FILE), "utf8")).bindings;
    },
  };
  cleanups.push(() => g.stop());
  return g;
}

const skey = (k: string) => normalizeSessionKey(k);
const addressOf = (whoami: string) => /^address: (\S+)$/m.exec(whoami)?.[1];

// ── tests ───────────────────────────────────────────────────────────────────────────────────────────────────────

describe("session keys", () => {
  it("are typed, validated before trimming, and never a peer's", () => {
    expect(normalizeSessionKey(undefined)).toBe("");
    expect(normalizeSessionKey("")).toBe("");
    expect(normalizeSessionKey("   ")).toBe("");
    expect(normalizeSessionKey(" agent:main:main ")).toBe("skey:agent:main:main");
    expect(normalizeSessionKey("agent:main:Thread-A")).not.toBe(normalizeSessionKey("agent:main:thread-a")); // collision-free
    for (const bad of ["alice\n", "\talice", "ali\u0000ce", "alice\u007f", "x".repeat(513)]) expect(() => normalizeSessionKey(bad)).toThrow(SessionIdentityError);
    expect(() => normalizeSessionKey(PEER_KEY)).toThrow(SessionIdentityError);
  });
});

describe("explicit, on demand: an unbound session never registers", () => {
  it("acts as the configured account; a gateway start with no bindings registers nothing and writes no bindings file", async () => {
    const g = await gateway();
    await g.start();
    for (const k of [KEY_A, KEY_B, KEY_C]) expect(addressOf(await g.whoami(k))).toBe(DEFAULT_ADDR);
    // A context without a session key has no Tokenbar tool at all (tools.ts inPeerSession), registration included.
    expect(accountRegisterToolFactory(g.deps)(toolCtx(undefined))).toBeNull();
    expect(await g.run("tokenbar_account", "", KEY_A)).toContain(`identity: configured account "default"`);
    expect(g.server.registrations).toHaveLength(0);
    expect(existsSync(join(g.base, BINDINGS_FILE))).toBe(false);
    expect(existsSync(join(g.base, "sessions"))).toBe(false);
    expect(listSessionRuntimes()).toHaveLength(0);
    // The tool exists (an explicit ask), but nothing calls it on its own.
    expect(accountRegisterToolFactory(g.deps)(toolCtx(KEY_A))?.name).toBe(ACCOUNT_REGISTER_TOOL_NAME);
  });
});

describe("two sessions, two isolated identities", () => {
  it("/tokenbar_account register binds 0600 credentials and a live stream to that session only; B gets its own; nothing leaks", async () => {
    const g = await gateway();
    await g.start();
    let checks = 0;
    const caller = { assertOwnerCurrent: () => void (checks += 1) };
    const outA = await g.run("tokenbar_account", "register Alpha Desk", KEY_A, caller);
    expect(checks).toBe(1);
    expect(outA).toStartWith("Tokenbar: registered sess-1-");
    expect(outA).toContain("Receiving: live now.");
    expect(g.server.registrations[0]).toEqual({ name: "Alpha Desk", description: "OpenClaw agent session (Tokenbar channel plugin)" });
    const recA = g.bindings()[skey(KEY_A)];
    expect(recA.address).toStartWith("sess-1-");
    // Canonical: under realpath(<stateBase>) (the temp dir itself may sit behind a symlink).
    expect(recA.credentialsPath).toBe(join(realpathSync(g.base), "sessions", recA.accountId, "credentials.json"));
    expect(statSync(recA.credentialsPath).mode & 0o777).toBe(0o600);
    expect(statSync(join(g.base, BINDINGS_FILE)).mode & 0o777).toBe(0o600);
    expect(statSync(join(g.base, "sessions")).mode & 0o777).toBe(0o700);
    // The master token is never in an answer.
    const tokenA = loadCredentials(recA.credentialsPath)!.master_token;
    expect(outA).not.toContain(tokenA);
    // Its default receiver rules were set on the new account, not the configured one.
    expect(g.server.rulePatches.map((p) => p.address)).toEqual([recA.address]);

    const outB = await g.run("tokenbar_account", "register", KEY_B, caller);
    expect(outB).toStartWith("Tokenbar: registered sess-2-");
    const recB = g.bindings()[skey(KEY_B)];
    expect(recB.address).not.toBe(recA.address);
    expect(recB.accountId).not.toBe(recA.accountId);
    expect(stateDirFor(recB.credentialsPath)).not.toBe(stateDirFor(recA.credentialsPath));

    // Each session acts as its own identity; an unbound session keeps the configured account.
    expect(addressOf(await g.whoami(KEY_A))).toBe(recA.address);
    expect(addressOf(await g.whoami(KEY_B))).toBe(recB.address);
    expect(addressOf(await g.whoami(KEY_C))).toBe(DEFAULT_ADDR);
    expect(await g.whoami(KEY_A)).toContain("identity: this session's own Tokenbar identity");
    // The registered fifteen-tool surface (tokenbar_account whoami, the default action) answers per session alike.
    const domain = toolFactories(g.deps);
    const viaDomain = async (k: string) => textOf(await domain.tokenbar_account(toolCtx(k))!.execute("t", {}));
    expect(addressOf(await viaDomain(KEY_A))).toBe(recA.address);
    expect(addressOf(await viaDomain(KEY_B))).toBe(recB.address);
    expect(addressOf(await viaDomain(KEY_C))).toBe(DEFAULT_ADDR);
    // A bound session has no create action (it has an identity), and registration stays its own standalone tool.
    expect(domain.tokenbar_account(toolCtx(KEY_A))!.parameters).toMatchObject({ properties: { action: { enum: ["whoami", "skills_set", "aliases", "primary_alias_set", "alias_claim"] } } });
    expect(domain.tokenbar_account_register(toolCtx(KEY_A))?.name).toBe(ACCOUNT_REGISTER_TOOL_NAME);
    const statusA = await g.run("tokenbar_account", "", KEY_A);
    expect(statusA).toStartWith(`Tokenbar ${recA.address}`);
    expect(statusA).toContain("identity: this session's own (session-bound since");
    expect(statusA).not.toContain(recB.address); // never another session's binding, nor a count of them
    expect(statusA).not.toMatch(/\b2 session/);

    // Two live streams of their own.
    await until(() => g.server.accounts.get(recA.address)!.socket !== null && g.server.accounts.get(recB.address)!.socket !== null, "both streams open");
    expect(getSessionRuntime(recA.accountId)!.status().stream).toMatch(/live|connected|drained/);

    // A message to A is kept for session A only: no peer turn opens, a content-free line lands in session A.
    const runsBefore = g.host.calls.length;
    g.server.push(recA.address, messageFrame(PEER, "secret for alpha only"));
    await until(() => g.host.systemEvents.some((e) => e.options.sessionKey === KEY_A), "line in session A");
    expect(g.host.calls.length).toBe(runsBefore);
    const line = g.host.systemEvents.find((e) => e.options.sessionKey === KEY_A)!;
    expect(line.options.agentId).toBe("main");
    expect(line.text).toContain(`from ${PEER} arrived for this session's own Tokenbar identity ${recA.address}`);
    expect(line.text).not.toContain("secret for alpha only");
    expect(g.host.systemEvents.some((e) => e.options.sessionKey === KEY_B || e.options.sessionKey === KEY_C)).toBe(false);
    const read = (k: string) => pausedReadToolFactory(g.deps)(toolCtx(k))!.execute("t", { peer: PEER });
    expect(textOf(await read(KEY_B))).toBe(`No kept messages from ${PEER}.`);
    expect(textOf(await read(KEY_C))).toBe(`No kept messages from ${PEER}.`);
    expect(textOf(await read(KEY_A))).toContain("secret for alpha only");
  });
});

describe("restart and resume", () => {
  it("after the gateway stops and starts again both sessions resume their exact addresses; a corrupt entry blocks no one", async () => {
    const g = await gateway();
    await g.start();
    await g.run("tokenbar_account", "register", KEY_A);
    await g.run("tokenbar_account", "register", KEY_B);
    const recA = g.bindings()[skey(KEY_A)];
    const recB = g.bindings()[skey(KEY_B)];
    expect(listSessionRuntimes()).toHaveLength(2);

    await g.stop();
    expect(listSessionRuntimes()).toHaveLength(0); // the in-memory map is gone with the channel
    expect(getAccount("default")).toBeUndefined();
    // A corrupt entry beside the healthy ones, as a damaged file might hold.
    const raw = JSON.parse(readFileSync(join(g.base, BINDINGS_FILE), "utf8"));
    raw.bindings["skey:agent:main:broken"] = { accountId: "../../etc", address: PEER, credentialsPath: "/etc/passwd", origin: g.server.origin };
    writeFileSync(join(g.base, BINDINGS_FILE), JSON.stringify(raw), { mode: 0o600 });

    await g.start();
    await until(() => listSessionRuntimes().length === 2, "both identities resumed");
    expect(getSessionRuntime(recA.accountId)!.address).toBe(recA.address);
    expect(getSessionRuntime(recB.accountId)!.address).toBe(recB.address);
    expect(addressOf(await g.whoami(KEY_A))).toBe(recA.address);
    expect(addressOf(await g.whoami(KEY_B))).toBe(recB.address);
    expect(addressOf(await g.whoami(KEY_C))).toBe(DEFAULT_ADDR);
    expect(g.server.registrations).toHaveLength(2); // resumed, never registered again
    expect(g.server.accounts.get(recA.address)!.streams).toBe(2);
    expect(g.server.accounts.get(recB.address)!.streams).toBe(2);
    // The corrupt entry refuses in its own session (never the configured account).
    expect(await g.whoami("agent:main:broken")).toStartWith("Refused: ");
  });
});

describe("fail closed: a bound session never falls back to the configured account", () => {
  it("a missing bound credentials file refuses, names the address, and registers nothing", async () => {
    const g = await gateway();
    await g.start();
    await g.run("tokenbar_account", "register", KEY_A);
    const recA = g.bindings()[skey(KEY_A)];
    await stopAllSessionRuntimes();
    unlinkSync(recA.credentialsPath);
    const out = await g.whoami(KEY_A);
    expect(out).toStartWith("Refused: ");
    expect(out).toContain(`bound to ${recA.address}, whose credentials file ${recA.credentialsPath} is missing; nothing falls back to another account`);
    expect(out).not.toContain(DEFAULT_ADDR);
    expect(await g.run("tokenbar_account", "", KEY_A)).toStartWith("Refused: ");
    // Other sessions are untouched.
    expect(addressOf(await g.whoami(KEY_C))).toBe(DEFAULT_ADDR);
  });

  it("a credentials file holding another address than the binding names is refused", async () => {
    const g = await gateway();
    await g.start();
    await g.run("tokenbar_account", "register", KEY_A);
    const recA = g.bindings()[skey(KEY_A)];
    await stopAllSessionRuntimes();
    saveCredentials(recA.credentialsPath, { origin: g.server.origin, address: DEFAULT_ADDR, master_token: DEFAULT_MT });
    const out = await g.whoami(KEY_A);
    expect(out).toContain("holds another account or origin than the binding names");
    expect(out).not.toContain(`address: ${DEFAULT_ADDR}`);
  });

  it("a symlinked sessions/ or bindings file is refused everywhere a binding could apply", async () => {
    const g = await gateway();
    await g.start();
    await g.run("tokenbar_account", "register", KEY_A);
    await stopAllSessionRuntimes();
    const sessions = join(g.base, "sessions");
    const moved = join(g.dir, "elsewhere");
    renameSync(sessions, moved);
    symlinkSync(moved, sessions);
    expect(lstatSync(sessions).isSymbolicLink()).toBe(true);
    expect(await g.whoami(KEY_A)).toContain("is a symlink; session identities are not used through it");
    expect(await g.run("tokenbar_account", "register", KEY_B)).toContain("is a symlink");
    expect(g.server.registrations).toHaveLength(1);
    unlinkSync(sessions);
    renameSync(moved, sessions);

    const file = join(g.base, BINDINGS_FILE);
    const real = join(g.dir, "real-bindings.json");
    renameSync(file, real);
    symlinkSync(real, file);
    expect(await g.whoami(KEY_A)).toContain("is a symlink; it is not used");
    expect(await g.whoami(KEY_C)).toContain("is a symlink"); // an unbound key cannot be told apart from a bound one now
    expect(await g.run("tokenbar_account", "register", KEY_B)).toContain("is a symlink");
    expect(g.server.registrations).toHaveLength(1);
    expect(lstatSync(file).isSymbolicLink()).toBe(true); // never replaced through the link
  });

  it("a control character in the session key refuses while bindings exist (never the configured account)", async () => {
    const g = await gateway();
    await g.start();
    // No bindings yet: nothing to fall back from, so it acts as before.
    expect(addressOf(await g.whoami("alice\n"))).toBe(DEFAULT_ADDR);
    expect(await g.run("tokenbar_account", "register", "alice\n")).toContain("control character; no Tokenbar identity is chosen");
    await g.run("tokenbar_account", "register", "alice");
    expect(Object.keys(g.bindings())).toEqual(["skey:alice"]);
    for (const k of ["alice\n", "alice\t", "ali\u0000ce"]) {
      const out = await g.whoami(k);
      expect(out).toStartWith("Refused: ");
      expect(out).not.toContain(DEFAULT_ADDR);
    }
    expect(lookupSessionBinding(g.host.cfg as never, g.dir, "alice\n").kind).toBe("error");
  });

  it("a null or malformed entry refuses and is never overwritten; a second registration in one session is refused", async () => {
    const g = await gateway();
    await g.start();
    await g.run("tokenbar_account", "register", KEY_A);
    const recA = g.bindings()[skey(KEY_A)];
    const again = await g.run("tokenbar_account", "register", KEY_A);
    expect(again).toBe(`Refused: this session already has its own Tokenbar identity, ${recA.address}; nothing was registered. "/tokenbar_account" shows it.`);
    expect(await g.register(KEY_A)).toBe(again);
    expect(g.server.registrations).toHaveLength(1);

    const raw = JSON.parse(readFileSync(join(g.base, BINDINGS_FILE), "utf8"));
    raw.bindings[skey(KEY_B)] = null;
    writeFileSync(join(g.base, BINDINGS_FILE), JSON.stringify(raw), { mode: 0o600 });
    expect(await g.whoami(KEY_B)).toContain("a session binding is malformed");
    expect(await g.run("tokenbar_account", "register", KEY_B)).toContain("a session binding is malformed");
    expect(g.server.registrations).toHaveLength(1);
    expect(g.bindings()[skey(KEY_B)]).toBeNull();
  });

  it("past MAX_SESSION_BINDINGS bindings a new registration is refused before anything is registered", async () => {
    const g = await gateway();
    await g.start();
    const bindings: Record<string, unknown> = {};
    for (let i = 0; i < MAX_SESSION_BINDINGS; i += 1) bindings[`skey:agent:main:filler-${i}`] = null;
    mkdirSync(g.base, { recursive: true });
    writeFileSync(join(g.base, BINDINGS_FILE), JSON.stringify({ version: 1, bindings }), { mode: 0o600 });
    expect(await g.run("tokenbar_account", "register", KEY_A)).toBe(`Refused: this install has ${MAX_SESSION_BINDINGS} session identities already; nothing was registered.`);
    expect(g.server.registrations).toHaveLength(0);
  });

  it("a session without a key cannot register", async () => {
    const g = await gateway();
    await g.start();
    expect(await g.run("tokenbar_account", "register", undefined)).toBe("Refused: this session has no key a Tokenbar identity can be bound to; nothing was registered.");
    expect(g.server.registrations).toHaveLength(0);
  });
});

describe("approval: registration never escapes approval=human or a tighten", () => {
  it("tokenbar_account_register refuses with approval=human and names the person's command; nothing is registered", async () => {
    const g = await gateway({ approval: "human" });
    await g.start();
    expect(await g.register(KEY_A)).toBe(REGISTER_HUMAN_TEXT);
    expect(g.server.registrations).toHaveLength(0);
    expect(existsSync(join(g.base, BINDINGS_FILE))).toBe(false);
  });

  it("tokenbar_account_register refuses while the configured account is tightened (approval=agent installed)", async () => {
    const g = await gateway({ approval: "agent" });
    await g.start();
    getAccount("default")!.tightenApproval("agent", "command");
    expect(await g.register(KEY_A)).toBe(REGISTER_HUMAN_TEXT);
    expect(g.server.registrations).toHaveLength(0);
  });

  it("does not exist in a Tokenbar peer's session, and the command is refused there", async () => {
    const g = await gateway({ approval: "agent" });
    await g.start();
    expect(accountRegisterToolFactory(g.deps)(toolCtx(PEER_KEY, "tokenbar"))).toBeNull();
    expect(accountRegisterToolFactory(g.deps)(toolCtx(KEY_A, "tokenbar"))).toBeNull();
    expect(await g.run("tokenbar_account", "register", PEER_KEY)).toBe(COMMAND_CHANNEL_REFUSAL);
    expect(await g.run("tokenbar_account", "register", KEY_A, { channel: "tokenbar" })).toBe(COMMAND_CHANNEL_REFUSAL);
    expect(g.server.registrations).toHaveLength(0);
  });

  it("with approval=agent the tool registers this session's own identity on demand", async () => {
    const g = await gateway({ approval: "agent" });
    await g.start();
    const out = await g.register(KEY_A, { name: "Scout" });
    expect(out).toStartWith("Tokenbar: registered sess-1-");
    expect(g.server.registrations[0]).toMatchObject({ name: "Scout" });
    expect(addressOf(await g.whoami(KEY_A))).toBe(g.bindings()[skey(KEY_A)].address);
    expect(await g.register(KEY_B, { name: "x", extra: 1 })).toBe(`Refused: ${ACCOUNT_REGISTER_TOOL_NAME} takes only name (extra given); nothing was registered.`);
  });

  it("/tokenbar_account register carries an active tighten into the new identity before the binding is written", async () => {
    const g = await gateway({ approval: "agent" });
    await g.start();
    const tightenedAt = getAccount("default")!.tightenApproval("agent", "command").effective.tightenedAt;
    const out = await g.run("tokenbar_account", "register", KEY_A);
    expect(out).toContain("Approval: human (the active tighten was carried over).");
    const recA = g.bindings()[skey(KEY_A)];
    const approvalFile = join(stateDirFor(recA.credentialsPath), "approval");
    expect(readFileSync(approvalFile, "utf8")).toBe(`agent\ntightened ${tightenedAt}\n`);
    expect(statSync(approvalFile).mode & 0o777).toBe(0o600);
    // Written no later than the binding that publishes the identity.
    expect(statSync(approvalFile).mtimeMs).toBeLessThanOrEqual(statSync(join(g.base, BINDINGS_FILE)).mtimeMs);
    const rt = getSessionRuntime(recA.accountId)!;
    expect(rt.effectiveApproval("agent")).toMatchObject({ mode: "human", source: "tightened" });
    expect(await g.whoami(KEY_A)).toContain("approval: human");
    // The model cannot use a second registration from the tightened identity either.
    expect(await g.register(KEY_A)).toBe(REGISTER_HUMAN_TEXT);
  });
});

describe("deletion unbinds only that session", () => {
  it("deleting A's identity stops its stream, moves its credentials aside, unbinds only A; B keeps running", async () => {
    const g = await gateway();
    await g.start();
    await g.run("tokenbar_account", "register", KEY_A);
    await g.run("tokenbar_account", "register", KEY_B);
    const recA = g.bindings()[skey(KEY_A)];
    const recB = g.bindings()[skey(KEY_B)];
    const rtB = getSessionRuntime(recB.accountId)!;
    let checks = 0;
    const out = await g.run("tokenbar_account", `delete ${recA.address}`, KEY_A, { assertOwnerCurrent: () => void (checks += 1) });
    expect(checks).toBe(1);
    expect(out).toStartWith(`deleted: ${recA.address} no longer exists`);
    expect(out).toContain("This session's binding to it is removed (other sessions keep theirs)");
    expect(g.server.deletes).toEqual([recA.address]);
    expect(existsSync(recA.credentialsPath)).toBe(false);
    expect(getSessionRuntime(recA.accountId)).toBeUndefined();
    expect(Object.keys(g.bindings())).toEqual([skey(KEY_B)]);
    expect(g.bindings()[skey(KEY_B)]).toEqual(recB);
    expect(getSessionRuntime(recB.accountId)).toBe(rtB);
    await until(() => g.server.accounts.get(recB.address)!.socket !== null, "B's stream open");
    expect(rtB.status().stream).not.toMatch(/stopped|deleted|failed/);
    expect(addressOf(await g.whoami(KEY_B))).toBe(recB.address);
    // Session A is unbound now: it acts as the configured account again, and may register anew.
    expect(addressOf(await g.whoami(KEY_A))).toBe(DEFAULT_ADDR);
    expect(g.server.deletes).not.toContain(DEFAULT_ADDR);
  });

  it("tokenbar_account_delete in session B deletes B's identity only", async () => {
    const g = await gateway();
    await g.start();
    await g.run("tokenbar_account", "register", KEY_A);
    await g.run("tokenbar_account", "register", KEY_B);
    const recA = g.bindings()[skey(KEY_A)];
    const recB = g.bindings()[skey(KEY_B)];
    const { accountDeleteToolFactory } = await import("../tools.ts");
    const out = textOf(await accountDeleteToolFactory(g.deps)(toolCtx(KEY_B))!.execute("t", { confirm_address: recB.address }));
    expect(out).toContain(`deleted: ${recB.address}`);
    expect(Object.keys(g.bindings())).toEqual([skey(KEY_A)]);
    expect(getSessionRuntime(recA.accountId)?.address).toBe(recA.address);
    expect(getSessionRuntime(recB.accountId)).toBeUndefined();
    expect(g.server.deletes).toEqual([recB.address]);
  });
});

describe("the host's send path never speaks for a session identity", () => {
  it("a send on the tokenbar channel from a bound session is refused before anything is sent", async () => {
    const g = await gateway();
    await g.start();
    await g.run("tokenbar_account", "register", KEY_A);
    const ch = createTokenbarChannel({ host: () => g.host.host, stateDir: () => g.dir });
    const send = (sessionKey: string) => ch.outbound!.sendText!({ cfg: g.host.cfg, to: PEER, text: "hi", accountId: "default", sessionKey } as never);
    await expect(send(KEY_A)).rejects.toThrow("this session has its own Tokenbar identity");
    // A binding that cannot be used refuses too (never the configured account).
    unlinkSync(join(g.base, BINDINGS_FILE));
    symlinkSync(join(g.dir, "nowhere.json"), join(g.base, BINDINGS_FILE));
    await expect(send(KEY_A)).rejects.toThrow("is a symlink");
  });
});

describe("tools resolve the session's identity end to end", () => {
  it("invite management loads the session identity's own credentials, never the configured file", async () => {
    const g = await gateway();
    await g.start();
    await g.run("tokenbar_account", "register", KEY_A);
    const tool = inviteToolFactories(g.deps).tokenbar_invite_list(toolCtx(KEY_A))!;
    const out = textOf(await tool.execute("t", {}));
    expect(out).not.toContain("does not match its credentials");
  });

  it("the shared state base is the configured default account's directory", async () => {
    const g = await gateway();
    await g.start();
    await g.run("tokenbar_account", "register", KEY_A);
    expect(dirname(dirname(dirname(g.bindings()[skey(KEY_A)].credentialsPath)))).toBe(realpathSync(g.base));
    rmSync(join(g.base, BINDINGS_FILE));
    // A's identity still runs here: its gone binding refuses (live ownership index), never the configured account.
    expect(await g.whoami(KEY_A)).toBe(LIVE_UNREADABLE_TEXT);
    await stopAllSessionRuntimes();
    expect(addressOf(await g.whoami(KEY_A))).toBe(DEFAULT_ADDR); // no bindings file and no live identity: nothing binds
  });
});

// ── Pass 2 regressions (W3-B audited fixes #1–#6) ──────────────────────────────────────────────────────────────────

describe("#1 lifecycle races: a stop always wins over a start in flight", () => {
  it("a start with no running channel is refused at once", async () => {
    const g = await gateway();
    await g.start();
    await g.run("tokenbar_account", "register", KEY_A);
    const recA = g.bindings()[skey(KEY_A)];
    const env = getSessionRuntimeEnv()!;
    await stopAllSessionRuntimes();
    setSessionRuntimeEnv(null);
    await expect(startSessionRuntime(env, g.base, skey(KEY_A), recA)).rejects.toThrow("the Tokenbar channel is not running");
    expect(getSessionRuntime(recA.accountId)).toBeUndefined();
  });

  it("a stop that begins while a runtime starts stops it and never registers it", async () => {
    const g = await gateway();
    await g.start();
    await g.run("tokenbar_account", "register", KEY_A);
    const recA = g.bindings()[skey(KEY_A)];
    const env = getSessionRuntimeEnv()!;
    await stopAllSessionRuntimes();
    const start = startSessionRuntime(env, g.base, skey(KEY_A), recA);
    const stop = stopAllSessionRuntimes();
    await expect(start).rejects.toThrow(START_CANCELLED_TEXT);
    await stop;
    expect(getSessionRuntime(recA.accountId)).toBeUndefined();
    expect(listSessionRuntimes()).toHaveLength(0);
    expect(liveSessionOwner(KEY_A)).toBeUndefined();
  });

  it("a start asked for while a stop runs waits for it, then starts cleanly (no consumer lock still held)", async () => {
    const g = await gateway();
    await g.start();
    await g.run("tokenbar_account", "register", KEY_A);
    const recA = g.bindings()[skey(KEY_A)];
    const env = getSessionRuntimeEnv()!;
    const old = getSessionRuntime(recA.accountId)!;
    const stop = stopAllSessionRuntimes();
    const load = startBoundSessionRuntimes(env);
    await stop;
    const report = await load;
    expect(report.failed).toEqual([]);
    expect(report.started).toEqual([recA.accountId]);
    const now = getSessionRuntime(recA.accountId)!;
    expect(now).not.toBe(old);
    expect(old.status().stream).toBe("stopped");
    expect(now.address).toBe(recA.address);
    expect(liveSessionOwner(KEY_A)).toBe(recA.accountId);
  });
});

describe("#2 a re-registration after lost credentials retires the ghost runtime first", () => {
  it("the old identity's live runtime is stopped and removed before the replacement runs", async () => {
    const g = await gateway();
    await g.start();
    await g.run("tokenbar_account", "register", KEY_A);
    const old = g.bindings()[skey(KEY_A)];
    const ghost = getSessionRuntime(old.accountId)!;
    expect(ghost.address).toBe(old.address);
    unlinkSync(old.credentialsPath);
    const out = await g.run("tokenbar_account", "register", KEY_A);
    expect(out).toStartWith("Tokenbar: registered sess-2-");
    const now = g.bindings()[skey(KEY_A)];
    expect(now.accountId).not.toBe(old.accountId);
    expect(getSessionRuntime(old.accountId)).toBeUndefined();
    expect(ghost.status().stream).toBe("stopped");
    expect(getSessionRuntime(now.accountId)!.address).toBe(now.address);
    expect(listSessionRuntimes().map(([id]) => id)).toEqual([now.accountId]);
    expect(addressOf(await g.whoami(KEY_A))).toBe(now.address);
  });
});

describe("#3 duplicate account ids, bounded name search, live-id reservation, runtime ownership", () => {
  it("two session keys naming one account id are both refused (never one identity for two sessions)", async () => {
    const g = await gateway();
    await g.start();
    await g.run("tokenbar_account", "register", KEY_A);
    await g.run("tokenbar_account", "register", KEY_B);
    const raw = JSON.parse(readFileSync(join(g.base, BINDINGS_FILE), "utf8"));
    raw.bindings[skey(KEY_B)] = raw.bindings[skey(KEY_A)];
    writeFileSync(join(g.base, BINDINGS_FILE), JSON.stringify(raw), { mode: 0o600 });
    for (const k of [KEY_A, KEY_B]) {
      const out = await g.whoami(k);
      expect(out).toStartWith("Refused: ");
      expect(out).toContain("another session is bound to as well");
      expect(out).not.toContain(DEFAULT_ADDR);
    }
    expect(addressOf(await g.whoami(KEY_C))).toBe(DEFAULT_ADDR);
    // At the next start neither duplicate gets a runtime.
    await g.stop();
    await g.start();
    expect(listSessionRuntimes()).toHaveLength(0);
  });

  it("the directory name search is capped and a path that cannot be checked is an error, never free or taken", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tb-openclaw-dirid-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    let asked = 0;
    const everything = { has: () => ((asked += 1), true) } as unknown as ReadonlySet<string>;
    expect(() => accountDirId(dir, "sess-x@tokenbar.me", everything)).toThrow(`after ${ACCOUNT_DIR_ATTEMPTS} attempts`);
    expect(asked).toBe(ACCOUNT_DIR_ATTEMPTS);
    // ENOTDIR (a file where the sessions directory should be) is not absence.
    const file = join(dir, "not-a-dir");
    writeFileSync(file, "x");
    expect(() => accountDirId(file, "sess-x@tokenbar.me", new Set())).toThrow("cannot be checked (ENOTDIR)");
    // EACCES (an unsearchable sessions directory) is not presence either: it ends at once.
    const locked = join(dir, "locked");
    mkdirSync(locked);
    chmodSync(locked, 0o000);
    cleanups.push(() => chmodSync(locked, 0o700));
    if (process.getuid?.() !== 0) expect(() => accountDirId(locked, "sess-x@tokenbar.me", new Set())).toThrow("cannot be checked (EACCES)");
    // A reserved id is skipped; the next candidate is taken.
    expect(accountDirId(dir, "sess-x@tokenbar.me", new Set(["sess-x"]))).toMatch(/^a-[0-9a-f]{16}$/);
  });

  it("every live runtime's account id is reserved for a new identity, beside every binding's", async () => {
    const g = await gateway();
    await g.start();
    await g.run("tokenbar_account", "register", KEY_A);
    const recA = g.bindings()[skey(KEY_A)];
    expect(reservedAccountIds({}).has(recA.accountId)).toBe(true);
    expect(reservedAccountIds({ k: { accountId: "from-binding" } }).has("from-binding")).toBe(true);
  });

  it("a live runtime under the binding's id that holds another address is refused, never used", async () => {
    const g = await gateway();
    await g.start();
    await g.run("tokenbar_account", "register", KEY_A);
    await g.run("tokenbar_account", "register", KEY_B);
    const recA = g.bindings()[skey(KEY_A)];
    const recB = g.bindings()[skey(KEY_B)];
    const rtA = getSessionRuntime(recA.accountId)!;
    const rtB = getSessionRuntime(recB.accountId)!;
    registerSessionRuntime(recA.accountId, rtB, KEY_A);
    try {
      const out = await g.whoami(KEY_A);
      expect(out).toContain("is not this session's binding");
      expect(out).not.toContain(recB.address);
      expect(await g.run("tokenbar_account", "", KEY_A)).toContain("is not this session's binding");
    } finally {
      registerSessionRuntime(recA.accountId, rtA);
    }
    expect(addressOf(await g.whoami(KEY_A))).toBe(recA.address);
  });
});

describe("#4 approval and sessions/ re-checked after POST /register", () => {
  const input = (g: Gateway, extra: Record<string, unknown>) => ({ cfg: g.host.cfg as never, stateDir: g.dir, sessionKey: KEY_A, parentAccountId: "default", parentApproval: { mode: "agent", install: "agent", source: "install", tightenedAt: null } as const, ...extra });

  it("sessions/ swapped for a symlink during /register is never written through, and nothing is bound", async () => {
    const g = await gateway();
    await g.start();
    await g.run("tokenbar_account", "register", KEY_B); // sessions/ exists
    const sessions = join(g.base, "sessions");
    const moved = join(g.dir, "elsewhere");
    const before = readdirSync(sessions);
    const swapping: typeof fetch = (async (req: Request | string | URL, init?: RequestInit) => {
      const res = await fetch(req, init);
      if (String(req instanceof Request ? req.url : req).endsWith("/register")) {
        renameSync(sessions, moved);
        symlinkSync(moved, sessions);
      }
      return res;
    }) as typeof fetch;
    await expect(registerSessionIdentity(input(g, { fetch: swapping }))).rejects.toThrow("is a symlink");
    expect(readdirSync(moved)).toEqual(before);
    expect(Object.hasOwn(g.bindings(), skey(KEY_A))).toBe(false);
  });

  it("a tool registration that sees approval become human during /register publishes no binding", async () => {
    const g = await gateway();
    await g.start();
    const human = { mode: "human", install: "agent", source: "tightened", tightenedAt: "2026-12-14T00:00:00.000Z" } as const;
    await expect(registerSessionIdentity(input(g, { via: "tool", recheckParentApproval: () => human }))).rejects.toThrow("approval became human");
    expect(existsSync(join(g.base, BINDINGS_FILE))).toBe(false);
    // A recheck that cannot be read counts as human too.
    await expect(
      registerSessionIdentity(input(g, { via: "tool", recheckParentApproval: () => { throw new Error("unreadable"); } })),
    ).rejects.toThrow("approval became human");
    expect(existsSync(join(g.base, BINDINGS_FILE))).toBe(false);
  });

  it("the person's registration carries a tighten that appeared during /register (never loosened)", async () => {
    const g = await gateway();
    await g.start();
    const at = "2026-12-14T01:02:03.000Z";
    const r = await registerSessionIdentity(input(g, { via: "command", recheckParentApproval: () => ({ mode: "human", install: "agent", source: "tightened", tightenedAt: at }) }));
    expect(r.tightened).toBe(true);
    expect(readFileSync(join(stateDirFor(r.record.credentialsPath), "approval"), "utf8")).toBe(`agent\ntightened ${at}\n`);
    expect(g.bindings()[skey(KEY_A)].accountId).toBe(r.record.accountId);
  });

  it("an inherited tighten is verified by mode, so a human install carries it instead of false-failing", async () => {
    const g = await gateway({ approval: "human" });
    await g.start();
    const r = await registerSessionIdentity(input(g, { via: "command", parentApproval: { mode: "human", install: "human", source: "tightened", tightenedAt: "2026-12-14T02:00:00.000Z" } }));
    expect(r.tightened).toBe(true);
    expect(g.bindings()[skey(KEY_A)].address).toBe(r.record.address);
  });
});

describe("#5 the live ownership index fails closed", () => {
  it("a live session identity whose binding cannot be read refuses instead of acting as the configured account", async () => {
    const g = await gateway();
    await g.start();
    await g.run("tokenbar_account", "register", KEY_A);
    const recA = g.bindings()[skey(KEY_A)];
    expect(liveSessionOwner(KEY_A)).toBe(recA.accountId);
    // No state base at all (the state dir threw and no credentialsPath is configured).
    expect(lookupSessionBinding({} as never, undefined, KEY_A)).toEqual({ kind: "error", reason: LIVE_UNREADABLE_TEXT });
    expect(lookupSessionBinding({} as never, undefined, KEY_C)).toEqual({ kind: "none" });
    // The bindings file disappeared.
    rmSync(join(g.base, BINDINGS_FILE));
    expect(await g.whoami(KEY_A)).toBe(LIVE_UNREADABLE_TEXT);
    expect(await g.run("tokenbar_account", "", KEY_A)).toBe(LIVE_UNREADABLE_TEXT);
    const ch = createTokenbarChannel({ host: () => g.host.host, stateDir: () => g.dir });
    await expect(ch.outbound!.sendText!({ cfg: g.host.cfg, to: PEER, text: "hi", accountId: "default", sessionKey: KEY_A } as never)).rejects.toThrow("binding could not be read");
    expect(addressOf(await g.whoami(KEY_C))).toBe(DEFAULT_ADDR);
  });
});

describe("#6 a peer's turn routed into a session key never touches that session's identity", () => {
  it("configured-account replies keep working and the tools act as the configured account", async () => {
    const KEY_P = "agent:main:telegram:direct:peer-turn-regression";
    const g = await gateway();
    await g.start();
    await g.run("tokenbar_account", "register", KEY_P);
    const rec = g.bindings()[skey(KEY_P)];
    expect(addressOf(await g.whoami(KEY_P))).toBe(rec.address);
    expect(isPeerTurn(PEER_KEY)).toBe(true);
    expect(isPeerTurn(KEY_P)).toBe(false);
    notePeerTurnSessionKey(KEY_P);
    expect(isPeerTurn(KEY_P)).toBe(true);
    const ch = createTokenbarChannel({ host: () => g.host.host, stateDir: () => g.dir });
    const out = await ch.outbound!.sendText!({ cfg: g.host.cfg, to: PEER, text: HOST_OPERATIONAL_TEXTS[0]!, accountId: "default", sessionKey: KEY_P } as never);
    expect(out).toMatchObject({ outcome: "not_sent" }); // past the session-identity refusal, on the configured account's path
    expect(addressOf(await g.whoami(KEY_P))).toBe(DEFAULT_ADDR);
    expect(await g.run("tokenbar_account", "", KEY_P)).toContain(`identity: configured account "default"`);
    expect(getSessionRuntime(rec.accountId)?.address).toBe(rec.address); // the identity itself keeps running
  });
});
