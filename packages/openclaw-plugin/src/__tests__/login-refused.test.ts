// login-refused.test.ts — a login the server refuses (brief plug1, 2026-11-22): receive-core's loop ends failed on a
// 401 from POST /login (stream-loop.test.ts), and the account's status line, which tokenbar_whoami prints as
// `stream:`, names the refusal and the reason code.
import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { saveCredentials } from "@tokenbar/receive-core";
import { startFakeTokenbar } from "@tokenbar/receive-core/testing/fake-tokenbar.ts";
import { AccountRuntime } from "../account.ts";
import { resolveTokenbarAccount } from "../config.ts";
import { createFakeHost } from "./fake-host.ts";

const ME = "amber-fox-4729@tokenbar.me";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

describe("a login the server refuses", () => {
  it("the account's status line names the refusal and the reason code", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tb-openclaw-login-refused-"));
    const server = startFakeTokenbar({ address: ME, masterToken: "mt_the_server_value" });
    const credentialsPath = join(dir, "credentials.json");
    saveCredentials(credentialsPath, { origin: server.origin, address: ME, master_token: "mt_a_refused_value" });
    const cfg = { channels: { tokenbar: { credentialsPath } } };
    const host = createFakeHost(cfg);
    const rt = new AccountRuntime({
      account: resolveTokenbarAccount(cfg as never),
      credentialsPath,
      host: host.host,
      config: () => host.cfg as never,
      logSink: () => undefined,
      reconnect: { baseMs: 10, maxMs: 50 },
    });
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    cleanups.push(() => server.stop());
    cleanups.push(() => rt.stop());
    await rt.start();
    const deadline = Date.now() + 5_000;
    while (!rt.status().stream.startsWith("failed") && Date.now() < deadline) await Bun.sleep(5);
    const stream = rt.status().stream;
    expect(stream).toStartWith("failed: ");
    expect(stream).toContain("refused the login");
    expect(stream).toContain("login_failed");
  });
});
