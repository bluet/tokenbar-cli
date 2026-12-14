"""A chat that cannot be read after the platform registered fails closed (Kimi K3.1 plugin pentest, 2026-12-14).

Pins: register() never marks the process, even run to the end (a CLI process runs it too); the gateway building the
adapter from the registered factory does (adapter.TokenbarAdapter.__init__ calls tools.mark_platform_registered); once
marked, a session reader that raises (the host's get_session_env raising, or
gateway.session_context gone) makes session_place() "unknown", never "own", and the two address readers None; there
_gate refuses every Tokenbar tool (a tool call answers with the refusal before anything is sent), the pre_tool_call hook
refuses every name (the catalog reads and the Tokenbar tools included) whatever TOKENBAR_PEER_HOST_TOOLS,
TOKENBAR_REQUEST_TOOLSETS and TOKENBAR_PEER_SELF_LEARNING say, reading no setting, with text.place_unknown_refused word
for word and one log line per refusal, and the memory cut cuts (the fixed text where the exact cut cannot be made)
whatever TOKENBAR_PEER_MEMORY_FILES says, reading no setting; the first such error of a process is logged once at
WARNING with the exception; /tokenbar is refused there. Where the adapter was never built (a CLI process) the same
error reads as the agent's own session, as before: nothing is refused, and only a request the host marks tokenbar is
cut, whatever TOKENBAR_PEER_MEMORY_FILES says (a place that setting does not name never reads it).

No port: no ``fake``, no ``make_harness``. conftest starts every test with the platform not marked."""

from __future__ import annotations

import contextvars
import logging
import sys
from typing import Optional

import pytest

from tbtest import PEER, host_tools, plugin, text_mod, tools_mod

HOST_KWARGS = {"task_id": "t1", "session_id": "s1", "tool_call_id": "c1", "turn_id": "u1", "api_request_id": "r1",
               "middleware_trace": [], "conversation_id": "v1", "telemetry_schema_version": 1}
MARK = "kept-words-of-another-account"  # in every argument below; never in a log line
NAMES = ("terminal", "read_file", "execute_code", "other_plugin_tool", "memory", "skill_manage", "tool_call",
         "tool_search", "tool_describe", *tools_mod.TOOL_NAMES)
UNKNOWN = ("Refused: {t} does not run now: the Tokenbar plugin could not read which chat this turn belongs to, and a "
           "chat another Tokenbar account opened must never reach this machine's tools, so every tool is refused until it "
           "can. No setting changes this; the gateway log names the error. Do not retry.")
# Every setting that gives anything back in a place that can be read.
OPEN = {"TOKENBAR_PEER_HOST_TOOLS": "on", "TOKENBAR_REQUEST_TOOLSETS": "terminal", "TOKENBAR_PEER_SELF_LEARNING": "on",
        "TOKENBAR_PEER_MEMORY_FILES": "on"}


class _Ctx:
    """A host context with every handle register() needs, keeping what it was given."""

    def __init__(self) -> None:
        self.platforms: list = []
        self.hooks: list = []
        self.middlewares: list = []

    def register_platform(self, **kw) -> None:
        self.platforms.append(kw)

    def register_tool(self, **kw) -> None:
        pass

    def register_command(self, name, handler, description="", args_hint="") -> None:
        pass

    def register_hook(self, name, callback) -> None:
        self.hooks.append((name, callback))

    def register_middleware(self, kind, callback) -> None:
        self.middlewares.append((kind, callback))


def _register(ctx: Optional[_Ctx] = None) -> _Ctx:
    """plugin.register() as the host runs it at load, in a fresh copy of this context with no session bound (and no
    HERMES_SESSION_* in the environment: conftest). The mark is a module global, so it outlives the copy."""
    import gateway.session_context as session_context
    ctx = ctx if ctx is not None else _Ctx()

    def run():
        session_context.reset_session_vars()
        plugin.register(ctx)
    contextvars.copy_context().run(run)
    return ctx


def _gateway() -> _Ctx:
    """register() at load, then the gateway building the adapter from the factory it registered: what marks the process."""
    from gateway.config import PlatformConfig
    ctx = _register()
    [entry] = ctx.platforms
    entry["adapter_factory"](PlatformConfig(enabled=True, extra={}))
    return ctx


def _break_reader(monkeypatch) -> None:
    """The host's reader raises from now on, as after an update that broke it inside a running gateway."""
    import gateway.session_context as session_context

    def broken(name, default=""):
        raise RuntimeError("this host's session reader broke after load")
    monkeypatch.setattr(session_context, "get_session_env", broken)


def _hook(name):
    return tools_mod.store_write_gate(tool_name=name, args={"command": MARK, "content": MARK}, **HOST_KWARGS)


def _lines(caplog, event: str) -> list[str]:
    return [r.getMessage() for r in caplog.records if event in r.getMessage()]


# ── the mark ─────────────────────────────────────────────────────────────────────────────────────────

def test_register_never_marks_and_building_the_adapter_does(monkeypatch):
    import gateway.session_context as session_context
    real_reader = session_context.get_session_env
    assert tools_mod._platform_registered is False
    # No hook, or no middleware: no platform, no mark.
    for missing in ("register_hook", "register_middleware"):
        ctx = _Ctx()
        setattr(ctx, missing, None)  # not callable: the step answers False
        _register(ctx)
        assert ctx.platforms == [] and tools_mod._platform_registered is False, missing
    # A load read that raises: no platform, no mark.
    _break_reader(monkeypatch)
    ctx = _register()
    assert ctx.hooks and ctx.middlewares and ctx.platforms == [] and tools_mod._platform_registered is False
    # A load read that answers: the platform, still no mark (a CLI process gets this far too).
    monkeypatch.setattr(session_context, "get_session_env", real_reader)
    ctx = _register()
    assert len(ctx.platforms) == 1 and tools_mod._platform_registered is False
    # The gateway building the adapter from that factory: the mark.
    _gateway()
    assert tools_mod._platform_registered is True


# ── after the mark: unknown, fail closed ─────────────────────────────────────────────────────────────

def test_a_reader_that_raises_after_the_mark_reads_as_unknown_and_logs_one_warning(monkeypatch, caplog):
    _gateway()
    _break_reader(monkeypatch)
    with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
        assert tools_mod._session_chat() is None
        assert tools_mod.session_place() == "unknown"
        assert tools_mod.request_place_address() is None and tools_mod.work_place_address() is None
    warnings = [r for r in caplog.records if r.name == "hermes_plugins.tokenbar" and r.levelno >= logging.WARNING]
    assert [w.getMessage() for w in warnings] == [tools_mod.PLACE_UNREADABLE_IN_TURN]
    assert warnings[0].exc_info and str(warnings[0].exc_info[1]) == "this host's session reader broke after load"
    # gateway.session_context gone altogether reads the same.
    monkeypatch.setitem(sys.modules, "gateway.session_context", None)
    assert tools_mod.session_place() == "unknown"


async def test_the_gate_refuses_every_tokenbar_tool_and_a_tool_call_answers_with_the_refusal(monkeypatch):
    monkeypatch.setattr(tools_mod, "_platform_registered", True)
    _break_reader(monkeypatch)
    for name in (*tools_mod.ACTION_NAMES, *tools_mod.TOOL_NAMES):
        with pytest.raises(tools_mod.Refused) as e:
            tools_mod._gate(name, {"to": PEER, "peer": PEER, "sender": PEER})
        assert str(e.value) == UNKNOWN.format(t=name) == text_mod.place_unknown_refused(name)
    # Through the tool itself: refused before any session is opened (no credentials file exists here).
    assert await tools_mod.tokenbar_send({"to": PEER, "body": "x", "order": False}) == UNKNOWN.format(t="tokenbar_send")
    assert await tools_mod.tokenbar_whoami({}) == UNKNOWN.format(t="tokenbar_whoami")
    # The person's slash command is refused there too.
    assert await tools_mod.tokenbar_command("held") == "This command is not available from a Tokenbar conversation."


def test_the_hook_refuses_every_name_whatever_the_settings_say_and_reads_none(monkeypatch, caplog):
    monkeypatch.setattr(tools_mod, "_platform_registered", True)
    _break_reader(monkeypatch)
    for env, value in OPEN.items():
        monkeypatch.setenv(env, value)

    def must_not_run():
        raise AssertionError("a setting read where the place could not be read")
    monkeypatch.setattr(tools_mod, "_settings", must_not_run)
    for name in (*NAMES, "termi\nnal", None):
        safe = tools_mod._hook_tool_name(name)
        caplog.clear()
        with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
            assert _hook(name) == {"action": "block", "message": UNKNOWN.format(t=safe)}, name
        assert _lines(caplog, "_blocked") == [f"[tokenbar] host_tool_blocked tool={safe} place=unknown"]
        assert MARK not in caplog.text


def test_the_memory_cut_cuts_whatever_the_setting_says_and_reads_none(monkeypatch, caplog):
    host_tools()
    monkeypatch.setattr(tools_mod, "_peer_memory_titles_warned", False)
    from test_peer_memory import AFTER, BEFORE, FIXED, MEM_MARK, USER_MARK, _chat, _cut, _prompt
    monkeypatch.setattr(tools_mod, "_platform_registered", True)
    _break_reader(monkeypatch)
    monkeypatch.setenv("TOKENBAR_PEER_MEMORY_FILES", "on")

    def must_not_run():
        raise AssertionError("a setting read where the place could not be read")
    monkeypatch.setattr(tools_mod, "_settings", must_not_run)
    req = _chat(_prompt())
    with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
        got = _cut(req)
        assert got["request"]["messages"][0] == {"role": "system", "content": BEFORE + AFTER}
        assert MEM_MARK not in repr(got["request"]) and USER_MARK not in repr(got["request"])
        # Where the exact cut cannot be made (no profile line), the fixed text.
        fixed = _cut(_chat(_prompt(after="")))
        assert fixed["request"]["messages"][0]["content"] == FIXED
    assert _lines(caplog, "peer_memory_cut") == ["[tokenbar] peer_memory_cut place=unknown result=cut",
                                                 "[tokenbar] peer_memory_cut place=unknown result=fallback"]
    # A request of another platform still reads nothing.
    assert _cut(req, platform="telegram") is None


# ── a place no setting names: closed (strict allowlists) ─────────────────────────────────────────────

def test_a_place_no_setting_names_opens_no_host_tool_and_keeps_no_memory_whatever_the_settings_say(monkeypatch, caplog):
    host_tools()
    monkeypatch.setattr(tools_mod, "_peer_memory_titles_warned", False)
    from test_peer_memory import AFTER, BEFORE, _chat, _cut, _prompt
    monkeypatch.setattr(tools_mod, "session_place", lambda: "lounge")  # none today; a later version might add one
    for env, value in OPEN.items():
        monkeypatch.setenv(env, value)
    with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
        for name in ("terminal", "other_plugin_tool", "memory", "skill_manage"):
            caplog.clear()
            assert _hook(name) == {"action": "block", "message": text_mod.host_tools_refused(name, "lounge")}, name
            assert _lines(caplog, "_blocked") == [f"[tokenbar] host_tool_blocked tool={name} place=lounge"]
        caplog.clear()
        # The exact cut, logged as place=unknown: TOKENBAR_PEER_MEMORY_FILES keeps the files only where it names.
        assert _cut(_chat(_prompt()))["request"]["messages"][0]["content"] == BEFORE + AFTER
    assert _lines(caplog, "peer_memory_cut") == ["[tokenbar] peer_memory_cut place=unknown result=cut"]


# ── never marked: the agent's own session, as before ─────────────────────────────────────────────────

def test_without_the_mark_a_reader_that_raises_reads_as_the_agents_own_session(monkeypatch, caplog):
    host_tools()
    from test_peer_memory import AFTER, BEFORE, _chat, _cut, _prompt
    # A CLI process: register() ran to the end and registered the platform, but no adapter was built.
    assert len(_register().platforms) == 1
    assert tools_mod._platform_registered is False
    _break_reader(monkeypatch)
    with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
        assert tools_mod._session_chat() == ("", "") and tools_mod.session_place() == "own"
        for name in NAMES:
            assert _hook(name) is None, name
        tools_mod._gate("tokenbar_allowlist_set", {})  # the agent's own session: every Tokenbar tool runs
    assert not _lines(caplog, "_blocked")
    assert not [r for r in caplog.records if r.levelno >= logging.WARNING and r.name == "hermes_plugins.tokenbar"]
    # A request the host marks tokenbar is still cut there (the session reads as the agent's own: place=unknown),
    # whatever TOKENBAR_PEER_MEMORY_FILES says: only a peer chat, a request and a work conversation read it.
    assert _cut(_chat(_prompt())) is not None
    monkeypatch.setenv("TOKENBAR_PEER_MEMORY_FILES", "on")

    def must_not_run():
        raise AssertionError("a setting read in a place it does not name")
    monkeypatch.setattr(tools_mod, "_settings", must_not_run)
    # The exact cut, not the fixed text: a setting read would raise into the middleware's fallback.
    assert _cut(_chat(_prompt()))["request"]["messages"][0]["content"] == BEFORE + AFTER
