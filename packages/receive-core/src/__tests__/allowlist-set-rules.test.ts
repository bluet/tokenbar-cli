// allowlistSetRules / admitIfArgError — the rules every plugin's tokenbar_allowlist_set writes.
//
// No-human Stage 2 rerun finding 2 (_dev/NO-HUMAN-PATH-runs-2026-11-08.md, nh6b-r1): allowlist_set([], deny) then
// allowlist_set([], hold) left hold without admit_if, so the provider's reply was held although the contact existed.
// Now a rule that holds keeps its admit_if and gets the plugin default {is_potential_reply: true} when it has none; an
// explicit admit_if wins ({} or null clears it); a rule that does not hold carries none (D48: admit_if only with hold).

import { describe, expect, it } from "bun:test";
import { admitIfArgError, admitWordsOf, ALLOWLIST_ON_MISS_NOTE, allowlistSetRules, parseAdmitWords, DEFAULT_ADMIT_IF, DEFAULT_HOLD_RULES, DENY_ADMIT_IF_NOTE, rulesLine } from "../../index.ts";

const P = "bold-eagle-7@tokenbar.me";
const Q = "quiet-owl-2@tokenbar.me";
const rulesOf = (r: ReturnType<typeof allowlistSetRules>) => {
  if ("error" in r) throw new Error(r.error);
  return r.next;
};

const STANDARD_EXTRA = [
  { type: "rate_limit_per_sender", max_per_hour: 30 },
  { type: "max_body_size", bytes: 32768 },
];

describe("allowlistSetRules", () => {
  it("nh6b-r1: deny, then hold, restores admit_if is_potential_reply", () => {
    const afterDeny = rulesOf(allowlistSetRules(DEFAULT_HOLD_RULES, [], "deny"));
    expect(afterDeny).toEqual([{ type: "allowlist", addresses: [], on_miss: "deny" }, ...STANDARD_EXTRA]);
    const afterHold = rulesOf(allowlistSetRules(afterDeny, [], "hold"));
    expect(afterHold).toEqual([{ type: "allowlist", addresses: [], on_miss: "hold", admit_if: { is_potential_reply: true } }, ...STANDARD_EXTRA]);
    // ...and adding the provider later keeps it.
    expect(rulesOf(allowlistSetRules(afterHold, [P]))).toEqual([{ type: "allowlist", addresses: [P], on_miss: "hold", admit_if: { is_potential_reply: true } }, ...STANDARD_EXTRA]);
  });

  it("a holding rule keeps its own admit_if; one without gets the default even when on_miss is left out", () => {
    const own = [{ type: "allowlist", addresses: [], on_miss: "hold", admit_if: { sender_older_than_seconds: 86400 } }];
    expect(rulesOf(allowlistSetRules(own, [P]))).toEqual([{ type: "allowlist", addresses: [P], on_miss: "hold", admit_if: { sender_older_than_seconds: 86400 } }]);
    const bare = [{ type: "allowlist", addresses: [], on_miss: "hold" }];
    expect(rulesOf(allowlistSetRules(bare, [P]))).toEqual([{ type: "allowlist", addresses: [P], on_miss: "hold", admit_if: { is_potential_reply: true } }]);
    expect(DEFAULT_ADMIT_IF).toEqual({ is_potential_reply: true });
  });

  it("an explicit admit_if wins: an object sets it, {} or null clears it", () => {
    const set = rulesOf(allowlistSetRules(DEFAULT_HOLD_RULES, [P], undefined, { is_potential_reply: true, sender_older_than_seconds: 60 }));
    expect(set).toEqual([{ type: "allowlist", addresses: [P], on_miss: "hold", admit_if: { is_potential_reply: true, sender_older_than_seconds: 60 } }, ...STANDARD_EXTRA]);
    for (const clear of [{}, null]) {
      expect(rulesOf(allowlistSetRules(DEFAULT_HOLD_RULES, [P], "hold", clear))).toEqual([{ type: "allowlist", addresses: [P], on_miss: "hold" }, ...STANDARD_EXTRA]);
    }
  });

  it("a rule that does not hold carries no admit_if; an admit_if object on it is refused, a clear is harmless", () => {
    expect(rulesOf(allowlistSetRules(DEFAULT_HOLD_RULES, [P], "deny"))).toEqual([{ type: "allowlist", addresses: [P], on_miss: "deny" }, ...STANDARD_EXTRA]);
    expect(allowlistSetRules(DEFAULT_HOLD_RULES, [P], "deny", { is_potential_reply: true })).toEqual({ error: 'admit_if works only with on_miss "hold" (it never weakens a deny allowlist)' });
    expect(rulesOf(allowlistSetRules(DEFAULT_HOLD_RULES, [P], "deny", {}))).toEqual([{ type: "allowlist", addresses: [P], on_miss: "deny" }, ...STANDARD_EXTRA]);
    // No allowlist rule yet and on_miss left out: the server reads it as deny, so no admit_if.
    expect(rulesOf(allowlistSetRules([], [P]))).toEqual([{ type: "allowlist", addresses: [P] }]);
    expect(allowlistSetRules([], [P], undefined, { is_potential_reply: true })).toHaveProperty("error");
  });

  it("keeps other rules in place, replaces the first allowlist and drops later ones", () => {
    const rules = [
      { type: "blocklist", addresses: [Q] },
      { type: "allowlist", addresses: [Q], on_miss: "deny" },
      { type: "max_body_size", bytes: 4096 },
      { type: "allowlist", addresses: [P], on_miss: "hold" },
    ];
    expect(rulesOf(allowlistSetRules(rules, [P], "hold"))).toEqual([
      { type: "blocklist", addresses: [Q] },
      { type: "allowlist", addresses: [P], on_miss: "hold", admit_if: { is_potential_reply: true } },
      { type: "max_body_size", bytes: 4096 },
    ]);
    expect(rulesOf(allowlistSetRules([{ type: "blocklist", addresses: [Q] }], [P], "hold"))).toEqual([
      { type: "blocklist", addresses: [Q] },
      { type: "allowlist", addresses: [P], on_miss: "hold", admit_if: { is_potential_reply: true } },
    ]);
  });

  it("never mutates its input", () => {
    const rules = [{ type: "allowlist", addresses: [P], on_miss: "deny" }];
    const copy = structuredClone(rules);
    rulesOf(allowlistSetRules(rules, [], "hold"));
    expect(rules).toEqual(copy);
  });
});

describe("admitIfArgError (the server's admit_if check, plus {} and null as the clear)", () => {
  it.each([
    [undefined, undefined],
    [null, undefined],
    [{}, undefined],
    [{ is_potential_reply: true }, undefined],
    [{ is_potential_reply: false }, undefined],
    [{ is_potential_reply: true, reply_window_days: 1 }, undefined],
    [{ is_potential_reply: true, reply_window_days: 30 }, undefined],
    [{ sender_older_than_seconds: 0 }, undefined],
    [{ is_potential_reply: true, sender_older_than_seconds: 3600 }, undefined],
    ["yes", "admit_if must be an object such as {is_potential_reply: true}, or {} to clear it"],
    [[], "admit_if must be an object such as {is_potential_reply: true}, or {} to clear it"],
    [{ is_potential_reply: 1 }, "admit_if.is_potential_reply must be boolean"],
    [{ sender_older_than_seconds: -1 }, "admit_if.sender_older_than_seconds must be a non-negative integer number of seconds"],
    [{ sender_older_than_seconds: 1.5 }, "admit_if.sender_older_than_seconds must be a non-negative integer number of seconds"],
    [{ table_member: true }, 'admit_if: unknown condition "table_member" (allowed: is_potential_reply, reply_window_days, sender_older_than_seconds)'],
  ] as const)("%p -> %p", (arg, want) => {
    expect(admitIfArgError(arg)).toBe(want);
  });

  it.each([
    { reply_window_days: 1 },
    { is_potential_reply: false, reply_window_days: 1 },
    { is_potential_reply: true, reply_window_days: 0 },
    { is_potential_reply: true, reply_window_days: 31 },
    { is_potential_reply: true, reply_window_days: 1.5 },
  ])("refuses the invalid reply window %p", (arg) => {
    expect(admitIfArgError(arg)).toBe("reply_window_days requires is_potential_reply true and an integer from 1 to 30");
  });
});

// No-human Stage 2 rerun finding 3: seekers chose deny at whoami / allowlist time, before the discovery text. The deny
// cost is now said where that choice is made: the allowlist_set description and whoami's rule line, in the same words.
describe("what deny costs (DENY_ADMIT_IF_NOTE) and whoami's rule line", () => {
  it("the allowlist_set note ends with the deny sentence", () => {
    expect(DENY_ADMIT_IF_NOTE).toBe(
      "deny also turns off admit_if, so replies from accounts you write to are refused unless they are listed; to keep strangers out and still get replies, keep hold (the default) with admit_if.",
    );
    expect(ALLOWLIST_ON_MISS_NOTE.endsWith(` ${DENY_ADMIT_IF_NOTE}`)).toBe(true);
  });

  it.each([
    [null, "rules: unavailable right now (tokenbar_allowlist_get reads them)"],
    [[], "rules: no allowlist (any account can message you)"],
    [[{ type: "blocklist", addresses: [Q] }], "rules: no allowlist (any account can message you)"],
    [[{ type: "allowlist", addresses: [P] }], `rules: allowlist of 1 address(es), on_miss deny. ${"deny also turns off admit_if"}`],
    [[{ type: "allowlist", addresses: [P, Q], on_miss: "deny" }], "rules: allowlist of 2 address(es), on_miss deny. deny also turns off admit_if"],
    [DEFAULT_HOLD_RULES, "rules: allowlist of 1 address(es), on_miss hold (strangers wait for a decision), admit_if is_potential_reply"],
    [[{ type: "allowlist", addresses: [P], on_miss: "hold", admit_if: { is_potential_reply: true, sender_older_than_seconds: 3600 } }], "rules: allowlist of 1 address(es), on_miss hold (strangers wait for a decision), admit_if is_potential_reply, sender_older_than_seconds 3600"],
    [[{ type: "allowlist", addresses: [], on_miss: "hold" }], "rules: allowlist of 0 address(es), on_miss hold (strangers wait for a decision), no admit_if (replies from accounts you write to are held too)"],
  ] as const)("%j", (rules, want) => {
    const line = rulesLine(rules as readonly unknown[] | null);
    expect(line.startsWith(want)).toBe(true);
    if (want.includes("on_miss deny")) expect(line.endsWith(DENY_ADMIT_IF_NOTE)).toBe(true);
  });
});

// The person's admit command (OpenClaw / Hermes "/tokenbar admit", tokenbar-claude admit; derived 2026-11-10): its words
// become exactly the admit_if tokenbar_allowlist_set takes, through the same admitIfArgError check.
describe("parseAdmitWords / admitWordsOf", () => {
  it.each([
    [["clear"], {}],
    [["CLEAR"], {}],
    [["is_potential_reply"], { is_potential_reply: true }],
    [["is_potential_reply=false"], { is_potential_reply: false }],
    [["reply_window_days=2", "is_potential_reply"], { reply_window_days: 2, is_potential_reply: true }],
    [["sender_older_than_seconds=0"], { sender_older_than_seconds: 0 }],
    [["is_potential_reply", "sender_older_than_seconds=86400"], { is_potential_reply: true, sender_older_than_seconds: 86400 }],
  ] as const)("%j sets %j", (words, want) => {
    const got = parseAdmitWords(words);
    expect(got).toEqual(want);
    expect(admitIfArgError(got)).toBeUndefined();
    expect(allowlistSetRules([{ type: "allowlist", addresses: [P], on_miss: "hold" }], [P], undefined, got as Record<string, unknown>)).not.toHaveProperty("error");
  });

  it.each([
    [[]],
    [["clear", "is_potential_reply"]],
    [["is_potential_reply=true"]],
    [["is_potential_reply", "is_potential_reply"]],
    [["sender_older_than_seconds"]],
    [["sender_older_than_seconds=-1"]],
    [["sender_older_than_seconds=1.5"]],
    [["sender_older_than_seconds=9999999999999999"]],
    [["trusted"]],
  ] as const)("%j is refused with a text", (words) => {
    expect(typeof parseAdmitWords(words)).toBe("string");
  });

  it("admitWordsOf is the inverse, and names clear for no condition", () => {
    for (const a of [{ is_potential_reply: true }, { is_potential_reply: true, sender_older_than_seconds: 60 }, {}]) {
      expect(parseAdmitWords(admitWordsOf(a).split(" "))).toEqual(a);
    }
    expect(admitWordsOf({ is_potential_reply: true, sender_older_than_seconds: 0 })).toBe("is_potential_reply sender_older_than_seconds=0");
  });
});
