"""A notice turn's mute (D50) ends with that turn. The host's processing hook marks the end
(base._process_message_background calls on_processing_complete after the turn's final send, on a cancel and on a
failure); the host's own send tool, cron and the delivery ledger then reach send() with no reply_to."""

from __future__ import annotations

import asyncio
import logging

import pytest
from gateway.platforms.event import ProcessingOutcome

from fake_tokenbar import DRAINED, msg_frame
from tbtest import PEER

ALLOW_PEER = [{"type": "allowlist", "addresses": [PEER], "on_miss": "hold"}]


async def _harness(fake, make_harness):
    fake.rules = ALLOW_PEER

    async def run(ws, n):
        await ws.send_json(DRAINED)
    fake.script = run
    return await make_harness()


async def _hand_off(h, frame) -> object:
    n = len(h.events)
    await h.adapter.core.handle(frame)
    return (await h.wait_events(n + 1))[-1]


def _running(h, event) -> None:
    h.adapter._active_sessions[h.adapter._event_session_key(event)] = asyncio.Event()


async def test_inside_a_notice_turn_a_send_to_that_peer_is_dropped_as_success(fake, make_harness, caplog):
    h = await _harness(fake, make_harness)
    caplog.set_level(logging.INFO)
    await _hand_off(h, msg_frame("msg_n1", PEER, "noted", kind="notice"))
    reply = await h.adapter.send(PEER, "You're welcome!", reply_to="msg_n1")
    other = await h.adapter.send(PEER, "Anything else?")  # any other send while the turn runs
    assert reply.success is True and other.success is True and fake.posts == []
    assert caplog.text.count("notice_reply_suppressed") == 2


@pytest.mark.parametrize("outcome", [ProcessingOutcome.SUCCESS, ProcessingOutcome.FAILURE, ProcessingOutcome.CANCELLED])
async def test_after_the_turn_of_the_latest_notice_ended_a_send_goes_out(fake, make_harness, outcome):
    h = await _harness(fake, make_harness)
    first = await _hand_off(h, msg_frame("msg_n1", PEER, "welcome", kind="notice"))
    _running(h, first)
    await _hand_off(h, msg_frame("msg_n2", PEER, "your table is ready", kind="notice"))  # every message a notice
    await h.adapter.on_processing_complete(first, outcome)
    r = await h.adapter.send(PEER, "Scheduled report: all green.")  # send tool, cron, ledger: no reply_to
    assert r.success is True and r.message_id == "msg_out1"
    assert fake.posts[0]["body"]["content"]["body"] == "Scheduled report: all green."


async def test_a_later_notice_is_protected_for_its_own_turn(fake, make_harness):
    h = await _harness(fake, make_harness)
    first = await _hand_off(h, msg_frame("msg_n1", PEER, "noted", kind="notice"))
    _running(h, first)
    queued = await _hand_off(h, msg_frame("msg_n2", PEER, "also noted", kind="notice"))  # waits behind the turn
    await h.adapter.on_processing_complete(first, ProcessingOutcome.SUCCESS)
    h.adapter._active_sessions.clear()
    assert (await h.adapter.send(PEER, "Thanks!", reply_to=queued.message_id)).success is True  # its own reply
    assert fake.posts == []
    later = await _hand_off(h, msg_frame("msg_n3", PEER, "closing", kind="notice"))
    assert (await h.adapter.send(PEER, "Bye!", reply_to=later.message_id)).success is True
    assert (await h.adapter.send(PEER, "Interim text")).success is True
    assert fake.posts == []


async def test_an_ordinary_message_ends_the_mute_and_a_notice_joining_its_turn_mutes_nothing(fake, make_harness):
    h = await _harness(fake, make_harness)
    await _hand_off(h, msg_frame("msg_n1", PEER, "noted", kind="notice"))
    question = await _hand_off(h, msg_frame("msg_q", PEER, "one more question?"))
    _running(h, question)
    joined = await _hand_off(h, msg_frame("msg_n2", PEER, "no rush", kind="notice"))
    assert (await h.adapter.send(PEER, "Sure, ask.", reply_to=question.message_id)).success is True
    # A busy redirect re-anchors the running answer on the notice (run_busy._redirect_active_turn).
    assert (await h.adapter.send(PEER, "Here it is.", reply_to=joined.message_id)).success is True
    assert [p["body"]["content"]["body"] for p in fake.posts] == ["Sure, ask.", "Here it is."]
