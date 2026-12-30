// nh4.test.ts — what no-human Stage 1 found, fixed in the shared client pieces (DB-free, a fake fetch).
//
// Pins:
//   - ShownHeldFacts keeps the last_at per sender from what the model was shown: a held list replaces the record, a
//     held-decision turn replaces one sender (unreadable facts change nothing; "nothing held" drops the entry), and an
//     approval=human held notice sets that sender to its `at`;
//   - resolveUpTo: the explicit argument wins, then the shown facts, then a fresh GET /me/held; never "everything";
//   - releaseBoundText names the bound and its source, and for still_held > 0 says those need a new decision;
//   - turnAdmission admits a hand-off whose messages were all released from hold, only those, never a blocklisted one;
//   - whoOffersAnonymous calls who-offers without a JWT and says the answer is a count only, unranked.
import { describe, expect, it } from "bun:test";
import { TokenbarApi } from "../api.ts";
import { AllowlistMirror } from "../allowlist.ts";
import type { HeldFacts } from "../admission.ts";
import { ContactedStore, RELEASED_LEAD, releasedPeer, turnAdmission } from "../contacted.ts";
import { ShownHeldFacts, releaseBoundText, resolveUpTo } from "../held-decision.ts";
import { WHO_OFFERS_REGISTER_STEP, whoOffersAnonymous, whoOffersAnonymousText } from "../discovery.ts";

const STRANGER = "stranger-cat-1@tokenbar.me";
const OTHER = "bold-eagle-7@tokenbar.me";
const ORIGIN = "https://test.tokenbar.me";

const fact = (sender: string, count: number, last_at: string): HeldFacts => ({
  sender,
  count,
  first_at: "2026-11-08T07:22:20.000Z",
  last_at,
  sender_created_at: null,
  prior_outbound_at: null,
});

describe("ShownHeldFacts and resolveUpTo (D48: release no more than the decision saw)", () => {
  it("a list replaces the record; one sender's facts replace that sender; null facts change nothing", () => {
    const shown = new ShownHeldFacts();
    shown.showList([fact(STRANGER, 2, "2026-11-08T07:22:20.100Z"), fact(OTHER, 1, "2026-11-08T07:22:21.000Z")]);
    expect(shown.lastAt(STRANGER.toUpperCase())).toBe("2026-11-08T07:22:20.100Z");
    shown.showSender(STRANGER, [fact(OTHER, 9, "x"), fact(STRANGER, 5, "2026-11-08T07:22:22.000Z")]);
    expect(shown.lastAt(STRANGER)).toBe("2026-11-08T07:22:22.000Z");
    expect(shown.lastAt(OTHER)).toBe("2026-11-08T07:22:21.000Z"); // a sender turn never touches another sender
    shown.showSender(STRANGER, null);
    expect(shown.lastAt(STRANGER)).toBe("2026-11-08T07:22:22.000Z");
    shown.showSender(STRANGER, []); // shown as "nothing held from this sender"
    expect(shown.lastAt(STRANGER)).toBeUndefined();
    shown.showList([]);
    expect(shown.lastAt(OTHER)).toBeUndefined();
  });

  it("approval=human: a held notice shown as the facts sets that sender's bound to its at; an empty at changes nothing", async () => {
    const shown = new ShownHeldFacts();
    shown.showList([fact(OTHER, 1, "2026-11-08T07:22:21.000Z")]);
    shown.showNotice(STRANGER.toUpperCase(), "2026-11-08T07:22:20.100Z");
    expect(shown.lastAt(STRANGER)).toBe("2026-11-08T07:22:20.100Z");
    expect(shown.lastAt(OTHER)).toBe("2026-11-08T07:22:21.000Z"); // a notice never touches another sender
    shown.showNotice(STRANGER, "");
    expect(shown.lastAt(STRANGER)).toBe("2026-11-08T07:22:20.100Z");
    const read = async () => [fact(STRANGER, 2, "2026-11-08T07:22:30.000Z")]; // a second hold after the notice
    expect(await resolveUpTo(STRANGER, undefined, shown, read)).toEqual({ kind: "bound", upTo: "2026-11-08T07:22:20.100Z", source: "shown" });
  });

  it("the argument wins, then the shown last_at, then a fresh read; nothing held reads as such", async () => {
    const shown = new ShownHeldFacts();
    let reads = 0;
    const read = async () => {
      reads++;
      return [fact(STRANGER, 5, "2026-11-08T07:22:30.000Z")];
    };
    expect(await resolveUpTo(STRANGER, "2026-11-08T07:00:00.000Z", shown, read)).toEqual({ kind: "bound", upTo: "2026-11-08T07:00:00.000Z", source: "argument" });
    expect(await resolveUpTo(STRANGER, undefined, shown, read)).toEqual({ kind: "bound", upTo: "2026-11-08T07:22:30.000Z", source: "fresh" });
    shown.showSender(STRANGER, [fact(STRANGER, 2, "2026-11-08T07:22:20.100Z")]);
    expect(await resolveUpTo(STRANGER, undefined, shown, read)).toEqual({ kind: "bound", upTo: "2026-11-08T07:22:20.100Z", source: "shown" });
    expect(reads).toBe(1); // the shown facts are used as they are, never re-read
    expect(await resolveUpTo(OTHER, undefined, shown, read)).toEqual({ kind: "nothing_held" });
    for (const bad of ["", "  ", 5, null, true]) expect((await resolveUpTo(STRANGER, bad, shown, read)).kind).toBe("refused");
  });

  it("a failed fresh read approves nothing (the error propagates)", async () => {
    await expect(resolveUpTo(STRANGER, undefined, new ShownHeldFacts(), async () => Promise.reject(new Error("GET /me/held failed (HTTP 503)")))).rejects.toThrow("503");
  });

  it("the result names the bound and its source; still_held > 0 needs a new decision from fresh facts", () => {
    expect(releaseBoundText(STRANGER, "2026-11-08T07:22:20.100Z", "shown", 0)).toBe(
      "Released up to 2026-11-08T07:22:20.100Z (the last_at of the facts you were shown); still held: 0.",
    );
    const more = releaseBoundText(STRANGER, "2026-11-08T07:22:20.100Z", "shown", 3);
    expect(more).toContain("still held: 3.");
    expect(more).toContain(`Those 3 message(s) from ${STRANGER} arrived after the facts you decided on: they need a new decision from fresh facts (tokenbar_held_list).`);
    expect(releaseBoundText(STRANGER, "t", "fresh", 0)).toContain("no facts for this sender had been shown to you");
    expect(releaseBoundText(STRANGER, "t", "argument", Number.NaN)).toContain("(the up_to you gave); still held: 0.");
  });
});

describe("turnAdmission: a released message opens a turn (no-human Stage 1)", () => {
  const mirror = new AllowlistMirror();
  mirror.setRules([{ type: "allowlist", addresses: [OTHER], on_miss: "hold" }, { type: "blocklist", addresses: ["pest-1@tokenbar.me"] }]);
  const none = new ContactedStore(null);

  it("released messages from an off-list sender are admitted; mixed or plain ones are not", () => {
    expect(turnAdmission(mirror, none, STRANGER, [{ released_from_hold: true }])).toBe("released");
    expect(turnAdmission(mirror, none, STRANGER, [{ released_from_hold: true }, { released_from_hold: true }])).toBe("released");
    expect(turnAdmission(mirror, none, STRANGER, [{ released_from_hold: true }, {}])).toBeNull();
    expect(turnAdmission(mirror, none, STRANGER, [{}])).toBeNull();
    expect(turnAdmission(mirror, none, STRANGER, [])).toBeNull();
    expect(turnAdmission(mirror, none, undefined, [{ released_from_hold: true }])).toBeNull();
  });

  it("the sender gate still decides first; a blocklisted sender never passes, released or not", () => {
    expect(turnAdmission(mirror, none, OTHER, [{ released_from_hold: true }])).toBe("allowlisted");
    const contacted = new ContactedStore(null);
    contacted.record(STRANGER);
    expect(turnAdmission(mirror, contacted, STRANGER, [{ released_from_hold: true }])).toBe("contacted");
    expect(turnAdmission(mirror, none, "pest-1@tokenbar.me", [{ released_from_hold: true }])).toBeNull();
  });

  it("the leads match the OpenClaw wording every plugin uses", () => {
    expect(RELEASED_LEAD).toBe("Released from hold (approved by this account).");
    expect(releasedPeer(`${STRANGER}\n<x>`)).toBe(`${STRANGER} <x> (released from hold: approved by this account)`);
  });
});

describe("who_offers without an account (D44: anonymous = count only)", () => {
  it("calls who-offers with no Authorization and says the answer is a count, unranked, with the next step", async () => {
    const calls: Array<{ path: string; auth: boolean; search: string }> = [];
    const fetchImpl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(String(input));
      calls.push({ path: url.pathname, auth: typeof (init?.headers as Record<string, string>)?.Authorization === "string", search: url.search });
      return Response.json({ capability: "review", match_count: 3 });
    };
    const api = new TokenbarApi({ origin: ORIGIN, fetch: fetchImpl as typeof fetch });
    const a = await whoOffersAnonymous(api, { capability: "review", limit: 20, active_within: 600 });
    expect(calls).toEqual([{ path: "/bar/bartender/who-offers/review", auth: false, search: "" }]);
    expect(a.details).toEqual({ capability: "review", match_count: 3, shown: 0, anonymous: true });
    expect(a.text).toBe(
      `3 account(s) declare a skill matching "review". This session has no Tokenbar account yet, so Tokenbar shows only this count: no addresses, unranked, and active_within is ignored. ${WHO_OFFERS_REGISTER_STEP}`,
    );
    expect(whoOffersAnonymousText("review", 0, "Call tokenbar_register.")).toEndWith("ignored. Call tokenbar_register.");
  });

  it("a server error is an error, not an empty answer", async () => {
    const api = new TokenbarApi({ origin: ORIGIN, fetch: (async () => Response.json({ type: "bad" }, { status: 503 })) as unknown as typeof fetch });
    await expect(whoOffersAnonymous(api, { capability: "review", limit: 20 })).rejects.toThrow("HTTP 503");
  });
});
