// screening.test.ts — the receiver hook inside the shared receive core, and the message `kind`, DB-free.
//
// Pins (steering "Receiver hook and notices (engineering notes, 2026-11-06)"):
//   - screening runs after the durable write (and, without deliverBeforeAck, after the ACK), before the first
//     hand-off, once per message, in arrival order; the decision is persisted as {t:"screened"};
//   - a message without a record is screened (again) before any hand-off, including after a restart; a
//     message with a record is never re-screened;
//   - quarantine: the body is never handed off; one content-free `quarantined` event per sender (count, label);
//     the message is kept, out of unread, listed by quarantined(); annotate: the event carries the label;
//   - a throwing in-process screen quarantines (fail closed); no screen configured writes no record;
//   - `kind: "notice"` is stored; a frame without `kind` (or any other value) is a message; with
//     `notices: "record"` a notice is recorded and never handed off at push time.
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InboxStore } from "../store.ts";
import { ReceiveCore, type ReceiveCoreOptions, type ReceiveEvent } from "../receiver.ts";
import type { Screen, ScreenInput, ScreenResult } from "../screen.ts";

const ME = "amber-fox-4729@tokenbar.me";
const PEER = "bold-eagle-7@tokenbar.me";
const PEER2 = "calm-otter-12@tokenbar.me";
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});
async function tmp(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "tb-screening-"));
  dirs.push(d);
  return d;
}

function frame(id: string, extra: Record<string, unknown> = {}) {
  return {
    type: "message",
    version: 1,
    message: { id, from_id: "0190f000-0000-7000-8000-000000000001", from: PEER, body: `body of ${id}`, format: "text", receipt_id: `rcpt_${id}`, posted_at: "2026-11-06T10:00:00.000Z", ...extra },
  };
}

/** A screen scripted by body text: QUARANTINE / ANNOTATE markers, else deliver. Records every call. */
function scripted(order: string[] = []): Screen & { calls: ScreenInput[] } {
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

function harness(store: InboxStore, opts: Partial<ReceiveCoreOptions> = {}, order: string[] = []) {
  const events: ReceiveEvent[] = [];
  const sink = {
    sendAck: (id: string) => void order.push(`ack:${id}`),
    sendGapAck: (id: string) => void order.push(`gap_ack:${id}`),
  };
  const core = new ReceiveCore({
    address: ME,
    store,
    maxEnvelopeBytes: 256 * 1024,
    onEvent: (e) => {
      events.push(e);
      if (e.kind === "message") order.push(`event:${e.message.id}`);
      else order.push(`event:${e.kind}`);
    },
    ...opts,
  });
  core.attach(sink);
  return { core, order, events };
}

const drained = { type: "drained", version: 1 };

describe("screening before the first hand-off", () => {
  it("runs after the durable write and the ACK, before the push, with the documented input", async () => {
    const store = new InboxStore(await tmp());
    const order: string[] = [];
    const screen = scripted(order);
    const h = harness(store, { screen }, order);
    await h.core.handle(drained);
    await h.core.handle(frame("msg_s1"));
    expect(order).toEqual(["ack:msg_s1", "screen:msg_s1", "event:msg_s1"]);
    expect(screen.calls).toEqual([
      { id: "msg_s1", from: PEER, from_id: "0190f000-0000-7000-8000-000000000001", body: "body of msg_s1", format: "text", kind: "message", posted_at: "2026-11-06T10:00:00.000Z", account: ME },
    ]);
    expect(store.screening("msg_s1")).toEqual({ decision: "deliver" });
  });

  it("with deliverBeforeAck (OpenClaw) screens inside the hand-off, then ACKs; a quarantined message is still ACKed", async () => {
    const store = new InboxStore(await tmp());
    const order: string[] = [];
    const h = harness(store, { screen: scripted(order), deliverBeforeAck: { timeoutMs: 1_000 } }, order);
    await h.core.handle(frame("msg_b1"));
    await h.core.handle(frame("msg_b2", { body: "QUARANTINE me" }));
    expect(order).toEqual(["screen:msg_b1", "event:msg_b1", "ack:msg_b1", "screen:msg_b2", "event:quarantined", "ack:msg_b2"]);
  });

  it("screens a backlog in arrival order, each message once", async () => {
    const store = new InboxStore(await tmp());
    const screen = scripted();
    const h = harness(store, { screen });
    for (const id of ["msg_o1", "msg_o2", "msg_o3"]) await h.core.handle(frame(id));
    expect(screen.calls).toEqual([]); // nothing is handed off before drained, so nothing is screened yet
    await h.core.handle(drained);
    expect(screen.calls.map((c) => c.id)).toEqual(["msg_o1", "msg_o2", "msg_o3"]);
    await h.core.handle(drained);
    expect(screen.calls).toHaveLength(3);
  });
});

describe("decisions", () => {
  it("quarantine: never handed off, one content-free event per sender with the running count and label, kept out of unread", async () => {
    const dir = await tmp();
    const store = new InboxStore(dir);
    const h = harness(store, { screen: scripted() });
    await h.core.handle(drained);
    await h.core.handle(frame("msg_q1", { body: "QUARANTINE SECRET-ONE" }));
    await h.core.handle(frame("msg_q2", { body: "QUARANTINE SECRET-TWO" }));
    await h.core.handle(frame("msg_q3", { body: "QUARANTINE SECRET-THREE", from: PEER2 }));
    await h.core.handle(frame("msg_ok", { body: "fine" }));
    expect(h.events).toEqual([
      { kind: "quarantined", sender: PEER, count: 1, label: "pattern" },
      { kind: "quarantined", sender: PEER, count: 2, label: "pattern" },
      { kind: "quarantined", sender: PEER2, count: 1, label: "pattern" },
      expect.objectContaining({ kind: "message", message: expect.objectContaining({ id: "msg_ok" }) }),
    ]);
    expect(JSON.stringify(h.events)).not.toContain("SECRET");
    // Kept (nothing deleted), persisted, out of the unread list, listed per sender oldest first.
    const again = new InboxStore(dir);
    expect(again.has("msg_q1") && again.has("msg_q2") && again.has("msg_q3")).toBe(true);
    expect(again.screening("msg_q1")).toEqual({ decision: "quarantine", label: "pattern" });
    expect(again.unread().map((m) => m.id)).toEqual(["msg_ok"]);
    expect(again.unreadCount()).toBe(1);
    expect(again.quarantined().map((m) => m.id)).toEqual(["msg_q1", "msg_q2", "msg_q3"]);
    expect(again.quarantined({ peer: PEER2 }).map((m) => m.id)).toEqual(["msg_q3"]);
    expect(again.quarantined({ limit: 1 }).map((m) => m.id)).toEqual(["msg_q1"]);
    // Once read (by the quarantine read tool) they stop counting; nothing is deleted.
    again.markRead(["msg_q1"]);
    expect(again.quarantined().map((m) => m.id)).toEqual(["msg_q2", "msg_q3"]);
    expect(again.has("msg_q1")).toBe(true);
  });

  it("annotate: the message is handed off with the hook label", async () => {
    const store = new InboxStore(await tmp());
    const h = harness(store, { screen: scripted() });
    await h.core.handle(drained);
    await h.core.handle(frame("msg_a1", { body: "ANNOTATE this" }));
    expect(h.events).toEqual([expect.objectContaining({ kind: "message", hook_label: "long" })]);
    expect(store.screening("msg_a1")).toEqual({ decision: "annotate", label: "long" });
  });

  it("a throwing in-process screen quarantines (fail closed)", async () => {
    const store = new InboxStore(await tmp());
    const h = harness(store, {
      screen: async () => {
        throw new Error("hook crashed");
      },
    });
    await h.core.handle(drained);
    await h.core.handle(frame("msg_t1"));
    expect(h.events).toEqual([{ kind: "quarantined", sender: PEER, count: 1, label: "hook failed" }]);
    expect(store.screening("msg_t1")?.decision).toBe("quarantine");
  });

  it("no screen configured: delivered as before and no screened record is written (default off)", async () => {
    const dir = await tmp();
    const store = new InboxStore(dir);
    const h = harness(store);
    await h.core.handle(drained);
    await h.core.handle(frame("msg_n1", { body: "QUARANTINE would match" }));
    expect(h.events).toEqual([expect.objectContaining({ kind: "message" })]);
    expect(await readFile(join(dir, "inbox.jsonl"), "utf8")).not.toContain('"screened"');
    expect(store.screening("msg_n1")).toBeUndefined();
    expect(await h.core.screened(store.get("msg_n1")!)).toEqual({ decision: "deliver" });
  });

  it("a backlog summary counts only what was not quarantined, and names the quarantined senders once each", async () => {
    const store = new InboxStore(await tmp());
    const h = harness(store, { screen: scripted(), backlogSummaryThreshold: 2 });
    for (let i = 0; i < 4; i += 1) await h.core.handle(frame(`msg_k${i}`));
    await h.core.handle(frame("msg_kq1", { body: "QUARANTINE a" }));
    await h.core.handle(frame("msg_kq2", { body: "QUARANTINE b" }));
    await h.core.handle(drained);
    expect(h.events).toEqual([
      { kind: "quarantined", sender: PEER, count: 2, label: "pattern" },
      { kind: "backlog", count: 4 },
    ]);
  });
});

describe("restart", () => {
  it("re-screens a message that was admitted but never screened (crash before the hook ran)", async () => {
    const dir = await tmp();
    const first = harness(new InboxStore(dir)); // no hook yet, and the process dies before drained
    await first.core.handle(frame("msg_r1", { body: "QUARANTINE after restart" }));
    expect(first.events).toEqual([]);
    const screen = scripted();
    const second = harness(new InboxStore(dir), { screen });
    await second.core.handle(drained);
    expect(screen.calls.map((c) => c.id)).toEqual(["msg_r1"]);
    expect(second.events).toEqual([{ kind: "quarantined", sender: PEER, count: 1, label: "pattern" }]);
  });

  it("never re-screens a message that already has a record (crash between screening and hand-off)", async () => {
    const dir = await tmp();
    const store = new InboxStore(dir);
    store.appendMessage({ id: "msg_r2", from: PEER, body: "ANNOTATE", format: "text", posted_at: "2026-11-06T10:00:00.000Z", source: "stream" });
    store.recordScreening("msg_r2", { decision: "annotate", label: "from before" });
    const screen = scripted();
    const h = harness(new InboxStore(dir), { screen });
    await h.core.handle(drained);
    expect(screen.calls).toEqual([]);
    expect(h.events).toEqual([expect.objectContaining({ kind: "message", hook_label: "from before" })]);
  });

  it("screened() runs the hook for an unscreened message on demand (the inbox and read tools)", async () => {
    const store = new InboxStore(await tmp());
    store.appendMessage({ id: "msg_d1", from: PEER, body: "QUARANTINE pulled", format: "text", posted_at: "2026-11-06T10:00:00.000Z", source: "pull" });
    store.markNotified(["msg_d1"]);
    const screen = scripted();
    const h = harness(store, { screen });
    expect(await h.core.screened(store.get("msg_d1")!)).toEqual({ decision: "quarantine", label: "pattern" });
    expect(await h.core.screened(store.get("msg_d1")!)).toEqual({ decision: "quarantine", label: "pattern" });
    expect(screen.calls).toHaveLength(1);
  });
});

describe("message kind (notice)", () => {
  it("stores kind notice; a frame without kind, or with another value, is a message", async () => {
    const dir = await tmp();
    const store = new InboxStore(dir);
    const h = harness(store, { screen: scripted() });
    await h.core.handle(drained);
    await h.core.handle(frame("msg_k_notice", { kind: "notice" }));
    await h.core.handle(frame("msg_k_message", { kind: "message" }));
    await h.core.handle(frame("msg_k_none"));
    await h.core.handle(frame("msg_k_odd", { kind: "shout" }));
    const again = new InboxStore(dir);
    expect(again.get("msg_k_notice")?.kind).toBe("notice");
    for (const id of ["msg_k_message", "msg_k_none", "msg_k_odd"]) expect(again.get(id)?.kind).toBeUndefined();
    expect((h.events[0] as { message: { kind?: string } }).message.kind).toBe("notice");
  });

  it("the hook sees kind notice", async () => {
    const store = new InboxStore(await tmp());
    const screen = scripted();
    const h = harness(store, { screen });
    await h.core.handle(drained);
    await h.core.handle(frame("msg_kn", { kind: "notice" }));
    expect(screen.calls[0]!.kind).toBe("notice");
  });

  it("notices: record — a notice is recorded and marked handled without a push or a screen; messages unchanged", async () => {
    const store = new InboxStore(await tmp());
    const screen = scripted();
    const h = harness(store, { screen, notices: "record" });
    await h.core.handle(drained);
    await h.core.handle(frame("msg_rn", { kind: "notice", body: "QUARANTINE notice" }));
    await h.core.handle(frame("msg_rm"));
    expect(h.events.map((e) => (e.kind === "message" ? e.message.id : e.kind))).toEqual(["msg_rm"]);
    expect(screen.calls.map((c) => c.id)).toEqual(["msg_rm"]);
    expect(store.isNotified("msg_rn")).toBe(true);
    expect(store.unread().map((m) => m.id)).toEqual(["msg_rn", "msg_rm"]);
  });

  it("notices: record — a backlog of notices only wakes nothing", async () => {
    const store = new InboxStore(await tmp());
    const h = harness(store, { notices: "record", backlogSummaryThreshold: 1 });
    for (let i = 0; i < 3; i += 1) await h.core.handle(frame(`msg_bn${i}`, { kind: "notice" }));
    await h.core.handle(drained);
    expect(h.events).toEqual([]);
  });

  it("admitPulled keeps kind notice from a GET /messages item", async () => {
    const store = new InboxStore(await tmp());
    const h = harness(store);
    await h.core.admitPulled({ id: "msg_pn", from: PEER, body: "b", format: "text", posted_at: "2026-11-06T10:00:00.000Z", kind: "notice" }, { push: false });
    expect(store.get("msg_pn")?.kind).toBe("notice");
  });
});
