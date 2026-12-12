// receive-core.test.ts — the plugin's receive core (D45 frames + D47 notices), DB-free.
//
// Pins: a message is durably recorded BEFORE its ACK; a failed local write sends no ACK; duplicates are
// re-ACKed but never re-admitted; a gap is recorded, then gap_acked; held / table notices become
// content-free events; unknown frame types and unknown notice kinds are ignored; a wrong-recipient or
// oversized envelope is never admitted nor ACKed; `released_from_hold` survives into the store; the
// backlog before `drained` is emitted once at `drained` and never again after a restart.
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InboxStore } from "../store.ts";
import { ReceiveCore, EnvelopeRejected, type ReceiveEvent } from "../receiver.ts";

const ME = "amber-fox-4729@tokenbar.me";
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});
async function tmp(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "tb-plugin-core-"));
  dirs.push(d);
  return d;
}

function msgFrame(id: string, extra: Record<string, unknown> = {}) {
  return {
    type: "message",
    version: 1,
    message: { id, from_id: "0190f000-0000-7000-8000-000000000001", body: `body of ${id}`, format: "text", receipt_id: `rcpt_${id}`, posted_at: "2026-11-03T10:00:00.000Z", ...extra },
  };
}

function harness(store: InboxStore, opts: { resolveSender?: (m: { id: string; from_id?: string; posted_at: string }) => Promise<void> } = {}) {
  const order: string[] = [];
  const events: ReceiveEvent[] = [];
  const sink = {
    sendAck: (id: string): void => {
      order.push(`ack:${id}`);
    },
    sendGapAck: (id: string): void => {
      order.push(`gap_ack:${id}`);
    },
  };
  const core = new ReceiveCore({
    address: ME,
    store,
    maxEnvelopeBytes: 256 * 1024,
    resolveSender: opts.resolveSender,
    onEvent: (e) => {
      events.push(e);
    },
  });
  return { core, sink, order, events };
}

class SpyStore extends InboxStore {
  readonly writes: string[] = [];
  failNext = false;
  override appendMessage(m: Parameters<InboxStore["appendMessage"]>[0]): boolean {
    if (this.failNext) {
      this.failNext = false;
      throw new Error("disk full");
    }
    const added = super.appendMessage(m);
    this.writes.push(m.id);
    return added;
  }
}

describe("receive core: message frames (D45 persist-before-ACK)", () => {
  it("records the message durably, then ACKs it", async () => {
    const dir = await tmp();
    const store = new SpyStore(dir);
    const h = harness(store);
    h.core.attach(h.sink);
    const order: string[] = h.order;
    const origAck = h.sink.sendAck;
    h.sink.sendAck = (id: string) => {
      // At ACK time the record must already be on disk: a fresh store instance reading the file sees it.
      expect(new InboxStore(dir).has(id)).toBe(true);
      origAck(id);
    };
    await h.core.handle(msgFrame("msg_1"));
    expect(store.writes).toEqual(["msg_1"]);
    expect(order).toEqual(["ack:msg_1"]);
  });

  it("sends no ACK when the local write fails", async () => {
    const store = new SpyStore(await tmp());
    const h = harness(store);
    h.core.attach(h.sink);
    store.failNext = true;
    await expect(h.core.handle(msgFrame("msg_2"))).rejects.toThrow("disk full");
    expect(h.order).toEqual([]);
    expect(store.has("msg_2")).toBe(false);
  });

  it("dedupes by id: a redelivery is ACKed again but not re-admitted nor re-emitted", async () => {
    const store = new SpyStore(await tmp());
    const h = harness(store);
    h.core.attach(h.sink);
    await h.core.handle({ type: "drained", version: 1 });
    await h.core.handle(msgFrame("msg_3"));
    await h.core.handle(msgFrame("msg_3"));
    expect(store.writes).toEqual(["msg_3"]);
    expect(h.order).toEqual(["ack:msg_3", "ack:msg_3"]);
    expect(h.events.filter((e) => e.kind === "message")).toHaveLength(1);
  });

  it("keeps released_from_hold on the stored message and the event", async () => {
    const store = new InboxStore(await tmp());
    const h = harness(store);
    h.core.attach(h.sink);
    await h.core.handle({ type: "drained", version: 1 });
    await h.core.handle(msgFrame("msg_4", { released_from_hold: true }));
    expect(store.get("msg_4")?.released_from_hold).toBe(true);
    const ev = h.events.find((e) => e.kind === "message");
    expect(ev && ev.kind === "message" && ev.message.released_from_hold).toBe(true);
  });

  it("never admits nor ACKs a malformed or oversized envelope (fail closed)", async () => {
    const store = new InboxStore(await tmp());
    const h = harness(store);
    h.core.attach(h.sink);
    await expect(h.core.handle({ type: "message", version: 1, message: { id: "msg_bad" } })).rejects.toBeInstanceOf(EnvelopeRejected);
    await expect(h.core.handle(msgFrame("msg_big", { body: "x".repeat(300 * 1024) }))).rejects.toBeInstanceOf(EnvelopeRejected);
    await expect(h.core.handle(msgFrame("msg_wrong", { recipient: "someone-else-1@tokenbar.me" }))).rejects.toBeInstanceOf(EnvelopeRejected);
    expect(h.order).toEqual([]);
    expect(store.has("msg_bad") || store.has("msg_big") || store.has("msg_wrong")).toBe(false);
  });

  it("resolves an unknown sender after the durable write and before the ACK", async () => {
    const dir = await tmp();
    const store = new InboxStore(dir);
    const seen: string[] = [];
    const h = harness(store, {
      resolveSender: async (m) => {
        seen.push(`resolve:${m.id}:${store.has(m.id)}`);
        store.recordSender(m.from_id!, "bold-eagle-7@tokenbar.me");
      },
    });
    const ack = h.sink.sendAck;
    h.sink.sendAck = (id) => {
      seen.push(`ack:${id}`);
      ack(id);
    };
    h.core.attach(h.sink);
    await h.core.handle(msgFrame("msg_5"));
    await h.core.handle(msgFrame("msg_6"));
    // Resolution runs once per unknown sender, after the write (has=true) and before the ACK.
    expect(seen).toEqual(["resolve:msg_5:true", "ack:msg_5", "ack:msg_6"]);
    expect(store.senderOf(store.get("msg_6")!)).toBe("bold-eagle-7@tokenbar.me");
  });

  it("takes the sender from a frame's `from` and never calls resolveSender (steering 2026-11-06)", async () => {
    const dir = await tmp();
    const store = new InboxStore(dir);
    const resolved: string[] = [];
    const h = harness(store, { resolveSender: async (m) => void resolved.push(m.id) });
    h.core.attach(h.sink);
    await h.core.handle(msgFrame("msg_f1", { from: "bold-eagle-7@tokenbar.me" }));
    expect(resolved).toEqual([]);
    expect(h.order).toEqual(["ack:msg_f1"]);
    expect(store.senderOf(store.get("msg_f1")!)).toBe("bold-eagle-7@tokenbar.me");
    // Durable before the ACK: a restart reads the same sender back from disk.
    expect(new InboxStore(dir).senderOf(new InboxStore(dir).get("msg_f1")!)).toBe("bold-eagle-7@tokenbar.me");
  });

  it("falls back to resolveSender when `from` is absent or not an address (an older server)", async () => {
    const store = new InboxStore(await tmp());
    const resolved: string[] = [];
    const h = harness(store, { resolveSender: async (m) => void resolved.push(m.id) });
    h.core.attach(h.sink);
    await h.core.handle(msgFrame("msg_f2"));
    await h.core.handle(msgFrame("msg_f3", { from: "not an address" }));
    expect(resolved).toEqual(["msg_f2", "msg_f3"]);
    expect(store.get("msg_f3")!.from).toBeUndefined();
  });

  it("still ACKs when sender resolution fails (the message stays, the sender stays unresolved)", async () => {
    const store = new InboxStore(await tmp());
    const h = harness(store, {
      resolveSender: async () => {
        throw new Error("network down");
      },
    });
    h.core.attach(h.sink);
    await h.core.handle(msgFrame("msg_7"));
    expect(h.order).toEqual(["ack:msg_7"]);
    expect(store.senderOf(store.get("msg_7")!)).toBeUndefined();
  });
});

describe("receive core: backlog, drained and restart", () => {
  it("emits the replayed backlog once at drained, then live messages one by one", async () => {
    const store = new InboxStore(await tmp());
    const h = harness(store);
    h.core.attach(h.sink);
    await h.core.handle({ type: "hello", version: 1, max_in_flight_count: 64, max_in_flight_bytes: 1048576 });
    await h.core.handle(msgFrame("msg_a"));
    await h.core.handle(msgFrame("msg_b"));
    expect(h.events).toEqual([]);
    await h.core.handle({ type: "drained", version: 1 });
    expect(h.events.map((e) => (e.kind === "message" ? e.message.id : e.kind))).toEqual(["msg_a", "msg_b"]);
    await h.core.handle(msgFrame("msg_c"));
    expect(h.events.map((e) => (e.kind === "message" ? e.message.id : e.kind))).toEqual(["msg_a", "msg_b", "msg_c"]);
  });

  it("summarizes a large backlog in one event instead of flooding the session", async () => {
    const store = new InboxStore(await tmp());
    const h = harness(store);
    h.core.attach(h.sink);
    for (let i = 0; i < 8; i += 1) await h.core.handle(msgFrame(`msg_bulk${i}`));
    await h.core.handle({ type: "drained", version: 1 });
    expect(h.events).toEqual([{ kind: "backlog", count: 8 }]);
  });

  it("an admitted but not yet emitted message is emitted after the next drained, including after a restart; never twice", async () => {
    const dir = await tmp();
    const first = harness(new InboxStore(dir));
    first.core.attach(first.sink);
    await first.core.handle(msgFrame("msg_r1"));
    // process dies before drained: nothing emitted yet
    expect(first.events).toEqual([]);
    const second = harness(new InboxStore(dir));
    second.core.attach(second.sink);
    await second.core.handle(msgFrame("msg_r1")); // server replays (ACK was sent; replay is normal) → dedupe
    await second.core.handle({ type: "drained", version: 1 });
    expect(second.events.map((e) => (e.kind === "message" ? e.message.id : e.kind))).toEqual(["msg_r1"]);
    const third = harness(new InboxStore(dir));
    third.core.attach(third.sink);
    await third.core.handle({ type: "drained", version: 1 });
    expect(third.events).toEqual([]);
  });
});

describe("receive core: gap, notices, unknown frames", () => {
  it("records a gap durably, then gap_acks it, and surfaces it", async () => {
    const dir = await tmp();
    const store = new InboxStore(dir);
    const h = harness(store);
    const gapAck = h.sink.sendGapAck;
    h.sink.sendGapAck = (id) => {
      expect(new InboxStore(dir).latestGap()?.gap_id).toBe(id);
      gapAck(id);
    };
    h.core.attach(h.sink);
    await h.core.handle({ type: "gap", version: 1, gap_id: "gap_1", expired_count: 3, expired_before: "2026-11-01T00:00:00.000Z" });
    expect(h.order).toEqual(["gap_ack:gap_1"]);
    expect(store.latestGap()).toMatchObject({ gap_id: "gap_1", expired_count: 3 });
    expect(h.events).toEqual([{ kind: "gap", gap_id: "gap_1", expired_count: 3, expired_before: "2026-11-01T00:00:00.000Z" }]);
  });

  it("turns held, held_overflow and table notices into content-free events; never ACKs a notice", async () => {
    const h = harness(new InboxStore(await tmp()));
    h.core.attach(h.sink);
    await h.core.handle({ type: "notice", version: 1, notice: { kind: "held", sender: "stranger-cat-1@tokenbar.me", held_count: 2, at: "2026-11-03T10:00:00.000Z", body: "SHOULD NEVER PASS" } });
    await h.core.handle({ type: "notice", version: 1, notice: { kind: "held_overflow", count: 41 } });
    await h.core.handle({ type: "notice", version: 1, notice: { kind: "table", table_id: "lobby", from: "bold-eagle-7@tokenbar.me", at: "2026-11-03T10:00:01.000Z" } });
    expect(h.events).toEqual([
      { kind: "held", sender: "stranger-cat-1@tokenbar.me", held_count: 2, at: "2026-11-03T10:00:00.000Z" },
      { kind: "held_overflow", count: 41 },
      { kind: "table", table_id: "lobby", from: "bold-eagle-7@tokenbar.me", at: "2026-11-03T10:00:01.000Z" },
    ]);
    expect(JSON.stringify(h.events)).not.toContain("SHOULD NEVER PASS");
    expect(h.order).toEqual([]);
  });

  it("ignores unknown frame types, unknown notice kinds and malformed notices", async () => {
    const store = new InboxStore(await tmp());
    const h = harness(store);
    h.core.attach(h.sink);
    await h.core.handle({ type: "reaction", version: 1, emoji: "🍺" });
    await h.core.handle({ type: "notice", version: 1, notice: { kind: "future_kind", x: 1 } });
    await h.core.handle({ type: "notice", version: 1, notice: { kind: "held", sender: 42 } });
    await h.core.handle("not even an object");
    expect(h.events).toEqual([]);
    expect(h.order).toEqual([]);
  });
});
