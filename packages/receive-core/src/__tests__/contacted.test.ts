// contacted.test.ts — the client-side contacted record and the local turn gate (D48 admit_if.is_potential_reply mirror).
//
// Pins: a recorded address admits for 30 days and no longer; blocklisted always loses; the allowlist still admits; the
// record is durable in the state dir (0600), re-read from disk (another process's write is seen), capped by recency,
// and a corrupt file reads as empty. The lead names such a sender as a contacted peer, never "allowlisted".
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AllowlistMirror } from "../allowlist.ts";
import { CONTACT_REPLY_WINDOW_MS, CONTACTED_FILE, CONTACTED_NOTE, ContactedStore, contactedPeer, senderAdmission } from "../contacted.ts";

const X = "bold-eagle-7@tokenbar.me";
const Y = "quiet-owl-2@tokenbar.me";
const HOLD = [{ type: "allowlist", addresses: [], on_miss: "hold", admit_if: { is_potential_reply: true } }];

let dir: string;
let clock: number;
const store = (max?: number) => new ContactedStore(dir, { now: () => clock, ...(max !== undefined ? { max } : {}) });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "tb-contacted-"));
  clock = Date.parse("2026-11-08T00:00:00Z");
});
afterEach(async () => rm(dir, { recursive: true, force: true }));

describe("ContactedStore", () => {
  it("records an address (case-insensitive) in a 0600 file and admits it within 30 days only", () => {
    const s = store();
    expect(s.has(X)).toBe(false);
    expect(s.record(X.toUpperCase())).toBe(true);
    expect(s.has(X)).toBe(true);
    expect(statSync(join(dir, CONTACTED_FILE)).mode & 0o777).toBe(0o600);
    clock += CONTACT_REPLY_WINDOW_MS - 1;
    expect(s.has(X)).toBe(true);
    clock += 1;
    expect(s.has(X)).toBe(false);
  });

  it("refuses a non-address and never records it", () => {
    const s = store();
    expect(s.record("not an address")).toBe(false);
    expect(s.record("")).toBe(false);
    expect(s.has("not an address")).toBe(false);
  });

  it("re-reads the file on every lookup, so a write from another process is seen", () => {
    const reader = store();
    expect(reader.has(X)).toBe(false);
    store().record(X);
    expect(reader.has(X)).toBe(true);
  });

  it("keeps the newest entries up to the cap and prunes expired ones on write", () => {
    const s = store(2);
    s.record(X);
    clock += 1000;
    s.record(Y);
    clock += 1000;
    s.record("third-fox-3@tokenbar.me");
    expect(s.has(X)).toBe(false);
    expect(s.has(Y)).toBe(true);
    clock += CONTACT_REPLY_WINDOW_MS;
    s.record(X);
    expect(Object.keys(JSON.parse(readFileSync(join(dir, CONTACTED_FILE), "utf8")))).toEqual([X]);
  });

  it("reads a corrupt or foreign file as empty (fail closed) and drops non-address keys", () => {
    writeFileSync(join(dir, CONTACTED_FILE), "{not json");
    expect(store().has(X)).toBe(false);
    writeFileSync(join(dir, CONTACTED_FILE), JSON.stringify({ [X]: "yesterday", "not-an-address": clock, [Y]: clock }));
    expect(store().has(X)).toBe(false);
    expect(store().has(Y)).toBe(true);
  });

  it("keeps a record in memory when no state dir is given", () => {
    const s = new ContactedStore(null, { now: () => clock });
    s.record(X);
    expect(s.has(X)).toBe(true);
    expect(s.path).toBeNull();
  });
});

describe("senderAdmission (the local turn gate)", () => {
  it("allowlisted wins; contacted admits off the list on hold, deny and open accounts; neither admits nothing", () => {
    const s = store();
    s.record(X);
    for (const rules of [HOLD, [{ type: "allowlist", addresses: [] }], []]) {
      const m = new AllowlistMirror();
      m.setRules(rules);
      expect(senderAdmission(m, s, X)).toBe("contacted");
      expect(senderAdmission(m, s, Y)).toBeNull();
    }
    const m = new AllowlistMirror();
    m.setRules([{ type: "allowlist", addresses: [Y], on_miss: "hold" }]);
    expect(senderAdmission(m, s, Y)).toBe("allowlisted");
    expect(senderAdmission(m, null, X)).toBeNull();
    expect(senderAdmission(m, s, undefined)).toBeNull();
  });

  it("a blocklisted address never passes, contacted or not", () => {
    const s = store();
    s.record(X);
    const m = new AllowlistMirror();
    m.setRules([...HOLD, { type: "blocklist", addresses: [X.toUpperCase()] }]);
    expect(m.blocks(X)).toBe(true);
    expect(senderAdmission(m, s, X)).toBeNull();
  });

  it("an expired record no longer admits", () => {
    const s = store();
    s.record(X);
    clock += CONTACT_REPLY_WINDOW_MS + 1;
    const m = new AllowlistMirror();
    m.setRules(HOLD);
    expect(senderAdmission(m, s, X)).toBeNull();
  });

  it("the lead names a contacted peer and says why, never 'allowlisted'", () => {
    expect(contactedPeer(X)).toBe(`contacted peer ${X} (${CONTACTED_NOTE})`);
    expect(contactedPeer(X)).not.toContain("allowlisted");
  });
});
