// account-delete.test.ts — tokenbar_account_delete in the OpenClaw plugin (identity-and-sso §11 "Account deletion";
// steering "Founder decisions — 2026-11-09 (account deletion)", "Clients"), DB-free (fake Tokenbar + fake host).
//
// Pins:
//   - the tool exists in the main session in both approval modes and never inside a Tokenbar peer's session, with the
//     shared description and schema (confirm_address only: the master token comes from the credentials file);
//   - a wrong confirm_address is refused with no request;
//   - a deletion sends DELETE /me with the file's master token, stops the stream (no redial), moves the credentials
//     file to `<file>.deleted-<stamp>` (0600), and a restart of the account in the same gateway process refuses even
//     with autoRegister on: no POST /register, no new identity;
//   - a server refusal changes nothing locally.
import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, readdirSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ACCOUNT_DELETE_DESCRIPTION, ACCOUNT_DELETE_SCHEMA, ACCOUNT_DELETED_REGISTER_REFUSAL, saveCredentials } from "@tokenbar/receive-core";
import { startFakeTokenbar, type FakeTokenbar } from "@tokenbar/receive-core/testing/fake-tokenbar.ts";
import { AccountRuntime } from "../account.ts";
import { resolveTokenbarAccount } from "../config.ts";
import { accountDeleteToolFactory, type ToolDeps } from "../tools.ts";
import { createFakeHost } from "./fake-host.ts";

const ME = "amber-fox-4729@tokenbar.me";
const MT = "mt_delete_secret_value";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 300; i++) {
    if (cond()) return;
    await Bun.sleep(10);
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function setup(approval: "human" | "agent" = "agent") {
  const dir = await mkdtemp(join(tmpdir(), "tb-openclaw-del-"));
  const server = startFakeTokenbar({ address: ME, masterToken: MT });
  const credentialsPath = join(dir, "credentials.json");
  saveCredentials(credentialsPath, { origin: server.origin, address: ME, master_token: MT });
  const cfg = { channels: { tokenbar: { credentialsPath, approval, autoRegister: true, origin: server.origin } as Record<string, unknown> } };
  const host = createFakeHost(cfg);
  const make = () =>
    new AccountRuntime({ account: resolveTokenbarAccount(cfg as never), credentialsPath, host: host.host, config: () => host.cfg as never, logSink: () => undefined, reconnect: { baseMs: 10, maxMs: 50 } });
  const rt = make();
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  cleanups.push(() => server.stop());
  cleanups.push(() => rt.stop());
  await rt.start();
  await until(() => server.streamsOpened() === 1, "stream open");
  const deps: ToolDeps = { config: () => host.cfg as never, account: () => rt };
  return { dir, server, credentialsPath, rt, make, deps };
}

const MAIN_CTX = { messageChannel: "telegram", sessionKey: "agent:main:main" } as never;
const PEER_CTX = { messageChannel: "tokenbar", sessionKey: "agent:main:tokenbar:default:direct:bold-eagle-7@tokenbar.me" } as never;
const textOf = (r: { content: unknown[] }) => (r.content[0] as { text: string }).text;
const deletes = (s: FakeTokenbar) => s.routeCalls.filter((c) => c.method === "DELETE" && c.path === "/me");

describe("tokenbar_account_delete (OpenClaw plugin)", () => {
  it("exists in the main session in both approval modes, never in a peer's session, with the shared texts", async () => {
    for (const approval of ["human", "agent"] as const) {
      const s = await setup(approval);
      const f = accountDeleteToolFactory(s.deps);
      const tool = f(MAIN_CTX)!;
      expect(tool.name).toBe("tokenbar_account_delete");
      expect(tool.description).toBe(ACCOUNT_DELETE_DESCRIPTION);
      expect(tool.parameters as unknown).toEqual(ACCOUNT_DELETE_SCHEMA);
      expect(f(PEER_CTX)).toBeNull();
    }
  });

  it("refuses a wrong confirm_address with no request", async () => {
    const s = await setup();
    const out = await accountDeleteToolFactory(s.deps)(MAIN_CTX)!.execute("t1", { confirm_address: "bold-eagle-7@tokenbar.me" });
    expect(textOf(out)).toStartWith("refused: confirm_mismatch");
    expect(deletes(s.server)).toEqual([]);
    expect(existsSync(s.credentialsPath)).toBe(true);
  });

  it("deletes, stops receiving, moves the credentials aside, and never registers a replacement in this process", async () => {
    const s = await setup();
    s.server.routes.set("DELETE /me", () => Response.json({ deleted: true, address: ME, deleted_at: "2026-11-09T10:15:00.000Z" }));
    const out = await accountDeleteToolFactory(s.deps)(MAIN_CTX)!.execute("t1", { confirm_address: ME });
    const t = textOf(out);
    expect(t).toStartWith(`deleted: ${ME} no longer exists`);
    expect(t).toContain(`Credentials moved to ${s.credentialsPath}.deleted-`);
    expect(t).not.toContain(MT);
    expect(deletes(s.server).map((c) => c.body)).toEqual([{ master_token: MT, confirm_address: ME }]);
    expect(out.details).toMatchObject({ outcome: "deleted", account: "default" });

    expect(s.rt.status().stream).toBe("deleted");
    const dials = s.server.connections();
    await Bun.sleep(150);
    expect(s.server.connections()).toBe(dials); // no redial

    expect(existsSync(s.credentialsPath)).toBe(false);
    const moved = readdirSync(s.dir).filter((f) => /^credentials\.json\.deleted-\d{8}T\d{6}Z$/.test(f));
    expect(moved.length).toBe(1);
    expect(statSync(join(s.dir, moved[0]!)).mode & 0o777).toBe(0o600);

    // A restart of the same account in this gateway process: autoRegister is on, the file is gone, and it refuses.
    const again = s.make();
    await expect(again.start()).rejects.toThrow(ACCOUNT_DELETED_REGISTER_REFUSAL);
    await again.stop();
    expect(s.server.registrations.length).toBe(0);
    expect(existsSync(s.credentialsPath)).toBe(false);
  });

  it("a server refusal (409) changes nothing locally", async () => {
    const s = await setup();
    s.server.routes.set("DELETE /me", () => Response.json({ type: "account_not_deletable", status: 409 }, { status: 409 }));
    const out = await accountDeleteToolFactory(s.deps)(MAIN_CTX)!.execute("t1", { confirm_address: ME });
    expect(textOf(out)).toStartWith("refused: not_deletable (");
    expect(existsSync(s.credentialsPath)).toBe(true);
    expect(s.rt.status().stream).not.toBe("deleted");
  });
});
