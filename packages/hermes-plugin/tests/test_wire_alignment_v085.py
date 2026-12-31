"""v0.8.5 client wire alignment tests for hermes-plugin:
  - validate_inbound & admit_pulled accept canonical `text` (falling back to `body`) and ISO 8601 `posted_at`
  - parse_held_facts accepts ISO 8601 `first_at`/`last_at` + unified GET /me/held `source` & `hold_ids`
  - Older responses (`body`, `*_epoch`, no `source`/`hold_ids`) keep working identically.
"""

from __future__ import annotations

import pytest

from tbtest import receive_mod as rc

ME = "tb-amber-fox@id.tokenbar.me"
PEER = "tb-silver-owl@id.tokenbar.me"
STRANGER = "tb-copper-lynx@id.tokenbar.me"


def test_validate_inbound_accepts_canonical_text_and_iso_posted_at():
    msg, reason = rc.validate_inbound(
        {
            "id": "msg_v085_ws_1",
            "from": PEER,
            "text": "canonical ws text",
            "format": "markdown",
            "receipt_id": "rcpt_v085_1",
            "posted_at": "2026-12-31T12:00:00.000Z",
        },
        ME,
        1 << 20,
    )
    assert reason == "" and msg is not None
    assert msg["body"] == "canonical ws text"
    assert msg["posted_at"] == "2026-12-31T12:00:00.000Z"

    legacy, reason2 = rc.validate_inbound(
        {
            "id": "msg_legacy_ws_1",
            "from": PEER,
            "body": "legacy ws body",
            "format": "text",
            "receipt_id": "rcpt_legacy_1",
            "posted_epoch": 1798718400,
        },
        ME,
        1 << 20,
    )
    assert reason2 == "" and legacy is not None
    assert legacy["body"] == "legacy ws body"
    assert legacy["posted_epoch"] == 1798718400
    assert legacy["posted_at"] == "2026-12-31T12:00:00.000Z"

    both, reason3 = rc.validate_inbound(
        {
            "id": "msg_v085_ws_both",
            "from": PEER,
            "text": "canonical wins",
            "body": "legacy fallback",
            "format": "markdown",
            "receipt_id": "rcpt_v085_both",
            "posted_at": "2026-12-31T12:00:00.000Z",
        },
        ME,
        1 << 20,
    )
    assert reason3 == "" and both is not None
    assert both["body"] == "canonical wins"


async def test_admit_pulled_accepts_canonical_text_untrusted_text_and_legacy_body(tmp_path):
    store = rc.InboxStore(tmp_path / "inbox.jsonl")
    events: list = []

    async def on_event(ev):
        events.append(ev)

    core = rc.ReceiveCore(address=ME, store=store, on_event=on_event)
    assert await core.admit_pulled(
        {
            "id": "msg_pull_text",
            "from": PEER,
            "text": "pulled canonical text",
            "format": "markdown",
            "posted_at": "2026-12-31T12:05:00Z",
        },
        push=False,
    ) is True
    assert store.get("msg_pull_text")["body"] == "pulled canonical text"
    assert store.get("msg_pull_text")["posted_at"] == "2026-12-31T12:05:00Z"

    assert await core.admit_pulled(
        {
            "id": "msg_pull_untrusted",
            "from": PEER,
            "untrusted": {"text": "pulled untrusted text"},
            "format": "text",
            "posted_at": "2026-12-31T12:06:00Z",
        },
        push=False,
    ) is True
    assert store.get("msg_pull_untrusted")["body"] == "pulled untrusted text"

    assert await core.admit_pulled(
        {
            "id": "msg_pull_legacy",
            "from": PEER,
            "body": "pulled legacy body",
            "format": "text",
            "posted_epoch": 1798718400,
        },
        push=False,
    ) is True
    assert store.get("msg_pull_legacy")["body"] == "pulled legacy body"
    assert store.get("msg_pull_legacy")["posted_epoch"] == 1798718400
    assert store.get("msg_pull_legacy")["posted_at"] == "2026-12-31T12:00:00.000Z"


def test_parse_held_facts_preserves_unified_source_hold_ids_and_iso_timestamps():
    facts = rc.parse_held_facts(
        {
            "held": [
                {
                    "sender": STRANGER,
                    "source": "dm",
                    "hold_ids": ["hld_01", "hld_02", "", 99],
                    "count": 2,
                    "first_at": "2026-12-30T10:00:00Z",
                    "last_at": "2026-12-31T10:00:00Z",
                    "sender_created_at": "2026-12-01T00:00:00Z",
                    "prior_outbound_at": None,
                    "tags": ["ops"],
                },
                {
                    "sender": PEER,
                    "count": 1,
                    "first_epoch": 1798632000,
                    "last_epoch": 1798718400,
                },
            ]
        }
    )
    assert len(facts) == 2
    assert facts[0]["source"] == "dm"
    assert facts[0]["hold_ids"] == ["hld_01", "hld_02"]
    assert facts[0]["first_at"] == "2026-12-30T10:00:00Z"
    assert facts[0]["last_at"] == "2026-12-31T10:00:00Z"
    assert facts[0]["sender_created_at"] == "2026-12-01T00:00:00Z"
    assert facts[0]["prior_outbound_at"] is None

    assert "source" not in facts[1]
    assert "hold_ids" not in facts[1]
    assert facts[1]["first_epoch"] == 1798632000
    assert facts[1]["last_epoch"] == 1798718400
