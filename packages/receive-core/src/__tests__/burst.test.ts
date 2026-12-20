// burst.test.ts — burst merge in the shared receive core, DB-free.
//
// Pins (steering "Burst merge (engineering notes, 2026-11-06)"; connector.md 6 "woken after a bounded debounce"):
//   - several messages from one sender inside the quiet window become ONE `messages` event, in arrival order,
//     each StoredMessage intact (its own id); a group of one stays the existing `message` event;
//   - limits: the quiet window, the hard wait cap (burstMaxWaitMs) and the size caps (burstMaxMessages, the sum of
//     bodies ≤ burstMaxBytes) each close a group; two senders interleaved make two groups;
//   - every message is screened individually BEFORE grouping: a quarantined one never joins a group (it gets the
//     existing content-free `quarantined` event); an annotated one carries its label in hook_labels;
//   - every message of a group is marked notified only after the group's hand-off succeeded; a failed hand-off or a
//     crash before it leaves them un-notified, and the next process hands them off again (grouped again);
//   - burstWindowMs 0 (or absent) is today's behavior exactly (one event per message; deliverBeforeAck serial);
//   - deliverBeforeAck: frames are not blocked by the window (the second message joins the group), the ACKs go out
//     in arrival order after the group was handed off, and never later than the hand-off timeout after admission.
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InboxStore } from "../store.ts";
import { ReceiveCore, type ReceiveCoreOptions, type ReceiveEvent } from "../receiver.ts";
import type { Screen, ScreenInput, ScreenResult } from "../screen.ts";

const ME = "amber-fox-4729@tokenbar.me";
const PEER = "bold-eagle-7@tokenbar.me";
const PEER2 = "calm-otter-12@tokenbar.me";
const dirs: string[] = [];
const cores: ReceiveCore[] = [];
afterEach(async () => {
  for (const c of cores.splice(0)) c.stop();
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});
async function tmp(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "tb-burst-"));
  dirs.push(d);
  return d;
}

let seq = 0;
function frame(id: string, o: { from?: string; from_id?: string; body?: string; kind?: string } = {}) {
  seq += 1;
  const from = o.from ?? PEER;
  return {
    type: "message",
    version: 1,
    message: {
      id,
      from_id: o.from_id ?? (from === PEER ? "0190f000-0000-7000-8000-000000000001" : "0190f000-0000-7000-8000-000000000002"),
      from,
      body: o.body ?? `body of ${id}`,
      format: "text",
      receipt_id: `rcpt_${id}`,
      posted_at: new Date(Date.UTC(2026, 10, 6, 10, 0, 0, seq)).toISOString(),
      ...(o.kind !== undefined ? { kind: o.kind } : {}),
    },
  };
}

/** A screen scripted by body text: QUARANTINE / ANNOTATE markers, else deliver. */
function scripted(order: string[]): Screen & { calls: ScreenInput[] } {
  const calls: ScreenInput[] = [];
  const fn = (async (m: ScreenInput): Promise<ScreenResult> => {
    calls.push(m);
    order.push(`screen:${m.id}`);
    if (m.body.includes("QUARANTINE")) return { decision: "quarantine", label: "pattern" };
    if (m.body.includes("ANNOTATE")) return { decision: "annotate", label: "long" };
    return { decision: "deliver" };
  }) as Screen & { calls: ScreenInput[] };
  fn.calls = calls;
  return fn;
}

interface Harness {
  readonly core: ReceiveCore;
  readonly events: ReceiveEvent[];
  readonly order: string[];
  /** ms since the harness started, per ack id. */
  readonly ackAt: Map<string, number>;
  readonly t0: number;
}

function harness(store: InboxStore, opts: Partial<ReceiveCoreOptions> = {}, onEvent?: (e: ReceiveEvent) => void | Promise<void>): Harness {
  const events: ReceiveEvent[] = [];
  const order: string[] = [];
  const ackAt = new Map<string, number>();
  const t0 = Date.now();
  const core = new ReceiveCore({
    address: ME,
    store,
    maxEnvelopeBytes: 1024 * 1024,
    onEvent: async (e) => {
      const ids = e.kind === "message" ? [e.message.id] : e.kind === "messages" ? e.messages.map((m) => m.id) : [];
      order.push(`event:${e.kind}:${ids.join(",")}`);
      if (onEvent) await onEvent(e);
      events.push(e);
    },
    ...opts,
  });
  core.attach({
    sendAck: (id) => {
      order.push(`ack:${id}`);
      ackAt.set(id, Date.now() - t0);
    },
    sendGapAck: (id) => void order.push(`gap_ack:${id}`),
  });
  cores.push(core);
  return { core, events, order, ackAt, t0 };
}

async function until(cond: () => boolean, what: string, ms = 3_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await Bun.sleep(2);
  }
}

const groupIds = (e: ReceiveEvent | undefined): string[] => (e?.kind === "messages" ? e.messages.map((m) => m.id) : e?.kind === "message" ? [e.message.id] : []);

describe("burst merge: grouping (push after ACK, the Claude Code plugin's mode)", () => {
  it("messages from one sender inside the quiet window become one `messages` event, in arrival order, ids intact", async () => {
    const store = new InboxStore(await tmp());
    const h = harness(store, { burstWindowMs: 60 });
    await h.core.handle({ type: "drained", version: 1 });
    await h.core.handle(frame("msg_a1"));
    await h.core.handle(frame("msg_a2"));
    await h.core.handle(frame("msg_a3"));
    expect(h.events).toHaveLength(0); // still inside the window
    await until(() => h.events.length === 1, "group flushed");
    const e = h.events[0]!;
    expect(e.kind).toBe("messages");
    expect(groupIds(e)).toEqual(["msg_a1", "msg_a2", "msg_a3"]);
    if (e.kind === "messages") expect(e.messages.map((m) => m.body)).toEqual(["body of msg_a1", "body of msg_a2", "body of msg_a3"]);
    for (const id of ["msg_a1", "msg_a2", "msg_a3"]) expect(store.isNotified(id)).toBe(true);
    // The ACKs are unchanged: each message is ACKed on its own, right after its durable write.
    expect(h.order.filter((x) => x.startsWith("ack:"))).toEqual(["ack:msg_a1", "ack:msg_a2", "ack:msg_a3"]);
    await Bun.sleep(100);
    expect(h.events).toHaveLength(1);
  });

  it("a single message stays the existing `message` event", async () => {
    const store = new InboxStore(await tmp());
    const h = harness(store, { burstWindowMs: 30 });
    await h.core.handle({ type: "drained", version: 1 });
    await h.core.handle(frame("msg_one"));
    await until(() => h.events.length === 1, "flushed");
    expect(h.events[0]).toMatchObject({ kind: "message", message: { id: "msg_one" } });
    expect(h.events[0]).not.toHaveProperty("hook_label");
  });

  it("a message after the quiet window starts a new group", async () => {
    const store = new InboxStore(await tmp());
    const h = harness(store, { burstWindowMs: 40 });
    await h.core.handle({ type: "drained", version: 1 });
    await h.core.handle(frame("msg_q1"));
    await h.core.handle(frame("msg_q2"));
    await until(() => h.events.length === 1, "first group");
    await h.core.handle(frame("msg_q3"));
    await until(() => h.events.length === 2, "second group");
    expect(groupIds(h.events[0])).toEqual(["msg_q1", "msg_q2"]);
    expect(h.events[1]).toMatchObject({ kind: "message", message: { id: "msg_q3" } });
  });

  it("the hard wait cap closes a group even when the sender never goes quiet", async () => {
    const store = new InboxStore(await tmp());
    const h = harness(store, { burstWindowMs: 50, burstMaxWaitMs: 120 });
    await h.core.handle({ type: "drained", version: 1 });
    const sentAt: number[] = [];
    for (let i = 0; i < 10; i += 1) {
      sentAt.push(Date.now() - h.t0);
      await h.core.handle(frame(`msg_w${i}`));
      await Bun.sleep(25); // always inside the quiet window
    }
    await until(() => h.events.flatMap(groupIds).length === 10, "all handed off");
    // The first group closed at the cap, while the sender was still sending.
    expect(h.events.length).toBeGreaterThanOrEqual(2);
    expect(groupIds(h.events[0])[0]).toBe("msg_w0");
    expect(groupIds(h.events[0]).length).toBeLessThan(10);
    expect(h.events.flatMap(groupIds)).toEqual(Array.from({ length: 10 }, (_, i) => `msg_w${i}`));
  });

  it("the message cap closes a group at burstMaxMessages, at once", async () => {
    const store = new InboxStore(await tmp());
    const h = harness(store, { burstWindowMs: 5_000, burstMaxMessages: 2 });
    await h.core.handle({ type: "drained", version: 1 });
    for (let i = 1; i <= 4; i += 1) await h.core.handle(frame(`msg_c${i}`));
    // Two full groups go out without waiting for the 5 s window.
    await until(() => h.events.length === 2, "two full groups", 1_000);
    expect(groupIds(h.events[0])).toEqual(["msg_c1", "msg_c2"]);
    expect(groupIds(h.events[1])).toEqual(["msg_c3", "msg_c4"]);
  });

  it("the default message cap is 20", async () => {
    const store = new InboxStore(await tmp());
    const h = harness(store, { burstWindowMs: 5_000 });
    await h.core.handle({ type: "drained", version: 1 });
    for (let i = 1; i <= 21; i += 1) await h.core.handle(frame(`msg_d${i}`));
    await until(() => h.events.length === 1, "full group", 1_000);
    expect(groupIds(h.events[0])).toHaveLength(20);
  });

  it("the byte cap: the sum of bodies in a group stays at or under 64 KiB by default", async () => {
    const store = new InboxStore(await tmp());
    const h = harness(store, { burstWindowMs: 50 });
    await h.core.handle({ type: "drained", version: 1 });
    const big = "x".repeat(30 * 1024);
    await h.core.handle(frame("msg_b1", { body: big }));
    await h.core.handle(frame("msg_b2", { body: big }));
    await h.core.handle(frame("msg_b3", { body: big })); // 90 KiB would pass the cap: b1+b2 go first
    await until(() => h.events.length === 2, "two groups");
    expect(groupIds(h.events[0])).toEqual(["msg_b1", "msg_b2"]);
    expect(groupIds(h.events[1])).toEqual(["msg_b3"]);
    // A custom byte cap.
    const store2 = new InboxStore(await tmp());
    const h2 = harness(store2, { burstWindowMs: 50, burstMaxBytes: 25 });
    await h2.core.handle({ type: "drained", version: 1 });
    await h2.core.handle(frame("msg_s1", { body: "0123456789" }));
    await h2.core.handle(frame("msg_s2", { body: "0123456789" }));
    await h2.core.handle(frame("msg_s3", { body: "0123456789" }));
    await until(() => h2.events.length === 2, "byte-capped groups");
    expect(groupIds(h2.events[0])).toEqual(["msg_s1", "msg_s2"]);
    expect(groupIds(h2.events[1])).toEqual(["msg_s3"]);
  });

  it("two senders interleaved make two groups, each in its own arrival order", async () => {
    const store = new InboxStore(await tmp());
    const h = harness(store, { burstWindowMs: 50 });
    await h.core.handle({ type: "drained", version: 1 });
    await h.core.handle(frame("msg_a1"));
    await h.core.handle(frame("msg_b1", { from: PEER2 }));
    await h.core.handle(frame("msg_a2"));
    await h.core.handle(frame("msg_b2", { from: PEER2 }));
    await until(() => h.events.length === 2, "two groups");
    const bySender = new Map(h.events.map((e) => [e.kind === "messages" ? e.messages[0]!.from : "", groupIds(e)]));
    expect(bySender.get(PEER)).toEqual(["msg_a1", "msg_a2"]);
    expect(bySender.get(PEER2)).toEqual(["msg_b1", "msg_b2"]);
  });

  it("keys by the resolved sender address, else by from_id for an unresolved sender", async () => {
    const store = new InboxStore(await tmp());
    const h = harness(store, { burstWindowMs: 50 });
    // No `from` at all (an older server): keyed by the address the store resolved for the account id, else the id.
    const noFrom = (id: string, fromId: string) => {
      const f = frame(id, { from_id: fromId });
      delete (f.message as Record<string, unknown>).from;
      return f;
    };
    store.recordSender("0190f000-0000-7000-8000-000000000001", PEER);
    await h.core.handle({ type: "drained", version: 1 });
    await h.core.handle(frame("msg_k1"));
    await h.core.handle(noFrom("msg_k2", "0190f000-0000-7000-8000-000000000001"));
    await h.core.handle(noFrom("msg_u1", "0190f000-0000-7000-8000-00000000000a"));
    await h.core.handle(noFrom("msg_u2", "0190f000-0000-7000-8000-00000000000a"));
    await h.core.handle(noFrom("msg_v1", "0190f000-0000-7000-8000-00000000000b"));
    await until(() => h.events.length === 3, "three groups");
    const groups = h.events.map(groupIds).sort((a, b) => a[0]!.localeCompare(b[0]!));
    expect(groups).toEqual([["msg_k1", "msg_k2"], ["msg_u1", "msg_u2"], ["msg_v1"]]);
  });

  it("screens every message before grouping: quarantined ones never join a group; annotate labels travel in hook_labels", async () => {
    const store = new InboxStore(await tmp());
    const order: string[] = [];
    const screen = scripted(order);
    const h = harness(store, { burstWindowMs: 50, screen });
    await h.core.handle({ type: "drained", version: 1 });
    await h.core.handle(frame("msg_h1"));
    await h.core.handle(frame("msg_h2", { body: "QUARANTINE me" }));
    await h.core.handle(frame("msg_h3", { body: "ANNOTATE me" }));
    await until(() => h.events.some((e) => e.kind === "messages"), "group");
    // Screened individually, in arrival order.
    expect(screen.calls.map((c) => c.id)).toEqual(["msg_h1", "msg_h2", "msg_h3"]);
    const q = h.events.find((e) => e.kind === "quarantined");
    expect(q).toEqual({ kind: "quarantined", sender: PEER, count: 1, label: "pattern" });
    const g = h.events.find((e) => e.kind === "messages")!;
    expect(groupIds(g)).toEqual(["msg_h1", "msg_h3"]);
    expect(g.kind === "messages" && g.hook_labels).toEqual({ msg_h3: "long" });
    expect(JSON.stringify(g)).not.toContain("QUARANTINE me");
    for (const id of ["msg_h1", "msg_h2", "msg_h3"]) expect(store.isNotified(id)).toBe(true);
  });

  it("a hook slower than the window does not split a burst: an open group waits for a same-sender message still being screened", async () => {
    const store = new InboxStore(await tmp());
    const slow: Screen = async (m) => {
      await Bun.sleep(80); // each hook run takes longer than the 30 ms window
      return m.body.includes("QUARANTINE") ? { decision: "quarantine", label: "pattern" } : { decision: "deliver" };
    };
    const h = harness(store, { burstWindowMs: 30, screen: slow });
    await h.core.handle({ type: "drained", version: 1 });
    await h.core.handle(frame("msg_sl1"));
    await h.core.handle(frame("msg_sl2"));
    await h.core.handle(frame("msg_sl3", { body: "QUARANTINE" })); // the last one is quarantined: the group still closes
    await until(() => h.events.some((e) => e.kind === "messages"), "group", 2_000);
    await Bun.sleep(80);
    expect(h.events.filter((e) => e.kind !== "quarantined").map(groupIds)).toEqual([["msg_sl1", "msg_sl2"]]);
  });

  it("the wait cap still closes a group while a slow hook keeps screening", async () => {
    const store = new InboxStore(await tmp());
    const slow: Screen = async () => {
      await Bun.sleep(60);
      return { decision: "deliver" };
    };
    const h = harness(store, { burstWindowMs: 30, burstMaxWaitMs: 100, screen: slow });
    await h.core.handle({ type: "drained", version: 1 });
    for (let i = 1; i <= 5; i += 1) await h.core.handle(frame(`msg_cap${i}`));
    await until(() => h.events.flatMap(groupIds).length === 5, "all handed off", 3_000);
    expect(h.events.length).toBeGreaterThanOrEqual(2);
    expect(h.events.flatMap(groupIds)).toEqual(["msg_cap1", "msg_cap2", "msg_cap3", "msg_cap4", "msg_cap5"]);
  });

  it("a group with no annotated message carries no hook_labels", async () => {
    const store = new InboxStore(await tmp());
    const h = harness(store, { burstWindowMs: 30, screen: scripted([]) });
    await h.core.handle({ type: "drained", version: 1 });
    await h.core.handle(frame("msg_n1"));
    await h.core.handle(frame("msg_n2"));
    await until(() => h.events.length === 1, "group");
    expect(h.events[0]).not.toHaveProperty("hook_labels");
  });

  it("notices travel inside a group with their kind; with notices: record they never join one", async () => {
    const store = new InboxStore(await tmp());
    const h = harness(store, { burstWindowMs: 40 });
    await h.core.handle({ type: "drained", version: 1 });
    await h.core.handle(frame("msg_m1"));
    await h.core.handle(frame("msg_m2", { kind: "notice" }));
    await until(() => h.events.length === 1, "group");
    const g = h.events[0]!;
    expect(g.kind === "messages" && g.messages.map((m) => m.kind ?? "message")).toEqual(["message", "notice"]);

    const store2 = new InboxStore(await tmp());
    const h2 = harness(store2, { burstWindowMs: 40, notices: "record" });
    await h2.core.handle({ type: "drained", version: 1 });
    await h2.core.handle(frame("msg_r1"));
    await h2.core.handle(frame("msg_r2", { kind: "notice" }));
    await h2.core.handle(frame("msg_r3"));
    await until(() => h2.events.length === 1, "group without the notice");
    expect(groupIds(h2.events[0])).toEqual(["msg_r1", "msg_r3"]);
    expect(store2.isNotified("msg_r2")).toBe(true);
  });

  it("a failed group hand-off marks nothing notified; the next process hands the group off again", async () => {
    const dir = await tmp();
    const store = new InboxStore(dir);
    const h = harness(store, { burstWindowMs: 30 }, () => {
      throw new Error("session transport gone");
    });
    await h.core.handle({ type: "drained", version: 1 });
    await h.core.handle(frame("msg_f1"));
    await h.core.handle(frame("msg_f2"));
    await until(() => h.order.includes("event:messages:msg_f1,msg_f2"), "attempted");
    await Bun.sleep(20);
    expect(store.isNotified("msg_f1")).toBe(false);
    expect(store.isNotified("msg_f2")).toBe(false);
    h.core.stop();
    // Restart: a new store over the same file, a new core; at `drained` the two are handed off again.
    const store2 = new InboxStore(dir);
    const h2 = harness(store2, { burstWindowMs: 30 });
    await h2.core.handle({ type: "drained", version: 1 });
    await until(() => h2.events.length === 1, "re-handed");
    expect(groupIds(h2.events[0])).toEqual(["msg_f1", "msg_f2"]);
    expect(store2.isNotified("msg_f1") && store2.isNotified("msg_f2")).toBe(true);
  });

  it("a crash inside the window (before the hand-off) loses nothing: the next process hands the messages off", async () => {
    const dir = await tmp();
    const store = new InboxStore(dir);
    const h = harness(store, { burstWindowMs: 5_000 });
    await h.core.handle({ type: "drained", version: 1 });
    await h.core.handle(frame("msg_x1"));
    await h.core.handle(frame("msg_x2"));
    expect(h.order).toEqual(["ack:msg_x1", "ack:msg_x2"]); // durable and ACKed, still buffered
    h.core.stop(); // the process dies: the buffer is gone, the store is not
    expect(h.events).toHaveLength(0);
    const h2 = harness(new InboxStore(dir), { burstWindowMs: 30 });
    await h2.core.handle({ type: "drained", version: 1 });
    await until(() => h2.events.length === 1, "re-handed after restart");
    expect(groupIds(h2.events[0])).toEqual(["msg_x1", "msg_x2"]);
  });

  it("a stopped core hands nothing off from its buffer", async () => {
    const store = new InboxStore(await tmp());
    const h = harness(store, { burstWindowMs: 30 });
    await h.core.handle({ type: "drained", version: 1 });
    await h.core.handle(frame("msg_s1"));
    h.core.stop();
    await Bun.sleep(80);
    expect(h.events).toHaveLength(0);
    expect(store.isNotified("msg_s1")).toBe(false);
  });

  it("burstWindowMs 0 disables grouping: one `message` event per message, at once", async () => {
    const store = new InboxStore(await tmp());
    const h = harness(store, { burstWindowMs: 0 });
    await h.core.handle({ type: "drained", version: 1 });
    await h.core.handle(frame("msg_z1"));
    await h.core.handle(frame("msg_z2"));
    expect(h.order).toEqual(["ack:msg_z1", "event:message:msg_z1", "ack:msg_z2", "event:message:msg_z2"]);
  });

  it("a backlog at `drained` is grouped by sender at once (no window wait); the summary threshold still applies", async () => {
    const store = new InboxStore(await tmp());
    const h = harness(store, { burstWindowMs: 5_000 });
    await h.core.handle(frame("msg_p1"));
    await h.core.handle(frame("msg_p2", { from: PEER2 }));
    await h.core.handle(frame("msg_p3"));
    expect(h.events).toHaveLength(0);
    await h.core.handle({ type: "drained", version: 1 });
    await until(() => h.events.length === 2, "backlog groups", 1_000);
    expect(h.events.map(groupIds)).toEqual([["msg_p1", "msg_p3"], ["msg_p2"]]);

    const store2 = new InboxStore(await tmp());
    const h2 = harness(store2, { burstWindowMs: 5_000 });
    for (let i = 1; i <= 6; i += 1) await h2.core.handle(frame(`msg_l${i}`));
    await h2.core.handle({ type: "drained", version: 1 });
    expect(h2.events).toEqual([{ kind: "backlog", count: 6 }]);
  });
});

describe("burst merge with deliverBeforeAck (the OpenClaw plugin's mode)", () => {
  it("frames are not blocked by the window: the group forms, is handed off once, then every message is ACKed in order", async () => {
    const store = new InboxStore(await tmp());
    const h = harness(store, { burstWindowMs: 60, deliverBeforeAck: { timeoutMs: 2_000 } });
    await h.core.handle(frame("msg_o1"));
    await h.core.handle(frame("msg_o2"));
    await h.core.handle(frame("msg_o3"));
    // Each handle() returned without waiting for the window, and nothing is ACKed before the hand-off.
    expect(h.order.filter((x) => x.startsWith("ack:"))).toEqual([]);
    await until(() => h.ackAt.size === 3, "acks");
    expect(h.order).toEqual(["event:messages:msg_o1,msg_o2,msg_o3", "ack:msg_o1", "ack:msg_o2", "ack:msg_o3"]);
    for (const id of ["msg_o1", "msg_o2", "msg_o3"]) expect(store.isNotified(id)).toBe(true);
  });

  it("an ACK is never delayed past the hand-off timeout after admission, even when the hand-off hangs", async () => {
    const store = new InboxStore(await tmp());
    let release: () => void = () => undefined;
    const hung = new Promise<void>((r) => (release = r));
    const h = harness(store, { burstWindowMs: 40, burstMaxWaitMs: 10_000, deliverBeforeAck: { timeoutMs: 150 } }, () => hung);
    const admittedAt: Record<string, number> = {};
    admittedAt.msg_t1 = Date.now() - h.t0;
    await h.core.handle(frame("msg_t1"));
    await Bun.sleep(30);
    admittedAt.msg_t2 = Date.now() - h.t0;
    await h.core.handle(frame("msg_t2"));
    await until(() => h.ackAt.size === 2, "acks at the timeout");
    for (const id of ["msg_t1", "msg_t2"]) {
      expect(h.ackAt.get(id)!).toBeGreaterThanOrEqual(admittedAt[id]! + 140);
      // Generous upper slack (350ms vs 10s burstMaxWaitMs) avoids slow-CI timer jitter while still proving ACKs never wait for a hung hand-off.
      expect(h.ackAt.get(id)!).toBeLessThan(admittedAt[id]! + 150 + 350);
    }
    expect(h.order.filter((x) => x.startsWith("ack:"))).toEqual(["ack:msg_t1", "ack:msg_t2"]);
    // Durable admission is the ACK boundary: still un-notified; a late success marks the group.
    expect(store.isNotified("msg_t1")).toBe(false);
    release();
    await until(() => store.isNotified("msg_t1") && store.isNotified("msg_t2"), "late success marks the group");
    expect(h.order.filter((x) => x.startsWith("event:"))).toEqual(["event:messages:msg_t1,msg_t2"]);
  });

  it("a long wait cap never holds an ACK past the hand-off timeout either", async () => {
    const store = new InboxStore(await tmp());
    const h = harness(store, { burstWindowMs: 1_000, burstMaxWaitMs: 10_000, deliverBeforeAck: { timeoutMs: 120 } });
    await h.core.handle(frame("msg_lw1"));
    await until(() => h.ackAt.size === 1, "ack at the timeout");
    expect(h.ackAt.get("msg_lw1")!).toBeLessThan(120 + 100);
    expect(h.events).toHaveLength(0); // the window is still open: ACKed (durable), not yet handed off
    await until(() => h.events.length === 1, "handed off when the window closes", 2_000);
    expect(store.isNotified("msg_lw1")).toBe(true);
  });

  it("ACKs stay in arrival order across senders: a slow group never lets a later message's ACK overtake it", async () => {
    const store = new InboxStore(await tmp());
    const h = harness(store, { burstWindowMs: 20, deliverBeforeAck: { timeoutMs: 200 } }, (e) =>
      e.kind === "message" && e.message.from === PEER ? new Promise<void>(() => undefined) : undefined,
    );
    await h.core.handle(frame("msg_slow")); // PEER: its hand-off never settles
    await h.core.handle(frame("msg_fast", { from: PEER2 })); // PEER2: handed off at once
    await until(() => h.ackAt.size === 2, "acks");
    expect(h.order.filter((x) => x.startsWith("ack:"))).toEqual(["ack:msg_slow", "ack:msg_fast"]);
    expect(store.isNotified("msg_fast")).toBe(true);
    expect(store.isNotified("msg_slow")).toBe(false);
  });

  it("a redelivered id keeps its place in the ACK order", async () => {
    const store = new InboxStore(await tmp());
    const h = harness(store, { burstWindowMs: 40, deliverBeforeAck: { timeoutMs: 1_000 } });
    await h.core.handle(frame("msg_r1"));
    await h.core.handle(frame("msg_r1")); // a duplicate frame while the first is still pending
    await until(() => h.ackAt.size === 1 && h.order.filter((x) => x === "ack:msg_r1").length === 2, "acks");
    expect(h.order).toEqual(["event:message:msg_r1", "ack:msg_r1", "ack:msg_r1"]);
  });

  it("un-notified messages from an earlier process are handed off before this connection's new ones", async () => {
    const dir = await tmp();
    const store = new InboxStore(dir);
    store.appendMessage({ id: "msg_old", from_id: "u1", from: PEER, body: "from before the crash", format: "text", posted_at: "2026-11-06T09:00:00.000Z", source: "stream" });
    const h = harness(store, { burstWindowMs: 40, deliverBeforeAck: { timeoutMs: 1_000 } });
    await h.core.handle(frame("msg_new"));
    await until(() => h.events.length >= 1 && h.ackAt.size === 1, "handed off");
    expect(h.events.flatMap(groupIds)).toEqual(["msg_old", "msg_new"]);
    expect(store.isNotified("msg_old") && store.isNotified("msg_new")).toBe(true);
  });

  it("a quarantined message gets its line and is ACKed without waiting for the window", async () => {
    const store = new InboxStore(await tmp());
    const h = harness(store, { burstWindowMs: 1_000, deliverBeforeAck: { timeoutMs: 2_000 }, screen: scripted([]) });
    await h.core.handle(frame("msg_qq", { body: "QUARANTINE" }));
    await until(() => h.ackAt.size === 1, "ack");
    expect(h.ackAt.get("msg_qq")!).toBeLessThan(500);
    expect(h.events).toEqual([{ kind: "quarantined", sender: PEER, count: 1, label: "pattern" }]);
  });

  it("burstWindowMs 0 keeps the serial path: hand-off, then ACK, per message", async () => {
    const store = new InboxStore(await tmp());
    const h = harness(store, { burstWindowMs: 0, deliverBeforeAck: { timeoutMs: 1_000 } });
    await h.core.handle(frame("msg_s1"));
    await h.core.handle(frame("msg_s2"));
    expect(h.order).toEqual(["event:message:msg_s1", "ack:msg_s1", "event:message:msg_s2", "ack:msg_s2"]);
  });

  it("a window read from a function applies to each new group (the OpenClaw config is re-read)", async () => {
    const store = new InboxStore(await tmp());
    let w = 40;
    const h = harness(store, { burstWindowMs: () => w, deliverBeforeAck: { timeoutMs: 1_000 } });
    await h.core.handle(frame("msg_fn1"));
    await h.core.handle(frame("msg_fn2"));
    await until(() => h.events.length === 1, "first group");
    w = 0; // grouping off for new groups: each message is handed off at once
    await h.core.handle(frame("msg_fn3"));
    await h.core.handle(frame("msg_fn4"));
    await until(() => h.events.length === 3, "single hand-offs");
    expect(h.events.map(groupIds)).toEqual([["msg_fn1", "msg_fn2"], ["msg_fn3"], ["msg_fn4"]]);
  });
});
