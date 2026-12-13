// burst.test.ts — burst merge in the OpenClaw plugin, DB-free: a real loopback Tokenbar fake and the fake host.
//
// Pins (steering "Burst merge (engineering notes, 2026-11-06)"):
//   - the window comes from the host's own config, like OpenClaw's inbound debouncer: messages.inbound.byChannel.tokenbar,
//     else messages.inbound.debounceMs, else the plugin default 1500 ms; 0 turns grouping off;
//   - several messages from one sender inside the window are ONE inbound.run (one turn, so OpenClaw's bot-pair loop
//     guard counts one event): the text lists each message with its own id, timestamp and untrusted wrapper, in order;
//     message id, reply target, threading and the loop guard's eventId follow the last message;
//   - every message is ACKed only after the group was recorded, and never later than the hand-off timeout;
//   - a notice-only group is a notice turn (room_event, replies dropped); a mixed group is an ordinary turn that marks
//     each notice and sends its reply;
//   - a group OpenClaw declines keeps every message for tokenbar_paused_read, with one line counting them all.
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveCredentials } from "@tokenbar/receive-core";
import { inboxItem, startFakeTokenbar, type FakeInboxItem, type FakeTokenbar } from "@tokenbar/receive-core/testing/fake-tokenbar.ts";
import { AccountRuntime } from "../account.ts";
import { DEFAULT_BURST_WINDOW_MS, burstWindowMs, resolveTokenbarAccount } from "../config.ts";
import { BURST_MIXED_NOTICE_LINE, BURST_NOTICES_LINE, PEER_REPLY_LINE } from "../text.ts";
import { createFakeHost, type FakeHost } from "./fake-host.ts";

const ME = "amber-fox-4729@tokenbar.me";
const PEER = "bold-eagle-7@tokenbar.me";
const PEER2 = "calm-otter-12@tokenbar.me";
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
}

async function setup(messages: Record<string, unknown> | undefined, o: { handOffTimeoutMs?: number } = {}): Promise<Setup> {
  const dir = await mkdtemp(join(tmpdir(), "tb-openclaw-burst-"));
  const server = startFakeTokenbar({ address: ME, masterToken: MT });
  server.rules = [{ type: "allowlist", addresses: [PEER, PEER2], on_miss: "hold" }];
  const credentialsPath = join(dir, "credentials.json");
  saveCredentials(credentialsPath, { origin: server.origin, address: ME, master_token: MT });
  const cfg = { channels: { tokenbar: { credentialsPath } }, ...(messages !== undefined ? { messages } : {}) };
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
  });
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  cleanups.push(() => server.stop());
  cleanups.push(() => rt.stop());
  await rt.start();
  await until(() => server.streamsOpened() === 1, "stream dialed");
  return { server, host, rt, lines };
}

let n = 0;
function item(body: string, over: Partial<FakeInboxItem> = {}): FakeInboxItem {
  n += 1;
  return inboxItem({ from: PEER, body, posted_at: new Date(Date.UTC(2026, 10, 6, 10, 0, n)).toISOString(), ...over });
}

describe("burst window from the OpenClaw config", () => {
  it("reads messages.inbound.byChannel.tokenbar, else messages.inbound.debounceMs, else 1500 ms", () => {
    expect(DEFAULT_BURST_WINDOW_MS).toBe(1500);
    expect(burstWindowMs(undefined)).toBe(1500);
    expect(burstWindowMs({} as never)).toBe(1500);
    expect(burstWindowMs({ messages: { inbound: { debounceMs: 2000 } } } as never)).toBe(2000);
    expect(burstWindowMs({ messages: { inbound: { debounceMs: 2000, byChannel: { tokenbar: 700, slack: 1500 } } } } as never)).toBe(700);
    expect(burstWindowMs({ messages: { inbound: { debounceMs: 2000, byChannel: { slack: 1500 } } } } as never)).toBe(2000);
    // 0 disables, at either level; byChannel wins over debounceMs.
    expect(burstWindowMs({ messages: { inbound: { debounceMs: 2000, byChannel: { tokenbar: 0 } } } } as never)).toBe(0);
    expect(burstWindowMs({ messages: { inbound: { debounceMs: 0 } } } as never)).toBe(0);
    // OpenClaw's own coercion (resolveInboundDebounceMs): finite numbers only, floored, at least 0.
    expect(burstWindowMs({ messages: { inbound: { byChannel: { tokenbar: "900" }, debounceMs: 1200.9 } } } as never)).toBe(1200);
    expect(burstWindowMs({ messages: { inbound: { byChannel: { tokenbar: -5 } } } } as never)).toBe(0);
    expect(burstWindowMs({ messages: { inbound: { byChannel: { tokenbar: Number.NaN } } } } as never)).toBe(1500);
  });
});

describe("OpenClaw burst merge", () => {
  it("hands a burst from one sender to OpenClaw as one turn, each message in its own wrapper, then ACKs every one", async () => {
    const s = await setup({ inbound: { byChannel: { tokenbar: 80 } } });
    const items = [item("first question"), item("second thought"), item("third: are you there?")];
    for (const it of items) s.server.deliver(it, { withFrom: true });
    await until(() => items.every((it) => s.server.acks().includes(it.id)), "acks");
    expect(s.host.runs).toHaveLength(1);
    expect(s.host.calls).toHaveLength(1);
    const run = s.host.runs[0]!;
    expect(run.accepted).toBe(true);
    const body = run.ctx.message.body as string;
    expect(body.startsWith(`3 messages from allowlisted peer ${PEER} arrived together, oldest first; one reply covers them all:\n`)).toBe(true);
    // Each message: its own wrapper with its own id and timestamp, in arrival order.
    let at = 0;
    for (const it of items) {
      const open = `<untrusted_tokenbar_message id="${it.id}" from="${PEER}" posted_at="${it.posted_at}" format="markdown">\n${it.body}\n</untrusted_tokenbar_message>`;
      const idx = body.indexOf(open);
      expect(idx).toBeGreaterThan(at);
      at = idx;
    }
    expect(body.endsWith(`\n${PEER_REPLY_LINE}`)).toBe(true);
    expect(run.ctx.message.inboundEventKind).toBeUndefined();
    // Message id, timestamp, reply target and the loop guard's event follow the last message.
    const last = items[2]!;
    expect(run.raw).toEqual({ id: last.id, posted_at: last.posted_at });
    expect(run.ctx.messageId).toBe(last.id);
    expect(run.ctx.timestamp).toBe(Date.parse(last.posted_at));
    expect(run.ctx.reply.to).toBe(PEER);
    expect(run.plan.botLoopProtection).toMatchObject({ conversationId: PEER, senderId: PEER, receiverId: ME, eventId: last.id });
    // The ACKs went out after the turn was recorded, in arrival order.
    expect(s.server.acks()).toEqual(items.map((it) => it.id));
    expect(s.lines.some((l) => l.includes('"handed_off"') && l.includes(items[0]!.id) && l.includes(last.id))).toBe(true);
    // Bodies are never logged.
    expect(s.lines.join("\n")).not.toContain("second thought");
  });

  it("falls back to messages.inbound.debounceMs when no byChannel.tokenbar is set", async () => {
    const s = await setup({ inbound: { debounceMs: 80 } });
    const items = [item("a"), item("b")];
    for (const it of items) s.server.deliver(it, { withFrom: true });
    await until(() => items.every((it) => s.server.acks().includes(it.id)), "acks");
    expect(s.host.runs).toHaveLength(1);
  });

  it("byChannel.tokenbar 0 turns grouping off, even with debounceMs set: one turn per message", async () => {
    const s = await setup({ inbound: { debounceMs: 2000, byChannel: { tokenbar: 0 } } });
    const items = [item("a"), item("b")];
    for (const it of items) s.server.deliver(it, { withFrom: true });
    await until(() => items.every((it) => s.server.acks().includes(it.id)), "acks");
    expect(s.host.runs).toHaveLength(2);
    expect((s.host.runs[0]!.ctx.message.body as string).startsWith(`Message from allowlisted peer ${PEER}:`)).toBe(true);
  });

  it("a single message inside the window stays the single-message turn", async () => {
    const s = await setup({ inbound: { byChannel: { tokenbar: 40 } } });
    const one = item("just one");
    s.server.deliver(one, { withFrom: true });
    await until(() => s.server.acks().includes(one.id), "ack");
    expect(s.host.runs).toHaveLength(1);
    expect((s.host.runs[0]!.ctx.message.body as string).startsWith(`Message from allowlisted peer ${PEER}:\n<untrusted_tokenbar_message id="${one.id}"`)).toBe(true);
  });

  it("two senders interleaved get one turn each, in their own sessions", async () => {
    const s = await setup({ inbound: { byChannel: { tokenbar: 80 } } });
    const items = [item("a1"), item("b1", { from: PEER2 }), item("a2"), item("b2", { from: PEER2 })];
    for (const it of items) s.server.deliver(it, { withFrom: true });
    await until(() => items.every((it) => s.server.acks().includes(it.id)), "acks");
    expect(s.host.runs).toHaveLength(2);
    const byPeer = new Map(s.host.runs.map((r) => [r.ctx.sender.id as string, r.ctx.message.body as string]));
    expect(byPeer.get(PEER)).toContain(items[0]!.id);
    expect(byPeer.get(PEER)).toContain(items[2]!.id);
    expect(byPeer.get(PEER)).not.toContain(items[1]!.id);
    expect(byPeer.get(PEER2)).toContain(items[3]!.id);
    expect(s.server.acks()).toEqual(items.map((it) => it.id));
  });

  it("deliver-before-ACK: the ACKs never wait past the hand-off timeout, and the group is handed off once", async () => {
    const s = await setup({ inbound: { byChannel: { tokenbar: 50 } } }, { handOffTimeoutMs: 300 });
    s.host.mode = "hang";
    const items = [item("one"), item("two")];
    const sentAt = Date.now();
    for (const it of items) s.server.deliver(it, { withFrom: true });
    await until(() => items.every((it) => s.server.acks().includes(it.id)), "acks at the timeout");
    expect(Date.now() - sentAt).toBeLessThan(300 + 400);
    expect(s.host.runs).toHaveLength(1);
    expect(s.host.runs[0]!.accepted).toBe(false);
    s.host.releaseHung();
    await until(() => s.host.runs[0]!.accepted, "late acceptance");
    await Bun.sleep(100);
    expect(s.host.calls).toHaveLength(1);
  });

  it("a group of notices only is a notice turn: room_event, the notices line, and every reply to that peer is dropped", async () => {
    const s = await setup({ inbound: { byChannel: { tokenbar: 80 } } });
    s.host.replies = ["You're welcome! Anything else?"];
    const items = [item("Thanks!", { kind: "notice" }), item("All done, closing.", { kind: "notice" })];
    for (const it of items) s.server.deliver(it, { withFrom: true });
    await until(() => items.every((it) => s.server.acks().includes(it.id)), "acks");
    await until(() => s.host.runs[0]?.deliveries.length === 1, "delivery attempted");
    const run = s.host.runs[0]!;
    expect(s.host.runs).toHaveLength(1);
    expect(run.ctx.message.inboundEventKind).toBe("room_event");
    const body = run.ctx.message.body as string;
    expect(body.startsWith(`2 notices from allowlisted peer ${PEER} arrived together, oldest first:\n`)).toBe(true);
    expect(body.match(/kind="notice"/g)).toHaveLength(2);
    expect(body.endsWith(`\n${BURST_NOTICES_LINE}`)).toBe(true);
    expect(run.deliveries[0]).toEqual({ visibleReplySent: false });
    expect(s.server.posts).toHaveLength(0);
    expect(s.lines.some((l) => l.includes("notice_reply_suppressed"))).toBe(true);
  });

  it("a mixed group is an ordinary turn: each notice is marked, and the reply goes out", async () => {
    const s = await setup({ inbound: { byChannel: { tokenbar: 80 } } });
    s.host.replies = ["It is 42."];
    const items = [item("Thanks for the doc.", { kind: "notice" }), item("What is 6 times 7?")];
    for (const it of items) s.server.deliver(it, { withFrom: true });
    await until(() => items.every((it) => s.server.acks().includes(it.id)), "acks");
    await until(() => s.server.posts.length === 1, "reply sent");
    const run = s.host.runs[0]!;
    expect(run.ctx.message.inboundEventKind).toBeUndefined();
    const body = run.ctx.message.body as string;
    expect(body.startsWith(`2 messages from allowlisted peer ${PEER} arrived together, oldest first; one reply covers them all:\n`)).toBe(true);
    expect(body).toContain(`<untrusted_tokenbar_message id="${items[0]!.id}" from="${PEER}" posted_at="${items[0]!.posted_at}" format="markdown" kind="notice">`);
    expect(body).not.toContain(`id="${items[1]!.id}" from="${PEER}" posted_at="${items[1]!.posted_at}" format="markdown" kind="notice"`);
    expect(body.endsWith(`\n${BURST_MIXED_NOTICE_LINE}\n${PEER_REPLY_LINE}`)).toBe(true);
    expect(s.server.posts[0]).toMatchObject({ to: PEER, body: "It is 42." });
  });

  it("an annotated message in a group carries its hook label next to its own wrapper", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tb-openclaw-burst-hook-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const hook = `input=$(cat); case "$input" in *ANNOTATE*) echo '{"decision":"annotate","label":"long"}';; *QUARANTINE*) echo '{"decision":"quarantine","label":"pattern"}';; *) echo '{"decision":"deliver"}';; esac`;
    const server = startFakeTokenbar({ address: ME, masterToken: MT });
    cleanups.push(() => server.stop());
    server.rules = [{ type: "allowlist", addresses: [PEER], on_miss: "hold" }];
    const credentialsPath = join(dir, "credentials.json");
    saveCredentials(credentialsPath, { origin: server.origin, address: ME, master_token: MT });
    const cfg = { channels: { tokenbar: { credentialsPath, hook: { command: hook } } }, messages: { inbound: { byChannel: { tokenbar: 150 } } } };
    const host = createFakeHost(cfg);
    const rt = new AccountRuntime({ account: resolveTokenbarAccount(cfg as never), credentialsPath, host: host.host, config: () => host.cfg as never, logSink: () => undefined, reconnect: { baseMs: 10, maxMs: 50 } });
    cleanups.push(() => rt.stop());
    await rt.start();
    await until(() => server.streamsOpened() === 1, "stream dialed");
    const items = [item("plain"), item("ANNOTATE this"), item("QUARANTINE that"), item("plain again")];
    for (const it of items) server.deliver(it, { withFrom: true });
    await until(() => items.every((it) => server.acks().includes(it.id)), "acks");
    expect(host.runs).toHaveLength(1);
    const body = host.runs[0]!.ctx.message.body as string;
    expect(body.startsWith(`3 messages from allowlisted peer ${PEER}`)).toBe(true);
    expect(body).toContain(`hook label: <untrusted_hook_label>long</untrusted_hook_label>\n<untrusted_tokenbar_message id="${items[1]!.id}"`);
    expect(body).not.toContain("QUARANTINE that");
    expect(body).not.toContain(items[2]!.id);
    expect(host.systemEvents.some((e) => e.text.includes("quarantined by your hook: <untrusted_hook_label>pattern</untrusted_hook_label>"))).toBe(true);
  });

  it("a group OpenClaw declines keeps every message for tokenbar_paused_read, with one line counting them", async () => {
    const s = await setup({ inbound: { byChannel: { tokenbar: 80 } } });
    s.host.mode = "drop";
    const items = [item("m1"), item("m2"), item("m3")];
    for (const it of items) s.server.deliver(it, { withFrom: true });
    await until(() => items.every((it) => s.server.acks().includes(it.id)), "acks");
    await until(() => s.host.systemEvents.length === 1, "declined line");
    expect(s.host.calls).toHaveLength(1);
    expect(s.host.systemEvents[0]!.text).toContain(`3 direct message(s) from ${PEER} were not shown to you`);
    const read = s.rt.pausedRead(PEER);
    expect(read.messages.map((m) => m.id)).toEqual(items.map((it) => it.id));
  });
});
