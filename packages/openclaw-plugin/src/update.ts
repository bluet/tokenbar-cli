// update.ts — "/tokenbar_update": the person's check for a newer Tokenbar plugin release and the one fixed update command.
//
// Never a model tool (the fifteen tools of tool-names.ts are unchanged): only the person's slash command (tools.ts
// tokenbarUpdateCommand) calls this module, behind the same gate as every other /tokenbar_* command (requireAuth, the
// approvals scope, refused from a Tokenbar conversation, the caller re-checked before apply).
//
//   - check (the default) reads only: the installed version from this package's package.json, and GitHub's latest
//     release of bluet/tokenbar-plugins over HTTPS (5 s, no Tokenbar credential, credentials "omit"; a redirect is
//     followed only to https github.com or api.github.com). Nothing is installed.
//   - apply runs exactly `openclaw plugins update tokenbar` (APPLY_ARGV) through OpenClaw's own argv runner
//     (runtime.system.runCommandWithTimeout, as the receiver hook does), so this bundle starts no process itself and no
//     shell ever reads the line. Never --force, --accept-capabilities or --dangerously-force-unsafe-install: OpenClaw's
//     own install checks still apply. 60 s; the output is stripped of terminal escapes and cut to OUTPUT_CAP characters.
//
// The fetch and the runner are injectable (UpdateDeps) so tests reach neither the network nor a process.

import { readFileSync } from "node:fs";
import type { TokenbarHost } from "./sdk.ts";

export const UPDATE_COMMAND_NAME = "tokenbar_update";
export const FALLBACK_VERSION = "0.5.0";
export const RELEASE_REPO = "bluet/tokenbar-plugins";
export const RELEASES_URL = `https://api.github.com/repos/${RELEASE_REPO}/releases/latest`;
export const FETCH_TIMEOUT_MS = 5_000;
export const APPLY_TIMEOUT_MS = 60_000;
export const OUTPUT_CAP = 1_500;
export const APPLY_ARGV = ["openclaw", "plugins", "update", "tokenbar"] as const;
const ALLOWED_HOSTS = new Set(["api.github.com", "github.com"]);
const MAX_REDIRECTS = 3;

export const UPDATE_DESCRIPTION = "Tokenbar plugin update: show the installed and the latest release (check, the default), or run openclaw plugins update tokenbar (apply), for the person the agent works for.";
export const UPDATE_USAGE = 'Usage: "/tokenbar_update" or "/tokenbar_update check" shows the installed and the latest Tokenbar plugin release (reads only); "/tokenbar_update apply" runs "openclaw plugins update tokenbar" on this gateway.';
export const MANUAL_UPDATE = 'Update by hand: for a ClawHub install, stop the gateway if prompted and run "openclaw plugins update tokenbar"; for a local path checkout, pull the repo and re-install the plugin from that path as its README shows. In this chat: "/tokenbar_update apply". Unattended auto-update is off by default.';
export const APPLY_FALLBACK = 'Update by hand in a terminal: for a ClawHub install, "openclaw plugins update tokenbar" (stop the gateway first if OpenClaw asks); for a local path install, pull the checkout and re-install it from that path as its README shows.';
export const RELOAD_NOTE = 'Review the output below: OpenClaw skips local path installs (for those, pull the checkout and re-run "openclaw plugins install"). Restart or reload the gateway if the new code did not load automatically.';

/** The process runner's answer: OpenClaw's runCommandWithTimeout result, narrowed. */
export interface UpdateRunResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut?: boolean;
  readonly termination?: string;
}
/** Runs one argv (never a shell line) with a time limit. */
export type UpdateRunner = (argv: string[], opts: { timeoutMs: number }) => Promise<UpdateRunResult>;

export interface UpdateDeps {
  /** GET for the release check (default: the global fetch). */
  readonly fetch?: typeof fetch;
  /** The argv runner for apply, read when apply runs (default: the host's runtime.system.runCommandWithTimeout). */
  readonly runner?: () => UpdateRunner | undefined;
  /** The installed version (default: package.json beside the source or the bundle). */
  readonly version?: () => string;
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)$/;
type Semver = readonly [number, number, number];

/** "v0.2.0" or "0.2.0" -> [0, 2, 0]; anything else (a pre-release, a build tag, a non-string) undefined. */
export function parseSemver(text: unknown): Semver | undefined {
  if (typeof text !== "string") return undefined;
  const m = SEMVER_RE.exec(text.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}

/** Negative, zero or positive as a is older than, equal to or newer than b. */
export function compareSemver(a: Semver, b: Semver): number {
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return 0;
}

const fmt = (v: Semver) => v.join(".");

/**
 * The "version" of package.json one directory up from this file: src/update.ts and the bundle dist/index.js both sit
 * one level below the package root. FALLBACK_VERSION when it is missing, unreadable or not a plain x.y.z.
 */
export function installedVersion(url: URL = new URL("../package.json", import.meta.url)): string {
  try {
    const v = parseSemver((JSON.parse(readFileSync(url, "utf8")) as { version?: unknown }).version);
    return v ? fmt(v) : FALLBACK_VERSION;
  } catch {
    return FALLBACK_VERSION;
  }
}

/** A check that could not be made safely: a redirect off GitHub, too many redirects, plain http. */
export class UpdateCheckError extends Error {}

function allowedUrl(u: string): boolean {
  try {
    const p = new URL(u);
    return p.protocol === "https:" && ALLOWED_HOSTS.has(p.hostname.toLowerCase()) && (p.port === "" || p.port === "443") && p.username === "" && p.password === "";
  } catch {
    return false;
  }
}

/**
 * GET `url` with exactly `headers`, credentials omitted, redirects followed by hand and only to an https GitHub host, at
 * most MAX_REDIRECTS; one time limit for every hop. Answers the final status and the parsed JSON body (undefined when it
 * is not JSON).
 */
export async function githubGet(fetchImpl: typeof fetch, url: string, headers: Record<string, string>, timeoutMs = FETCH_TIMEOUT_MS): Promise<{ status: number; body: unknown }> {
  const signal = AbortSignal.timeout(timeoutMs);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (!allowedUrl(url)) {
      let host = "an unknown host";
      try {
        host = new URL(url).host || host;
      } catch {}
      throw new UpdateCheckError(`refused to contact ${host} (only https github.com and api.github.com)`);
    }
    const res = await fetchImpl(url, { method: "GET", headers, redirect: "manual", credentials: "omit", signal });
    const location = res.headers.get("location");
    if ([301, 302, 303, 307, 308].includes(res.status) && location) {
      url = new URL(location, url).toString();
      continue;
    }
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      body = undefined;
    }
    return { status: res.status, body };
  }
  throw new UpdateCheckError("too many redirects");
}

// CSI, OSC (ended by BEL or ESC \), a character-set or other nF sequence, any other two-byte ESC sequence, the 8-bit CSI;
// then stray C0 and C1 controls (tab and newline kept).
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[ -/]+[0-~]|\x1b[@-Z\\-_]|\x9b[0-?]*[ -/]*[@-~]/g;
const CONTROL_RE = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

/** Terminal escapes and controls removed, edges trimmed, at most `cap` characters (the end kept, behind "..."). */
export function sanitizeOutput(text: unknown, cap = OUTPUT_CAP): string {
  const s = String(text ?? "").replace(/\r\n?/g, "\n").replace(ANSI_RE, "").replace(CONTROL_RE, "").trim();
  return s.length <= cap ? s : `...${s.slice(s.length - (cap - 3))}`;
}

function latestLine(status: number, body: unknown): [Semver | undefined, string] {
  if (status === 404) return [undefined, `latest release: none published yet (${RELEASE_REPO} has no GitHub release).`];
  if (status !== 200) return [undefined, `latest release: unknown (GitHub answered HTTP ${status}).`];
  const tag = body !== null && typeof body === "object" ? (body as { tag_name?: unknown }).tag_name : undefined;
  const v = parseSemver(tag);
  if (v === undefined) return [undefined, `latest release: unknown (its tag ${typeof tag === "string" ? JSON.stringify(tag.slice(0, 40)) : "none"} is not a plain x.y.z version).`];
  return [v, `latest release: ${fmt(v)}`];
}

/** "/tokenbar_update" and "/tokenbar_update check": read only, whatever GitHub answers. */
export async function checkText(deps: UpdateDeps = {}): Promise<string> {
  const installed = (deps.version ?? installedVersion)();
  const headers = { Accept: "application/vnd.github+json", "User-Agent": `tokenbar-openclaw-plugin/${installed}` };
  let latest: Semver | undefined;
  let line: string;
  try {
    const { status, body } = await githubGet(deps.fetch ?? fetch, RELEASES_URL, headers);
    [latest, line] = latestLine(status, body);
  } catch (err) {
    const e = err as Error;
    line =
      e instanceof UpdateCheckError
        ? `latest release: unknown (${e.message}).`
        : e?.name === "TimeoutError" || e?.name === "AbortError"
          ? "latest release: unknown (GitHub did not answer within 5 s; offline?)."
          : `latest release: unknown (could not reach GitHub: ${e?.name || "error"}).`;
  }
  const mine = parseSemver(installed) ?? ([0, 2, 0] as const);
  const verdict =
    latest === undefined
      ? "Whether an update is available is unknown; try again later."
      : compareSemver(latest, mine) > 0
        ? `An update is available: ${installed} -> ${fmt(latest)}.`
        : compareSemver(latest, mine) === 0
          ? "Up to date."
          : "The installed version is newer than the latest release.";
  return `Tokenbar plugin for OpenClaw: installed ${installed}; ${line}\n${verdict}\n${MANUAL_UPDATE}`;
}

let applying = false;

/** "/tokenbar_update apply": APPLY_ARGV once (one run at a time), then the result and what to do next. */
export async function applyText(deps: UpdateDeps = {}): Promise<string> {
  const shown = APPLY_ARGV.join(" ");
  const run = deps.runner?.();
  if (run === undefined) return `Tokenbar: this OpenClaw gave the plugin no command runner, so "${shown}" did not run; nothing changed. ${APPLY_FALLBACK}`;
  if (applying) return "Tokenbar: an update is already running on this gateway; wait for its answer.";
  applying = true;
  let r: UpdateRunResult | undefined;
  try {
    r = await run([...APPLY_ARGV], { timeoutMs: APPLY_TIMEOUT_MS });
  } catch (err) {
    const code = (err as { code?: unknown })?.code;
    if (code === "ENOENT") return `Tokenbar: the "openclaw" command was not found on this gateway's PATH; nothing changed. ${APPLY_FALLBACK}`;
    return `Tokenbar: "${shown}" could not start (${(err as Error)?.name || "error"}); nothing changed. ${APPLY_FALLBACK}`;
  } finally {
    applying = false;
  }
  if (r === undefined) return `Tokenbar: "${shown}" gave no answer. ${APPLY_FALLBACK}`;
  const out = sanitizeOutput([r.stdout, r.stderr].filter((s) => typeof s === "string" && s.trim() !== "").join("\n"));
  const tail = out ? `\nOutput:\n${out}` : "";
  if (r.timedOut === true || r.termination === "timeout" || r.termination === "no-output-timeout") {
    return `Tokenbar: "${shown}" did not finish within ${APPLY_TIMEOUT_MS / 1000} s and was stopped. "openclaw plugins inspect tokenbar" shows what is installed now. ${APPLY_FALLBACK}${tail}`;
  }
  if (r.code === 0) return `Tokenbar: "${shown}" finished (exit 0). ${RELOAD_NOTE}${tail}`;
  return `Tokenbar: "${shown}" failed (exit ${r.code ?? "none"}). It never runs with --force, so OpenClaw's own install checks stop it on purpose. ${APPLY_FALLBACK}${tail}`;
}

/** The host's argv runner as an UpdateRunner, or undefined on a host without one. */
export function hostUpdateRunner(system: (() => Partial<Pick<TokenbarHost["system"], "runCommandWithTimeout">> | undefined) | undefined): UpdateRunner | undefined {
  const host = system?.();
  const runCommand = host?.runCommandWithTimeout;
  if (host === undefined || typeof runCommand !== "function") return undefined;
  // Called as the host's method (it may read `this`); the argv goes as a list, never through a shell.
  return (argv, o) => runCommand.call(host, [...argv], { timeoutMs: o.timeoutMs, input: "", killProcessTree: true, maxOutputBytes: { stdout: 65_536, stderr: 65_536 } });
}

/** "/tokenbar_update <args>" once the gate passed: "" or check reads, apply runs (after `assertOwner`), else usage. */
export async function updateCommandText(args: string, deps: UpdateDeps, assertOwner: (() => void) | undefined): Promise<string> {
  const words = args.trim().split(/\s+/).filter(Boolean);
  const verb = words.length === 1 ? words[0]!.toLowerCase() : words.length === 0 ? "check" : undefined;
  if (verb === "check") return checkText(deps);
  if (verb === "apply") {
    if (typeof assertOwner !== "function") {
      return `Tokenbar: caller verification is unavailable on this host, so "${APPLY_ARGV.join(" ")}" did not run; nothing changed. ${APPLY_FALLBACK}`;
    }
    assertOwner();
    return applyText(deps);
  }
  return UPDATE_USAGE;
}
