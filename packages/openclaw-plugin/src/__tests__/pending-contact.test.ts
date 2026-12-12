// pending-contact.test.ts — a held tokenbar_send becomes a contact only when the server attests its release (no-human
// Stage 2, finding 1; receive-core pending-contacts.ts), OpenClaw side.
//
// Pins: (1) held → released → the provider's reply is led as a contacted peer, the record is written before the turn,
// and the pending entry is gone; (2) held → 404 → no record, the plain off-list lead, the entry dropped; (3) still held
// → no record, the entry kept; (4) a peer session's held send never creates an entry; (5) an entry past the held TTL
// is never checked (no status call); (6) tokenbar_message_status settles a pending id itself; (7) [2026-11-28] a held
// notice is kept pending as an ordinary message is and becomes a contact on release (it still keeps no request). The
// file is 0600 next to contacted.json.
import { afterEach, describe, expect, it } from "bun:test";
import { statSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTACTED_NOTE, PENDING_CONTACT_TTL_MS, saveCredentials } from "@tokenbar/receive-core";
import { inboxItem, startFakeTokenbar, type FakeTokenbar } from "@tokenbar/receive-core/testing/fake-tokenbar.ts";
import { AccountRuntime } from "../account.ts";
import { resolveTokenbarAccount } from "../config.ts";
import { inviteToolFactories, messageStatusToolFactory } from "../tools.ts";
import { createFakeHost, type FakeHost } from "./fake-host.ts";

const ME = "amber-fox-4729@tokenbar.me";
const PROVIDER = "bold-eagle-7@tokenbar.me";
const MT = "mt_pending_secret";
const MAIN_CTX = { messageChannel: "telegram", sessionKey: "agent:main:main", agentId: "main" } as never;
const PEER_KEY = `agent:main:tokenbar:default:direct:${PROVIDER}`;
const HOLD = { type: "allowlist", addresses: [], on_miss: "hold", admit_if: { is_potential_reply: true } };
const CONTACTED_LEAD = `Message from contacted peer ${PROVIDER} (${CONTACTED_NOTE}):`;
const ADMITTED = `Message from ${PROVIDER} (not on your allowlist; admitted by this account's rules):`;
const HELD_ID = "msg_heldA1";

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

interface Setup {
  readonly server: FakeTokenbar;
  readonly host: FakeHost;
  readonly rt: AccountRuntime;
  readonly pendingFile: string;
}

async function setup(): Promise<Setup> {
  const dir = await mkdtemp(join(tmpdir(), "tb-openclaw-pending-"));
  const server = startFakeTokenbar({ address: ME, masterToken: MT });
  server.rules = [HOLD];
  const credentialsPath = join(dir, "credentials.json");
  saveCredentials(credentialsPath, { origin: server.origin, address: ME, master_token: MT });
  const cfg = { channels: { tokenbar: { credentialsPath } }, messages: { inbound: { debounceMs: 0 } } };
  const host = createFakeHost(cfg);
  const rt = new AccountRuntime({ account: resolveTokenbarAccount(cfg as never), credentialsPath, host: host.host, config: () => host.cfg as never, logSink: () => undefined, reconnect: { baseMs: 10, maxMs: 50 } });
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  cleanups.push(() => server.stop());
  cleanups.push(() => rt.stop());
  await rt.start();
  await until(() => server.streamsOpened() === 1, "dialed");
  return { server, host, rt, pendingFile: join(dir, "credentials.state", "contacted-pending.json") };
}

const tools = (s: Setup) => inviteToolFactories({ config: () => s.host.cfg as never, account: () => s.rt });
const heldAnswer = () => new Response(JSON.stringify({ message_id: HELD_ID, held: true }), { status: 202, headers: { "Content-Type": "application/json" } });
const statusRoute = (s: Setup, state: string | 404) =>
  s.server.routes.set(`GET /messages/${HELD_ID}/status`, () => (state === 404 ? Response.json({ type: "not_found" }, { status: 404 }) : Response.json({ message_id: HELD_ID, to: PROVIDER, state, at: "2026-11-08T12:00:00.000Z" })));
const statusCalls = (s: Setup) => s.server.routeCalls.filter((c) => c.path === `/messages/${HELD_ID}/status`).length;

async function heldSend(s: Setup): Promise<void> {
  s.server.postAnswers.push(heldAnswer);
  const out = await tools(s).tokenbar_send(MAIN_CTX)!.execute("t1", { to: PROVIDER, body: "Please review this patch.", order: false });
  expect((out as { content: { text: string }[] }).content[0]!.text).toContain("held");
}

async function turnLead(s: Setup): Promise<string> {
  const before = s.host.runs.length;
  s.server.deliver(inboxItem({ from: PROVIDER, body: "REVIEW: off-by-one in end." }), { withFrom: true });
  await until(() => s.host.runs.length > before, "hand-off");
  const body = s.host.runs[s.host.runs.length - 1]!.ctx.message.body as string;
  return body.split("\n").find((l) => l.startsWith("Message from")) ?? "";
}

describe("a held tokenbar_send becomes a contact when the server attests its release (OpenClaw)", () => {
  it("(1) held → released: the reply is led as a contacted peer; the record is written and the entry cleared", async () => {
    const s = await setup();
    await heldSend(s);
    expect(s.rt.pendingContacts(PROVIDER)).toEqual([HELD_ID]);
    expect(statSync(s.pendingFile).mode & 0o777).toBe(0o600);
    expect(s.rt.contacted(PROVIDER)).toBe(false);
    statusRoute(s, "released");
    expect(await turnLead(s)).toBe(CONTACTED_LEAD);
    expect(statusCalls(s)).toBe(1);
    expect(s.rt.contacted(PROVIDER)).toBe(true);
    expect(s.rt.pendingContacts(PROVIDER)).toEqual([]);
  });

  it("(2) held → 404 (rejected or expired): no record, the plain lead, the entry dropped", async () => {
    const s = await setup();
    await heldSend(s);
    statusRoute(s, 404);
    expect(await turnLead(s)).toBe(ADMITTED);
    expect(s.rt.contacted(PROVIDER)).toBe(false);
    expect(s.rt.pendingContacts(PROVIDER)).toEqual([]);
  });

  it("(3) still held: no record, the entry stays for the next message", async () => {
    const s = await setup();
    await heldSend(s);
    statusRoute(s, "held");
    expect(await turnLead(s)).toBe(ADMITTED);
    expect(s.rt.contacted(PROVIDER)).toBe(false);
    expect(s.rt.pendingContacts(PROVIDER)).toEqual([HELD_ID]);
  });

  it("(4) a peer session's held send never creates an entry", async () => {
    const s = await setup();
    expect(s.rt.recordContact(PROVIDER, [{ kind: "held", message_id: HELD_ID }], PEER_KEY)).toBe(false);
    expect(s.rt.recordContact(PROVIDER, [{ kind: "held", message_id: HELD_ID }], undefined)).toBe(false);
    expect(s.rt.pendingContacts(PROVIDER)).toEqual([]);
    statusRoute(s, "released");
    expect(await turnLead(s)).toBe(ADMITTED);
    expect(statusCalls(s)).toBe(0);
    expect(s.rt.contacted(PROVIDER)).toBe(false);
  });

  it("(5) an entry past the held TTL is never checked", async () => {
    const s = await setup();
    writeFileSync(s.pendingFile, JSON.stringify({ [HELD_ID]: { peer: PROVIDER, at: Date.now() - PENDING_CONTACT_TTL_MS - 1000 } }));
    expect(s.rt.pendingContacts(PROVIDER)).toEqual([]);
    statusRoute(s, "released");
    expect(await turnLead(s)).toBe(ADMITTED);
    expect(statusCalls(s)).toBe(0);
    expect(s.rt.contacted(PROVIDER)).toBe(false);
  });

  it("(6) tokenbar_message_status settles a pending id: released records the contact", async () => {
    const s = await setup();
    await heldSend(s);
    statusRoute(s, "released");
    const tool = messageStatusToolFactory({ config: () => s.host.cfg as never, account: () => s.rt })(MAIN_CTX)!;
    await tool.execute("t2", { message_id: HELD_ID });
    expect(s.rt.contacted(PROVIDER)).toBe(true);
    expect(s.rt.pendingContacts(PROVIDER)).toEqual([]);
  });

  it("(7) a held notice is kept pending and becomes a contact on release", async () => {
    const s = await setup();
    s.server.postAnswers.push(heldAnswer);
    const out = await tools(s).tokenbar_send(MAIN_CTX)!.execute("t1", { to: PROVIDER, body: "The report is in your folder.", kind: "notice" });
    expect((out as { content: { text: string }[] }).content[0]!.text).toContain("held");
    expect(s.server.posts[0]).toMatchObject({ to: PROVIDER, kind: "notice" });
    expect(s.rt.pendingContacts(PROVIDER)).toEqual([HELD_ID]);
    expect(s.rt.contacted(PROVIDER)).toBe(false);
    expect(s.rt.openRequests()).toEqual([]);
    statusRoute(s, "released");
    expect(await turnLead(s)).toBe(CONTACTED_LEAD);
    expect(statusCalls(s)).toBe(1);
    expect(s.rt.contacted(PROVIDER)).toBe(true);
    expect(s.rt.pendingContacts(PROVIDER)).toEqual([]);
  });
});
