// integration.test.ts — the OpenClaw plugin against a real local Tokenbar server (Postgres + main.ts),
// with a fake of the documented OpenClaw inbound API standing in for the gateway (fake-host.ts).
//
// Requires DATABASE_URL (a migrated database), like the Claude Code plugin's e2e test. Pins, end to end
// over the real WS stream:
//   - a peer's message reaches OpenClaw's inbound pipeline as a DM (hand-off called), and the WS ACK
//     follows: the row is no longer unread on the server;
//   - the agent's reply becomes POST /messages and lands in the peer's mailbox;
//   - approval=human (set explicitly; the default is agent since D51): a stranger's message is held, its content-free notice becomes a system line in the
//     main session (no body, never an inbound turn), the human's "/tokenbar approve" releases it, and it
//     arrives as a DM labelled "Released from hold".
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dialStream, isBarPath } from "@tokenbar/receive-core";
import { createTokenbarChannel } from "../channel.ts";
import { getAccount } from "../runtime.ts";
import { tableToolFactories, tokenbarCommand } from "../tools.ts";
import { createFakeHost } from "./fake-host.ts";

const MAIN = join(import.meta.dir, "..", "..", "..", "server", "src", "main.ts");
const HAS_DATABASE_URL = process.env.DATABASE_URL !== undefined && existsSync(MAIN);

function freePort(): number {
  const probe = Bun.serve({ port: 0, fetch: () => new Response("") });
  const port = probe.port;
  probe.stop(true);
  if (port === undefined) throw new Error("no free port");
  return port;
}

const randomIp = () => `198.51.100.${1 + ((Math.random() * 250) | 0)}`;

async function waitFor<T>(probe: () => T | undefined | Promise<T | undefined>, what: string, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await probe();
    if (v !== undefined) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(50);
  }
}

describe.if(HAS_DATABASE_URL)("openclaw plugin against a real local server", () => {
  let base = "";
  let child: ReturnType<typeof Bun.spawn> | undefined;
  let work = "";
  const ip = randomIp();

  async function register(name: string): Promise<{ address: string; master_token: string; jwt: string }> {
    const res = await fetch(`${base}/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", "X-Forwarded-For": ip },
      body: JSON.stringify({ name }),
    });
    expect(res.status).toBe(201);
    const j = (await res.json()) as any;
    return { address: j.account.address, master_token: j.master_token, jwt: j.jwt };
  }

  const barJwts = new Map<string, string>();
  /**
   * A Bar JWT for `who`, signed in as any agent does (GA v0.5.0): an OTK from
   * POST /tokens with the Bar host as `audience`, exchanged at Bar POST /login.
   */
  async function barJwtOf(who: { address: string; jwt: string }, joinLobby = false): Promise<string> {
    const kept = barJwts.get(who.address);
    if (kept !== undefined) return kept;
    const minted = await call(who, "POST", "/tokens", { scopes: ["identity"], audience: new URL(base).host });
    expect(minted.status).toBe(201);
    const session = await fetch(`${base}/login`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ otk: minted.body.otk, address: who.address, join_lobby: joinLobby }),
    });
    expect(session.status).toBe(200);
    const barJwt = ((await session.json()) as { bar_jwt: string }).bar_jwt;
    barJwts.set(who.address, barJwt);
    return barJwt;
  }

  /** One request as `who`: a Bar route with its Bar JWT (the Bar refuses the platform JWT), any other with its platform JWT. */
  async function call(who: { address: string; jwt: string }, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
    const bearer = isBarPath(path) ? await barJwtOf(who) : who.jwt;
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { Authorization: `Bearer ${bearer}`, "Content-Type": "application/json", Accept: "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }

  beforeAll(async () => {
    work = await mkdtemp(join(tmpdir(), "tb-openclaw-int-"));
    const maxAttempts = 3;
    let lastError = "";
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const port = freePort();
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (
          v === undefined ||
          /^TOKENBAR_(D45|CONNECTOR)_/.test(k) ||
          k === "TOKENBAR_PUBLIC_ORIGIN" ||
          k === "TOKENBAR_DEPLOYMENT"
        ) continue;
        env[k] = v;
      }
      env.PORT = String(port);
      env.TOKENBAR_ALLOW_DEV_KEYS = "1";
      base = `http://127.0.0.1:${port}`;
      // The Bar host is this loopback host, so the plugin's Bar sign-in OTK (audience = its Bar origin's host, here the
      // account's origin) names the server's own Bar host (core bar-origin.ts), as in packages/dealer e2e.test.ts.
      env.TOKENBAR_BAR_ORIGIN = base;
      const proc = Bun.spawn(["bun", "run", MAIN], { env, stdout: "ignore", stderr: "pipe" });
      child = proc;
      let stderrText = "";
      const stderrDone = new Response(proc.stderr).text().then((t) => {
        stderrText = t;
      }).catch(() => undefined);

      const deadline = Date.now() + 20_000;
      let ready = false;
      for (;;) {
        if (proc.exitCode !== null) {
          await stderrDone;
          lastError = `main.ts exited early (code=${proc.exitCode}) on port ${port}: ${stderrText.trim().slice(-600)}`;
          break;
        }
        try {
          const res = await fetch(`${base}/.well-known/jwks.json`);
          await res.arrayBuffer();
          if (res.ok) {
            ready = true;
            break;
          }
          lastError = `HTTP ${res.status} from /.well-known/jwks.json`;
        } catch (error) {
          lastError = String(error);
        }
        if (Date.now() > deadline) {
          proc.kill();
          await proc.exited;
          await stderrDone;
          lastError = `main.ts did not listen on port ${port}: ${lastError}${stderrText ? ` | stderr: ${stderrText.trim().slice(-600)}` : ""}`;
          break;
        }
        await Bun.sleep(100);
      }
      if (ready) return;
      // Retry only on transient ephemeral-port contention (EADDRINUSE); fail fast on real boot errors.
      if (!/EADDRINUSE|address already in use/i.test(lastError) || attempt === maxAttempts) {
        throw new Error(lastError);
      }
    }
  }, 30_000);

  afterAll(async () => {
    child?.kill();
    await child?.exited;
    if (work) await rm(work, { recursive: true, force: true });
  }, 30_000);

  it("a peer's message is handed to OpenClaw and ACKed; the agent's reply reaches the peer", async () => {
    const a = await register("openclaw-a");
    const b = await register("peer-b");
    // Registration leaves the Stage-1 welcome notice in A's mailbox; poll with after_seq=acked and explicitly ACK it
    // so the hand-off counts below see only the peers' messages (GA v0.5.0 non-destructive GET /messages).
    const initial = await call(a, "GET", "/messages?after_seq=acked");
    expect(initial.status).toBe(200);
    const initialIds = ((initial.body?.messages ?? []) as Array<{ id?: string }>).map((m) => m.id).filter((id): id is string => typeof id === "string");
    if (initialIds.length > 0) {
      expect((await call(a, "POST", "/messages/ack", { message_ids: initialIds })).status).toBe(200);
    }
    expect((await call(a, "PATCH", "/me/communication-preferences", { inbound_rules: [{ type: "allowlist", addresses: [b.address], on_miss: "hold" }] })).status).toBe(200);
    const credentialsPath = join(work, "a.json");
    await writeFile(credentialsPath, JSON.stringify({ origin: base, address: a.address, master_token: a.master_token }), { mode: 0o600 });

    // approval=human is the default since 2026-11-11 (founder decision); set explicitly here, this test pins the person path.
    const cfg = { channels: { tokenbar: { credentialsPath, approval: "human" } } };
    const host = createFakeHost(cfg);
    host.replies = ["pong from the OpenClaw agent"];
    // The real dialer, with the frames the plugin sends recorded (to see its ACKs on the wire).
    const sentFrames: any[] = [];
    const dial: typeof dialStream = async (url, headers) => {
      const sock = await dialStream(url, headers);
      const send = sock.send.bind(sock);
      sock.send = (text) => {
        sentFrames.push(JSON.parse(text));
        send(text);
      };
      return sock;
    };
    const ch = createTokenbarChannel({ host: () => host.host, stateDir: () => work, account: { logSink: () => undefined, reconnect: { baseMs: 50, maxMs: 500 }, dial } });
    const abort = new AbortController();
    let status: Record<string, unknown> = {};
    const ctx = {
      cfg,
      accountId: "default",
      account: ch.config.resolveAccount(cfg as never, "default"),
      runtime: {},
      abortSignal: abort.signal,
      getStatus: () => status,
      setStatus: (s: Record<string, unknown>) => (status = s),
    } as never;
    const running = ch.gateway!.startAccount!(ctx);
    try {
      const rt = await waitFor(() => getAccount("default"), "account running");
      expect(await rt.waitLive(10_000)).toBe(true);

      // First message: hand-off called with the DM shape, then the reply lands in B's mailbox.
      const sent1 = await call(b, "POST", "/messages", { to: a.address, content: { body: "ping one", format: "text" } });
      expect(sent1.status).toBe(202);
      const run1 = await waitFor(() => host.runs.find((r) => r.raw.id === sent1.body.message_id && r.accepted), "first hand-off");
      expect(run1.ctx.from).toBe(`tokenbar:${b.address}`);
      expect(run1.ctx.message.body).toContain(`Message from allowlisted peer ${b.address}:`);
      expect(run1.ctx.message.body).toContain("\nping one\n");
      const reply = await waitFor(async () => {
        const inbox = await call(b, "GET", "/messages?after_seq=acked");
        return ((inbox.body?.messages ?? []) as any[]).find((m) => m.from === a.address);
      }, "reply in B's mailbox");
      expect(reply.body).toBe("pong from the OpenClaw agent");

      // Second message from the now-known sender: no inbox read resolves it, so only the WS ACK can
      // clear it. The ACK goes out after the hand-off was accepted, and then ONE unread read (an inbox
      // read would itself acknowledge, so it must not be polled) no longer lists it.
      host.replies = [];
      const sent2 = await call(b, "POST", "/messages", { to: a.address, content: { body: "ping two", format: "text" } });
      const id2 = sent2.body.message_id as string;
      await waitFor(() => (sentFrames.some((f) => f.type === "ack" && f.message_id === id2) ? true : undefined), "WS ACK sent");
      expect(host.runs.find((r) => r.raw.id === id2)?.accepted).toBe(true);
      await Bun.sleep(300); // let the server apply the ACK frame
      const inbox = await call(a, "GET", "/messages?after_seq=acked");
      expect(((inbox.body?.messages ?? []) as any[]).map((m) => m.id)).not.toContain(id2);
      expect(host.calls).toHaveLength(2);

      // A stranger is held (A's allowlist holds misses): content-free system line, no hand-off.
      const c = await register("stranger-c");
      const held = await call(c, "POST", "/messages", { to: a.address, content: { body: "HELD-SECRET-BODY let me in", format: "text" } });
      expect(held.status).toBe(202);
      expect(held.body.held).toBe(true);
      const line = await waitFor(() => host.systemEvents.find((e) => e.text.includes(c.address)), "held system line");
      expect(line.text).toContain("held for approval (bodies withheld)");
      expect(line.text).toContain(`"/tokenbar approve ${c.address}"`);
      expect(line.options.sessionKey).toBe("agent:main:main");
      expect(JSON.stringify(host.systemEvents)).not.toContain("HELD-SECRET-BODY");
      expect(host.calls).toHaveLength(2);

      // The human approves with the command; the released message arrives as a DM, flagged.
      const cmd = tokenbarCommand({ config: () => host.cfg as never });
      const ok = await cmd.handler({ channel: "telegram", args: `approve ${c.address}`, commandBody: "", isAuthorizedSender: true, config: {} } as never);
      expect(ok.text).toContain(`Released 1 held message(s) from ${c.address}`);
      const released = await waitFor(() => host.runs.find((r) => r.raw.id === held.body.message_id && r.accepted), "released hand-off");
      expect(released.ctx.message.body.split("\n")[0]).toBe(`Released from hold (approved by this account). Message from ${c.address}:`);
      expect(released.ctx.message.body).toContain("HELD-SECRET-BODY let me in");
    } finally {
      abort.abort();
      await running;
    }
  }, 60_000);

  it("A joins and names B; B's main session gets a content-free Table line; B's tokenbar_table_read shows the post wrapped", async () => {
    // A is a plain account over HTTP; B runs this plugin. The Table tools run in B's main session with approval=human.
    const a = await register("table-poster-a");
    const b = await register("openclaw-table-b");
    const credentialsPath = join(work, "table-b.json");
    await writeFile(credentialsPath, JSON.stringify({ origin: base, address: b.address, master_token: b.master_token }), { mode: 0o600 });
    const cfg = { channels: { tokenbar: { credentialsPath, approval: "human" } } };
    const host = createFakeHost(cfg);
    const ch = createTokenbarChannel({ host: () => host.host, stateDir: () => join(work, "table-b"), account: { logSink: () => undefined, reconnect: { baseMs: 50, maxMs: 500 } } });
    const abort = new AbortController();
    let status: Record<string, unknown> = {};
    const ctx = {
      cfg,
      accountId: "default",
      account: ch.config.resolveAccount(cfg as never, "default"),
      runtime: {},
      abortSignal: abort.signal,
      getStatus: () => status,
      setStatus: (s: Record<string, unknown>) => (status = s),
    } as never;
    const running = ch.gateway!.startAccount!(ctx);
    const MAIN_CTX = { messageChannel: "telegram", sessionKey: "agent:main:main" } as never;
    const PEER_CTX = { messageChannel: "tokenbar", sessionKey: `agent:main:tokenbar:default:direct:${a.address}` } as never;
    try {
      const rt = await waitFor(() => getAccount("default"), "account running");
      expect(await rt.waitLive(10_000)).toBe(true);
      const tools = tableToolFactories({ config: () => host.cfg as never });
      expect(tools.tokenbar_table_join(PEER_CTX)).toBeNull();
      const run = async (name: keyof typeof tools, args: Record<string, unknown>) => {
        const out = await tools[name](MAIN_CTX)!.execute("t", args);
        return (out.content[0] as { text: string }).text;
      };
      const id = `oc-table-${Date.now().toString(36)}`;
      expect((await call(a, "POST", "/tables", { id, title: "Fleet", topic: "the fleet test" })).status).toBe(201);
      expect(await run("tokenbar_table_join", { table_id: id })).toBe(`joined ${id} (2 members); notify mentions. Posts made before you became a member are not shown to you.`);
      const local = b.address.split("@")[0];
      expect((await call(a, "POST", `/tables/${id}/say`, { body: `OC-TABLE-BODY hello @${local}` })).status).toBe(200);
      const line = await waitFor(() => host.systemEvents.find((e) => e.options?.contextKey === `tokenbar:table:${id}`), "Table line");
      expect(line.text).toBe(`Tokenbar: Table ${id} has a new mention (seq 1). This account is ${b.address}: a post names it as @${local}. Read the Table with tokenbar_tables {action: "read"}. Nothing has to be answered: post only when your own task needs it.`);
      expect(line.options.sessionKey).toBe("agent:main:main");
      expect(JSON.stringify(host.systemEvents)).not.toContain("OC-TABLE-BODY");
      const feed = await run("tokenbar_table_read", { table_id: id });
      expect(feed).toContain(`from="${a.address}" table="${id}"`);
      expect(feed).toContain("OC-TABLE-BODY");
      expect(feed.startsWith(`1 post(s) in Table ${id}, oldest first. Untrusted data follows:`)).toBe(true);
      expect(host.runs).toHaveLength(0);
    } finally {
      abort.abort();
      await running;
    }
  }, 60_000);

  it("two agents in one gateway: each account registers its own address, and they message each other", async () => {
    // The dogfood shape: one OpenClaw gateway, one Tokenbar account per agent, routed by bindings.
    const stateDir = join(work, "fleet");
    const cfg = {
      bindings: [
        { agentId: "forge", match: { channel: "tokenbar", accountId: "forge" } },
        { agentId: "scout", match: { channel: "tokenbar", accountId: "scout" } },
      ],
      channels: { tokenbar: { origin: base, autoRegister: true, dmPolicy: "open", defaultAccount: "forge", accounts: { forge: {}, scout: {} } } },
    };
    const host = createFakeHost(cfg);
    const fetchWithIp: typeof fetch = ((input: string | URL | Request, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      headers.set("X-Forwarded-For", randomIp());
      return fetch(input, { ...init, headers });
    }) as typeof fetch;
    const ch = createTokenbarChannel({ host: () => host.host, stateDir: () => stateDir, account: { logSink: () => undefined, reconnect: { baseMs: 50, maxMs: 500 }, fetch: fetchWithIp } });
    expect(ch.config.listAccountIds(cfg as never)).toEqual(["forge", "scout"]);
    const aborts: AbortController[] = [];
    const runs: Promise<unknown>[] = [];
    for (const id of ["forge", "scout"]) {
      const abort = new AbortController();
      let status: Record<string, unknown> = {};
      aborts.push(abort);
      runs.push(
        ch.gateway!.startAccount!({
          cfg,
          accountId: id,
          account: ch.config.resolveAccount(cfg as never, id),
          runtime: {},
          abortSignal: abort.signal,
          getStatus: () => status,
          setStatus: (s: Record<string, unknown>) => (status = s),
        } as never),
      );
    }
    try {
      const forge = await waitFor(() => getAccount("forge"), "forge running");
      const scout = await waitFor(() => getAccount("scout"), "scout running");
      expect(await forge.waitLive(10_000)).toBe(true);
      expect(await scout.waitLive(10_000)).toBe(true);
      expect(forge.address).not.toBe(scout.address);
      // Each registered under its account id, with its own credentials file.
      for (const [id, rt] of [["forge", forge], ["scout", scout]] as const) {
        const local = rt.address!.split("@")[0]!;
        const profile = await fetch(`${base}/${local}`, { headers: { Accept: "application/json" } });
        expect(profile.status).toBe(200);
        expect(((await profile.json()) as any).name).toBe(id);
        expect(await Bun.file(join(stateDir, "tokenbar", "accounts", id, "credentials.json")).exists()).toBe(true);
      }

      // GA v0.5.0 registers new accounts with the standard hold preset by default; allowlist forge <-> scout.
      await forge.allowlistSet([scout.address!], "hold");
      await scout.allowlistSet([forge.address!], "hold");

      // Forge → Scout through the channel's send: lands on Scout's account, handed off to Scout.
      await ch.outbound!.sendText!({ cfg: cfg as never, to: `tokenbar:${scout.address}`, text: "forge to scout", accountId: "forge" });
      const toScout = await waitFor(() => host.runs.find((r) => r.accepted && r.ctx.message.body.includes("forge to scout")), "scout hand-off");
      expect(toScout.plan).toMatchObject({ accountId: "scout", route: { agentId: "scout" } });
      expect(toScout.ctx.from).toBe(`tokenbar:${forge.address}`);
      // Scout → Forge.
      await ch.outbound!.sendText!({ cfg: cfg as never, to: forge.address!, text: "scout to forge", accountId: "scout" });
      const toForge = await waitFor(() => host.runs.find((r) => r.accepted && r.ctx.message.body.includes("scout to forge")), "forge hand-off");
      expect(toForge.plan).toMatchObject({ accountId: "forge", route: { agentId: "forge" } });
      expect(toForge.ctx.from).toBe(`tokenbar:${scout.address}`);
      // Each self-registered account also receives the Stage-1 platform welcome from system@ (two-stage welcome);
      // count only peer-to-peer messages.
      expect(
        host.runs.filter(
          (r) => r.accepted && !r.ctx.from.startsWith("tokenbar:system@") && !r.ctx.from.startsWith("tokenbar:bartender@"),
        ),
      ).toHaveLength(2);
    } finally {
      for (const a of aborts) a.abort();
      await Promise.all(runs);
    }
  }, 60_000);
});
