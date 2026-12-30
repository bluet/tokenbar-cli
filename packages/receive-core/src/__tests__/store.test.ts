// store.test.ts — InboxStore.compact(): the log is rewritten as the records that still matter and swapped in atomically.
//
// Pins: a large log of handled messages shrinks while every unread / un-notified / quarantined / declined / unscreened
// message, its screen decision and markers, every unacked gap, every sender resolution and the newest handled ids (the
// dedup window) survive; a second instance holding the old byte offset reloads after the swap without losing what is
// appended next; a corrupt log is refused and left byte for byte; the file stays 0600 and no temp file is left; a clean
// store is left as it was; appends to the old file during a compaction are carried over; opt-in auto compaction runs
// only after a clean refresh. Every mutation holds the log's write lock: a live holder (another pid, this pid, or this
// isolate) is never robbed; a dead holder's lock is taken over by an atomic rename that never removes a concurrent winner's
// lock; appends from other processes during repeated compactions are all kept; refresh() notices a rewritten prefix by
// its 64-byte tail; markers of dropped or unknown ids are pruned; gaps and messages keep disk order; a gap_acked before
// its gap still acks it; the log is 0600, a symlinked log is refused, and no .tmp / .lock / .reap file is left behind.
import { afterEach, describe, expect, it } from "bun:test";
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_KEEP_HANDLED, DEFAULT_KEEP_HANDLED_FOR_MS, InboxStore, StoreBusy, StoreCorrupt, _testing, autoCompactFrom } from "../store.ts";

const dirs: string[] = [];
afterEach(async () => {
  _testing.setWriteLockWaitMs(5_000);
  _testing.setReapHook(undefined);
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});
async function tmp(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "tb-store-compact-"));
  dirs.push(d);
  return d;
}

const PEER = "bold-eagle-7@tokenbar.me";
const OTHER = "calm-otter-3@tokenbar.me";
const FROM_ID = "0190f000-0000-7000-8000-000000000001";
const OLD = "2026-10-01T00:00:00.000Z"; // well outside the 24 h window
const msg = (id: string, o: { from?: string; admitted_at?: string } = {}) => ({
  id,
  from: o.from ?? PEER,
  body: `body of ${id} ${"x".repeat(200)}`,
  format: "text",
  posted_at: "2026-10-01T00:00:00.000Z",
  admitted_at: o.admitted_at ?? OLD,
  source: "stream" as const,
});

const lineCount = (path: string) => readFileSync(path, "utf8").split("\n").filter((l) => l.length > 0).length;
const leftovers = (dir: string) => readdirSync(dir).filter((f) => f.endsWith(".tmp") || f.endsWith(".lock") || f.includes(".reap."));
const DEAD_PID = 2 ** 30; // no such process
const mode = (path: string) => statSync(path).mode & 0o777;

/** Everything a caller can observe of a store. */
function snapshot(s: InboxStore, ids: readonly string[]) {
  return {
    count: s.messageCount,
    unread: s.unread().map((m) => m.id),
    unnotified: s.unnotified().map((m) => m.id),
    quarantined: s.quarantined().map((m) => m.id),
    declined: s.declinedUnread(),
    latestGap: s.latestGap(),
    per: ids.map((id) => ({ id, has: s.has(id), m: s.get(id), notified: s.isNotified(id), screen: s.screening(id) })),
    peer: s.fromSender(PEER, 1000).messages.map((m) => m.id),
  };
}

/** 600 handled messages, then the ones that must survive whatever their age. */
function bigStore(dir: string): InboxStore {
  const s = new InboxStore(dir);
  for (let i = 0; i < 600; i += 1) {
    const id = `msg_h${String(i).padStart(4, "0")}`;
    s.appendMessage(msg(id));
    s.recordScreening(id, { decision: "deliver" });
    s.markNotified([id]);
    s.markRead([id]);
  }
  s.appendMessage(msg("msg_unread")); // notified, never read
  s.markNotified(["msg_unread"]);
  s.appendMessage(msg("msg_unnotified")); // read through the inbox tool, hand-off still owed
  s.markRead(["msg_unnotified"]);
  s.appendMessage(msg("msg_unscreened")); // neither screened nor handed off
  s.appendMessage(msg("msg_quarantined"));
  s.recordScreening("msg_quarantined", { decision: "quarantine", label: "suspicious" });
  s.markNotified(["msg_quarantined"]);
  s.appendMessage(msg("msg_declined"));
  s.recordScreening("msg_declined", { decision: "deliver" });
  s.markNotified(["msg_declined"]);
  s.markDeclined("msg_declined", "paused");
  s.appendMessage({ ...msg("msg_by_id"), from: undefined, from_id: FROM_ID });
  s.recordSender(FROM_ID, OTHER);
  s.appendGap({ gap_id: "gap_acked_old", expired_count: 1, expired_before: OLD });
  s.markGapAcked("gap_acked_old");
  s.appendGap({ gap_id: "gap_unacked", expired_count: 3, expired_before: OLD });
  return s;
}

const MUST_KEEP = ["msg_unread", "msg_unnotified", "msg_unscreened", "msg_quarantined", "msg_declined", "msg_by_id"];

describe("InboxStore.compact", () => {
  it("shrinks a large log of handled messages and keeps every pending message, marker, gap, sender and the dedup window", async () => {
    const dir = await tmp();
    const s = bigStore(dir);
    const before = statSync(s.path).size;
    const linesBefore = lineCount(s.path);
    const pendingBefore = snapshot(s, MUST_KEEP);

    const r = s.compact({ keepHandled: 50 });
    expect(r.compacted).toBe(true);
    expect(r.droppedMessages).toBe(550);
    expect(r.bytesBefore).toBe(before);
    expect(statSync(s.path).size).toBe(r.bytesAfter);
    expect(r.bytesAfter).toBeLessThan(before / 5);
    expect(r.linesBefore).toBe(linesBefore);
    expect(lineCount(s.path)).toBe(r.linesAfter);

    for (const store of [s, new InboxStore(dir)]) {
      const now = snapshot(store, MUST_KEEP);
      expect(now.unread).toEqual(pendingBefore.unread);
      expect(now.unnotified).toEqual(pendingBefore.unnotified);
      expect(now.quarantined).toEqual(["msg_quarantined"]);
      expect(now.declined).toEqual([{ id: "msg_declined", reason: "paused", sender: PEER }]);
      expect(now.per).toEqual(pendingBefore.per);
      expect(store.senderOf(store.get("msg_by_id")!)).toBe(OTHER);
      expect(store.knowsSender(FROM_ID)).toBe(true);
      expect(store.hasGap("gap_unacked")).toBe(true);
      expect(store.latestGap()).toEqual(pendingBefore.latestGap);
      expect(store.latestGap()?.acked_at).toBeUndefined();
      // The dedup window: the newest 50 handled ids are kept with their markers, the older ones are gone.
      expect(store.messageCount).toBe(50 + MUST_KEEP.length);
      expect(store.has("msg_h0549")).toBe(false);
      for (const id of ["msg_h0550", "msg_h0599"]) {
        expect(store.has(id)).toBe(true);
        expect(store.isNotified(id)).toBe(true);
        expect(store.screening(id)).toEqual({ decision: "deliver" });
        expect(store.unread().some((m) => m.id === id)).toBe(false);
      }
      expect(store.appendMessage(msg("msg_h0599"))).toBe(false); // a redelivered recent id still deduplicates
    }
    expect(mode(s.path)).toBe(0o600);
    expect(leftovers(dir)).toEqual([]);
  }, 60_000);

  it("keeps a handled message admitted inside the retention time whatever the count", async () => {
    const dir = await tmp();
    const s = new InboxStore(dir);
    const now = Date.parse("2026-12-15T00:00:00.000Z");
    s.appendMessage(msg("msg_old"));
    s.appendMessage(msg("msg_recent", { admitted_at: "2026-12-14T23:00:00.000Z" }));
    s.appendMessage(msg("msg_bad_time", { admitted_at: "not a time" }));
    s.markNotified(["msg_old", "msg_recent", "msg_bad_time"]);
    s.markRead(["msg_old", "msg_recent", "msg_bad_time"]);
    const r = s.compact({ keepHandled: 0, keepHandledForMs: 24 * 60 * 60 * 1000, now });
    expect(r.droppedMessages).toBe(1);
    expect(s.has("msg_old")).toBe(false);
    expect(s.has("msg_recent")).toBe(true);
    expect(s.has("msg_bad_time")).toBe(true); // an unparseable time is never treated as old
  });

  it("another instance holding the old offset reloads after the swap and loses nothing appended next", async () => {
    const dir = await tmp();
    const writer = bigStore(dir);
    const reader = new InboxStore(dir); // applied up to the old end of file
    expect(reader.messageCount).toBe(600 + MUST_KEEP.length);

    expect(writer.compact({ keepHandled: 10 }).compacted).toBe(true);

    writer.appendMessage(msg("msg_after_1"));
    expect(() => reader.refresh()).not.toThrow();
    expect(reader.messageCount).toBe(10 + MUST_KEEP.length + 1);
    expect(reader.has("msg_h0000")).toBe(false);
    expect(reader.has("msg_after_1")).toBe(true);
    expect(reader.unread().map((m) => m.id)).toEqual(writer.unread().map((m) => m.id));

    // The reader appends on the new file; the writer picks it up; both agree with a fresh load.
    reader.appendMessage(msg("msg_after_2"));
    reader.markRead(["msg_unread"]);
    writer.refresh();
    for (const s of [reader, writer, new InboxStore(dir)]) {
      expect(s.unread().map((m) => m.id)).toEqual(["msg_unscreened", "msg_declined", "msg_by_id", "msg_after_1", "msg_after_2"]);
      expect(s.latestGap()?.gap_id).toBe("gap_unacked");
    }
  }, 60_000);

  it("a reader whose old offset lies past the new end of file reloads from byte 0", async () => {
    const dir = await tmp();
    const writer = bigStore(dir);
    const reader = new InboxStore(dir);
    const r = writer.compact({ keepHandled: 0 });
    expect(r.bytesAfter).toBeLessThan(r.bytesBefore); // the reader's offset is now beyond EOF
    reader.refresh();
    expect(reader.messageCount).toBe(MUST_KEEP.length);
    expect(reader.unread().map((m) => m.id)).toEqual(writer.unread().map((m) => m.id));
    expect(reader.latestGap()?.gap_id).toBe("gap_unacked");
  }, 60_000);

  it("a reader on a log truncated in place (same file, smaller) reloads from byte 0 instead of seeking past EOF", async () => {
    const dir = await tmp();
    const writer = new InboxStore(dir);
    writer.appendMessage(msg("msg_1"));
    writer.appendMessage(msg("msg_2"));
    const reader = new InboxStore(dir);
    const firstLine = `${readFileSync(writer.path, "utf8").split("\n")[0]}\n`;
    writeFileSync(writer.path, firstLine); // same inode, shorter
    reader.refresh();
    expect(reader.messageCount).toBe(1);
    expect(reader.has("msg_2")).toBe(false);
  });

  it("an append during a compaction in this isolate is refused (StoreBusy), never interleaved; it succeeds after", async () => {
    const dir = await tmp();
    const s = bigStore(dir);
    const other = new InboxStore(dir);
    let during: unknown;
    let sizeDuring = -1;
    s.compact({
      keepHandled: 5,
      beforeRename: () => {
        sizeDuring = statSync(s.path).size;
        try {
          other.appendMessage(msg("msg_late"));
        } catch (err) {
          during = err;
        }
        expect(statSync(s.path).size).toBe(sizeDuring); // nothing was written to the old log meanwhile
        expect(other.compact()).toMatchObject({ compacted: false, reason: "busy" });
      },
    });
    expect(during).toBeInstanceOf(StoreBusy);
    expect(other.appendMessage(msg("msg_late"))).toBe(true);
    other.markRead(["msg_unread"]);
    for (const store of [s, other, new InboxStore(dir)]) {
      store.refresh();
      expect(store.has("msg_late")).toBe(true);
      expect(store.unread().map((m) => m.id)).toEqual(["msg_unscreened", "msg_declined", "msg_by_id", "msg_late"]);
    }
    expect(leftovers(dir)).toEqual([]);
  }, 60_000);

  it("appends from two other processes during repeated compactions are all kept, in a complete log", async () => {
    const dir = await tmp();
    const s = new InboxStore(dir);
    s.appendMessage(msg("msg_seed"));
    const script = join(dir, "writer.ts");
    const storeTs = join(import.meta.dir, "..", "store.ts");
    writeFileSync(
      script,
      `import { InboxStore } from ${JSON.stringify(storeTs)};
const [dir, tag] = process.argv.slice(2);
const s = new InboxStore(dir);
for (let i = 0; i < 60; i += 1) {
  const id = "msg_" + tag + "_" + i;
  s.appendMessage({ id, from: "p@tokenbar.me", body: "b", format: "text", posted_at: "2026-10-01T00:00:00.000Z", source: "stream" });
  s.markNotified([id]);
  s.markRead([id]);
}
`,
    );
    const kids = ["a", "b"].map((tag) => Bun.spawn([process.execPath, script, dir, tag], { stdout: "ignore", stderr: "pipe" }));
    let done = false;
    const all = Promise.all(kids.map((k) => k.exited)).then((codes) => {
      done = true;
      return codes;
    });
    let compactions = 0;
    while (!done) {
      if (s.compact({ force: true, keepHandled: 1_000_000 }).compacted) compactions += 1;
      await Bun.sleep(2);
    }
    const codes = await all;
    for (const k of kids) expect(await new Response(k.stderr).text()).toBe("");
    expect(codes).toEqual([0, 0]);
    expect(compactions).toBeGreaterThan(0);
    s.compact({ force: true, keepHandled: 1_000_000 });
    for (const store of [s, new InboxStore(dir)]) {
      store.refresh();
      expect(store.messageCount).toBe(121);
      for (const tag of ["a", "b"]) {
        for (let i = 0; i < 60; i += 1) {
          expect(store.has(`msg_${tag}_${i}`)).toBe(true);
          expect(store.isNotified(`msg_${tag}_${i}`)).toBe(true);
        }
      }
      expect(store.unread().map((m) => m.id)).toEqual(["msg_seed"]);
    }
    expect(lineCount(s.path)).toBe(1 + 120 * 3);
    expect(leftovers(dir)).toEqual([]);
    expect(mode(s.path)).toBe(0o600);
  }, 60_000);

  it("refuses a corrupt log: StoreCorrupt, the file left byte for byte, mode 0600, no temp file", async () => {
    const dir = await tmp();
    const s = bigStore(dir);
    appendFileSync(s.path, "not json\n");
    const bytes = readFileSync(s.path);
    expect(() => s.compact({ keepHandled: 0 })).toThrow(StoreCorrupt);
    expect(readFileSync(s.path).equals(bytes)).toBe(true);
    expect(mode(s.path)).toBe(0o600);
    expect(leftovers(dir)).toEqual([]);
    expect(() => new InboxStore(dir)).toThrow(StoreCorrupt); // still fails closed for recovery
  }, 60_000);

  it("a crash before the rename leaves the old log byte for byte and removes the temp file", async () => {
    const dir = await tmp();
    const s = bigStore(dir);
    const bytes = readFileSync(s.path);
    let sawTemp: string[] = [];
    expect(() =>
      s.compact({
        keepHandled: 0,
        beforeRename: () => {
          sawTemp = readdirSync(dir).filter((f) => f.endsWith(".tmp"));
          throw new Error("crash before rename");
        },
      }),
    ).toThrow("crash before rename");
    expect(sawTemp).toHaveLength(1);
    expect(sawTemp[0]).toMatch(new RegExp(`^inbox\\.jsonl\\.compact\\.${process.pid}\\.[0-9a-f]{16}\\.tmp$`));
    expect(readFileSync(s.path).equals(bytes)).toBe(true);
    expect(leftovers(dir)).toEqual([]);
    expect(s.messageCount).toBe(600 + MUST_KEEP.length); // nothing changed in memory either
    s.appendMessage(msg("msg_next")); // the store keeps working on the old log
    expect(new InboxStore(dir).has("msg_next")).toBe(true);
  }, 60_000);

  it("a crash after the rename leaves a complete compacted log, mode 0600, no temp file", async () => {
    const dir = await tmp();
    const s = bigStore(dir);
    const before = statSync(s.path).size;
    expect(() =>
      s.compact({
        keepHandled: 0,
        afterRename: () => {
          throw new Error("crash after rename");
        },
      }),
    ).toThrow("crash after rename");
    const fresh = new InboxStore(dir);
    expect(fresh.unread().map((m) => m.id)).toEqual(["msg_unread", "msg_unscreened", "msg_declined", "msg_by_id"]);
    expect(fresh.unnotified().map((m) => m.id)).toEqual(["msg_unnotified", "msg_unscreened", "msg_by_id"]);
    expect(statSync(s.path).size).toBeLessThan(before);
    expect(leftovers(dir)).toEqual([]);
    expect(mode(s.path)).toBe(0o600);
    s.refresh(); // the compacting instance itself recovers on its next refresh
    expect(s.messageCount).toBe(MUST_KEEP.length);
  }, 60_000);

  it("is idempotent: a clean store is left as it was, and a forced rewrite loads to the same state", async () => {
    const dir = await tmp();
    const s = new InboxStore(dir);
    s.appendMessage(msg("msg_a"));
    s.appendMessage(msg("msg_b"));
    s.recordScreening("msg_b", { decision: "quarantine", label: "odd" });
    s.markNotified(["msg_a", "msg_b"]);
    s.markRead(["msg_a"]);
    s.appendGap({ gap_id: "gap_1", expired_count: 2, expired_before: OLD });
    s.markGapAcked("gap_1");
    const ids = ["msg_a", "msg_b"];
    const before = snapshot(s, ids);
    const bytes = readFileSync(s.path);

    const r = s.compact();
    expect(r).toMatchObject({ compacted: false, reason: "clean" });
    expect(readFileSync(s.path).equals(bytes)).toBe(true);
    expect(snapshot(s, ids)).toEqual(before);

    const forced = s.compact({ force: true });
    expect(forced.compacted).toBe(true);
    expect(forced.droppedMessages).toBe(0);
    const once = readFileSync(s.path);
    expect(s.compact({ force: true }).compacted).toBe(true);
    expect(readFileSync(s.path).equals(once)).toBe(true); // a fixed point
    for (const store of [s, new InboxStore(dir)]) expect(snapshot(store, ids)).toEqual(before);
    expect(mode(s.path)).toBe(0o600);
    expect(leftovers(dir)).toEqual([]);
  });

  it("no log yet: nothing to compact", async () => {
    const s = new InboxStore(await tmp());
    expect(s.compact()).toMatchObject({ compacted: false, reason: "no_file" });
  });

  it("a live lock holder (another pid, or this pid from another thread or worker) is never robbed", async () => {
    const dir = await tmp();
    const s = bigStore(dir);
    const lock = `${s.path}.lock`;
    const bytes = readFileSync(s.path);
    _testing.setWriteLockWaitMs(60);
    for (const pid of [process.ppid, process.pid]) {
      const held = JSON.stringify({ pid, token: `holder-${pid}`, at: new Date().toISOString() });
      writeFileSync(lock, held, { mode: 0o600 });
      expect(s.compact({ keepHandled: 0 })).toMatchObject({ compacted: false, reason: "busy" });
      expect(() => s.appendMessage(msg("msg_blocked"))).toThrow(StoreBusy);
      expect(() => s.markRead(["msg_unread"])).toThrow(StoreBusy);
      expect(readFileSync(lock, "utf8")).toBe(held); // never taken over or removed
      expect(readFileSync(s.path).equals(bytes)).toBe(true);
      expect(s.has("msg_blocked")).toBe(false);
    }
    unlinkSync(lock);
    expect(s.appendMessage(msg("msg_blocked"))).toBe(true);
    expect(leftovers(dir)).toEqual([]);
  }, 60_000);

  it("an unreadable lock is waited out for the grace time, then taken over", async () => {
    const dir = await tmp();
    const s = bigStore(dir);
    const lock = `${s.path}.lock`;
    writeFileSync(lock, "", { mode: 0o600 }); // a holder mid-write, or one that died before writing
    expect(s.compact({ keepHandled: 0 })).toMatchObject({ compacted: false, reason: "busy" });
    const { utimesSync } = await import("node:fs");
    const old = new Date(Date.now() - 2 * 60_000);
    utimesSync(lock, old, old);
    expect(s.compact({ keepHandled: 0 }).compacted).toBe(true);
    expect(leftovers(dir)).toEqual([]);
  }, 60_000);

  it("a dead holder's lock is taken over by an atomic rename that never removes a concurrent winner's lock", async () => {
    const dir = await tmp();
    const s = bigStore(dir);
    const lock = `${s.path}.lock`;
    const dead = JSON.stringify({ pid: DEAD_PID, token: "dead", at: "2026-01-01T00:00:00.000Z" });

    // Uncontended: the dead lock is renamed aside, checked and removed; the compaction runs.
    writeFileSync(lock, dead, { mode: 0o600 });
    expect(s.compact({ keepHandled: 50 }).compacted).toBe(true);
    expect(leftovers(dir)).toEqual([]);

    // Contended: between this contender's inspection and its rename, another one took the dead lock over and now
    // holds a live lock of its own. The rename moves the winner's lock; it is seen to be another, live file and is put
    // back; this compaction steps aside and the winner still holds its lock (its release finds its own token).
    writeFileSync(lock, dead, { mode: 0o600 });
    const winner = JSON.stringify({ pid: process.ppid, token: "winner", at: new Date().toISOString() });
    let raced = false;
    _testing.setReapHook(() => {
      if (raced) return;
      raced = true;
      unlinkSync(lock);
      writeFileSync(lock, winner, { mode: 0o600, flag: "wx" });
    });
    const bytes = readFileSync(s.path);
    expect(s.compact({ keepHandled: 0 })).toMatchObject({ compacted: false, reason: "busy" });
    expect(raced).toBe(true);
    expect(readFileSync(lock, "utf8")).toBe(winner);
    expect(readFileSync(s.path).equals(bytes)).toBe(true);
    expect(readdirSync(dir).filter((f) => f.includes(".reap."))).toEqual([]);

    // The takeover lost to another contender's rename (ENOENT): it simply tries again and gets the lock.
    unlinkSync(lock);
    writeFileSync(lock, dead, { mode: 0o600 });
    _testing.setReapHook(() => {
      _testing.setReapHook(undefined);
      unlinkSync(lock); // the other contender renamed it (and released) first
    });
    expect(s.compact({ keepHandled: 0 }).compacted).toBe(true);
    expect(leftovers(dir)).toEqual([]);
  }, 60_000);

  it("refresh() reloads from byte 0 when the bytes before its offset changed (same file, same size, still ending in a newline)", async () => {
    const dir = await tmp();
    const line = (id: string) => `${JSON.stringify({ t: "msg", ...msg(id) })}\n`;
    const read = (id: string) => `${JSON.stringify({ t: "read", id })}\n`;
    writeFileSync(join(dir, "inbox.jsonl"), line("msg_a1") + line("msg_a2") + read("msg_a1"), { mode: 0o600 });
    const reader = new InboxStore(dir);
    expect(reader.unread().map((m) => m.id)).toEqual(["msg_a2"]);
    const ino = statSync(reader.path).ino;
    const size = statSync(reader.path).size;
    // Rewritten in place: same inode, same size, still ending in a newline; one byte within the 64 before the offset
    // differs (the file a compaction-and-reuse could leave). The last byte check alone would miss it.
    writeFileSync(reader.path, line("msg_a1") + line("msg_a2") + read("msg_a2"));
    expect(statSync(reader.path).ino).toBe(ino);
    expect(statSync(reader.path).size).toBe(size);
    reader.refresh();
    expect(reader.unread().map((m) => m.id)).toEqual(["msg_a1"]);
    expect(reader.messageCount).toBe(2);
  });

  it("markers of dropped or unknown messages are pruned and never come back in a later compaction", async () => {
    const dir = await tmp();
    const s = bigStore(dir);
    // Markers for an id that was never stored (another build, a hand edit): orphans from the start.
    for (const rec of [
      { t: "screened", id: "msg_ghost", decision: "deliver" },
      { t: "notified", id: "msg_ghost" },
      { t: "read", id: "msg_ghost" },
      { t: "declined", id: "msg_ghost", reason: "paused" },
    ]) {
      appendFileSync(s.path, `${JSON.stringify(rec)}\n`);
    }
    s.compact({ keepHandled: 10 });
    const after1 = readFileSync(s.path, "utf8");
    expect(after1).not.toContain("msg_ghost");
    expect(after1).not.toContain('"msg_h0000"');
    expect(after1).not.toContain('"msg_h0589"');
    expect(after1).toContain('"msg_h0590"');
    const kept = new Set(readFileSync(s.path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.t === "msg").map((r) => r.id));
    for (const r of readFileSync(s.path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l))) {
      if (["screened", "notified", "read", "declined"].includes(r.t)) expect(kept.has(r.id)).toBe(true);
    }
    s.compact({ keepHandled: 10, force: true });
    expect(readFileSync(s.path, "utf8")).toBe(after1); // a fixed point: nothing leaks back
  }, 60_000);

  it("compacts from disk order: an instance that never refreshed rewrites every message and gap in file order", async () => {
    const dir = await tmp();
    const stale = new InboxStore(dir); // opened empty, never refreshed below
    const a = new InboxStore(dir);
    const b = new InboxStore(dir);
    a.appendMessage(msg("msg_1"));
    b.appendGap({ gap_id: "gap_1", expired_count: 1, expired_before: OLD });
    b.appendMessage(msg("msg_2"));
    a.appendMessage(msg("msg_3"));
    a.appendGap({ gap_id: "gap_2", expired_count: 2, expired_before: OLD });
    b.markGapAcked("gap_1");
    expect(stale.messageCount).toBe(0);
    expect(stale.compact({ force: true }).compacted).toBe(true);
    const recs = readFileSync(stale.path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    expect(recs.filter((r) => r.t === "msg").map((r) => r.id)).toEqual(["msg_1", "msg_2", "msg_3"]);
    expect(recs.filter((r) => r.t === "gap").map((r) => r.gap_id)).toEqual(["gap_1", "gap_2"]);
    for (const s of [stale, new InboxStore(dir)]) {
      expect(s.unread().map((m) => m.id)).toEqual(["msg_1", "msg_2", "msg_3"]);
      expect(s.latestGap()?.gap_id).toBe("gap_2");
      expect(s.latestGap()?.acked_at).toBeUndefined();
      expect(s.hasGap("gap_1")).toBe(true);
    }
  });

  it("a gap_acked line before its gap line still acks the gap, and compaction writes the gap first", async () => {
    const dir = await tmp();
    const at = "2026-10-02T00:00:00.000Z";
    const lines = [
      { t: "gap_acked", gap_id: "gap_x", at },
      { t: "gap", gap_id: "gap_x", expired_count: 4, expired_before: OLD, recorded_at: OLD },
    ];
    writeFileSync(join(dir, "inbox.jsonl"), lines.map((l) => `${JSON.stringify(l)}\n`).join(""), { mode: 0o600 });
    const s = new InboxStore(dir);
    expect(s.latestGap()).toEqual({ gap_id: "gap_x", expired_count: 4, expired_before: OLD, recorded_at: OLD, acked_at: at });
    s.compact({ force: true });
    const recs = readFileSync(s.path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    expect(recs.map((r) => r.t)).toEqual(["gap", "gap_acked"]);
    expect(new InboxStore(dir).latestGap()?.acked_at).toBe(at);
  });

  it("refuses a symlinked log (O_NOFOLLOW) and leaves its target untouched", async () => {
    const dir = await tmp();
    const elsewhere = await tmp();
    const target = join(elsewhere, "target.jsonl");
    writeFileSync(target, `${JSON.stringify({ t: "msg", ...msg("msg_t") })}\n`, { mode: 0o644 });
    const before = readFileSync(target);
    symlinkSync(target, join(dir, "inbox.jsonl"));
    expect(() => new InboxStore(dir)).toThrow();
    expect(readFileSync(target).equals(before)).toBe(true);
    expect(statSync(target).mode & 0o777).toBe(0o644);
    expect(leftovers(dir)).toEqual([]);
  });

  it("the torn-line repair on load runs under the write lock: deferred while a live holder has it", async () => {
    const dir = await tmp();
    const w = new InboxStore(dir);
    w.appendMessage(msg("msg_1"));
    appendFileSync(w.path, '{"t":"msg","id":"msg_2","bo'); // a writer mid-line
    const lock = `${w.path}.lock`;
    writeFileSync(lock, JSON.stringify({ pid: process.ppid, token: "writer", at: new Date().toISOString() }), { mode: 0o600 });
    _testing.setWriteLockWaitMs(40);
    const size = statSync(w.path).size;
    const r = new InboxStore(dir);
    expect(r.has("msg_1")).toBe(true);
    expect(statSync(w.path).size).toBe(size); // not truncated while another writer holds the log
    unlinkSync(lock);
    const r2 = new InboxStore(dir); // now repaired, on the locked fd
    expect(r2.has("msg_2")).toBe(false);
    expect(readFileSync(w.path, "utf8").endsWith("\n")).toBe(true);
    expect(statSync(w.path).size).toBeLessThan(size);
    expect(mode(w.path)).toBe(0o600);
    expect(leftovers(dir)).toEqual([]);
  });

  it("opt-in auto compaction runs after a clean refresh past the threshold, never on a corrupt log", async () => {
    const dir = await tmp();
    const auto = { maxBytes: 1 << 30, maxRedundant: 500, keepHandled: 20 };
    bigStore(dir);
    const before = statSync(join(dir, "inbox.jsonl")).size;
    const s = new InboxStore(dir, { autoCompact: auto });
    expect(statSync(s.path).size).toBe(before); // the constructor never compacts
    s.refresh();
    expect(statSync(s.path).size).toBeLessThan(before);
    expect(s.messageCount).toBe(20 + MUST_KEEP.length);
    expect(s.unread().map((m) => m.id)).toEqual(["msg_unread", "msg_unscreened", "msg_declined", "msg_by_id"]);
    expect(leftovers(dir)).toEqual([]);

    const dir2 = await tmp();
    bigStore(dir2);
    const c = new InboxStore(dir2, { autoCompact: auto });
    appendFileSync(c.path, "not json\n");
    const bytes = readFileSync(c.path);
    expect(() => c.refresh()).toThrow(StoreCorrupt);
    expect(readFileSync(c.path).equals(bytes)).toBe(true);
    expect(leftovers(dir2)).toEqual([]);

    const dir3 = await tmp();
    bigStore(dir3);
    const plain = new InboxStore(dir3); // default: off
    const size = statSync(plain.path).size;
    plain.refresh();
    expect(statSync(plain.path).size).toBe(size);
  }, 60_000);

  it("auto compaction leaves a log with nothing to drop alone, however large", async () => {
    const dir = await tmp();
    const w = new InboxStore(dir);
    for (let i = 0; i < 600; i += 1) w.appendMessage(msg(`msg_u${i}`)); // all unread: nothing can go
    const s = new InboxStore(dir, { autoCompact: { maxBytes: 1024, maxRedundant: 100 } });
    const bytes = readFileSync(s.path);
    s.refresh();
    expect(readFileSync(s.path).equals(bytes)).toBe(true);
    expect(s.unreadCount()).toBe(600);
  }, 60_000);
});

describe("autoCompactFrom (TOKENBAR_INBOX_COMPACT / _KEEP_HANDLED / _KEEP_HOURS, OpenClaw inboxCompact)", () => {
  const defaults = { keepHandled: DEFAULT_KEEP_HANDLED, keepHandledForMs: DEFAULT_KEEP_HANDLED_FOR_MS };

  it("is on by default with 200 handled messages and 24 h", () => {
    expect(autoCompactFrom()).toEqual(defaults);
    expect(autoCompactFrom({ enabled: undefined })).toEqual(defaults);
    expect(DEFAULT_KEEP_HANDLED).toBe(200);
    expect(DEFAULT_KEEP_HANDLED_FOR_MS).toBe(24 * 60 * 60 * 1000);
  });

  it("is off only for false, 0, '0', 'false', 'off' or 'no'", () => {
    for (const off of [false, 0, "0", "false", "off", "no", " OFF ", "False"]) expect(autoCompactFrom({ enabled: off })).toBe(false);
    for (const on of [true, "1", "true", "on", "yes", "", "maybe", "of", null]) expect(autoCompactFrom({ enabled: on })).toEqual(defaults);
  });

  it("takes a custom count and hours", () => {
    expect(autoCompactFrom({ keepHandled: "50", keepHours: "1.5" })).toEqual({ keepHandled: 50, keepHandledForMs: 1.5 * 3600 * 1000 });
    expect(autoCompactFrom({ keepHandled: 0, keepHours: 0 })).toEqual({ keepHandled: 0, keepHandledForMs: 0 });
  });

  it("an invalid count or hours means the default (fail-safe: never drops more than the defaults would)", () => {
    for (const bad of ["-1", "1.5", "abc", "1e400", -3, 2.5, Number.NaN, true, {}, [], "Infinity"]) {
      expect(autoCompactFrom({ keepHandled: bad }).valueOf()).toEqual(defaults);
    }
    for (const bad of ["-1", "abc", "Infinity", Number.POSITIVE_INFINITY, Number.NaN, -0.5, true, {}]) {
      expect(autoCompactFrom({ keepHours: bad })).toEqual(defaults);
    }
  });

  it("a store given autoCompact: {} compacts after a clean refresh with the defaults; false never does", async () => {
    const dir = await tmp();
    bigStore(dir);
    const size = statSync(join(dir, "inbox.jsonl")).size;
    const off = new InboxStore(dir, { autoCompact: autoCompactFrom({ enabled: "off" }) });
    expect(off.autoCompacting).toBe(false);
    off.refresh();
    expect(statSync(off.path).size).toBe(size);
    const on = new InboxStore(dir, { autoCompact: {} });
    expect(on.autoCompacting).toBe(true);
    on.refresh();
    expect(statSync(on.path).size).toBeLessThan(size);
    expect(on.messageCount).toBe(200 + MUST_KEEP.length); // the default count; every handled message is older than 24 h
    expect(existsSync(`${on.path}.lock`)).toBe(false);
  }, 60_000);
});
