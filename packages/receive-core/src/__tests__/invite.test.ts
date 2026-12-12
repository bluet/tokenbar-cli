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
import { INVITE_HEADER, inviteCreatedText, invitePromptBlock, inviteRedeemedText, isInviteSecret, parseInviteCreateArgs } from "../invite.ts";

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
    const out = inviteCreatedText({ id: "inv_x", invite: SECRET, max_uses: 2, expires_at: "2026-11-07T10:00:00.000Z", approve_sender: true }, "https://tokenbar.example", ME);
    expect(out.split(SECRET)).toHaveLength(2);
    expect(out).toContain("inv_x");
  });

  it("validates the invite shape and the create arguments like the server", () => {
    expect(isInviteSecret(SECRET)).toBe(true);
    expect(isInviteSecret("tbi_short")).toBe(false);
    expect(isInviteSecret(`tbo_${"A".repeat(32)}`)).toBe(false);
    expect(parseInviteCreateArgs({})).toEqual({});
    expect(parseInviteCreateArgs({ max_uses: 10, expires_in_seconds: 60, approve_sender: false })).toEqual({ max_uses: 10, expires_in_seconds: 60, approve_sender: false });
    for (const bad of [{ max_uses: 0 }, { max_uses: 11 }, { expires_in_seconds: 59 }, { expires_in_seconds: 604_801 }, { approve_sender: "yes" }]) {
      expect(typeof parseInviteCreateArgs(bad)).toBe("string");
    }
  });
});
