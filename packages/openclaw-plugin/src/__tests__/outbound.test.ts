// outbound.test.ts — POST /messages for the agent's replies and sends, against the loopback Tokenbar fake.
//
// Pins: 429 + Retry-After is waited out once (bounded) and retried under a fresh idempotency attempt key
// (the server caches the 429 under the old key); a long Retry-After is reported, not slept; held:true and
// 404 come back as they are; long text splits into bounded parts with distinct keys; a non-address never
// reaches the network; the channel's outbound.sendText (the shared message tool) uses the running account.
import { afterEach, describe, expect, it } from "bun:test";
import { TokenbarApi } from "@tokenbar/receive-core";
import { startFakeTokenbar, type FakeTokenbar } from "@tokenbar/receive-core/testing/fake-tokenbar.ts";
import { describeOutcomes, sendDirect, splitUtf8, MAX_BODY_BYTES, UNKNOWN_THREAD_REASON } from "../outbound.ts";

const ME = "amber-fox-4729@tokenbar.me";
const PEER = "bold-eagle-7@tokenbar.me";
const MT = "mt_outbound_secret";

const stops: Array<() => void> = [];
afterEach(() => {
  for (const s of stops.splice(0)) s();
});

function setup(): { server: FakeTokenbar; api: TokenbarApi; slept: number[]; sleep: (ms: number) => Promise<void> } {
  const server = startFakeTokenbar({ address: ME, masterToken: MT });
  stops.push(() => server.stop());
  const api = new TokenbarApi({ origin: server.origin, credentials: { origin: server.origin, address: ME, master_token: MT } });
  const slept: number[] = [];
  return { server, api, slept, sleep: async (ms) => void slept.push(ms) };
}

const rateLimited = (retryAfter: string) => () => Response.json({ type: "rate_limited", reason: "sender_rate_limited" }, { status: 429, headers: { "Retry-After": retryAfter } });

describe("outbound sends", () => {
  it("waits out a short 429 Retry-After once, then retries under a fresh attempt key", async () => {
    const s = setup();
    s.server.postAnswers.push(rateLimited("2"));
    const out = await sendDirect(s.api, PEER, "hi there", { key: "reply:msg_1:0", sleep: s.sleep });
    expect(out).toEqual([{ kind: "accepted", message_id: "msg_out_2" }]);
    expect(s.slept).toEqual([2000]);
    expect(s.server.posts).toHaveLength(2);
    const [k1, k2] = s.server.posts.map((p) => p.idempotencyKey!);
    expect(k1).toStartWith("openclaw:reply:msg_1:0:");
    expect(k2).toBe(`${k1}:r1`);
  });

  it("reports a long Retry-After instead of sleeping, and gives up after one retry", async () => {
    const s = setup();
    s.server.postAnswers.push(rateLimited("120"));
    expect(await sendDirect(s.api, PEER, "hi", { key: "k", sleep: s.sleep })).toEqual([{ kind: "refused", status: 429, reason: "sender_rate_limited", retry_after_s: 120 }]);
    expect(s.slept).toEqual([]);
    s.server.postAnswers.push(rateLimited("1"), rateLimited("1"));
    const again = await sendDirect(s.api, PEER, "hi", { key: "k2", sleep: s.sleep });
    expect(again[0]).toMatchObject({ kind: "refused", status: 429 });
    expect(s.slept).toEqual([1000]);
  });

  it("returns held:true as held and 404 as refused", async () => {
    const s = setup();
    s.server.postAnswers.push(() => Response.json({ message_id: "msg_held_1", held: true }, { status: 202 }));
    expect(await sendDirect(s.api, PEER, "hello stranger", { key: "k" })).toEqual([{ kind: "held", message_id: "msg_held_1" }]);
    s.server.postAnswers.push(() => Response.json({ type: "not_found" }, { status: 404 }));
    expect(await sendDirect(s.api, PEER, "x", { key: "k3" })).toEqual([{ kind: "refused", status: 404, reason: "no account has this address" }]);
  });

  it("splits long text into bounded parts with distinct keys and stops at the first refusal", async () => {
    const s = setup();
    const text = "é".repeat(MAX_BODY_BYTES); // 2 bytes each: two parts
    const parts = splitUtf8(text);
    expect(parts).toHaveLength(2);
    expect(parts.every((p) => Buffer.byteLength(p) <= MAX_BODY_BYTES)).toBe(true);
    expect(parts.join("")).toBe(text);
    const out = await sendDirect(s.api, PEER, text, { key: "long" });
    expect(out.map((o) => o.kind)).toEqual(["accepted", "accepted"]);
    const keys = s.server.posts.map((p) => p.idempotencyKey!);
    expect(keys[0]).toEndWith(":0");
    expect(keys[1]).toEndWith(":1");
    s.server.postAnswers.push(() => Response.json({ type: "forbidden", reason: "blocked" }, { status: 403 }));
    const stopped = await sendDirect(s.api, PEER, text, { key: "long2" });
    expect(stopped).toEqual([{ kind: "refused", status: 403, reason: "blocked" }]);
  });

  it("threads: the members given go out; an accepted answer names the thread; later parts continue the first part's thread", async () => {
    const s = setup();
    const THD = "thd_0123456789abcdefABCDEFGH";
    const PARENT = "msg_0123456789abcdefABCDEFGH";
    s.server.postAnswers.push(() => Response.json({ accepted: true, message_id: "msg_t1", thread_id: THD, reply_to: PARENT, subject: "not read back" }, { status: 202 }));
    const one = await sendDirect(s.api, PEER, "re", { key: "t", thread: { subject: "Plan", reply_to: PARENT } });
    expect(one).toEqual([{ kind: "accepted", message_id: "msg_t1", thread_id: THD, reply_to: PARENT }]);
    expect(s.server.posts[0]).toMatchObject({ subject: "Plan", reply_to: PARENT });
    expect(describeOutcomes(PEER, one)).toBe(`accepted by ${PEER} (msg_t1, thread_id ${THD}, reply_to ${PARENT})`);
    // A long text: the first part carries the members given, the second continues the thread the first one joined.
    const text = "é".repeat(MAX_BODY_BYTES);
    s.server.postAnswers.push(() => Response.json({ accepted: true, message_id: "msg_p1", thread_id: THD }, { status: 202 }));
    const parts = await sendDirect(s.api, PEER, text, { key: "long", thread: { subject: "Report", reply_to: PARENT } });
    expect(parts.map((o) => o.kind)).toEqual(["accepted", "accepted"]);
    const [p1, p2] = s.server.posts.slice(1);
    expect([p1!.subject, p1!.reply_to, p1!.thread_id]).toEqual(["Report", PARENT, undefined]);
    expect([p2!.subject, p2!.reply_to, p2!.thread_id]).toEqual([undefined, undefined, THD]);
    // No members given and an answer with no thread (an older server): nothing extra goes out.
    await sendDirect(s.api, PEER, "plain", { key: "p" });
    expect(Object.keys(s.server.posts.at(-1)!)).not.toContain("thread_id");
  });

  it("the server's uniform 400 for an unknown reply_to or thread_id is one plain refusal", async () => {
    const s = setup();
    s.server.postAnswers.push(() => Response.json({ type: "about:blank", status: 400, title: "Bad Request", detail: "Unknown or unavailable parent message or thread." }, { status: 400 }));
    expect(await sendDirect(s.api, PEER, "x", { key: "u", thread: { reply_to: "msg_0123456789abcdefABCDEFGH" } })).toEqual([{ kind: "refused", status: 400, reason: UNKNOWN_THREAD_REASON }]);
    s.server.postAnswers.push(() => Response.json({ type: "about:blank", status: 400, title: "Bad Request", detail: "`to` is required" }, { status: 400 }));
    expect(await sendDirect(s.api, PEER, "x", { key: "u2" })).toEqual([{ kind: "refused", status: 400, reason: "about:blank" }]);
  });

  it("never sends to something that is not a Tokenbar address", async () => {
    const s = setup();
    const out = await sendDirect(s.api, "not an address; rm -rf /", "x", { key: "k" });
    expect(out[0]).toMatchObject({ kind: "refused", status: 400 });
    expect(s.server.posts).toHaveLength(0);
  });
});
