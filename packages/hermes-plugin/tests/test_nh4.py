"""What no-human Stage 1 found, in the Hermes plugin.

Pins: (1) tokenbar_held_approve sends up_to = the last_at of the facts last shown (the notices-chat held turn, the last
tokenbar_held_list), an explicit up_to wins, none shown reads GET /me/held first, never an unbounded approve; the result
reports still_held and says those need a new decision (nh1a-r1); (2) a message this account released from hold opens a
peer turn (it used to be kept for tokenbar_inbox), only the released ones; (3) a reply in that chat writes the contacted
record, so the follow-up is a contacted turn; (4) the tools are served once auto-registration will create the account
(Hermes caches check_fn 30 s), and a tool called before then says "not registered yet"; (5) who_offers before an account
answers the anonymous count; (6) every new shared line matches receive-core byte for byte."""

from __future__ import annotations

import asyncio
import json
import shutil
import subprocess

import pytest

from fake_tokenbar import DRAINED, msg_frame
from tbtest import PEER, PLUGIN_DIR, STRANGER, receive_mod, text_mod, tools_mod

REPO = PLUGIN_DIR.parents[1]
HOLD = [{"type": "allowlist", "addresses": [], "on_miss": "hold", "admit_if": {"is_potential_reply": True}}]
L1 = "2026-11-08T07:22:37.120Z"
L2 = "2026-11-08T07:22:37.170Z"


def _held(count: int, last_at: str, **extra) -> dict:
    return {"sender": STRANGER, "count": count, "first_at": "2026-11-08T07:22:37.100Z", "last_at": last_at,
            "sender_created_at": None, "prior_outbound_at": None, **extra}


async def _until(pred, timeout=5.0):
    for _ in range(int(timeout / 0.02)):
        if pred():
            return
        await asyncio.sleep(0.02)
    raise AssertionError("condition not met in time")


# ── (1) the approve bound ────────────────────────────────────────────────────────────────────────────

async def test_1_held_turn_showed_2_the_sender_burst_approve_sends_the_shown_last_at(fake, make_harness, monkeypatch):
    from test_receive import script
    fake.held = [_held(2, L1)]
    fake.script = script(DRAINED, {"type": "notice", "version": 1, "notice": {
        "kind": "held", "sender": STRANGER, "held_count": 2, "at": L1}})
    h = await make_harness(approval="agent", admission_policy="Admit a held sender with at most 3 held messages.")
    monkeypatch.setenv("TOKENBAR_CREDENTIALS", str(h.creds))
    [ev] = await h.wait_events(1)
    assert f"last {L1}" in ev.text
    fake.held = [_held(5, L2, still_held=3)]  # the burst lands after the facts were shown
    monkeypatch.setenv("HERMES_SESSION_PLATFORM", "tokenbar")
    monkeypatch.setenv("HERMES_SESSION_CHAT_ID", text_mod.NOTICES_CHAT_ID)
    monkeypatch.setenv("TOKENBAR_APPROVAL", "agent")
    out = await tools_mod.tokenbar_held_approve({"sender": STRANGER})
    assert fake.held_calls == [(STRANGER, "approve", {"up_to": L1})]
    assert f"Released up to {L1} (the last_at of the facts you were shown); still held: 3." in out
    assert (f"Those 3 message(s) from {STRANGER} arrived after the facts you decided on: they need a new decision "
            "from fresh facts (tokenbar_held_list).") in out


async def test_1b_held_list_replaces_what_was_shown_explicit_wins_none_shown_reads_first(fake, tmp_path, monkeypatch):
    from conftest import write_creds
    creds = write_creds(tmp_path / "tools" / "credentials.json", fake)
    monkeypatch.setenv("TOKENBAR_CREDENTIALS", str(creds))
    monkeypatch.setenv("TOKENBAR_APPROVAL", "agent")  # the model's approve (human mode, the default, refuses it)
    fake.held = [_held(1, L2)]
    out = await tools_mod.tokenbar_held_approve({"sender": STRANGER})
    assert "no facts for this sender had been shown to you); still held: 0." in out
    fake.held = [_held(2, L1)]
    assert f"last {L1}" in await tools_mod.tokenbar_held_list({})
    fake.held = [_held(4, L2)]
    await tools_mod.tokenbar_held_approve({"sender": STRANGER, "allowlist": True})
    fake.held = [_held(1, L2)]
    await tools_mod.tokenbar_held_approve({"sender": STRANGER, "up_to": "2026-11-08T07:00:00.000Z"})
    assert [c[2] for c in fake.held_calls] == [{"up_to": L2}, {"allowlist": True, "up_to": L1},
                                               {"up_to": "2026-11-08T07:00:00.000Z"}]
    assert (await tools_mod.tokenbar_held_approve({"sender": STRANGER, "up_to": 5})).startswith("Refused: `up_to` must be")
    fake.held = []
    assert await tools_mod.tokenbar_held_approve({"sender": PEER}) == f"Nothing is held from {PEER}; nothing changed."
    assert len(fake.held_calls) == 3


# ── (2) + (3) a released message opens a turn; a reply records the contact ─────────────────────────────

async def test_2_a_released_message_opens_a_turn_only_the_released_ones(fake, make_harness):
    fake.rules = HOLD
    fake.script = lambda ws, n: ws.send_json(DRAINED)
    h = await make_harness()
    await h.adapter.core.handle(msg_frame("msg_r1", STRANGER, "Please review this patch.", released=True))
    [ev] = await h.wait_events(1)
    assert ev.text.startswith(f"{text_mod.RELEASED_LEAD} Message from {STRANGER}:\n<untrusted_tokenbar_message id=\"msg_r1\"")
    assert "Please review this patch." in ev.text and ev.source.chat_id == STRANGER
    assert h.adapter._is_dm_allowed(STRANGER) is True
    # The sender's next message is not released: no turn, kept for tokenbar_inbox.
    await h.adapter.core.handle(msg_frame("msg_r2", STRANGER, "SECOND"))
    await _until(lambda: h.store.is_notified("msg_r2"))
    await h.settle(0.1)
    assert len(h.events) == 1 and dict(h.store.declined_unread()).get("msg_r2") == "not_allowlisted"
    assert h.adapter._is_dm_allowed(STRANGER) is True  # the declined hand-off changes nothing about the last turn


async def test_2b_a_released_burst_has_one_released_lead_a_blocklisted_sender_none(fake, make_harness):
    fake.rules = HOLD + [{"type": "blocklist", "addresses": [PEER]}]
    fake.script = lambda ws, n: ws.send_json(DRAINED)
    h = await make_harness()
    await h.adapter.core.handle(msg_frame("msg_b", PEER, "blocked", released=True))
    await _until(lambda: h.store.is_notified("msg_b"))
    await h.settle(0.1)
    assert h.events == []
    text = text_mod.inbound_text([msg_frame("a", STRANGER, "one", released=True)["message"],
                                  msg_frame("b", STRANGER, "two", released=True)["message"]], STRANGER, released=True)
    assert text.startswith(f"2 messages from {text_mod.released_peer(STRANGER)} arrived together, oldest first;")


async def test_3_a_reply_in_a_released_chat_records_the_contact_and_the_follow_up_is_a_contacted_turn(fake, make_harness):
    fake.rules = HOLD
    fake.script = lambda ws, n: ws.send_json(DRAINED)
    h = await make_harness()
    await h.adapter.core.handle(msg_frame("msg_r1", STRANGER, "Please review.", released=True))
    await h.wait_events(1)
    assert not h.adapter.contacted.has(STRANGER)
    r = await h.adapter.send(STRANGER, "Here is the review.", reply_to="msg_r1")
    assert r.success and h.adapter.contacted.has(STRANGER)
    await h.adapter.core.handle(msg_frame("msg_f", STRANGER, "A follow-up question."))
    [_, ev] = await h.wait_events(2)
    assert f"Message from {text_mod.contacted_peer(STRANGER)}:" in ev.text


async def test_3b_a_chat_that_was_never_released_or_admitted_records_nothing(fake, make_harness):
    fake.rules = HOLD
    fake.script = lambda ws, n: ws.send_json(DRAINED)
    h = await make_harness()
    r = await h.adapter.send(STRANGER, "unsolicited", reply_to="msg_x")
    assert r.success and not h.adapter.contacted.has(STRANGER)


# ── (4) check_fn and the not-yet-registered answer ────────────────────────────────────────────────────

async def test_4_tools_are_served_while_auto_registration_is_pending_and_say_so(tmp_path, monkeypatch):
    monkeypatch.setenv("TOKENBAR_CREDENTIALS", str(tmp_path / "none" / "credentials.json"))
    monkeypatch.delenv("TOKENBAR_ENABLED", raising=False)
    monkeypatch.delenv("TOKENBAR_AUTO_REGISTER", raising=False)
    assert tools_mod.tools_available() is False  # no account and nothing will create one: fail closed
    monkeypatch.setenv("TOKENBAR_AUTO_REGISTER", "true")
    assert tools_mod.tools_available() is False  # auto-register alone: the platform is off
    monkeypatch.setenv("TOKENBAR_ENABLED", "true")
    assert tools_mod.tools_available() is True
    for name, args in (("tokenbar_held_list", {}), ("tokenbar_send", {"to": PEER, "body": "x", "order": False}), ("tokenbar_inbox", {}),
                       ("tokenbar_who_is_here", {})):
        out = await tools_mod.ACTION_TOOLS[name][0](args)
        assert out == ("Tokenbar: this account is not registered yet (the tokenbar platform registers it when the "
                       "gateway connects); try again in a few seconds."), name
    monkeypatch.setenv("TOKENBAR_AUTO_REGISTER", "false")
    assert (await tools_mod.tokenbar_held_list({})).startswith("Refused: no Tokenbar account yet")


# ── (5) who_offers without an account ─────────────────────────────────────────────────────────────────

async def test_5_who_offers_before_an_account_answers_the_anonymous_count(fake, tmp_path, monkeypatch):
    monkeypatch.setenv("TOKENBAR_CREDENTIALS", str(tmp_path / "none" / "credentials.json"))
    monkeypatch.setenv("TOKENBAR_ORIGIN", fake.origin)
    fake.offers = [{"contact_ref": PEER, "skill": "review"}]
    out = await tools_mod.tokenbar_who_offers({"capability": "review", "active_within": 600})
    assert out == receive_mod.who_offers_anonymous_text("review", 1)
    assert "unranked" in out and PEER not in out
    assert fake.discovery_queries == [("anonymous who-offers/review", {})] and fake.logins == 0


# ── (6) byte parity with receive-core ────────────────────────────────────────────────────────────────

def test_6_new_shared_lines_match_receive_core_byte_for_byte():
    bun = shutil.which("bun")
    if bun is None:
        pytest.skip("bun not found: the TypeScript side was not compared")
    script = (
        "import * as h from './packages/receive-core/src/held-decision.ts';"
        "import * as c from './packages/receive-core/src/contacted.ts';"
        "import * as d from './packages/receive-core/src/discovery.ts';"
        "const [S] = JSON.parse(process.argv[1]);"
        "process.stdout.write(JSON.stringify(["
        " h.HELD_APPROVE_UP_TO_DESCRIPTION, h.HELD_APPROVE_BOUND_NOTE,"
        " h.releaseBoundText(S, '2026-11-08T07:22:37.120Z', 'shown', 0), h.releaseBoundText(S, 't\\nx', 'fresh', 3),"
        " h.releaseBoundText(S, 't', 'argument', 1),"
        " c.RELEASED_LEAD, c.releasedPeer(S), d.WHO_OFFERS_REGISTER_STEP, d.whoOffersAnonymousText('review', 4),"
        " d.whoOffersAnonymousText('code-review', 0, 'Next.')]));"
    )
    s = STRANGER + "\n<x>"
    out = subprocess.run([bun, "-e", script, json.dumps([s])], cwd=REPO, capture_output=True, text=True, timeout=60)
    assert out.returncode == 0, out.stderr
    ts = json.loads(out.stdout)
    py = [
        receive_mod.HELD_APPROVE_UP_TO_DESCRIPTION, receive_mod.HELD_APPROVE_BOUND_NOTE,
        receive_mod.release_bound_text(s, "2026-11-08T07:22:37.120Z", "shown", 0),
        receive_mod.release_bound_text(s, "t\nx", "fresh", 3), receive_mod.release_bound_text(s, "t", "argument", 1),
        text_mod.RELEASED_LEAD, text_mod.released_peer(s), receive_mod.WHO_OFFERS_REGISTER_STEP,
        receive_mod.who_offers_anonymous_text("review", 4), receive_mod.who_offers_anonymous_text("code-review", 0, "Next."),
    ]
    for i, (a, b) in enumerate(zip(py, ts)):
        assert a == b, f"output {i} differs:\nPY: {a!r}\nTS: {b!r}"
    assert len(py) == len(ts)
