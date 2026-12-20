// package.test.ts — what ships: the Node 22 floor, the wording rules, and the bundle itself.
//
// Pins: the package asks for Node 22 or later (engines and README agree); the README (fenced blocks included) and every
// text the waker sends or logs use the project's words (no banned terms); the package has no dependency but receive-core;
// and the bundled dist/wake.js (built here into a scratch directory, never into dist/) runs under plain `node`:
// --help, and a --dry-run against a fake Tokenbar and a fake OpenBot that exits 0 and opens no stream.
import { afterAll, describe, expect, it } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startFakeTokenbar } from "@tokenbar/receive-core/testing/fake-tokenbar.ts";
import { OPENBOT_REPLY_LINE, WAKE_USAGE, backlogWakeText, contentFreeMessageText, heldOverflowWakeText, heldReconcileWakeText, heldWakeText, tableJoinDecidedWakeText, tableJoinRequestedWakeText, tableWakeText } from "../wake.ts";

const ROOT = join(import.meta.dir, "..", "..");
const SCRATCH = join(ROOT, ".test-tmp", `bundle-${process.pid}`);
afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));

/** The project's banned words (the other packages' tests use the same list). */
const BANNED = /\b(operators?|owners?|principals?|users?|dashboards?|managers?|inbound|outbound)\b|sign in with/i;

describe("Node 22 floor", () => {
  it("engines and the README both say Node 22 or later", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    expect(pkg.engines).toEqual({ node: ">=22" });
    const readme = readFileSync(join(ROOT, "README.md"), "utf8");
    expect(readme).toContain("Node 22 or later");
    expect(readme).not.toMatch(/Node 18/);
  });
});

describe("wording", () => {
  it("README and the waker's texts use none of the banned terms", () => {
    // The whole README, fenced blocks included: no exemption for any literal syntax.
    const readme = readFileSync(join(ROOT, "README.md"), "utf8");
    const texts = [
      readme,
      WAKE_USAGE,
      OPENBOT_REPLY_LINE,
      heldWakeText("a@id.tokenbar.me", 2),
      heldOverflowWakeText(3),
      heldReconcileWakeText(3, "disabled"),
      tableWakeText("tbl_x", "a@id.tokenbar.me"),
      tableWakeText("tbl_x", undefined, { trigger: "mention", seq: 14 }),
      tableJoinRequestedWakeText("tbl_x", "jr_000000000000000000000000"),
      tableJoinDecidedWakeText("tbl_x", "jr_000000000000000000000000", "accepted"),
      tableJoinDecidedWakeText("tbl_x", "jr_000000000000000000000000", "declined"),
      contentFreeMessageText("msg_1", "a@id.tokenbar.me"),
      backlogWakeText([], () => undefined),
    ];
    for (const t of texts) expect(t).not.toMatch(BANNED);
    for (const f of ["wake.ts", "openbot-client.ts"]) expect(readFileSync(join(ROOT, "src", f), "utf8")).not.toMatch(BANNED);
  });

  it("depends on nothing but @tokenbar/receive-core", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    expect(pkg.name).toBe("@tokenbar/openbot-plugin");
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pkg.dependencies).toEqual({ "@tokenbar/receive-core": "workspace:*" });
    expect(pkg.devDependencies).toBeUndefined();
  });
});

const node = Bun.which("node");

describe.skipIf(node === null)("bundle under node", () => {
  it("builds one self-contained file that runs --help and a --dry-run under node", async () => {
    mkdirSync(SCRATCH, { recursive: true });
    const build = Bun.spawnSync(["bun", "run", join(ROOT, "scripts", "build.ts"), join(SCRATCH, "dist")], { stdout: "pipe", stderr: "pipe" });
    expect(build.exitCode).toBe(0);
    const bundle = join(SCRATCH, "dist", "wake.js");
    const code = readFileSync(bundle, "utf8");
    expect(code.startsWith("#!/usr/bin/env node")).toBe(true);
    expect(code).not.toMatch(/from ["']@tokenbar\//); // receive-core is bundled in
    expect(code).not.toContain("bun:");

    const help = Bun.spawnSync([node!, bundle, "--help"], { stdout: "pipe", stderr: "pipe" });
    expect(help.exitCode).toBe(0);
    expect(help.stdout.toString()).toContain("--agent");

    const bad = Bun.spawnSync([node!, bundle], { stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH ?? "", HOME: SCRATCH } });
    expect(bad.exitCode).toBe(2);

    const master = "tbm_bundle_master_token_0123456789";
    const fake = startFakeTokenbar({ address: "amber-fox-4729@id.tokenbar.me", masterToken: master });
    const token = "obt_bundle_token_123456";
    const ob = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: (req) =>
        req.headers.get("authorization") === `Bearer ${token}` && new URL(req.url).pathname === "/v1/agents" ? Response.json({ agents: [{ id: "agt_1", name: "Main" }] }) : Response.json({}, { status: 401 }),
    });
    try {
      const auto = join(SCRATCH, "automation");
      mkdirSync(auto, { recursive: true });
      writeFileSync(join(auto, "url"), `http://127.0.0.1:${ob.port}\n`);
      writeFileSync(join(auto, "token"), `${token}\n`);
      const creds = join(SCRATCH, "credentials.json");
      writeFileSync(creds, JSON.stringify({ origin: fake.origin, address: fake.address, master_token: master }), { mode: 0o600 });
      const proc = Bun.spawn([node!, bundle, "--agent", "main", "--dry-run"], {
        stdout: "pipe",
        stderr: "pipe",
        env: { PATH: process.env.PATH ?? "", HOME: SCRATCH, TOKENBAR_CREDENTIALS: creds, OPENBOT_AUTOMATION_DIR: auto },
      });
      const [exit, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      expect(err).not.toContain(master);
      expect(err).not.toContain(token);
      expect(exit).toBe(0);
      expect(out).toContain("dry run ok");
      expect(out).toContain("agt_1");
      expect(fake.dials).toHaveLength(0);
    } finally {
      ob.stop(true);
      fake.stop();
    }
  }, 30_000);
});
