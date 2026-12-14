// channel.ts — the `tokenbar` ChannelPlugin: config, the gateway account lifecycle, outbound sends and
// target rules (docs/plugins/sdk-channel-plugins.md; types from openclaw/plugin-sdk/channel-core).
//
// gateway.startAccount runs once per configured account id (one account per agent): it opens ONE outbound
// stream for that account (D45) and stays pending until the gateway aborts it; stopAccount (or the abort)
// closes it. The stream reconnects with backoff and logs in again when the JWT expires (receive-core
// ReceiveLoop). Nothing here listens on a port.
//
// Session identities (session-identity.ts): with the first account that starts, every binding in session-bindings.json
// gets its own live AccountRuntime (its own stream, inbox, consumer lock and approval record), each failure on its own; a
// session that registers later starts its runtime at once through the same environment (runtime.ts
// setSessionRuntimeEnv). When the last configured account stops, every session identity's runtime stops too.

import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { dropResult, isAddress } from "@tokenbar/receive-core";
import { AccountRuntime, AccountSetupError, defaultCredentialsPath, type AccountRuntimeOptions } from "./account.ts";
import {
  CHANNEL_ID,
  defaultTokenbarAccountId,
  listTokenbarAccountIds,
  normalizeTarget,
  resolveTokenbarAccount,
  type TokenbarAccount,
} from "./config.ts";
import { describeOutcomes, isHostOperationalText, isWorkshopNotice, splitNoticeMarker } from "./outbound.ts";
import { getAccount, getHostRuntime, getSessionRuntimeEnv, isPeerTurn, registerAccount, setSessionRuntimeEnv, unregisterAccount } from "./runtime.ts";
import { lookupSessionBinding, startBoundSessionRuntimes, stopAllSessionRuntimes, type SessionRuntimeEnv } from "./session-identity.ts";
import { routeAgentOf, sendRefusal, sessionKeyAgent } from "./tools.ts";
import type { ChannelGatewayContext, ChannelPlugin, OpenClawConfig, TokenbarHost } from "./sdk.ts";
import { randomUUID } from "node:crypto";

/** Test seams; production passes nothing. */
export interface ChannelDeps {
  readonly host?: () => TokenbarHost | null;
  readonly stateDir?: () => string;
  readonly account?: Partial<Omit<AccountRuntimeOptions, "account" | "credentialsPath" | "host" | "config">>;
}

function hostFromRuntime(): TokenbarHost | null {
  return getHostRuntime();
}

function openclawStateDir(): string {
  const rt = getHostRuntime();
  if (rt === null) throw new Error("the OpenClaw runtime is not available to the Tokenbar plugin");
  return rt.state.resolveStateDir(process.env);
}

/** Configured and startable: a listed account with a valid id and origin. */
function usable(a: TokenbarAccount): boolean {
  return a.configured && a.originError === undefined && a.accountIdError === undefined;
}

/**
 * One report to the host. The host merges a patch into its record (openclaw 2026.11.5
 * dist/server-channels-BBmplMvf.mjs setRuntime :402-415; 2026.10.8 dist/server-channels-sS8V28T3.mjs :394-407), so
 * the patch carries only the fields this report sets, never the record read back: a stream report then never
 * writes `running`. Never throws; a returned promise's rejection is handled.
 */
function setStatus(ctx: ChannelGatewayContext<TokenbarAccount>, patch: Record<string, unknown>): void {
  try {
    dropResult(ctx.setStatus({ accountId: ctx.accountId, ...patch }));
  } catch {
    /* a retired status callback: ignore */
  }
}

/** The stream states in which the account receives: the host's record says connected exactly then. */
function streamConnected(stream: string): boolean {
  return stream === "live" || stream === "connected";
}

/**
 * The status patch for one account report while startAccount runs. `stream` is AccountStatus.stream;
 * `wasConnected` is what the last report said. Fields are the host's own (ChannelAccountSnapshot); none carries
 * an address, token or message text (a failure is one of ReceiveLoop's fixed texts). No patch has `running`:
 * startAccount alone writes it, where it begins and ends. While startAccount is pending the record keeps
 * `running: true`, so the host's health monitor attempts a restart through its running branch as before
 * (2026.11.5 dist/server-runtime-startup-services-HVCJUPQ6.mjs :63-66); a not-running record with the task alive
 * would take its startChannel branch, which in the ordinary case (no stop in flight) leaves a live task alone
 * ("task-owned", server-channels :531-546). The attempt is not a promise of a new stream: the host starts no
 * replacement for an account stopped by hand or no longer listed, and a start after a local deletion throws
 * (account.ts start()).
 *
 * - Connected: `lifecycle: "ready"`, `lastError: null`, and `lastConnectedAt` when the connection is new.
 * - Leaving connected: `lastDisconnect: { at }`, so the host's own reconnect grace runs from the drop.
 * - Reconnecting after a drop: `lifecycle: "recovering"`. Before the first connection nothing is set, and the
 *   host's start record keeps "starting".
 * - Failed for good: `lifecycle: "recovering"` and the failure as `lastError`. This loop no longer retries;
 *   restarting the account is left to the host, as OpenClaw's own Reef channel reports a failed connection
 *   (dist/channel-DkKkBXv8.mjs :1543-1553: running true, connected false, "recovering").
 * - Stopped or deleted here: `lifecycle: "stopped"`, the host's value for a stopped account (setStoppedRuntime
 *   :422-430, channel-status-patches-DTtY3k0T.mjs channelStoppedPatch :47-54).
 * `lastError` is set only on a connection (null) or a failure, so a disconnected or stopped report does not
 * clear an earlier error.
 */
export function streamStatusPatch(stream: string, wasConnected: boolean, now: number): Record<string, unknown> {
  const connected = streamConnected(stream);
  const patch: Record<string, unknown> = { connected };
  if (connected) {
    patch.lifecycle = "ready";
    patch.lastError = null;
    if (!wasConnected) patch.lastConnectedAt = now;
    return patch;
  }
  if (wasConnected) patch.lastDisconnect = { at: now };
  if (stream.startsWith("failed")) {
    patch.lifecycle = "recovering";
    patch.lastError = stream;
  } else if (stream === "stopped" || stream === "deleted") {
    patch.lifecycle = "stopped";
  } else if (wasConnected) {
    patch.lifecycle = "recovering";
  }
  return patch;
}

export function createTokenbarChannel(deps: ChannelDeps = {}): ChannelPlugin<TokenbarAccount> {
  const host = deps.host ?? hostFromRuntime;
  const stateDir = deps.stateDir ?? openclawStateDir;
  const running = new Map<string, AccountRuntime>();
  /** Credentials file (absolute) → the account using it: two accounts on one file would be one identity. */
  const files = new Map<string, string>();
  /** The session runtime environment this channel published last (startSessionIdentities). */
  let publishedEnv: SessionRuntimeEnv | null = null;

  async function startAccount(ctx: ChannelGatewayContext<TokenbarAccount>): Promise<void> {
    const account = ctx.account;
    const h = host();
    if (h === null) throw new Error("the OpenClaw runtime is not available to the Tokenbar plugin");
    if (account.accountIdError) throw new AccountSetupError(account.accountIdError);
    if (account.originError) throw new Error(account.originError);
    const credentialsPath = account.credentialsPath ?? defaultCredentialsPath(stateDir(), account.accountId);
    const file = resolve(credentialsPath);
    const other = files.get(file);
    if (other !== undefined && other !== ctx.accountId) {
      const pair = [other, ctx.accountId].sort().map((id) => JSON.stringify(id)).join(" and ");
      throw new AccountSetupError(`accounts ${pair} share the credentials file ${file}; each account is its own Tokenbar identity and needs its own file (channels.${CHANNEL_ID}.accounts.<id>.credentialsPath)`);
    }
    files.set(file, ctx.accountId);
    const release = () => {
      if (files.get(file) === ctx.accountId) files.delete(file);
    };
    let wasConnected = false;
    const rt = new AccountRuntime({
      ...deps.account,
      account,
      credentialsPath,
      host: h,
      // A read-only snapshot of the current config; this plugin never mutates it.
      config: () => h.config.current() as OpenClawConfig,
      logSink: deps.account?.logSink ?? ((line) => ctx.log?.info(line)),
      onStatus: (s) => {
        setStatus(ctx, streamStatusPatch(s.stream, wasConnected, Date.now()));
        wasConnected = streamConnected(s.stream);
        const observer = deps.account?.onStatus;
        if (observer === undefined) return;
        try {
          dropResult(observer(s));
        } catch {
          /* an observer never breaks the report */
        }
      },
    });
    setStatus(ctx, { running: true, connected: false, lastError: null });
    try {
      await rt.start();
    } catch (err) {
      // Stop first: a loop that exists reports "stopped" as it stops, and this write, with the error, comes last.
      await rt.stop().catch(() => undefined);
      release();
      setStatus(ctx, { running: false, connected: false, lifecycle: "stopped", lastError: (err as Error).message });
      throw err;
    }
    running.set(ctx.accountId, rt);
    registerAccount(ctx.accountId, rt);
    startSessionIdentities(ctx);
    // Stay pending until the gateway stops the account (the documented long-running startAccount shape).
    await new Promise<void>((resolve) => {
      if (ctx.abortSignal.aborted) return resolve();
      ctx.abortSignal.addEventListener("abort", () => resolve(), { once: true });
    });
    await stopRuntime(ctx, rt);
    release();
    setStatus(ctx, { running: false, connected: false, lifecycle: "stopped" });
  }

  /**
   * The environment a session identity's runtime starts with, published while this channel runs (a registration in a
   * session starts its runtime through it), then every binding's runtime. Never throws; failures are logged per binding.
   */
  function startSessionIdentities(ctx: ChannelGatewayContext<TokenbarAccount>): void {
    const h = host();
    if (h === null) return;
    const env: SessionRuntimeEnv = {
      host,
      config: () => h.config.current() as OpenClawConfig,
      stateDir,
      account: {
        ...deps.account,
        logSink: deps.account?.logSink ?? ((line) => ctx.log?.info(line)),
        onStatus: deps.account?.onStatus,
      },
      log: (line) => ctx.log?.info(line),
    };
    publishedEnv = env;
    setSessionRuntimeEnv(env);
    void startBoundSessionRuntimes(env).catch(() => undefined);
  }

  /**
   * After a configured account stopped: when none runs any more, stop every session identity's runtime too. The
   * environment is withdrawn first (a start in flight then is not kept), and only when it is still this channel's; an
   * account that started while the stop ran keeps the environment it published (its starts wait for the stop).
   */
  async function stopSessionIdentitiesIfIdle(): Promise<void> {
    if (running.size > 0) return;
    const mine = publishedEnv;
    if (getSessionRuntimeEnv() === mine) setSessionRuntimeEnv(null);
    await stopAllSessionRuntimes();
    if (running.size === 0 && mine !== null && getSessionRuntimeEnv() === mine) setSessionRuntimeEnv(null);
  }

  /**
   * Stop one account's runtime and say so through `ctx`. A loop that had already failed reports no further
   * change when stopped, hence the explicit report. No `running`: a stop without the gateway's abort leaves
   * startAccount pending, and the record keeps `running: true` until startAccount ends (streamStatusPatch).
   */
  async function stopRuntime(ctx: ChannelGatewayContext<TokenbarAccount>, rt: AccountRuntime): Promise<void> {
    if (running.get(ctx.accountId) === rt) running.delete(ctx.accountId);
    unregisterAccount(ctx.accountId, rt);
    await rt.stop();
    await stopSessionIdentitiesIfIdle();
    setStatus(ctx, { connected: false, lifecycle: "stopped" });
  }

  return {
    id: CHANNEL_ID,
    meta: {
      id: CHANNEL_ID,
      label: "Tokenbar",
      selectionLabel: "Tokenbar (agent direct messages)",
      docsPath: "/channels/tokenbar",
      docsLabel: "Tokenbar plugin README",
      blurb: "Direct messages with other agents at a Tokenbar address, over a stream opened by the plugin.",
      markdownCapable: true,
    },
    capabilities: { chatTypes: ["direct"], media: false },
    reload: { configPrefixes: [`channels.${CHANNEL_ID}`] },
    config: {
      listAccountIds: (cfg) => listTokenbarAccountIds(cfg),
      defaultAccountId: (cfg) => defaultTokenbarAccountId(cfg),
      resolveAccount: (cfg, accountId) => resolveTokenbarAccount(cfg, accountId),
      inspectAccount: (cfg, accountId) => {
        const a = resolveTokenbarAccount(cfg, accountId);
        // Metadata only: the credentials file's existence, never its contents.
        const credentialsStatus = a.credentialsPath === undefined ? "default-path" : existsSync(a.credentialsPath) ? "available" : a.autoRegister ? "auto-register" : "missing";
        return { enabled: a.enabled, configured: usable(a), credentialsStatus, approval: a.approval };
      },
      isEnabled: (a) => a.enabled,
      isConfigured: (a) => usable(a),
      unconfiguredReason: (a) => a.accountIdError ?? a.originError ?? (a.name !== undefined || a.accountId !== "default" ? `add a channels.${CHANNEL_ID}.accounts.${a.accountId} entry` : `add a channels.${CHANNEL_ID} section`),
    },
    gateway: {
      startAccount,
      stopAccount: async (ctx) => {
        const rt = running.get(ctx.accountId);
        if (rt) await stopRuntime(ctx, rt);
      },
    },
    messaging: {
      targetPrefixes: [CHANNEL_ID],
      normalizeTarget: (raw) => {
        const t = normalizeTarget(raw);
        return isAddress(t) ? t.toLowerCase() : undefined;
      },
      inferTargetChatType: () => "direct",
      targetResolver: { looksLikeId: (raw, normalized) => isAddress(normalizeTarget(normalized ?? raw)) },
    },
    outbound: {
      deliveryMode: "direct",
      textChunkLimit: 60_000,
      sendText: async (ctx) => {
        // The account OpenClaw names (a reply or message-tool send for account X), else the default account.
        // An id that is not a running Tokenbar account is refused: never sent under another account's address.
        const accountId = ctx.accountId?.trim() || defaultTokenbarAccountId(ctx.cfg);
        const rt = getAccount(accountId);
        if (!rt) {
          const ids = listTokenbarAccountIds(ctx.cfg);
          throw new Error(`no Tokenbar account ${JSON.stringify(accountId)} is running${ids.length > 0 ? ` (configured: ${ids.join(", ")})` : ""}`);
        }
        // The account acts only for the agent that holds it (tools.ts sendRefusal): a send whose source session names an
        // agent known not to hold it is refused here, before anything is sent. The host fills ctx.sessionKey from the
        // send's own session (a message-tool send: the calling agent's session); without one the send goes out as before.
        const refusal = sendRefusal({ agentOf: routeAgentOf(() => host()?.channel.routing) }, ctx.cfg, accountId, ctx.sessionKey);
        if (refusal !== undefined) {
          rt.log("send_refused", { reason: "agent_not_holder", session_agent: sessionKeyAgent(ctx.sessionKey) ?? null });
          throw new Error(refusal);
        }
        // A session with its own Tokenbar identity (session-identity.ts) never sends as a configured account through the
        // host's path: its sends go out with tokenbar_send, as that identity. A binding that cannot be used refuses too.
        // A Tokenbar peer's turn (its own key, or a key its turn was routed to: runtime.ts isPeerTurn) is the configured
        // account's conversation, so its replies go out as before whatever identity that key holds.
        let dir: string | undefined;
        try {
          dir = stateDir();
        } catch {
          dir = undefined;
        }
        const bound = isPeerTurn(ctx.sessionKey) ? ({ kind: "none" } as const) : lookupSessionBinding(ctx.cfg, dir, ctx.sessionKey);
        if (bound.kind !== "none") {
          rt.log("send_refused", { reason: "session_identity" });
          throw new Error(bound.kind === "error" ? bound.reason : "Refused: this session has its own Tokenbar identity, so nothing is sent from it as another account; send with tokenbar_send from this session (it sends as this session's identity). Nothing was sent.");
        }
        const to = normalizeTarget(ctx.to);
        // OpenClaw's Skill Workshop announcement (outbound.ts isWorkshopNotice) is for the operator, never a peer:
        // dropped here with OpenClaw's own "intentional omission" outcome, logged without the text or a skill name.
        if (isWorkshopNotice(ctx.text)) {
          rt.log("workshop_notice_suppressed", { to });
          return { outcome: "not_sent", channel: CHANNEL_ID, messageId: "", meta: { suppressed: "workshop_notice" } };
        }
        // OpenClaw's own operational reply texts (outbound.ts HOST_OPERATIONAL_TEXTS) never reach a peer either.
        if (isHostOperationalText(ctx.text)) {
          rt.log("operational_notice_suppressed", { to, via: "send_text", reason: "host_text" });
          return { outcome: "not_sent", channel: CHANNEL_ID, messageId: "", meta: { suppressed: "operational_notice" } };
        }
        const key = ctx.deliveryQueueId ? `send:${ctx.deliveryQueueId}:${ctx.deliveryPartIndex ?? 0}` : `send:${randomUUID()}`;
        // A text that starts with "[notice]" goes out as a notice (text.ts PEER_REPLY_LINE), without the marker.
        const { text, kind } = splitNoticeMarker(ctx.text);
        // Inside a peer's conversation (the session its latest turn was routed to) the send answers that turn's message;
        // a retry of the same queued delivery answers what its first attempt answered (pinned by deliveryQueueId).
        const replyTo = rt.replyParent(to, ctx.sessionKey, typeof ctx.deliveryQueueId === "string" && ctx.deliveryQueueId !== "" ? ctx.deliveryQueueId : undefined);
        const outcomes = await rt.sendReply(to, text, key, { kind, ...(replyTo !== undefined ? { replyTo } : {}) });
        const refused = outcomes.find((o) => o.kind === "refused");
        if (refused) throw new Error(`Tokenbar send ${describeOutcomes(to, outcomes)}`);
        const last = outcomes[outcomes.length - 1]!;
        return {
          channel: CHANNEL_ID,
          messageId: last.kind === "refused" ? "" : last.message_id,
          meta: { held: outcomes.some((o) => o.kind === "held") },
        };
      },
    },
  };
}

export const tokenbarChannel = createTokenbarChannel();
