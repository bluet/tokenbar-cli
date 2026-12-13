"""Hermes' own tools in a Tokenbar peer chat and the notices chat (TOKENBAR_PEER_HOST_TOOLS; steering "Host tools in
Hermes chats another account opened", 2026-11-28; the OpenClaw package's peerSessionHostTools).

Pins: by default a peer chat, the notices chat and a source with no chat id ask the host for ["tokenbar", "no_mcp"],
whatever TOKENBAR_PEER_SELF_LEARNING says, and with the setting on for None (the host's own list), the request
conversation unchanged either way; the setting is read as peer_self_learning is (on, true, yes, 1, a YAML 1.1 bare on;
the environment over platforms.tokenbar.extra) and is a key and a manifest entry right after the self-learning ones; the
host's resolver, called as the gateway calls it, holds none of Hermes' configurable tool sets for that list whatever
platform_toolsets.tokenbar says; the pre_tool_call hook refuses every tool there but tool_search, tool_describe and the
Tokenbar tools while the setting is off, memory and skill_manage included whatever self-learning says, with one log
line that names the tool (or "?") and the place and holds no argument; the agent's own session is not refused by it
and reads no setting, and the setting never reaches a request conversation (TOKENBAR_REQUEST_TOOLSETS decides there:
test_request_toolsets.py); an error while deciding refuses, and a place that could not be read gets its own text;
with the setting on every call passes but the store gate's two tools; the refusal texts word for word; the host's dispatch and a
thread started with propagate_context_to_thread from a peer turn get the refusal for terminal; no platform registers,
and one warning names the cause, when the context has no register_hook (HOOK_MISSING_NO_PLATFORM), when the hook step
raises (HOOK_FAILED_NO_PLATFORM, with the exception), and when the load check of the session reader raises, the host's
get_session_env raising or gateway.session_context not importable (PLACE_UNREADABLE_NO_PLATFORM, with the exception),
the tools, /tokenbar and the hook registered each time; a read answering empty values registers the platform.

No port: no ``fake``, no ``make_harness``. Every session binding runs inside a copied context (see
test_store_write_gate.py). The file passes when run alone: each import of a host module that loads the host's ``tools``
package (hermes_cli.tools_config, gateway.run) comes after tbtest.host_tools()."""

from __future__ import annotations

import contextvars
import logging
import sys
import threading
import types

import yaml

from tbtest import PEER, PLUGIN_DIR, adapter_mod, host_tools, plugin, text_mod, tools_mod

import hermes_plugins.tokenbar_test.settings as settings_mod  # noqa: E402

ENV = "TOKENBAR_PEER_HOST_TOOLS"
LEARN = "TOKENBAR_PEER_SELF_LEARNING"
TODAY = ["tokenbar", "no_mcp"]
MARK = "kept-words-of-another-account"  # in every argument below; never in a log line
HOST_KWARGS = {"task_id": "t1", "session_id": "s1", "tool_call_id": "c1", "turn_id": "u1", "api_request_id": "r1",
               "middleware_trace": [], "conversation_id": "v1", "telemetry_schema_version": 1}
STORE_REFUSED = ("Refused: skill and memory writes are off in Tokenbar chats and in the review of one, because another "
                 "account's words may be in this conversation. Reading skills is not refused. Only this agent's Hermes "
                 "config turns writes on (TOKENBAR_PEER_SELF_LEARNING=on), never a conversation. Do not retry.")
STORE_BLOCK = {"action": "block", "message": STORE_REFUSED}
PLACES = (("peer", PEER), ("notices", text_mod.NOTICES_CHAT_ID))
REQUEST_CHAT = text_mod.request_chat_id(PEER)
OTHER_TOOLS = ("terminal", "read_file", "execute_code", "delegate_task", "browser_exec", "clarify", "skills_list",
               "skill_view", "tool_call", "other_plugin_tool")


def _refused(tool: str, place: str) -> str:
    if place == "unknown":
        return (f"Refused: {tool} does not run now: the Tokenbar plugin could not read which chat this turn belongs to, "
                "and a chat another Tokenbar account opened must never reach this machine's tools, so every tool is "
                "refused until it can. No setting changes this; the gateway log names the error. Do not retry.")
    if place in ("request", "work"):
        return (f"Refused: {tool} does not run in this Tokenbar {place} conversation: another account's words can be "
                "in it, and this agent's Hermes setting TOKENBAR_REQUEST_TOOLSETS names no host tool set, so only the "
                "Tokenbar tools run here. Only this agent's Hermes config changes that, never a conversation. Do not "
                "retry.")
    if place == "notices":
        return (f"Refused: {tool} does not run in the Tokenbar notices chat: this agent's Hermes setting "
                "TOKENBAR_PEER_HOST_TOOLS keeps this machine's tools out of it. Decide held senders with the Tokenbar "
                "tools this chat holds.")
    return (f"Refused: {tool} does not run in this conversation: another Tokenbar account opened it, and this agent's "
            "Hermes setting TOKENBAR_PEER_HOST_TOOLS keeps this machine's tools out of it. Answer that account here in "
            "words.")


def _host_block(tool: str, place: str) -> dict:
    return {"action": "block", "message": _refused(tool, place)}


def _gate(tool_name, args=None):
    """The hook as the host calls it (hermes_cli.plugins: keyword arguments only)."""
    return tools_mod.store_write_gate(tool_name=tool_name, args=args if args is not None else {"content": MARK},
                                      **HOST_KWARGS)


def _bound(fn, platform="tokenbar", chat_id=PEER):
    """``fn()`` in a fresh copy of this context, with the session bound as the gateway binds a turn."""
    from gateway.session_context import reset_session_vars, set_session_vars

    def run():
        reset_session_vars()
        set_session_vars(platform=platform, chat_id=chat_id, session_id="s1")
        return fn()
    return contextvars.copy_context().run(run)


def _unbound(fn):
    """``fn()`` with no session ContextVar bound here (the environment is the fallback)."""
    from gateway.session_context import reset_session_vars

    def run():
        reset_session_vars()
        return fn()
    return contextvars.copy_context().run(run)


def _lines(caplog, event: str) -> list[str]:
    return [r.getMessage() for r in caplog.records if event in r.getMessage()]


def _adapter(**extra):
    from gateway.config import PlatformConfig
    return adapter_mod.TokenbarAdapter(PlatformConfig(enabled=True, extra=dict(extra)))


def _sources(a):
    request = a.build_source(chat_id=REQUEST_CHAT, chat_name=f"Tokenbar requests to {PEER}", chat_type="dm",
                             user_id="self@tokenbar.me", user_name="Tokenbar")
    peer = a.build_source(chat_id=PEER, chat_name=PEER, chat_type="dm", user_id=PEER, user_name=PEER)
    notices = a.build_source(chat_id=text_mod.NOTICES_CHAT_ID, chat_name="Tokenbar notices", chat_type="dm",
                             user_id="self@tokenbar.me", user_name="Tokenbar")
    no_chat = types.SimpleNamespace(chat_id=None)
    return request, peer, notices, no_chat


def _resolved(a, source, tokenbar_toolsets: list) -> list:
    """GatewayRunner._resolve_enabled_toolsets_for_source as tests/test_request_toolsets.py _resolved calls it, with
    ``platform_toolsets.tokenbar`` given."""
    host_tools()  # gateway.run loads the host's tools package: it must not find this plugin's tools.py
    from gateway.run import GatewayRunner
    runner = object.__new__(GatewayRunner)
    runner._delivery_adapter_for = lambda _source: a
    return GatewayRunner._resolve_enabled_toolsets_for_source(
        runner, {"platform_toolsets": {"tokenbar": list(tokenbar_toolsets)}}, source, "tokenbar")


class _HookCtx:
    """register_hook on the host's real PluginContext, keeping each handle so the test can release it."""

    def __init__(self, inner) -> None:
        self.inner, self.handles = inner, []

    def register_hook(self, name, callback):
        self.handles.append(self.inner.register_hook(name, callback))


# ── the list ─────────────────────────────────────────────────────────────────────────────────────────

def test_a_peer_chat_and_the_notices_chat_ask_for_tokenbar_and_no_mcp_by_default_whatever_self_learning_says(monkeypatch):
    for extra in ({}, {"peer_self_learning": "on"}, {"peer_self_learning": True}, {"request_toolsets": "terminal"},
                  {"approval": "agent"}, {"peer_host_tools": "off"}):
        a = _adapter(**extra)
        assert a.settings.peer_host_tools is False, extra
        _, peer, notices, no_chat = _sources(a)
        for source in (peer, notices, no_chat):
            assert a.toolsets_for_source(source) == TODAY, extra
    monkeypatch.setenv(LEARN, "on")
    a = _adapter()
    assert a.settings.peer_self_learning is True and a.settings.peer_host_tools is False
    for source in _sources(a)[1:]:
        assert a.toolsets_for_source(source) == TODAY
        assert a.toolsets_for_source(source)  # never empty: the host ignores an empty list


def test_on_gives_none_for_both_and_the_request_conversation_is_unchanged(monkeypatch):
    for extra in ({"peer_host_tools": "on"}, {"peer_host_tools": True}, {"peer_host_tools": "yes"}):
        a = _adapter(**extra)
        request, peer, notices, no_chat = _sources(a)
        assert a.toolsets_for_source(peer) is None, extra
        assert a.toolsets_for_source(notices) is None, extra
        assert a.toolsets_for_source(no_chat) is None, extra
        assert a.toolsets_for_source(request) == TODAY, extra
    a = _adapter(peer_host_tools="on", request_toolsets="terminal")
    request, peer, _, _ = _sources(a)
    assert a.toolsets_for_source(request) == ["tokenbar", "terminal", "no_mcp"]
    assert a.toolsets_for_source(peer) is None
    b = _adapter(request_toolsets="terminal")
    assert b.toolsets_for_source(_sources(b)[0]) == ["tokenbar", "terminal", "no_mcp"]
    # Through the environment, and read at gateway start: a change after the adapter was built is not read.
    monkeypatch.setenv(ENV, "on")
    c = _adapter()
    monkeypatch.setenv(ENV, "off")
    assert c.toolsets_for_source(_sources(c)[1]) is None
    d = _adapter()
    monkeypatch.setenv(ENV, "on")
    assert d.toolsets_for_source(_sources(d)[1]) == TODAY


# ── the setting ──────────────────────────────────────────────────────────────────────────────────────

def test_the_setting_reads_on_true_yes_1_and_a_yaml_on_as_on_and_anything_else_as_off(monkeypatch):
    from hermes_yaml import safe_load as host_yaml  # the host's YAML 1.1 reader of config.yaml

    def load(env=None, extra=None) -> bool:
        if env is None:
            monkeypatch.delenv(ENV, raising=False)
        else:
            monkeypatch.setenv(ENV, env)
        return settings_mod.Settings.load(extra or {}).peer_host_tools

    for raw in ("on", " ON ", "On", "true", "TRUE", "yes", "1"):
        assert load(env=raw) is True, raw
    for raw in ("off", "no", "0", "", "   ", "false", "enabled", "onn"):
        assert load(env=raw) is False, raw
    assert load() is False
    assert settings_mod.Settings.load({}).peer_host_tools is False

    assert host_yaml("peer_host_tools: on") == {"peer_host_tools": True}
    for doc, want in (("peer_host_tools: on", True), ("peer_host_tools: true", True), ("peer_host_tools: yes", True),
                      ("peer_host_tools: 'on'", True), ("peer_host_tools: '1'", True),
                      ("peer_host_tools: off", False), ("peer_host_tools: no", False),
                      ("peer_host_tools: '0'", False), ("peer_host_tools: ''", False), ("{}", False)):
        assert load(extra=host_yaml(doc)) is want, doc
    # The environment wins over the config extra, as for every key.
    assert load(env="off", extra={"peer_host_tools": True}) is False
    assert load(env="on", extra={"peer_host_tools": False}) is True
    # The hook reads the same: the environment over the config extra.
    monkeypatch.setattr(tools_mod, "config_extra", lambda: {"peer_host_tools": True})
    monkeypatch.setenv(ENV, "off")
    assert _bound(lambda: _gate("terminal")) == _host_block("terminal", "peer")
    monkeypatch.delenv(ENV)
    assert _bound(lambda: _gate("terminal")) is None

    # A key and a manifest entry, right after the self-learning ones.
    assert ("peer_host_tools", ENV, "on hands Tokenbar peer chats and the notices chat back to Hermes' own tool sets "
            "(default off)") in settings_mod.KEYS
    keys = [e for _, e, _ in settings_mod.KEYS]
    assert keys.index(ENV) == keys.index(LEARN) + 1
    manifest = yaml.safe_load((PLUGIN_DIR / "plugin.yaml").read_text())
    names = [e["name"] for e in manifest["optional_env"]]
    assert names.index(ENV) == names.index(LEARN) + 1
    entry = manifest["optional_env"][names.index(ENV)]
    assert entry["password"] is False and entry["description"] and entry["prompt"]
    learn = manifest["optional_env"][names.index(LEARN)]["description"]
    assert "(a peer chat, the notices chat, a request conversation, a work conversation)" in learn
    assert learn.endswith(" A peer chat and the notices chat hold these two tools only while TOKENBAR_PEER_HOST_TOOLS is "
                          "on, and a request or work conversation only while TOKENBAR_REQUEST_TOOLSETS names a tool set.")


# ── the host's resolver, called as the gateway calls it ──────────────────────────────────────────────

def test_the_resolver_holds_no_core_tool_set_in_a_peer_chat_or_the_notices_chat_whatever_platform_toolsets_says():
    host_tools()  # hermes_cli.tools_config imports from the host's tools package: it must not find this plugin's tools.py
    from hermes_cli.tools_config import _configurable_keys
    core = _configurable_keys()
    assert {"terminal", "file", "code_execution", "memory"} <= core  # the names this test means
    a = _adapter(peer_self_learning="on")
    _, peer, notices, _ = _sources(a)
    for source in (peer, notices):
        for configured in ([], ["terminal", "file"]):
            got = _resolved(a, source, configured)
            assert "tokenbar" in got, (configured, got)
            assert not core & set(got), (configured, got)
    # With the setting on, platform_toolsets.tokenbar decides again.
    b = _adapter(peer_host_tools="on")
    got = _resolved(b, _sources(b)[1], ["terminal", "file"])
    assert "terminal" in got and "file" in got


# ── the hook ─────────────────────────────────────────────────────────────────────────────────────────

def test_the_hook_refuses_every_other_tool_in_a_peer_chat_and_the_notices_chat_and_logs_its_name_only(caplog, monkeypatch):
    for place, chat in PLACES:
        assert _bound(tools_mod.session_place, chat_id=chat) == place
        for name in OTHER_TOOLS:
            caplog.clear()
            with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
                assert _bound(lambda: _gate(name, {"command": MARK, "code": MARK}), chat_id=chat) == _host_block(
                    name, place), (place, name)
            assert _lines(caplog, "host_tool_blocked") == [f"[tokenbar] host_tool_blocked tool={name} place={place}"]
            assert not _lines(caplog, "store_write_blocked")
            assert MARK not in caplog.text
        # A name that is not a plain name of 1 to 64 characters is named and logged as "?".
        for name in ("termi\nnal", "", None, 5, ["terminal"], "x" * 65, "a b"):
            caplog.clear()
            with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
                assert _bound(lambda: _gate(name, {"command": MARK}), chat_id=chat) == _host_block("?", place), name
            assert _lines(caplog, "host_tool_blocked") == [f"[tokenbar] host_tool_blocked tool=? place={place}"]
            assert "\n" not in caplog.records[-1].getMessage()
            assert MARK not in caplog.text
    # The same through the process environment, the host's fallback when no ContextVar is bound.
    monkeypatch.setenv("HERMES_SESSION_PLATFORM", "tokenbar")
    monkeypatch.setenv("HERMES_SESSION_CHAT_ID", PEER)
    assert _unbound(lambda: _gate("terminal")) == _host_block("terminal", "peer")
    monkeypatch.delenv("HERMES_SESSION_PLATFORM")
    monkeypatch.delenv("HERMES_SESSION_CHAT_ID")


def test_the_hook_passes_tool_search_tool_describe_and_every_tokenbar_tool_there(caplog, monkeypatch):
    assert tools_mod.PEER_CHAT_PASSES == frozenset({"tool_search", "tool_describe", *tools_mod.TOOL_NAMES})
    assert "tool_call" not in tools_mod.PEER_CHAT_PASSES

    def must_not_run():
        raise AssertionError("settings read for a name of the closed set")
    monkeypatch.setattr(tools_mod, "_settings", must_not_run)
    with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
        for _, chat in PLACES:
            for name in ("tool_search", "tool_describe", *tools_mod.TOOL_NAMES):
                assert _bound(lambda: _gate(name, {"query": MARK}), chat_id=chat) is None, (chat, name)
    assert not _lines(caplog, "_blocked")


def test_memory_and_skill_manage_get_the_host_tools_refusal_there_whatever_self_learning_says_and_the_store_refusal_once_host_tools_are_on(
        caplog, monkeypatch):
    for learn in (None, "off", "on"):
        if learn is None:
            monkeypatch.delenv(LEARN, raising=False)
        else:
            monkeypatch.setenv(LEARN, learn)
        for place, chat in PLACES:
            for name in ("memory", "skill_manage"):
                assert _bound(lambda: _gate(name, {"action": "add", "content": MARK}), chat_id=chat) == _host_block(
                    name, place), (learn, place, name)
    monkeypatch.setenv(ENV, "on")
    monkeypatch.delenv(LEARN, raising=False)
    caplog.clear()
    with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
        for place, chat in PLACES:
            for name in ("memory", "skill_manage"):
                assert _bound(lambda: _gate(name, {"action": "add", "content": MARK}), chat_id=chat) == STORE_BLOCK
    assert _lines(caplog, "store_write_blocked") == [f"[tokenbar] store_write_blocked tool={n} place={p}"
                                                     for p, _ in PLACES for n in ("memory", "skill_manage")]
    assert not _lines(caplog, "host_tool_blocked")
    monkeypatch.setenv(LEARN, "on")
    for _, chat in PLACES:
        assert _bound(lambda: _gate("memory"), chat_id=chat) is None
        assert _bound(lambda: _gate("skill_manage"), chat_id=chat) is None


def test_the_agents_own_sessions_are_not_refused_and_read_no_setting_and_the_setting_never_reaches_a_request_conversation(
        caplog, monkeypatch):
    names = (*OTHER_TOOLS, "memory", "skill_manage", "tool_search", "tokenbar_send", "termi\nnal", None)

    real_settings = tools_mod._settings

    def must_not_run():
        raise AssertionError("a setting read in the agent's own session")
    monkeypatch.setattr(tools_mod, "_settings", must_not_run)
    with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
        for name in names:
            assert _bound(lambda: _gate(name), platform="telegram", chat_id="123") is None, name
            assert _bound(lambda: _gate(name), platform="cli", chat_id="") is None, name
            assert _unbound(lambda: _gate(name)) is None, name
        # A request conversation: the closed set passes there too, reading no setting.
        for name in ("tool_search", "tool_describe", "tokenbar_send"):
            assert _bound(lambda: _gate(name), chat_id=REQUEST_CHAT) is None, name
    assert not _lines(caplog, "_blocked")
    monkeypatch.setattr(tools_mod, "_settings", real_settings)
    # TOKENBAR_PEER_HOST_TOOLS, off or on, changes nothing there: TOKENBAR_REQUEST_TOOLSETS decides.
    for host in ("off", "on"):
        monkeypatch.setenv(ENV, host)
        monkeypatch.delenv("TOKENBAR_REQUEST_TOOLSETS", raising=False)
        assert _bound(lambda: _gate("memory"), chat_id=REQUEST_CHAT) == _host_block("memory", "request")
        assert _bound(lambda: _gate("terminal"), chat_id=REQUEST_CHAT) == _host_block("terminal", "request")
        monkeypatch.setenv("TOKENBAR_REQUEST_TOOLSETS", "terminal")
        assert _bound(lambda: _gate("memory"), chat_id=REQUEST_CHAT) == STORE_BLOCK
        assert _bound(lambda: _gate("terminal"), chat_id=REQUEST_CHAT) is None


def test_an_error_while_deciding_refuses_with_the_host_tools_text_or_the_store_text(caplog, monkeypatch):
    real_settings = tools_mod._settings

    def broken():
        raise RuntimeError("config unreadable")
    monkeypatch.setattr(tools_mod, "_settings", broken)
    with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
        assert _bound(lambda: _gate("terminal")) == _host_block("terminal", "peer")
        assert _bound(lambda: _gate("memory"), chat_id=text_mod.NOTICES_CHAT_ID) == _host_block("memory", "notices")
        assert _bound(lambda: _gate("memory"), chat_id=REQUEST_CHAT) == STORE_BLOCK
        # Since the pentest a host tool there needs a setting too, so an error refuses it with the host-tools text.
        assert _bound(lambda: _gate("terminal"), chat_id=REQUEST_CHAT) == _host_block("terminal", "request")
        assert _bound(lambda: _gate("tool_search"), chat_id=REQUEST_CHAT) is None  # decided without a setting
    assert _lines(caplog, "_blocked") == ["[tokenbar] host_tool_blocked tool=terminal place=peer",
                                          "[tokenbar] host_tool_blocked tool=memory place=notices",
                                          "[tokenbar] store_write_blocked tool=memory place=request",
                                          "[tokenbar] host_tool_blocked tool=terminal place=request"]
    monkeypatch.setattr(tools_mod, "_settings", real_settings)
    monkeypatch.setattr(tools_mod, "session_place", broken)
    caplog.clear()
    with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
        assert _bound(lambda: _gate("memory")) == _host_block("memory", "unknown")
    assert _lines(caplog, "_blocked") == ["[tokenbar] host_tool_blocked tool=memory place=unknown"]
    assert _refused("memory", "unknown") == text_mod.place_unknown_refused("memory") != _refused("memory", "peer")


def test_on_passes_every_call_and_leaves_the_store_gate_as_it_was(caplog, monkeypatch):
    monkeypatch.setenv(ENV, "on")
    with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
        for _, chat in PLACES:
            for name in (*OTHER_TOOLS, "tool_search", "tokenbar_send", "termi\nnal", "", None):
                assert _bound(lambda: _gate(name), chat_id=chat) is None, (chat, name)
            for name in ("memory", "skill_manage"):
                assert _bound(lambda: _gate(name), chat_id=chat) == STORE_BLOCK, (chat, name)
    assert not _lines(caplog, "host_tool_blocked")
    monkeypatch.setenv(LEARN, "on")
    for _, chat in PLACES:
        assert _bound(lambda: _gate("memory"), chat_id=chat) is None


def test_the_refusal_names_the_tool_and_the_setting_and_speaks_of_no_check_or_payment():
    notices = ("Refused: terminal does not run in the Tokenbar notices chat: this agent's Hermes setting "
               "TOKENBAR_PEER_HOST_TOOLS keeps this machine's tools out of it. Decide held senders with the Tokenbar "
               "tools this chat holds.")
    peer = ("Refused: terminal does not run in this conversation: another Tokenbar account opened it, and this agent's "
            "Hermes setting TOKENBAR_PEER_HOST_TOOLS keeps this machine's tools out of it. Answer that account here in "
            "words.")
    assert text_mod.host_tools_refused("terminal", "notices") == notices
    assert text_mod.host_tools_refused("terminal", "peer") == peer
    # A place that could not be read, and a request or work conversation, each have a text of their own.
    assert text_mod.host_tools_refused("terminal", "unknown") == _refused("terminal", "unknown")
    assert text_mod.place_unknown_refused("terminal") == _refused("terminal", "unknown")
    for place in ("request", "work"):
        assert text_mod.host_tools_refused("terminal", place) == _refused("terminal", place)
        assert "TOKENBAR_REQUEST_TOOLSETS" in _refused("terminal", place)
        assert "TOKENBAR_PEER_HOST_TOOLS" not in _refused("terminal", place)
    for text in (notices, peer):
        assert "terminal" in text and "TOKENBAR_PEER_HOST_TOOLS" in text
        low = text.lower()
        assert not any(w in low for w in ("check", "pay", "beer", "verif"))


def test_the_hosts_dispatch_returns_the_refusal_for_terminal_in_a_peer_chat():
    """The host's own dispatch of a pre_tool_call block (hermes_cli.plugins.resolve_pre_tool_block), with the plugin's
    hook registered through the host's PluginContext, at the default. Every handle is released."""
    host_tools()
    from hermes_cli.plugins import PluginContext, get_plugin_manager, resolve_pre_tool_block
    from hermes_cli.plugins_manifest import PluginManifest
    manager = get_plugin_manager()
    ctx = _HookCtx(PluginContext(PluginManifest(name="tokenbar", path=str(PLUGIN_DIR), source="user", kind="platform"),
                                 manager))
    assert tools_mod.register_hooks(ctx) is True
    try:
        assert len(ctx.handles) == 1
        got = {
            "peer terminal": _bound(lambda: resolve_pre_tool_block("terminal", {"command": MARK}, session_id="s1")),
            "notices terminal": _bound(lambda: resolve_pre_tool_block("terminal", {"command": MARK}, session_id="s1"),
                                       chat_id=text_mod.NOTICES_CHAT_ID),
            "peer tool_search": _bound(lambda: resolve_pre_tool_block("tool_search", {"query": "x"}, session_id="s1")),
            "unbound terminal": _unbound(lambda: resolve_pre_tool_block("terminal", {"command": MARK},
                                                                        session_id="s1")),
        }
    finally:
        for handle in ctx.handles:
            handle.dispose()
    assert tools_mod.store_write_gate not in manager._hooks.get("pre_tool_call", [])
    assert got["peer terminal"] == _refused("terminal", "peer")
    assert got["notices terminal"] == _refused("terminal", "notices")
    assert got["peer tool_search"] is None and got["unbound terminal"] is None


def test_the_hook_refuses_terminal_inside_a_thread_started_with_propagate_context_to_thread_from_a_peer_turn(caplog):
    """The host's background review starts its thread with propagate_context_to_thread; so does any thread the host
    copies a turn's context into. What a peer turn bound is what that thread's hook sees."""
    from gateway.session_context import set_session_vars
    host_tools()
    from tools.thread_context import propagate_context_to_thread
    seen: dict = {}

    def worker():
        seen["place"] = tools_mod.session_place()
        seen["terminal"] = _gate("terminal", {"command": MARK})
        seen["memory"] = _gate("memory", {"action": "add", "content": MARK})
        seen["tool_search"] = _gate("tool_search", {"query": "x"})

    def peer_turn():
        set_session_vars(platform="tokenbar", chat_id=PEER, session_id="s1")
        t = threading.Thread(target=propagate_context_to_thread(worker), daemon=True, name="bg-review")
        t.start()
        t.join(10)
        assert not t.is_alive()

    with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
        contextvars.copy_context().run(peer_turn)
    assert seen == {"place": "peer", "terminal": _host_block("terminal", "peer"),
                    "memory": _host_block("memory", "peer"), "tool_search": None}
    assert _lines(caplog, "_blocked") == ["[tokenbar] host_tool_blocked tool=terminal place=peer",
                                          "[tokenbar] host_tool_blocked tool=memory place=peer"]
    assert MARK not in caplog.text


# ── no hook, no platform ─────────────────────────────────────────────────────────────────────────────

class _NoHookCtx:
    def __init__(self) -> None:
        self.platforms: list[dict] = []
        self.tools: list[dict] = []
        self.commands: list[str] = []

    def register_platform(self, **kw) -> None:
        self.platforms.append(kw)

    def register_tool(self, **kw) -> None:
        self.tools.append(kw)

    def register_command(self, name, handler, description="", args_hint="") -> None:
        self.commands.append(name)


class _RaisingHookCtx(_NoHookCtx):
    def register_hook(self, name, callback) -> None:
        raise RuntimeError("this host's hooks are broken")


class _WorkingHookCtx(_NoHookCtx):
    def register_hook(self, name, callback) -> None:
        self.hooks = [*getattr(self, "hooks", []), (name, callback)]

    def register_middleware(self, kind, callback) -> None:  # the platform needs it too (test_peer_memory.py)
        self.middlewares = [*getattr(self, "middlewares", []), (kind, callback)]


def _plugin_warnings(caplog) -> list:
    return [r for r in caplog.records if r.name == "hermes_plugins.tokenbar" and r.levelno >= logging.WARNING]


def _assert_no_platform_but_the_rest(ctx, name: str) -> None:
    assert ctx.platforms == [], name
    assert [t["name"] for t in ctx.tools] == list(tools_mod.TOOL_NAMES), name
    assert ctx.commands == ["tokenbar", *tools_mod.OBJECT_COMMAND_NAMES], name


def test_register_without_register_hook_or_with_one_that_raises_registers_no_platform_and_logs_one_warning(caplog):
    assert plugin.HOOK_MISSING_NO_PLATFORM == (
        "Tokenbar: the tokenbar platform is not registered: this Hermes gave the plugin no pre_tool_call hook, which "
        "keeps another account's chats away from this machine's tools; update Hermes. The Tokenbar tools and /tokenbar "
        "still work in the agent's own sessions.")
    assert plugin.HOOK_FAILED_NO_PLATFORM == (
        "Tokenbar: the tokenbar platform is not registered: registering the plugin's pre_tool_call hook failed (the error "
        "is logged with this line), and that hook is what keeps another account's chats away from this machine's tools.")
    assert not hasattr(tools_mod, "STORE_WRITE_HOOK_MISSING")

    # No register_hook: the old warning, without an exception.
    caplog.clear()
    ctx = _NoHookCtx()
    with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
        plugin.register(ctx)
    _assert_no_platform_but_the_rest(ctx, "no register_hook")
    assert tools_mod._platform_registered is False  # no platform: a reader error still reads as the agent's own
    [w] = _plugin_warnings(caplog)
    assert w.getMessage() == plugin.HOOK_MISSING_NO_PLATFORM
    assert not w.exc_info
    assert tools_mod.register_hooks(_NoHookCtx()) is False

    # A register_hook that raises: the hook step failed, with the exception, and not the text of a missing hook.
    caplog.clear()
    ctx = _RaisingHookCtx()
    with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
        plugin.register(ctx)
    _assert_no_platform_but_the_rest(ctx, "register_hook raises")
    [w] = _plugin_warnings(caplog)
    assert w.getMessage() == plugin.HOOK_FAILED_NO_PLATFORM
    assert w.exc_info and w.exc_info[0] is RuntimeError and str(w.exc_info[1]) == "this host's hooks are broken"
    assert plugin.HOOK_MISSING_NO_PLATFORM not in caplog.text

    caplog.clear()
    ok = _WorkingHookCtx()
    with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
        plugin.register(ok)
    assert ok.hooks == [("pre_tool_call", tools_mod.store_write_gate)]
    assert len(ok.platforms) == 1 and ok.platforms[0]["name"] == "tokenbar"
    assert _plugin_warnings(caplog) == []


# ── no reader, no platform ───────────────────────────────────────────────────────────────────────────

PLACE_UNREADABLE = (
    "Tokenbar: the tokenbar platform is not registered: the plugin could not read which chat a turn belongs to on this "
    "Hermes (the error is logged with this line), and without that every chat would count as the agent's own; update the "
    "plugin or Hermes. The Tokenbar tools and /tokenbar still work in the agent's own sessions.")


def test_a_session_reader_that_raises_at_load_registers_no_platform_and_logs_one_warning_with_the_error(
        caplog, monkeypatch):
    import gateway.session_context as session_context
    assert plugin.PLACE_UNREADABLE_NO_PLATFORM == PLACE_UNREADABLE
    real_reader = session_context.get_session_env

    def broken_reader(name, default=""):
        raise RuntimeError("this host's session reader is broken")
    monkeypatch.setattr(session_context, "get_session_env", broken_reader)
    ctx = _WorkingHookCtx()
    with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
        plugin.register(ctx)
    _assert_no_platform_but_the_rest(ctx, "get_session_env raises")
    assert ctx.hooks == [("pre_tool_call", tools_mod.store_write_gate)]
    [w] = _plugin_warnings(caplog)
    assert w.getMessage() == PLACE_UNREADABLE
    assert w.exc_info and w.exc_info[0] is RuntimeError and str(w.exc_info[1]) == "this host's session reader is broken"
    # The gates' reader still answers ("", "") there: with no platform no chat of another account exists, and register()
    # never marked one (test_place_unknown.py pins the marked case).
    assert tools_mod._platform_registered is False
    assert tools_mod._session_chat() == ("", "") and tools_mod.session_place() == "own"
    monkeypatch.undo()
    assert session_context.get_session_env is real_reader


def test_a_session_context_that_cannot_be_imported_registers_no_platform_and_logs_one_warning_with_the_error(
        caplog, monkeypatch):
    import gateway.session_context as session_context
    monkeypatch.setitem(sys.modules, "gateway.session_context", None)  # the import raises ModuleNotFoundError
    ctx = _WorkingHookCtx()
    with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
        plugin.register(ctx)
    _assert_no_platform_but_the_rest(ctx, "gateway.session_context not importable")
    assert ctx.hooks == [("pre_tool_call", tools_mod.store_write_gate)]
    [w] = _plugin_warnings(caplog)
    assert w.getMessage() == PLACE_UNREADABLE
    assert w.exc_info and issubclass(w.exc_info[0], ImportError)
    monkeypatch.undo()
    assert sys.modules["gateway.session_context"] is session_context


def test_a_session_reader_answering_empty_values_at_load_registers_the_platform(caplog):
    def load():
        assert tools_mod.read_session_chat() == ("", "")  # no session bound, no HERMES_SESSION_* in the environment
        ctx = _WorkingHookCtx()
        plugin.register(ctx)
        return ctx
    assert tools_mod._platform_registered is False
    with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
        ctx = _unbound(load)
    # register() marks nothing (a CLI process runs it too); building the adapter does (test_place_unknown.py).
    assert tools_mod._platform_registered is False
    assert len(ctx.platforms) == 1 and ctx.platforms[0]["name"] == "tokenbar"
    assert ctx.hooks == [("pre_tool_call", tools_mod.store_write_gate)]
    assert [t["name"] for t in ctx.tools] == list(tools_mod.TOOL_NAMES)
    assert ctx.commands == ["tokenbar", *tools_mod.OBJECT_COMMAND_NAMES]
    assert _plugin_warnings(caplog) == []
