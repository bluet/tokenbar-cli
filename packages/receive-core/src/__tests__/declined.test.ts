// declined.test.ts — the durable declined list in the local store (steering "Declined turns (2026-11-05)",
// open item closed 2026-11-06): a message the host declined to start a turn for stays listed across a restart
// until a read tool returns it.
//
// Pins: `{t:"declined", id, reason}` survives a reopen; the list carries id, reason and the sender address; a
// returned body (`{t:"read", id}`, the record tokenbar_quarantine_read already writes) stops listing it, also
// after a reopen; one id is never listed twice; an older store without these records loads unchanged.
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InboxStore } from "../store.ts";

const PEER = "bold-eagle-7@tokenbar.me";
const PEER2 = "calm-otter-12@tokenbar.me";
const LOOP = "drop: bot-loop-protection";

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});
async function tmp(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "tb-store-declined-"));
  dirs.push(d);
  return d;
}

function admit(store: InboxStore, id: string, from: string): void {
  store.appendMessage({ id, from, body: `body of ${id}`, format: "text", posted_at: "2026-11-05T10:00:00.000Z", source: "stream" });
}

describe("store: declined list", () => {
  it("survives a reopen with id, reason and sender, in decline order", async () => {
    const dir = await tmp();
    const s = new InboxStore(dir);
    admit(s, "m1", PEER);
    admit(s, "m2", PEER2);
    admit(s, "m3", PEER);
    s.markDeclined("m3", LOOP);
    s.markDeclined("m1", "observeOnly: ingress-policy");
    s.markDeclined("m2", LOOP);
    const want = [
      { id: "m3", reason: LOOP, sender: PEER },
      { id: "m1", reason: "observeOnly: ingress-policy", sender: PEER },
      { id: "m2", reason: LOOP, sender: PEER2 },
    ];
    expect(s.declinedUnread()).toEqual(want);
    expect(new InboxStore(dir).declinedUnread()).toEqual(want);
  });

  it("a read stops listing it, durably", async () => {
    const dir = await tmp();
    const s = new InboxStore(dir);
    admit(s, "m1", PEER);
    admit(s, "m2", PEER);
    s.markDeclined("m1", LOOP);
    s.markDeclined("m2", LOOP);
    s.markRead(["m1"]);
    expect(s.declinedUnread().map((d) => d.id)).toEqual(["m2"]);
    expect(new InboxStore(dir).declinedUnread().map((d) => d.id)).toEqual(["m2"]);
  });

  it("a second decline of one id writes nothing and lists it once", async () => {
    const dir = await tmp();
    const s = new InboxStore(dir);
    admit(s, "m1", PEER);
    s.markDeclined("m1", LOOP);
    const size = (await readFile(s.path, "utf8")).length;
    s.markDeclined("m1", LOOP);
    s.markDeclined("m1", "observeOnly: other");
    expect((await readFile(s.path, "utf8")).length).toBe(size);
    expect(new InboxStore(dir).declinedUnread()).toEqual([{ id: "m1", reason: LOOP, sender: PEER }]);
  });

  it("lists nothing for an id the store does not hold, or one without a sender address", async () => {
    const s = new InboxStore(await tmp());
    s.appendMessage({ id: "m1", from_id: "0190f000-0000-7000-8000-000000000001", body: "x", format: "text", posted_at: "2026-11-05T10:00:00.000Z", source: "stream" });
    s.markDeclined("m1", LOOP);
    s.markDeclined("gone", LOOP);
    expect(s.declinedUnread()).toEqual([]);
  });

  it("an older store file without declined records loads unchanged", async () => {
    const dir = await tmp();
    const lines = [
      { t: "msg", id: "m1", from: PEER, body: "old", format: "text", posted_at: "2026-11-01T10:00:00.000Z", admitted_at: "2026-11-01T10:00:00.100Z", source: "stream" },
      { t: "notified", id: "m1" },
      { t: "read", id: "m1" },
      { t: "gap", gap_id: "gap_1", expired_count: 2, expired_before: "2026-11-01T00:00:00.000Z", recorded_at: "2026-11-01T10:00:01.000Z" },
    ];
    const text = `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`;
    await writeFile(join(dir, "inbox.jsonl"), text, { mode: 0o600 });
    const s = new InboxStore(dir);
    expect(s.get("m1")?.body).toBe("old");
    expect(s.isNotified("m1")).toBe(true);
    expect(s.declinedUnread()).toEqual([]);
    expect(s.latestGap()?.gap_id).toBe("gap_1");
    expect(await readFile(join(dir, "inbox.jsonl"), "utf8")).toBe(text);
  });
});
