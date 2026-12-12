// line-route.test.ts — where the agent's answer to a Tokenbar line goes on OpenClaw 2026.11.5 (account.ts
// lineDeliveryContext). A line (held, "not shown", gap) is the text of a session-event turn in the bound agent's main
// session, and that turn delivers its replies to the `deliveryContext` the line passes, else to the route captured with
// the target: the session's stored delivery route (read from the installed dist, not run live:
// session-event-handoff-*.mjs :494, :770, deliver at :718-724; session-event-target-*.mjs :185 with
// delivery-context.read-*.mjs deliveryContextFromSession). After that session sent on tokenbar, the stored route is the
// peer it sent to; on a test home the answer to a held line (the held sender's address and the approve commands) went
// there and only the target's stored form made the server refuse it. The account now passes a route itself: the stored
// one when it is not tokenbar, else one the host does not deliver to ("webchat", :723). No server, no port.
//
// A Table line is the exception (account.ts TABLE_LINE_REASON): its turn gets LINE_STAYS_IN_SESSION whatever route the
// main session has stored, so a post that names the agent never ends in a message to a chat nobody chose; the held line
// keeps the stored route. Driven through AccountRuntime with a fetch double, a dial double and fake-host.ts (2026.11.5).

import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveCredentials, type StreamSocket } from "@tokenbar/receive-core";
import { AccountRuntime, LINE_STAYS_IN_SESSION, lineDeliveryContext } from "../account.ts";
import { resolveTokenbarAccount } from "../config.ts";
import { createFakeHost, type FakeHost } from "./fake-host.ts";

const external = (context: Record<string, unknown>) => ({ delivery: { kind: "external", route: {}, context, origin: {} } });

describe("the answer to a platform line is never delivered to a Tokenbar peer (B3)", () => {
  it("a main session whose stored route is a Tokenbar peer: the answer stays in the session", () => {
    for (const channel of ["tokenbar", "Tokenbar", " tokenbar "]) {
      expect(lineDeliveryContext(external({ channel, to: "bold-eagle-7@tokenbar.me", accountId: "default" }))).toEqual({ channel: "webchat" });
      expect(lineDeliveryContext(external({ channel, to: "bold-eagle-7@tokenbar.me", accountId: "forge" }))).toBe(LINE_STAYS_IN_SESSION);
    }
  });

  it("a stored route on another channel is passed as it is, so the answer goes where it went before", () => {
    const context = { channel: "telegram", to: "12345", accountId: "default", threadId: 7 };
    expect(lineDeliveryContext(external(context))).toEqual(context);
  });

  it("no external route, no entry, or an entry of another shape: the answer stays in the session, as the host keeps it with no route", () => {
    for (const entry of [undefined, null, {}, { delivery: { kind: "none" } }, { delivery: { kind: "internal" } }, external({}), external({ channel: "" }), { delivery: { kind: "external" } }, "x"]) {
      expect(lineDeliveryContext(entry)).toBe(LINE_STAYS_IN_SESSION);
    }
  });

  it("the route that stays is the host's web chat, frozen", () => {
    expect(LINE_STAYS_IN_SESSION).toEqual({ channel: "webchat" });
    expect(Object.isFrozen(LINE_STAYS_IN_SESSION)).toBe(true);
  });
});

const ME = "amber-fox-4729@tokenbar.me";
const PEER = "bold-eagle-7@tokenbar.me";
const STRANGER = "stranger-cat-1@tokenbar.me";
const TELEGRAM = { channel: "telegram", to: "12345", accountId: "default" };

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

/** A socket the test drives: frames go in through onMessage. */
class TestSocket implements StreamSocket {
  onMessage: (text: string) => void = () => undefined;
  onClose: (code: number) => void = () => undefined;
  send(): void {}
  close(code = 1000): void {
    this.onClose(code);
  }
  frame(f: unknown): void {
    this.onMessage(JSON.stringify(f));
  }
}

/** An account on a 2026.11.5 host whose main session's stored route is an external chat channel (Telegram). */
async function chatRouted(): Promise<{ host: FakeHost; sock: () => TestSocket }> {
  const dir = await mkdtemp(join(tmpdir(), "tb-openclaw-line-route-"));
  const credentialsPath = join(dir, "credentials.json");
  saveCredentials(credentialsPath, { origin: "https://test.tokenbar.me", address: ME, master_token: "mt_line_route_secret" });
  const cfg = { channels: { tokenbar: { credentialsPath, approval: "human" } } };
  const host = createFakeHost(cfg, {
    shape: "2026.11.5",
    sessionEntries: { "agent:main:main": { delivery: { kind: "external", route: {}, context: TELEGRAM, origin: {} } } },
  });
  host.turnMode = "hold";
  const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const key = `${(init?.method ?? "GET").toUpperCase()} ${url.pathname}`;
    if (key === "POST /login") return Response.json({ jwt: "h.e30.s" });
    if (key === "GET /me/communication-preferences") return Response.json({ inbound_rules: [{ type: "allowlist", addresses: [PEER], on_miss: "hold" }] });
    if (key === "GET /messages") return Response.json({ messages: [] });
    return Response.json({ type: "not_found", status: 404 }, { status: 404 });
  };
  let sock: TestSocket | null = null;
  const rt = new AccountRuntime({
    account: resolveTokenbarAccount(cfg as never),
    credentialsPath,
    host: host.host,
    config: () => host.cfg as never,
    logSink: () => undefined,
    fetch: fetchImpl as typeof fetch,
    reconnect: { baseMs: 10, maxMs: 50 },
    noticeTurnSpacingMs: 20,
    dial: async () => {
      sock = new TestSocket();
      return sock;
    },
  });
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  cleanups.push(() => rt.stop());
  await rt.start();
  await until(() => sock !== null, "dialed");
  return { host, sock: () => sock! };
}

const tableNotice = (from: string, at: string) => ({ type: "notice", version: 1, notice: { kind: "table", table_id: "team-a", from, at } });

describe("the answer to a Table line stays in the session, whatever route the main session has stored", () => {
  it("a main session routed to a chat channel: the Table line's turn stays in the session, the held line's turn keeps the chat route", async () => {
    const s = await chatRouted();
    s.sock().frame(tableNotice(PEER, "2026-11-26T10:00:00.000Z"));
    s.sock().frame({ type: "notice", version: 1, notice: { kind: "held", sender: STRANGER, held_count: 1, at: "2026-11-26T10:00:01Z" } });
    await until(() => s.host.sessionEvents.length === 2, "two session events");
    const byKey = Object.fromEntries(s.host.sessionEvents.map((e) => [e.options.contextKey, e.options.deliveryContext]));
    expect(byKey["tokenbar:table:team-a"]).toBe(LINE_STAYS_IN_SESSION);
    expect(byKey[`tokenbar:held:${STRANGER}`]).toEqual(TELEGRAM);
    // The stored route was read for the held line only.
    expect(s.host.entryReads).toHaveLength(1);
  });

  it("a Table line that waited behind the open turn of the same Table stays in the session when it goes out", async () => {
    const s = await chatRouted();
    s.sock().frame(tableNotice(PEER, "2026-11-26T10:00:00.000Z"));
    await until(() => s.host.sessionEvents.length === 1, "first Table turn");
    s.sock().frame(tableNotice(STRANGER, "2026-11-26T10:00:05.000Z"));
    await Bun.sleep(60); // past the spacing; the first turn is still open, so the second line waits
    expect(s.host.sessionEvents).toHaveLength(1);
    s.host.settleTurns();
    await until(() => s.host.sessionEvents.length === 2, "the waiting Table line goes out");
    const [first, second] = s.host.sessionEvents;
    expect(second!.text).toContain(STRANGER);
    expect(first!.options.deliveryContext).toBe(LINE_STAYS_IN_SESSION);
    expect(second!.options.deliveryContext).toBe(LINE_STAYS_IN_SESSION);
    expect(s.host.entryReads).toHaveLength(0);
  });
});
