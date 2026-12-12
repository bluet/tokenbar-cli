// pending-contacts.test.ts — a held send becomes a contact only when the server attests its release (no-human Stage 2,
// finding 1; receive-core pending-contacts.ts).
//
// Pins: the store keeps (message_id → peer) in a 0600 file, re-read from disk, oldest first per peer, capped, and drops
// an entry after the held TTL (7 days). applyPendingStatus: released/delivered → contact recorded and that peer's
// entries cleared; held → kept; not_found → dropped, never recorded; an id that is not pending → nothing. A status naming
// another recipient records nothing. confirmPendingContact: checks oldest first until one records, fails closed on an
// error or a timeout (no record), and is a no-op without a pending entry (no call).
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { statSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContactedStore } from "../contacted.ts";
import {
  PENDING_CONTACT_TTL_MS,
  PENDING_CONTACTS_FILE,
  PendingContactStore,
  applyPendingStatus,
  confirmPendingContact,
} from "../pending-contacts.ts";
import type { TokenbarApi } from "../api.ts";

const X = "bold-eagle-7@tokenbar.me";
const Y = "quiet-owl-2@tokenbar.me";

let dir: string;
let clock: number;
const pending = (max?: number) => new PendingContactStore(dir, { now: () => clock, ...(max !== undefined ? { max } : {}) });
const contacted = () => new ContactedStore(dir, { now: () => clock });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "tb-pending-"));
  clock = Date.parse("2026-11-08T00:00:00Z");
});
afterEach(async () => rm(dir, { recursive: true, force: true }));

/** A TokenbarApi stand-in answering GET /messages/{id}/status from a table (status, body), counting calls. */
function fakeApi(answers: Record<string, { status: number; body?: unknown } | "hang" | "throw">): { api: TokenbarApi; calls: string[] } {
  const calls: string[] = [];
  const api = {
    async call(method: string, path: string) {
      calls.push(`${method} ${path}`);
      const id = /^\/messages\/([^/]+)\/status$/.exec(path)?.[1] ?? "";
      const a = answers[id] ?? { status: 404 };
      if (a === "hang") return new Promise(() => undefined);
      if (a === "throw") throw new Error("network down");
      return { status: a.status, body: a.body ?? null, headers: new Headers() };
    },
  } as unknown as TokenbarApi;
  return { api, calls };
}

describe("PendingContactStore", () => {
  it("keeps a held send in a 0600 file, re-read by another instance, and refuses a bad id or address", () => {
    expect(pending().add(X, "msg_a1")).toBe(true);
    expect(statSync(join(dir, PENDING_CONTACTS_FILE)).mode & 0o777).toBe(0o600);
    expect(pending().get("msg_a1")).toEqual({ message_id: "msg_a1", peer: X, at: clock });
    expect(pending().add("not an address", "msg_a2")).toBe(false);
    expect(pending().add(X, "nope")).toBe(false);
    expect(pending().forPeer(X).map((e) => e.message_id)).toEqual(["msg_a1"]);
  });

  it("lists a peer's entries oldest first, case-insensitively", () => {
    const p = pending();
    p.add(X, "msg_new");
    clock -= 1000;
    p.add(X.toUpperCase(), "msg_old");
    p.add(Y, "msg_y");
    expect(p.forPeer(X).map((e) => e.message_id)).toEqual(["msg_old", "msg_new"]);
  });

  it("drops an entry once the held TTL (7 days) has passed", () => {
    pending().add(X, "msg_a1");
    clock += PENDING_CONTACT_TTL_MS - 1;
    expect(pending().get("msg_a1")).toBeDefined();
    clock += 1;
    expect(pending().get("msg_a1")).toBeUndefined();
    expect(pending().forPeer(X)).toEqual([]);
  });

  it("keeps the newest entries up to the cap; a corrupt file reads as empty", () => {
    const p = pending(2);
    p.add(X, "msg_1");
    clock += 1;
    p.add(X, "msg_2");
    clock += 1;
    p.add(Y, "msg_3");
    expect(p.get("msg_1")).toBeUndefined();
    expect(p.get("msg_3")).toBeDefined();
    writeFileSync(join(dir, PENDING_CONTACTS_FILE), "{not json");
    expect(p.forPeer(Y)).toEqual([]);
  });
});

describe("applyPendingStatus (the server's attestation decides)", () => {
  it("released records the contact and clears that peer's entries; delivered does too", () => {
    const p = pending();
    const c = contacted();
    p.add(X, "msg_a1");
    p.add(X, "msg_a2");
    expect(applyPendingStatus(p, c, "msg_a1", "released", X)).toBe("recorded");
    expect(c.has(X)).toBe(true);
    expect(p.forPeer(X)).toEqual([]);
    p.add(Y, "msg_y");
    expect(applyPendingStatus(p, c, "msg_y", "delivered")).toBe("recorded");
    expect(c.has(Y)).toBe(true);
  });

  it("held keeps waiting; not_found drops and never records; an unknown id or a foreign recipient does nothing", () => {
    const p = pending();
    const c = contacted();
    p.add(X, "msg_a1");
    expect(applyPendingStatus(p, c, "msg_a1", "held")).toBe("held");
    expect(p.get("msg_a1")).toBeDefined();
    expect(applyPendingStatus(p, c, "msg_a1", "released", Y)).toBe("none");
    expect(c.has(X)).toBe(false);
    expect(applyPendingStatus(p, c, "msg_a1", "not_found")).toBe("dropped");
    expect(p.get("msg_a1")).toBeUndefined();
    expect(c.has(X)).toBe(false);
    expect(applyPendingStatus(p, c, "msg_never", "released")).toBe("none");
    expect(c.has(X)).toBe(false);
  });
});

describe("confirmPendingContact (before the turn gate)", () => {
  it("no pending entry: no call, no record", async () => {
    const { api, calls } = fakeApi({});
    expect(await confirmPendingContact(api, pending(), contacted(), X)).toBe(false);
    expect(calls).toEqual([]);
  });

  it("checks oldest first: a 404 entry is dropped, the next released one records the contact", async () => {
    const p = pending();
    p.add(X, "msg_old");
    clock += 1;
    p.add(X, "msg_new");
    const { api, calls } = fakeApi({ msg_old: { status: 404 }, msg_new: { status: 200, body: { message_id: "msg_new", to: X, state: "released", at: "t" } } });
    const c = contacted();
    const logged: Array<[string, Record<string, unknown> | undefined]> = [];
    expect(await confirmPendingContact(api, p, c, X, { log: (e, f) => logged.push([e, f]) })).toBe(true);
    expect(calls).toEqual(["GET /messages/msg_old/status", "GET /messages/msg_new/status"]);
    // The same event and fields as a tokenbar_message_status check, with via naming the path (rerun finding 4).
    expect(logged).toEqual([
      ["pending_contact_checked", { message_id: "msg_old", peer: X.toLowerCase(), state: "not_found", outcome: "dropped", via: "gate" }],
      ["pending_contact_checked", { message_id: "msg_new", peer: X.toLowerCase(), state: "released", outcome: "recorded", via: "gate" }],
    ]);
    expect(c.has(X)).toBe(true);
    expect(p.forPeer(X)).toEqual([]);
  });

  it("still held: no record, the entry stays for the next message", async () => {
    const p = pending();
    p.add(X, "msg_a1");
    const { api } = fakeApi({ msg_a1: { status: 200, body: { to: X, state: "held" } } });
    const c = contacted();
    expect(await confirmPendingContact(api, p, c, X)).toBe(false);
    expect(c.has(X)).toBe(false);
    expect(p.get("msg_a1")).toBeDefined();
  });

  it("fails closed on a server error, a thrown request and a timeout", async () => {
    const p = pending();
    p.add(X, "msg_a1");
    const c = contacted();
    const logs: string[] = [];
    const log = (e: string) => logs.push(e);
    expect(await confirmPendingContact(fakeApi({ msg_a1: { status: 503 } }).api, p, c, X, { log })).toBe(false);
    expect(await confirmPendingContact(fakeApi({ msg_a1: "throw" }).api, p, c, X, { log })).toBe(false);
    const started = Date.now();
    expect(await confirmPendingContact(fakeApi({ msg_a1: "hang" }).api, p, c, X, { timeoutMs: 50, log })).toBe(false);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(c.has(X)).toBe(false);
    expect(p.get("msg_a1")).toBeDefined();
    expect(logs).toContain("pending_contact_timeout");
    expect(logs.filter((l) => l === "pending_contact_check_failed").length).toBe(2);
  });
});
