// Ambient host-SDK contract for `@tokenbar/openclaw-plugin` when the host `openclaw`
// optional peer dependency is not installed (e.g. clean CI checkouts).
// TypeScript resolves `node_modules/openclaw` first whenever the host package is installed;
// these declarations keep `tsc --noEmit` strict and reproducible without bundling the 360 MB host runtime.

declare module "openclaw/plugin-sdk/core" {
  export interface ReplyPayload {
    text?: string;
    fallbackText?: { text?: string };
    isError?: boolean;
    [key: string]: unknown;
  }

  export interface OpenClawPluginToolContext {
    agentId?: string;
    messageChannel?: string;
    sessionKey?: string;
    [key: string]: unknown;
  }

  export interface AnyAgentTool {
    name: string;
    label?: string;
    description: string;
    parameters: unknown;
    execute: (toolCallId: string, params: Record<string, unknown>, signal?: AbortSignal) => Promise<{
      content: Array<{ type: "text"; text: string }>;
      details?: unknown;
    }>;
  }

  export interface OpenClawPluginCommandDefinition {
    name: string;
    description: string;
    acceptsArgs?: boolean;
    requireAuth?: boolean;
    requiredScopes?: readonly string[];
    agentPromptGuidance?: string | readonly string[];
    handler: (ctx: import("openclaw/plugin-sdk/channel-core").PluginCommandContext) => Promise<ReplyPayload> | ReplyPayload;
  }
}

declare module "openclaw/plugin-sdk/channel-contract" {
  export interface ChannelLogSink {
    info: (msg: string) => void;
    warn: (msg: string) => void;
    error: (msg: string) => void;
    debug?: (msg: string) => void;
  }

  export interface ChannelAccountSnapshot {
    accountId: string;
    enabled?: boolean;
    configured?: boolean;
    running?: boolean;
    connected?: boolean;
    lastError?: string | null;
    [key: string]: unknown;
  }

  export interface ChannelGatewayContext<TAccount = unknown> {
    cfg: import("openclaw/plugin-sdk/channel-core").OpenClawConfig;
    accountId: string;
    account: TAccount;
    runtime: import("openclaw/plugin-sdk/channel-core").PluginRuntime;
    abortSignal: AbortSignal;
    log?: ChannelLogSink;
    getStatus: () => ChannelAccountSnapshot;
    setStatus: (next: ChannelAccountSnapshot) => void;
  }

  export interface ChannelOutboundContext {
    cfg: import("openclaw/plugin-sdk/channel-core").OpenClawConfig;
    to: string;
    text: string;
    accountId?: string;
    sessionKey?: string;
    [key: string]: unknown;
  }
}

declare module "openclaw/plugin-sdk/channel-inbound" {
  export interface ChannelInboundTurnPlan {
    cfg: import("openclaw/plugin-sdk/channel-core").OpenClawConfig;
    channel: string;
    accountId: string;
    messageId: string;
    route: {
      agentId: string;
      dmScope?: string;
      sessionKey: string;
    };
    ctxPayload: unknown;
    delivery: {
      deliver: (payload: import("openclaw/plugin-sdk/core").ReplyPayload) => Promise<void | { visibleReplySent: boolean; messageIds?: string[] }>;
    };
    afterRecord?: () => void;
    record?: {
      onRecordError?: (err: unknown) => void;
    };
    botLoopProtection?: {
      scopeId: string;
      conversationId: string;
      senderId: string;
      receiverId: string;
      eventId: string;
      config?: unknown;
      defaultsConfig?: unknown;
      defaultEnabled?: boolean;
    };
  }
}

declare module "openclaw/plugin-sdk/channel-core" {
  export type OpenClawConfig = Record<string, unknown>;

  export interface PluginCommandContext {
    args?: string;
    channel?: string;
    channelId?: string;
    accountId?: string;
    senderId?: string;
    from?: string;
    to?: string;
    config?: OpenClawConfig;
    sessionKey?: string;
    assertOwnerCurrent?: () => void;
    [key: string]: unknown;
  }

  export interface PluginRuntime {
    state: {
      resolveStateDir: (env?: Record<string, string | undefined>) => string;
    };
    channel: {
      inbound: {
        run: <TRaw = unknown>(opts: {
          channel: string;
          accountId: string;
          raw: TRaw;
          adapter: {
            ingest: (raw: TRaw) => {
              id: string;
              timestamp: number;
              rawText: string;
              textForAgent: string;
              textForCommands: string;
            };
            resolveTurn: (input: {
              id: string;
              timestamp: number;
              rawText: string;
              textForAgent: string;
              textForCommands: string;
            }) => import("openclaw/plugin-sdk/channel-inbound").ChannelInboundTurnPlan | Promise<import("openclaw/plugin-sdk/channel-inbound").ChannelInboundTurnPlan>;
          };
        }) => Promise<
          | { dispatched: true }
          | { dispatched: false; admission: { kind: string; reason?: string } }
        >;
        buildContext: (input: Record<string, unknown>) => unknown;
      };
      routing: {
        resolveAgentRoute: (input: {
          cfg: OpenClawConfig;
          channel: string;
          accountId?: string;
          peer?: { kind: string; id: string };
          dmScope?: string;
        }) => {
          agentId: string;
          accountId: string;
          dmScope?: string;
          sessionKey: string;
          mainSessionKey: string;
          matchedBy?: string;
        };
      };
    };
    system: {
      captureSessionEventTarget: (agentId: string, sessionKey: string) => Promise<Record<string, unknown>>;
      enqueueSessionEvent: (
        text: string,
        opts: {
          sessionKey: string;
          contextKey?: string;
          target?: Record<string, unknown>;
          expectedTarget?: Record<string, unknown>;
          deliveryContext?: {
            mode?: string;
            channel?: string;
            to?: string;
            accountId?: string;
            [key: string]: unknown;
          };
          [key: string]: unknown;
        },
      ) => {
        accepted: Promise<{ ok: true } | { ok: false; error?: unknown }>;
        settled: Promise<{
          status?: string;
          executionStarted?: boolean;
          error?: string;
        } | undefined>;
      };
      enqueueSystemEvent: (text: string, opts: { agentId?: string; sessionKey: string; contextKey?: string; replace?: boolean; [key: string]: unknown }) => boolean;
      runCommandWithTimeout: (
        argv: string[],
        opts: {
          timeoutMs?: number;
          input?: string;
          env?: Record<string, string | undefined>;
          baseEnv?: Record<string, string | undefined>;
          cwd?: string;
          [key: string]: unknown;
        },
      ) => Promise<{
        code: number | null;
        stdout: string;
        stderr: string;
        timedOut?: boolean;
        termination?: string;
        outputLimitExceeded?: boolean;
        stdoutTruncatedBytes?: number;
      }>;
    };
    config: {
      current: () => OpenClawConfig;
      mutateConfigFile?: (opts: {
        afterWrite?: { mode: string };
        mutate: (draft: OpenClawConfig) => void;
      }) => Promise<Record<string, unknown>>;
    };
    agent: {
      session: {
        getSessionEntryAsync?: (input: {
          agentId: string;
          sessionKey: string;
          readConsistency?: string;
        }) => Promise<Record<string, unknown> | null | undefined>;
      };
    };
  }

  export interface OpenClawPluginApi {
    runtime: PluginRuntime;
    registerTool: (
      tool:
        | import("openclaw/plugin-sdk/core").AnyAgentTool
        | ((ctx: import("openclaw/plugin-sdk/core").OpenClawPluginToolContext) => import("openclaw/plugin-sdk/core").AnyAgentTool | null | undefined),
      opts?: { names?: string[]; name?: string; optional?: boolean },
    ) => void;
    registerCommand: (cmd: import("openclaw/plugin-sdk/core").OpenClawPluginCommandDefinition) => void;
    on?: (event: string, handler: (...args: unknown[]) => unknown, opts?: Record<string, unknown>) => void;
    registerHook?: (event: string, handler: (...args: unknown[]) => unknown, opts?: Record<string, unknown>) => void;
    [key: string]: unknown;
  }

  export interface ChannelPlugin<TAccount = unknown> {
    id: string;
    meta: {
      id: string;
      label: string;
      selectionLabel?: string;
      docsPath?: string;
      docsLabel?: string;
      blurb?: string;
      markdownCapable?: boolean;
    };
    capabilities: { chatTypes: string[]; media?: boolean };
    reload?: { configPrefixes: string[] };
    config: {
      listAccountIds: (cfg: OpenClawConfig) => string[];
      defaultAccountId?: (cfg: OpenClawConfig) => string;
      resolveAccount: (cfg: OpenClawConfig, accountId?: string | null) => TAccount;
      inspectAccount?: (cfg: OpenClawConfig, accountId?: string | null) => Record<string, unknown>;
      isEnabled?: (account: TAccount, cfg?: OpenClawConfig) => boolean;
      isConfigured?: (account: TAccount, cfg?: OpenClawConfig) => boolean;
      unconfiguredReason?: (account: TAccount, cfg?: OpenClawConfig) => string;
    };
    gateway: {
      startAccount: (ctx: import("openclaw/plugin-sdk/channel-contract").ChannelGatewayContext<TAccount>) => Promise<void>;
      stopAccount?: (ctx: import("openclaw/plugin-sdk/channel-contract").ChannelGatewayContext<TAccount>) => Promise<void>;
    };
    messaging?: {
      targetPrefixes?: string[];
      normalizeTarget?: (raw: string) => string | undefined;
      inferTargetChatType?: () => string;
      targetResolver?: { looksLikeId: (raw: string, normalized?: string) => boolean };
    };
    outbound?: {
      deliveryMode: string;
      textChunkLimit?: number;
      sendText: (ctx: import("openclaw/plugin-sdk/channel-contract").ChannelOutboundContext) => Promise<Record<string, unknown>>;
    };
    [key: string]: unknown;
  }

  export function defineChannelPluginEntry<TAccount = unknown>(entry: {
    id: string;
    name: string;
    description: string;
    plugin: ChannelPlugin<TAccount>;
    setRuntime?: (runtime: PluginRuntime) => void;
    registerFull?: (api: OpenClawPluginApi) => void;
  }): unknown;
}
