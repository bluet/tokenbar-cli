// host-texts.test.ts — OpenClaw 2026.11.5's missing-reply texts (outbound.ts HOST_OPERATIONAL_TEXTS). Read from the
// installed 2026.11.5 dist, not run on a live gateway: reply-completion-BU8cuCpu.mjs:43-44 holds both texts, and the
// host answers a turn that ended with no answer with them (embedded-agent-h4DBNIHG.mjs:1379, :6970, :7025). The texts
// are written here, not read from the host. nh6.test.ts drives every listed text through a real reply.
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveCredentials } from "@tokenbar/receive-core";
import { inboxItem, startFakeTokenbar, type FakeTokenbar } from "@tokenbar/receive-core/testing/fake-tokenbar.ts";
import { AccountRuntime } from "../account.ts";
import { createTokenbarChannel } from "../channel.ts";
import { resolveTokenbarAccount } from "../config.ts";
import { isHostOperationalText } from "../outbound.ts";
import { registerAccount, unregisterAccount } from "../runtime.ts";
import { createFakeHost, type FakeHost } from "./fake-host.ts";

const ME = "amber-fox-4729@tokenbar.me";
const PEER = "bold-eagle-7@tokenbar.me";
const MT = "mt_hosttexts_secret";
const NO_ANSWER = "No answer was returned. Ask again if you still need one.";
const NO_ANSWER_SIDE_EFFECT = "No answer was returned. Ask again if you still need one. Note: some tool actions may have already been executed — please verify before retrying.";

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

async function setup(): Promise<{ server: FakeTokenbar; host: FakeHost; rt: AccountRuntime; logs: Array<Record<string, unknown>> }> {
  const dir = await mkdtemp(join(tmpdir(), "tb-openclaw-hosttexts-"));
  const server = startFakeTokenbar({ address: ME, masterToken: MT });
  server.rules = [{ type: "allowlist", addresses: [PEER] }];
  const credentialsPath = join(dir, "credentials.json");
  saveCredentials(credentialsPath, { origin: server.origin, address: ME, master_token: MT });
  const cfg = { channels: { tokenbar: { credentialsPath } }, messages: { inbound: { debounceMs: 0 } } };
  const host = createFakeHost(cfg);
  const logs: Array<Record<string, unknown>> = [];
  const rt = new AccountRuntime({
    account: resolveTokenbarAccount(cfg as never),
    credentialsPath,
    host: host.host,
    config: () => host.cfg as never,
    logSink: (line) => logs.push(JSON.parse(line)),
    reconnect: { baseMs: 10, maxMs: 50 },
  });
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  cleanups.push(() => server.stop());
  cleanups.push(() => rt.stop());
  await rt.start();
  await until(() => server.streamsOpened() === 1, "dialed");
  return { server, host, rt, logs };
}

async function turnWithReplies(s: { server: FakeTokenbar; host: FakeHost }, replies: string[]) {
  s.host.replies = replies;
  s.server.deliver(inboxItem({ from: PEER, body: "Are you there?" }), { withFrom: true });
  await until(() => s.host.runs.length === 1 && s.host.runs[0]!.deliveries.length + s.host.runs[0]!.deliveryErrors.length === replies.length, "replies delivered");
  return s.host.runs[0]!;
}

const suppressed = (s: { logs: Array<Record<string, unknown>> }) => s.logs.filter((l) => l.event === "operational_notice_suppressed");

describe("OpenClaw 2026.11.5: the missing-reply texts", () => {
  it("neither text reaches a peer by reply or by send, and each is logged as the other host texts are", async () => {
    const s = await setup();
    const run = await turnWithReplies(s, [NO_ANSWER, `  ${NO_ANSWER_SIDE_EFFECT}\n`]);
    expect(run.deliveries).toEqual([{ visibleReplySent: false }, { visibleReplySent: false }]);
    registerAccount("default", s.rt);
    cleanups.push(() => unregisterAccount("default", s.rt));
    const channel = createTokenbarChannel();
    for (const text of [NO_ANSWER, NO_ANSWER_SIDE_EFFECT]) {
      const out = await channel.outbound!.sendText!({ cfg: s.host.cfg, to: PEER, text, accountId: "default" } as never);
      expect(out).toMatchObject({ outcome: "not_sent", meta: { suppressed: "operational_notice" } });
    }
    expect(s.server.posts).toEqual([]);
    expect(suppressed(s).map((l) => [l.via, l.reason])).toEqual([
      ["reply", "host_text"],
      ["reply", "host_text"],
      ["send_text", "host_text"],
      ["send_text", "host_text"],
    ]);
  });

  it("an agent's own text that only quotes one of them still goes out", async () => {
    const s = await setup();
    const quote = `The host said "${NO_ANSWER}" to me earlier; here is the answer: yes.`;
    await turnWithReplies(s, [quote]);
    expect(s.server.posts.map((p) => p.body)).toEqual([quote]);
    expect(suppressed(s)).toHaveLength(0);
  });

  it("the 2026.10.8 texts are still matched", () => {
    for (const text of [
      "The tool run finished, but no final summary was produced. I did not repeat any completed actions.",
      "I generated a reply but could not deliver it to this chat. Please try again.",
      "⚠️ Agent couldn't generate a response. Please try again.",
    ]) {
      expect(isHostOperationalText(text)).toBe(true);
    }
  });
});
