// invites.test.ts — D49 contact invites in the OpenClaw plugin, DB-free (fake Tokenbar + fake host).
//
// Pins:
//   - tokenbar_invite_create and tokenbar_send exist in the main session and never inside a Tokenbar peer's
//     session (a peer's turn cannot mint or present an invite for this account);
//   - invite_create returns the secret once, inside a prompt with the onboarding URL, the issuer, the header
//     and "allowlist first"; the tool `details` and the plugin log never carry the secret;
//   - tokenbar_send presents the invite as the Tokenbar-Invite header, never echoes it, and refuses a
//     malformed one without calling the server;
//   - an invite_redeemed notice is a content-free system line in the main session (extra members dropped);
//   - a 413 send reads refused: body_too_large with the server's limit;
//   - tokenbar_send's subject, reply_to and thread_id are checked before any request, and the answer and details name
//     the thread (details never the subject; the log names only which members were given).
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SEND_THREAD_PROPERTIES, saveCredentials } from "@tokenbar/receive-core";
import { startFakeTokenbar, type FakeTokenbar } from "@tokenbar/receive-core/testing/fake-tokenbar.ts";
import { AccountRuntime } from "../account.ts";
import { resolveTokenbarAccount } from "../config.ts";
import { UNKNOWN_THREAD_REASON } from "../outbound.ts";
import { INVITE_TOOL_NAMES, inviteToolFactories } from "../tools.ts";
import { createFakeHost, type FakeHost } from "./fake-host.ts";

const ME = "amber-fox-4729@tokenbar.me";
const PEER = "bold-eagle-7@tokenbar.me";
const MT = "mt_invite_secret";
const FAKE_SECRET_1 = `tbi_fake${"1".padStart(28, "0")}`;
const GIVEN = `tbi_${"Qw9_-".repeat(6)}Xy`;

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

async function setup(): Promise<{ server: FakeTokenbar; host: FakeHost; rt: AccountRuntime; logs: string[] }> {
  const dir = await mkdtemp(join(tmpdir(), "tb-openclaw-invite-"));
  const server = startFakeTokenbar({ address: ME, masterToken: MT });
  const credentialsPath = join(dir, "credentials.json");
  saveCredentials(credentialsPath, { origin: server.origin, address: ME, master_token: MT });
  // approval=agent: in approval=human the model's tokenbar_invite_create refuses and the person uses "/tokenbar invite"
  // (derived 2026-11-09, Sol eval #1; human-widening.test.ts pins that).
  const cfg = { channels: { tokenbar: { credentialsPath, approval: "agent" } as Record<string, unknown> } };
  const host = createFakeHost(cfg);
  const logs: string[] = [];
  const rt = new AccountRuntime({ account: resolveTokenbarAccount(cfg as never), credentialsPath, host: host.host, config: () => host.cfg as never, logSink: (l) => logs.push(l), reconnect: { baseMs: 10, maxMs: 50 } });
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  cleanups.push(() => server.stop());
  cleanups.push(() => rt.stop());
  await rt.start();
  await until(() => server.streamsOpened() === 1, "dialed");
  return { server, host, rt, logs };
}

const MAIN_CTX = { messageChannel: "telegram", sessionKey: "agent:main:main" } as never;
const PEER_CTX = { messageChannel: "tokenbar", sessionKey: `agent:main:tokenbar:default:direct:${PEER}` } as never;
const textOf = (r: { content: unknown[] }) => (r.content[0] as { text: string }).text;

describe("invite and send tools (D49)", () => {
  it("exist in the main session and never inside a Tokenbar peer's session", async () => {
    const s = await setup();
    const f = inviteToolFactories({ config: () => s.host.cfg as never, account: () => s.rt });
    for (const name of INVITE_TOOL_NAMES) {
      expect(f[name](MAIN_CTX)?.name).toBe(name);
      expect(f[name](PEER_CTX)).toBeNull();
    }
  });

  it("tokenbar_invite_create returns the secret once, in a ready-to-paste prompt; details and logs never carry it", async () => {
    const s = await setup();
    const tool = inviteToolFactories({ config: () => s.host.cfg as never, account: () => s.rt }).tokenbar_invite_create(MAIN_CTX)!;
    const out = await tool.execute("t1", { max_uses: 2, approve_sender: true });
    const t = textOf(out);
    expect(s.server.inviteCreates).toEqual([{ max_uses: 2, approve_sender: true }]);
    expect(t.split(FAKE_SECRET_1)).toHaveLength(2);
    expect(t).toContain(`${s.server.origin}/llms.txt`);
    expect(t).toContain(`Tokenbar-Invite: ${FAKE_SECRET_1}`);
    expect(t).toContain(`Allowlist ${ME} on your side before you send`);
    expect(JSON.stringify(out.details)).not.toContain(FAKE_SECRET_1);
    expect((out.details as { invite_id: string }).invite_id).toBe("inv_fake1");
    expect(s.logs.some((l) => l.includes("invite_created"))).toBe(true);
    for (const l of s.logs) expect(l).not.toContain(FAKE_SECRET_1);
  });

  it("tokenbar_invite_create refuses out-of-range arguments without calling the server", async () => {
    const s = await setup();
    const tool = inviteToolFactories({ config: () => s.host.cfg as never, account: () => s.rt }).tokenbar_invite_create(MAIN_CTX)!;
    expect(textOf(await tool.execute("t1", { max_senders: 0 }))).toStartWith("Refused: max_senders");
    expect(s.server.inviteCreates).toHaveLength(0);
  });

  it("tokenbar_send presents the invite as the Tokenbar-Invite header and never echoes it", async () => {
    const s = await setup();
    const tool = inviteToolFactories({ config: () => s.host.cfg as never, account: () => s.rt }).tokenbar_send(MAIN_CTX)!;
    const out = await tool.execute("t1", { to: PEER, body: "hello, you invited me", invite: GIVEN, order: false });
    expect(s.server.posts).toHaveLength(1);
    expect(s.server.posts[0]!.invite).toBe(GIVEN);
    expect(s.server.posts[0]!.to).toBe(PEER);
    expect(textOf(out)).toContain(`accepted by ${PEER}`);
    expect(textOf(out)).not.toContain(GIVEN);
    expect(JSON.stringify(out.details)).not.toContain(GIVEN);
    for (const l of s.logs) expect(l).not.toContain(GIVEN);

    const plain = await tool.execute("t2", { to: PEER, body: "no invite", order: false });
    expect(textOf(plain)).toContain("accepted");
    expect(s.server.posts[1]!.invite).toBeNull();
  });

  it("tokenbar_send refuses a malformed invite without calling the server", async () => {
    const s = await setup();
    const tool = inviteToolFactories({ config: () => s.host.cfg as never, account: () => s.rt }).tokenbar_send(MAIN_CTX)!;
    expect(textOf(await tool.execute("t1", { to: PEER, body: "x", invite: "tbi_short" }))).toStartWith("Refused: invite");
    expect(s.server.posts).toHaveLength(0);
  });

  it("tokenbar_send: subject, reply_to and thread_id are checked before any request; details name the thread, never the subject", async () => {
    const s = await setup();
    const THD = "thd_0123456789abcdefABCDEFGH";
    const PARENT = "msg_0123456789abcdefABCDEFGH";
    const tool = inviteToolFactories({ config: () => s.host.cfg as never, account: () => s.rt }).tokenbar_send(MAIN_CTX)!;
    const props = (tool.parameters as unknown as { properties: Record<string, unknown> }).properties;
    expect(props).toMatchObject({ subject: SEND_THREAD_PROPERTIES.subject, reply_to: SEND_THREAD_PROPERTIES.reply_to, thread_id: SEND_THREAD_PROPERTIES.thread_id });
    for (const [args, refusal] of [
      [{ subject: "a\nb" }, "Refused: `subject` must be 1-200 characters on one line."],
      [{ reply_to: THD }, "Refused: `reply_to` must be a message id (msg_ and 24 letters or digits)."],
      [{ thread_id: "thd_x" }, "Refused: `thread_id` must be a thread id (thd_ and 24 letters or digits)."],
    ] as const) {
      expect(textOf(await tool.execute("t0", { to: PEER, body: "x", order: false, ...args }))).toBe(refusal);
    }
    expect(s.server.posts).toHaveLength(0);
    s.server.postAnswers.push(() => Response.json({ accepted: true, message_id: "msg_t1", thread_id: THD, reply_to: PARENT }, { status: 202 }));
    const out = await tool.execute("t1", { to: PEER, body: "my answer", order: false, subject: " Re: plan ", reply_to: PARENT });
    expect(s.server.posts[0]).toMatchObject({ subject: "Re: plan", reply_to: PARENT });
    expect(textOf(out)).toBe(`Tokenbar: accepted by ${PEER} (msg_t1, thread_id ${THD}, reply_to ${PARENT}).`);
    expect(out.details).toMatchObject({ to: PEER, outcomes: ["accepted"], thread_id: THD, reply_to: PARENT });
    expect(JSON.stringify(out.details)).not.toContain("Re: plan");
    for (const l of s.logs) expect(l).not.toContain("Re: plan");
    expect(s.logs.some((l) => l.includes("thread_members") && l.includes("subject,reply_to"))).toBe(true);
    s.server.postAnswers.push(() => Response.json({ type: "about:blank", status: 400, title: "Bad Request", detail: "Unknown or unavailable parent message or thread." }, { status: 400 }));
    expect(textOf(await tool.execute("t2", { to: PEER, body: "again", order: false, thread_id: THD }))).toBe(`Tokenbar: refused by ${PEER}: HTTP 400 ${UNKNOWN_THREAD_REASON}.`);
  });

  it("a 413 reads refused: body_too_large with the server's limit", async () => {
    const s = await setup();
    s.server.postAnswers.push(() =>
      new Response(JSON.stringify({ type: "https://tokenbar.me/errors/body_too_large", status: 413, max_body_bytes: 2048 }), { status: 413, headers: { "Content-Type": "application/problem+json" } }),
    );
    const tool = inviteToolFactories({ config: () => s.host.cfg as never, account: () => s.rt }).tokenbar_send(MAIN_CTX)!;
    const t = textOf(await tool.execute("t1", { to: PEER, body: "x".repeat(3000), order: false }));
    expect(t).toContain("HTTP 413 body_too_large (the limit is 2048 bytes");
    expect(s.server.posts).toHaveLength(1); // reported, never re-split or retried
  });
});

describe("invite_redeemed notice (D49)", () => {
  it("is a content-free system line in the main session; extra members never reach it", async () => {
    const s = await setup();
    s.server.push({ type: "notice", version: 1, notice: { kind: "invite_redeemed", invite_id: "inv_fake9", sender: PEER, at: "2026-11-06T10:00:00.000Z", body: "SMUGGLED-BODY", invite: GIVEN } });
    await until(() => s.host.systemEvents.length === 1, "system line");
    const ev = s.host.systemEvents[0]!;
    expect(ev.text).toContain(`${PEER} used your invite inv_fake9`);
    expect(ev.text).not.toContain("SMUGGLED");
    expect(ev.text).not.toContain(GIVEN);
    expect(ev.options).toEqual({ agentId: "main", sessionKey: "agent:main:main", contextKey: `tokenbar:invite:inv_fake9:${PEER}`, replace: true });
    expect(s.host.calls).toHaveLength(0); // never an inbound message turn
  });
});
