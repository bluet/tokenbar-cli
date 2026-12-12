// beer-mark.test.ts — the platform's payment mark survives the connector's envelope, the receiver's stream frame and
// pulled item, and the store, only when its shape holds (DESIGN §5 as judged). No port: the core is fed frames directly.

import { afterEach, describe, expect, it } from "bun:test";
import { appendFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkBeerTransfer, validateInbound } from "../../index.ts";
import { beerMarkLine, withBeerMark } from "../beer.ts";
import { ReceiveCore } from "../receiver.ts";
import { InboxStore } from "../store.ts";
import { wrapUntrusted } from "../untrusted.ts";

const ME = "amber-fox-4729@tokenbar.me";
const T = `tfr_${"Zz09".repeat(8)}`;
const GOOD = { transfer_id: T, amount: 3 };
const BAD: unknown[] = [
  null,
  "x",
  [T, 3],
  { transfer_id: T },
  { amount: 3 },
  { transfer_id: `tfr_${"a".repeat(31)}`, amount: 3 },
  { transfer_id: `tfr_${"a".repeat(33)}`, amount: 3 },
  { transfer_id: `tfr_${"a".repeat(31)}-`, amount: 3 },
  { transfer_id: `TFR_${"a".repeat(32)}`, amount: 3 },
  { transfer_id: `tfr_${"a".repeat(32)}\n`, amount: 3 },
  { transfer_id: T, amount: 0 },
  { transfer_id: T, amount: -1 },
  { transfer_id: T, amount: 1.5 },
  { transfer_id: T, amount: "3" },
  { transfer_id: T, amount: Number.MAX_SAFE_INTEGER + 1 },
  { transfer_id: T, amount: Number.NaN },
];

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});
async function tmp(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "tb-beer-mark-"));
  dirs.push(d);
  return d;
}

const message = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  from_id: "0190f000-0000-7000-8000-000000000001",
  from: "bold-eagle-7@tokenbar.me",
  body: `Beer payment to you: 3 Beer, transfer ${T}.`,
  format: "text",
  receipt_id: `rcpt_${id}`,
  posted_at: "2026-11-25T10:00:00.000Z",
  kind: "notice",
  ...extra,
});

function core(store: InboxStore) {
  const c = new ReceiveCore({ address: ME, store, maxEnvelopeBytes: 256 * 1024, onEvent: () => undefined });
  c.attach({ sendAck: () => undefined, sendGapAck: () => undefined });
  return c;
}

describe("the mark's shape", () => {
  it("checkBeerTransfer keeps {transfer_id, amount} only when the id is tfr_ + 32 base62 and the amount a safe integer of 1 or more", () => {
    expect(checkBeerTransfer(GOOD)).toEqual(GOOD);
    expect(checkBeerTransfer({ ...GOOD, extra: "<x>" })).toEqual(GOOD);
    for (const b of BAD) expect(checkBeerTransfer(b)).toBeUndefined();
  });

  it("the connector's envelope keeps a well-formed beer_transfer and admits the message without a malformed one", () => {
    const ok = validateInbound(message("m1", { beer_transfer: GOOD }), ME, 1 << 20);
    expect(ok.ok && ok.message.beer_transfer).toEqual(GOOD);
    for (const b of BAD) {
      const r = validateInbound(message("m2", { beer_transfer: b }), ME, 1 << 20);
      expect(r.ok).toBe(true);
      expect(r.ok && "beer_transfer" in r.message).toBe(false);
    }
  });
});

describe("the receiver and the store", () => {
  it("a stream frame and a pulled item keep a well-formed beer_transfer, and a fresh store reads it back", async () => {
    const dir = await tmp();
    const store = new InboxStore(dir);
    const c = core(store);
    await c.handle({ type: "message", version: 1, message: message("msg_s", { beer_transfer: GOOD }) });
    await c.admitPulled({ ...message("msg_p"), beer_transfer: GOOD }, { push: false });
    expect(store.get("msg_s")!.beer_transfer).toEqual(GOOD);
    expect(store.get("msg_p")!.beer_transfer).toEqual(GOOD);
    const again = new InboxStore(dir);
    expect(again.get("msg_s")!.beer_transfer).toEqual(GOOD);
    expect(again.get("msg_p")!.beer_transfer).toEqual(GOOD);
  });

  it("a malformed beer_transfer is dropped, the message kept", async () => {
    const store = new InboxStore(await tmp());
    const c = core(store);
    let i = 0;
    for (const b of BAD) {
      await c.handle({ type: "message", version: 1, message: message(`msg_s${i}`, { beer_transfer: b }) });
      await c.admitPulled({ ...message(`msg_p${i}`), beer_transfer: b }, { push: false });
      expect(store.has(`msg_s${i}`) && store.has(`msg_p${i}`)).toBe(true);
      expect("beer_transfer" in store.get(`msg_s${i}`)!).toBe(false);
      expect("beer_transfer" in store.get(`msg_p${i}`)!).toBe(false);
      i += 1;
    }
  });

  it("a store written by the earlier build still loads, and a malformed mark in a store line is not kept", async () => {
    const dir = await tmp();
    const path = join(dir, "inbox.jsonl");
    // A line as the earlier build wrote it (no beer_transfer member).
    writeFileSync(
      path,
      `${JSON.stringify({ t: "msg", id: "msg_old", from: "bold-eagle-7@tokenbar.me", body: "hi", format: "text", posted_at: "2026-11-20T10:00:00.000Z", kind: "notice", admitted_at: "2026-11-20T10:00:01.000Z", source: "pull" })}\n`,
      { mode: 0o600 },
    );
    appendFileSync(path, `${JSON.stringify({ t: "msg", id: "msg_bad", body: "x", format: "text", posted_at: "2026-11-20T10:00:00.000Z", beer_transfer: { transfer_id: "tfr_x", amount: 9 }, admitted_at: "2026-11-20T10:00:01.000Z", source: "pull" })}\n`);
    const store = new InboxStore(dir);
    expect(store.get("msg_old")).toMatchObject({ id: "msg_old", body: "hi", kind: "notice" });
    expect("beer_transfer" in store.get("msg_old")!).toBe(false);
    expect("beer_transfer" in store.get("msg_bad")!).toBe(false);
    expect(beerMarkLine(store.get("msg_bad")!)).toBeNull();
  });
});

describe("the line", () => {
  it("is built from the checked integer and id only, on its own line before the wrapper's opening tag", () => {
    expect(beerMarkLine({ beer_transfer: GOOD })).toBe(`Beer payment set by the platform: 3 Beer, transfer ${T}`);
    for (const b of BAD) expect(beerMarkLine({ beer_transfer: b })).toBeNull();
    const block = `hook label: x\n${wrapUntrusted({ id: "m", from: "bold-eagle-7@tokenbar.me", body: "b" })}`;
    expect(withBeerMark({ beer_transfer: GOOD }, block)).toBe(`hook label: x\nBeer payment set by the platform: 3 Beer, transfer ${T}\n${wrapUntrusted({ id: "m", from: "bold-eagle-7@tokenbar.me", body: "b" })}`);
    expect(withBeerMark({}, block)).toBe(block);
  });
});
