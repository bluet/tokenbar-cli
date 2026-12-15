// openbot-client.test.ts — the OpenBot Local scripts client against a real loopback HTTP server (no OpenBot needed).
//
// Pins: the `url` file is accepted only as http://127.0.0.1:<port> (no other host, https, userinfo, path or query);
// a redirect is refused; `url` and `token` are re-read on every request (a restarted OpenBot on a new port with a new
// token is found on the next call); agents resolve by exact id or case-insensitive name, and a shared name or no match
// fails loudly; sendMessage sends {text, clientMessageId} with the bearer token in the header only and no Origin; a
// 429 is a result (rate limited, nothing taken), 403 / ECONNREFUSED / a missing file are errors with the right kind;
// runRoutine refuses a payload over 4,000 characters before any request; a 2xx without the documented id (or not JSON)
// is a retryable bad_response, never a success; a 429 on GET /v1/agents is rate_limited (retryable, Retry-After kept);
// error messages never quote an answer body; `url` / `token` are refused as a symlink, a FIFO or an oversize file.
import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { OpenBotClient, OpenBotError, ROUTINE_PAYLOAD_MAX_CHARS, parseLoopbackUrl, readSmall, resolveAutomationDir, retryAfterMs } from "../openbot-client.ts";

const TMP_ROOT = join(import.meta.dir, "..", "..", ".test-tmp");
const dirs: string[] = [];
const servers: Array<{ stop: (force?: boolean) => void }> = [];
afterEach(() => {
  for (const s of servers.splice(0)) s.stop(true);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmp(): string {
  const d = join(TMP_ROOT, `client-${process.pid}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(d, { recursive: true });
  dirs.push(d);
  return d;
}

interface Seen {
  readonly method: string;
  readonly path: string;
  readonly headers: Record<string, string>;
  readonly body: any;
  readonly url: string;
}

/** A fake OpenBot Local scripts server: checks the bearer token, records each request, answers per `answer`. */
function fakeOpenBot(token: string, answer?: (s: Seen) => Response | undefined) {
  const seen: Seen[] = [];
  const agents = [
    { id: "agt_1", name: "Helper" },
    { id: "agt_2", name: "Research" },
  ];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      const text = req.method === "GET" ? "" : await req.text();
      const s: Seen = { method: req.method, path: url.pathname, headers: Object.fromEntries(req.headers.entries()), body: text ? JSON.parse(text) : null, url: req.url };
      seen.push(s);
      if (req.headers.get("authorization") !== `Bearer ${token}`) return Response.json({ error: "unauthorized" }, { status: 401 });
      const scripted = answer?.(s);
      if (scripted) return scripted;
      if (req.method === "GET" && url.pathname === "/v1/agents") return Response.json({ agents });
      const m = /^\/v1\/agents\/([^/]+)\/messages$/.exec(url.pathname);
      if (req.method === "POST" && m) return Response.json({ accepted: true, status: "queued", messageId: `om_${seen.length}`, deliveryId: `dl_${seen.length}` }, { status: 202 });
      const r = /^\/v1\/agents\/([^/]+)\/routines\/([^/]+)\/run$/.exec(url.pathname);
      if (req.method === "POST" && r) return Response.json({ accepted: true, status: "started", runId: "run_1" }, { status: 202 });
      return Response.json({ error: "not_found" }, { status: 404 });
    },
  });
  servers.push(server);
  return { server, seen, agents, port: server.port };
}

function writeEndpoint(dir: string, url: string, token: string): void {
  writeFileSync(join(dir, "url"), `${url}\n`);
  writeFileSync(join(dir, "token"), `${token}\n`);
}

describe("automation directory", () => {
  it("honors OPENBOT_AUTOMATION_DIR, else the OS default", () => {
    expect(resolveAutomationDir({ OPENBOT_AUTOMATION_DIR: "/x/auto" }, "linux", "/home/a")).toBe("/x/auto");
    expect(resolveAutomationDir({ HOME: "/Volumes/home/a" }, "darwin", "/Volumes/home/a")).toBe("/Volumes/home/a/Library/Application Support/OpenBot/automation");
    expect(resolveAutomationDir({ HOME: "/home/a" }, "linux", "/home/a")).toBe("/home/a/.config/OpenBot/automation");
    expect(resolveAutomationDir({ HOME: "/home/a", XDG_CONFIG_HOME: "/cfg" }, "linux", "/home/a")).toBe("/cfg/OpenBot/automation");
    expect(resolveAutomationDir({ APPDATA: "C:\\Home\\a\\AppData\\Roaming" }, "win32", "C:\\Home\\a")).toContain(join("OpenBot", "automation"));
  });
});

describe("loopback-only url file", () => {
  it("accepts exactly http://127.0.0.1:<port>", () => {
    expect(parseLoopbackUrl("http://127.0.0.1:43123")).toBe("http://127.0.0.1:43123");
    expect(parseLoopbackUrl("  http://127.0.0.1:43123/\n")).toBe("http://127.0.0.1:43123");
  });

  for (const bad of [
    "http://localhost:43123",
    "http://10.0.0.5:43123",
    "http://127.0.0.2:43123",
    "http://[::1]:43123",
    "https://127.0.0.1:43123",
    "http://name:pw@127.0.0.1:43123",
    "http://127.0.0.1@evil.example:80",
    "http://127.0.0.1:43123/v1",
    "http://127.0.0.1:43123?x=1",
    "http://127.0.0.1:43123#f",
    "http://127.0.0.1",
    "http://127.0.0.1:0",
    "http://127.0.0.1:070000",
    "http://127.0.0.1:65536",
    "http://127.0.0.1.evil.example:43123",
    "file:///etc/passwd",
    "",
  ]) {
    it(`refuses ${JSON.stringify(bad)}`, () => {
      try {
        parseLoopbackUrl(bad);
        throw new Error("accepted");
      } catch (err) {
        expect(err).toBeInstanceOf(OpenBotError);
        expect((err as OpenBotError).kind).toBe("invalid_config");
      }
    });
  }

  it("never sends a request (or the token) when the url file names another host", async () => {
    const dir = tmp();
    const calls: string[] = [];
    writeEndpoint(dir, "http://169.254.169.254:80", "tok_secret_12345");
    const client = new OpenBotClient({ automationDir: dir, fetch: (async (u: string) => (calls.push(String(u)), new Response("{}"))) as unknown as typeof fetch });
    const err = await client.listAgents().catch((e) => e);
    expect(err.kind).toBe("invalid_config");
    expect(calls).toEqual([]);
    expect(String(err.message)).not.toContain("tok_secret_12345");
  });

  it("refuses a redirect and does not follow it", async () => {
    const dir = tmp();
    const target = fakeOpenBot("tok_target_1234");
    const ob = fakeOpenBot("tok_aaaaaaaa", (s) => (s.path === "/v1/agents" ? new Response(null, { status: 302, headers: { location: `http://127.0.0.1:${target.port}/v1/agents` } }) : undefined));
    writeEndpoint(dir, `http://127.0.0.1:${ob.port}`, "tok_aaaaaaaa");
    const err = await new OpenBotClient({ automationDir: dir }).listAgents().catch((e) => e);
    expect(err).toBeInstanceOf(OpenBotError);
    expect(err.kind).toBe("invalid_config");
    expect(target.seen).toHaveLength(0);
  });

  it("refuses a token file with spaces or control characters", async () => {
    const dir = tmp();
    const ob = fakeOpenBot("x");
    writeEndpoint(dir, `http://127.0.0.1:${ob.port}`, "tok with space");
    const err = await new OpenBotClient({ automationDir: dir }).listAgents().catch((e) => e);
    expect(err.kind).toBe("invalid_config");
    expect(ob.seen).toHaveLength(0);
  });
});

describe("requests", () => {
  it("sends the bearer token in the header only, never an Origin header, never the token in the URL", async () => {
    const dir = tmp();
    const ob = fakeOpenBot("tok_header_only_1");
    writeEndpoint(dir, `http://127.0.0.1:${ob.port}`, "tok_header_only_1");
    const client = new OpenBotClient({ automationDir: dir });
    await client.listAgents();
    await client.sendMessage("agt_1", "hello", "tokenbar-msg_1");
    await client.runRoutine("agt_1", "rt_1", "payload");
    expect(ob.seen).toHaveLength(3);
    for (const s of ob.seen) {
      expect(s.headers.authorization).toBe("Bearer tok_header_only_1");
      expect(s.headers.origin).toBeUndefined();
      expect(s.url).not.toContain("tok_header_only_1");
    }
  });

  it("re-reads url and token on every request: an OpenBot restart on a new port with a new token is found", async () => {
    const dir = tmp();
    const first = fakeOpenBot("tok_first_run_1");
    writeEndpoint(dir, `http://127.0.0.1:${first.port}`, "tok_first_run_1");
    const tokens: string[] = [];
    const client = new OpenBotClient({ automationDir: dir, onToken: (t) => tokens.push(t) });
    expect((await client.sendMessage("agt_1", "one", "tokenbar-a")).accepted).toBe(true);
    // OpenBot restarts: the old port closes, a new one opens with a new token, and both files are rewritten.
    first.server.stop(true);
    const second = fakeOpenBot("tok_second_run_2");
    writeEndpoint(dir, `http://127.0.0.1:${second.port}`, "tok_second_run_2");
    const r = await client.sendMessage("agt_1", "two", "tokenbar-b");
    expect(r.accepted).toBe(true);
    expect(second.seen.map((s) => s.headers.authorization)).toEqual(["Bearer tok_second_run_2"]);
    expect(tokens).toEqual(["tok_first_run_1", "tok_second_run_2"]);
  });

  it("reports a missing url or token file as not_running (retryable)", async () => {
    const dir = tmp();
    const err = await new OpenBotClient({ automationDir: dir }).listAgents().catch((e) => e);
    expect(err.kind).toBe("not_running");
    expect(err.retryable).toBe(true);
    writeFileSync(join(dir, "url"), "http://127.0.0.1:1234\n");
    const err2 = await new OpenBotClient({ automationDir: dir }).listAgents().catch((e) => e);
    expect(err2.kind).toBe("not_running");
  });

  it("reports ECONNREFUSED as unreachable (retryable), without the token in the message", async () => {
    const dir = tmp();
    const ob = fakeOpenBot("tok_refused_123");
    const port = ob.port;
    ob.server.stop(true);
    writeEndpoint(dir, `http://127.0.0.1:${port}`, "tok_refused_123");
    const err = await new OpenBotClient({ automationDir: dir }).sendMessage("agt_1", "x", "tokenbar-x").catch((e) => e);
    expect(err).toBeInstanceOf(OpenBotError);
    expect(err.kind).toBe("unreachable");
    expect(err.retryable).toBe(true);
    expect(String(err.message)).not.toContain("tok_refused_123");
  });

  it("reports 403 as forbidden (not retryable) and 401 as unauthorized (retryable: a rotated token)", async () => {
    const dir = tmp();
    const ob = fakeOpenBot("tok_forbid_1234", (s) => (s.path.endsWith("/messages") ? Response.json({ error: "local_scripts_disabled" }, { status: 403 }) : undefined));
    writeEndpoint(dir, `http://127.0.0.1:${ob.port}`, "tok_forbid_1234");
    const err = await new OpenBotClient({ automationDir: dir }).sendMessage("agt_1", "x", "tokenbar-x").catch((e) => e);
    expect(err.kind).toBe("forbidden");
    expect(err.status).toBe(403);
    expect(err.retryable).toBe(false);
    writeEndpoint(dir, `http://127.0.0.1:${ob.port}`, "tok_stale_99999");
    const err2 = await new OpenBotClient({ automationDir: dir }).listAgents().catch((e) => e);
    expect(err2.kind).toBe("unauthorized");
    expect(err2.retryable).toBe(true);
  });
});

describe("agents", () => {
  it("resolves by exact id or case-insensitive name", async () => {
    const dir = tmp();
    const ob = fakeOpenBot("tok_agents_1234");
    writeEndpoint(dir, `http://127.0.0.1:${ob.port}`, "tok_agents_1234");
    const client = new OpenBotClient({ automationDir: dir });
    expect(await client.resolveAgent("agt_2")).toEqual({ id: "agt_2", name: "Research" });
    expect(await client.resolveAgent("helper")).toEqual({ id: "agt_1", name: "Helper" });
    expect(await client.resolveAgent("  HELPER ")).toEqual({ id: "agt_1", name: "Helper" });
  });

  it("refuses an ambiguous name and an unknown one, loudly", async () => {
    const dir = tmp();
    const ob = fakeOpenBot("tok_ambig_12345", (s) =>
      s.path === "/v1/agents" ? Response.json({ agents: [{ id: "a1", name: "Twin" }, { id: "a2", name: "twin" }, { agentId: "a3", name: "Solo" }] }) : undefined,
    );
    writeEndpoint(dir, `http://127.0.0.1:${ob.port}`, "tok_ambig_12345");
    const client = new OpenBotClient({ automationDir: dir });
    const amb = await client.resolveAgent("TWIN").catch((e) => e);
    expect(amb.kind).toBe("ambiguous");
    expect(amb.message).toContain("2 OpenBot agents share that name");
    expect(amb.message).not.toContain("a1");
    expect(amb.message).not.toContain("a2");
    expect(await client.resolveAgent("a2")).toEqual({ id: "a2", name: "twin" }); // the id settles it
    expect(await client.resolveAgent("solo")).toEqual({ id: "a3", name: "Solo" });
    const none = await client.resolveAgent("nobody").catch((e) => e);
    expect(none.kind).toBe("not_found");
  });
});

describe("sendMessage", () => {
  it("posts {text, clientMessageId} to the encoded agent path and returns OpenBot's ids", async () => {
    const dir = tmp();
    const ob = fakeOpenBot("tok_send_123456");
    writeEndpoint(dir, `http://127.0.0.1:${ob.port}`, "tok_send_123456");
    const r = await new OpenBotClient({ automationDir: dir }).sendMessage("agt/1 x", "hi there", "tokenbar-msg_abc");
    expect(r).toMatchObject({ accepted: true, status: "queued", rateLimited: false });
    expect(r.messageId).toMatch(/^om_/);
    expect(r.deliveryId).toMatch(/^dl_/);
    expect(ob.seen[0]!.url).toEndWith("/v1/agents/agt%2F1%20x/messages");
    expect(ob.seen[0]!.body).toEqual({ text: "hi there", clientMessageId: "tokenbar-msg_abc" });
  });

  it("sends the same clientMessageId on a retry, so OpenBot keeps one message", async () => {
    const dir = tmp();
    const kept = new Map<string, string>();
    const ob = fakeOpenBot("tok_idem_123456", (s) => {
      if (!s.path.endsWith("/messages")) return undefined;
      const prior = kept.get(s.body.clientMessageId);
      if (prior !== undefined) return Response.json({ accepted: true, status: "duplicate", messageId: prior }, { status: 200 });
      kept.set(s.body.clientMessageId, `om_${kept.size + 1}`);
      return Response.json({ accepted: true, status: "queued", messageId: `om_${kept.size}` }, { status: 202 });
    });
    writeEndpoint(dir, `http://127.0.0.1:${ob.port}`, "tok_idem_123456");
    const client = new OpenBotClient({ automationDir: dir });
    const a = await client.sendMessage("agt_1", "hello", "tokenbar-msg_same");
    const b = await client.sendMessage("agt_1", "hello", "tokenbar-msg_same");
    expect(a.messageId).toBe(b.messageId!);
    expect(b.status).toBe("duplicate");
    expect(kept.size).toBe(1);
  });

  it("returns a 429 as rate limited (nothing taken) with Retry-After", async () => {
    const dir = tmp();
    const ob = fakeOpenBot("tok_limit_12345", (s) => (s.path.endsWith("/messages") ? new Response(JSON.stringify({ error: "rate_limited" }), { status: 429, headers: { "retry-after": "120" } }) : undefined));
    writeEndpoint(dir, `http://127.0.0.1:${ob.port}`, "tok_limit_12345");
    const r = await new OpenBotClient({ automationDir: dir }).sendMessage("agt_1", "x", "tokenbar-x");
    expect(r).toMatchObject({ accepted: false, rateLimited: true, httpStatus: 429, retryAfterMs: 120_000 });
  });

  it("refuses a clientMessageId outside 1-128 safe characters before any request", async () => {
    const dir = tmp();
    const ob = fakeOpenBot("tok_cmid_123456");
    writeEndpoint(dir, `http://127.0.0.1:${ob.port}`, "tok_cmid_123456");
    const client = new OpenBotClient({ automationDir: dir });
    for (const bad of ["", "x".repeat(129), "has space", "slash/no"]) {
      const err = await client.sendMessage("agt_1", "x", bad).catch((e) => e);
      expect(err.kind).toBe("bad_request");
    }
    expect(ob.seen).toHaveLength(0);
    expect((await client.sendMessage("agt_1", "x", "x".repeat(128))).accepted).toBe(true);
  });
});

describe("runRoutine", () => {
  it("posts {payload} to the encoded routine path", async () => {
    const dir = tmp();
    const ob = fakeOpenBot("tok_routine_123");
    writeEndpoint(dir, `http://127.0.0.1:${ob.port}`, "tok_routine_123");
    const r = await new OpenBotClient({ automationDir: dir }).runRoutine("agt_1", "daily digest", "go");
    expect(r).toMatchObject({ accepted: true, status: "started", runId: "run_1" });
    expect(ob.seen[0]!.url).toEndWith("/v1/agents/agt_1/routines/daily%20digest/run");
    expect(ob.seen[0]!.body).toEqual({ payload: "go" });
  });

  it("refuses a payload over 4,000 characters before any request; exactly 4,000 goes", async () => {
    const dir = tmp();
    const ob = fakeOpenBot("tok_cap_1234567");
    writeEndpoint(dir, `http://127.0.0.1:${ob.port}`, "tok_cap_1234567");
    const client = new OpenBotClient({ automationDir: dir });
    const err = await client.runRoutine("agt_1", "rt", "x".repeat(ROUTINE_PAYLOAD_MAX_CHARS + 1)).catch((e) => e);
    expect(err.kind).toBe("bad_request");
    expect(ob.seen).toHaveLength(0);
    expect((await client.runRoutine("agt_1", "rt", "x".repeat(ROUTINE_PAYLOAD_MAX_CHARS))).accepted).toBe(true);
  });

  it("returns a 429 as rate limited", async () => {
    const dir = tmp();
    const ob = fakeOpenBot("tok_rlimit_1234", (s) => (s.path.endsWith("/run") ? new Response("", { status: 429 }) : undefined));
    writeEndpoint(dir, `http://127.0.0.1:${ob.port}`, "tok_rlimit_1234");
    expect(await new OpenBotClient({ automationDir: dir }).runRoutine("agt_1", "rt", "x")).toMatchObject({ rateLimited: true, accepted: false });
  });
});

describe("retryAfterMs", () => {
  it("reads seconds and HTTP dates, bounded", () => {
    expect(retryAfterMs(null)).toBeUndefined();
    expect(retryAfterMs("30")).toBe(30_000);
    expect(retryAfterMs("999999")).toBe(3_600_000);
    expect(retryAfterMs(new Date(1_000_000 + 5_000).toUTCString(), 1_000_000)).toBeLessThanOrEqual(5_000);
    expect(retryAfterMs("garbage")).toBeUndefined();
  });
});

describe("strict 2xx answers (H1)", () => {
  for (const [label, make] of [
    ["an empty body", () => new Response("", { status: 202 })],
    ["a non-JSON body", () => new Response("queued", { status: 200 })],
    ["a JSON array", () => Response.json([1], { status: 202 })],
    ["a body without messageId", () => Response.json({ accepted: true, status: "queued", id: "om_legacy" }, { status: 202 })],
  ] as const) {
    it(`refuses ${label} from sendMessage as a retryable bad_response`, async () => {
      const dir = tmp();
      const ob = fakeOpenBot("tok_strict_12345", (s) => (s.path.endsWith("/messages") ? make() : undefined));
      writeEndpoint(dir, `http://127.0.0.1:${ob.port}`, "tok_strict_12345");
      const err = await new OpenBotClient({ automationDir: dir }).sendMessage("agt_1", "x", "tokenbar-x").catch((e) => e);
      expect(err).toBeInstanceOf(OpenBotError);
      expect(err.kind).toBe("bad_response");
      expect(err.retryable).toBe(true);
    });
  }

  it("answers accepted: false (never true) when OpenBot says so", async () => {
    const dir = tmp();
    const ob = fakeOpenBot("tok_notacc_1234", (s) => (s.path.endsWith("/messages") ? Response.json({ accepted: false, status: "paused", messageId: "om_9" }, { status: 200 }) : undefined));
    writeEndpoint(dir, `http://127.0.0.1:${ob.port}`, "tok_notacc_1234");
    const r = await new OpenBotClient({ automationDir: dir }).sendMessage("agt_1", "x", "tokenbar-x");
    expect(r).toMatchObject({ accepted: false, rateLimited: false, status: "paused" });
  });

  it("refuses a routine run answered without runId", async () => {
    const dir = tmp();
    const ob = fakeOpenBot("tok_norun_12345", (s) => (s.path.endsWith("/run") ? Response.json({ accepted: true, status: "started" }, { status: 202 }) : undefined));
    writeEndpoint(dir, `http://127.0.0.1:${ob.port}`, "tok_norun_12345");
    const err = await new OpenBotClient({ automationDir: dir }).runRoutine("agt_1", "rt", "x").catch((e) => e);
    expect(err.kind).toBe("bad_response");
    expect(err.retryable).toBe(true);
  });

  it("refuses a non-JSON agent list", async () => {
    const dir = tmp();
    const ob = fakeOpenBot("tok_badlist_123", (s) => (s.path === "/v1/agents" ? new Response("<html>", { status: 200 }) : undefined));
    writeEndpoint(dir, `http://127.0.0.1:${ob.port}`, "tok_badlist_123");
    const err = await new OpenBotClient({ automationDir: dir }).listAgents().catch((e) => e);
    expect(err.kind).toBe("bad_response");
  });

  it("reads an agent's routines when OpenBot lists them", async () => {
    const dir = tmp();
    const ob = fakeOpenBot("tok_routines_12", (s) => (s.path === "/v1/agents" ? Response.json({ agents: [{ id: "a1", name: "R", routines: ["rt_a", { id: "rt_b" }, { routineId: "rt_c" }, 7] }, { id: "a2", name: "P" }] }) : undefined));
    writeEndpoint(dir, `http://127.0.0.1:${ob.port}`, "tok_routines_12");
    const agents = await new OpenBotClient({ automationDir: dir }).listAgents();
    expect(agents).toEqual([{ id: "a1", name: "R", routines: ["rt_a", "rt_b", "rt_c"] }, { id: "a2", name: "P" }]);
  });
});

describe("429 on every endpoint (H2)", () => {
  it("reports a 429 on GET /v1/agents as rate_limited (retryable) with Retry-After, not bad_request", async () => {
    const dir = tmp();
    const ob = fakeOpenBot("tok_listlimit_1", (s) => (s.path === "/v1/agents" ? new Response(JSON.stringify({ error: "slow down" }), { status: 429, headers: { "retry-after": "1800" } }) : undefined));
    writeEndpoint(dir, `http://127.0.0.1:${ob.port}`, "tok_listlimit_1");
    const client = new OpenBotClient({ automationDir: dir });
    for (const call of [() => client.listAgents(), () => client.resolveAgent("helper")]) {
      const err = await call().catch((e) => e);
      expect(err).toBeInstanceOf(OpenBotError);
      expect(err.kind).toBe("rate_limited");
      expect(err.retryable).toBe(true);
      expect(err.status).toBe(429);
      expect(err.retryAfterMs).toBe(1_800_000);
    }
  });

  it("caps Retry-After at 60 minutes", () => {
    expect(retryAfterMs("7200")).toBe(3_600_000);
    expect(retryAfterMs("3600")).toBe(3_600_000);
    expect(retryAfterMs("3599")).toBe(3_599_000);
  });
});

describe("no answer text in errors (H8)", () => {
  it("never copies an answer body into an error message", async () => {
    const dir = tmp();
    const marker = "SERVER-SUPPLIED-TEXT";
    const ob = fakeOpenBot("tok_nobody_1234", (s) => {
      if (s.path === "/v1/agents") return Response.json({ agents: [{ id: "a1", name: `${marker} one` }] });
      if (s.path.endsWith("/messages")) return Response.json({ error: marker, code: marker, reason: marker }, { status: 400 });
      if (s.path.endsWith("/run")) return Response.json({ error: marker }, { status: 503 });
      return undefined;
    });
    writeEndpoint(dir, `http://127.0.0.1:${ob.port}`, "tok_nobody_1234");
    const client = new OpenBotClient({ automationDir: dir });
    const errs = [await client.sendMessage("a1", "x", "tokenbar-x").catch((e) => e), await client.runRoutine("a1", "rt", "x").catch((e) => e), await client.resolveAgent("nobody").catch((e) => e)];
    expect(errs.map((e) => e.kind)).toEqual(["bad_request", "server", "not_found"]);
    for (const e of errs) expect(String(e.message)).not.toContain(marker);
    expect(errs[0].message).toContain("HTTP 400");
  });
});

describe("safe url and token file reads (M1)", () => {
  it("refuses a symlinked token file without following it", async () => {
    const dir = tmp();
    const ob = fakeOpenBot("tok_symlink_123");
    writeFileSync(join(dir, "url"), `http://127.0.0.1:${ob.port}\n`);
    writeFileSync(join(dir, "elsewhere"), "tok_symlink_123\n");
    symlinkSync(join(dir, "elsewhere"), join(dir, "token"));
    const err = await new OpenBotClient({ automationDir: dir }).listAgents().catch((e) => e);
    expect(err.kind).toBe("invalid_config");
    expect(String(err.message)).toContain("symlink");
    expect(ob.seen).toHaveLength(0);
  });

  it("refuses a symlinked url file", () => {
    const dir = tmp();
    writeFileSync(join(dir, "real"), "http://127.0.0.1:1234\n");
    symlinkSync(join(dir, "real"), join(dir, "url"));
    const err = (() => {
      try {
        readSmall(join(dir, "url"));
        return null;
      } catch (e) {
        return e as OpenBotError;
      }
    })();
    expect(err?.kind).toBe("invalid_config");
  });

  it("refuses a url or token file over 8 KiB", async () => {
    const dir = tmp();
    const ob = fakeOpenBot("tok_oversize_12");
    writeFileSync(join(dir, "url"), `http://127.0.0.1:${ob.port}\n`);
    writeFileSync(join(dir, "token"), "t".repeat(8 * 1024 + 1));
    const err = await new OpenBotClient({ automationDir: dir }).listAgents().catch((e) => e);
    expect(err.kind).toBe("invalid_config");
    expect(String(err.message)).toContain("larger than");
    expect(ob.seen).toHaveLength(0);
    writeFileSync(join(dir, "token"), "tok_oversize_12\n");
    expect(await new OpenBotClient({ automationDir: dir }).listAgents()).toHaveLength(2);
  });

  it("refuses a directory or a FIFO without blocking", () => {
    const dir = tmp();
    mkdirSync(join(dir, "url"));
    expect(() => readSmall(join(dir, "url"))).toThrow(/not a regular file/);
    if (process.platform !== "win32") {
      const fifo = join(dir, "token");
      const made = Bun.spawnSync(["mkfifo", fifo]);
      if (made.exitCode === 0) {
        const started = Date.now();
        expect(() => readSmall(fifo)).toThrow(/not a regular file/);
        expect(Date.now() - started).toBeLessThan(1_000);
      }
    }
  });

  it("returns null for a missing file (OpenBot not running)", () => {
    expect(readSmall(join(tmp(), "url"))).toBeNull();
  });
});
