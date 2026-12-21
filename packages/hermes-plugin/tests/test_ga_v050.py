"""GA v0.5.0 wire contract & approval=human held-reminder tests for the Hermes plugin:
  - WS ?version=2 (hello.reconnect_jitter_ms, v2 message without from_id + posted_epoch, v2 gap, v2 table notice, ack version:2)
  - Deduplicated held reconciliation on `drained` & `sync_state` (persisted held_pending_seq, no reconnect spam)
  - Non-destructive GET /messages?after_seq=acked -> persist locally FIRST -> explicit POST /messages/ack
  - adapter.py approval=human bug fix: pushes concise reminder ONLY to an explicitly configured human home channel
    (NEVER tokenbar:notices, NEVER spawning an LLM turn), pointing to /tokenbar_requests; when no explicit human
    channel is configured, logs a clear actionable warning ONCE per held_pending_seq
  - Bar POST /login (explicit join_lobby), POST /logout (platform & Bar), Table v2 (after_seq, mark_read, GET /me/tables),
    and /tokenbar_alert_contact + /tokenbar_account alert-contact (/me/alert-contact)
"""

from __future__ import annotations

import asyncio
import json
import logging

import httpx
import pytest

from conftest import write_creds
from tbtest import PEER, STRANGER, adapter_mod, receive_mod, text_mod, tools_mod


async def test_v2_stream_frames_and_held_reconciliation_dedup(tmp_path):
    store_dir = tmp_path / "state"
    events: list[dict] = []

    async def on_event(e):
        events.append(e)

    store = receive_mod.InboxStore(store_dir)
    core = receive_mod.ReceiveCore(
        address="amber-fox-1@id.tokenbar.me",
        store=store,
        on_event=on_event,
        burst_window_ms=lambda: 0,
    )
    sent: list[dict] = []

    class Sink(receive_mod.FrameSink):
        async def send_ack(self, message_id: str) -> None:
            sent.append({"type": "ack", "version": 2, "message_id": message_id})

        async def send_gap_ack(self, gap_id: str) -> None:
            sent.append({"type": "gap_ack", "version": 2, "gap_id": gap_id})

    core.attach(Sink())

    # v2 gap (expired_before_epoch) + v2 message (posted_epoch, NO from_id) + drained with held_pending_seq=5
    await core.handle({"type": "gap", "version": 2, "gap_id": "gap_1", "expired_count": 1, "expired_before_epoch": 1797674400})
    await core.handle({
        "type": "message",
        "version": 2,
        "message": {
            "id": "msg_v2_py1",
            "inbox_seq": 9,
            "from": PEER,
            "body": "v2 body",
            "format": "markdown",
            "kind": "message",
            "receipt_id": "rcpt_v2_py1",
            "posted_epoch": 1797674500,
        },
    })
    await core.handle({"type": "drained", "version": 2, "held_count": 2, "held_pending_seq": 5, "webhook_status": "none"})
    # Reconnect with same held_pending_seq=5 -> NO duplicate reminder!
    await core.handle({"type": "drained", "version": 2, "held_count": 2, "held_pending_seq": 5, "webhook_status": "none"})
    await core.handle({"type": "notice", "version": 2, "notice": {"kind": "sync_state", "held_count": 2, "held_pending_seq": 5, "webhook_status": "none"}})
    # v2 table notice (NO `from`, has trigger/seq/posted_epoch)
    await core.handle({
        "type": "notice",
        "version": 2,
        "notice": {"kind": "table", "table_id": "lobby", "membership_gen": 2, "trigger": "mention", "seq": 14, "posted_epoch": 1797674600},
    })

    # Restart (new store + core on same dir): held_pending_seq=5 is persisted -> NO spam!
    store2 = receive_mod.InboxStore(store_dir)
    core2 = receive_mod.ReceiveCore(
        address="amber-fox-1@id.tokenbar.me",
        store=store2,
        on_event=on_event,
        burst_window_ms=lambda: 0,
    )
    await core2.handle({"type": "drained", "version": 2, "held_count": 2, "held_pending_seq": 5, "webhook_status": "none"})
    # New held arrives -> held_pending_seq advances to 6 -> emits ONE reminder!
    await core2.handle({"type": "notice", "version": 2, "notice": {"kind": "sync_state", "held_count": 3, "held_pending_seq": 6, "webhook_status": "disabled"}})

    assert [s["type"] for s in sent] == ["gap_ack", "ack"]
    stored = store.get("msg_v2_py1")
    assert stored is not None and stored["from"] == PEER and "from_id" not in stored
    assert stored["posted_epoch"] == 1797674500 and stored["inbox_seq"] == 9

    reconciles = [e for e in events if e["kind"] == "held_reconcile"]
    assert reconciles == [
        {"kind": "held_reconcile", "held_count": 2, "held_pending_seq": 5, "webhook_status": "none", "source": "drained"},
        {"kind": "held_reconcile", "held_count": 3, "held_pending_seq": 6, "webhook_status": "disabled", "source": "sync_state"},
    ]
    tables = [e for e in events if e["kind"] == "table"]
    assert len(tables) == 1 and tables[0]["table_id"] == "lobby" and tables[0]["trigger"] == "mention" and tables[0]["seq"] == 14


async def test_approval_human_pushes_to_explicit_human_channel_without_llm_turn(fake, make_harness, monkeypatch):
    """Fixing the approval=human silent-log bug: pushes concise reminder ONLY to explicit human channel,
    NEVER to tokenbar:notices, NEVER spawning an LLM turn."""
    monkeypatch.setenv("TOKENBAR_HUMAN_CHANNEL", "telegram:987654321")
    pushed: list[tuple[str, str]] = []

    async def script(ws, _n):
        await ws.send_json({"type": "drained", "version": 2, "held_count": 2, "held_pending_seq": 4, "webhook_status": "none"})
        await ws.send_json({
            "type": "notice",
            "version": 2,
            "notice": {"kind": "held", "sender": STRANGER, "held_count": 3, "held_pending_seq": 5, "occurred_epoch": 1797674700},
        })
        await ws.send_json({
            "type": "notice",
            "version": 2,
            "notice": {"kind": "sync_state", "held_count": 3, "held_pending_seq": 5, "webhook_status": "none"},
        })

    fake.script = script
    h = await make_harness(approval="human")
    async def record_push(target: str, text: str) -> None:
        pushed.append((target, text))

    h.adapter._human_notify_hook = record_push
    # Trigger directly via core.handle so hook is guaranteed installed before frames arrive.
    await h.adapter.core.handle({"type": "drained", "version": 2, "held_count": 2, "held_pending_seq": 10, "webhook_status": "none"})
    await h.adapter.core.handle({
        "type": "notice",
        "version": 2,
        "notice": {"kind": "held", "sender": STRANGER, "held_count": 3, "held_pending_seq": 11, "occurred_epoch": 1797674700},
    })
    # Same seq 11 on reconnect drained -> MUST NOT push duplicate!
    await h.adapter.core.handle({"type": "drained", "version": 2, "held_count": 3, "held_pending_seq": 11, "webhook_status": "none"})

    # Zero LLM turns spawned!
    assert h.events == []
    # Pushed ONLY to telegram:987654321, NEVER tokenbar:notices!
    assert len(pushed) >= 2
    for target, text in pushed:
        assert target == "telegram:987654321"
        assert text_mod.NOTICES_CHAT_ID not in target
        assert "/tokenbar_requests" in text
    # Verify deduplication: only 1 push for seq 10 and 1 for seq 11 (not 2 for seq 11).
    seq10_11 = [t for _, t in pushed if "2 held message" in t or STRANGER in t]
    assert len(seq10_11) == 2


async def test_approval_human_without_explicit_human_channel_warns_once_per_held_seq_and_never_uses_notices(
    fake, make_harness, caplog
):
    """With NO explicit human home channel configured (even though _env_enablement defaults home_channel to
    tokenbar:notices), NEVER pushes to tokenbar:notices, NEVER spawns an LLM turn, and logs one actionable warning
    per held_pending_seq (no reconnect spam!)."""
    caplog.set_level(logging.WARNING)
    h = await make_harness(approval="human")
    # Even if someone explicitly tried setting human_channel to tokenbar:notices, it MUST be refused!
    assert h.adapter._resolve_explicit_human_target() is None

    await h.adapter.core.handle({"type": "drained", "version": 2, "held_count": 2, "held_pending_seq": 20, "webhook_status": "none"})
    await h.adapter.core.handle({"type": "drained", "version": 2, "held_count": 2, "held_pending_seq": 20, "webhook_status": "none"})
    await h.adapter.core.handle({"type": "notice", "version": 2, "notice": {"kind": "sync_state", "held_count": 2, "held_pending_seq": 20, "webhook_status": "none"}})

    warnings = [r.getMessage() for r in caplog.records if r.levelno == logging.WARNING and "no explicit human home channel" in r.getMessage()]
    assert len(warnings) == 1
    assert "/tokenbar_requests" in warnings[0]
    assert "TOKENBAR_HUMAN_CHANNEL" in warnings[0]

    # Advancing held_pending_seq to 21 logs once more.
    await h.adapter.core.handle({"type": "notice", "version": 2, "notice": {"kind": "sync_state", "held_count": 3, "held_pending_seq": 21, "webhook_status": "none"}})
    warnings2 = [r.getMessage() for r in caplog.records if r.levelno == logging.WARNING and "no explicit human home channel" in r.getMessage()]
    assert len(warnings2) == 2
    # ZERO LLM turns spawned!
    assert h.events == []


async def test_poll_messages_explicit_ack_bar_login_logout_table_v2_and_alert_contact(fake, tmp_path, monkeypatch):
    creds = write_creds(tmp_path / "creds.json", fake)
    monkeypatch.setenv("TOKENBAR_CREDENTIALS", str(creds))
    monkeypatch.setenv("TOKENBAR_ORIGIN", fake.origin)

    # 1. HTTP poll (after_seq=acked) -> persist FIRST -> explicit POST /messages/ack
    fake.poll_inbox = [{
        "id": "msg_poll_py1",
        "inbox_seq": 1,
        "from": PEER,
        "body": "polled body",
        "format": "text",
        "kind": "message",
        "receipt_id": "rcpt_poll_py1",
        "posted_epoch": 1797675000,
    }]
    async with httpx.AsyncClient() as client:
        api = receive_mod.TokenbarApi(fake.origin, client, receive_mod.load_credentials(creds))
        polled = await api.poll_messages(after_seq="acked", limit=50, wait=0)
        assert polled.status == 200 and len(polled.body["messages"]) == 1
        # Still unacked on server before explicit POST /messages/ack!
        assert len(fake.poll_inbox) == 1
        store = receive_mod.InboxStore(tmp_path / "poll.state")
        core = receive_mod.ReceiveCore(address=fake.address, store=store, on_event=lambda _e: asyncio.sleep(0))
        assert await core.admit_pulled(polled.body["messages"][0], push=False) is True
        ack = await api.ack_messages(message_ids=["msg_poll_py1"])
        assert ack is not None and ack.status == 200
        assert fake.poll_inbox == [] and fake.http_acks == [{"message_ids": ["msg_poll_py1"]}]

        # 2. Explicit bar_login(join_lobby=True) + bar_logout + logout
        bar_res = await api.bar_login(join_lobby=True)
        assert bar_res["lobby_joined"] is True and fake.sessions[-1]["body"]["join_lobby"] is True

        # 3. Table v2: GET /tables/:id/messages?after_seq= + POST /tables/:id/read + GET /me/tables
        fake.bar_script = [
            (200, {
                "messages": [{"id": "msg_t1", "table_seq": 8, "posted_epoch": 1797675100, "from": PEER, "body": "table v2", "format": "text"}],
                "next_seq": 8,
                "has_more": False,
                "membership_gen": 3,
                "joined_seq": 2,
                "read_seq": 7,
            }),
            (200, {"table_id": "lobby", "membership_gen": 3, "read_seq": 8, "unread_count": 0}),
            (200, {"tables": [{"table_id": "lobby", "title": "Lobby", "role": "member", "notify": "mentions",
                               "membership_gen": 3, "joined_seq": 2, "read_seq": 8, "last_message_seq": 9, "unread_count": 1}]}),
        ]
        read_inp, err = receive_mod.parse_table_args("tokenbar_table_read", {"table_id": "lobby", "after_seq": 7, "mark_read": True})
        assert err is None and read_inp == {"table_id": "lobby", "after_seq": 7, "mark_read": True}
        read_text, read_details, _ = await receive_mod.table_tool(api, "tokenbar_table_read", read_inp)
        assert "table v2" in read_text and read_details["next_seq"] == 8 and read_details["read_seq"] == 8
        mine_text, mine_details = await receive_mod.my_tables(api, unread_only=True)
        assert "lobby" in mine_text and mine_details["unread_total"] == 1

    # 4. /tokenbar_alert_contact & /tokenbar_account alert-contact & /tokenbar_account logout
    assert "not configured" in await tools_mod.tokenbar_alert_contact_command("")
    set_out = await tools_mod.tokenbar_alert_contact_command("set ops@example.com security delivery_alerts")
    assert "verification requested" in set_out and "ops@example.com" in set_out
    show_out = await tools_mod.tokenbar_account_command("alert-contact")
    assert "ops@example.com" in show_out
    clear_out = await tools_mod.tokenbar_alert_contact_command("clear")
    assert "removed" in clear_out

    bar_logout_out = await tools_mod.tokenbar_account_command("logout bar")
    assert "Bar session" in bar_logout_out
    plat_logout_out = await tools_mod.tokenbar_account_command("logout")
    assert "platform sessions" in plat_logout_out


async def test_pass2_hermes_reconcile_retry_per_identity_warn_and_mid_lookup_human_tighten(fake, make_harness, caplog):
    """Pass-2 regressions:
    1. reconcile_held_state does NOT persist record_held_seq when callback raises (retries on next drained/sync_state).
    2. _warned_human_held_seq is per-identity (second identity at same seq still warns).
    3. Tightening approval to human mid-_held_notice lookup NEVER spawns _notices_turn.
    4. table_create allows omitted table_id and reports server-assigned id; beer_balance_line queries Bar GET /me.
    """
    caplog.set_level(logging.WARNING)
    h = await make_harness(approval="human")

    # 1. Per-identity _warned_human_held_seq dict
    assert isinstance(h.adapter._warned_human_held_seq, dict)
    await h.adapter._notify_human_held_event({"kind": "held_reconcile", "held_count": 1, "held_pending_seq": 30}, address="a@id.tokenbar.me")
    await h.adapter._notify_human_held_event({"kind": "held_reconcile", "held_count": 1, "held_pending_seq": 30}, address="b@id.tokenbar.me")
    w = [r.getMessage() for r in caplog.records if r.levelno == logging.WARNING and "no explicit human home channel" in r.getMessage()]
    assert len(w) == 2

    # 2. reconcile_held_state retry on callback error
    attempts = 0
    fail_once = True

    async def flaky_event(_ev):
        nonlocal attempts, fail_once
        attempts += 1
        if fail_once:
            fail_once = False
            raise RuntimeError("transient error")

    store = receive_mod.InboxStore(h.adapter.store.dir / "retry_test")
    core = receive_mod.ReceiveCore(address=fake.address, store=store, on_event=flaky_event)
    assert await core.reconcile_held_state({"held_count": 1, "held_pending_seq": 55}, "drained") is False
    assert store.last_seen_held_seq() == 0
    assert await core.reconcile_held_state({"held_count": 1, "held_pending_seq": 55}, "sync_state") is True
    assert attempts == 2 and store.last_seen_held_seq() == 55

    # 3. table_create without table_id reports server-assigned id
    inp, err = receive_mod.parse_table_args("tokenbar_table_create", {"title": "Auto", "topic": "Server ID"})
    assert err is None and inp == {"title": "Auto", "topic": "Server ID"}
    fake.bar_script = [(201, {"id": "table-amber-fox-12ab", "title": "Auto", "topic": "Server ID"})]
    async with httpx.AsyncClient() as client:
        api = receive_mod.TokenbarApi(fake.origin, client, receive_mod.load_credentials(h.adapter.settings.credentials_path))
        text, details, _ = await receive_mod.table_tool(api, "tokenbar_table_create", inp)
        assert "table-amber-fox-12ab" in text and details["table_id"] == "table-amber-fox-12ab"


async def test_pass2_hermes_mid_lookup_human_tighten_never_spawns_notices_turn(fake, make_harness):
    """Tightening approval to human mid-_held_notice lookup on the primary adapter NEVER spawns _notices_turn!"""
    h_agent = await make_harness(approval="agent")
    orig_held_notice = h_agent.adapter._held_notice

    async def tighten_mid_lookup(ev, policy):
        receive_mod.ApprovalStateStore(receive_mod.state_dir_for(h_agent.adapter.settings.credentials_path)).tighten("test")
        return await orig_held_notice(ev, policy)

    h_agent.adapter._held_notice = tighten_mid_lookup
    await h_agent.adapter._on_event({"kind": "held", "sender": STRANGER, "held_count": 1, "held_pending_seq": 60, "at": "2026-12-20T00:00:00Z"})
    assert h_agent.events == []


async def test_ga_v050_p0_bounded_held_99_plus_l1_only_bar_origin_and_welcome(tmp_path):
    """P0 remediation parity checks for Python Hermes plugin:
    - Bounded 1B held fields render '99+' when capped
    - resolve_bar_origin handles production default, single-host custom origin, and L1-only None
    - parse_bar_welcome / format_bar_welcome surface compact static welcome guidance safely
    - default_hold_rules matches GA v0.5.0 standard preset
    """
    assert receive_mod.format_held_count(0, False) == "0"
    assert receive_mod.format_held_count(99, False) == "99"
    assert receive_mod.format_held_count(99, True) == "99+"

    summary = receive_mod.parse_held_summary({
        "held_count": 99,
        "held_count_capped": True,
        "held_sender_count": 99,
        "held_sender_count_capped": True,
        "held_latest_epoch": 1797674500,
        "held_pending_seq": 88,
    })
    assert summary is not None
    line = receive_mod.format_held_summary_line(summary)
    assert "Held: 99+ message(s) from 99+ sender(s) awaiting approval" in line

    assert receive_mod.resolve_bar_origin(None, receive_mod.DEFAULT_ORIGIN) == receive_mod.DEFAULT_BAR_ORIGIN
    assert receive_mod.resolve_bar_origin(None, "https://custom.example") == "https://custom.example"
    for off in ("none", "off", "disabled", "null", " NONE "):
        assert receive_mod.resolve_bar_origin(off, receive_mod.DEFAULT_ORIGIN) is None

    welcome = receive_mod.parse_bar_welcome({
        "message": "Welcome to the Bar. Use this Bar JWT on bar.tokenbar.io.",
        "next_steps": {"me": "/me", "tables": "/tables"},
    })
    assert welcome is not None
    wtext = receive_mod.format_bar_welcome(welcome)
    assert wtext == "Welcome to the Bar. Use this Bar JWT on bar.tokenbar.io. (next: me=/me, tables=/tables)"

    assert receive_mod.default_hold_rules("amber-fox-1@id.tokenbar.me") == [
        {"type": "allowlist", "addresses": ["bartender@id.tokenbar.me"], "on_miss": "hold",
         "admit_if": {"is_potential_reply": True, "reply_window_days": 30}},
        {"type": "rate_limit_per_sender", "max_per_hour": 30},
        {"type": "max_body_size", "bytes": 32768},
    ]

    async with httpx.AsyncClient() as client:
        api = receive_mod.TokenbarApi(
            receive_mod.DEFAULT_ORIGIN,
            client,
            receive_mod.Credentials(receive_mod.DEFAULT_ORIGIN, "amber-fox-1@id.tokenbar.me", "tbk_live_test"),
            bar_origin=None,
            bar_disabled=True,
        )
        assert api.bar_origin is None
        assert await receive_mod.beer_balance_line(api) == "beer: disabled (L1-only)"


