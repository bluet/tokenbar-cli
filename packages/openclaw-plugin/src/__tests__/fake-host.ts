// fake-host.ts — a fake of the documented OpenClaw runtime slice the plugin calls (TokenbarHost):
// channel.inbound.run / buildContext, channel.routing.resolveAgentRoute, system.enqueueSystemEvent /
// requestHeartbeat, config.current. `run` follows the installed runner's order
// (dist/run-channel-turn-*.mjs + execution-*.mjs): ingest → resolveTurn → record → afterRecord →
// dispatch, where dispatch here plays the agent and sends scripted replies through plan.delivery.
// `pending` models OpenClaw's system-event queue (dist/system-events-*.mjs enqueueSystemEvent): per
// (agentId, sessionKey), and `replace: true` drops the pending event with the same contextKey first.
//
// Two host shapes (`shape`):
//   - "2026.10.8" (the default): system.enqueueSystemEvent + requestHeartbeat, no session events.
//   - "2026.11.5": system.captureSessionEventTarget + enqueueSessionEvent + enqueueSystemEvent, no requestHeartbeat
//     (dist config-contracts-*.d.ts PluginRuntime["system"]). As the installed runtime does
//     (loader-runtime-load-*.mjs :186-214, session-event-handoff-*.mjs, agent-scope-config-*.mjs :217): a target
//     not returned by captureSessionEventTarget throws, an agent outside the configured roster throws
//     `Unknown agent id`, and the receipt's `accepted` resolves {ok} while `settled` resolves when the turn ends.
//     `turnMode` "hold" keeps turns open until settleTurns(); `admission` scripts a refusal. A session in
//     `missingSessions` does not exist yet: its event is refused "Session event origin is missing" unless it carries
//     `createIfMissing: true`, which creates it (session-event-handoff-*.mjs :764, :837).
//
// config.mutateConfigFile (2026.11.5, dist mutate-*.mjs configMutationTransform): `mutate` gets a structuredClone of the
// config FILE and may change it; a throw from `mutate` writes nothing. The written file is checked as OpenClaw's config
// validation does for one rule only: a binding whose agentId is not in the roster is refused with the text the autoacct
// run printed ("bindings[2].agentId: Unknown agent id \"forge\" (not in agents.entries)."), and nothing is written. As
// on the run, the change is not applied while the calling run lasts: `config.current()` keeps the old snapshot until
// applyConfigWrites() (the reload after the run). `noConfigWrite` plays a host without the call.

import { nodeHookRunner } from "@tokenbar/receive-core/src/hook-runner.ts";
import type { TokenbarHost } from "../sdk.ts";

export type RunMode = "accept" | "throw" | "hang" | "drop";

export type HostShape = "2026.10.8" | "2026.11.5";

export interface SessionEventRecord {
  readonly text: string;
  readonly options: any;
  /** Ends this turn (status "completed" unless given; `error` is the host's error text). */
  settle(status?: "completed" | "failed" | "cancelled", error?: string): void;
  /** Rejects this turn's `settled` promise instead of settling it. */
  rejectSettled(error: string): void;
}

export interface FakeHostOptions {
  readonly shape?: HostShape;
  /** A 2026.11.5 host that still has requestHeartbeat as well (the feature check must prefer session events). */
  readonly withRequestHeartbeat?: boolean;
  /** Shared order log: "capture" is pushed when captureSessionEventTarget is called, "enqueue" on enqueueSessionEvent. */
  readonly trace?: string[];
  /** 2026.11.5: session keys that do not exist yet (an agent that never had a main-session turn). */
  readonly missingSessions?: readonly string[];
  /**
   * Plays `agent.session.getSessionEntryAsync` (2026.11.5 runtime-*.mjs agent.session) with these entries by session key;
   * absent: the host has no such read (as before). A value "throw" makes the read reject.
   */
  readonly sessionEntries?: Record<string, unknown>;
  /** A host without config.mutateConfigFile. */
  readonly noConfigWrite?: boolean;
}

export interface RunRecord {
  readonly raw: any;
  readonly input: any;
  readonly plan: any;
  readonly ctx: any;
  accepted: boolean;
  readonly deliveries: unknown[];
  readonly deliveryErrors: string[];
}

export interface FakeHost {
  readonly host: TokenbarHost;
  /** Every inbound.run call (including ones that threw before a plan existed). */
  readonly calls: any[];
  /** Runs that produced a turn plan. */
  readonly runs: RunRecord[];
  readonly routes: any[];
  readonly systemEvents: Array<{ text: string; options: any }>;
  /** System lines still pending in one agent session's queue, after replacement. */
  pending(agentId: string, sessionKey: string): Array<{ text: string; options: any }>;
  readonly heartbeats: any[];
  /** Mode for the next runs; `throwNext` overrides it for that many calls. */
  mode: RunMode;
  throwNext: number;
  /** What mode "drop" answers: OpenClaw's admission for a declined turn. */
  decline: { kind: "drop" | "observeOnly" | "handled"; reason: string };
  /** Agent replies sent through plan.delivery.deliver for each accepted run. */
  replies: string[];
  /** Release every run parked by mode "hang" (they then record and dispatch). */
  releaseHung(): void;
  /** The config `config.current()` returns. */
  cfg: Record<string, unknown>;
  /** Every system.runCommandWithTimeout call (argv and options), e.g. the receiver hook. */
  readonly commands: Array<{ argv: string[]; options: any }>;
  readonly shape: HostShape;
  /** 2026.11.5: every captureSessionEventTarget call. */
  readonly captures: Array<{ agentId: string; sessionKey: string }>;
  /** 2026.11.5: every enqueueSessionEvent the host admitted far enough to return a receipt (one turn each). */
  readonly sessionEvents: SessionEventRecord[];
  /** 2026.11.5: "settle" ends each turn at once; "hold" leaves it open until settleTurns(). */
  turnMode: "settle" | "hold";
  /** 2026.11.5: "throw" refuses synchronously (as a full queue does); "refuse" resolves `accepted` with {ok: false}. */
  admission: { kind: "ok" } | { kind: "throw" | "refuse"; error: string };
  /** 2026.11.5: captureSessionEventTarget rejects with this message when set. */
  captureError: string | null;
  /** Ends every open turn. */
  settleTurns(): void;
  /** Every getSessionEntryAsync call (only with `sessionEntries`). */
  readonly entryReads: any[];
  /** The config file mutateConfigFile reads and writes (equal to `cfg` until a write). */
  fileCfg: Record<string, unknown>;
  /** Every mutateConfigFile call's params, and every config it wrote. */
  readonly configWrites: Array<{ params: any; wrote: Record<string, unknown> | null }>;
  /** When set, mutateConfigFile throws this error text without calling `mutate`. */
  configWriteError: string | null;
  /** The followUp the next writes answer (default {mode: "auto", requiresRestart: false}). */
  configFollowUp: { mode: string; requiresRestart: boolean; reason?: string };
  /** The gateway's reload after the calling run: `cfg` becomes the written file. */
  applyConfigWrites(): void;
}

/** OpenClaw's listAgentIds (agent-roster-*.mjs): entries keys, else list ids, else the implicit main. */
function rosterOf(cfg: Record<string, unknown>): string[] {
  const agents = cfg.agents as any;
  if (agents && Object.hasOwn(agents, "entries") && agents.entries !== undefined) return Object.keys(agents.entries ?? {}).map((k) => k.toLowerCase());
  if (agents && Object.hasOwn(agents, "list") && agents.list !== undefined) return (Array.isArray(agents.list) ? agents.list : []).map((e: any) => String(e?.id).toLowerCase());
  return ["main"];
}

export function createFakeHost(cfg: Record<string, unknown> = {}, opts: FakeHostOptions = {}): FakeHost {
  const parked: Array<() => void> = [];
  const queues = new Map<string, Array<{ text: string; options: any }>>();
  const open: Array<() => void> = [];
  const missing = new Set(opts.missingSessions ?? []);
  const f: FakeHost = {
    host: undefined as unknown as TokenbarHost,
    calls: [],
    runs: [],
    routes: [],
    systemEvents: [],
    pending: (agentId, sessionKey) => [...(queues.get(`${agentId}|${sessionKey}`) ?? [])],
    heartbeats: [],
    mode: "accept",
    throwNext: 0,
    decline: { kind: "drop", reason: "bot-loop-protection" },
    replies: [],
    commands: [],
    releaseHung: () => {
      for (const r of parked.splice(0)) r();
    },
    cfg,
    shape: opts.shape ?? "2026.10.8",
    captures: [],
    sessionEvents: [],
    turnMode: "settle",
    admission: { kind: "ok" },
    captureError: null,
    entryReads: [],
    fileCfg: cfg,
    configWrites: [],
    configWriteError: null,
    configFollowUp: { mode: "auto", requiresRestart: false },
    applyConfigWrites: () => {
      f.cfg = f.fileCfg;
    },
    settleTurns: () => {
      for (const s of open.splice(0)) s();
    },
  };
  const captured = new WeakSet<object>();
  const contexts: any[] = [];
  const host = {
    channel: {
      routing: {
        resolveAgentRoute: (input: any) => {
          f.routes.push(input);
          const peer = input.peer?.id as string | undefined;
          // Account-tier bindings only (OpenClaw tiers 7 and 8): an exact accountId, then "*"; else "main".
          const bindings = ((input.cfg?.bindings ?? []) as any[]).filter((b) => b?.match?.channel === input.channel && b.match.peer === undefined);
          const bound = bindings.find((b) => b.match.accountId === input.accountId) ?? bindings.find((b) => b.match.accountId === "*");
          const agentId = (bound?.agentId as string | undefined) ?? "main";
          return {
            agentId,
            channel: input.channel,
            accountId: input.accountId ?? "default",
            dmScope: input.dmScope,
            sessionKey: peer ? `agent:${agentId}:${input.channel}:${input.accountId}:direct:${peer}` : `agent:${agentId}:main`,
            mainSessionKey: `agent:${agentId}:main`,
            lastRoutePolicy: peer ? "session" : "main",
            matchedBy: bound ? (bound.match.accountId === "*" ? "binding.channel" : "binding.account") : "default",
          };
        },
      },
      inbound: {
        buildContext: (params: any) => {
          contexts.push(params);
          return {
            ...params,
            Body: params.message.body,
            BodyForAgent: params.message.bodyForAgent,
            BodyForCommands: params.message.commandBody,
            CommandBody: params.message.commandBody,
            CommandAuthorized: params.access?.commands?.authorized === true,
            From: params.from,
            To: params.reply.to,
            SessionKey: params.route.routeSessionKey,
          };
        },
        run: async (params: any) => {
          f.calls.push(params);
          const input = await params.adapter.ingest(params.raw);
          if (f.throwNext > 0 || f.mode === "throw") {
            if (f.throwNext > 0) f.throwNext -= 1;
            throw new Error("agent database is awaiting startup inspection");
          }
          if (f.mode === "drop") return { admission: { ...f.decline }, dispatched: false };
          const plan = await params.adapter.resolveTurn(input, { kind: "message", canStartAgentTurn: true }, {});
          const rec: RunRecord = { raw: params.raw, input, plan, ctx: contexts[contexts.length - 1], accepted: false, deliveries: [], deliveryErrors: [] };
          f.runs.push(rec);
          if (f.mode === "hang") await new Promise<void>((r) => parked.push(r));
          rec.accepted = true; // recordInboundSession done; the runner calls afterRecord next
          await plan.afterRecord?.();
          for (const text of f.replies) {
            try {
              rec.deliveries.push(await plan.delivery.deliver({ text }, {}));
            } catch (err) {
              rec.deliveryErrors.push((err as Error).message);
            }
          }
          return { admission: { kind: "dispatch" }, dispatched: true, ctxPayload: plan.ctxPayload, routeSessionKey: plan.route.sessionKey, dispatchResult: {} };
        },
      },
    },
    system: {
      enqueueSystemEvent: (text: string, options: any) => {
        f.systemEvents.push({ text, options });
        const key = `${options.agentId}|${options.sessionKey}`;
        const queue = (queues.get(key) ?? []).filter((e) => !(options.replace && e.options.contextKey === options.contextKey));
        queues.set(key, [...queue, { text, options }]);
        return true;
      },
      ...(f.shape === "2026.10.8" || opts.withRequestHeartbeat
        ? {
            requestHeartbeat: (o: any) => {
              f.heartbeats.push(o);
            },
          }
        : {}),
      ...(f.shape === "2026.11.5"
        ? {
            captureSessionEventTarget: async (agentId: string, sessionKey: string) => {
              f.captures.push({ agentId, sessionKey });
              opts.trace?.push("capture");
              await Promise.resolve();
              if (f.captureError !== null) throw new Error(f.captureError);
              const handle = Object.freeze({});
              captured.add(handle);
              return handle;
            },
            enqueueSessionEvent: (text: string, options: any) => {
              opts.trace?.push("enqueue");
              if (options.expectedTarget && !captured.has(options.expectedTarget)) throw new Error("Session event target was not captured by this runtime; capture it before asynchronous work");
              if (!rosterOf(f.cfg).includes(String(options.agentId).toLowerCase())) throw new Error(`Unknown agent id "${options.agentId}". Run openclaw agents list to see configured agents.`);
              if (f.admission.kind === "throw") throw new Error(f.admission.error);
              let refusal = f.admission.kind === "refuse" ? f.admission.error : null;
              if (refusal === null && missing.has(options.sessionKey)) {
                if (options.createIfMissing === true) missing.delete(options.sessionKey);
                else refusal = "Session event origin is missing; start fresh authorized work instead";
              }
              let settle!: (status?: "completed" | "failed" | "cancelled", error?: string) => void;
              let reject!: (error: string) => void;
              const settled = new Promise<any>((resolve, rejectPromise) => {
                let done = false;
                settle = (status = "completed", error) => {
                  if (done) return;
                  done = true;
                  resolve({ status, executionStarted: status === "completed", delivered: false, ...(error !== undefined ? { error } : {}) });
                };
                reject = (error) => {
                  if (done) return;
                  done = true;
                  rejectPromise(new Error(error));
                };
              });
              const rec: SessionEventRecord = { text, options, settle: (s, e) => settle(s, e), rejectSettled: (e) => reject(e) };
              f.sessionEvents.push(rec);
              if (refusal !== null) settle("failed", refusal);
              else if (f.turnMode === "settle") queueMicrotask(() => settle());
              else open.push(() => settle());
              return {
                id: `evt-${f.sessionEvents.length}`,
                cancel: () => false,
                accepted: Promise.resolve(refusal === null ? { ok: true } : { ok: false, error: refusal }),
                settled,
              };
            },
          }
        : {}),
      // The host's process runner (plugin runtime `system.runCommandWithTimeout`), played by a real Node spawn
      // with the documented options: baseEnv/env merged (baseEnv ?? process.env), input on stdin, timeoutMs,
      // maxOutputBytes.stdout, killProcessTree; the host adds its OPENCLAW_CLI exec marker to the environment.
      runCommandWithTimeout: async (argv: string[], options: any) => {
        f.commands.push({ argv, options });
        const env = { ...(options.baseEnv ?? process.env), ...(options.env ?? {}), OPENCLAW_CLI: "1" };
        const r = await nodeHookRunner(argv, { input: options.input ?? "", env, timeoutMs: options.timeoutMs, maxStdoutBytes: options.maxOutputBytes?.stdout ?? 1 << 20 });
        return { stdout: r.stdout, stderr: "", code: r.code, signal: null, killed: r.timedOut, termination: r.timedOut ? "timeout" : "exit", ...(r.overflow ? { outputLimitExceeded: true } : {}) };
      },
    },
    config: {
      current: () => f.cfg,
      ...(opts.noConfigWrite
        ? {}
        : {
            mutateConfigFile: async (params: any) => {
              const record: { params: any; wrote: Record<string, unknown> | null } = { params, wrote: null };
              f.configWrites.push(record);
              if (f.configWriteError !== null) throw new Error(f.configWriteError);
              const draft = structuredClone(f.fileCfg);
              const result = await params.mutate(draft, { snapshot: {}, previousHash: null });
              const roster = rosterOf(draft);
              const bindings = Array.isArray(draft.bindings) ? (draft.bindings as any[]) : [];
              const bad = bindings.findIndex((b) => !roster.includes(String(b?.agentId ?? "").toLowerCase()));
              if (bad !== -1) throw new Error(`bindings[${bad}].agentId: Unknown agent id "${bindings[bad].agentId}" (not in agents.entries).`);
              f.fileCfg = draft;
              record.wrote = draft;
              return { path: "openclaw.json", previousHash: null, snapshot: {}, nextConfig: draft, result, attempts: 1, afterWrite: params.afterWrite, followUp: { ...f.configFollowUp } };
            },
          }),
    },
    ...(opts.sessionEntries !== undefined
      ? {
          agent: {
            session: {
              getSessionEntryAsync: async (params: any) => {
                f.entryReads.push(params);
                const entry = opts.sessionEntries![params.sessionKey];
                if (entry === "throw") throw new Error("session store unavailable");
                return entry;
              },
            },
          },
        }
      : {}),
  };
  (f as { host: TokenbarHost }).host = host as unknown as TokenbarHost;
  return f;
}
