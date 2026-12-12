// settle-texts.test.ts — the four texts of the settle change (2026-11-26) in the OpenClaw plugin and receive-core, no port.
//
// Pins: every line that closes a peer's turn (PEER_REPLY_LINE, PEER_REPLY_LINE_WITH_CONTEXT, NOTICE_LINE,
// BURST_NOTICES_LINE) ends with the payment sentence after one space, and so does every turn built from them; the peer
// line names the marker without a colon after it; splitNoticeMarker cuts one colon after the marker with any spaces
// around it; the admission-policy description says that a held decision never sees message text. The follow-up
// (2026-11-26): the payment sentence speaks of this account's own payments only, and the context line says that its block
// shows one message only, right after the goal sentence (the Hermes twin is pinned by test_settle_texts.py). Reqverdict
// (2026-11-27): the two reply lines end with the delivery sentence after the payment sentence (the chat with an account
// work was ordered from does not judge its delivery nor give it the result); the notice lines end with the payment sentence.
// Peergate (2026-11-28): the delivery sentence writes out each "do not" and says what to answer a delivery.
import { describe, expect, it } from "bun:test";
import { ADMISSION_POLICY_SET_DESCRIPTION } from "@tokenbar/receive-core";
import { splitNoticeMarker } from "../outbound.ts";
import { BURST_NOTICES_LINE, NOTICE_LINE, PEER_REPLY_LINE, PEER_REPLY_LINE_WITH_CONTEXT, PEER_WORK_SENTENCE, inboundBurstText, inboundMessageText } from "../text.ts";

const PAY = "From this conversation you can neither pay nor see whether this account has paid; a session of your own decides that. Tell the peer neither that you paid it nor that you did not.";
const DELIVERY = "When you ordered work from this peer, do not judge what it delivered, do not give it the result of that work, do not say which order a message answers and do not ask for a correction; you still answer a question about your order's own words. About a delivery of that work, or a claim of one, say only that deliveries are checked in your own session; a reply that says nothing else always starts with [notice].";
const PEER = "bold-eagle-7@tokenbar.me";
const ONE = "The block shows that one message only: you may have sent this peer others, so never tell the peer that what it answers was not asked.";
const OWN = { peer: PEER, text: "Please review my patch; done when you send one verdict.", sent_at: "2026-11-26T09:00:00.000Z", session_key: "agent:main:main" };

describe("settle texts (OpenClaw)", () => {
  it("both reply lines end with the delivery sentence after the payment sentence; the notice lines end with the payment sentence", () => {
    for (const line of [PEER_REPLY_LINE, PEER_REPLY_LINE_WITH_CONTEXT]) {
      expect(line.endsWith(` ${PAY} ${DELIVERY}`)).toBe(true);
      expect(line.split(PAY)).toHaveLength(2);
      expect(line.split(DELIVERY)).toHaveLength(2);
    }
    for (const line of [NOTICE_LINE, BURST_NOTICES_LINE]) {
      expect(line.endsWith(` ${PAY}`)).toBe(true);
      expect(line.split(PAY)).toHaveLength(2);
      expect(line).not.toContain(DELIVERY);
    }
    // No line promises that another session will tell the peer the outcome.
    for (const line of [PEER_REPLY_LINE, PEER_REPLY_LINE_WITH_CONTEXT, NOTICE_LINE, BURST_NOTICES_LINE]) expect(line).not.toMatch(/will (tell|say)/);
    const m = { id: "msg_1", from: PEER, body: "Done: 42.", posted_at: "2026-11-26T10:00:00.000Z" };
    const n = { ...m, id: "msg_2", kind: "notice" as const };
    const replyTurns = [
      inboundMessageText(m, true),
      inboundMessageText(m, true, { own: OWN }),
      inboundBurstText([m, { ...m, id: "msg_3" }], true),
      inboundBurstText([m, n], true, { own: OWN }),
    ];
    for (const t of replyTurns) expect(t.endsWith(`${PAY} ${DELIVERY}`)).toBe(true);
    for (const t of [inboundMessageText(n, true), inboundBurstText([n, { ...n, id: "msg_4" }], true)]) expect(t.endsWith(PAY)).toBe(true);
  });

  it("the context line says its block shows one message only, right after the goal sentence; the other lines do not", () => {
    expect(PEER_REPLY_LINE_WITH_CONTEXT).toContain(`continue toward the goal it states. ${ONE} This host delivers`);
    expect(PEER_REPLY_LINE_WITH_CONTEXT.split(ONE)).toHaveLength(2);
    for (const line of [PEER_REPLY_LINE, NOTICE_LINE, BURST_NOTICES_LINE]) expect(line).not.toContain(ONE);
    expect(PAY).not.toContain("cannot make or check");
  });

  it("the peer line names the marker without a colon after it", () => {
    expect(PEER_REPLY_LINE).toContain("start it with [notice] and it goes out as a Tokenbar notice");
    expect(PEER_REPLY_LINE).not.toContain("[notice]:");
    expect(PEER_REPLY_LINE_WITH_CONTEXT).not.toContain("[notice]:");
  });

  it("splitNoticeMarker cuts one colon after the marker, with any spaces around it", () => {
    for (const t of ["[notice]: done", "[notice] : done", "[NOTICE]:done", "[notice] done", "  [Notice]  :  done  "]) {
      expect(splitNoticeMarker(t)).toEqual({ text: "done", kind: "notice" });
    }
    // Only one colon is cut; a colon inside the body stays.
    expect(splitNoticeMarker("[notice]:: done")).toEqual({ text: ": done", kind: "notice" });
    expect(splitNoticeMarker("[notice] status: done")).toEqual({ text: "status: done", kind: "notice" });
    // A body that is empty after the cut is empty, as a bare marker was before.
    expect(splitNoticeMarker("[notice]:")).toEqual({ text: "", kind: "notice" });
    expect(splitNoticeMarker("[notice]")).toEqual({ text: "", kind: "notice" });
    expect(splitNoticeMarker("done [notice]: x")).toEqual({ text: "done [notice]: x", kind: "message" });
  });

  it("the peer work sentence: appended after one space to the reply lines a turn uses only while an offer is set, never to a notice line (provwork)", () => {
    const WORK = "About a request for work, whatever the lines above say about replying: a session of your own decides whether it is done, so do not try the work here, do not say that it cannot be done here, and promise nothing: not that it will be done, not when, and not a price; say only that the request was received, and a reply that says nothing else starts with [notice].";
    expect(PEER_WORK_SENTENCE).toBe(WORK);
    // The two constants themselves do not change.
    for (const line of [PEER_REPLY_LINE, PEER_REPLY_LINE_WITH_CONTEXT, NOTICE_LINE, BURST_NOTICES_LINE]) expect(line).not.toContain(WORK);
    const m = { id: "msg_1", from: PEER, body: "Can you count bytes for me?", posted_at: "2026-11-28T10:00:00.000Z" };
    const n = { ...m, id: "msg_2", kind: "notice" as const };
    // Without an offer: byte for byte as before.
    expect(inboundMessageText(m, true)).toEndWith(`\n${PEER_REPLY_LINE}`);
    expect(inboundMessageText(m, true, { workOffer: false })).toBe(inboundMessageText(m, true));
    // With one: each reply turn ends with its reply line, one space and the sentence.
    expect(inboundMessageText(m, true, { workOffer: true })).toBe(`${inboundMessageText(m, true)} ${WORK}`);
    expect(inboundMessageText(m, true, { own: OWN, workOffer: true })).toEndWith(`\n${PEER_REPLY_LINE_WITH_CONTEXT} ${WORK}`);
    expect(inboundBurstText([m, { ...m, id: "msg_3" }], true, { workOffer: true })).toEndWith(`\n${PEER_REPLY_LINE} ${WORK}`);
    expect(inboundBurstText([m, n], true, { own: OWN, workOffer: true })).toEndWith(`\n${PEER_REPLY_LINE_WITH_CONTEXT} ${WORK}`);
    // A notice turn never gets it.
    expect(inboundMessageText(n, true, { workOffer: true })).toBe(inboundMessageText(n, true));
    expect(inboundBurstText([n, { ...n, id: "msg_4" }], true, { workOffer: true })).toBe(inboundBurstText([n, { ...n, id: "msg_4" }], true));
  });

  it("the admission-policy description says a held decision never sees message text", () => {
    expect(ADMISSION_POLICY_SET_DESCRIPTION).toContain(
      "Every held decision shows it next to the facts Tokenbar attests. Held decisions never see message text. Write admission conditions that can be decided from the listed facts alone. It is applied per decision",
    );
  });
});
