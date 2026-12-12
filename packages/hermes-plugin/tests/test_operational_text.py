"""Hermes' own failure and operational text never reaches a peer; the agent's real answers do. Every template is
rendered from Hermes' live catalog (agent.i18n) and agent/turn_failure_copy.py, so a catalog change is tested as
shipped, not as a copy. Also the first-session onboarding note (gateway/run_turn_prepare.py
_hmwa_first_contact_notes)."""

from __future__ import annotations

import string

import pytest

from fake_tokenbar import DRAINED, msg_frame
from tbtest import PEER, adapter_mod, text_mod

from agent import turn_failure_copy as tfc  # noqa: E402
from agent.i18n import DEFAULT_LANGUAGE, _load_catalog, t  # noqa: E402

ALLOW_PEER = [{"type": "allowlist", "addresses": [PEER], "on_miss": "hold"}]
CATALOG_KEYS = adapter_mod._wanted_keys(_load_catalog(DEFAULT_LANGUAGE))
SAMPLES = {
    "error_type": "PermissionError", "error_detail": "[Errno 13] Permission denied: '/home/x/.hermes/state.db'",
    "reason": ": Response truncated due to output length limit", "window": "4h 12m", "path": "/srv/gone",
    "relogin": "hermes auth add nous", "hours": 3, "kind": "image", "file_name": "chart.png", "platform": "Tokenbar",
    "sethome_cmd": "/sethome", "hint": t("gateway.errors.hint_auth", relogin="hermes auth add nous"),
    "model": "vendor/model-x", "label": "OpenRouter", "attempts": 3, "detail": "KeyError: 'choices'",
    "resume": " (CLI: `hermes --resume s1`)", "tokens": 41234, "limit": 90,
}


def _render(template: str) -> str:
    fields = {f for _, f, _, _ in string.Formatter().parse(template) if f}
    return template.format(**{f: SAMPLES.get(f, "sample") for f in fields})


def _suffix_bodies() -> list[tuple[str, str]]:
    """(expected key, body) for the texts Hermes appends after a reply."""
    failed = t("gateway.errors.generic_failed")
    return [
        ("turn_failure_copy.FAILED_TURN_NOTICE", tfc.FAILED_TURN_NOTICE),
        ("turn_failure_copy.FAILED_TURN_NOTICE", f"{failed}\n\n{tfc.FAILED_TURN_NOTICE}"),  # run_turn.py:322
        ("turn_failure_copy.PARTIAL_FAILED_TURN_NOTICE",  # run_turn_persistence._hmwa_agent_error_reply
         f"{t('gateway.errors.generic_failed_with_hint', hint=t('gateway.errors.hint_rate_limited'))}\n\n"
         f"{tfc.PARTIAL_FAILED_TURN_NOTICE}"),
        ("turn_failure_copy.FAILED_TURN_NOTICE",  # the loop's provider copy on a failed turn
         f"{tfc.exhausted_copy('rate_limit', label='OpenRouter', attempts=3, summary='HTTP 429')}\n\n"
         f"{tfc.FAILED_TURN_NOTICE}"),
        ("turn_failure_copy.AUTOMATION_INTERRUPTED_NOTICE", tfc.AUTOMATION_INTERRUPTED_NOTICE),
        ("gateway.session.auto_reset_context_exhausted",
         t("gateway.errors.context_overflow") + t("gateway.session.auto_reset_context_exhausted")),
    ]


async def _send_all(h, bodies):
    for body in bodies:
        r = await h.adapter.send(PEER, body, reply_to="msg_1")
        assert r.success, body


def test_the_suppression_set_covers_the_catalog():
    errors = [k for k in CATALOG_KEYS if k.startswith("gateway.errors.")]
    assert len(errors) >= 20 and "gateway.errors.generic_failed_with_hint" in errors
    assert set(adapter_mod.NOTIFY_KEYS) <= set(CATALOG_KEYS)
    assert not any(k.startswith(adapter_mod.ERROR_FRAGMENTS) for k in CATALOG_KEYS)
    keys = {tpl.key for tpl in adapter_mod._operational_templates(adapter_mod._active_language())}
    assert set(CATALOG_KEYS) <= keys
    assert {f"turn_failure_copy.site.{c}" for c in tfc._SITE_COPY} <= keys


@pytest.mark.parametrize("key", CATALOG_KEYS)
async def test_every_catalog_failure_text_is_never_posted_and_logs_its_key(fake, make_harness, caplog, key):
    h = await make_harness()
    body = _render(t(key))
    if key in adapter_mod.SUFFIX_KEYS:
        body = "Your answer." + body
    with caplog.at_level("INFO", logger="hermes_plugins.tokenbar"):
        await _send_all(h, [body])
    assert fake.posts == []
    assert f"operational_notice_suppressed key={key} " in caplog.text
    assert body.strip().splitlines()[0] not in caplog.text  # the key is logged, never the body


async def test_the_detailed_turn_error_with_exception_type_and_detail_is_dropped(fake, make_harness, caplog):
    h = await make_harness()
    body = t("gateway.notify.turn_error_detailed", error_type="ConnectionResetError",
             error_detail="[Errno 54] Connection reset by peer (host 10.0.0.7:5432, /var/lib/hermes)")
    with caplog.at_level("INFO", logger="hermes_plugins.tokenbar"):
        await _send_all(h, [body, "  " + body + "\n"])
    assert fake.posts == []
    assert caplog.text.count("operational_notice_suppressed key=gateway.notify.turn_error_detailed") == 2
    assert "10.0.0.7" not in caplog.text


async def test_failed_turn_compositions_and_loop_copy_are_dropped(fake, make_harness, caplog):
    h = await make_harness()
    cases = _suffix_bodies() + [
        (f"turn_failure_copy.site.{code}", prefix + tfc.site_copy(code, **{**SAMPLES, "window": 200000}))
        for code in tfc._SITE_COPY for prefix in ("", "⚠️ ")
    ]
    for key, body in cases:
        caplog.clear()
        with caplog.at_level("INFO", logger="hermes_plugins.tokenbar"):
            await _send_all(h, [body])
        assert f"operational_notice_suppressed key={key} " in caplog.text, body
    assert fake.posts == []


async def test_a_real_answer_quoting_hermes_text_mid_reply_is_sent(fake, make_harness):
    h = await make_harness()
    answers = [
        f"Hermes printed '{t('gateway.notify.turn_error')}' once; the build is green now.",
        f"{t('gateway.errors.generic_failed')} That is what the CI bot said. The fix is in commit abc123.",
        f"The boundary row reads: {tfc.FAILED_TURN_NOTICE} It is display-only.",
        f"Summary:\n\n{tfc.FAILED_TURN_NOTICE}\n\nThat is all the log holds.",
        "x" * 2000 + tfc.site_copy("invalid_response", label="OpenRouter", attempts=3, detail="d"),
        "42",
    ]
    await _send_all(h, answers)
    assert [p["body"]["content"]["body"] for p in fake.posts] == [a.strip() for a in answers]


async def test_plain_fallback_prefix_is_stripped_and_the_reply_sent_once(fake, make_harness, caplog):
    h = await make_harness()
    reply = "The capital of Japan is **Tokyo**."
    with caplog.at_level("INFO", logger="hermes_plugins.tokenbar"):
        r = await h.adapter.send(PEER, t(adapter_mod.PLAIN_FALLBACK_KEY, content=reply), reply_to="msg_7")
        failed = t(adapter_mod.PLAIN_FALLBACK_KEY, content=t("gateway.notify.turn_error"))
        assert (await h.adapter.send(PEER, failed, reply_to="msg_8")).success
    assert r.success
    assert [p["body"]["content"]["body"] for p in fake.posts] == [reply]
    assert "plain_fallback_prefix_stripped" in caplog.text
    assert "operational_notice_suppressed key=gateway.notify.turn_error " in caplog.text


@pytest.mark.parametrize("diagnostics_visible, key", [(False, "gateway.notify.turn_error"),
                                                      (True, "gateway.notify.turn_error_detailed")])
async def test_hermes_notify_turn_error_posts_nothing_to_the_peer(fake, make_harness, caplog, monkeypatch,
                                                                  diagnostics_visible, key):
    # gateway/platforms/base.py _notify_turn_error, unpatched, on the TokenbarAdapter. The platform registers
    # suppress_warning_notifications, so Hermes picks the short variant; forcing diagnostics visible makes it
    # pick the detailed one (exception type and text).
    from gateway.platforms.base import BasePlatformAdapter
    from gateway.platforms.event import MessageEvent
    h = await make_harness()
    a = h.adapter
    assert a.warning_notifications_enabled() is False  # the registered display override, read by Hermes
    if diagnostics_visible:
        monkeypatch.setattr(a, "warning_notifications_enabled", lambda *_a, **_k: True)
    seen = []
    real_send = a.send

    async def spy(*args, **kwargs):
        seen.append(kwargs.get("content"))
        return await real_send(*args, **kwargs)

    monkeypatch.setattr(a, "send", spy)
    event = MessageEvent(text="What is 2+2?", source=a.build_source(chat_id=PEER, chat_type="dm", user_id=PEER),
                         message_id="msg_1")
    with caplog.at_level("INFO", logger="hermes_plugins.tokenbar"):
        await BasePlatformAdapter._notify_turn_error(a, event, RuntimeError("pool exhausted at /home/x/.hermes"))
    assert len(seen) == 1 and seen[0].startswith("Sorry, I encountered an error")  # Hermes did call send()
    assert ("RuntimeError" in seen[0]) == diagnostics_visible
    assert fake.posts == []
    assert f"operational_notice_suppressed key={key} " in caplog.text


# ── first-session onboarding note ────────────────────────────────────────────────────────────────────

class _Store:
    def __init__(self, answers):
        self.answers, self.calls = list(answers), 0

    def has_any_sessions(self):
        self.calls += 1
        return self.answers.pop(0)


async def test_hermes_adds_its_onboarding_note_to_a_first_peer_turn(make_harness, tmp_path, monkeypatch):
    # The reach: on an install with no session, Hermes appends agent/onboarding.py's note to a Tokenbar DM turn,
    # and the note asks for an introduction (or a profile offer) inside that same reply.
    from gateway.config import GatewayConfig
    from gateway.run import GatewayRunner
    monkeypatch.setenv("TOKENBAR_ENABLED", "true")
    h = await make_harness()
    runner = GatewayRunner(GatewayConfig(sessions_dir=tmp_path / "sessions"))
    source = h.adapter.build_source(chat_id=PEER, chat_name=PEER, chat_type="dm", user_id=PEER, user_name=PEER)
    notes: list[str] = []
    await runner._hmwa_first_contact_notes(source, [], notes)
    assert len(notes) == 1 and "very first message ever" in notes[0] and "introduc" in notes[0]
    # The plugin reads the same store Hermes gates on (set_session_store, wired by the gateway).
    h.adapter.set_session_store(runner.session_store)
    assert await h.adapter._first_session_possible() is True


async def test_peer_turn_carries_the_counter_line_only_while_no_session_exists(fake, make_harness):
    fake.rules = ALLOW_PEER
    fake.script = lambda ws, n: ws.send_json(DRAINED)
    h = await make_harness()
    store = _Store([False, True])
    h.adapter.set_session_store(store)
    frames = [msg_frame("msg_1", PEER, "What is 2+2?"), msg_frame("msg_2", PEER, "And 3+3?"),
              msg_frame("msg_3", PEER, "thanks", kind="notice")]
    for n, frame in enumerate(frames, 1):  # one turn each (handed back to back they merge into one burst)
        await h.adapter.core.handle(frame)
        await h.wait_events(n)
    first, second, notice = h.events
    assert first.text.endswith(text_mod.FIRST_CONTACT_LINE)
    assert text_mod.FIRST_CONTACT_LINE not in second.text and text_mod.FIRST_CONTACT_LINE not in notice.text
    assert store.calls == 2  # latched after the store reported an earlier session


async def test_no_session_store_means_no_counter_line(fake, make_harness):
    fake.rules = ALLOW_PEER
    fake.script = lambda ws, n: ws.send_json(DRAINED)
    h = await make_harness()
    await h.adapter.core.handle(msg_frame("msg_1", PEER, "hi"))
    [ev] = await h.wait_events(1)
    assert text_mod.FIRST_CONTACT_LINE not in ev.text
