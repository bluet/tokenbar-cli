// contacted.test.ts — a reply from an account this agent wrote to is led as a contacted peer (D48
// admit_if.is_potential_reply, client side; receive-core contacted.ts).
//
// OpenClaw shows every delivered body (the lead says why it arrived: allowlisted, open account, or admitted by the
// account's rules), so the record changes the lead, not whether a turn starts. Pins: (1) an accepted ordinary
// tokenbar_send to X, then X's message → "Message from contacted peer X (...)", never "allowlisted"; (2) a held send →
// the plain off-list lead; (3) a sender never written to → the plain off-list lead; (4) a record older than 30 days →
// the plain lead; (5) blocklisted X → never led as contacted; (6) a peer session cannot create a record (no tool there,
// recordContact refuses its key, and a reply from a turn whose sender was not admitted writes nothing), while a reply
// inside an admitted conversation keeps that peer's record fresh. The record is a 0600 file in the state dir.
// [2026-11-28] A notice writes the record as an ordinary message does (the server counts a notice as a contact too):
// (8) a notice from the account's own session; (9) a reply that begins [notice] in a released turn, after which the
// sender's next message leads as a contacted peer; (10) a peer session and a turn made only of notices still write
// nothing for a notice.
import { afterEach, describe, expect, it } from "bun:test";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTACT_REPLY_WINDOW_MS, CONTACTED_NOTE, saveCredentials } from "@tokenbar/receive-core";
import { inboxItem, startFakeTokenbar, type FakeTokenbar } from "@tokenbar/receive-core/testing/fake-tokenbar.ts";
import { AccountRuntime } from "../account.ts";
import { resolveTokenbarAccount } from "../config.ts";
import { inviteToolFactories } from "../tools.ts";
import { createFakeHost, type FakeHost } from "./fake-host.ts";

const ME = "amber-fox-4729@tokenbar.me";
const PROVIDER = "bold-eagle-7@tokenbar.me";
const STRANGER = "stranger-cat-1@tokenbar.me";
const THIRD = "third-fox-3@tokenbar.me";
const MT = "mt_contacted_secret";
const MAIN_KEY = "agent:main:main";
const MAIN_CTX = { messageChannel: "telegram", sessionKey: MAIN_KEY, agentId: "main" } as never;
const PEER_CTX = { messageChannel: "tokenbar", sessionKey: `agent:main:tokenbar:default:direct:${STRANGER}`, agentId: "main" } as never;
const HOLD = { type: "allowlist", addresses: [], on_miss: "hold", admit_if: { is_potential_reply: true } };
const CONTACTED_LEAD = `Message from contacted peer ${PROVIDER} (${CONTACTED_NOTE}):`;
const ADMITTED = (who: string) => `Message from ${who} (not on your allowlist; admitted by this account's rules):`;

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

async function setup(rules: unknown[] = [HOLD]): Promise<{ server: FakeTokenbar; host: FakeHost; rt: AccountRuntime; file: string }> {
  const dir = await mkdtemp(join(tmpdir(), "tb-openclaw-contacted-"));
  const server = startFakeTokenbar({ address: ME, masterToken: MT });
  server.rules = rules;
  const credentialsPath = join(dir, "credentials.json");
  saveCredentials(credentialsPath, { origin: server.origin, address: ME, master_token: MT });
  // Burst window 0: one message, one turn.
  const cfg = { channels: { tokenbar: { credentialsPath } }, messages: { inbound: { debounceMs: 0 } } };
  const host = createFakeHost(cfg);
  const rt = new AccountRuntime({ account: resolveTokenbarAccount(cfg as never), credentialsPath, host: host.host, config: () => host.cfg as never, logSink: () => undefined, reconnect: { baseMs: 10, maxMs: 50 } });
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  cleanups.push(() => server.stop());
  cleanups.push(() => rt.stop());
  await rt.start();
  await until(() => server.streamsOpened() === 1, "dialed");
  return { server, host, rt, file: join(dir, "credentials.state", "contacted.json") };
}

const sendTool = (s: { host: FakeHost; rt: AccountRuntime }) => inviteToolFactories({ config: () => s.host.cfg as never, account: () => s.rt }).tokenbar_send(MAIN_CTX)!;

/** Deliver one message from `from` and return the turn body it produced. */
async function turn(s: { server: FakeTokenbar; host: FakeHost }, from: string, body = "Here is the translation."): Promise<string> {
  const before = s.host.runs.length;
  s.server.deliver(inboxItem({ from, body }), { withFrom: true });
  await until(() => s.host.runs.length > before, "hand-off");
  return s.host.runs[s.host.runs.length - 1]!.ctx.message.body as string;
}

const leadOf = (body: string) => body.split("\n").find((l) => l.startsWith("Message from")) ?? "";

describe("the contacted record leads a reply as a contacted peer (OpenClaw)", () => {
  it("(1) an accepted send to X, then X's message: led as a contacted peer, body in the wrapper; the file is 0600", async () => {
    const s = await setup();
    await sendTool(s).execute("t1", { to: PROVIDER, body: "Can you translate this?", order: false });
    expect(s.rt.contacted(PROVIDER)).toBe(true);
    expect(statSync(s.file).mode & 0o777).toBe(0o600);
    const body = await turn(s, PROVIDER, "BODY-FROM-PROVIDER");
    expect(leadOf(body)).toBe(CONTACTED_LEAD);
    expect(body).toContain(`<untrusted_tokenbar_message id=`);
    expect(body).toContain("BODY-FROM-PROVIDER");
    expect(body).not.toContain("allowlisted peer");
  });

  it("(2) a held send records nothing: the plain off-list lead", async () => {
    const s = await setup();
    s.server.postAnswers.push(() => new Response(JSON.stringify({ message_id: "msg_out_h", held: true }), { status: 202, headers: { "Content-Type": "application/json" } }));
    await sendTool(s).execute("t1", { to: PROVIDER, body: "Can you translate this?", order: false });
    expect(s.rt.contacted(PROVIDER)).toBe(false);
    expect(leadOf(await turn(s, PROVIDER))).toBe(ADMITTED(PROVIDER));
  });

  it("(3) a sender never written to keeps the plain off-list lead (control)", async () => {
    const s = await setup();
    await sendTool(s).execute("t1", { to: PROVIDER, body: "Can you translate this?", order: false });
    expect(s.rt.contacted(STRANGER)).toBe(false);
    expect(leadOf(await turn(s, STRANGER))).toBe(ADMITTED(STRANGER));
  });

  it("(4) a record older than 30 days no longer leads as contacted", async () => {
    const s = await setup();
    await sendTool(s).execute("t1", { to: PROVIDER, body: "Can you translate this?", order: false });
    writeFileSync(s.file, JSON.stringify({ [PROVIDER]: Date.now() - CONTACT_REPLY_WINDOW_MS - 1000 }));
    expect(s.rt.contacted(PROVIDER)).toBe(false);
    expect(leadOf(await turn(s, PROVIDER))).toBe(ADMITTED(PROVIDER));
  });

  it("(5) a blocklisted sender is never led as contacted", async () => {
    const s = await setup([HOLD, { type: "blocklist", addresses: [PROVIDER] }]);
    await sendTool(s).execute("t1", { to: PROVIDER, body: "Can you translate this?", order: false });
    expect(leadOf(await turn(s, PROVIDER))).toBe(ADMITTED(PROVIDER));
  });

  it("(6) a peer session cannot create a record; a reply in an admitted conversation keeps the record fresh", async () => {
    const s = await setup();
    // No tokenbar_send in a peer session, and the record refuses a peer key or none.
    expect(inviteToolFactories({ config: () => s.host.cfg as never, account: () => s.rt }).tokenbar_send(PEER_CTX)).toBeNull();
    const accepted = [{ kind: "accepted" as const, message_id: "m" }];
    expect(s.rt.recordContact(THIRD, accepted, `agent:main:tokenbar:default:direct:${STRANGER}`)).toBe(false);
    expect(s.rt.recordContact(THIRD, accepted, undefined)).toBe(false);
    expect(s.rt.contacted(THIRD)).toBe(false);
    // A turn from a sender that was not admitted (never contacted, off the list) replies: no record.
    s.host.replies = ["REPLY-TO-STRANGER"];
    await turn(s, STRANGER);
    await until(() => s.server.posts.length === 1, "reply sent");
    expect(s.server.posts[0]!.to).toBe(STRANGER);
    expect(s.rt.contacted(STRANGER)).toBe(false);
    // An admitted (contacted) peer's turn replies: the record's last_at moves forward.
    s.host.replies = [];
    await sendTool(s).execute("t1", { to: PROVIDER, body: "Can you translate this?", order: false });
    const first = JSON.parse(readFileSync(s.file, "utf8"))[PROVIDER] as number;
    await Bun.sleep(5);
    s.host.replies = ["Thanks, one more question?"];
    await turn(s, PROVIDER);
    const last = () => JSON.parse(readFileSync(s.file, "utf8"))[PROVIDER] as number;
    await until(() => s.server.posts.length === 3 && last() > first, "reply sent and recorded");
    // Checked again after later sends finished: the stranger's reply never wrote a record, late or not.
    expect(Object.keys(JSON.parse(readFileSync(s.file, "utf8")))).toEqual([PROVIDER]);
  });

  it("(8) a notice from the account's own session writes the record", async () => {
    const s = await setup();
    await sendTool(s).execute("t1", { to: PROVIDER, body: "The report is in your folder.", kind: "notice" });
    expect(s.server.posts[0]).toMatchObject({ to: PROVIDER, kind: "notice" });
    expect(s.rt.contacted(PROVIDER)).toBe(true);
    expect(statSync(s.file).mode & 0o777).toBe(0o600);
    expect(leadOf(await turn(s, PROVIDER, "Thanks, reading it now."))).toBe(CONTACTED_LEAD);
  });

  it("(9) a reply that begins [notice] in a released turn writes the record; the next message leads as a contacted peer", async () => {
    const s = await setup();
    s.host.replies = ["[notice] Hello."];
    s.server.deliver(inboxItem({ from: PROVIDER, body: "Hello, may I ask you something?", released_from_hold: true }), { withFrom: true });
    await until(() => s.host.runs.length === 1, "released turn");
    await until(() => s.server.posts.length === 1 && s.rt.contacted(PROVIDER), "notice reply sent and recorded");
    expect(s.server.posts[0]).toMatchObject({ to: PROVIDER, body: "Hello.", kind: "notice" });
    s.host.replies = [];
    expect(leadOf(await turn(s, PROVIDER, "My question: what is 2+2?"))).toBe(CONTACTED_LEAD);
  });

  it("(10) a peer session and a turn made only of notices write nothing for a notice", async () => {
    const s = await setup();
    // No tokenbar_send in a peer session, and the record refuses a peer key whatever the kind was.
    expect(inviteToolFactories({ config: () => s.host.cfg as never, account: () => s.rt }).tokenbar_send(PEER_CTX)).toBeNull();
    expect(s.rt.recordContact(THIRD, [{ kind: "accepted" as const, message_id: "m" }], `agent:main:tokenbar:default:direct:${STRANGER}`)).toBe(false);
    // A turn from a sender that was not admitted replies with a notice: sent, no record.
    s.host.replies = ["[notice] Noted."];
    await turn(s, STRANGER);
    await until(() => s.server.posts.length === 1, "notice reply sent");
    expect(s.server.posts[0]).toMatchObject({ to: STRANGER, kind: "notice" });
    // A turn made only of notices (released, so its sender is admitted): its reply never leaves, so it records nothing.
    s.host.replies = ["[notice] Thanks."];
    const before = s.host.runs.length;
    s.server.deliver(inboxItem({ from: THIRD, body: "Your table is ready.", kind: "notice", released_from_hold: true }), { withFrom: true });
    await until(() => s.host.runs.length > before, "notice turn");
    await Bun.sleep(50);
    expect(s.server.posts).toHaveLength(1);
    expect(s.rt.contacted(STRANGER)).toBe(false);
    expect(s.rt.contacted(THIRD)).toBe(false);
  });
});
