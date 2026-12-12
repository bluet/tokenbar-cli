// What human mode guards (derived 2026-11-09, Sol eval #1): in approval=human every action that widens who reaches
// the account needs the person's own surface; narrowing stays with the agent. allowlistChange and policyChange are the
// one classification every plugin uses (the Hermes plugin mirrors them; tests/test_admission_change.py runs both).

import { describe, expect, it } from "bun:test";
import { allowlistChange, allowlistSetRules, HUMAN_MODE_LINE, policyChange } from "../../index.ts";

const A = "alice-fox-1@tokenbar.me";
const B = "bold-eagle-7@tokenbar.me";
const C = "calm-crow-3@tokenbar.me";
const hold = (addresses: string[], admit_if?: Record<string, unknown>) => ({ type: "allowlist", addresses, on_miss: "hold", ...(admit_if ? { admit_if } : {}) });
const deny = (addresses: string[]) => ({ type: "allowlist", addresses });
const block = { type: "blocklist", addresses: [C] };

describe("allowlistChange", () => {
  it.each([
    ["adding an address widens", [hold([A])], [hold([A, B])], "widen"],
    ["the same address in another case is no addition", [hold([A])], [hold([A.toUpperCase()])], "narrow"],
    ["removing an address narrows", [hold([A, B])], [hold([A])], "narrow"],
    ["longer reply window widens", [hold([A], { is_potential_reply: true, reply_window_days: 2 })], [hold([A], { is_potential_reply: true })], "widen"],
    ["shorter reply window narrows", [hold([A], { is_potential_reply: true })], [hold([A], { is_potential_reply: true, reply_window_days: 2 })], "narrow"],
    ["an unchanged list is narrow (no change)", [hold([A], { is_potential_reply: true })], [hold([A], { is_potential_reply: true })], "narrow"],
    ["any allowlist on an open account narrows", [], [deny([A, B])], "narrow"],
    ["an open account with only a blocklist: an allowlist narrows", [block], [block, hold([A], { is_potential_reply: true })], "narrow"],
    ["removing every allowlist widens", [hold([A])], [], "widen"],
    ["deny to hold with no admit_if is not a widening", [deny([A])], [hold([A])], "narrow"],
    ["deny to hold that gains admit_if widens", [deny([A])], [hold([A], { is_potential_reply: true })], "widen"],
    ["hold to deny narrows (admit_if goes)", [hold([A], { is_potential_reply: true })], [deny([A])], "narrow"],
    ["a new admit_if condition widens", [hold([A], { is_potential_reply: true })], [hold([A], { is_potential_reply: true, sender_older_than_seconds: 60 })], "widen"],
    ["dropping an admit_if condition narrows", [hold([A], { is_potential_reply: true, sender_older_than_seconds: 60 })], [hold([A], { is_potential_reply: true })], "narrow"],
    ["a lower sender_older_than_seconds widens", [hold([A], { sender_older_than_seconds: 86400 })], [hold([A], { sender_older_than_seconds: 60 })], "widen"],
    ["a higher sender_older_than_seconds narrows", [hold([A], { sender_older_than_seconds: 60 })], [hold([A], { sender_older_than_seconds: 86400 })], "narrow"],
    ["an unknown admit_if condition fails closed", [hold([A])], [hold([A], { trusted: true })], "widen"],
    ["admit_if on a deny rule admits nothing", [deny([A])], [{ ...deny([A]), admit_if: { is_potential_reply: true } }], "narrow"],
    ["a changed blocklist fails closed", [block, hold([A])], [hold([A])], "widen"],
    ["dropping a second allowlist widens when it was stricter", [hold([A, B]), hold([A])], [hold([A, B])], "widen"],
    ["one rule no wider than both earlier allowlists narrows", [hold([A, B]), hold([A, C])], [hold([A])], "narrow"],
  ])("%s", (_name, before, after, want) => {
    expect(allowlistChange(before as unknown[], after as unknown[])).toBe(want as "widen" | "narrow");
  });

  it("classifies what tokenbar_allowlist_set would write (allowlistSetRules' next)", () => {
    const rules = [hold([A], { is_potential_reply: true })];
    const add = allowlistSetRules(rules, [A, B]);
    const remove = allowlistSetRules(rules, []);
    const toDeny = allowlistSetRules([deny([A])], [A], "hold"); // gains the plugin default admit_if
    if ("error" in add || "error" in remove || "error" in toDeny) throw new Error("unexpected error");
    expect(allowlistChange(rules, add.next)).toBe("widen");
    expect(allowlistChange(rules, remove.next)).toBe("narrow");
    expect(allowlistChange([deny([A])], toDeny.next)).toBe("widen");
  });
});

describe("policyChange", () => {
  it.each([
    ["", "narrow"],
    ["   \r\n\u0000 ", "narrow"],
    ["leave every held sender held", "widen"],
    ["admit anyone", "widen"],
    [undefined, "widen"],
    [42, "widen"],
  ])("%p is %s", (text, want) => {
    expect(policyChange(text)).toBe(want as "widen" | "narrow");
  });
});

describe("HUMAN_MODE_LINE", () => {
  it("names every widening action and never an agent's relationship word", () => {
    for (const w of ["allowlist additions", "policy changes", "invites", "held approvals"]) expect(HUMAN_MODE_LINE).toContain(w);
    expect(HUMAN_MODE_LINE).not.toMatch(/\b(owner|operator|principal|user)\b/i);
  });
});
