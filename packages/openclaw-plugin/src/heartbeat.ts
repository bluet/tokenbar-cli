// heartbeat.ts — the wake a Tokenbar system line asks for, and whether OpenClaw can run it for an agent, read
// from the config the plugin already holds (it loads no OpenClaw runtime module, and the SDK exports no helper).
//
// On a host older than OpenClaw 2026.11.5, a Tokenbar system line is queued in the agent's main session, then
// `requestHeartbeat` asks for a turn there. (2026.11.5 removed `requestHeartbeat`: the line is the text of a
// session-event turn instead, account.ts #systemLine; NOTICE_TURN_SPACING_MS below.) OpenClaw 2026.10.8 runs a wake for an agent with no heartbeat cadence only if the agent is in the configured
// roster and the wake is one its policy admits for unscheduled agents (dist heartbeat-runner-scheduler-*.mjs
// `run`, heartbeat-runner-run-*.mjs `resolveHeartbeatWakeStage`; heartbeat-wake-policy-*.mjs
// `isConfiguredHeartbeatAgent`, `isTargetedUnscheduledWake`). Of the SDK's `HeartbeatWakeSource` values, the
// one whose meaning is ours is "notifications-event": the host uses it when a notification from outside the
// agent is queued for a session, and a forwarded device notification wakes with exactly this shape
// (server-node-events-*.mjs). Source "other" is never admitted, so it waited for a heartbeat cadence.
// The rest of the union belongs to subsystems the plugin must not impersonate (interval, manual, exec-event,
// cron, hook, background-task, acp-spawn, session-state, cli-watchdog, restart-sentinel, retry).
//
// The configured roster mirrors `listAgentIds` (dist agent-roster-*.mjs): `agents.entries` keys (the map wins
// over `agents.list`), else `agents.list` ids, else the implicit `main` agent when config owns no roster.
// OpenClaw 2026.11.5 keeps that rule and refuses a session event for an agent outside it ("Unknown agent id",
// dist agent-scope-config-*.mjs `resolveConfiguredAgentId`, agent-roster-*.mjs `listAgentIds`).

import type { OpenClawConfig } from "./sdk.ts";

/** The wake for a Tokenbar system line on a host older than 2026.11.5: an external notification queued for that agent's session. */
export const NOTIFICATION_WAKE = { source: "notifications-event", intent: "event", reason: "notifications-event" } as const;

/**
 * OpenClaw 2026.11.5: the least time between two session-event turns for one line (one contextKey). The host
 * neither spaces nor merges these turns, so the account does: while a turn for the line has not settled, or less
 * than this has passed since it was asked for, a newer text waits and only the latest goes out after. 30 s is
 * the minimum spacing OpenClaw 2026.10.8 gave an event wake (steering, OpenClaw plugin notes "Second fix").
 */
export const NOTICE_TURN_SPACING_MS = 30_000;

export interface WakeGap {
  /** Where the operator adds this agent so OpenClaw can wake it. */
  readonly configKey: string;
}

type Section = Record<string, unknown>;

const IMPLICIT_AGENT_ID = "main";

function obj(v: unknown): Section | undefined {
  return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Section) : undefined;
}

/** OpenClaw's normalizeAgentId: lower case, invalid runs to "-", trimmed dashes, 64 chars, else "main". */
function agentIdOf(v: unknown): string {
  const s = (typeof v === "string" ? v : "").trim().toLowerCase();
  if (/^[a-z0-9][a-z0-9_-]{0,63}$/.test(s)) return s;
  return s.replace(/[^a-z0-9_-]+/g, "-").replace(/^-+/, "").replace(/-+$/, "").slice(0, 64) || IMPLICIT_AGENT_ID;
}

/** OpenClaw's listAgentIds, and the key a missing agent belongs under. */
function configuredAgents(cfg: OpenClawConfig): { readonly ids: readonly string[]; readonly key: (id: string) => string } {
  const agents = obj((cfg as Section).agents);
  if (agents && Object.hasOwn(agents, "entries") && agents.entries !== undefined) {
    const map = obj(agents.entries) ?? {};
    return { ids: Object.keys(map).filter((k) => obj(map[k])).map(agentIdOf), key: (id) => `agents.entries.${id}` };
  }
  if (agents && Object.hasOwn(agents, "list") && agents.list !== undefined) {
    const list = Array.isArray(agents.list) ? agents.list : [];
    return { ids: list.flatMap((e) => (obj(e) ? [agentIdOf(obj(e)!.id)] : [])), key: () => "agents.list" };
  }
  return { ids: [IMPLICIT_AGENT_ID], key: (id) => `agents.entries.${id}` };
}

/**
 * Why OpenClaw would not give this agent a turn for a line (an older host drops the notification wake; 2026.11.5
 * refuses the session event), and where to fix it; null when the turn runs.
 * The plugin never changes the operator's config: it only reports this.
 */
export function wakeGap(cfg: OpenClawConfig, agentId: string): WakeGap | null {
  const id = agentIdOf(agentId);
  const roster = configuredAgents(cfg);
  return roster.ids.includes(id) ? null : { configKey: roster.key(id) };
}
