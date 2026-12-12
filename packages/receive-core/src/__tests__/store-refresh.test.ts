// store-refresh.test.ts — InboxStore.refresh(): a second process on one state directory sees what the first appends.
//
// The session-CLI waker (claude-plugin wake.ts) is the account's stream consumer and admits messages; the MCP
// server inside the runtime does not dial and reads the same store (steering "Session-CLI waker (2026-11-06)").
// Pins: interleaved appends from two store instances on one file, a consistent reload on both sides, a fresh load
// that agrees, idempotent re-reads of a store's own lines, and a partial last line (another process mid-append)
// that is neither applied nor truncated.
import { afterEach, describe, expect, it } from "bun:test";
import { appendFileSync, readFileSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InboxStore, StoreCorrupt } from "../store.ts";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});
async function tmp(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "tb-store-refresh-"));
  dirs.push(d);
  return d;
}

const PEER = "bold-eagle-7@tokenbar.me";
const msg = (id: string, body = `body of ${id}`) => ({ id, from: PEER, body, format: "text", posted_at: "2026-11-06T10:00:00.000Z", source: "stream" as const });

describe("InboxStore.refresh", () => {
  it("interleaved appends from two instances: both reload consistently, and a fresh load agrees", async () => {
    const dir = await tmp();
    const reader = new InboxStore(dir); // the MCP server, opened first (empty)
    const waker = new InboxStore(dir);
    waker.appendMessage(msg("msg_1"));
    waker.markNotified(["msg_1"]);
    expect(reader.has("msg_1")).toBe(false); // not yet refreshed
    reader.refresh();
    expect(reader.unread().map((m) => m.id)).toEqual(["msg_1"]);
    reader.markRead(["msg_1"]); // the agent read it through tokenbar_inbox
    waker.appendMessage(msg("msg_2"));
    reader.appendMessage({ ...msg("msg_3"), source: "pull" }); // the reader's own pull path
    waker.appendMessage(msg("msg_4"));
    reader.refresh();
    waker.refresh();
    for (const s of [reader, waker, new InboxStore(dir)]) {
      expect(s.unread().map((m) => m.id)).toEqual(["msg_2", "msg_3", "msg_4"]);
      expect(s.isNotified("msg_1")).toBe(true);
      expect(s.messageCount).toBe(4);
    }
  });

  it("re-reading a store's own lines changes nothing (gaps included)", async () => {
    const dir = await tmp();
    const s = new InboxStore(dir);
    s.appendMessage(msg("msg_a"));
    s.appendGap({ gap_id: "gap_1", expired_count: 2, expired_before: "2026-11-06T09:00:00.000Z" });
    s.markGapAcked("gap_1");
    s.refresh();
    s.refresh();
    expect(s.messageCount).toBe(1);
    expect(s.unread().map((m) => m.id)).toEqual(["msg_a"]);
    expect(s.latestGap()?.gap_id).toBe("gap_1");
    expect(s.latestGap()?.acked_at).toBeDefined();
  });

  it("a partial last line (another process mid-append) is not applied and not truncated; applied once complete", async () => {
    const dir = await tmp();
    const reader = new InboxStore(dir);
    const writer = new InboxStore(dir);
    writer.appendMessage(msg("msg_x"));
    const line = JSON.stringify({ t: "msg", ...msg("msg_y"), admitted_at: "2026-11-06T10:00:01.000Z" });
    appendFileSync(writer.path, line.slice(0, 20));
    const sizeWithPartial = statSync(writer.path).size;
    reader.refresh();
    expect(reader.has("msg_x")).toBe(true);
    expect(reader.has("msg_y")).toBe(false);
    expect(statSync(writer.path).size).toBe(sizeWithPartial); // never truncated by a reader's refresh
    appendFileSync(writer.path, `${line.slice(20)}\n`);
    reader.refresh();
    expect(reader.has("msg_y")).toBe(true);
    expect(readFileSync(writer.path, "utf8").endsWith("\n")).toBe(true);
  });

  it("a corrupt complete line fails closed", async () => {
    const dir = await tmp();
    const reader = new InboxStore(dir);
    new InboxStore(dir).appendMessage(msg("msg_ok"));
    appendFileSync(reader.path, "not json\n");
    expect(() => reader.refresh()).toThrow(StoreCorrupt);
  });

  it("no file yet: refresh is a no-op", async () => {
    const s = new InboxStore(await tmp());
    s.refresh();
    expect(s.messageCount).toBe(0);
  });
});
