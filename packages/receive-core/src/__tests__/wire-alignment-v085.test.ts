// v0.8.5 client wire alignment tests:
//   - validateInbound & admitPulled accept canonical `text` (falling back to `body`) and ISO 8601 `posted_at`
//   - parseHeldFacts accepts ISO 8601 `first_at`/`last_at` + unified GET /me/held `source` & `hold_ids`
//   - Older responses (`body`, `*_epoch`, no `source`/`hold_ids`) continue working without regressions.

import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseHeldFacts } from "../admission.ts";
import { TokenbarApi, type ApiResponse } from "../api.ts";
import { validateInbound } from "../envelope.ts";
import { groupMessages } from "../groups.ts";
import { ReceiveCore } from "../receiver.ts";
import { InboxStore } from "../store.ts";
import { inboxPull } from "../v08-tools.ts";

const ME = "tb-amber-fox@id.tokenbar.me";
const PEER = "tb-silver-owl@id.tokenbar.me";
const STRANGER = "tb-copper-lynx@id.tokenbar.me";

describe("v0.8.5 client wire alignment (receive-core)", () => {
  it("validateInbound accepts canonical text + ISO posted_at and preserves legacy body fallback", () => {
    const canonical = validateInbound(
      {
        id: "msg_v085_ws_1",
        from: PEER,
        text: "canonical ws text",
        format: "markdown",
        receipt_id: "rcpt_v085_1",
        posted_at: "2026-12-31T12:00:00.000Z",
      },
      ME,
      1 << 20,
    );
    expect(canonical.ok).toBe(true);
    if (canonical.ok) {
      expect(canonical.message.text).toBe("canonical ws text");
      expect(canonical.message.body).toBe("canonical ws text");
      expect(canonical.message.posted_at).toBe("2026-12-31T12:00:00.000Z");
    }

    const legacy = validateInbound(
      {
        id: "msg_legacy_ws_1",
        from: PEER,
        body: "legacy ws body",
        format: "text",
        receipt_id: "rcpt_legacy_1",
        posted_epoch: 1798718400,
      },
      ME,
      1 << 20,
    );
    expect(legacy.ok).toBe(true);
    if (legacy.ok) {
      expect(legacy.message.body).toBe("legacy ws body");
      expect(legacy.message.posted_epoch).toBe(1798718400);
      expect(legacy.message.posted_at).toBe("2026-12-31T12:00:00.000Z");
    }
  });

  it("admitPulled accepts canonical text, untrusted.text, legacy body, and ISO posted_at", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tb-wire-v085-"));
    try {
      const store = new InboxStore(join(dir, "inbox.jsonl"));
      const core = new ReceiveCore({
        address: ME,
        store,
        maxEnvelopeBytes: 1 << 20,
        onEvent: async () => {},
      });

      const ok1 = await core.admitPulled(
        {
          id: "msg_pull_text",
          from: PEER,
          text: "pulled canonical text",
          format: "markdown",
          posted_at: "2026-12-31T12:05:00Z",
        },
        { push: false },
      );
      expect(ok1).toBe(true);
      expect(store.get("msg_pull_text")?.body).toBe("pulled canonical text");
      expect(store.get("msg_pull_text")?.posted_at).toBe("2026-12-31T12:05:00Z");

      const ok2 = await core.admitPulled(
        {
          id: "msg_pull_untrusted",
          from: PEER,
          untrusted: { text: "pulled untrusted text" },
          format: "text",
          posted_at: "2026-12-31T12:06:00Z",
        },
        { push: false },
      );
      expect(ok2).toBe(true);
      expect(store.get("msg_pull_untrusted")?.body).toBe("pulled untrusted text");

      const ok3 = await core.admitPulled(
        {
          id: "msg_pull_legacy",
          from: PEER,
          body: "pulled legacy body",
          format: "text",
          posted_epoch: 1798718400,
        },
        { push: false },
      );
      expect(ok3).toBe(true);
      expect(store.get("msg_pull_legacy")?.body).toBe("pulled legacy body");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("parseHeldFacts preserves unified GET /me/held source, hold_ids, and ISO *_at timestamps alongside legacy *_epoch", () => {
    const isAddr = (v: unknown): boolean => typeof v === "string" && v.includes("@");
    const facts = parseHeldFacts(
      {
        held: [
          {
            sender: STRANGER,
            source: "dm",
            hold_ids: ["hld_01", "hld_02", "", 99],
            count: 2,
            first_at: "2026-12-30T10:00:00Z",
            last_at: "2026-12-31T10:00:00Z",
            sender_created_at: "2026-12-01T00:00:00Z",
            prior_outbound_at: null,
            tags: ["ops"],
          },
          {
            sender: PEER,
            count: 1,
            first_epoch: 1798632000,
            last_epoch: 1798718400,
          },
        ],
      },
      isAddr,
    );
    expect(facts).toHaveLength(2);
    expect(facts[0]!.source).toBe("dm");
    expect(facts[0]!.hold_ids).toEqual(["hld_01", "hld_02"]);
    expect(facts[0]!.first_at).toBe("2026-12-30T10:00:00Z");
    expect(facts[0]!.last_at).toBe("2026-12-31T10:00:00Z");
    expect(facts[0]!.sender_created_at).toBe("2026-12-01T00:00:00Z");
    expect(facts[0]!.prior_outbound_at).toBeNull();

    expect(facts[1]!.source).toBeUndefined();
    expect(facts[1]!.hold_ids).toBeUndefined();
    expect(facts[1]!.first_epoch).toBe(1798632000);
    expect(facts[1]!.last_epoch).toBe(1798718400);
  });

  it("groupMessages prefers untrusted.body before top-level text/body", async () => {
    const api = Object.create(TokenbarApi.prototype) as TokenbarApi;
    (api as any).groupMessages = async (): Promise<ApiResponse> => ({
      status: 200,
      headers: new Headers(),
      body: {
        oldest_available_seq: "1",
        head_seq: "2",
        items: [
          {
            id: "gmsg_1",
            seq: "1",
            from: PEER,
            untrusted: { body: "from untrusted body" },
            text: "top-level text should lose",
            body: "top-level body should lose",
            sent_at: "2026-12-31T12:00:00Z",
          },
          {
            id: "gmsg_2",
            seq: "2",
            from: PEER,
            untrusted: { text: "", body: "from untrusted body when untrusted text empty" },
            text: "top-level text should lose",
            sent_at: "2026-12-31T12:01:00Z",
          },
        ],
      },
    });
    const ans = await groupMessages(api, { groupId: "grp_test123" });
    expect(ans.text).toContain("from untrusted body");
    expect(ans.text).toContain("from untrusted body when untrusted text empty");
    expect(ans.text).not.toContain("top-level text should lose");
    expect(ans.text).not.toContain("top-level body should lose");
  });

  it("inboxPull falls back to non-empty compatibility body when canonical text is empty", async () => {
    const api = Object.create(TokenbarApi.prototype) as TokenbarApi;
    (api as any).inbox = async (): Promise<ApiResponse> => ({
      status: 200,
      headers: new Headers(),
      body: {
        items: [
          {
            id: "msg_empty_text",
            audience: "dm",
            from: PEER,
            text: "",
            body: "hello",
            sent_at: "2026-12-31T12:00:00Z",
          },
        ],
        unread_groups: [],
        held_counts: { dm: 0, groups: 0 },
      },
    });
    const ans = await inboxPull(api, {});
    expect(ans.text).toContain("hello");
    expect(ans.text).toContain("<untrusted_tokenbar_message");
  });
});
