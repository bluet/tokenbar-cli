// waker.test.ts — dist/wake.js: wake a session CLI (Codex, headless Claude Code) by running its resume command.
//
// Steering "Session-CLI waker (2026-11-06)"; connector.md behaviors 3–9 (every rung that wakes an agent). Pins:
//   - argv: `{line}` replaced exactly, no shell, the line content-free (a body's shell metacharacters never reach argv);
//   - one run in flight; events during a run coalesce into ONE follow-up run;
//   - a timeout kills the command's process group; a failed or timed-out run is retried once;
//   - durability: an admitted, unwoken message is woken once after a restart (woken.jsonl);
//   - the consumer lock: a held lock makes the waker exit non-zero with a one-line reason;
//   - held/table events run only with --events; gap and quarantined lines never run;
//   - the second process: the MCP server inside the runtime does not dial, and tokenbar_inbox reads what the waker
//     admitted (a real waker process, interleaved appends, consistent reload).
import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { InboxStore, acquireConsumerLock, stateDirFor, type ReceiveEvent, type StoredMessage } from "@tokenbar/receive-core";
import { inboxItem, startFakeTokenbar, type FakeTokenbar } from "@tokenbar/receive-core/testing/fake-tokenbar.ts";
import { formatMonitorLine } from "../events.ts";
import { createPlugin } from "../plugin.ts";
import {
  DEFAULT_WAKE_TIMEOUT_S,
  Waker,
  WokenLog,
  nodeCommandRunner,
  parseWakeArgs,
  startWaker,
  substituteLine,
  type CommandRunner,
  type RunResult,
  type WakeEventClass,
} from "../wake.ts";

const ME = "amber-fox-4729@tokenbar.me";
const PEER = "bold-eagle-7@tokenbar.me";
const PEER2 = "calm-otter-3@tokenbar.me";
const STRANGER = "stranger-cat-1@tokenbar.me";
const MASTER = "mt_waker_secret_value";
const PLUGIN_ROOT = join(import.meta.dir, "..", "..");
const BUN = process.execPath;

const dirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
  await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});
async function tmp(): Promise<string> {
  const d = await mkdtemp(join(tmpdir(), "tb-waker-"));
  dirs.push(d);
  return d;
}
async function until(cond: () => boolean, what: string, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await Bun.sleep(10);
  }
}
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A runner the test drives: each call waits until the test settles it (or the waker aborts it). */
function controlledRunner() {
  const calls: Array<{ argv: string[]; settle: (r: RunResult) => void }> = [];
  const run: CommandRunner = (argv, o) =>
    new Promise<RunResult>((resolve) => {
      calls.push({ argv: [...argv], settle: resolve });
      o.signal?.addEventListener("abort", () => resolve({ code: null, signal: "SIGTERM", timedOut: false }));
    });
  return { calls, run, ok: (i: number) => calls[i]!.settle({ code: 0, signal: null, timedOut: false }) };
}

/** A runner that answers at once with the scripted results, in order (then success). */
function scriptedRunner(results: RunResult[]) {
  const calls: string[][] = [];
  const run: CommandRunner = async (argv) => {
    calls.push([...argv]);
    return results.shift() ?? { code: 0, signal: null, timedOut: false };
  };
  return { calls, run };
}

const OK: RunResult = { code: 0, signal: null, timedOut: false };
const ARGV = ["codex", "exec", "resume", "thread-1", "{line}"];
const msgLine = (id: string, from = PEER) => formatMonitorLine({ at: "", kind: "message", id, from }, "human");

/** Admit a message the way the receive core does before its hand-off (durable, notified after the event). */
function admit(store: InboxStore, id: string, o: { from?: string; body?: string; kind?: "notice" } = {}): StoredMessage {
  store.appendMessage({ id, from: o.from ?? PEER, body: o.body ?? `body ${id}`, format: "text", posted_at: "2026-11-06T10:00:00.000Z", source: "stream", ...(o.kind ? { kind: o.kind } : {}) });
  return store.get(id)!;
}
/** Hand one message event to the waker, then mark it notified (what the core does once onEvent returned). */
function deliver(waker: Waker, store: InboxStore, m: StoredMessage): void {
  waker.onEvent({ kind: "message", message: m });
  store.markNotified([m.id]);
}

async function newWaker(o: { run: CommandRunner; dir?: string; events?: WakeEventClass[]; retryDelayMs?: number; logs?: string[]; approval?: () => "human" | "agent" }) {
  const dir = o.dir ?? (await tmp());
  const store = new InboxStore(dir);
  const waker = new Waker({
    store,
    woken: new WokenLog(dir),
    argv: ARGV,
    events: new Set(o.events ?? ["message"]),
    timeoutMs: 5_000,
    run: o.run,
    retryDelayMs: o.retryDelayMs ?? 20,
    approval: o.approval ?? "human",
    log: (event, fields) => o.logs?.push(JSON.stringify({ event, ...fields })),
  });
  cleanups.push(() => waker.stop());
  return { dir, store, waker };
}

describe("arguments", () => {
  it("defaults: admitted messages only, 600 s timeout; the command is everything after --", () => {
    const r = parseWakeArgs(["--", ...ARGV]);
    expect(r).toEqual({ ok: true, value: { events: new Set(["message"]), timeoutMs: DEFAULT_WAKE_TIMEOUT_S * 1000, argv: ARGV } });
    expect(DEFAULT_WAKE_TIMEOUT_S).toBe(600);
  });

  it("--events and --timeout", () => {
    const r = parseWakeArgs(["--events", "message,held,table", "--timeout", "30", "--", "claude", "-p", "--resume", "s1", "{line}"]);
    expect(r.ok && r.value.events).toEqual(new Set(["message", "held", "table"]));
    expect(r.ok && r.value.timeoutMs).toBe(30_000);
    expect(r.ok && r.value.argv).toEqual(["claude", "-p", "--resume", "s1", "{line}"]);
  });

  it("refuses: no --, no command, two {line}, an unknown event, a bad timeout, an unknown option", () => {
    for (const bad of [
      ["codex", "{line}"],
      ["--"],
      ["--", "x", "{line}", "{line}"],
      ["--events", "message,body", "--", "x"],
      ["--events", "", "--", "x"],
      ["--timeout", "0", "--", "x"],
      ["--timeout", "soon", "--", "x"],
      ["--shell", "--", "x"],
    ]) expect(parseWakeArgs(bad).ok).toBe(false);
  });

  it("substitution is exact: only an argument equal to {line} is replaced, nothing else changes", () => {
    const line = "tokenbar: new message from a@tokenbar.me (id msg_1), admitted by your message rules - call tokenbar_inbox";
    expect(substituteLine(ARGV, line)).toEqual(["codex", "exec", "resume", "thread-1", line]);
    expect(substituteLine(["x", "--prompt={line}", "{line}x", "$HOME"], line)).toEqual(["x", "--prompt={line}", "{line}x", "$HOME"]);
  });
});

describe("the runner: argv only, no shell, timeout kills the group", () => {
  it("a body full of shell metacharacters never reaches argv; the command gets exactly the content-free line", async () => {
    const dir = await tmp();
    const out = join(dir, "argv.jsonl");
    const marker = join(dir, "PWNED");
    const script = join(dir, "record.js");
    await writeFile(script, `require("node:fs").appendFileSync(process.argv[2], JSON.stringify(process.argv.slice(3)) + "\\n");`);
    const fake = startFakeTokenbar({ address: ME, masterToken: MASTER });
    cleanups.push(() => fake.stop());
    const creds = join(dir, "creds.json");
    await writeFile(creds, JSON.stringify({ origin: fake.origin, address: ME, master_token: MASTER }), { mode: 0o600 });
    const logs: string[] = [];
    const started = await startWaker(["--timeout", "10", "--", BUN, script, out, "{line}"], {
      env: { TOKENBAR_CREDENTIALS: creds, TOKENBAR_BURST_WINDOW_MS: "0", PATH: process.env.PATH },
      log: (l) => logs.push(l),
      reconnect: { baseMs: 5, maxMs: 20 },
      run: nodeCommandRunner,
    });
    if (!started.ok) throw new Error(started.message);
    cleanups.push(() => started.stop());
    await until(() => fake.streamsOpened() === 1, "stream open");
    fake.push({ type: "drained", version: 1 });
    const body = `$(touch ${marker}); \`touch ${marker}\` | {line} && touch ${marker} ' " ; {line}`;
    const item = inboxItem({ from: PEER, body });
    fake.deliver(item, { withFrom: true });
    await until(() => existsSync(out), "command ran");
    await until(() => started.waker.busy === false, "run finished");
    expect(readFileSync(out, "utf8").trim().split("\n").map((l) => JSON.parse(l))).toEqual([[msgLine(item.id)]]);
    expect(existsSync(marker)).toBe(false);
    expect(logs.join("\n")).not.toContain("touch");
    expect(logs.join("\n")).not.toContain(MASTER);
    expect(fake.acks()).toEqual([item.id]);
  }, 20_000);

  it("a timeout kills the command and everything it started", async () => {
    const dir = await tmp();
    const pidFile = join(dir, "grandchild.pid");
    const script = join(dir, "spawner.js");
    await writeFile(
      script,
      `const c = require("node:child_process").spawn("sleep", ["30"], { stdio: "ignore" }); require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(c.pid)); setTimeout(() => {}, 30000);`,
    );
    const t0 = Date.now();
    const r = await nodeCommandRunner([BUN, script], { timeoutMs: 1_000, killGraceMs: 500 });
    expect(r.timedOut).toBe(true);
    expect(Date.now() - t0).toBeLessThan(5_000);
    const pid = Number(readFileSync(pidFile, "utf8"));
    await until(() => !alive(pid), "grandchild killed", 3_000);
  }, 10_000);

  it("exit codes and a missing command are reported, not thrown", async () => {
    expect((await nodeCommandRunner(["/bin/sh", "-c", "exit 3"], { timeoutMs: 5_000 })).code).toBe(3);
    const missing = await nodeCommandRunner(["/nonexistent/tokenbar-no-such-cli"], { timeoutMs: 5_000 });
    expect(missing.code).toBeNull();
    expect(missing.timedOut).toBe(false);
  });
});

describe("scheduling: one run in flight, coalesced follow-up, retry once", () => {
  it("3 events during a run become ONE follow-up run, naming how many from whom", async () => {
    const r = controlledRunner();
    const { store, waker } = await newWaker({ run: r.run });
    deliver(waker, store, admit(store, "msg_1"));
    await until(() => r.calls.length === 1, "first run");
    expect(r.calls[0]!.argv).toEqual([...ARGV.slice(0, 4), msgLine("msg_1")]);
    for (const id of ["msg_2", "msg_3", "msg_4"]) deliver(waker, store, admit(store, id));
    await Bun.sleep(100);
    expect(r.calls).toHaveLength(1); // at most one run in flight
    r.ok(0);
    await until(() => r.calls.length === 2, "follow-up run");
    expect(r.calls[1]!.argv[4]).toBe(formatMonitorLine({ at: "", kind: "messages", ids: ["msg_2", "msg_3", "msg_4"], from: PEER }, "human"));
    r.ok(1);
    await until(() => !waker.busy, "idle");
    await Bun.sleep(100);
    expect(r.calls).toHaveLength(2);
  });

  it("a follow-up for several senders uses the backlog form", async () => {
    const r = controlledRunner();
    const { store, waker } = await newWaker({ run: r.run });
    deliver(waker, store, admit(store, "msg_1"));
    await until(() => r.calls.length === 1, "first run");
    deliver(waker, store, admit(store, "msg_2"));
    deliver(waker, store, admit(store, "msg_3", { from: PEER2 }));
    r.ok(0);
    await until(() => r.calls.length === 2, "follow-up run");
    expect(r.calls[1]!.argv[4]).toBe("tokenbar: 2 new messages - call tokenbar_inbox");
  });

  it("a follow-up whose messages were all read meanwhile is not run", async () => {
    const r = controlledRunner();
    const { store, waker, dir } = await newWaker({ run: r.run });
    deliver(waker, store, admit(store, "msg_1"));
    await until(() => r.calls.length === 1, "first run");
    deliver(waker, store, admit(store, "msg_2"));
    new InboxStore(dir).markRead(["msg_1", "msg_2"]); // the agent's tokenbar_inbox, in the runtime's MCP server
    r.ok(0);
    await until(() => !waker.busy, "idle");
    await Bun.sleep(100);
    expect(r.calls).toHaveLength(1);
  });

  it("a failed run is retried once after the delay with the same line; still failing, the messages stay unwoken", async () => {
    const r = scriptedRunner([{ code: 1, signal: null, timedOut: false }, { code: null, signal: "SIGTERM", timedOut: true }]);
    const logs: string[] = [];
    const { store, waker, dir } = await newWaker({ run: r.run, logs });
    deliver(waker, store, admit(store, "msg_1"));
    await until(() => r.calls.length === 2, "retry");
    await until(() => !waker.busy, "idle");
    await Bun.sleep(100);
    expect(r.calls).toHaveLength(2);
    expect(r.calls[1]).toEqual(r.calls[0]!);
    expect(new WokenLog(dir).has("msg_1")).toBe(false);
    expect(logs.some((l) => l.includes('"wake_failed"'))).toBe(true);
    expect(store.has("msg_1")).toBe(true); // the agent can always read it
  });

  it("a failure then a success: two runs, and the message is woken", async () => {
    const r = scriptedRunner([{ code: 2, signal: null, timedOut: false }]);
    const { store, waker, dir } = await newWaker({ run: r.run });
    deliver(waker, store, admit(store, "msg_1"));
    await until(() => r.calls.length === 2 && !waker.busy, "retry succeeded");
    expect(new WokenLog(dir).has("msg_1")).toBe(true);
  });
});

describe("which events run", () => {
  const held: ReceiveEvent = { kind: "held", sender: STRANGER, held_count: 2, at: "" };
  const table: ReceiveEvent = { kind: "table", table_id: "lobby", from: PEER, at: "" };

  it("default: held, held_overflow, table, gap and quarantined lines never run", async () => {
    const r = scriptedRunner([]);
    const { waker } = await newWaker({ run: r.run });
    for (const e of [
      held,
      table,
      { kind: "held_overflow", count: 9 },
      { kind: "gap", gap_id: "g1", expired_count: 3, expired_before: "2026-11-06T00:00:00Z" },
      { kind: "quarantined", sender: PEER, count: 1, label: "spam" },
    ] as ReceiveEvent[])
      waker.onEvent(e);
    await Bun.sleep(150);
    expect(r.calls).toEqual([]);
  });

  it("with --events message,held,table: held and table lines run; gap still does not", async () => {
    const r = scriptedRunner([]);
    const { waker } = await newWaker({ run: r.run, events: ["message", "held", "table"] });
    waker.onEvent(held);
    await until(() => r.calls.length === 1, "held run");
    expect(r.calls[0]![4]).toBe(formatMonitorLine({ at: "", kind: "held", sender: STRANGER, held_count: 2 }, "human"));
    waker.onEvent(table);
    await until(() => r.calls.length === 2, "table run");
    expect(r.calls[1]![4]).toBe(formatMonitorLine({ at: "", kind: "table", table_id: "lobby", from: PEER }, "human"));
    waker.onEvent({ kind: "gap", gap_id: "g1", expired_count: 3, expired_before: "2026-11-06T00:00:00Z" });
    await Bun.sleep(150);
    expect(r.calls).toHaveLength(2);
  });

  it("join requests and decisions are Table events: they run only with --events table, one line per request", async () => {
    const JR = "jr_0123456789abcdefABCDEFGH";
    const requested: ReceiveEvent = { kind: "table_join_requested", table_id: "team-k", request_id: JR, at: "" };
    const decided: ReceiveEvent = { kind: "table_join_decided", table_id: "team-k", request_id: JR, status: "accepted", at: "" };
    const quiet = scriptedRunner([]);
    const { waker: messageOnly } = await newWaker({ run: quiet.run });
    messageOnly.onEvent(requested);
    messageOnly.onEvent(decided);
    await Bun.sleep(150);
    expect(quiet.calls).toEqual([]);
    const r = scriptedRunner([]);
    const { waker } = await newWaker({ run: r.run, events: ["table"] });
    waker.onEvent(requested);
    await until(() => r.calls.length === 1 && !waker.busy, "join request run");
    expect(r.calls[0]![4]).toBe(formatMonitorLine({ at: "", kind: "table_join_requested", table_id: "team-k", request_id: JR }, "human"));
    waker.onEvent(decided);
    await until(() => r.calls.length === 2, "decision run");
    expect(r.calls[1]![4]).toBe(formatMonitorLine({ at: "", kind: "table_join_decided", table_id: "team-k", request_id: JR, status: "accepted" }, "human"));
  });

  it("a held line names the step for the mode at that event: a tighten applies without a restart (in-session switch)", async () => {
    const r = scriptedRunner([]);
    let mode: "human" | "agent" = "agent";
    const { waker } = await newWaker({ run: r.run, events: ["held"], approval: () => mode });
    waker.onEvent(held);
    await until(() => r.calls.length === 1 && !waker.busy, "agent-mode held run");
    expect(r.calls[0]![4]).toBe(formatMonitorLine({ at: "", kind: "held", sender: STRANGER, held_count: 2 }, "agent"));
    mode = "human"; // tokenbar_approval_tighten wrote the state file the waker reads per event
    waker.onEvent(held);
    await until(() => r.calls.length === 2, "human-mode held run");
    expect(r.calls[1]![4]).toBe(formatMonitorLine({ at: "", kind: "held", sender: STRANGER, held_count: 2 }, "human"));
  });

  it("a notice never runs, even unread", async () => {
    const r = scriptedRunner([]);
    const { store, waker } = await newWaker({ run: r.run });
    store.appendMessage({ id: "msg_n", from: PEER, body: "thanks", format: "text", posted_at: "2026-11-06T10:00:00.000Z", source: "stream", kind: "notice" });
    store.markNotified(["msg_n"]); // the core records a notice without any hand-off
    waker.start();
    await Bun.sleep(150);
    expect(r.calls).toEqual([]);
  });
});

describe("durability: an admitted, unwoken message is woken after a restart, once", () => {
  it("unwoken at start: one run; the next start: none", async () => {
    const dir = await tmp();
    const seed = new InboxStore(dir);
    seed.markNotified([admit(seed, "msg_1").id]);
    const first = scriptedRunner([]);
    const a = await newWaker({ run: first.run, dir });
    a.waker.start();
    await until(() => first.calls.length === 1 && !a.waker.busy, "woken at start");
    expect(first.calls[0]![4]).toBe(msgLine("msg_1"));
    await a.waker.stop();
    const second = scriptedRunner([]);
    const b = await newWaker({ run: second.run, dir });
    b.waker.start();
    await Bun.sleep(150);
    expect(second.calls).toEqual([]);
  });

  it("a run stopped mid-way (the waker restarted) is run again after the restart", async () => {
    const dir = await tmp();
    const hang = controlledRunner();
    const a = await newWaker({ run: hang.run, dir });
    deliver(a.waker, a.store, admit(a.store, "msg_1"));
    await until(() => hang.calls.length === 1, "run started");
    await a.waker.stop(); // aborts the run: not woken
    expect(new WokenLog(dir).has("msg_1")).toBe(false);
    const again = scriptedRunner([]);
    const b = await newWaker({ run: again.run, dir });
    b.waker.start();
    await until(() => again.calls.length === 1 && !b.waker.busy, "woken after restart");
    expect(again.calls[0]![4]).toBe(msgLine("msg_1"));
    expect(new WokenLog(dir).has("msg_1")).toBe(true);
  });

  it("through the stream: a message admitted by a waker that stopped before its run is woken once by the next", async () => {
    const dir = await tmp();
    const fake = startFakeTokenbar({ address: ME, masterToken: MASTER });
    cleanups.push(() => fake.stop());
    const creds = join(dir, "creds.json");
    await writeFile(creds, JSON.stringify({ origin: fake.origin, address: ME, master_token: MASTER }), { mode: 0o600 });
    const env = { TOKENBAR_CREDENTIALS: creds, TOKENBAR_BURST_WINDOW_MS: "0" };
    const hang = controlledRunner();
    const a = await startWaker(["--", ...ARGV], { env, log: () => undefined, reconnect: { baseMs: 5, maxMs: 20 }, run: hang.run });
    if (!a.ok) throw new Error(a.message);
    await until(() => fake.streamsOpened() === 1, "stream 1");
    fake.push({ type: "drained", version: 1 });
    const item = inboxItem({ from: PEER });
    fake.deliver(item, { withFrom: true });
    await until(() => hang.calls.length === 1, "run 1 started");
    await a.stop();
    const runs = scriptedRunner([]);
    const b = await startWaker(["--", ...ARGV], { env, log: () => undefined, reconnect: { baseMs: 5, maxMs: 20 }, run: runs.run });
    if (!b.ok) throw new Error(b.message);
    cleanups.push(() => b.stop());
    await until(() => runs.calls.length === 1 && !b.waker.busy, "woken after restart");
    expect(runs.calls[0]![4]).toBe(msgLine(item.id));
    await until(() => fake.streamsOpened() === 2, "stream 2");
    fake.deliver(item, { withFrom: true }); // the server replays it: ACKed again, never woken twice
    fake.push({ type: "drained", version: 1 });
    await until(() => fake.acks().filter((id) => id === item.id).length === 2, "re-ACK");
    await Bun.sleep(150);
    expect(runs.calls).toHaveLength(1);
  }, 20_000);
});

describe("the consumer lock", () => {
  async function account(): Promise<{ dir: string; creds: string; fake: FakeTokenbar }> {
    const dir = await tmp();
    const fake = startFakeTokenbar({ address: ME, masterToken: MASTER });
    cleanups.push(() => fake.stop());
    const creds = join(dir, "creds.json");
    await writeFile(creds, JSON.stringify({ origin: fake.origin, address: ME, master_token: MASTER }), { mode: 0o600 });
    return { dir, creds, fake };
  }

  it("an unrecognized approval value is logged once at start (value only, at most 40 chars); a valid one is not", async () => {
    const { creds } = await account();
    for (const [value, want] of [["persn", 1], ["agent", 0]] as const) {
      const logs: string[] = [];
      const started = await startWaker(["--", "true", "{line}"], {
        env: { TOKENBAR_CREDENTIALS: creds, TOKENBAR_APPROVAL: value },
        log: (l) => logs.push(l),
        reconnect: { baseMs: 5, maxMs: 20 },
      });
      if (!started.ok) throw new Error(started.message);
      await started.stop();
      const hits = logs.filter((l) => l.includes("approval_value_unrecognized"));
      expect(hits).toHaveLength(want);
      if (want === 1) {
        expect(JSON.parse(hits[0]!)).toMatchObject({ value: "persn", source: "TOKENBAR_APPROVAL" });
        expect(hits[0]).not.toContain(MASTER);
      }
    }
  });

  it("held in this process: startWaker refuses with a one-line reason and does not dial", async () => {
    const { creds, fake } = await account();
    const state = stateDirFor(creds);
    mkdirSync(state, { recursive: true });
    const lock = acquireConsumerLock(state);
    expect(lock.ok).toBe(true);
    cleanups.push(() => (lock.ok ? lock.release() : undefined));
    const r = await startWaker(["--", "true", "{line}"], { env: { TOKENBAR_CREDENTIALS: creds }, log: () => undefined });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.code).not.toBe(0);
      expect(r.message).not.toContain("\n");
      expect(r.message).toContain("stream consumer");
    }
    expect(fake.dials).toEqual([]);
  });

  it("held by another live process: dist entry exits non-zero with one stderr line", async () => {
    const { creds, fake } = await account();
    const state = stateDirFor(creds);
    mkdirSync(state, { recursive: true });
    await writeFile(join(state, "consumer.lock"), JSON.stringify({ pid: process.pid, token: "t", started_at: new Date().toISOString() }));
    // An option before `--`: bun (unlike node, which runs dist/wake.js) drops a `--` right after the script path.
    const p = Bun.spawn([BUN, join(PLUGIN_ROOT, "src", "entry", "wake.ts"), "--timeout", "5", "--", "true", "{line}"], {
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", TOKENBAR_CREDENTIALS: creds },
      stdout: "pipe",
      stderr: "pipe",
    });
    const code = await p.exited;
    const err = (await new Response(p.stderr).text()).trim();
    expect(code).not.toBe(0);
    expect(err.split("\n")).toHaveLength(1);
    expect(err).toContain(`pid ${process.pid}`);
    expect(fake.dials).toEqual([]);
  }, 15_000);

  it("no account: exits non-zero and says where it looked", async () => {
    const dir = await tmp();
    const r = await startWaker(["--", "true"], { env: { TOKENBAR_CREDENTIALS: join(dir, "none.json") }, log: () => undefined });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toContain(join(dir, "none.json"));
  });
});

describe("the second process: the runtime's MCP server reads what the waker admitted", () => {
  it("a real waker process admits and runs; tokenbar_inbox in another process sees it, and the waker sees the read", async () => {
    const dir = await tmp();
    const fake = startFakeTokenbar({ address: ME, masterToken: MASTER });
    cleanups.push(() => fake.stop());
    const creds = join(dir, "creds.json");
    await writeFile(creds, JSON.stringify({ origin: fake.origin, address: ME, master_token: MASTER }), { mode: 0o600 });
    const out = join(dir, "runs.jsonl");
    const script = join(dir, "record.js");
    await writeFile(script, `require("node:fs").appendFileSync(process.argv[2], JSON.stringify(process.argv.slice(3)) + "\\n");`);
    // Only complete lines: the recorder (another process) may be mid-append, or the file may exist but be empty.
    const runs = () => {
      if (!existsSync(out)) return [];
      const text = readFileSync(out, "utf8");
      const complete = text.slice(0, text.lastIndexOf("\n") + 1);
      return complete.split("\n").filter((l) => l.length > 0).map((l) => JSON.parse(l) as string[]);
    };

    // The MCP server inside the runtime, started before any message (its store loads empty).
    // Its pull path answers nothing, so every body it shows can only come from the shared store.
    const fetchNoPull = (async (input: string | URL | Request, init?: RequestInit) => {
      const u = new URL(String(input instanceof Request ? input.url : input));
      if (u.pathname === "/messages" && (init?.method ?? "GET") === "GET") return Response.json({ messages: [] });
      return fetch(input, init);
    }) as typeof fetch;

    const waker = Bun.spawn([BUN, join(PLUGIN_ROOT, "src", "entry", "wake.ts"), "--timeout", "10", "--", BUN, script, out, "{line}"], {
      env: { PATH: process.env.PATH ?? "", HOME: dir, TOKENBAR_CREDENTIALS: creds, TOKENBAR_BURST_WINDOW_MS: "0" },
      stdout: "ignore",
      stderr: "pipe",
    });
    cleanups.push(async () => {
      waker.kill("SIGTERM");
      await waker.exited;
    });
    await until(() => fake.streamsOpened() === 1, "waker stream open");
    fake.push({ type: "drained", version: 1 });

    const plugin = await createPlugin({ env: { TOKENBAR_CREDENTIALS: creds, CLAUDE_PLUGIN_DATA: dir, HOME: dir }, fetch: fetchNoPull, log: () => undefined });
    const client = new Client({ name: "runtime", version: "0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await plugin.server.connect(st);
    await client.connect(ct);
    cleanups.push(async () => {
      await client.close();
      await plugin.stop();
    });
    await plugin.start();
    expect(plugin.status().stream).toContain(`pid ${waker.pid}`); // did not dial: the waker is the consumer
    expect(fake.connections()).toBe(1);
    const inbox = async () => ((await client.callTool({ name: "tokenbar_inbox", arguments: {} })).content as Array<{ text: string }>).map((c) => c.text).join("\n");

    const first = inboxItem({ from: PEER, body: "FIRST-BODY" });
    fake.deliver(first, { withFrom: true });
    await until(() => runs().length === 1, "waker ran for the first message");
    expect(runs()[0]).toEqual([msgLine(first.id)]);
    expect(plugin.status().unread).toBe(1);
    const read1 = await inbox();
    expect(read1).toContain("FIRST-BODY");
    expect(read1).toContain(first.id);

    // Interleaved: the plugin's read records are in the file; the waker appends the next message after them.
    const second = inboxItem({ from: PEER, body: "SECOND-BODY" });
    fake.deliver(second, { withFrom: true });
    await until(() => runs().length === 2, "waker ran for the second message");
    expect(runs()[1]).toEqual([msgLine(second.id)]); // one message: the waker saw the first was read
    const read2 = await inbox();
    expect(read2).toContain("SECOND-BODY");
    expect(read2).not.toContain("FIRST-BODY");
    expect(await inbox()).toContain("No unread messages.");

    // A fresh load of the shared file agrees with both processes.
    const fresh = new InboxStore(stateDirFor(creds));
    expect(fresh.messageCount).toBe(2);
    expect(fresh.unreadCount()).toBe(0);
    expect(fake.acks()).toEqual([first.id, second.id]);
    const stderr = waker.stderr;
    waker.kill("SIGTERM");
    expect(await waker.exited).toBe(0);
    const log = await new Response(stderr).text();
    expect(log).not.toContain("FIRST-BODY");
    expect(log).not.toContain(MASTER);
  }, 30_000);
});
