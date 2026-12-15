// inbox-compact.test.ts — `channels.tokenbar.inboxCompact` (config.ts inboxCompactOf), the account's inbox
// auto-compaction.
//
// Pins: on by default (200 handled messages, 24 h); false or {enabled: false} turns it off; true keeps the defaults; a
// custom keepHandled / keepHours is taken; an account's setting replaces the top-level one; an invalid value fails safe
// to the defaults.
import { describe, expect, it } from "bun:test";
import { inboxCompactOf } from "../config.ts";

const DEFAULTS = { keepHandled: 200, keepHandledForMs: 24 * 60 * 60 * 1000 };
const cfg = (tokenbar: Record<string, unknown>) => ({ channels: { tokenbar } }) as never;

describe("inboxCompactOf", () => {
  it("is on with the defaults when unset, true, or no section at all", () => {
    expect(inboxCompactOf(undefined)).toEqual(DEFAULTS);
    expect(inboxCompactOf(cfg({}))).toEqual(DEFAULTS);
    expect(inboxCompactOf(cfg({ inboxCompact: true }))).toEqual(DEFAULTS);
    expect(inboxCompactOf(cfg({ inboxCompact: {} }))).toEqual(DEFAULTS);
  });

  it("false, 0, 'off', or {enabled: false} turns it off", () => {
    for (const v of [false, 0, "off", "0", "false", "no"]) expect(inboxCompactOf(cfg({ inboxCompact: v }))).toBe(false);
    expect(inboxCompactOf(cfg({ inboxCompact: { enabled: false, keepHandled: 10 } }))).toBe(false);
    expect(inboxCompactOf(cfg({ inboxCompact: { enabled: 0 } }))).toBe(false);
    expect(inboxCompactOf(cfg({ inboxCompact: { enabled: true } }))).toEqual(DEFAULTS);
  });

  it("takes a custom count and hours", () => {
    expect(inboxCompactOf(cfg({ inboxCompact: { keepHandled: 30, keepHours: 2 } }))).toEqual({ keepHandled: 30, keepHandledForMs: 2 * 3600 * 1000 });
    expect(inboxCompactOf(cfg({ inboxCompact: { keepHandled: 0, keepHours: 0 } }))).toEqual({ keepHandled: 0, keepHandledForMs: 0 });
  });

  it("an account's setting replaces the top-level one", () => {
    const c = cfg({ inboxCompact: { keepHandled: 7 }, accounts: { a: {}, b: { inboxCompact: false }, c: { inboxCompact: { keepHours: 1 } } } });
    expect(inboxCompactOf(c, "a")).toEqual({ keepHandled: 7, keepHandledForMs: DEFAULTS.keepHandledForMs });
    expect(inboxCompactOf(c, "b")).toBe(false);
    expect(inboxCompactOf(c, "c")).toEqual({ keepHandled: 200, keepHandledForMs: 3600 * 1000 });
  });

  it("an invalid value fails safe to the defaults (never off, never fewer kept)", () => {
    for (const v of [null, "nonsense", [], 1]) expect(inboxCompactOf(cfg({ inboxCompact: v }))).toEqual(DEFAULTS);
    expect(inboxCompactOf(cfg({ inboxCompact: { keepHandled: -1, keepHours: "x" } }))).toEqual(DEFAULTS);
    expect(inboxCompactOf(cfg({ inboxCompact: { keepHandled: 2.5, keepHours: -3 } }))).toEqual(DEFAULTS);
  });
});
