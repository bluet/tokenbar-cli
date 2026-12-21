// receive.test.ts — the OpenClaw plugin's receive path, DB-free: a real loopback Tokenbar fake (HTTP + WS,
// packages/receive-core/testing) and a fake of the documented OpenClaw inbound API (fake-host.ts).
//
// Pins (connector.md frozen behaviors 3–9, D46 rung 1, D45 §11):
//   - each message frame is handed to OpenClaw's inbound pipeline as a DM from the sender address, with
//     the body in the untrusted wrapper, no command path, and its own per-peer session;
//   - persist before ACK, and the ACK only after OpenClaw recorded the turn (afterRecord);
//   - a redelivered id is ACKed again but handed off once;
//   - a refused hand-off is still ACKed (durable admission is the boundary) and retried after `drained`;
//     a slow one is ACKed at the timeout and never handed off twice; OpenClaw's own drop is final;
//   - a gap is durable before gap_ack and stays visible; a foreign-recipient envelope is never admitted;
//   - the largest legal message (64 KiB of control characters, ~384 KiB serialized) is stored, handed off and
//     ACKed, and the stream keeps receiving (an envelope over the cap would stop it for good);
//   - replies become POST /messages to the peer with an idempotency key; logs carry no body or secret.
import { afterEach, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveCredentials, stateDirFor, type StreamSocket } from "@tokenbar/receive-core";
import { FakeSocket, MAX_LOCAL_PART_SENDER, inboxItem, largestLegalMessage, messageFrame, startFakeTokenbar, type FakeTokenbar } from "@tokenbar/receive-core/testing/fake-tokenbar.ts";
import { AccountRuntime } from "../account.ts";
import { resolveTokenbarAccount } from "../config.ts";
import { PEER_REPLY_LINE } from "../text.ts";
import { createFakeHost, type FakeHost } from "./fake-host.ts";

const ME = "amber-fox-4729@tokenbar.me";
const PEER = "bold-eagle-7@tokenbar.me";
const MT = "mt_super_secret_master_token_value";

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
  readonly lines: string[];
  readonly stateDir: string;
}

async function setup(o: { rules?: unknown[]; handOffTimeoutMs?: number; dial?: (url: string, headers: Record<string, string>) => Promise<StreamSocket> } = {}): Promise<Setup> {
  const dir = await mkdtemp(join(tmpdir(), "tb-openclaw-recv-"));
  const server = startFakeTokenbar({ address: ME, masterToken: MT });
  server.rules = o.rules ?? [{ type: "allowlist", addresses: [PEER], on_miss: "hold" }];
  const credentialsPath = join(dir, "credentials.json");
  saveCredentials(credentialsPath, { origin: server.origin, address: ME, master_token: MT });
  const cfg = { channels: { tokenbar: { credentialsPath } } };
  const host = createFakeHost(cfg);
  const lines: string[] = [];
  const rt = new AccountRuntime({
    account: resolveTokenbarAccount(cfg as never),
    credentialsPath,
    host: host.host,
    config: () => host.cfg as never,
    logSink: (l) => lines.push(l),
    reconnect: { baseMs: 10, maxMs: 50 },
    handOffTimeoutMs: o.handOffTimeoutMs,
    dial: o.dial,
  });
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  cleanups.push(() => server.stop());
  cleanups.push(() => rt.stop());
  await rt.start();
  return { server, host, rt, lines, stateDir: stateDirFor(credentialsPath) };
}

describe("OpenClaw receive path", () => {
  it("hands a message to OpenClaw's inbound pipeline as a DM from the sender, then ACKs", async () => {
    const s = await setup();
    await until(() => s.server.streamsOpened() === 1, "stream dialed");
    expect(s.server.dials[0]!.authorization).toBe(`Bearer ${s.server.jwts[0]}`);
    expect(s.server.dials[0]!.url).toContain("/messages/stream?version=2");
    const item = inboxItem({ from: PEER, body: "Can you summarize the meeting?" });
    s.server.deliver(item);
    await until(() => s.server.acks().includes(item.id), "ack");

    expect(s.host.runs).toHaveLength(1);
    const run = s.host.runs[0]!;
    expect(run.accepted).toBe(true);
    // The DM: sender address, direct conversation, per-peer session.
    expect(run.ctx.channel).toBe("tokenbar");
    expect(run.ctx.from).toBe(`tokenbar:${PEER}`);
    expect(run.ctx.sender.id).toBe(PEER);
    expect(run.ctx.conversation).toMatchObject({ kind: "direct", id: PEER });
    expect(run.ctx.reply.to).toBe(PEER);
    expect(s.host.routes[0]).toMatchObject({ channel: "tokenbar", accountId: "default", peer: { kind: "direct", id: PEER }, dmScope: "per-account-channel-peer" });
    expect(run.plan.route.sessionKey).toBe(`agent:main:tokenbar:default:direct:${PEER}`);
    // The body: allowlisted lead, delimited untrusted block, the never-run-code line.
    const body = run.ctx.message.body as string;
    expect(body.startsWith(`Message from allowlisted peer ${PEER}:\n<untrusted_tokenbar_message id="${item.id}" from="${PEER}"`)).toBe(true);
    expect(body).toContain("\nCan you summarize the meeting?\n</untrusted_tokenbar_message>\n");
    expect(body.endsWith(PEER_REPLY_LINE)).toBe(true);
    // No command path from peer text.
    expect(run.ctx.message.commandBody).toBe("");
    expect(run.input.textForCommands).toBe("");
    expect(run.ctx.access).toEqual({ commands: { authorized: false } });
    expect(run.ctx.channelIngress).toBe("unsupported");
    // Bot-loop protection keyed by the (peer, self) pair.
    expect(run.plan.botLoopProtection).toMatchObject({ scopeId: "default", conversationId: PEER, senderId: PEER, receiverId: ME, eventId: item.id, defaultEnabled: true });
  });

  it("takes the sender from the frame's `from`: no GET /messages read, no unresolved-sender line (steering 2026-11-06)", async () => {
    const s = await setup();
    await until(() => s.server.streamsOpened() === 1, "stream dialed");
    const item = inboxItem({ from: PEER, body: "attributed by the frame" });
    // Only the frame knows the sender: the fake inbox has no row a resolving read could find.
    s.server.push(messageFrame(item, { withFrom: true }));
    await until(() => s.server.acks().includes(item.id), "ack");
    expect(s.server.inboxReads).toBe(0);
    expect(s.host.runs).toHaveLength(1);
    expect(s.host.runs[0]!.ctx.sender.id).toBe(PEER);
    expect(s.host.runs[0]!.ctx.message.body as string).toContain("attributed by the frame");
    expect(s.lines.join("\n")).not.toContain("sender_unresolved");
  });

  it("falls back to one GET /messages read when the frame has no `from` (an older server)", async () => {
    const s = await setup();
    await until(() => s.server.streamsOpened() === 1, "stream dialed");
    const item = inboxItem({ from: PEER, body: "attributed by the read" });
    s.server.deliver(item);
    await until(() => s.server.acks().includes(item.id), "ack");
    expect(s.server.inboxReads).toBe(1);
    expect(s.host.runs[0]!.ctx.sender.id).toBe(PEER);
  });

  it("persists before the ACK and sends the ACK only after OpenClaw recorded the turn", async () => {
    let sock: CheckingSocket | null = null;
    let s!: Setup;
    const checks: Array<{ id: string; durable: boolean; accepted: boolean }> = [];
    class CheckingSocket extends FakeSocket {
      override send(text: string): void {
        const f = JSON.parse(text);
        if (f.type === "ack") {
          const durable = readFileSync(join(s.stateDir, "inbox.jsonl"), "utf8").includes(`"id":"${f.message_id}"`);
          // The recorded turn that carries this message (with burst merge, one turn carries the whole burst).
          const accepted = s.host.runs.some((r) => r.accepted && (r.raw.id === f.message_id || String(r.ctx.message.body).includes(`id="${f.message_id}"`)));
          checks.push({ id: f.message_id, durable, accepted });
        }
        super.send(text);
      }
    }
    s = await setup({
      dial: async () => {
        sock = new CheckingSocket();
        return sock;
      },
    });
    await until(() => sock !== null, "dialed");
    const items = [inboxItem({ from: PEER }), inboxItem({ from: PEER }), inboxItem({ from: PEER })];
    for (const it of items) s.server.inbox.set(it.id, it);
    for (const it of items) sock!.frame(messageFrame(it));
    await until(() => checks.length === 3, "three acks");
    expect(checks.map((c) => c.id)).toEqual(items.map((i) => i.id)); // contiguous, in order
    expect(checks.every((c) => c.durable && c.accepted)).toBe(true);
  });

  it("ACKs a redelivered id again but hands it off once", async () => {
    const s = await setup();
    await until(() => s.server.streamsOpened() === 1, "dialed");
    const item = inboxItem({ from: PEER });
    s.server.deliver(item);
    await until(() => s.server.acks(1).includes(item.id), "first ack");
    s.server.closeStream(4000, "replaced");
    await until(() => s.server.streamsOpened() === 2, "reconnected");
    await Bun.sleep(30);
    s.server.push(messageFrame(item)); // server replay after an ACK it did not see
    await until(() => s.server.acks(2).includes(item.id), "second ack");
    expect(s.host.calls).toHaveLength(1);
    expect(s.host.runs).toHaveLength(1);
  });

  it("ACKs a hand-off OpenClaw refused and hands it off again after the next drained, once", async () => {
    const s = await setup();
    await until(() => s.server.streamsOpened() === 1, "dialed");
    s.host.throwNext = 1;
    const item = inboxItem({ from: PEER });
    s.server.deliver(item);
    await until(() => s.server.acks().includes(item.id), "ack despite refusal");
    expect(s.host.runs).toHaveLength(0);
    expect(s.lines.some((l) => l.includes('"push_failed"'))).toBe(true);
    s.server.push({ type: "drained", version: 1 });
    await until(() => s.host.runs.length === 1 && s.host.runs[0]!.accepted, "retried at drained");
    s.server.push({ type: "drained", version: 1 });
    await Bun.sleep(50);
    expect(s.host.runs).toHaveLength(1);
    expect(s.host.calls).toHaveLength(2);
  });

  it("ACKs at the hand-off timeout and never hands the same message off twice", async () => {
    const s = await setup({ handOffTimeoutMs: 80 });
    await until(() => s.server.streamsOpened() === 1, "dialed");
    s.host.mode = "hang";
    const item = inboxItem({ from: PEER });
    s.server.deliver(item);
    await until(() => s.server.acks().includes(item.id), "ack at timeout");
    // With burst merge the ACK can go out at the timeout before the burst window closed; the hand-off follows.
    await until(() => s.host.runs.length === 1, "handed off");
    expect(s.host.runs[0]!.accepted).toBe(false);
    expect(s.lines.some((l) => l.includes('"push_timeout"'))).toBe(true);
    s.server.push({ type: "drained", version: 1 }); // in flight: not handed off again
    await Bun.sleep(50);
    expect(s.host.calls).toHaveLength(1);
    s.host.mode = "accept";
    s.host.releaseHung();
    await until(() => s.host.runs[0]!.accepted, "late acceptance");
    await Bun.sleep(20);
    s.server.push({ type: "drained", version: 1 }); // notified now: nothing to retry
    await Bun.sleep(50);
    expect(s.host.calls).toHaveLength(1);
  });

  it("treats OpenClaw's own drop as final (no retry storm)", async () => {
    const s = await setup();
    await until(() => s.server.streamsOpened() === 1, "dialed");
    s.host.mode = "drop";
    const item = inboxItem({ from: PEER });
    s.server.deliver(item);
    await until(() => s.server.acks().includes(item.id), "ack");
    s.server.push({ type: "drained", version: 1 });
    await Bun.sleep(50);
    expect(s.host.calls).toHaveLength(1);
    expect(s.lines.some((l) => l.includes('"handed_off"') && l.includes('"declined"'))).toBe(true);
  });

  it("records a gap durably before gap_ack and keeps it visible as latest_gap", async () => {
    let sock: FakeSocket | null = null;
    let s!: Setup;
    const atAck: boolean[] = [];
    class GapSocket extends FakeSocket {
      override send(text: string): void {
        if (JSON.parse(text).type === "gap_ack") atAck.push(readFileSync(join(s.stateDir, "inbox.jsonl"), "utf8").includes('"t":"gap","gap_id":"gap_1"'));
        super.send(text);
      }
    }
    s = await setup({
      dial: async () => {
        sock = new GapSocket();
        return sock;
      },
    });
    await until(() => sock !== null, "dialed");
    sock!.frame({ type: "gap", version: 1, gap_id: "gap_1", expired_count: 3, expired_before: "2026-11-01T00:00:00Z" });
    await until(() => atAck.length === 1, "gap_ack");
    expect(atAck[0]).toBe(true);
    expect(s.rt.status().latestGap).toEqual({ gap_id: "gap_1", expired_count: 3, expired_before: "2026-11-01T00:00:00Z" });
    // Surfaced to the agent as a content-free system line (D45: an operator-visible loss).
    await until(() => s.host.systemEvents.length === 1, "gap system line");
    expect(s.host.systemEvents[0]!.text).toContain("3 direct message(s) expired unread");
  });

  it("refuses an envelope addressed to another account: no admission, no ACK, the stream stops", async () => {
    const s = await setup();
    await until(() => s.server.streamsOpened() === 1, "dialed");
    const item = inboxItem({ from: PEER });
    s.server.push({ type: "message", version: 1, message: { ...(messageFrame(item).message as object), recipient: "someone-else-1@tokenbar.me" } });
    await until(() => s.rt.status().stream.startsWith("failed"), "fail closed");
    expect(s.server.acks()).toHaveLength(0);
    expect(s.host.calls).toHaveLength(0);
  });

  it("stores, hands off and ACKs the largest legal message, and keeps receiving", async () => {
    const s = await setup({ rules: [{ type: "allowlist", addresses: [PEER, MAX_LOCAL_PART_SENDER], on_miss: "hold" }] });
    await until(() => s.server.streamsOpened() === 1, "dialed");
    const big = largestLegalMessage();
    s.server.push(messageFrame(big, { withFrom: true }));
    await until(() => s.server.acks().includes(big.id) || s.rt.status().stream.startsWith("failed"), "ack or fail");
    expect(s.rt.status().stream).not.toStartWith("failed");
    expect(s.server.acks()).toEqual([big.id]);
    expect(readFileSync(join(s.stateDir, "inbox.jsonl"), "utf8")).toContain(`"id":"${big.id}"`);
    expect(s.host.runs).toHaveLength(1);
    expect(s.host.runs[0]!.ctx.sender.id).toBe(MAX_LOCAL_PART_SENDER);
    const next = inboxItem({ from: PEER });
    s.server.deliver(next, { withFrom: true });
    await until(() => s.server.acks().includes(next.id), "next ack");
    expect(s.server.connections()).toBe(1);
  });

  it("ignores unknown frame types and keeps receiving", async () => {
    const s = await setup();
    await until(() => s.server.streamsOpened() === 1, "dialed");
    s.server.push({ type: "future_frame", version: 1, anything: true });
    s.server.push({ type: "notice", version: 1, notice: { kind: "future_kind", x: 1 } });
    const item = inboxItem({ from: PEER });
    s.server.deliver(item);
    await until(() => s.server.acks().includes(item.id), "ack");
    expect(s.host.runs).toHaveLength(1);
  });

  it("labels a sender off the allowlist and a message released from hold", async () => {
    const s = await setup({ rules: [] });
    await until(() => s.server.streamsOpened() === 1, "dialed");
    const open = inboxItem({ from: PEER });
    s.server.deliver(open);
    await until(() => s.host.runs.length === 1, "first");
    expect(s.host.runs[0]!.ctx.message.body.split("\n")[0]).toBe(`Message from ${PEER} (not on your allowlist; this account accepts direct messages from any sender):`);
    const released = inboxItem({ from: PEER, released_from_hold: true });
    s.server.deliver(released);
    await until(() => s.host.runs.length === 2, "second");
    const body = s.host.runs[1]!.ctx.message.body as string;
    expect(body.split("\n")[0]).toBe(`Released from hold (approved by this account). Message from ${PEER}:`);
    expect(body).toContain('released_from_hold="true"');
  });

  it("sends the agent's reply to the peer with POST /messages and an idempotency key; logs hold no body or secret", async () => {
    const s = await setup();
    await until(() => s.server.streamsOpened() === 1, "dialed");
    s.host.replies = ["Here is the summary: three decisions."];
    const item = inboxItem({ from: PEER, body: "PRIVATE-BODY-TEXT please summarize" });
    s.server.deliver(item);
    await until(() => s.server.posts.length === 1, "reply posted");
    const post = s.server.posts[0]!;
    expect(post).toMatchObject({ to: PEER, body: "Here is the summary: three decisions.", format: "markdown" });
    expect(post.idempotencyKey).toStartWith(`openclaw:reply:${item.id}:0:`);
    expect(post.authorization).toBe(`Bearer ${s.server.jwts[s.server.jwts.length - 1]}`);
    await until(() => s.host.runs[0]!.deliveries.length === 1, "delivery result");
    expect(s.host.runs[0]!.deliveries[0]).toEqual({ messageIds: ["msg_out_1"], visibleReplySent: true });
    const log = s.lines.join("\n");
    expect(log).not.toContain("PRIVATE-BODY-TEXT");
    expect(log).not.toContain("three decisions");
    expect(log).not.toContain(MT);
    for (const j of s.server.jwts) expect(log).not.toContain(j);
  });

  it("reports a refused reply to OpenClaw as a failed delivery", async () => {
    const s = await setup();
    await until(() => s.server.streamsOpened() === 1, "dialed");
    s.host.replies = ["hello"];
    s.server.postAnswers.push(() => Response.json({ type: "forbidden", reason: "not_on_allowlist" }, { status: 403 }));
    s.server.deliver(inboxItem({ from: PEER }));
    await until(() => (s.host.runs[0]?.deliveryErrors.length ?? 0) === 1, "delivery error");
    expect(s.host.runs[0]!.deliveryErrors[0]).toContain("refused by");
    expect(s.host.runs[0]!.deliveryErrors[0]).toContain("not_on_allowlist");
  });

  it("GA v0.5.0: surfaces one deduplicated approval=human held reminder on drained/sync_state and never spams reconnects", async () => {
    const s = await setup();
    await until(() => s.server.streamsOpened() === 1, "dialed");
    s.server.push({ type: "drained", version: 2, held_count: 2, held_pending_seq: 9, webhook_status: "none" });
    await until(() => s.host.systemEvents.some((e) => e.options?.contextKey === "tokenbar:held_reconcile"), "reconcile line");
    const first = s.host.systemEvents.filter((e) => e.options?.contextKey === "tokenbar:held_reconcile");
    expect(first).toHaveLength(1);
    expect(first[0]!.text).toContain("2 held message(s) awaiting approval");
    expect(first[0]!.text).toContain("/tokenbar held");
    // Reconnect with same held_pending_seq=9 must NOT emit a duplicate reminder!
    s.server.push({ type: "drained", version: 2, held_count: 2, held_pending_seq: 9, webhook_status: "none" });
    s.server.push({ type: "notice", version: 2, notice: { kind: "sync_state", held_count: 2, held_pending_seq: 9, webhook_status: "none" } });
    await Bun.sleep(50);
    expect(s.host.systemEvents.filter((e) => e.options?.contextKey === "tokenbar:held_reconcile")).toHaveLength(1);
    // Advancing held_pending_seq to 10 emits ONE more reminder.
    s.server.push({ type: "notice", version: 2, notice: { kind: "sync_state", held_count: 3, held_pending_seq: 10, webhook_status: "disabled" } });
    await until(() => s.host.systemEvents.filter((e) => e.options?.contextKey === "tokenbar:held_reconcile").length === 2, "second reconcile line");
    expect(s.host.systemEvents.filter((e) => e.options?.contextKey === "tokenbar:held_reconcile")[1]!.text).toContain("Webhook delivery is disabled");
  });
});
