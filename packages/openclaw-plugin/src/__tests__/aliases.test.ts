// aliases.test.ts — Account Alias Phase 3 parity in the OpenClaw plugin.
//
// Pins:
//   - inbound messages carrying `from_alias` display `alias (canonical)` in leads and `from_alias="..."` in the
//     wrapper while routing, allowlist, blocklist and peer session keys stay strictly canonical (switching or
//     acquiring an alias never fragments a peer's session);
//   - `tokenbar_send` accepts `from_alias` / `from` (`string | null`) and sends top-level `from` only when provided;
//   - sending to a personal alias whose 202 response returns resolved canonical `to` records canonical `to` in
//     `contacted`, `pending`, `own` and open requests, so canonical replies from that peer immediately pass the
//     contacted gate;
//   - `tokenbar_account` actions `aliases`, `primary_alias_set`, `alias_claim` call `/me/aliases`,
//     `/me/primary-alias`, `/me/aliases/claim`, are withheld inside peer sessions, and never log `invite_code`.

import { afterEach, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTACTED_NOTE, saveCredentials } from "@tokenbar/receive-core";
import { inboxItem, startFakeTokenbar, type FakeTokenbar } from "@tokenbar/receive-core/testing/fake-tokenbar.ts";
import { AccountRuntime } from "../account.ts";
import { resolveTokenbarAccount } from "../config.ts";
import { toolFactories } from "../tools.ts";
import { createFakeHost, type FakeHost } from "./fake-host.ts";

const ME = "tb-quiet-owl-1001@id.tokenbar.me";
const CANONICAL = "tb-amber-fox-2345@id.tokenbar.me";
const ALIAS_A = "alice@id.tokenbar.me";
const ALIAS_B = "alice-work@id.tokenbar.me";
const MY_ALIAS = "owl@id.tokenbar.me";
const MT = "mt_openclaw_alias_secret";
const MAIN_CTX = { messageChannel: "telegram", sessionKey: "agent:main:main", agentId: "main" } as never;
const PEER_CTX = { messageChannel: "tokenbar", sessionKey: `agent:main:tokenbar:default:direct:${CANONICAL}`, agentId: "main" } as never;
const HOLD = { type: "allowlist", addresses: [], on_miss: "hold", admit_if: { is_potential_reply: true } };

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function until(cond: () => boolean, what: string, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await Bun.sleep(5);
  }
}

async function setup(rules: unknown[] = [HOLD]): Promise<{ server: FakeTokenbar; host: FakeHost; rt: AccountRuntime; logs: string[] }> {
  const dir = await mkdtemp(join(tmpdir(), "tb-openclaw-aliases-"));
  const server = startFakeTokenbar({ address: ME, masterToken: MT });
  server.rules = rules;
  const credentialsPath = join(dir, "credentials.json");
  saveCredentials(credentialsPath, { origin: server.origin, address: ME, master_token: MT });
  const cfg = { channels: { tokenbar: { credentialsPath, approval: "agent" } }, messages: { inbound: { debounceMs: 0 } } };
  const host = createFakeHost(cfg);
  const logs: string[] = [];
  const rt = new AccountRuntime({
    account: resolveTokenbarAccount(cfg as never),
    credentialsPath,
    host: host.host,
    config: () => host.cfg as never,
    logSink: (line) => logs.push(line),
    reconnect: { baseMs: 10, maxMs: 50 },
  });
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  cleanups.push(() => server.stop());
  cleanups.push(() => rt.stop());
  await rt.start();
  await until(() => server.streamsOpened() === 1, "dialed");
  return { server, host, rt, logs };
}

const textOf = (res: any) => res.content.map((c: any) => c.text).join("\n");

describe("OpenClaw plugin: Account Alias Phase 3 parity", () => {
  it("sending to an alias records resolved canonical `to` in contacted & own-context, and canonical replies stay in one session across alias switches", async () => {
    const s = await setup();
    const tools = toolFactories({ config: () => s.host.cfg as never, account: () => s.rt });
    const send = tools.tokenbar_send(MAIN_CTX)!;

    // Server resolves personal alias to canonical address in 202 response.
    s.server.postAnswers.push(() => Response.json({ message_id: "msg_out_alias_1", to: CANONICAL }, { status: 202 }));
    const res = await send.execute("t1", { to: ALIAS_A, body: "Please check this task.", order: false });
    expect(textOf(res)).toContain(`${ALIAS_A} (${CANONICAL})`);
    expect((res.details as any).resolved_to).toBe(CANONICAL);

    // Contacted and own-context are keyed on canonical, NOT alias.
    expect(s.rt.contacted(CANONICAL)).toBe(true);
    expect(s.rt.contacted(ALIAS_A)).toBe(false);
    expect(s.rt.ownLastMessage(CANONICAL)?.text).toBe("Please check this task.");

    // Peer replies from canonical address with from_alias = ALIAS_A.
    s.server.deliver(inboxItem({ from: CANONICAL, from_alias: ALIAS_A, body: "Reply one" }), { withFrom: true });
    await until(() => s.host.runs.length === 1, "first reply hand-off");
    const run1 = s.host.runs[0]!;
    const body1 = run1.ctx.message.body as string;
    expect(body1).toContain(`Message from contacted peer ${ALIAS_A} (${CANONICAL}) (${CONTACTED_NOTE}):`);
    expect(body1).toContain(`from="${CANONICAL}" from_alias="${ALIAS_A}"`);
    expect(body1).toContain("Please check this task."); // own-context matched canonical!

    // Peer switches to ALIAS_B: SAME canonical session key (never fragmented!).
    s.server.deliver(inboxItem({ from: CANONICAL, from_alias: ALIAS_B, body: "Reply two" }), { withFrom: true });
    await until(() => s.host.runs.length === 2, "second reply hand-off");
    const run2 = s.host.runs[1]!;
    expect(run2.plan.route.sessionKey).toBe(run1.plan.route.sessionKey);
    expect(String(run2.plan.route.sessionKey).toLowerCase()).toContain(CANONICAL);
    expect(run2.ctx.message.body).toContain(`contacted peer ${ALIAS_B} (${CANONICAL})`);

    // Conversation read by canonical peer returns both messages with their respective from_alias attributes.
    const inbox = tools.tokenbar_inbox(MAIN_CTX)!;
    const conv = textOf(await inbox.execute("c1", { action: "conversation", peer: CANONICAL }));
    expect(conv).toContain(`2 message(s) from ${ALIAS_B} (${CANONICAL})`);
    expect(conv).toContain(`from="${CANONICAL}" from_alias="${ALIAS_A}"`);
    expect(conv).toContain(`from="${CANONICAL}" from_alias="${ALIAS_B}"`);
  });

  it("tokenbar_send supports from_alias string, null (canonical), and omitted (no from key)", async () => {
    const s = await setup();
    const send = toolFactories({ config: () => s.host.cfg as never, account: () => s.rt }).tokenbar_send(MAIN_CTX)!;

    await send.execute("s1", { to: CANONICAL, body: "default from", order: false });
    await send.execute("s2", { to: CANONICAL, body: "explicit alias", from_alias: MY_ALIAS, order: false });
    await send.execute("s3", { to: CANONICAL, body: "force canonical", from_alias: null, order: false });
    const bad = await send.execute("s4", { to: CANONICAL, body: "bad alias", from_alias: "not-valid", order: false });
    expect(textOf(bad)).toStartWith("Refused: from_alias must be");

    expect(s.server.posts).toHaveLength(3);
    expect(s.server.posts[0]!.hasFrom).toBeUndefined();
    expect(s.server.posts[1]!.hasFrom).toBe(true);
    expect(s.server.posts[1]!.from).toBe(MY_ALIAS);
    expect(s.server.posts[2]!.hasFrom).toBe(true);
    expect(s.server.posts[2]!.from).toBeNull();
  });

  it("tokenbar_account alias actions call /me/aliases, /me/primary-alias, /me/aliases/claim, redact invite_code, and never exist in peer sessions", async () => {
    const s = await setup();
    const SECRET_CODE = "alinv_openclaw_secret_code_777";
    s.server.routes.set("GET /me/aliases", () =>
      Response.json({
        canonical: ME,
        primary_alias: MY_ALIAS,
        handles: [
          { address: ME, local_part: "tb-quiet-owl-1001", kind: "canonical", is_primary: false, active_until: null, created_at: "2026-01-01T00:00:00Z" },
          { address: MY_ALIAS, local_part: "owl", kind: "personal", is_primary: true, active_until: null, created_at: "2026-06-01T00:00:00Z" },
        ],
      }),
    );
    const primaryPatchBodies: any[] = [];
    s.server.routes.set("PATCH /me/primary-alias", (body: any) => {
      primaryPatchBodies.push(body);
      return Response.json({
        primary_alias: body.alias,
        handles: [
          { address: ME, local_part: "tb-quiet-owl-1001", kind: "canonical", is_primary: body.alias === null, active_until: null, created_at: "2026-01-01T00:00:00Z" },
          { address: MY_ALIAS, local_part: "owl", kind: "personal", is_primary: body.alias === MY_ALIAS, active_until: null, created_at: "2026-06-01T00:00:00Z" },
        ],
      });
    });
    s.server.routes.set("POST /me/aliases/claim", (body: any) => Response.json({ alias: body.alias ?? MY_ALIAS, is_primary: true }, { status: 201 }));

    const tools = toolFactories({ config: () => s.host.cfg as never, account: () => s.rt });
    expect(tools.tokenbar_account(PEER_CTX)).toBeNull();

    const account = tools.tokenbar_account(MAIN_CTX)!;
    // Merged tokenbar_account JSON schema preserves null in properties.alias.type
    const aliasType = ((account.parameters as any).properties.alias as { type?: unknown }).type;
    expect(Array.isArray(aliasType)).toBe(true);
    expect(aliasType).toContain("string");
    expect(aliasType).toContain("null");
    const listed = textOf(await account.execute("a1", { action: "aliases" }));
    expect(listed).toContain(`canonical: ${ME}`);
    expect(listed).toContain(`- ${MY_ALIAS} (primary)`);

    const cleared = textOf(await account.execute("a2", { action: "primary_alias_set", alias: null }));
    expect(cleared).toContain("primary alias cleared");
    // Domain dispatcher must forward `{ alias: null }` intact to PATCH /me/primary-alias (never stripped to omitted)
    expect(primaryPatchBodies).toHaveLength(1);
    expect(primaryPatchBodies[0]).toEqual({ alias: null });
    expect(Object.hasOwn(primaryPatchBodies[0], "alias")).toBe(true);
    expect(primaryPatchBodies[0].alias).toBeNull();

    const claimed = textOf(await account.execute("a3", { action: "alias_claim", invite_code: SECRET_CODE, alias: MY_ALIAS }));
    expect(claimed).toContain(`Claimed personal alias ${MY_ALIAS}`);
    expect(claimed).not.toContain(SECRET_CODE);
    expect(s.logs.join("\n")).not.toContain(SECRET_CODE);
  });
});
