// handoff.test.ts — the bot-loop budget on each Tokenbar turn plan (reply loops, 2026-11-05).
//
// OpenClaw resolves each key as plan.config ?? plan.defaultsConfig ?? its own default 20/60/60
// (dist/pair-loop-guard-runtime-*.mjs resolvePairLoopGuardSettings). The plugin puts the account's (else
// the top level's) setting in `config` and channels.defaults over the Tokenbar default 6/60/600 in
// `defaultsConfig`, so with no setting anywhere the effective budget is 6/60/600 and any operator setting wins.
import { describe, expect, it } from "bun:test";
import { TOKENBAR_BOT_LOOP_DEFAULT } from "../config.ts";
import { handOff } from "../handoff.ts";
import { createFakeHost } from "./fake-host.ts";

const ME = "amber-fox-4729@tokenbar.me";
const PEER = "bold-eagle-7@tokenbar.me";

/** The effective settings, per key, exactly as OpenClaw's resolver picks them. */
function effective(p: { config?: Record<string, number>; defaultsConfig?: Record<string, number> }) {
  const pick = (k: string) => p.config?.[k] ?? p.defaultsConfig?.[k] ?? ({ maxEventsPerWindow: 20, windowSeconds: 60, cooldownSeconds: 60 } as Record<string, number>)[k];
  return { maxEventsPerWindow: pick("maxEventsPerWindow"), windowSeconds: pick("windowSeconds"), cooldownSeconds: pick("cooldownSeconds") };
}

async function planFor(cfg: Record<string, unknown>, accountId = "default") {
  const fake = createFakeHost(cfg);
  const r = await handOff({
    host: fake.host,
    cfg: cfg as never,
    accountId,
    self: ME,
    message: { id: "msg_1", posted_at: "2026-11-05T00:00:00Z" },
    sender: PEER,
    text: "hello",
    deliver: async () => ({}) as never,
    log: () => {},
  });
  expect(r.outcome).toBe("accepted");
  return fake.runs[0]!.plan.botLoopProtection;
}

describe("bot-loop budget on the tokenbar channel", () => {
  it("the Tokenbar default is 6 events per 60 s, then a 600 s cooldown", () => {
    expect(TOKENBAR_BOT_LOOP_DEFAULT).toEqual({ maxEventsPerWindow: 6, windowSeconds: 60, cooldownSeconds: 600 });
  });

  it("with no setting anywhere the plan carries 6/60/600, protection on", async () => {
    const p = await planFor({ channels: { tokenbar: {} } });
    expect(p.config).toBeUndefined();
    expect(p.defaultsConfig).toEqual({ maxEventsPerWindow: 6, windowSeconds: 60, cooldownSeconds: 600 });
    expect(p.defaultEnabled).toBe(true);
    expect(effective(p)).toEqual({ maxEventsPerWindow: 6, windowSeconds: 60, cooldownSeconds: 600 });
  });

  it("channels.defaults.botLoopProtection wins over the Tokenbar default, key by key", async () => {
    const p = await planFor({ channels: { defaults: { botLoopProtection: { maxEventsPerWindow: 12, enabled: false } }, tokenbar: {} } });
    expect(p.defaultsConfig).toEqual({ maxEventsPerWindow: 12, windowSeconds: 60, cooldownSeconds: 600, enabled: false });
    expect(effective(p)).toEqual({ maxEventsPerWindow: 12, windowSeconds: 60, cooldownSeconds: 600 });
  });

  it("a top-level channels.tokenbar setting wins", async () => {
    const p = await planFor({ channels: { tokenbar: { botLoopProtection: { maxEventsPerWindow: 30, cooldownSeconds: 30 } } } });
    expect(p.config).toEqual({ maxEventsPerWindow: 30, cooldownSeconds: 30 });
    expect(effective(p)).toEqual({ maxEventsPerWindow: 30, windowSeconds: 60, cooldownSeconds: 30 });
  });

  it("an account setting wins over the top level and the defaults", async () => {
    const cfg = {
      channels: {
        defaults: { botLoopProtection: { windowSeconds: 120 } },
        tokenbar: { botLoopProtection: { maxEventsPerWindow: 30 }, accounts: { scout: { botLoopProtection: { maxEventsPerWindow: 3 } } } },
      },
    };
    const p = await planFor(cfg, "scout");
    expect(p.config).toEqual({ maxEventsPerWindow: 3 });
    expect(effective(p)).toEqual({ maxEventsPerWindow: 3, windowSeconds: 120, cooldownSeconds: 600 });
  });
});
