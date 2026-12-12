// Who decides held senders when nothing says (D48 "the account's choice"). Founder decision 2026-11-11 (steering D51
// "Install-time rule", restated): unset or blank means human in every plugin, and agent is the one flag an autonomous
// install sets. A set value that is neither mode means human, so a mistyped "human" never removes that step. "person",
// human mode's name until 2026-11-11, reads as human without a warning.

import { describe, expect, it } from "bun:test";
import { APPROVAL_UNRECOGNIZED_EVENT, approvalFrom, approvalWarning, DEFAULT_APPROVAL, LEGACY_HUMAN_APPROVAL, parseApproval, UNRECOGNIZED_APPROVAL } from "../../index.ts";

describe("approval mode resolution", () => {
  it("defaults to human; agent is the flag an autonomous install sets", () => {
    expect(DEFAULT_APPROVAL).toBe("human");
    expect(UNRECOGNIZED_APPROVAL).toBe("human");
    expect(LEGACY_HUMAN_APPROVAL).toBe("person");
  });

  it.each([
    [undefined, "human"],
    ["", "human"],
    ["   ", "human"],
    ["agent", "agent"],
    [" Agent ", "agent"],
    ["human", "human"],
    [" HUMAN ", "human"],
    ["person", "human"],
    ["PERSON", "human"],
    ["humna", "human"],
    ["persn", "human"],
    ["auto", "human"],
    ["agnet", "human"],
    ["human-in-the-loop", "human"],
  ] as const)("approvalFrom(%p) is %p", (raw, want) => {
    expect(approvalFrom(raw)).toBe(want);
  });

  it("parseApproval accepts the two modes and the legacy name person (as human)", () => {
    expect(parseApproval("agent")).toBe("agent");
    expect(parseApproval("human")).toBe("human");
    expect(parseApproval(" Person ")).toBe("human");
    expect(parseApproval("bogus")).toBeUndefined();
    expect(parseApproval(undefined)).toBeUndefined();
  });

  it.each([undefined, "", "   ", "agent", " Agent ", "human", "HUMAN", "person", "PERSON"])("approvalWarning(%p) is null: unset, blank, a mode or the legacy name", (raw) => {
    expect(approvalWarning(raw)).toBeNull();
  });

  it("approvalWarning names an unrecognized value (which approvalFrom maps to human) in one whoami line", () => {
    expect(APPROVAL_UNRECOGNIZED_EVENT).toBe("approval_value_unrecognized");
    expect(approvalFrom("humna")).toBe("human");
    expect(approvalWarning(" humna ")).toEqual({ value: "humna", line: 'approval: human (value "humna" not recognized; set human or agent)' });
  });

  it("approvalWarning shows at most 40 code points, with control characters, quotes and backslashes replaced", () => {
    const long = "x".repeat(39) + "\u{1F37A}" + "tail-that-is-never-shown";
    expect(approvalWarning(long)?.value).toBe("x".repeat(39) + "\u{1F37A}");
    expect(approvalWarning('a"b\\c\nd\u0007e\u009bf')?.value).toBe("a?b?c?d?e?f");
    expect(approvalWarning('a"b')?.line).toBe('approval: human (value "a?b" not recognized; set human or agent)');
  });
});
