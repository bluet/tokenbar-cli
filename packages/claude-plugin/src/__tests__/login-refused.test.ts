// login-refused.test.ts — a login the server refuses (brief plug1, 2026-11-22): receive-core's loop ends failed on a
// 401 from POST /login (stream-loop.test.ts), and tokenbar_whoami's `stream:` line names the refusal and the reason
// code. The server's answer is core reasons.ts login_failed.
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CLAUDE_CODE_CLIENT_NAME } from "../config.ts";
import { createPlugin } from "../plugin.ts";

const ME = "amber-fox-4729@tokenbar.me";
const LOGIN_FAILED = { type: "https://tokenbar.me/errors/unauthorized", title: "Unauthorized", status: 401, detail: "The address and master token were not accepted. Do not send the same pair again.", reason: "login_failed" };

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

describe("a login the server refuses", () => {
  it("tokenbar_whoami's stream line names the refusal and the reason code", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tb-claude-login-refused-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const creds = join(dir, "creds.json");
    await writeFile(creds, JSON.stringify({ origin: "https://test.tokenbar.me", address: ME, master_token: "mt_a_refused_value" }), { mode: 0o600 });
    const fetchImpl = (async (input: string | URL | Request) => {
      if (new URL(String(input)).pathname === "/login") return new Response(JSON.stringify(LOGIN_FAILED), { status: 401, headers: { "Content-Type": "application/problem+json" } });
      return new Response(JSON.stringify({ type: "not_found", status: 404 }), { status: 404 });
    }) as typeof fetch;
    const plugin = await createPlugin({
      env: { CLAUDE_PLUGIN_DATA: dir, TOKENBAR_CREDENTIALS: creds, TOKENBAR_APPROVAL: "agent" },
      fetch: fetchImpl,
      log: () => undefined,
      stream: true,
      reconnect: { baseMs: 10, maxMs: 50 },
      dial: async () => {
        throw Object.assign(new Error("HTTP 503"), { status: 503 });
      },
    });
    cleanups.push(() => plugin.stop());
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: CLAUDE_CODE_CLIENT_NAME, version: "0" });
    await plugin.server.connect(st);
    await client.connect(ct);
    cleanups.push(() => client.close());
    await plugin.start();
    const streamLine = async () => {
      const r = (await client.callTool({ name: "tokenbar_account", arguments: { action: "whoami" } })) as { content: Array<{ text: string }> };
      return r.content.map((c) => c.text).join("\n").split("\n").find((l) => l.startsWith("stream: ")) ?? "";
    };
    const deadline = Date.now() + 5_000;
    let line = await streamLine();
    while (!line.startsWith("stream: failed") && Date.now() < deadline) {
      await Bun.sleep(10);
      line = await streamLine();
    }
    expect(line).toStartWith("stream: failed: ");
    expect(line).toContain("refused the login");
    expect(line).toContain("login_failed");
  });
});
