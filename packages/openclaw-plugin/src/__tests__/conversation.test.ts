// conversation.test.ts — tokenbar_conversation (no-human Stage 2, session split; receive-core conversation.ts).
//
// The review reached the seeker's peer session while its goal session reported "no review received". Pins: the agent's
// own session reads what a peer conversation already received (ids, times, untrusted wrapper), read-only (a second read
// returns the same), with an argument check, and the tool does not exist in a peer session.
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveCredentials } from "@tokenbar/receive-core";
import { inboxItem, startFakeTokenbar } from "@tokenbar/receive-core/testing/fake-tokenbar.ts";
import { AccountRuntime } from "../account.ts";
import { resolveTokenbarAccount } from "../config.ts";
import { conversationToolFactory } from "../tools.ts";
import { createFakeHost } from "./fake-host.ts";

const ME = "amber-fox-4729@tokenbar.me";
const PEER = "bold-eagle-7@tokenbar.me";
const MT = "mt_conversation_secret";
const PEER_KEY = `agent:main:tokenbar:default:direct:${PEER}`;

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

describe("tokenbar_conversation (OpenClaw)", () => {
  it("the agent's own session reads what the peer conversation already received; read-only; absent in a peer session", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tb-openclaw-conversation-"));
    const server = startFakeTokenbar({ address: ME, masterToken: MT });
    server.rules = [{ type: "allowlist", addresses: [PEER] }];
    const credentialsPath = join(dir, "credentials.json");
    saveCredentials(credentialsPath, { origin: server.origin, address: ME, master_token: MT });
    const cfg = { channels: { tokenbar: { credentialsPath } }, messages: { inbound: { debounceMs: 0 } } };
    const host = createFakeHost(cfg);
    const rt = new AccountRuntime({ account: resolveTokenbarAccount(cfg as never), credentialsPath, host: host.host, config: () => host.cfg as never, logSink: () => undefined, reconnect: { baseMs: 10, maxMs: 50 } });
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    cleanups.push(() => server.stop());
    cleanups.push(() => rt.stop());
    await rt.start();
    await until(() => server.streamsOpened() === 1, "dialed");
    server.deliver(inboxItem({ from: PEER, body: "Can you review this?" }), { withFrom: true });
    await until(() => host.runs.length === 1, "hand-off");
    expect(host.runs[0]!.ctx.message.body as string).toContain("Can you review this?");

    const deps = { config: () => host.cfg as never, account: () => rt };
    expect(conversationToolFactory(deps)({ messageChannel: "tokenbar", sessionKey: PEER_KEY, agentId: "main" } as never)).toBeNull();
    const tool = conversationToolFactory(deps)({ messageChannel: "telegram", sessionKey: "agent:main:main", agentId: "main" } as never)!;
    const out = (await tool.execute("c1", { peer: PEER })) as { content: Array<{ text: string }>; details: Record<string, unknown> };
    const text = out.content[0]!.text;
    expect(text).toStartWith(`1 message(s) from ${PEER}, oldest first, including those its own conversation already showed.`);
    expect(text).toContain(`from="${PEER}" posted_at="`);
    expect(text).toContain("Can you review this?");
    expect(out.details).toMatchObject({ returned: 1, total: 1 });
    // Read-only: a second read returns the same message.
    expect(((await tool.execute("c2", { peer: PEER })) as { content: Array<{ text: string }> }).content[0]!.text).toBe(text);
    expect(((await tool.execute("c3", { peer: "nope" })) as { content: Array<{ text: string }> }).content[0]!.text).toStartWith("Refused: peer must be");
  });
});
