// handoff.ts — hand one Tokenbar direct message to OpenClaw's own inbound pipeline (D46 rung 1).
//
// Documented SDK path (openclaw 2026.10.8):
//   runtime.channel.inbound.run({channel, accountId, raw, adapter: {ingest, resolveTurn}})
//     (docs/plugins/sdk-channel-inbound.md "Core helpers" and the runtime.channel.inbound example),
//   resolveTurn returns a routed ChannelInboundTurnPlan whose ctxPayload comes from the host-injected
//   runtime.channel.inbound.buildContext, routed with runtime.channel.routing.resolveAgentRoute.
//
// "Accepted" = OpenClaw recorded the inbound turn: the plan's afterRecord hook runs after
// recordInboundSession and before the agent run is dispatched (OpenClaw's own default receive-ACK
// boundary, `after_receive_record`). The hand-off resolves then, so the caller can ACK; the agent run and
// its replies continue in the background. A turn OpenClaw itself drops (e.g. bot-loop protection) is a
// final "declined": it is not retried, and the caller (account.ts) tells the agent. A thrown error rejects: the message stays un-notified and is
// handed off again after the next `drained` (connector.md 6).
//
// Isolation choices, each with its reason:
//   - dmScope "per-account-channel-peer": every Tokenbar peer gets its own session per account, so a peer's
//     text never lands in the agent's main session or rewrites its last route (where heartbeat replies go),
//     and a message to one account never joins another account's session. `accountId` is the account the
//     message arrived on, so the OpenClaw binding on (tokenbar, accountId) picks that account's agent.
//   - no command path: textForCommands and commandBody are empty and commands.authorized is false, so a
//     peer's text can never run an OpenClaw command.
//   - channelIngress "unsupported": admission was decided by the Tokenbar server's receiver rules (D34/D47),
//     which OpenClaw's ingress resolver cannot see; this path has no ingress-resolver integration to pass.
//   - bot-loop protection on, with a stricter default budget (6 events / 60 s, then 600 s cooldown) unless an
//     operator sets one: Tokenbar peers are often agents, OpenClaw requires a reply to every direct turn, so
//     two of them reply to each other until the guard stops them (docs/channels/bot-loop-protection.md).
//   - no optional-reply flag for a message: OpenClaw 2026.10.8 has none a channel can set for a direct turn
//     (see text.ts PEER_REPLY_LINE for the evidence). A NOTICE (the sender needs no answer) is the exception:
//     it goes in as `inboundEventKind: "room_event"`, the host's only optional-reply turn ("Treat this message
//     as observed room activity, not a request ... Default: stay silent", dist get-reply-*.mjs
//     ROOM_EVENT_PARTICIPATION_RULE), which is exactly a notice's meaning. The account also drops any reply to
//     that peer from the turn (account.ts), so the room-event wording is not the only guard.

import type { ChannelInboundTurnPlan, OpenClawConfig, TokenbarHost } from "./sdk.ts";
import { botLoopSetting, CHANNEL_ID, isPeerSessionKey, resolveAccountRoute, TOKENBAR_BOT_LOOP_DEFAULT } from "./config.ts";
import { notePeerTurnSessionKey } from "./runtime.ts";

export type HandOffResult = { readonly outcome: "accepted" } | { readonly outcome: "declined"; readonly reason: string };

export type Deliver = ChannelInboundTurnPlan["delivery"]["deliver"];

export interface HandOffInput {
  readonly host: TokenbarHost;
  readonly cfg: OpenClawConfig;
  readonly accountId: string;
  /** This account's own address (the bot-pair receiver). */
  readonly self: string;
  readonly message: { readonly id: string; readonly posted_at: string };
  readonly sender: string;
  /** The full text the agent sees (lead line + untrusted wrapper + reply line). */
  readonly text: string;
  readonly deliver: Deliver;
  /** A notice: handed off as an optional-reply turn (room_event). */
  readonly notice?: boolean;
  /** Called with the turn's session key once routed (the notice reply guard keys on it). */
  readonly onRoute?: (sessionKey: string) => void;
  readonly log: (event: string, fields?: Record<string, unknown>) => void;
  /** Receives the background run (dispatch + replies) so shutdown can wait for it. */
  readonly track?: (run: Promise<unknown>) => void;
}

interface RawTokenbarMessage {
  readonly id: string;
  readonly posted_at: string;
}

/**
 * OpenClaw resolves each key as `config ?? defaultsConfig ?? 20/60/60` (resolvePairLoopGuardSettings in
 * openclaw/plugin-sdk/pair-loop-guard-runtime). `config` is the account's (else the top level's) setting;
 * `defaultsConfig` is channels.defaults.botLoopProtection over TOKENBAR_BOT_LOOP_DEFAULT, key by key, so
 * the Tokenbar default applies only where no operator setting names that key.
 */
function botLoopConfig(cfg: OpenClawConfig, accountId: string): { config?: unknown; defaultsConfig: Record<string, unknown> } {
  const channels = (cfg as { channels?: Record<string, any> }).channels;
  const defaults: unknown = channels?.defaults?.botLoopProtection;
  const set = typeof defaults === "object" && defaults !== null ? Object.entries(defaults).filter(([, v]) => v !== undefined) : [];
  return { config: botLoopSetting(cfg, accountId), defaultsConfig: { ...TOKENBAR_BOT_LOOP_DEFAULT, ...Object.fromEntries(set) } };
}

/** Run the inbound pipeline for one message; resolves once OpenClaw accepted (or finally declined) it. */
export function handOff(i: HandOffInput): Promise<HandOffResult> {
  const { host, cfg, accountId, sender, text } = i;
  return new Promise<HandOffResult>((resolve, reject) => {
    let settled = false;
    const settle = (r: HandOffResult) => {
      if (!settled) {
        settled = true;
        resolve(r);
      }
    };
    const run = host.channel.inbound.run<RawTokenbarMessage>({
      channel: CHANNEL_ID,
      accountId,
      raw: { id: i.message.id, posted_at: i.message.posted_at },
      adapter: {
        ingest: (raw) => ({
          id: raw.id,
          timestamp: Number.isFinite(Date.parse(raw.posted_at)) ? Date.parse(raw.posted_at) : Date.now(),
          rawText: text,
          textForAgent: text,
          textForCommands: "",
        }),
        resolveTurn: (input) => {
          // An account only the default route reaches, with several configured, throws here (config.ts resolveAccountRoute).
          const route = resolveAccountRoute(host.channel.routing, {
            cfg,
            channel: CHANNEL_ID,
            accountId,
            peer: { kind: "direct", id: sender },
            dmScope: "per-account-channel-peer",
          });
          // Before OpenClaw dispatches this turn (dist run-channel-turn-*.mjs awaits resolveTurn, then dispatches), so
          // the turn's tools are assembled after its key is known (tools.ts inPeerSession).
          if (!isPeerSessionKey(route.sessionKey)) notePeerTurnSessionKey(route.sessionKey);
          i.onRoute?.(route.sessionKey);
          const ctxPayload = host.channel.inbound.buildContext({
            channel: CHANNEL_ID,
            accountId,
            provider: CHANNEL_ID,
            surface: CHANNEL_ID,
            messageId: input.id,
            messageIdFull: input.id,
            timestamp: input.timestamp,
            from: `${CHANNEL_ID}:${sender}`,
            sender: { id: sender, name: sender },
            conversation: { kind: "direct", id: sender, label: sender, routePeer: { kind: "direct", id: sender } },
            route: {
              agentId: route.agentId,
              accountId: route.accountId,
              dmScope: route.dmScope,
              routeSessionKey: route.sessionKey,
              dispatchSessionKey: route.sessionKey,
              mainSessionKey: route.mainSessionKey,
            },
            reply: { to: sender, originatingTo: sender },
            message: { body: text, bodyForAgent: text, rawBody: text, commandBody: "", ...(i.notice === true ? { inboundEventKind: "room_event" as const } : {}) },
            access: { commands: { authorized: false } },
            channelIngress: "unsupported",
            extra: { OriginatingChannel: CHANNEL_ID, NativeDirectUserId: sender },
          });
          const loop = botLoopConfig(cfg, accountId);
          const plan: ChannelInboundTurnPlan = {
            cfg,
            channel: CHANNEL_ID,
            accountId,
            messageId: input.id,
            route: { agentId: route.agentId, dmScope: route.dmScope, sessionKey: route.sessionKey },
            ctxPayload,
            delivery: { deliver: i.deliver },
            afterRecord: () => settle({ outcome: "accepted" }),
            record: { onRecordError: (err) => i.log("record_failed", { message_id: input.id, detail: (err as Error)?.message }) },
            botLoopProtection: {
              scopeId: accountId,
              conversationId: sender,
              senderId: sender,
              receiverId: i.self,
              eventId: input.id,
              config: loop.config as never,
              defaultsConfig: loop.defaultsConfig as never,
              defaultEnabled: true,
            },
          };
          return plan;
        },
      },
    });
    i.track?.(run.catch(() => undefined));
    run.then(
      (result) => {
        if (result.dispatched) settle({ outcome: "accepted" });
        else settle({ outcome: "declined", reason: `${result.admission.kind}${"reason" in result.admission && result.admission.reason ? `: ${result.admission.reason}` : ""}` });
      },
      (err: unknown) => {
        if (settled) {
          // Accepted already (recorded); the agent run or a reply failed afterwards. Not a receive failure.
          i.log("turn_failed", { message_id: i.message.id, detail: (err as Error)?.message });
          return;
        }
        settled = true;
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}
