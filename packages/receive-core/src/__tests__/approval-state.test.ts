// approval-state.test.ts — the in-session approval switch (founder 2026-11-09: "要能夠在 session 中切換"; design
// _dev/DESIGN-approval-person-agent-2026-11-09.md §3.2 and §8, steering D51 "Install-time rule").
//
// Pins: one state file per install (`<state dir>/approval`: line 1 the install mode its writer saw, then the tighten
// record); the effective mode is the stricter of the install value and the tighten (all four combinations); a tighten
// is idempotent and can only produce human; clearing returns to the install value and never below it; an unreadable
// record still counts as a tighten (fail closed); the health object is content-free; the tool's arguments carry no mode.
import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  APPROVAL_STATE_FILE,
  APPROVAL_TIGHTEN_SCHEMA,
  ApprovalStateStore,
  HOLD_TTL_MS,
  approvalHealth,
  approvalSourceText,
  effectiveApproval,
  formatApprovalState,
  healthLine,
  parseApprovalState,
  parseTightenArgs,
  stricterApproval,
  tightenAnswer,
  type HeldFacts,
} from "../../index.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function stateDir(): string {
  const d = mkdtempSync(join(tmpdir(), "tb-approval-state-"));
  dirs.push(d);
  return join(d, "credentials.state"); // not created yet: the store makes it on its first write
}
const T1 = new Date("2026-11-11T08:00:00.000Z");
const T2 = new Date("2026-11-11T09:30:00.000Z");

describe("the state file format", () => {
  it("line 1 is the install mode its writer saw; `tightened <ISO>` marks a tighten", () => {
    expect(formatApprovalState("agent", null)).toBe("agent\n");
    expect(formatApprovalState("agent", T1.toISOString())).toBe("agent\ntightened 2026-11-11T08:00:00.000Z\n");
    expect(parseApprovalState("agent\n")).toEqual({ line1: "agent", tightened: null });
    expect(parseApprovalState("agent\ntightened 2026-11-11T08:00:00.000Z\n")).toEqual({ line1: "agent", tightened: { at: "2026-11-11T08:00:00.000Z" } });
    expect(parseApprovalState("")).toEqual({ line1: "", tightened: null });
  });

  it("any other non-empty line after line 1 is a tighten whose time is unknown (fail closed)", () => {
    expect(parseApprovalState("agent\ngarbage\n").tightened).toEqual({ at: null });
    expect(parseApprovalState("agent\ntightened yesterday\n").tightened).toEqual({ at: null });
    expect(parseApprovalState("agent\n\n\n").tightened).toBeNull();
  });
});

describe("stricter wins", () => {
  it("human is stricter than agent, in all four combinations", () => {
    expect(stricterApproval("agent", "agent")).toBe("agent");
    expect(stricterApproval("agent", "human")).toBe("human");
    expect(stricterApproval("human", "agent")).toBe("human");
    expect(stricterApproval("human", "human")).toBe("human");
  });

  it("effective = install value, made human by a tighten (install x tightened)", () => {
    const tight = { line1: "", tightened: { at: T1.toISOString() } };
    expect(effectiveApproval("agent", null)).toEqual({ mode: "agent", install: "agent", source: "install", tightenedAt: null });
    expect(effectiveApproval("human", null)).toEqual({ mode: "human", install: "human", source: "install", tightenedAt: null });
    expect(effectiveApproval("agent", tight)).toEqual({ mode: "human", install: "agent", source: "tightened", tightenedAt: T1.toISOString() });
    expect(effectiveApproval("human", tight)).toEqual({ mode: "human", install: "human", source: "tightened", tightenedAt: T1.toISOString() });
  });

  it("the source text names the tighten time and the install value", () => {
    expect(approvalSourceText(effectiveApproval("agent", null))).toBe("install value");
    expect(approvalSourceText(effectiveApproval("agent", { line1: "", tightened: { at: T1.toISOString() } }))).toBe("tightened at 2026-11-11T08:00:00.000Z; install value agent");
    expect(approvalSourceText(effectiveApproval("human", { line1: "", tightened: { at: null } }))).toBe("tightened (time unreadable); install value human");
  });
});

describe("ApprovalStateStore", () => {
  it("tighten from agent -> human takes effect: the file records it and the next read is human", () => {
    const dir = stateDir();
    const store = new ApprovalStateStore(dir);
    expect(store.effective("agent").mode).toBe("agent");
    const r = store.tighten("agent", T1);
    expect(r).toEqual({ changed: true, effective: { mode: "human", install: "agent", source: "tightened", tightenedAt: T1.toISOString() } });
    expect(readFileSync(join(dir, APPROVAL_STATE_FILE), "utf8")).toBe("agent\ntightened 2026-11-11T08:00:00.000Z\n");
    expect(statSync(join(dir, APPROVAL_STATE_FILE)).mode & 0o777).toBe(0o600);
    // A second store on the same directory (another process) sees it at once: no restart.
    expect(new ApprovalStateStore(dir).effective("agent").mode).toBe("human");
  });

  it("tighten when already human is a no-op: an earlier tighten keeps its time; a human install writes nothing", () => {
    const dir = stateDir();
    const store = new ApprovalStateStore(dir);
    store.tighten("agent", T1);
    expect(store.tighten("agent", T2)).toEqual({ changed: false, effective: { mode: "human", install: "agent", source: "tightened", tightenedAt: T1.toISOString() } });
    const other = stateDir();
    expect(new ApprovalStateStore(other).tighten("human", T1)).toEqual({ changed: false, effective: { mode: "human", install: "human", source: "install", tightenedAt: null } });
    expect(existsSync(join(other, APPROVAL_STATE_FILE))).toBe(false);
  });

  it("the tighten can never produce agent, whatever the install value or the file says", () => {
    for (const install of ["agent", "human"] as const) {
      for (const before of ["", "agent\n", "human\n", "agent\ntightened 2026-11-11T08:00:00.000Z\n", "agent\njunk\n"]) {
        const dir = stateDir();
        if (before !== "") {
          new ApprovalStateStore(dir).recordInstall("agent");
          writeFileSync(join(dir, APPROVAL_STATE_FILE), before);
        }
        expect(new ApprovalStateStore(dir).tighten(install, T1).effective.mode).toBe("human");
      }
    }
  });

  it("clear returns to the install value, never below it, and keeps line 1", () => {
    const dir = stateDir();
    const store = new ApprovalStateStore(dir);
    store.tighten("agent", T1);
    expect(store.clear("agent")).toEqual({ changed: true, clearedAt: T1.toISOString(), effective: { mode: "agent", install: "agent", source: "install", tightenedAt: null } });
    expect(readFileSync(join(dir, APPROVAL_STATE_FILE), "utf8")).toBe("agent\n");
    expect(store.clear("agent")).toEqual({ changed: false, clearedAt: null, effective: { mode: "agent", install: "agent", source: "install", tightenedAt: null } });
    store.tighten("agent", T2);
    // The install value is human now (the person changed the config): clearing leaves human.
    expect(store.clear("human").effective.mode).toBe("human");
  });

  it("recordInstall rewrites line 1 and keeps the tighten (the Claude Code server at start)", () => {
    const dir = stateDir();
    const store = new ApprovalStateStore(dir);
    store.recordInstall("agent");
    expect(readFileSync(join(dir, APPROVAL_STATE_FILE), "utf8")).toBe("agent\n");
    store.tighten("agent", T1);
    store.recordInstall("agent");
    expect(readFileSync(join(dir, APPROVAL_STATE_FILE), "utf8")).toBe("agent\ntightened 2026-11-11T08:00:00.000Z\n");
    writeFileSync(join(dir, APPROVAL_STATE_FILE), "human\nsomething odd\n");
    store.recordInstall("agent");
    expect(store.effective("agent")).toEqual({ mode: "human", install: "agent", source: "tightened", tightenedAt: null });
  });

  it("a state file that cannot be read counts as a tighten (fail closed)", () => {
    const dir = stateDir();
    mkdirSync(join(dir, APPROVAL_STATE_FILE), { recursive: true }); // a directory where the file should be: EISDIR
    expect(new ApprovalStateStore(dir).effective("agent")).toEqual({ mode: "human", install: "agent", source: "tightened", tightenedAt: null });
  });
});

describe("approvalHealth (machine-readable, content-free)", () => {
  const held: HeldFacts[] = [
    { sender: "stranger-cat-1@tokenbar.me", count: 2, first_at: "2026-11-09T09:00:00Z", last_at: "2026-11-10T09:00:00Z", sender_created_at: null, prior_outbound_at: null },
    { sender: "odd-owl-2@tokenbar.me", count: 1, first_at: "2026-11-08T12:00:00Z", last_at: "2026-11-08T12:00:00Z", sender_created_at: null, prior_outbound_at: null },
  ];

  it("reports mode, source, install value, policy presence, held backlog and the oldest hold's expiry", () => {
    const h = approvalHealth(effectiveApproval("agent", { line1: "", tightened: { at: T1.toISOString() } }), true, held);
    expect(h).toEqual({
      approval: "human",
      approval_source: "tightened",
      install_approval: "agent",
      tightened_at: T1.toISOString(),
      admission_policy: true,
      held_senders: 2,
      held_messages: 3,
      oldest_hold_expires_at: new Date(Date.parse("2026-11-08T12:00:00Z") + HOLD_TTL_MS).toISOString(),
    });
    expect(HOLD_TTL_MS).toBe(7 * 24 * 60 * 60 * 1000);
    const line = healthLine(h);
    expect(line.startsWith("health: {")).toBe(true);
    expect(JSON.parse(line.slice("health: ".length))).toEqual(h);
    expect(line).not.toContain("@"); // no addresses
  });

  it("unknown backlog (the held list could not be read) is null, not zero", () => {
    expect(approvalHealth(effectiveApproval("human", null), false, null)).toMatchObject({ held_senders: null, held_messages: null, oldest_hold_expires_at: null, admission_policy: false });
    expect(approvalHealth(effectiveApproval("human", null), false, [])).toMatchObject({ held_senders: 0, held_messages: 0, oldest_hold_expires_at: null });
  });
});

describe("tightenAnswer", () => {
  it("says what changed, what it means, and where the person changes it back", () => {
    const dir = stateDir();
    const store = new ApprovalStateStore(dir);
    const first = tightenAnswer(store.tighten("agent", T1), "LOOSEN.");
    expect(first).toBe(
      "Tightened: approval: human (tightened at 2026-11-11T08:00:00.000Z; install value agent). From the next held sender on, the person you work for decides held senders and every change that lets more senders reach this account. Only that person can change it back: LOOSEN.",
    );
    expect(tightenAnswer(store.tighten("agent", T2), "LOOSEN.")).toStartWith("approval: human (tightened at 2026-11-11T08:00:00.000Z; install value agent); it was tightened already, nothing changed.");
    expect(tightenAnswer(new ApprovalStateStore(stateDir()).tighten("human", T1), "LOOSEN.")).toBe("approval: human (install value); it was human already, nothing changed.");
  });
});

describe("parseTightenArgs: the tool takes no mode", () => {
  it("accepts no arguments or a reason, and reports only the reason's length", () => {
    expect(parseTightenArgs({})).toEqual({ reasonChars: 0 });
    expect(parseTightenArgs({ reason: "a burst of strangers 🙂" })).toEqual({ reasonChars: 22 });
  });

  it("refuses a mode or any other argument, and a reason that is not text or too long", () => {
    expect(parseTightenArgs({ mode: "agent" })).toMatch(/^takes no mode/);
    expect(parseTightenArgs({ approval: "agent" })).toMatch(/^takes no mode/);
    expect(parseTightenArgs({ reason: 5 })).toBe("reason must be text");
    expect(parseTightenArgs({ reason: "x".repeat(501) })).toBe("reason must be at most 500 characters");
    expect(APPROVAL_TIGHTEN_SCHEMA).toEqual({ type: "object", properties: { reason: expect.any(Object) }, additionalProperties: false });
  });
});
