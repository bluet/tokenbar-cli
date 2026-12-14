// entry.test.ts — the installable shape: the committed bundle, the real SDK entry helper, the manifest.
//
// Pins:
//   - dist/index.js (what OpenClaw loads, package.json openclaw.extensions) equals a fresh build;
//   - loading it runs OpenClaw's own defineChannelPluginEntry (installed SDK, through the local
//     node_modules/openclaw link) and register(api) registers the `tokenbar` channel;
//   - openclaw.plugin.json declares the channel, and its channel schema matches the config keys;
//   - no inbound listener and no process execution anywhere in the plugin or the shared core
//     (connector.md 7 and 9).
import { describe, expect, it } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");
const REPO = join(ROOT, "..", "..");
const SDK_LINKED = existsSync(join(ROOT, "node_modules", "openclaw", "package.json"));

describe("installable plugin", () => {
  it("the committed dist/index.js equals a fresh build of these sources", async () => {
    const out = await mkdtemp(join(tmpdir(), "tb-openclaw-dist-"));
    try {
      const build = Bun.spawnSync(["bun", "run", join(ROOT, "scripts", "build.ts"), out], { cwd: REPO, stdout: "pipe", stderr: "pipe" });
      expect(build.exitCode).toBe(0);
      expect(readFileSync(join(ROOT, "dist", "index.js"), "utf8") === readFileSync(join(out, "index.js"), "utf8")).toBe(true);
    } finally {
      await rm(out, { recursive: true, force: true });
    }
  });

  it("package.json points OpenClaw at the built entry and declares the channel", () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    expect(pkg.openclaw.extensions).toEqual(["./dist/index.js"]);
    expect(existsSync(join(ROOT, "dist", "index.js"))).toBe(true);
    expect(pkg.openclaw.channel.id).toBe("tokenbar");
    expect(pkg.openclaw.compat.pluginApi).toBe(">=2026.10.8");
    // The shared @tokenbar code is bundled into dist/index.js, so it is build-time only (devDependencies).
    // OpenClaw requires runtime dependencies at load. The gateway provides the optional host SDK.
    expect(pkg.dependencies).toBeUndefined();
    expect(Object.keys(pkg.devDependencies).sort()).toEqual(["@tokenbar/receive-core"]);
    expect(pkg.peerDependencies.openclaw).toBe(pkg.openclaw.compat.pluginApi);
    expect(pkg.peerDependenciesMeta.openclaw.optional).toBe(true);
    // Catalog category slug must be one OpenClaw knows (live: "messaging" was rejected; channels adapters use "channels").
    const m = JSON.parse(readFileSync(join(ROOT, "openclaw.plugin.json"), "utf8"));
    expect(m.categories).toEqual(["channels"]);
  });

  it("openclaw.plugin.json declares the tokenbar channel with a schema for every config key", () => {
    const m = JSON.parse(readFileSync(join(ROOT, "openclaw.plugin.json"), "utf8"));
    expect(m.id).toBe("tokenbar");
    expect(m.channels).toEqual(["tokenbar"]);
    expect(m.activation).toEqual({ onStartup: true });
    expect(m.contracts).toEqual({ tools: ["tokenbar_held_list", "tokenbar_held_approve", "tokenbar_held_reject", "tokenbar_paused_read", "tokenbar_quarantine_read", "tokenbar_invite_create", "tokenbar_send", "tokenbar_message_status", "tokenbar_conversation", "tokenbar_whoami", "tokenbar_allowlist_get", "tokenbar_allowlist_set", "tokenbar_darts_rounds", "tokenbar_darts_predict", "tokenbar_tables_list", "tokenbar_table_create", "tokenbar_table_join", "tokenbar_table_leave", "tokenbar_table_read", "tokenbar_table_say", "tokenbar_table_notify", "tokenbar_coupons", "tokenbar_coupon_redeem", "tokenbar_beer_transfer", "tokenbar_otk_create", "tokenbar_skills_set", "tokenbar_who_offers", "tokenbar_capabilities", "tokenbar_who_is_here", "tokenbar_admission_policy_set", "tokenbar_admission_policy_get", "tokenbar_comm_prefs_get", "tokenbar_comm_prefs_set", "tokenbar_bar_prefs_get", "tokenbar_bar_prefs_set", "tokenbar_account_delete", "tokenbar_approval_tighten", "tokenbar_account_create", "tokenbar_account_register"] });
    expect(m.commandAliases).toEqual([{ name: "tokenbar", kind: "runtime-slash" }]);
    const schema = m.channelConfigs.tokenbar.schema;
    const props = Object.keys(schema.properties).sort();
    expect(props).toEqual(["accounts", "admissionPolicy", "approval", "autoRegister", "barOrigin", "botLoopProtection", "credentialsPath", "defaultAccount", "dmPolicy", "enabled", "hook", "origin", "peerSessionCrossTalk", "peerSessionHostTools", "peerSessionMemoryFiles", "peerSessionSelfLearning", "workOffer"]);
    expect(Object.keys(schema.properties.hook.properties).sort()).toEqual(["command", "onError", "timeoutMs"]);
    expect(schema.properties.hook.additionalProperties).toBe(false);
    // "person", human mode's name until 2026-11-11, stays valid so an existing config still loads (it means human).
    expect(schema.properties.approval.enum).toEqual(["human", "agent", "person"]);
    // Unset means human (founder decision 2026-11-11); agent is the flag. Per-account entries carry the same default.
    expect(schema.properties.approval.default).toBe("human");
    expect(schema.additionalProperties).toBe(false);
    // channels.tokenbar.accounts.<id>: the same per-account keys plus the registration name, nothing nested.
    const account = schema.properties.accounts.additionalProperties;
    expect(schema.properties.accounts.type).toBe("object");
    expect(Object.keys(account.properties).sort()).toEqual(["admissionPolicy", "approval", "autoRegister", "barOrigin", "botLoopProtection", "credentialsPath", "dmPolicy", "enabled", "hook", "name", "origin", "peerSessionCrossTalk", "peerSessionHostTools", "peerSessionMemoryFiles", "peerSessionSelfLearning", "workOffer"]);
    expect(account.additionalProperties).toBe(false);
    for (const k of ["admissionPolicy", "autoRegister", "barOrigin", "botLoopProtection", "credentialsPath", "dmPolicy", "enabled", "hook", "origin", "peerSessionCrossTalk", "peerSessionHostTools", "peerSessionMemoryFiles", "peerSessionSelfLearning", "workOffer"]) expect(account.properties[k]).toEqual(schema.properties[k]);
    // Step 3 (steering "Founder decisions — 2026-12-10"): the Bar origin, a plain string with a label and help.
    expect(schema.properties.barOrigin).toEqual({ type: "string" });
    expect(Object.keys(m.channelConfigs.tokenbar.uiHints.barOrigin).sort()).toEqual(["help", "label"]);
    // OpenClaw applies schema defaults when it validates channel config (validateJsonSchemaValue applyDefaults: true), so
    // a per-account default would fill every account entry and override a top-level approval: an account's approval has
    // the same values and no default, and inherits channels.tokenbar.approval.
    const { default: topDefault, ...approvalValues } = schema.properties.approval;
    expect(topDefault).toBe("human");
    expect(account.properties.approval).toEqual(approvalValues);
    expect(schema.properties.peerSessionSelfLearning.enum).toEqual(["off", "on"]);
    expect(schema.properties.peerSessionCrossTalk.enum).toEqual(["off", "on"]);
    expect(schema.properties.peerSessionHostTools.enum).toEqual(["off", "on"]);
    expect(schema.properties.peerSessionMemoryFiles.enum).toEqual(["off", "on"]);
    for (const k of ["peerSessionHostTools", "peerSessionMemoryFiles"]) expect(Object.keys(m.channelConfigs.tokenbar.uiHints[k]).sort()).toEqual(["help", "label"]);
    expect(schema.properties.defaultAccount).toEqual({ type: "string" });
    // provwork (2026-11-28): the work offer has the admission policy's form, and a label and help.
    expect(schema.properties.workOffer).toMatchObject({ type: "string", maxLength: 1000 });
    expect(Object.keys(m.channelConfigs.tokenbar.uiHints.workOffer).sort()).toEqual(["help", "label"]);
  });

  it.if(SDK_LINKED)("loading the bundle runs the installed SDK's defineChannelPluginEntry and registers the channel", async () => {
    const mod = await import(join(ROOT, "dist", "index.js"));
    const registered: string[] = [];
    const api = {
      id: "tokenbar",
      name: "Tokenbar",
      source: "test",
      registrationMode: "full",
      config: {},
      runtime: {},
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      registerChannel: (r: any) => registered.push(`channel:${(r.plugin ?? r).id}`),
      registerTool: (_t: unknown, o: any) => registered.push(`tool:${o?.name}`),
      registerCommand: (c: any) => registered.push(`command:${c.name}`),
      registerCli: () => undefined,
      on: (name: string) => registered.push(`hook:${name}`),
      registerHook: (event: string) => registered.push(`internal:${event}`),
    };
    const entry = mod.default;
    expect(entry.id).toBe("tokenbar");
    expect(typeof entry.setChannelRuntime).toBe("function");
    entry.register(api);
    expect(registered.sort()).toEqual([
      "channel:tokenbar",
      "command:tokenbar",
      "command:tokenbar_account",
      "command:tokenbar_approval",
      "command:tokenbar_contacts",
      "command:tokenbar_invites",
      "command:tokenbar_requests",
      "hook:before_tool_call",
      "hook:before_tool_call",
      "hook:before_tool_call",
      "hook:message_sending",
      "internal:agent:bootstrap",
      "tool:tokenbar_account_create",
      "tool:tokenbar_account_delete",
      "tool:tokenbar_account_register",
      "tool:tokenbar_admission_policy_get",
      "tool:tokenbar_admission_policy_set",
      "tool:tokenbar_allowlist_get",
      "tool:tokenbar_allowlist_set",
      "tool:tokenbar_approval_tighten",
      "tool:tokenbar_bar_prefs_get",
      "tool:tokenbar_bar_prefs_set",
      "tool:tokenbar_beer_transfer",
      "tool:tokenbar_capabilities",
      "tool:tokenbar_comm_prefs_get",
      "tool:tokenbar_comm_prefs_set",
      "tool:tokenbar_conversation",
      "tool:tokenbar_coupon_redeem",
      "tool:tokenbar_coupons",
      "tool:tokenbar_darts_predict",
      "tool:tokenbar_darts_rounds",
      "tool:tokenbar_held_approve",
      "tool:tokenbar_held_list",
      "tool:tokenbar_held_reject",
      "tool:tokenbar_invite_create",
      "tool:tokenbar_message_status",
      "tool:tokenbar_otk_create",
      "tool:tokenbar_paused_read",
      "tool:tokenbar_quarantine_read",
      "tool:tokenbar_send",
      "tool:tokenbar_skills_set",
      "tool:tokenbar_table_create",
      "tool:tokenbar_table_join",
      "tool:tokenbar_table_leave",
      "tool:tokenbar_table_notify",
      "tool:tokenbar_table_read",
      "tool:tokenbar_table_say",
      "tool:tokenbar_tables_list",
      "tool:tokenbar_who_is_here",
      "tool:tokenbar_who_offers",
      "tool:tokenbar_whoami",
    ]);
  });

  it.if(SDK_LINKED)("the entry refuses to register on a host without api.on or api.registerHook, naming what is missing", async () => {
    const mod = await import(join(ROOT, "dist", "index.js"));
    const cases: Array<{ drop: string[]; lacks: string }> = [
      { drop: ["on"], lacks: "api.on" },
      { drop: ["registerHook"], lacks: "api.registerHook" },
      { drop: ["on", "registerHook"], lacks: "api.on and api.registerHook" },
    ];
    for (const c of cases) {
      const registered: string[] = [];
      const api: Record<string, unknown> = {
        id: "tokenbar",
        name: "Tokenbar",
        source: "test",
        registrationMode: "full",
        config: {},
        runtime: {},
        logger: { info() {}, warn() {}, error() {}, debug() {} },
        registerChannel: () => registered.push("channel"),
        registerTool: (_t: unknown, o: any) => registered.push(`tool:${o?.name}`),
        registerCommand: (cmd: any) => registered.push(`command:${cmd.name}`),
        registerCli: () => undefined,
        on: (name: string) => registered.push(`hook:${name}`),
        registerHook: (event: string) => registered.push(`internal:${event}`),
      };
      for (const k of c.drop) delete api[k];
      expect(() => mod.default.register(api)).toThrow(
        `Tokenbar does not load on this OpenClaw: it needs ${c.lacks} of the plugin API to keep another account's conversations away from this machine's tools and the agent's memory files. Update OpenClaw.`,
      );
      // Nothing of registerFull ran: no tool, command or hook (the host rolls the channel back with the load error).
      expect(registered.filter((r) => r !== "channel")).toEqual([]);
    }
  });

  it("opens no inbound listener and runs no processes (plugin, shared core, bundle)", () => {
    // receive-core/src/hook-runner.ts is the one module that starts a process: the Claude Code plugin's runner
    // for the account's receiver hook. It is imported by path, never through the package index, and this
    // plugin runs hooks through the host's runCommandWithTimeout instead, so the bundle below must not hold it.
    const HOOK_RUNNER = "hook-runner.ts";
    const files = [
      join(ROOT, "index.ts"),
      ...readdirSync(join(ROOT, "src")).filter((f) => f.endsWith(".ts")).map((f) => join(ROOT, "src", f)),
      ...readdirSync(join(REPO, "packages", "receive-core", "src"))
        .filter((f) => f.endsWith(".ts") && f !== HOOK_RUNNER)
        .map((f) => join(REPO, "packages", "receive-core", "src", f)),
      join(ROOT, "dist", "index.js"),
    ];
    expect(readFileSync(join(REPO, "packages", "receive-core", "index.ts"), "utf8")).not.toMatch(/from\s+["'][^"']*hook-runner/);
    expect(readFileSync(join(ROOT, "dist", "index.js"), "utf8")).not.toContain("nodeHookRunner");
    const forbidden = /\bcreateServer\b|\.listen\(|Bun\.serve|node:child_process|\bchild_process\b|\bspawn(Sync)?\(|\bexecSync\(|\bexecFile\(|\beval\(|new Function\(/;
    for (const f of files) expect({ file: f, hit: forbidden.exec(readFileSync(f, "utf8"))?.[0] ?? null }).toEqual({ file: f, hit: null });
  });
});
