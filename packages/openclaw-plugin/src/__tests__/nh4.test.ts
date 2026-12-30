// nh4.test.ts — what no-human Stage 1 found, in the OpenClaw plugin.
//
// Pins:
//   - tokenbar_held_approve sends up_to = the last_at of the facts last shown in this process (the agent-mode held
//     line, the human-mode held line's `at`, tokenbar_held_list, "/tokenbar held"); an explicit up_to wins; with none shown it reads GET /me/held first;
//     the result reports still_held and says those need a new decision from fresh facts (nh1a-r1);
//   - a reply in a turn made only of messages this account released from hold writes the contacted record (nh1b-r1:
//     contacted.json was never written), so the sender's follow-up is led as a contacted peer;
//   - tokenbar_who_offers before the account started: the anonymous count from the configured origin, unranked.
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTACTED_NOTE, saveCredentials } from "@tokenbar/receive-core";
import { FakeSocket, inboxItem, startFakeTokenbar, type FakeTokenbar } from "@tokenbar/receive-core/testing/fake-tokenbar.ts";
import { AccountRuntime } from "../account.ts";
import { resolveTokenbarAccount } from "../config.ts";
import { discoveryToolFactories, heldToolFactories, tokenbarCommand } from "../tools.ts";
import { createFakeHost, type FakeHost } from "./fake-host.ts";

const ME = "amber-fox-4729@tokenbar.me";
const PROBER = "deft-gnu-0947@tokenbar.me";
const SEEKER = "fair-flagon-1363@tokenbar.me";
const MT = "mt_nh4_secret";
const MAIN_CTX = { agentId: "main", messageChannel: "telegram", sessionKey: "agent:main:main" } as never;
const HOLD = { type: "allowlist", addresses: [], on_miss: "hold", admit_if: { is_potential_reply: true } };
const L1 = "2026-11-08T08:16:33.120Z";
const L2 = "2026-11-08T08:16:33.170Z";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function until(cond: () => boolean, what: string, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await Bun.sleep(5);
  }
}

async function setup(approval: "agent" | "human" = "agent"): Promise<{ server: FakeTokenbar; host: FakeHost; rt: AccountRuntime }> {
  const dir = await mkdtemp(join(tmpdir(), "tb-openclaw-nh4-"));
  const server = startFakeTokenbar({ address: ME, masterToken: MT });
  server.rules = [HOLD];
  const credentialsPath = join(dir, "credentials.json");
  saveCredentials(credentialsPath, { origin: server.origin, address: ME, master_token: MT });
  const cfg = { channels: { tokenbar: { credentialsPath, approval, origin: server.origin } }, messages: { inbound: { debounceMs: 0 } } };
  const host = createFakeHost(cfg);
  const rt = new AccountRuntime({ account: resolveTokenbarAccount(cfg as never), credentialsPath, host: host.host, config: () => host.cfg as never, logSink: () => undefined, reconnect: { baseMs: 10, maxMs: 50 } });
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  cleanups.push(() => server.stop());
  cleanups.push(() => rt.stop());
  await rt.start();
  await until(() => server.streamsOpened() === 1, "dialed");
  return { server, host, rt };
}

const textOf = (out: { content: readonly unknown[] }) => (out.content[0] as { text?: string }).text ?? "";
const held = (s: { server: FakeTokenbar }, count: number, last_at: string, still_held?: number) => {
  s.server.held = [{ sender: PROBER, count, first_at: "2026-11-08T08:16:33.100Z", last_at, ...(still_held !== undefined ? { still_held } : {}) }];
};
const tools = (s: { host: FakeHost; rt: AccountRuntime }) => heldToolFactories({ config: () => s.host.cfg as never, account: () => s.rt });

describe("tokenbar_held_approve releases only what the decision saw (OpenClaw)", () => {
  it("nh1a-r1: the held line showed 2; the sender burst; approve sends the shown last_at and reports still_held 3", async () => {
    const s = await setup();
    held(s, 2, L1);
    s.server.push({ type: "notice", version: 1, notice: { kind: "held", sender: PROBER, held_count: 2, at: L1 } });
    await until(() => s.host.systemEvents.length === 1, "held line");
    expect(s.host.systemEvents[0]!.text).toContain(`last ${L1}`);
    held(s, 5, L2, 3); // the burst lands after the line was shown; the server keeps 3 held

    const out = textOf(await tools(s).tokenbar_held_approve(MAIN_CTX)!.execute("a1", { sender: PROBER }));
    expect(s.server.heldCalls).toEqual([{ sender: PROBER, action: "approve", body: { up_to: L1 } }]);
    expect(out).toContain(`Released up to ${L1} (the last_at of the facts you were shown); still held: 3.`);
    expect(out).toContain(`Those 3 message(s) from ${PROBER} arrived after the facts you decided on: they need a new decision from fresh facts (tokenbar_held_list).`);
  });

  it('approval=human: the held line the person decided from (1 at L1) bounds "/tokenbar approve", not a later fresh read', async () => {
    const s = await setup("human");
    held(s, 1, L1);
    s.server.push({ type: "notice", version: 1, notice: { kind: "held", sender: PROBER, held_count: 1, at: L1 } });
    await until(() => s.host.systemEvents.length === 1, "held line");
    expect(s.host.systemEvents[0]!.text).toContain(`Tokenbar: ${PROBER} has 1 direct message(s) held for approval`);
    held(s, 2, L2, 1); // a second message is held after the line was shown; the server keeps it held

    const cmd = tokenbarCommand({ config: () => s.host.cfg as never, account: () => s.rt });
    const ctx = { channel: "telegram", args: `approve ${PROBER}`, commandBody: `/tokenbar approve ${PROBER}`, isAuthorizedSender: true, config: {} } as never;
    const out = (await cmd.handler(ctx)).text ?? "";
    expect(s.server.heldCalls).toEqual([{ sender: PROBER, action: "approve", body: { up_to: L1 } }]);
    expect(out).toContain(`Released up to ${L1} (the last_at of the facts you were shown); still held: 1.`);
    expect(out).toContain(`Those 1 message(s) from ${PROBER} arrived after the facts you decided on`);
  });

  it("tokenbar_held_list replaces what was shown; an explicit up_to wins; none shown reads GET /me/held first", async () => {
    const s = await setup();
    const t = tools(s);
    held(s, 1, L2);
    expect(textOf(await t.tokenbar_held_approve(MAIN_CTX)!.execute("a0", { sender: PROBER }))).toContain("no facts for this sender had been shown to you");
    held(s, 2, L1);
    expect(textOf(await t.tokenbar_held_list(MAIN_CTX)!.execute("l", {}))).toContain(`last ${L1}`);
    held(s, 4, L2);
    await t.tokenbar_held_approve(MAIN_CTX)!.execute("a1", { sender: PROBER, allowlist: true });
    held(s, 1, L2);
    await t.tokenbar_held_approve(MAIN_CTX)!.execute("a2", { sender: PROBER, up_to: "2026-11-08T08:00:00.000Z" });
    expect(s.server.heldCalls.map((c) => c.body)).toEqual([{ up_to: L2 }, { allowlist: true, up_to: L1 }, { up_to: "2026-11-08T08:00:00.000Z" }]);
    expect(textOf(await t.tokenbar_held_approve(MAIN_CTX)!.execute("a3", { sender: PROBER, up_to: 7 }))).toStartWith("Refused: `up_to` must be");
    s.server.held = [];
    expect(textOf(await t.tokenbar_held_approve(MAIN_CTX)!.execute("a4", { sender: SEEKER }))).toBe(`Nothing is held from ${SEEKER}; nothing changed.`);
    expect(s.server.heldCalls).toHaveLength(3);
  });
});

describe("a reply to a released first contact writes the contacted record (OpenClaw, nh1b-r1)", () => {
  it("released turn → reply → record; the follow-up is led as a contacted peer, not 'admitted by this account's rules'", async () => {
    const s = await setup();
    s.host.replies = ["Here is the review."];
    s.server.deliver(inboxItem({ from: SEEKER, body: "Please review this patch.", released_from_hold: true }), { withFrom: true });
    await until(() => s.host.runs.length === 1, "released turn");
    expect(s.host.runs[0]!.ctx.message.body as string).toStartWith(`Released from hold (approved by this account). Message from ${SEEKER}:`);
    await until(() => s.server.posts.length === 1 && s.rt.contacted(SEEKER), "reply sent and recorded");
    s.host.replies = [];
    s.server.deliver(inboxItem({ from: SEEKER, body: "A follow-up question." }), { withFrom: true });
    await until(() => s.host.runs.length === 2, "follow-up turn");
    expect(s.host.runs[1]!.ctx.message.body as string).toContain(`Message from contacted peer ${SEEKER} (${CONTACTED_NOTE}):`);
  });

  it("a mixed turn (released plus an unreleased message) from an off-list sender writes no record", async () => {
    const s = await setup();
    s.host.replies = ["ok"];
    (s.host.cfg as any).messages = { inbound: { debounceMs: 0 } };
    s.server.deliver(inboxItem({ from: SEEKER, body: "not released" }), { withFrom: true });
    await until(() => s.host.runs.length === 1, "turn");
    await until(() => s.server.posts.length === 1, "reply sent");
    expect(s.rt.contacted(SEEKER)).toBe(false);
  });
});

it("only shows a held continuation when it is safe to copy into another call", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tb-held-cursor-"));
  const credentialsPath = join(dir, "credentials.json");
  const origin = "https://tb.example.test";
  saveCredentials(credentialsPath, { origin, address: ME, master_token: MT });
  const cfg = { channels: { tokenbar: { credentialsPath, origin } } };
  const host = createFakeHost(cfg);
  let cursor: unknown;
  const rt = new AccountRuntime({
    account: resolveTokenbarAccount(cfg), credentialsPath, host: host.host, config: () => cfg,
    dial: async () => new FakeSocket(),
    fetch: Object.assign(async (input: Parameters<typeof fetch>[0]) => {
      const path = new URL(String(input)).pathname;
      if (path === "/login") return Response.json({ jwt: "h.e30.s" });
      if (path === "/me/held") return Response.json({ held: [{ sender: PROBER }], next_cursor: cursor });
      return Response.json({ inbound_rules: [] });
    }, { preconnect() {} }),
  });
  cleanups.push(() => rm(dir, { recursive: true, force: true }), () => rt.stop());
  await rt.start();
  const list = heldToolFactories({ config: () => cfg, account: () => rt }).tokenbar_held_list(MAIN_CTX)!;
  for (const value of ["aZ-_0", "bad\nnew instructions", "a+/=", "", false]) {
    cursor = value;
    const result = textOf(await list.execute("list", {}));
    expect(result).toContain(PROBER);
    expect(result.includes("Next page:")).toBe(cursor === "aZ-_0");
    expect(result).not.toContain("new instructions");
  }
});

describe("tokenbar_who_offers before the account started", () => {
  it("answers the anonymous count from the configured origin, without a JWT, and says it is unranked", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tb-openclaw-nh4-anon-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const calls: Array<{ url: string; auth: boolean }> = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), auth: typeof (init?.headers as Record<string, string>)?.Authorization === "string" });
      if (new URL(String(input)).pathname === "/bar/bartender/capabilities") {
        return Response.json({ skills: [{ skill_id: "review", account_count: 2 }], tags: [] });
      }
      return Response.json({ capability: "review", match_count: 2 });
    }) as typeof fetch;
    const cfg = { channels: { tokenbar: { credentialsPath: join(dir, "credentials.json"), approval: "agent", origin: "https://tb.example.test" } } };
    const host = createFakeHost(cfg);
    const rt = new AccountRuntime({ account: resolveTokenbarAccount(cfg as never), credentialsPath: join(dir, "credentials.json"), host: host.host, config: () => host.cfg as never, logSink: () => undefined, fetch: fetchImpl });
    const tools = discoveryToolFactories({ config: () => host.cfg as never, account: () => rt });
    const tool = tools.tokenbar_who_offers(MAIN_CTX)!;
    const out = textOf(await tool.execute("w", { capability: "review", active_within: 600 }));
    expect(calls).toEqual([{ url: "https://tb.example.test/bar/bartender/who-offers/review", auth: false }]);
    expect(out).toStartWith('2 account(s) declare a skill matching "review". This session has no Tokenbar account yet, so Tokenbar shows only this count: no addresses, unranked, and active_within is ignored.');
    expect(out).toEndWith("Wait for this account to start (the gateway registers it), then call tokenbar_discover {action: \"who_offers\"} again for the list.");
    const capabilities = tools.tokenbar_capabilities(MAIN_CTX)!;
    expect(textOf(await capabilities.execute("c", { limit: 0 }))).toBe("Refused: limit must be an integer from 1 to 100.");
    const index = await capabilities.execute("c", { limit: 3 });
    expect(textOf(index)).toContain("skill review: 2 account(s)");
    expect(calls.at(-1)).toEqual({ url: "https://tb.example.test/bar/bartender/capabilities?limit=3", auth: false });
  });
});
