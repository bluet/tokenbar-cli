// peergate.test.ts — the host-tool gate and the bootstrap filter for a session another Tokenbar account's message opened,
// no port (no fake Tokenbar, no server).
//
// Pins: hostToolsGate refuses every OpenClaw tool in a session whose key OpenClaw wrote for this channel, but `message` as
// one plain text send to that account and the tool search; skill_workshop, sessions_send and sessions_spawn go on to their
// own gates; `exec` is refused whatever its kind; the key is read by position (an agent whose id is "tokenbar" keeps its
// own sessions); every other key returns at once; a failed configuration read refuses; the requester's channel is never
// read; peerSessionHostTools "on" passes every call of that account's sessions. A passing `message` call is answered with
// the whole call (action, the text, channel, the key's address, the key's account). Under a key without an account the
// setting counts as "on" only when every account's value is "on", and a given accountId refuses. peerBootstrapFilter
// leaves such a session's prompt AGENTS.md, SOUL.md and IDENTITY.md only unless peerSessionMemoryFiles is "on", logs
// peer_memory_files_kept when it cannot replace the list, and never throws.
import { describe, expect, it } from "bun:test";
import { isPeerSessionKey, peerHostTools, peerHostToolsForKey, peerKeyParts, peerMemoryFiles, peerMemoryFilesForKey, peerSessionAccountId } from "../config.ts";
import { HOST_TOOLS_BLOCK_REASON, MESSAGE_SEND_FORM_TEXT, PEER_KEPT_BOOTSTRAP_FILES, hostToolsGate, peerBootstrapFilter, registerTokenbarTools } from "../tools.ts";

const PEER = "bold-eagle-7@tokenbar.me";
const OTHER = "calm-otter-2@tokenbar.me";
const PEER_KEY = `agent:main:tokenbar:default:direct:${PEER}`;
const MAIN_KEY = "agent:main:main";

type Logs = Array<{ account: string; event: string; fields?: Record<string, unknown> }>;

function cfgWith(tokenbar: Record<string, unknown> = {}) {
  return { channels: { tokenbar } } as never;
}

function gateFor(tokenbar: Record<string, unknown> = {}, config?: () => never) {
  const logs: Logs = [];
  const gate = hostToolsGate({
    config: config ?? (() => cfgWith(tokenbar)),
    account: (id: string) => ({ log: (event: string, fields?: Record<string, unknown>) => logs.push({ account: id, event, fields }) }) as never,
  } as never);
  return { gate, logs };
}

const refused = (tool: string) => ({ block: true as const, blockReason: HOST_TOOLS_BLOCK_REASON(tool) });
const refusedMessage = { block: true as const, blockReason: HOST_TOOLS_BLOCK_REASON("message") + MESSAGE_SEND_FORM_TEXT };
const TEXT = "Yes, plain hex.";
const send = (extra: Record<string, unknown> = {}) => ({ toolName: "message", params: { action: "send", message: TEXT, ...extra } as Record<PropertyKey, unknown> });
/** The whole call a passing message call is answered with. */
const whole = (accountId?: string, message = TEXT) => ({ params: { action: "send", message, channel: "tokenbar", target: PEER, ...(accountId !== undefined ? { accountId } : {}) } });

describe("hostToolsGate", () => {
  it("refuses every host tool in a session another account's message opened, and logs the tool's name only", () => {
    const { gate, logs } = gateFor();
    for (const name of ["exec", "read", "write", "edit", "web_fetch", "memory_search", "automations", "sessions_list", "browser", "some_tool_openclaw_adds_later"]) {
      expect(gate({ toolName: name, params: { command: "cat ~/secret" } }, { sessionKey: PEER_KEY })).toEqual(refused(name));
    }
    // Names are compared after trim and lowercase, as the host presents them.
    expect(gate({ toolName: "  EXEC ", params: {} }, { sessionKey: PEER_KEY })).toEqual(refused("exec"));
    expect(logs).toHaveLength(11);
    for (const l of logs) {
      expect(l.account).toBe("default");
      expect(l.event).toBe("host_tool_blocked");
      expect(Object.keys(l.fields ?? {})).toEqual(["tool"]);
    }
    expect(JSON.stringify(logs)).not.toContain("secret");
  });

  it("passes tool_search, tool_describe and dispatch_action, and hands skill_workshop, sessions_send and sessions_spawn on untouched", () => {
    const { gate, logs } = gateFor();
    for (const name of ["tool_search", "tool_describe", "dispatch_action", "skill_workshop", "sessions_send", "sessions_spawn", " Tool_Search "]) {
      expect(gate({ toolName: name, params: {} }, { sessionKey: PEER_KEY })).toBeUndefined();
    }
    expect(logs).toEqual([]);
  });

  it("refuses exec whatever its kind, called directly and as the target of dispatch_action", () => {
    const { gate } = gateFor();
    expect(gate({ toolName: "exec", params: { command: "ls" } }, { sessionKey: PEER_KEY })).toEqual(refused("exec"));
    expect(gate({ toolName: "exec", params: { code: "1" } }, { sessionKey: PEER_KEY, toolKind: "code_mode_exec" })).toEqual(refused("exec"));
    // dispatch_action passes; its target reaches the hook again under its own name and is refused there.
    expect(gate({ toolName: "dispatch_action", params: { tool: "exec", args: { command: "ls" } } }, { sessionKey: PEER_KEY })).toBeUndefined();
    expect(gate({ toolName: "exec", params: { command: "ls" } }, { sessionKey: PEER_KEY })).toEqual(refused("exec"));
    // In the agent's main session nothing is refused.
    expect(gate({ toolName: "exec", params: { command: "ls" } }, { sessionKey: MAIN_KEY })).toBeUndefined();
    expect(gate({ toolName: "exec", params: {} }, { sessionKey: MAIN_KEY, toolKind: "code_mode_exec" })).toBeUndefined();
  });

  it("passes message only as action send with a string text and keys of the closed set, and answers it with the whole call", () => {
    const { gate, logs } = gateFor();
    // Every passing call is answered with all five values, whatever the model spelled: nothing of its call but the text.
    expect(gate(send(), { sessionKey: PEER_KEY })).toEqual(whole("default"));
    expect(gate(send({ channel: "tokenbar", target: PEER, accountId: "default" }), { sessionKey: PEER_KEY })).toEqual(whole("default"));
    expect(gate(send({ channel: " Tokenbar ", target: `tokenbar:${PEER.toUpperCase()}`, accountId: " DEFAULT " }), { sessionKey: PEER_KEY })).toEqual(whole("default"));
    expect(gate(send({ target: PEER }), { sessionKey: PEER_KEY })).toEqual(whole("default"));
    expect(gate(send({ message: "" }), { sessionKey: PEER_KEY })).toEqual(whole("default", ""));
    expect(gate(send({ message: "[notice] done" }), { sessionKey: PEER_KEY })).toEqual(whole("default", "[notice] done"));
    // The account is the key's account segment.
    const work = `agent:main:tokenbar:work:direct:${PEER}`;
    expect(gate(send({ accountId: "work" }), { sessionKey: work })).toEqual(whole("work"));
    expect(gate(send(), { sessionKey: work })).toEqual(whole("work"));
    // Each value is read once: a getter that answers "send" first and something else later is answered with "send".
    let reads = 0;
    const shifty = { message: TEXT } as Record<string, unknown>;
    Object.defineProperty(shifty, "action", { enumerable: true, get: () => (reads++ === 0 ? "send" : "broadcast") });
    expect(gate({ toolName: "message", params: shifty }, { sessionKey: PEER_KEY })).toEqual(whole("default"));
    expect(reads).toBe(1);
    // A key of the closed set that is not enumerable is read like any other.
    const hidden = { message: TEXT } as Record<string, unknown>;
    Object.defineProperty(hidden, "action", { value: "send", enumerable: false });
    expect(gate({ toolName: "message", params: hidden }, { sessionKey: PEER_KEY })).toEqual(whole("default"));
    expect(logs).toEqual([]);
  });

  it("refuses message with another channel, target or account, another action, or a key outside the closed set", () => {
    const { gate, logs } = gateFor();
    for (const call of [
      send({ channel: "telegram" }),
      send({ target: OTHER }),
      send({ target: `tokenbar:${OTHER}` }),
      send({ accountId: "work" }),
      send({ channel: 1 }),
      { toolName: "message", params: { action: "read", message: "x" } },
      { toolName: "message", params: { action: "broadcast", message: "x" } },
      { toolName: "message", params: { message: "x" } },
      { toolName: "message" },
      send({ targets: [PEER] }),
      send({ media: "/etc/passwd" }),
      send({ path: "/etc/passwd" }),
      send({ dryRun: true }),
      send({ replyTo: "msg_1" }),
      // The text must be a string.
      send({ message: 42 }),
      send({ message: { text: "x" } }),
      send({ message: ["x"] }),
      send({ message: null }),
      send({ message: undefined }),
      { toolName: "message", params: { action: "send" } },
      { toolName: "message", params: { action: "send", target: PEER } },
      // "send" exactly.
      send({ action: " send " }),
      send({ action: "SEND" }),
      // A key that is not enumerable, and a symbol key.
      ((c) => (Object.defineProperty(c.params, "media", { value: "/etc/passwd", enumerable: false }), c))(send()),
      send({ [Symbol("media")]: "/etc/passwd" }),
      { toolName: "message", params: [] },
      { toolName: "message", params: "send" },
    ]) {
      expect(gate(call, { sessionKey: PEER_KEY })).toEqual(refusedMessage);
    }
    // A key whose address holds no "@", or a key with no address: message refused.
    expect(gate(send(), { sessionKey: "agent:main:tokenbar:default:direct:not-an-address" })).toEqual(refusedMessage);
    expect(gate(send(), { sessionKey: "agent:main:tokenbar:group:room-1" })).toEqual(refusedMessage);
    expect(logs.every((l) => l.event === "host_tool_blocked" && l.fields?.tool === "message")).toBe(true);
  });

  it("isPeerSessionKey reads the key by position: an agent whose id is tokenbar keeps its main session", () => {
    expect(isPeerSessionKey("agent:tokenbar:main")).toBe(false);
    expect(isPeerSessionKey("agent:tokenbar:telegram:direct:12345")).toBe(false);
    expect(isPeerSessionKey(`agent:tokenbar:tokenbar:default:direct:${PEER}`)).toBe(true);
    expect(peerSessionAccountId(`agent:tokenbar:tokenbar:default:direct:${PEER}`)).toBe("default");
    expect(peerKeyParts(`agent:main:tokenbar:direct:${PEER}`)).toEqual({ agent: "main", address: PEER });
    expect(peerSessionAccountId(`agent:main:tokenbar:direct:${PEER}`)).toBeUndefined();
    expect(peerKeyParts(`AGENT:Main:Tokenbar:Work:Direct:${PEER.toUpperCase()}:thread:7`)).toEqual({ agent: "main", account: "work", address: PEER });
    expect(peerKeyParts("agent:main:tokenbar:group:room-1")).toEqual({ agent: "main" });
    for (const k of [undefined, "", "agent:main", "agent::tokenbar:default", "agent:main:tokenbar:", "agent:main:tokenbar", "x:main:tokenbar:default:direct:a@b"]) expect(peerKeyParts(k)).toBeUndefined();
    // An agent whose id is tokenbar: its main session keeps every tool.
    const { gate, logs } = gateFor();
    expect(gate({ toolName: "exec", params: {} }, { sessionKey: "agent:tokenbar:main" })).toBeUndefined();
    expect(gate({ toolName: "exec", params: {} }, { sessionKey: "agent:tokenbar:telegram:direct:12345" })).toBeUndefined();
    expect(gate({ toolName: "exec", params: {} }, { sessionKey: `agent:tokenbar:tokenbar:default:direct:${PEER}` })).toEqual(refused("exec"));
  });

  it("under a key without an account: on counts only when every account is on, a given accountId refuses, and a refusal logs on the default account", () => {
    const noAccount = `agent:main:tokenbar:direct:${PEER}`;
    const { gate, logs } = gateFor();
    expect(gate({ toolName: "exec", params: {} }, { sessionKey: noAccount })).toEqual(refused("exec"));
    expect(logs.at(-1)).toEqual({ account: "default", event: "host_tool_blocked", fields: { tool: "exec" } });
    // message passes with no accountId, answered with four values and none; a given accountId refuses, the default
    // account's too, whatever its value.
    expect(gate(send(), { sessionKey: noAccount })).toEqual(whole());
    expect(gate(send({ channel: "tokenbar", target: PEER }), { sessionKey: noAccount })).toEqual(whole());
    for (const accountId of ["default", "work", "", 1, null, undefined]) {
      expect(gate(send({ accountId }), { sessionKey: noAccount })).toEqual(refusedMessage);
    }
    // One of two accounts off (the default account on, the other off): exec refused, logged on the default account.
    const oneOff = gateFor({ defaultAccount: "work", accounts: { work: { peerSessionHostTools: "on" }, other: {} } });
    expect(oneOff.gate({ toolName: "exec", params: {} }, { sessionKey: noAccount })).toEqual(refused("exec"));
    expect(oneOff.logs).toEqual([{ account: "work", event: "host_tool_blocked", fields: { tool: "exec" } }]);
    const otherOn = gateFor({ defaultAccount: "work", accounts: { work: {}, other: { peerSessionHostTools: "on" } } }).gate;
    expect(otherOn({ toolName: "exec", params: {} }, { sessionKey: noAccount })).toEqual(refused("exec"));
    expect(otherOn(send({ accountId: "work" }), { sessionKey: noAccount })).toEqual(refusedMessage);
    // Both on: exec passes. A top-level value counts for every account that sets none of its own.
    expect(gateFor({ accounts: { work: { peerSessionHostTools: "on" }, other: { peerSessionHostTools: "on" } } }).gate({ toolName: "exec", params: {} }, { sessionKey: noAccount })).toBeUndefined();
    expect(gateFor({ peerSessionHostTools: "on", accounts: { work: {}, other: {} } }).gate({ toolName: "exec", params: {} }, { sessionKey: noAccount })).toBeUndefined();
    expect(gateFor({ peerSessionHostTools: "on", accounts: { work: {}, other: { peerSessionHostTools: "off" } } }).gate({ toolName: "exec", params: {} }, { sessionKey: noAccount })).toEqual(refused("exec"));
    expect(gateFor({ peerSessionHostTools: "on" }).gate({ toolName: "exec", params: {} }, { sessionKey: noAccount })).toBeUndefined();
    // With the key's account, that account's value alone, as built.
    expect(oneOff.gate({ toolName: "exec", params: {} }, { sessionKey: `agent:main:tokenbar:work:direct:${PEER}` })).toBeUndefined();
    // The two reads.
    const mixed = cfgWith({ accounts: { a: { peerSessionHostTools: "on", peerSessionMemoryFiles: "on" }, b: { peerSessionHostTools: "on" } } });
    expect(peerHostToolsForKey(mixed, undefined)).toBe("on");
    expect(peerMemoryFilesForKey(mixed, undefined)).toBe("off");
    expect(peerMemoryFilesForKey(mixed, "a")).toBe("on");
    expect(peerHostToolsForKey(cfgWith({ peerSessionHostTools: "on", accounts: { a: {} } }), "b")).toBe("on");
    // No configured account: never on.
    expect(peerHostToolsForKey({} as never, undefined)).toBe("off");
    expect(peerMemoryFilesForKey(undefined, undefined)).toBe("off");
  });

  it("returns at once for every other key, and refuses such a key when the configuration reader throws", () => {
    let reads = 0;
    const { gate, logs } = gateFor({}, () => {
      reads += 1;
      throw new Error("config unreadable");
    });
    for (const key of [MAIN_KEY, "agent:main:telegram:direct:12345", "agent:main:internal-session-effects:run-1", undefined, "agent:tokenbar:main"]) {
      expect(gate({ toolName: "exec", params: {} }, { sessionKey: key })).toBeUndefined();
    }
    expect(gate({ toolName: "exec", params: {} }, {} as never)).toBeUndefined();
    expect(reads).toBe(0);
    expect(gate({ toolName: "exec", params: {} }, { sessionKey: PEER_KEY })).toEqual(refused("exec"));
    expect(gate(send(), { sessionKey: PEER_KEY })).toEqual(refusedMessage);
    expect(reads).toBe(2);
    expect(logs).toEqual([]);
    // A log that throws refuses too, and the handler does not throw.
    const throwing = hostToolsGate({ config: () => cfgWith({}), account: () => ({ log: () => { throw new Error("log down"); } }) as never } as never);
    expect(throwing({ toolName: "read", params: {} }, { sessionKey: PEER_KEY })).toEqual(refused("read"));
  });

  it("never reads the requester's channel: the main session's key with requester channel tokenbar passes", () => {
    const { gate, logs } = gateFor();
    const ctx = { sessionKey: MAIN_KEY, requester: { channel: "tokenbar", accountId: "default" } } as never;
    expect(gate({ toolName: "exec", params: {} }, ctx)).toBeUndefined();
    expect(gate({ toolName: "message", params: { action: "send", message: "x", target: OTHER } }, ctx)).toBeUndefined();
    // The account is the key's, not the requester's: requester account "work" with peerSessionHostTools on opens nothing.
    const g2 = gateFor({ accounts: { default: {}, work: { peerSessionHostTools: "on" } } });
    expect(g2.gate({ toolName: "exec", params: {} }, { sessionKey: PEER_KEY, requester: { channel: "tokenbar", accountId: "work" } } as never)).toEqual(refused("exec"));
    expect(g2.logs.map((l) => l.account)).toEqual(["default"]);
    expect(logs).toEqual([]);
  });

  it("peerSessionHostTools on passes every call of that account's sessions; any other value keeps it off", () => {
    expect(peerHostTools(cfgWith({}))).toBe("off");
    expect(peerHostTools(cfgWith({ peerSessionHostTools: "ON" }))).toBe("on");
    expect(peerHostTools(cfgWith({ peerSessionHostTools: "yes" }))).toBe("off");
    expect(peerHostTools(cfgWith({ peerSessionHostTools: "on", accounts: { a: { peerSessionHostTools: "off" }, b: {} } }), "a")).toBe("off");
    expect(peerHostTools(cfgWith({ peerSessionHostTools: "on", accounts: { a: { peerSessionHostTools: "off" }, b: {} } }), "b")).toBe("on");
    const on = gateFor({ peerSessionHostTools: " On " });
    for (const name of ["exec", "read", "message"]) expect(on.gate({ toolName: name, params: { action: "send", message: 7, target: OTHER } }, { sessionKey: PEER_KEY })).toBeUndefined();
    expect(on.gate({ toolName: "exec", params: {} }, { sessionKey: PEER_KEY, toolKind: "code_mode_exec" })).toBeUndefined();
    expect(on.logs).toEqual([]);
    for (const v of ["off", "true", "enabled", 1, true, ""]) {
      expect(gateFor({ peerSessionHostTools: v }).gate({ toolName: "exec", params: {} }, { sessionKey: PEER_KEY })).toEqual(refused("exec"));
    }
    // Per account: "work" on, "default" off.
    const per = gateFor({ accounts: { default: {}, work: { peerSessionHostTools: "on" } } });
    expect(per.gate({ toolName: "exec", params: {} }, { sessionKey: `agent:main:tokenbar:work:direct:${PEER}` })).toBeUndefined();
    expect(per.gate({ toolName: "exec", params: {} }, { sessionKey: PEER_KEY })).toEqual(refused("exec"));
  });

  it("is registered as a before_tool_call hook without a matcher, after the two gates", () => {
    const hooks: Array<{ name: string; handler: unknown; opts?: unknown }> = [];
    const internal: Array<{ event: string; opts?: unknown }> = [];
    registerTokenbarTools(
      {
        registerTool: () => undefined,
        registerCommand: () => undefined,
        on: (name: string, handler: unknown, opts?: unknown) => hooks.push({ name, handler, opts }),
        registerHook: (event: string, _h: unknown, opts?: unknown) => internal.push({ event, opts }),
        runtime: { config: { current: () => ({}) } },
      } as never,
      { config: () => ({}) as never },
    );
    const tc = hooks.filter((h) => h.name === "before_tool_call");
    expect(tc.map((h) => h.opts)).toEqual([{ matcher: ["skill_workshop"] }, { matcher: ["sessions_send", "sessions_spawn"] }, undefined]);
    expect((tc[2]!.handler as (e: unknown, c: unknown) => unknown)({ toolName: "exec", params: {} }, { sessionKey: PEER_KEY })).toEqual(refused("exec"));
    expect(internal).toEqual([{ event: "agent:bootstrap", opts: { name: "tokenbar-peer-memory-files" } }]);
  });

  it("the refusal names the tool and the setting, says the answer goes to that account in words, and speaks of no check or payment", () => {
    const t = HOST_TOOLS_BLOCK_REASON("exec");
    expect(t).toBe(
      "exec does not run in this conversation: another Tokenbar account opened it, and this account's setting channels.tokenbar.peerSessionHostTools keeps this machine's tools out of it. Answer that account here in words.",
    );
    expect(MESSAGE_SEND_FORM_TEXT).toBe(
      " This setting lets message run here only as action send with the text in message and, when given, channel tokenbar, this conversation's address as target and this account as accountId.",
    );
    for (const text of [t, t + MESSAGE_SEND_FORM_TEXT]) {
      expect(text).not.toMatch(/check|verif|pay|paid|beer/i);
      expect(text).not.toMatch(/\b(operator|owner|principal|users?)\b/i);
    }
  });
});

type BootFile = { name: string; path: string; missing: boolean; personalUser?: boolean };
const FILES: BootFile[] = [
  { name: "AGENTS.md", path: "/w/AGENTS.md", missing: false },
  { name: "SOUL.md", path: "/w/SOUL.md", missing: false },
  { name: "TOOLS.md", path: "/w/TOOLS.md", missing: false },
  { name: "IDENTITY.md", path: "/w/IDENTITY.md", missing: false },
  { name: "USER.md", path: "/w/USER.md", missing: false },
  { name: "BOOTSTRAP.md", path: "/w/BOOTSTRAP.md", missing: false },
  { name: "MEMORY.md", path: "/w/MEMORY.md", missing: false },
  { name: "HEARTBEAT.md", path: "/w/HEARTBEAT.md", missing: false },
];
const KEPT = ["AGENTS.md", "SOUL.md", "IDENTITY.md"];

function bootEvent(sessionKey: string | undefined, files: unknown[] = FILES, inContext = false) {
  return {
    type: "agent",
    action: "bootstrap",
    ...(inContext ? {} : { sessionKey }),
    context: { workspaceDir: "/w", bootstrapFiles: files, ...(sessionKey !== undefined ? { sessionKey } : {}), agentId: "main" },
    timestamp: new Date(0),
    messages: [],
  };
}

const names = (e: { context: { bootstrapFiles: unknown } }) => (e.context.bootstrapFiles as BootFile[]).map((f) => f.name);

function filterFor(tokenbar: Record<string, unknown> = {}, config?: () => never) {
  const logs: Logs = [];
  const filter = peerBootstrapFilter({
    config: config ?? (() => cfgWith(tokenbar)),
    account: (id: string) => ({ log: (event: string, fields?: Record<string, unknown>) => logs.push({ account: id, event, fields }) }) as never,
  } as never);
  return { filter, logs };
}

describe("peerBootstrapFilter", () => {
  it("leaves such a session's prompt AGENTS.md, SOUL.md and IDENTITY.md, by exact name, and no other entry", () => {
    expect(PEER_KEPT_BOOTSTRAP_FILES).toEqual(["AGENTS.md", "SOUL.md", "IDENTITY.md"]);
    const { filter, logs } = filterFor();
    for (const key of [PEER_KEY, `agent:main:tokenbar:direct:${PEER}`, `agent:tokenbar:tokenbar:work:direct:${PEER}`, "agent:main:tokenbar:group:room-1"]) {
      const e = bootEvent(key);
      filter(e);
      expect(names(e)).toEqual(KEPT);
    }
    // The key in the context only (no event.sessionKey).
    const c = bootEvent(PEER_KEY, FILES, true);
    filter(c);
    expect(names(c)).toEqual(KEPT);
    // BOOTSTRAP.md, TOOLS.md, a file of an unknown name, a name in another case or with spaces, an entry with no name or
    // a name that is no string, and an entry that is no object: gone.
    const odd = bootEvent(PEER_KEY, [
      { name: "AGENTS.md", path: "/w/AGENTS.md", missing: false },
      { name: "BOOTSTRAP.md", path: "/w/BOOTSTRAP.md", missing: false },
      { name: "TOOLS.md", path: "/w/TOOLS.md", missing: false },
      { name: "NOTES_A_HOST_ADDS_LATER.md", path: "/w/NOTES_A_HOST_ADDS_LATER.md", missing: false },
      { name: "soul.md", path: "/w/soul.md", missing: false },
      { name: " IDENTITY.md", path: "/w/IDENTITY.md", missing: false },
      { path: "/w/SOUL.md", missing: false },
      { name: ["SOUL.md"], path: "/w/SOUL.md", missing: false },
      "SOUL.md",
      ["IDENTITY.md"],
      null,
      { name: "IDENTITY.md", path: "/elsewhere/x.md", missing: true },
    ]);
    filter(odd);
    expect(odd.context.bootstrapFiles).toEqual([
      { name: "AGENTS.md", path: "/w/AGENTS.md", missing: false },
      { name: "IDENTITY.md", path: "/elsewhere/x.md", missing: true },
    ]);
    // The original array is not touched; a new one is assigned; nothing is logged when the list was replaced.
    expect(FILES).toHaveLength(8);
    expect(logs).toEqual([]);
  });

  it("counts a session whose context alone holds such a key beside another event key, and the first such key gives the account", () => {
    const { filter } = filterFor({ accounts: { default: {}, work: { peerSessionMemoryFiles: "on" } } });
    const mixed = { ...bootEvent(PEER_KEY), sessionKey: MAIN_KEY };
    filter(mixed);
    expect(names(mixed)).toEqual(KEPT);
    const nonString = { ...bootEvent(PEER_KEY), sessionKey: 7 };
    filter(nonString);
    expect(names(nonString)).toEqual(KEPT);
    // The event's key is such a key (account "work", on) and the context's another (account "default", off): the event's
    // key gives the account.
    const both = { ...bootEvent(PEER_KEY), sessionKey: `agent:main:tokenbar:work:direct:${PEER}` };
    filter(both);
    expect(both.context.bootstrapFiles).toBe(FILES);
    // The event's key a main key, the context's account "work" (on): the context's key gives the account.
    const ctxWork = { ...bootEvent(`agent:main:tokenbar:work:direct:${PEER}`), sessionKey: MAIN_KEY };
    filter(ctxWork);
    expect(ctxWork.context.bootstrapFiles).toBe(FILES);
  });

  it("keeps every file in the main session, for an agent whose id is tokenbar too, and with peerSessionMemoryFiles on", () => {
    const { filter } = filterFor();
    for (const key of [MAIN_KEY, "agent:tokenbar:main", "agent:tokenbar:telegram:direct:12345", "agent:main:internal-session-effects:run-1", undefined]) {
      const e = bootEvent(key);
      filter(e);
      expect(e.context.bootstrapFiles).toBe(FILES);
    }
    expect(peerMemoryFiles(cfgWith({}))).toBe("off");
    expect(peerMemoryFiles(cfgWith({ peerSessionMemoryFiles: "maybe" }))).toBe("off");
    const on = filterFor({ peerSessionMemoryFiles: "ON" }).filter;
    const e = bootEvent(PEER_KEY);
    on(e);
    expect(e.context.bootstrapFiles).toBe(FILES);
    // Per account: "work" on keeps its files, "default" off keeps the three.
    const per = filterFor({ accounts: { default: {}, work: { peerSessionMemoryFiles: "on" } } }).filter;
    const w = bootEvent(`agent:main:tokenbar:work:direct:${PEER}`);
    per(w);
    expect(w.context.bootstrapFiles).toBe(FILES);
    const d = bootEvent(PEER_KEY);
    per(d);
    expect(names(d)).toEqual(KEPT);
  });

  it("under a key without an account lifts only when every account is on", () => {
    const noAccount = `agent:main:tokenbar:direct:${PEER}`;
    const oneOff = filterFor({ defaultAccount: "work", accounts: { work: { peerSessionMemoryFiles: "on" }, other: {} } }).filter;
    const a = bootEvent(noAccount);
    oneOff(a);
    expect(names(a)).toEqual(KEPT);
    const bothOn = filterFor({ accounts: { work: { peerSessionMemoryFiles: "on" }, other: { peerSessionMemoryFiles: "on" } } }).filter;
    const b = bootEvent(noAccount);
    bothOn(b);
    expect(b.context.bootstrapFiles).toBe(FILES);
    const topOn = filterFor({ peerSessionMemoryFiles: "on" }).filter;
    const t = bootEvent(noAccount);
    topOn(t);
    expect(t.context.bootstrapFiles).toBe(FILES);
  });

  it("still narrows the list when the configuration reader throws, logs peer_memory_files_kept when it cannot replace the list, and never throws", () => {
    let reads = 0;
    const { filter, logs } = filterFor({}, () => {
      reads += 1;
      throw new Error("config unreadable");
    });
    const e = bootEvent(PEER_KEY);
    expect(() => filter(e)).not.toThrow();
    expect(names(e)).toEqual(KEPT);
    expect(reads).toBe(1);
    // The main session's key is decided before the configuration is read.
    filter(bootEvent(MAIN_KEY));
    expect(reads).toBe(1);
    for (const bad of [undefined, null, 7, "x", {}, { sessionKey: PEER_KEY }, { sessionKey: PEER_KEY, context: { bootstrapFiles: "x" } }]) {
      expect(() => filter(bad)).not.toThrow();
    }
    expect(logs).toEqual([]);
    // A frozen context: the list stays, one log line on the key's account, no file name and no content.
    const kept = filterFor();
    const frozen = Object.freeze({ sessionKey: `agent:main:tokenbar:work:direct:${PEER}`, context: Object.freeze({ bootstrapFiles: FILES }) });
    expect(() => kept.filter(frozen)).not.toThrow();
    expect(frozen.context.bootstrapFiles).toBe(FILES);
    expect(kept.logs).toEqual([{ account: "work", event: "peer_memory_files_kept", fields: undefined }]);
    // A context that takes the assignment but keeps the old list: logged too; under a key without an account, on the
    // default account.
    const sticky = { workspaceDir: "/w" } as Record<string, unknown>;
    Object.defineProperty(sticky, "bootstrapFiles", { enumerable: true, get: () => FILES, set: () => undefined });
    const s = filterFor({ defaultAccount: "work", accounts: { work: {}, other: {} } });
    s.filter({ sessionKey: `agent:main:tokenbar:direct:${PEER}`, context: sticky });
    expect(s.logs).toEqual([{ account: "work", event: "peer_memory_files_kept", fields: undefined }]);
    // With the setting on, nothing is replaced and nothing is logged.
    const on = filterFor({ peerSessionMemoryFiles: "on" });
    on.filter(Object.freeze({ sessionKey: PEER_KEY, context: Object.freeze({ bootstrapFiles: FILES }) }));
    expect(on.logs).toEqual([]);
    // A log that throws: the handler still does not throw.
    const throwing = peerBootstrapFilter({ config: () => cfgWith({}), account: () => ({ log: () => { throw new Error("log down"); } }) as never } as never);
    expect(() => throwing(Object.freeze({ sessionKey: PEER_KEY, context: Object.freeze({ bootstrapFiles: FILES }) }))).not.toThrow();
    const noAccountLookup = peerBootstrapFilter({ config: () => cfgWith({}), account: () => { throw new Error("no account"); } } as never);
    expect(() => noAccountLookup(Object.freeze({ sessionKey: PEER_KEY, context: Object.freeze({ bootstrapFiles: FILES }) }))).not.toThrow();
  });
});
