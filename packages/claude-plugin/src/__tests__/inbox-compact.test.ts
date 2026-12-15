// inbox-compact.test.ts — the session-CLI waker's inbox auto-compaction setting (config.ts resolveInboxCompact).
//
// Pins: on by default (200 handled messages, 24 h); TOKENBAR_INBOX_COMPACT=0/false/off/no turns it off; a custom count
// and hours are taken; an invalid count or hours means the default (fail-safe); an unexpanded `${...}` placeholder is
// unset; a store opened with the resolved value compacts (or not) after a clean refresh.
import { afterEach, describe, expect, it } from "bun:test";
import { statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InboxStore } from "@tokenbar/receive-core";
import { resolveInboxCompact } from "../config.ts";

const DEFAULTS = { keepHandled: 200, keepHandledForMs: 24 * 60 * 60 * 1000 };
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe("resolveInboxCompact (TOKENBAR_INBOX_COMPACT / _KEEP_HANDLED / _KEEP_HOURS)", () => {
  it("is on by default with the defaults", () => {
    expect(resolveInboxCompact({})).toEqual(DEFAULTS);
    expect(resolveInboxCompact({ TOKENBAR_INBOX_COMPACT: "${user_config.inbox_compact}" })).toEqual(DEFAULTS);
  });

  it("is off for 0, false, off or no; on for anything else", () => {
    for (const v of ["0", "false", "off", "no", "OFF"]) expect(resolveInboxCompact({ TOKENBAR_INBOX_COMPACT: v })).toBe(false);
    for (const v of ["1", "true", "on", "yes", "ofwhen"]) expect(resolveInboxCompact({ TOKENBAR_INBOX_COMPACT: v })).toEqual(DEFAULTS);
  });

  it("takes a custom count and hours", () => {
    expect(resolveInboxCompact({ TOKENBAR_INBOX_KEEP_HANDLED: "25", TOKENBAR_INBOX_KEEP_HOURS: "0.5" })).toEqual({ keepHandled: 25, keepHandledForMs: 30 * 60 * 1000 });
  });

  it("an invalid count or hours fails safe to the defaults", () => {
    for (const v of ["-1", "2.5", "many", "Infinity"]) expect(resolveInboxCompact({ TOKENBAR_INBOX_KEEP_HANDLED: v })).toEqual(DEFAULTS);
    for (const v of ["-1", "soon", "Infinity", "NaN"]) expect(resolveInboxCompact({ TOKENBAR_INBOX_KEEP_HOURS: v })).toEqual(DEFAULTS);
  });

  it("the waker's store follows it: compacts after a clean refresh when on, never when off", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tb-claude-compact-"));
    dirs.push(dir);
    const w = new InboxStore(dir);
    for (let i = 0; i < 40; i += 1) {
      const id = `msg_${i}`;
      w.appendMessage({ id, from: "p@tokenbar.me", body: "x".repeat(100), format: "text", posted_at: "t", admitted_at: "2026-01-01T00:00:00.000Z", source: "stream" });
      w.markNotified([id]);
      w.markRead([id]);
    }
    const size = statSync(w.path).size;
    const off = new InboxStore(dir, { autoCompact: resolveInboxCompact({ TOKENBAR_INBOX_COMPACT: "off" }) });
    off.refresh();
    expect(statSync(w.path).size).toBe(size);
    const auto = resolveInboxCompact({ TOKENBAR_INBOX_KEEP_HANDLED: "5" });
    const on = new InboxStore(dir, { autoCompact: auto === false ? false : { ...auto, maxRedundant: 10 } });
    on.refresh();
    expect(statSync(w.path).size).toBeLessThan(size);
    expect(on.messageCount).toBe(5);
  });
});
