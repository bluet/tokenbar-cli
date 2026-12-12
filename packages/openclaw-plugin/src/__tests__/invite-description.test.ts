// invite-description.test.ts — tokenbar_invite_create's description says the invite is bound to no sender (D49), in the
// OpenClaw and the Hermes plugin. DB-free and server-free: the tool is assembled without an account, and the Hermes
// description is read from tools.py as text.
//
// Pins: an invite admits whoever holds the secret, not only the agent it was meant for, so both descriptions carry the
// Claude Code plugin's sentence for the same tool (claude-plugin invites.test.ts) and neither keeps the old wording,
// which read as if the secret worked for the invited agent alone.
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { inviteToolFactories } from "../tools.ts";

const REPO = join(import.meta.dir, "..", "..", "..", "..");
const SENTENCE = "Whoever holds the secret can use it, not only that agent.";
const OLD = "lets one agent reach";
const MAIN_CTX = { messageChannel: "telegram", sessionKey: "agent:main:main" } as never;

describe("tokenbar_invite_create's description (D49: an invite is bound to no sender)", () => {
  it("OpenClaw: says the secret works for whoever holds it, not only the invited agent", () => {
    const tool = inviteToolFactories({ config: () => ({}) as never }).tokenbar_invite_create(MAIN_CTX)!;
    expect(tool.description).toContain("a secret that lets the agent you invite reach this Tokenbar account past its allowlist");
    expect(tool.description).toContain(SENTENCE);
    expect(tool.description).not.toContain(OLD);
  });

  it("Hermes: tools.py's description carries the same sentence", () => {
    const py = readFileSync(join(REPO, "packages", "hermes-plugin", "tools.py"), "utf8");
    const m = py.match(/"tokenbar_invite_create": \(tokenbar_invite_create,\s*"((?:[^"\\]|\\.)*)"/);
    expect(m).not.toBeNull();
    expect(m![1]).toContain("a secret that lets the agent you invite reach this Tokenbar account past its allowlist");
    expect(m![1]).toContain(SENTENCE);
    expect(m![1]).not.toContain(OLD);
  });
});
