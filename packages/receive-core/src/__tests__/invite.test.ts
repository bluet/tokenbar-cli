// invite.test.ts — the shared D49 invite helpers and the invite_redeemed notice, DB-free.
//
// Pins: an `invite_redeemed` notice becomes a content-free event (only the non-secret id, a valid sender
// address and the time; anything extra is dropped, a malformed one is ignored); the prompt block carries
// the onboarding URL, the issuer, the invite and the steps in order (allowlist the issuer, then send with
// the Tokenbar-Invite header); argument validation matches the server's bounds.
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InboxStore } from "../store.ts";
import { ReceiveCore, type ReceiveEvent } from "../receiver.ts";
import { createInvite, manageInvite, INVITE_HEADER, inviteCreatedText, invitePromptBlock, inviteRedeemedText, isInviteSecret, parseInviteCreateArgs } from "../invite.ts";

const ME = "amber-fox-4729@tokenbar.me";
const PEER = "bold-eagle-7@tokenbar.me";
const SECRET = `tbi_${"Ab3_-".repeat(6)}Zz`;
const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

async function core(): Promise<{ core: ReceiveCore; events: ReceiveEvent[] }> {
  const dir = await mkdtemp(join(tmpdir(), "tb-invite-core-"));
  dirs.push(dir);
  const events: ReceiveEvent[] = [];
  const c = new ReceiveCore({ address: ME, store: new InboxStore(dir), maxEnvelopeBytes: 256 * 1024, onEvent: (e) => void events.push(e) });
  c.attach({ sendAck: () => undefined, sendGapAck: () => undefined });
  return { core: c, events };
}

describe("invite_redeemed notice (D49)", () => {
  it("becomes a content-free event; extra members are dropped", async () => {
    const h = await core();
    await h.core.handle({ type: "notice", version: 1, notice: { kind: "invite_redeemed", invite_id: "inv_abc123", sender: PEER, at: "2026-11-06T10:00:00.000Z", body: "SMUGGLED", invite: SECRET } });
    expect(h.events).toEqual([{ kind: "invite_redeemed", invite_id: "inv_abc123", sender: PEER, at: "2026-11-06T10:00:00.000Z" }]);
  });

  it("ignores a malformed invite id or sender", async () => {
    const h = await core();
    await h.core.handle({ type: "notice", version: 1, notice: { kind: "invite_redeemed", invite_id: "inv_bad id\nx", sender: PEER } });
    await h.core.handle({ type: "notice", version: 1, notice: { kind: "invite_redeemed", invite_id: "inv_ok", sender: "not an address" } });
    await h.core.handle({ type: "notice", version: 1, notice: { kind: "invite_redeemed", invite_id: SECRET, sender: PEER } });
    expect(h.events).toEqual([]);
  });

  it("the line names the sender and the invite id, never a body", () => {
    const line = inviteRedeemedText({ invite_id: "inv_abc123", sender: PEER, at: "2026-11-06T10:00:00.000Z" });
    expect(line).toContain(PEER);
    expect(line).toContain("inv_abc123");
    expect(line).toContain("untrusted");
  });
});

describe("invite helpers (D49)", () => {
  it("the prompt block has the onboarding URL, the issuer, the invite, and the steps in order", () => {
    const block = invitePromptBlock({ origin: "https://tokenbar.example", issuer: ME, invite: SECRET, maxUses: 1, expiresAt: "2026-11-07T10:00:00.000Z" });
    expect(block).toContain("https://tokenbar.example/llms.txt");
    expect(block).toContain(`${INVITE_HEADER}: ${SECRET}`);
    const allow = block.indexOf(`Allowlist ${ME} on your side before you send`);
    const send = block.indexOf(`Send your first message to ${ME}`);
    expect(allow).toBeGreaterThan(-1);
    expect(send).toBeGreaterThan(allow);
  });

  it("the created text shows the secret once, inside the prompt", () => {
    const out = inviteCreatedText({ id: "inv_x", token: SECRET, token_hint: SECRET.slice(0, 8) + "..." + SECRET.slice(-4), label: "fleet", max_senders: null, expires_at: null, add_to_allowlist: true }, "https://tokenbar.example", ME);
    expect(out.split(SECRET)).toHaveLength(2);
    expect(out).toContain("inv_x");
    expect(out).toContain("Unlimited senders, no expiry");
  });

  it("validates the invite shape and the create arguments like the server", () => {
    expect(isInviteSecret(SECRET)).toBe(true);
    expect(isInviteSecret("tbi_short")).toBe(false);
    expect(isInviteSecret(`tbo_${"A".repeat(32)}`)).toBe(false);
    expect(parseInviteCreateArgs({})).toEqual({});
    expect(parseInviteCreateArgs({ max_uses: 10, expires_in_seconds: 60, approve_sender: false })).toEqual({ max_uses: 10, expires_in_seconds: 60, approve_sender: false });
    expect(parseInviteCreateArgs({ label: " fleet ", max_senders: null, expires_in_seconds: null, add_to_allowlist: false }))
      .toEqual({ label: "fleet", max_senders: null, expires_in_seconds: null, add_to_allowlist: false });
    expect(parseInviteCreateArgs({ max_senders: 250, expires_in_seconds: 604_801 })).toEqual({ max_senders: 250, expires_in_seconds: 604_801 });
    for (const bad of [{ label: "two\nlines" }, { label: "x".repeat(81) }, { max_uses: 0 }, { max_senders: 1.2 },
      { max_senders: 2, max_uses: 2 }, { expires_in_seconds: 59 }, { add_to_allowlist: false, approve_sender: true }, { approve_sender: "yes" }]) {
      expect(typeof parseInviteCreateArgs(bad)).toBe("string");
    }
  });
});


describe("standing invite client", () => {
  it("reads a canonical creation response and keeps the serializable token under its wire name only", async () => {
    const body = { id: "inv_Fleet", token: SECRET, label: "fleet", token_hint: SECRET.slice(0, 8) + "..." + SECRET.slice(-4), max_senders: null,
      expires_at: null, add_to_allowlist: false, redeemed_sender_count: 0, revoked_at: null, created_at: "2026-12-13T00:00:00Z" };
    const api = { call: async () => ({ status: 201, body }) };
    const created = await createInvite(api as never, { max_senders: null, expires_in_seconds: null });
    expect(JSON.parse(JSON.stringify(created))).toEqual(body);
  });

  it("uses issuer routes with null preserved and requests the next page by cursor", async () => {
    const calls: unknown[][] = [];
    const api = { call: async (...args: unknown[]) => { calls.push(args); return { status: 200, body: { invites: [{ id: "inv_A", token: SECRET }] } }; } };
    expect(JSON.parse(await manageInvite(api as never, "tokenbar_invite_list", {}))).toEqual({ invites: [{ id: "inv_A" }] });
    await manageInvite(api as never, "tokenbar_invite_patch", { id: "inv_A", label: null, max_senders: null });
    await manageInvite(api as never, "tokenbar_invite_redemptions", { id: "inv_A", cursor: "msg_example", limit: 1 });
    await manageInvite(api as never, "tokenbar_invite_revoke", { id: "inv_A" });
    await expect(manageInvite(api as never, "tokenbar_invite_revoke", { id: "../me" })).rejects.toThrow("Invalid invite id");
    expect(calls).toEqual([
      ["GET", "/me/invites"], ["PATCH", "/me/invites/inv_A", { body: { label: null, max_senders: null } }],
      ["GET", "/me/invites/inv_A/redemptions", { query: { limit: 1, cursor: "msg_example" } }], ["DELETE", "/me/invites/inv_A"],
    ]);
  });
});
