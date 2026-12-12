// sdk.ts — the OpenClaw plugin SDK types this plugin uses, imported type-only from the installed package
// (openclaw 2026.11.5). Type-only imports are erased at build time: the plugin's runtime code never loads
// OpenClaw modules except the entry helper in index.ts, which the host provides at load time. The one member
// an older host has and 2026.11.5 removed (`requestHeartbeat`) is typed by hand below.

import type { ChannelPlugin, OpenClawConfig, OpenClawPluginApi, PluginCommandContext, PluginRuntime } from "openclaw/plugin-sdk/channel-core";
import type { ChannelAccountSnapshot, ChannelGatewayContext, ChannelLogSink, ChannelOutboundContext } from "openclaw/plugin-sdk/channel-contract";
import type { ChannelInboundTurnPlan } from "openclaw/plugin-sdk/channel-inbound";
import type { AnyAgentTool, OpenClawPluginCommandDefinition, OpenClawPluginToolContext, ReplyPayload } from "openclaw/plugin-sdk/core";

export type {
  AnyAgentTool,
  ChannelAccountSnapshot,
  ChannelGatewayContext,
  ChannelInboundTurnPlan,
  ChannelLogSink,
  ChannelOutboundContext,
  ChannelPlugin,
  OpenClawConfig,
  OpenClawPluginApi,
  OpenClawPluginCommandDefinition,
  OpenClawPluginToolContext,
  PluginCommandContext,
  PluginRuntime,
  ReplyPayload,
};

/**
 * `api.runtime.system.requestHeartbeat` on a host older than 2026.11.5, narrowed to the one call this plugin makes
 * (heartbeat.ts NOTIFICATION_WAKE). OpenClaw 2026.10.8 typed it `typeof requestSessionEventWake` (dist
 * config-contracts-*.d.ts); 2026.11.5 removed it (docs/plugins/sdk-migration/removed-surfaces.md:74), so the
 * installed types no longer have it. The return value is not read.
 */
export interface LegacyHeartbeatSystem {
  readonly requestHeartbeat: (wake: {
    readonly source: "notifications-event";
    readonly intent: "event";
    readonly reason: "notifications-event";
    readonly agentId: string;
    readonly sessionKey: string;
  }) => unknown;
}

/**
 * The slice of the host runtime (`api.runtime`) this plugin calls. Narrowed so tests can supply a fake of
 * exactly the documented surface: channel inbound (sdk-channel-inbound.md), routing (sdk-runtime/channel.md),
 * system events (sdk-runtime/state-and-system.md) and the config snapshot.
 */
export interface TokenbarHost {
  readonly channel: {
    readonly inbound: Pick<PluginRuntime["channel"]["inbound"], "run" | "buildContext">;
    readonly routing: Pick<PluginRuntime["channel"]["routing"], "resolveAgentRoute">;
  };
  /**
   * captureSessionEventTarget + enqueueSessionEvent: a Tokenbar line and its turn on 2026.11.5. enqueueSystemEvent +
   * requestHeartbeat: the same on an older host, which lacks the first two (account.ts #systemLine checks which).
   * runCommandWithTimeout: the host's process runner, used only for the account's receiver hook (sdk-runtime).
   */
  readonly system: Pick<PluginRuntime["system"], "captureSessionEventTarget" | "enqueueSessionEvent" | "enqueueSystemEvent" | "runCommandWithTimeout"> &
    Partial<LegacyHeartbeatSystem>;
  /**
   * mutateConfigFile (2026.11.5, docs/plugins/sdk-runtime/config-and-utilities.md): tokenbar_account_create writes the
   * calling agent's entry and binding with it, and the account deletion removes them (tools.ts). Optional: a host
   * without it gets a refusal and nothing is written.
   */
  readonly config: Pick<PluginRuntime["config"], "current"> & Partial<Pick<PluginRuntime["config"], "mutateConfigFile">>;
  /**
   * getSessionEntryAsync (2026.11.5, runtime-*.mjs agent.session): the account reads the bound agent's main session's
   * stored delivery route before a line's session-event turn (account.ts lineDeliveryContext). Optional: a host without
   * it, or a fake, leaves the answer in the session.
   */
  readonly agent?: { readonly session?: Partial<Pick<PluginRuntime["agent"]["session"], "getSessionEntryAsync">> };
}

/** The route a session-event turn delivers its replies to (enqueueSessionEvent's `deliveryContext`, 2026.11.5). */
export type SessionEventDeliveryContext = NonNullable<Parameters<TokenbarHost["system"]["enqueueSessionEvent"]>[1]["deliveryContext"]>;

/** The opaque handle captureSessionEventTarget returns (2026.11.5). */
export type SessionEventTarget = Awaited<ReturnType<TokenbarHost["system"]["captureSessionEventTarget"]>>;

/** What enqueueSessionEvent returns: `accepted` (admission) and `settled` (the turn's end) (2026.11.5). */
export type SessionEventReceipt = ReturnType<TokenbarHost["system"]["enqueueSessionEvent"]>;
