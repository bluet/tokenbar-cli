// update-command.test.ts — "/tokenbar_update" (update.ts): the person's check for a newer plugin release and the one fixed
// update command, with a mocked fetch and a mocked runner (no network, no process).
//
// Pins: one of the noun commands (HITL_COMMAND_NAMES) with the legacy command's scopes and requireAuth, never a model
// tool (the fifteen tools unchanged); refused from a Tokenbar conversation before anything is fetched or run; works with
// zero or several accounts configured; check reads the installed version from package.json and GitHub's latest release
// with no Tokenbar credential, and answers up to date, update available, no release yet (404) or unreachable without
// throwing; a redirect is followed only to an https GitHub host; apply re-checks the caller first, then runs exactly
// ["openclaw", "plugins", "update", "tokenbar"] (no --force, --accept-capabilities or --dangerously-force-unsafe-install),
// strips terminal escapes, caps the output at 1500 characters and names the manual command when it fails; any other
// argument is the usage and runs nothing.

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DOMAIN_TOOL_NAMES } from "../tool-names.ts";
import { COMMAND_CHANNEL_REFUSAL, COMMAND_SCOPES, HITL_COMMAND_NAMES, hitlCommands, registerTokenbarTools, tokenbarUpdateCommand, type ToolDeps } from "../tools.ts";
import {
  APPLY_ARGV,
  APPLY_FALLBACK,
  FALLBACK_VERSION,
  MANUAL_UPDATE,
  OUTPUT_CAP,
  RELEASES_URL,
  RELOAD_NOTE,
  UPDATE_DESCRIPTION,
  UPDATE_USAGE,
  UpdateCheckError,
  applyText,
  checkText,
  compareSemver,
  githubGet,
  hostUpdateRunner,
  installedVersion,
  parseSemver,
  sanitizeOutput,
  type UpdateDeps,
  type UpdateRunResult,
} from "../update.ts";

const ROOT = join(import.meta.dir, "..", "..");
const INSTALLED = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")).version as string;
const PEER = "bold-eagle-7@tokenbar.me";
const BANNED = /\b(operators?|owners?|principals?|users?|dashboards?|managers?|inbound|outbound)\b|sign in with/i;

type Call = { url: string; init: RequestInit };

/** A fetch that records each call and answers `answers` in turn (a Response, or an Error to throw). */
function fakeFetch(...answers: Array<Response | Error | (() => Response)>): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const f = (async (url: string | URL | Request, init: RequestInit = {}) => {
    calls.push({ url: String(url), init });
    const a = answers[Math.min(calls.length - 1, answers.length - 1)]!;
    if (a instanceof Error) throw a;
    return typeof a === "function" ? a() : a.clone();
  }) as unknown as typeof fetch;
  return { fetch: f, calls };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const redirect = (location: string, status = 302) => new Response(null, { status, headers: { location } });

/** A runner that records each argv and answers `answer` (or throws it). */
function fakeRunner(answer: Partial<UpdateRunResult> | Error = { code: 0, stdout: "Updated tokenbar\n", stderr: "" }) {
  const calls: Array<{ argv: string[]; timeoutMs: number }> = [];
  const run = async (argv: string[], o: { timeoutMs: number }): Promise<UpdateRunResult> => {
    calls.push({ argv: [...argv], timeoutMs: o.timeoutMs });
    if (answer instanceof Error) throw answer;
    return { code: null, stdout: "", stderr: "", ...answer };
  };
  return { runner: () => run, calls };
}

/** Run "/tokenbar_update <args>" as the registered command does, from telegram unless `extra` says otherwise. */
function command(update: UpdateDeps, accounts: Record<string, unknown> | undefined = undefined) {
  const cfg = accounts === undefined ? {} : { channels: { tokenbar: { accounts } } };
  const deps: ToolDeps = { config: () => cfg as never, update };
  const def = hitlCommands(deps).find((c) => c.name === "tokenbar_update")!;
  return async (args: string, extra: Record<string, unknown> = {}): Promise<string> => {
    const out = await def.handler({ channel: "telegram", args, commandBody: `/tokenbar_update ${args}`, isAuthorizedSender: true, config: {}, ...extra } as never);
    return (out as { text: string }).text;
  };
}

describe("registration: a person's command, never a model tool", () => {
  it("is the sixth noun command, with the legacy command's scopes and requireAuth", () => {
    expect(HITL_COMMAND_NAMES).toEqual(["tokenbar_account", "tokenbar_requests", "tokenbar_contacts", "tokenbar_invites", "tokenbar_approval", "tokenbar_update"]);
    const def = tokenbarUpdateCommand({ config: () => ({}) as never });
    expect(def.name).toBe("tokenbar_update");
    expect(def.requireAuth).toBe(true);
    expect(def.requiredScopes).toEqual([...COMMAND_SCOPES]);
    expect(def.acceptsArgs).toBe(true);
    expect(def.description).toBe(UPDATE_DESCRIPTION);
  });

  it("registerFull registers it as a command and the tool list stays the fifteen", () => {
    const tools: string[] = [];
    const commands: string[] = [];
    registerTokenbarTools({ registerTool: (_f: unknown, o: any) => tools.push(o.name), registerCommand: (c: any) => commands.push(c.name), runtime: { config: { current: () => ({}) } } } as never);
    expect(tools).toEqual([...DOMAIN_TOOL_NAMES]);
    expect(tools).toHaveLength(15);
    expect(tools).not.toContain("tokenbar_update");
    expect(commands).toEqual(["tokenbar", ...HITL_COMMAND_NAMES]);
    const manifest = JSON.parse(readFileSync(join(ROOT, "openclaw.plugin.json"), "utf8"));
    expect(manifest.contracts.tools).not.toContain("tokenbar_update");
  });

  it("its texts are short and clean", () => {
    for (const t of [UPDATE_DESCRIPTION, UPDATE_USAGE, MANUAL_UPDATE, APPLY_FALLBACK, RELOAD_NOTE]) {
      expect({ t, hit: BANNED.exec(t)?.[0] ?? null }).toEqual({ t, hit: null });
      expect(t.length).toBeLessThanOrEqual(500);
    }
    expect(MANUAL_UPDATE).toContain('"openclaw plugins update tokenbar"');
    expect(MANUAL_UPDATE).toContain('"/tokenbar_update apply"');
    expect(MANUAL_UPDATE).toContain("auto-update is off by default");
  });
});

describe("where it runs", () => {
  it("from a Tokenbar conversation every form is refused before anything is fetched, checked or run", async () => {
    const f = fakeFetch(json(200, { tag_name: "v9.9.9" }));
    const r = fakeRunner();
    let checks = 0;
    const run = command({ fetch: f.fetch, runner: r.runner });
    for (const args of ["", "check", "apply", "nonsense"]) {
      for (const extra of [
        { channel: "tokenbar" },
        { channel: " TokenBar " },
        { channel: "telegram", channelId: "TOKENBAR\t" },
        { channel: "telegram", sessionKey: `agent:main:tokenbar:default:direct:${PEER}` },
      ]) {
        expect(await run(args, { ...extra, assertOwnerCurrent: () => void (checks += 1) })).toBe(COMMAND_CHANNEL_REFUSAL);
      }
    }
    expect(f.calls).toHaveLength(0);
    expect(r.calls).toHaveLength(0);
    expect(checks).toBe(0);
  });

  it("works with no account configured and with several (it updates the plugin, not an account)", async () => {
    for (const accounts of [undefined, {}, { a: { credentialsPath: "/x/a.json" }, b: { credentialsPath: "/x/b.json" } }]) {
      const f = fakeFetch(json(200, { tag_name: `v${INSTALLED}` }));
      const out = await command({ fetch: f.fetch, version: () => INSTALLED }, accounts)("");
      expect(out).toStartWith(`Tokenbar plugin for OpenClaw: installed ${INSTALLED}; latest release: ${INSTALLED}\nUp to date.`);
      expect(out).not.toContain("--account");
    }
  });
});

describe("semver", () => {
  it("parses only plain x.y.z with an optional v", () => {
    expect(parseSemver("v0.2.0")).toEqual([0, 2, 0]);
    expect(parseSemver("0.2.0")).toEqual([0, 2, 0]);
    expect(parseSemver(" v10.20.30 ")).toEqual([10, 20, 30]);
    for (const bad of ["v0.2", "0.2.0-rc.1", "0.2.0+build", "V0.2.0", "vv0.2.0", "", "x.y.z", null, undefined, 7]) expect(parseSemver(bad)).toBeUndefined();
  });

  it("compares numerically", () => {
    expect(compareSemver(parseSemver("v0.10.0")!, parseSemver("v0.9.9")!)).toBeGreaterThan(0);
    expect(compareSemver(parseSemver("1.0.0")!, parseSemver("0.99.99")!)).toBeGreaterThan(0);
    expect(compareSemver(parseSemver("v0.2.0")!, parseSemver("0.2.0")!)).toBe(0);
    expect(compareSemver(parseSemver("0.1.9")!, parseSemver("0.2.0")!)).toBeLessThan(0);
  });

  it("reads the installed version from package.json, else the fallback", () => {
    expect(installedVersion()).toBe(INSTALLED);
    expect(INSTALLED).toMatch(/^\d+\.\d+\.\d+$/);
    expect(installedVersion(new URL("file:///nonexistent/tokenbar/package.json"))).toBe(FALLBACK_VERSION);
  });
});

describe("check", () => {
  it("asks GitHub's latest release with no Tokenbar credential and runs nothing", async () => {
    const f = fakeFetch(json(200, { tag_name: `v${INSTALLED}` }));
    const r = fakeRunner();
    const run = command({ fetch: f.fetch, runner: r.runner, version: () => INSTALLED });
    for (const args of ["", "check", "  CHECK "]) await run(args);
    expect(r.calls).toHaveLength(0);
    expect(f.calls).toHaveLength(3);
    const { url, init } = f.calls[0]!;
    expect(url).toBe("https://api.github.com/repos/bluet/tokenbar-plugins/releases/latest");
    expect(url).toBe(RELEASES_URL);
    expect(init.headers).toEqual({ Accept: "application/vnd.github+json", "User-Agent": `tokenbar-openclaw-plugin/${INSTALLED}` });
    expect(init.redirect).toBe("manual");
    expect(init.credentials).toBe("omit");
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("up to date", async () => {
    const out = await checkText({ fetch: fakeFetch(json(200, { tag_name: "v0.2.0" })).fetch, version: () => "0.2.0" });
    expect(out).toBe(`Tokenbar plugin for OpenClaw: installed 0.2.0; latest release: 0.2.0\nUp to date.\n${MANUAL_UPDATE}`);
  });

  it("update available", async () => {
    const out = await checkText({ fetch: fakeFetch(json(200, { tag_name: "v0.10.0" })).fetch, version: () => "0.2.0" });
    expect(out).toContain("latest release: 0.10.0\nAn update is available: 0.2.0 -> 0.10.0.");
    expect(out).toContain('"openclaw plugins update tokenbar"');
    expect(out).toContain('"/tokenbar_update apply"');
  });

  it("installed newer than the latest release", async () => {
    const out = await checkText({ fetch: fakeFetch(json(200, { tag_name: "0.1.9" })).fetch, version: () => "0.2.0" });
    expect(out).toContain("The installed version is newer than the latest release.");
  });

  const timeout = Object.assign(new Error("timed out"), { name: "TimeoutError" });
  const cases: Array<[string, Response | Error, string]> = [
    ["404", json(404, { message: "Not Found" }), "latest release: none published yet (bluet/tokenbar-plugins has no GitHub release)."],
    ["403", json(403, { message: "rate limited" }), "latest release: unknown (GitHub answered HTTP 403)."],
    ["bad tag", json(200, { tag_name: "nightly" }), 'latest release: unknown (its tag "nightly" is not a plain x.y.z version).'],
    ["not json", new Response("<html>", { status: 200 }), "latest release: unknown (its tag none is not a plain x.y.z version)."],
    ["offline", new TypeError("fetch failed"), "latest release: unknown (could not reach GitHub: TypeError)."],
    ["timeout", timeout, "latest release: unknown (GitHub did not answer within 5 s; offline?)."],
    ["redirect away", redirect("https://evil.example/x"), "latest release: unknown (refused to contact evil.example (only https github.com and api.github.com))."],
  ];
  for (const [name, answer, line] of cases) {
    it(`degrades to a plain line: ${name}`, async () => {
      const r = fakeRunner();
      const out = await command({ fetch: fakeFetch(answer).fetch, runner: r.runner, version: () => "0.2.0" })("check");
      expect(out).toStartWith(`Tokenbar plugin for OpenClaw: installed 0.2.0; ${line}\n`);
      expect(out).toContain("Whether an update is available is unknown; try again later.");
      expect(out).toContain(MANUAL_UPDATE);
      expect(r.calls).toHaveLength(0);
    });
  }
});

describe("the fetch itself", () => {
  it("follows a redirect only to an https GitHub host", async () => {
    const ok = fakeFetch(redirect("https://api.github.com/repositories/1/releases/latest"), json(200, { tag_name: "v0.3.0" }));
    expect((await githubGet(ok.fetch, RELEASES_URL, {})).body).toEqual({ tag_name: "v0.3.0" });
    expect(ok.calls.map((c) => c.url)).toEqual([RELEASES_URL, "https://api.github.com/repositories/1/releases/latest"]);
    for (const location of ["https://evil.example/x", "http://api.github.com/x", "https://api.github.com:8443/x", "https://github.com.evil.example/x", "https://user:pw@github.com/x"]) {
      const away = fakeFetch(redirect(location, 301));
      await expect(githubGet(away.fetch, RELEASES_URL, {})).rejects.toBeInstanceOf(UpdateCheckError);
      expect(away.calls.map((c) => c.url)).toEqual([RELEASES_URL]); // the foreign host is never contacted
    }
  });

  it("stops after too many redirects and refuses a non-https start", async () => {
    const loop = fakeFetch(() => redirect(RELEASES_URL));
    await expect(githubGet(loop.fetch, RELEASES_URL, {})).rejects.toThrow("too many redirects");
    expect(loop.calls).toHaveLength(4);
    const plain = fakeFetch(json(200, {}));
    await expect(githubGet(plain.fetch, "http://api.github.com/repos/x", {})).rejects.toBeInstanceOf(UpdateCheckError);
    expect(plain.calls).toHaveLength(0);
  });
});

describe("apply", () => {
  it("re-checks the caller first, then runs exactly the fixed argv with no forcing flag", async () => {
    const f = fakeFetch(json(200, { tag_name: "v9.9.9" }));
    const r = fakeRunner({ code: 0, stdout: "\x1b[32mUpdated\x1b[0m tokenbar 0.2.0 -> 0.3.0\r\n", stderr: "" });
    const order: string[] = [];
    const runner = () => {
      const inner = r.runner();
      return async (argv: string[], o: { timeoutMs: number }) => {
        order.push("run");
        return inner(argv, o);
      };
    };
    const out = await command({ fetch: f.fetch, runner })(" Apply ", { assertOwnerCurrent: () => void order.push("assert") });
    expect(order).toEqual(["assert", "run"]);
    expect(r.calls).toEqual([{ argv: ["openclaw", "plugins", "update", "tokenbar"], timeoutMs: 60_000 }]);
    expect([...APPLY_ARGV]).toEqual(["openclaw", "plugins", "update", "tokenbar"]);
    for (const flag of ["--force", "--accept-capabilities", "--dangerously-force-unsafe-install"]) expect(r.calls[0]!.argv).not.toContain(flag);
    expect(f.calls).toHaveLength(0);
    expect(out).toStartWith(`Tokenbar: "openclaw plugins update tokenbar" finished (exit 0). ${RELOAD_NOTE}`);
    expect(out).toEndWith("Output:\nUpdated tokenbar 0.2.0 -> 0.3.0");
    expect(out).not.toContain("\x1b");
  });

  it("a caller re-check that throws runs nothing", async () => {
    const r = fakeRunner();
    const out = await command({ runner: r.runner })("apply", {
      assertOwnerCurrent: () => {
        throw new Error("not the current owner");
      },
    });
    expect(out).toBe("Tokenbar: not the current owner");
    expect(r.calls).toHaveLength(0);
  });

  it("a missing caller re-check fails closed and runs nothing", async () => {
    const r = fakeRunner();
    const out = await command({ runner: r.runner })("apply");
    expect(out).toStartWith('Tokenbar: caller verification is unavailable on this host, so "openclaw plugins update tokenbar" did not run; nothing changed.');
    expect(r.calls).toHaveLength(0);
  });

  it("a failure names the manual command and keeps the output", async () => {
    const r = fakeRunner({ code: 1, stdout: "", stderr: "Refusing: the plugin asks for new capabilities.\n" });
    const out = await command({ runner: r.runner })("apply", { assertOwnerCurrent: () => {} });
    expect(out).toStartWith('Tokenbar: "openclaw plugins update tokenbar" failed (exit 1).');
    expect(out).toContain(APPLY_FALLBACK);
    expect(out).toEndWith("Output:\nRefusing: the plugin asks for new capabilities.");
  });

  it("a missing binary, a start failure, a timeout and a host with no runner", async () => {
    const enoent = Object.assign(new Error("spawn openclaw ENOENT"), { code: "ENOENT" });
    expect(await applyText({ runner: fakeRunner(enoent).runner })).toStartWith('Tokenbar: the "openclaw" command was not found on this gateway\'s PATH; nothing changed.');
    expect(await applyText({ runner: fakeRunner(new RangeError("bad")).runner })).toStartWith('Tokenbar: "openclaw plugins update tokenbar" could not start (RangeError); nothing changed.');
    const slow = await applyText({ runner: fakeRunner({ code: null, termination: "timeout", stdout: "half" }).runner });
    expect(slow).toStartWith('Tokenbar: "openclaw plugins update tokenbar" did not finish within 60 s and was stopped.');
    expect(slow).toContain(APPLY_FALLBACK);
    expect(await applyText({})).toStartWith('Tokenbar: this OpenClaw gave the plugin no command runner, so "openclaw plugins update tokenbar" did not run; nothing changed.');
    expect(await applyText({ runner: () => undefined })).toContain(APPLY_FALLBACK);
  });

  it("the output is sanitized and capped", async () => {
    const noisy = `\x1b]0;title\x07\x1b[1;31m${"x".repeat(5000)}\x1b[0m\x00\x07 verdict: ok`;
    const out = await applyText({ runner: fakeRunner({ code: 0, stdout: noisy, stderr: "" }).runner });
    const captured = out.split("Output:\n")[1]!;
    expect(captured.length).toBeLessThanOrEqual(OUTPUT_CAP);
    expect(captured).toStartWith("...");
    expect(captured).toEndWith("verdict: ok");
    expect(captured).not.toMatch(/[\x00-\x08\x0b-\x1f\x7f]/);
    expect(sanitizeOutput("\x1b[2K\x1b[1Gdone\r\n")).toBe("done");
    expect(sanitizeOutput("a\x1b(Bb\x9b31mc")).toBe("abc");
    expect(sanitizeOutput(undefined)).toBe("");
    expect(sanitizeOutput("y".repeat(4000))).toHaveLength(OUTPUT_CAP);
  });

  it("one apply at a time", async () => {
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    let runs = 0;
    const runner = () => async () => {
      runs += 1;
      await gate;
      return { code: 0, stdout: "", stderr: "" };
    };
    const first = applyText({ runner });
    expect(await applyText({ runner })).toBe("Tokenbar: an update is already running on this gateway; wait for its answer.");
    release();
    expect(await first).toStartWith('Tokenbar: "openclaw plugins update tokenbar" finished (exit 0).');
    expect(runs).toBe(1);
  });

  it("the host runner gets the argv list as given, never a shell line", async () => {
    const seen: Array<{ argv: string[]; opts: Record<string, unknown> }> = [];
    const system = { runCommandWithTimeout: async (argv: string[], opts: Record<string, unknown>) => (seen.push({ argv, opts }), { code: 0, stdout: "", stderr: "" }) };
    const run = hostUpdateRunner(() => system as never)!;
    await run([...APPLY_ARGV], { timeoutMs: 60_000 });
    expect(seen[0]!.argv).toEqual(["openclaw", "plugins", "update", "tokenbar"]);
    expect(seen[0]!.opts.timeoutMs).toBe(60_000);
    expect(hostUpdateRunner(() => undefined)).toBeUndefined();
    expect(hostUpdateRunner(undefined)).toBeUndefined();
  });
});

describe("anything else", () => {
  for (const args of ["apply --force", "check now", "update", "install", "apply; rm -rf ~", "--yes", "help", "apply --accept-capabilities"]) {
    it(`"${args}" is the usage and runs nothing`, async () => {
      const f = fakeFetch(json(200, { tag_name: "v9.9.9" }));
      const r = fakeRunner();
      let checks = 0;
      expect(await command({ fetch: f.fetch, runner: r.runner })(args, { assertOwnerCurrent: () => void (checks += 1) })).toBe(UPDATE_USAGE);
      expect(f.calls).toHaveLength(0);
      expect(r.calls).toHaveLength(0);
      expect(checks).toBe(0);
    });
  }
});
