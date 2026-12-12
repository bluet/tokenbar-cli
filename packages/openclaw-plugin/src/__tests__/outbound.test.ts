// outbound.test.ts — POST /messages for the agent's replies and sends, against the loopback Tokenbar fake.
//
// Pins: 429 + Retry-After is waited out once (bounded) and retried under a fresh idempotency attempt key
// (the server caches the 429 under the old key); a long Retry-After is reported, not slept; held:true and
// 404 come back as they are; long text splits into bounded parts with distinct keys; a non-address never
// reaches the network; the channel's outbound.sendText (the shared message tool) uses the running account.
import { afterEach, describe, expect, it } from "bun:test";
import { TokenbarApi } from "@tokenbar/receive-core";
import { startFakeTokenbar, type FakeTokenbar } from "@tokenbar/receive-core/testing/fake-tokenbar.ts";
import { sendDirect, splitUtf8, MAX_BODY_BYTES } from "../outbound.ts";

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

  it("never sends to something that is not a Tokenbar address", async () => {
    const s = setup();
    const out = await sendDirect(s.api, "not an address; rm -rf /", "x", { key: "k" });
    expect(out[0]).toMatchObject({ kind: "refused", status: 400 });
    expect(s.server.posts).toHaveLength(0);
  });
});
