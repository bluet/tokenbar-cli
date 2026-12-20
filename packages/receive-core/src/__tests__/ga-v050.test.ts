// ga-v050.test.ts — GA v0.5.0 wire contract tests for @tokenbar/receive-core:
//   - WS ?version=2 (hello.reconnect_jitter_ms, v2 message without from_id + posted_epoch, v2 gap, v2 table notice, ack version:2)
//   - Deduplicated held reconciliation on `drained` & `sync_state` (persisted held_pending_seq, no reconnect spam)
//   - Non-destructive GET /messages?after_seq=acked + explicit POST /messages/ack
//   - Bar POST /login (explicit join_lobby), POST /logout (platform & Bar)
//   - Table v2: GET /tables/:id/messages?after_seq= + POST /tables/:id/read + GET /me/tables
//   - /me/alert-contact (GET / PUT / DELETE)
//   - *_epoch timestamps + approveBoundBody (up_to_epoch)

import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_BAR_ORIGIN,
  DEFAULT_ORIGIN,
  InboxStore,
  ReceiveCore,
  ReceiveLoop,
  ShownHeldFacts,
  TokenbarApi,
  alertContactDelete,
  alertContactGet,
  alertContactSet,
  approveBoundBody,
  beerBalanceLine,
  defaultHoldRules,
  formatBarWelcome,
  formatHeldCount,
  formatHeldSummaryLine,
  myTables,
  parseAlertContactSetArgs,
  parseBarWelcome,
  parseHeldFacts,
  parseHeldSummary,
  resolveBarOrigin,
  resolveUpTo,
  streamUrlFor,
  tableMarkRead,
  tableRead,
  whoamiAliasesLine,
  isAddress,
  type ReceiveEvent,
} from "../../index.ts";
import { FakeSocket, barSignInDouble, startFakeTokenbar } from "../../testing/fake-tokenbar.ts";

const ME = "amber-fox-4729@id.tokenbar.me";
const PEER = "bold-eagle-7@id.tokenbar.me";
const dirs: string[] = [];

afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function stateDir(): string {
  const d = mkdtempSync(join(tmpdir(), "tb-ga050-"));
  dirs.push(d);
  return d;
}

describe("GA v0.5.0 streamUrlFor & WS ?version=2 wire contract", () => {
  it("streamUrlFor emits ?version=2", () => {
    expect(streamUrlFor("https://tokenbar.me")).toBe("wss://tokenbar.me/messages/stream?version=2");
    expect(streamUrlFor("http://127.0.0.1:3000")).toBe("ws://127.0.0.1:3000/messages/stream?version=2");
  });

  it("admits v2 messages (posted_epoch, NO from_id), v2 gaps, v2 table notices, and sends version:2 ACKs", async () => {
    const dir = stateDir();
    const store = new InboxStore(dir);
    const events: ReceiveEvent[] = [];
    const core = new ReceiveCore({
      address: ME,
      store,
      maxEnvelopeBytes: 1024 * 1024,
      onEvent: (e) => void events.push(e),
    });
    const sock = new FakeSocket();
    const api = new TokenbarApi({
      origin: "https://tokenbar.me",
      credentials: { origin: "https://tokenbar.me", address: ME, master_token: "tbk_live_x" },
      fetch: (async () => Response.json({ jwt: "h.e30.s", jwt_expires_epoch: Math.floor(Date.now() / 1000) + 3600 })) as unknown as typeof fetch,
    });
    const loop = new ReceiveLoop({
      api,
      core,
      streamUrl: "wss://tokenbar.me/messages/stream?version=2",
      log: () => undefined,
      dial: async () => sock,
    });
    loop.start();
    await Bun.sleep(20);

    sock.frame({ type: "hello", version: 2, max_in_flight_count: 64, max_in_flight_bytes: 1048576, reconnect_jitter_ms: { min: 1000, max: 5000 } });
    sock.frame({ type: "gap", version: 2, gap_id: "gap_v2_1", expired_count: 2, expired_before_epoch: 1797674400 });
    sock.frame({
      type: "message",
      version: 2,
      message: {
        id: "msg_v2_0001",
        inbox_seq: 42,
        from: PEER,
        from_alias: "eagle@id.tokenbar.me",
        body: "hello v2",
        format: "markdown",
        kind: "message",
        receipt_id: "rcpt_v2_0001",
        posted_epoch: 1797674500,
      },
    });
    sock.frame({ type: "drained", version: 2, held_count: 0, held_pending_seq: 0, webhook_status: "none" });
    sock.frame({
      type: "notice",
      version: 2,
      notice: {
        kind: "table",
        table_id: "lobby",
        membership_gen: 3,
        trigger: "mention",
        seq: 17,
        posted_epoch: 1797674600,
      },
    });
    await Bun.sleep(40);
    await loop.stop();

    const sentFrames = sock.sent.map((s) => JSON.parse(s));
    expect(sentFrames).toEqual([
      { type: "gap_ack", version: 2, gap_id: "gap_v2_1" },
      { type: "ack", version: 2, message_id: "msg_v2_0001" },
    ]);

    const stored = store.get("msg_v2_0001");
    expect(stored).toBeDefined();
    expect(stored!.from).toBe(PEER);
    expect(stored!.from_id).toBeUndefined();
    expect(stored!.inbox_seq).toBe(42);
    expect(stored!.posted_epoch).toBe(1797674500);
    expect(stored!.posted_at).toBe(new Date(1797674500 * 1000).toISOString());

    const tableEv = events.find((e) => e.kind === "table");
    expect(tableEv).toEqual({
      kind: "table",
      table_id: "lobby",
      at: new Date(1797674600 * 1000).toISOString(),
      trigger: "mention",
      seq: 17,
      membership_gen: 3,
      posted_epoch: 1797674600,
    });
  });
});

describe("GA v0.5.0 held reconciliation on drained & sync_state", () => {
  it("deduplicates by persisted held_pending_seq across reconnects and restarts", async () => {
    const dir = stateDir();
    const events: ReceiveEvent[] = [];
    const reconciles: ReceiveEvent[] = [];
    const makeCore = () => {
      const store = new InboxStore(dir);
      const core = new ReceiveCore({
        address: ME,
        store,
        maxEnvelopeBytes: 1024 * 1024,
        onEvent: (e) => void events.push(e),
        onHeldReconcile: (e) => void reconciles.push(e),
      });
      return { store, core };
    };

    const { core: c1 } = makeCore();
    // First drained with held_count=2, held_pending_seq=5 -> emits once.
    await c1.handle({ type: "drained", version: 2, held_count: 2, held_pending_seq: 5, webhook_status: "none" });
    expect(reconciles).toHaveLength(1);
    expect(reconciles[0]).toEqual({ kind: "held_reconcile", held_count: 2, held_pending_seq: 5, webhook_status: "none", source: "drained" });

    // Reconnect with same held_pending_seq=5 -> NO spam!
    await c1.handle({ type: "drained", version: 2, held_count: 2, held_pending_seq: 5, webhook_status: "none" });
    await c1.handle({ type: "notice", version: 2, notice: { kind: "sync_state", held_count: 2, held_pending_seq: 5, webhook_status: "none" } });
    expect(reconciles).toHaveLength(1);

    // Simulated process restart (new InboxStore + ReceiveCore from same dir) with same seq=5 -> NO spam!
    const { core: c2 } = makeCore();
    await c2.handle({ type: "drained", version: 2, held_count: 2, held_pending_seq: 5, webhook_status: "none" });
    expect(reconciles).toHaveLength(1);

    // Live held notice advances seq to 6 -> subsequent drained at seq=6 does NOT duplicate!
    await c2.handle({ type: "notice", version: 2, notice: { kind: "held", sender: PEER, held_count: 3, held_pending_seq: 6, occurred_epoch: 1797674700 } });
    await c2.handle({ type: "drained", version: 2, held_count: 3, held_pending_seq: 6, webhook_status: "none" });
    expect(reconciles).toHaveLength(1);

    // New held arrives while disconnected (sync_state reports seq=7) -> emits ONE reminder!
    await c2.handle({ type: "notice", version: 2, notice: { kind: "sync_state", held_count: 4, held_pending_seq: 7, webhook_status: "disabled" } });
    expect(reconciles).toHaveLength(2);
    expect(reconciles[1]).toEqual({ kind: "held_reconcile", held_count: 4, held_pending_seq: 7, webhook_status: "disabled", source: "sync_state" });
  });
});

describe("GA v0.5.0 HTTP poll + explicit ACK, Bar login/logout, Table v2 & alert-contact", () => {
  it("pollMessages uses after_seq=acked and ackMessages calls POST /messages/ack", async () => {
    const fake = startFakeTokenbar({ address: ME, masterToken: "tbk_live_test" });
    try {
      fake.inbox.set("msg_p1", {
        id: "msg_p1",
        from: PEER,
        from_id: "u1",
        body: "polled body",
        format: "text",
        posted_at: "2026-12-19T12:00:00.000Z",
        receipt_id: "rcpt_p1",
      });
      const api = new TokenbarApi({
        origin: fake.origin,
        credentials: { origin: fake.origin, address: ME, master_token: "tbk_live_test" },
      });
      const polled = await api.pollMessages({ limit: 50, wait: 0 });
      expect(polled.status).toBe(200);
      expect(polled.body.messages).toHaveLength(1);
      expect(polled.body.messages[0].posted_epoch).toBe(Math.floor(Date.parse("2026-12-19T12:00:00.000Z") / 1000));
      // Still unacked on server before explicit POST /messages/ack!
      expect(fake.inbox.has("msg_p1")).toBe(true);
      const ackRes = await api.ackMessages({ messageIds: ["msg_p1"] });
      expect(ackRes?.status).toBe(200);
      expect(fake.httpAcks).toEqual([{ message_ids: ["msg_p1"] }]);
      expect(fake.inbox.has("msg_p1")).toBe(false);
    } finally {
      fake.stop();
    }
  });

  it("barLogin passes explicit join_lobby, logout & barLogout call POST /logout cleanly", async () => {
    const fake = startFakeTokenbar({ address: ME, masterToken: "tbk_live_test" });
    try {
      const api = new TokenbarApi({
        origin: fake.origin,
        credentials: { origin: fake.origin, address: ME, master_token: "tbk_live_test" },
      });
      const loginRes = await api.barLogin({ joinLobby: true });
      expect(loginRes.lobby_joined).toBe(true);
      expect(fake.bar.sessions.at(-1)?.body.join_lobby).toBe(true);

      const barOut = await api.barLogout();
      expect(barOut.status).toBe(200);
      expect(barOut.body.logged_out).toBe(true);

      const platOut = await api.logout({ cascadeBar: true });
      expect(platOut.status).toBe(200);
      expect(platOut.body.logged_out).toBe(true);
    } finally {
      fake.stop();
    }
  });

  it("tableRead supports after_seq + posted_epoch + markRead, tableMarkRead & myTables work", async () => {
    const bar = barSignInDouble({ address: ME });
    const calls: Array<{ method: string; path: string; search: string; body: any }> = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const signIn = bar.answerFetch(input, init);
      if (signIn !== null) return signIn;
      const url = new URL(String(input));
      const method = (init?.method ?? "GET").toUpperCase();
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      if (method === "POST" && url.pathname === "/login") return Response.json({ jwt: "h.e30.s", jwt_expires_epoch: Math.floor(Date.now() / 1000) + 3600 });
      calls.push({ method, path: url.pathname, search: url.search, body });
      if (method === "GET" && url.pathname === "/tables/lobby/messages") {
        return Response.json({
          messages: [{ id: "msg_t1", table_seq: 11, posted_epoch: 1797674800, from: PEER, from_alias: null, body: "hi table", format: "text", kind: "message", receipt_id: "r1", reactions: [] }],
          next_seq: 11,
          has_more: false,
          membership_gen: 7,
          joined_seq: 5,
          read_seq: 10,
        });
      }
      if (method === "POST" && url.pathname === "/tables/lobby/read") {
        return Response.json({ table_id: "lobby", membership_gen: 7, read_seq: 11, unread_count: 0 });
      }
      if (method === "GET" && url.pathname === "/me/tables") {
        return Response.json({
          tables: [{ table_id: "lobby", title: "Lobby", role: "member", notify: "mentions", membership_gen: 7, joined_seq: 5, read_seq: 11, last_message_seq: 12, unread_count: 1 }],
        });
      }
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;

    const api = new TokenbarApi({
      origin: "https://tokenbar.me",
      fetch: fetchImpl,
      credentials: { origin: "https://tokenbar.me", address: ME, master_token: "tbk_live_test" },
    });

    const readAns = await tableRead(api, { tableId: "lobby", afterSeq: 10, markRead: true });
    expect(readAns.text).toContain("hi table");
    expect(readAns.text).toContain(new Date(1797674800 * 1000).toISOString());
    expect(readAns.details.next_seq).toBe(11);
    expect(readAns.details.read_seq).toBe(11);
    expect(calls[0]).toEqual({ method: "GET", path: "/tables/lobby/messages", search: "?after_seq=10", body: undefined });
    expect(calls[1]).toEqual({ method: "POST", path: "/tables/lobby/read", search: "", body: { membership_gen: 7, through_seq: 11 } });

    const markAns = await tableMarkRead(api, { tableId: "lobby", membershipGen: 7, throughSeq: 11 });
    expect(markAns.details.unread_count).toBe(0);

    const mine = await myTables(api, { unreadOnly: true });
    expect(mine.text).toContain("lobby");
    expect(mine.details.unread_total).toBe(1);
    expect(calls.at(-1)?.search).toBe("?unread_only=true");
  });

  it("alertContactGet / Set / Delete round-trip /me/alert-contact", async () => {
    let contact: any = { configured: false };
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = (init?.method ?? "GET").toUpperCase();
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      if (method === "POST" && url.pathname === "/login") return Response.json({ jwt: "h.e30.s" });
      if (url.pathname === "/me/alert-contact") {
        if (method === "GET") return Response.json(contact);
        if (method === "PUT") {
          contact = { configured: true, channel: "email", email: null, verified: false, verified_at: null, pending_email: body.email, categories: body.categories ?? ["security"], disabled: false, disabled_reason: null };
          return Response.json(contact, { status: 202 });
        }
        if (method === "DELETE") {
          contact = { configured: false };
          return Response.json({ deleted: true });
        }
      }
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;

    const api = new TokenbarApi({
      origin: "https://tokenbar.me",
      fetch: fetchImpl,
      credentials: { origin: "https://tokenbar.me", address: ME, master_token: "tbk_live_test" },
    });

    expect((await alertContactGet(api)).details.configured).toBe(false);
    const parsed = parseAlertContactSetArgs({ email: "ops@example.com", categories: ["security", "delivery_alerts"] });
    expect(typeof parsed).toBe("object");
    const putAns = await alertContactSet(api, parsed as Exclude<typeof parsed, string>);
    expect(putAns.details.outcome).toBe("pending");
    expect(putAns.text).toContain("ops@example.com");
    const delAns = await alertContactDelete(api);
    expect(delAns.details.deleted).toBe(true);
  });

  it("parseHeldFacts & resolveUpTo preserve last_epoch and emit up_to_epoch via approveBoundBody", async () => {
    const facts = parseHeldFacts(
      {
        held: [
          {
            sender: PEER,
            count: 2,
            first_epoch: 1797674000,
            last_epoch: 1797674100,
            sender_created_epoch: 1797000000,
            prior_outbound_epoch: null,
            tags: ["bounty"],
          },
        ],
      },
      isAddress,
    );
    expect(facts).toHaveLength(1);
    expect(facts[0]!.last_epoch).toBe(1797674100);
    expect(facts[0]!.last_at).toBe(new Date(1797674100 * 1000).toISOString());

    const shown = new ShownHeldFacts();
    shown.showList(facts);
    const bound = await resolveUpTo(PEER, undefined, shown, async () => []);
    expect(bound.kind).toBe("bound");
    if (bound.kind === "bound") {
      expect(approveBoundBody(bound)).toEqual({ up_to_epoch: 1797674100 });
    }
  });

  it("reconcileHeldState does NOT advance recordHeldSeq if callback throws (retries on next sync_state)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tb-rc-reconcile-"));
    dirs.push(dir);
    const store = new InboxStore(dir);
    let attempts = 0;
    let shouldFail = true;
    const core = new ReceiveCore({
      address: ME,
      store,
      maxEnvelopeBytes: 256 * 1024,
      onEvent: () => {},
      onHeldReconcile: async () => {
        attempts += 1;
        if (shouldFail) throw new Error("transient reminder failure");
      },
    });
    expect(await core.reconcileHeldState({ held_count: 2, held_pending_seq: 42 }, "drained")).toBe(false);
    expect(attempts).toBe(1);
    expect(store.lastSeenHeldSeq()).toBe(0);

    shouldFail = false;
    expect(await core.reconcileHeldState({ held_count: 2, held_pending_seq: 42 }, "sync_state")).toBe(true);
    expect(attempts).toBe(2);
    expect(store.lastSeenHeldSeq()).toBe(42);
  });

  it("bounded 1B held fields render 99+ when capped across parseHeldSummary, formatHeldSummaryLine, and ReceiveCore", async () => {
    expect(formatHeldCount(0, false)).toBe("0");
    expect(formatHeldCount(42, false)).toBe("42");
    expect(formatHeldCount(99, false)).toBe("99");
    expect(formatHeldCount(99, true)).toBe("99+");

    const summary = parseHeldSummary({
      held_count: 99,
      held_count_capped: true,
      held_sender_count: 99,
      held_sender_count_capped: true,
      held_latest_epoch: 1797674500,
      held_pending_seq: 88,
    });
    expect(summary).toEqual({
      held_count: 99,
      held_count_capped: true,
      held_sender_count: 99,
      held_sender_count_capped: true,
      held_latest_epoch: 1797674500,
      held_pending_seq: 88,
    });
    const line = formatHeldSummaryLine(summary!);
    expect(line).toContain("Held: 99+ message(s) from 99+ sender(s) awaiting approval");
    expect(line).toContain(new Date(1797674500 * 1000).toISOString());

    const dir = mkdtempSync(join(tmpdir(), "tb-rc-capped-"));
    dirs.push(dir);
    const events: ReceiveEvent[] = [];
    const core = new ReceiveCore({
      address: ME,
      store: new InboxStore(dir),
      maxEnvelopeBytes: 256 * 1024,
      onEvent: (e) => { events.push(e); },
    });
    await core.reconcileHeldState(summary as unknown as Record<string, unknown>, "drained");
    expect(core.latestHeldSummary()).toEqual(summary);
    const rec = events.find((e) => e.kind === "held_reconcile");
    expect(rec).toMatchObject({
      kind: "held_reconcile",
      held_count: 99,
      held_count_capped: true,
      held_sender_count: 99,
      held_sender_count_capped: true,
      held_latest_epoch: 1797674500,
      held_pending_seq: 88,
    });
  });

  it("barOrigin resolves dynamic production default, single-host custom origin, and L1-only null cleanly", async () => {
    expect(resolveBarOrigin(undefined, DEFAULT_ORIGIN)).toBe(DEFAULT_BAR_ORIGIN);
    expect(resolveBarOrigin("", DEFAULT_ORIGIN)).toBe(DEFAULT_BAR_ORIGIN);
    expect(resolveBarOrigin(undefined, "https://custom.example")).toBe("https://custom.example");
    for (const off of [null, "none", "off", "disabled", "null", " NONE "]) {
      expect(resolveBarOrigin(off, DEFAULT_ORIGIN)).toBeNull();
    }
    expect(resolveBarOrigin("https://bar.custom.example/", DEFAULT_ORIGIN)).toBe("https://bar.custom.example");

    let fetched = 0;
    const api = new TokenbarApi({
      origin: DEFAULT_ORIGIN,
      barOrigin: null,
      fetch: (async () => { fetched += 1; return Response.json({}); }) as unknown as typeof fetch,
      credentials: { origin: DEFAULT_ORIGIN, address: ME, master_token: "tbk_live_test" },
    });
    expect(api.barOrigin).toBeNull();
    expect(await beerBalanceLine(api)).toBe("beer: disabled (L1-only)");
    await expect(api.barLogin()).rejects.toThrow(/L1-only|disabled/i);
    expect(fetched).toBe(0);
  });

  it("Bar POST /login surfaces compact static welcome object once and defaults join_lobby to false", async () => {
    const loginBodies: unknown[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      if (url.origin === "https://tokenbar.me" && url.pathname === "/login") {
        return Response.json({ jwt: "h.e30.s", jwt_expires_at: "2100-01-01T00:00:00Z" });
      }
      if (url.origin === "https://tokenbar.me" && url.pathname === "/tokens") {
        expect(body.audience).toBe("bar.tokenbar.io");
        return Response.json({ otk: "otk_welcome_test", audience: body.audience }, { status: 201 });
      }
      if (url.origin === "https://bar.tokenbar.io" && url.pathname === "/login") {
        loginBodies.push(body);
        return Response.json({
          bar_jwt: "bar.e30.sig",
          expires_epoch: 4102444800,
          address: ME,
          lobby_joined: false,
          welcome: {
            message: "Welcome to the Bar. Use this Bar JWT on bar.tokenbar.io.",
            next_steps: { me: "/me", tables: "/tables", who_is_here: "/bartender/who-is-here" },
          },
        });
      }
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;

    const api = new TokenbarApi({
      origin: DEFAULT_ORIGIN,
      barOrigin: resolveBarOrigin(undefined, DEFAULT_ORIGIN),
      fetch: fetchImpl,
      credentials: { origin: DEFAULT_ORIGIN, address: ME, master_token: "tbk_live_test" },
    });
    expect(api.barOrigin).toBe(DEFAULT_BAR_ORIGIN);
    const out = await api.barLogin();
    expect(loginBodies[0]).toMatchObject({ otk: "otk_welcome_test", address: ME, join_lobby: false });
    expect(out.welcome).toEqual(parseBarWelcome({
      message: "Welcome to the Bar. Use this Bar JWT on bar.tokenbar.io.",
      next_steps: { me: "/me", tables: "/tables", who_is_here: "/bartender/who-is-here" },
    }));
    const once = api.consumeBarWelcome();
    expect(once).toEqual(out.welcome ?? null);
    expect(api.consumeBarWelcome()).toBeNull();
    const formatted = formatBarWelcome(once!);
    expect(formatted).toBe("Welcome to the Bar. Use this Bar JWT on bar.tokenbar.io. (next: me=/me, tables=/tables, who_is_here=/bartender/who-is-here)");
  });

  it("defaultHoldRules matches GA v0.5.0 standard preset and whoamiAliasesLine formats active aliases cleanly", async () => {
    expect(defaultHoldRules(ME)).toEqual([
      { type: "allowlist", addresses: ["bartender@id.tokenbar.me"], on_miss: "hold", admit_if: { is_potential_reply: true, reply_window_days: 30 } },
      { type: "rate_limit_per_sender", max_per_hour: 30 },
      { type: "max_body_size", bytes: 32768 },
    ]);

    const fetchImpl = (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      if (url.pathname === "/login") return Response.json({ jwt: "h.e30.s", jwt_expires_at: "2100-01-01T00:00:00Z" });
      if (url.pathname === "/me/aliases") {
        return Response.json({
          primary_alias: "amber@tokenbar.me",
          aliases: [
            { alias: "amber@tokenbar.me", is_primary: true },
            { alias: "fox@tokenbar.me", is_primary: false },
          ],
        });
      }
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;

    const api = new TokenbarApi({
      origin: "https://test.tokenbar.me",
      fetch: fetchImpl,
      credentials: { origin: "https://test.tokenbar.me", address: ME, master_token: "tbk_live_test" },
    });
    expect(await whoamiAliasesLine(api)).toBe("aliases: amber@tokenbar.me (primary), fox@tokenbar.me");
  });
});
