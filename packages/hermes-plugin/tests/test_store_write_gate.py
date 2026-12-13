"""Skill and memory writes in Hermes' Tokenbar chats (steering "Skill and memory writes in Hermes' Tokenbar chats",
2026-11-27; the OpenClaw package's skillWorkshopGate, packages/openclaw-plugin/src/tools.ts).

Pins: the plugin's pre_tool_call hook refuses skill_manage and memory, every action of each, in a peer chat, the
notices chat and a request conversation, with the exact refusal and one log line that holds no argument; any other
tool passes, and in the agent's own chat the hook reads no setting; nothing is refused in the agent's own chat, off the tokenbar platform,
with no platform bound, or with the platform cleared to ""; TOKENBAR_PEER_SELF_LEARNING read as auto_register is (on,
true, yes, 1, a YAML True) gives both back and any other value is off; an error while deciding refuses; the hook
refuses inside a thread started with the host's propagate_context_to_thread from a peer turn (the host's background
review starts its thread that way); registering it changes no resolved tool set; the host's own dispatch
(resolve_pre_tool_block) returns the refusal for memory and skill_manage in a session bound to the platform, and nothing
for skills_list or with no session bound; the gateway logs the setting once at start.

Since TOKENBAR_PEER_HOST_TOOLS (test_peer_host_tools.py) the same hook first refuses every host tool in a peer chat and
the notices chat while that setting is off, and since the Kimi K3.1 plugin pentest (2026-12-14; test_request_toolsets.py)
in a request conversation and a work conversation while TOKENBAR_REQUEST_TOOLSETS names no tool set; this file pins the
store gate alone, so every test here runs with both settings giving the host's tools back (_host_tools_given_back), and
an error while deciding is pinned in a request conversation, where the store text answers it. One test pins that with
TOKENBAR_REQUEST_TOOLSETS left empty the two store tools get the request conversation's host-tools text instead.

The host's ``tools`` package is imported by tbtest.host_tools, never by a bare ``import tools``: run alone with
``python -m pytest`` from this package's directory, that directory comes first on sys.path and ``tools`` would be this
plugin's own tools.py (ImportError at its relative import); in the whole suite an earlier test had imported the host's
package first.

Every session binding runs inside a copied context, so no test leaves a ContextVar set for the next one (the host's
get_session_env prefers a bound ContextVar, even "", over the environment)."""

from __future__ import annotations

import contextvars
import logging
import threading

import pytest
import yaml

from tbtest import PEER, PLUGIN_DIR, adapter_mod, host_tools, text_mod, tools_mod

import hermes_plugins.tokenbar_test.settings as settings_mod  # noqa: E402

ENV = "TOKENBAR_PEER_SELF_LEARNING"
HOST_ENV = "TOKENBAR_PEER_HOST_TOOLS"
REQUEST_ENV = "TOKENBAR_REQUEST_TOOLSETS"
REFUSED = ("Refused: skill and memory writes are off in Tokenbar chats and in the review of one, because another "
           "account's words may be in this conversation. Reading skills is not refused. Only this agent's Hermes config "
           "turns writes on (TOKENBAR_PEER_SELF_LEARNING=on), never a conversation. Do not retry.")
BLOCK = {"action": "block", "message": REFUSED}
MARK = "kept-words-of-another-account"  # in every argument below; never in a log line
CALLS = (
    ("skill_manage", {"action": "create", "name": "digest", "content": MARK}),
    ("skill_manage", {"action": "patch", "name": "digest", "old_string": "a", "new_string": MARK}),
    ("skill_manage", {"action": "delete", "name": MARK}),
    ("skill_manage", None),
    ("memory", {"action": "add", "content": MARK}),
    ("memory", {"action": "patch", "old_text": "a", "content": MARK}),
    ("memory", {"action": "remove", "old_text": MARK}),
    ("memory", None),
)
HOST_KWARGS = {"task_id": "t1", "session_id": "s1", "tool_call_id": "c1", "turn_id": "u1", "api_request_id": "r1",
               "middleware_trace": [], "conversation_id": "v1", "telemetry_schema_version": 1}


@pytest.fixture(autouse=True)
def _host_tools_given_back(_isolated_env, monkeypatch):
    """The store gate alone: a peer chat and the notices chat hand back to the host's tools (test_peer_host_tools.py
    pins the default, off), and a request conversation names a host tool set (test_request_toolsets.py pins the
    default, none)."""
    monkeypatch.setenv(HOST_ENV, "on")
    monkeypatch.setenv(REQUEST_ENV, "terminal")
    yield


def _gate(tool_name, args=None):
    """The hook as the host calls it (hermes_cli.plugins: keyword arguments only)."""
    return tools_mod.store_write_gate(tool_name=tool_name, args=args if args is not None else {}, **HOST_KWARGS)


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


PLACES = (("peer", PEER), ("notices", text_mod.NOTICES_CHAT_ID), ("request", text_mod.request_chat_id(PEER)))


def _blocked_lines(caplog) -> list[str]:
    return [r.getMessage() for r in caplog.records if "store_write_blocked" in r.getMessage()]


# ── the refusal ──────────────────────────────────────────────────────────────────────────────────────

def test_skill_manage_and_memory_are_refused_in_a_peer_chat_the_notices_chat_and_a_request_conversation(caplog, monkeypatch):
    assert tools_mod.STORE_WRITE_TOOLS == frozenset({"skill_manage", "memory"})
    assert text_mod.STORE_WRITE_REFUSED == REFUSED
    for place, chat in PLACES:
        assert _bound(tools_mod.session_place, chat_id=chat) == place
        for name, args in CALLS:
            caplog.clear()
            with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
                assert _bound(lambda: _gate(name, args), chat_id=chat) == BLOCK, (place, name, args)
            assert _blocked_lines(caplog) == [f"[tokenbar] store_write_blocked tool={name} place={place}"]
            assert MARK not in caplog.text
    # The same through the process environment, the host's fallback when no ContextVar is bound.
    monkeypatch.setenv("HERMES_SESSION_PLATFORM", "tokenbar")
    monkeypatch.setenv("HERMES_SESSION_CHAT_ID", PEER)
    assert _unbound(lambda: _gate("memory", {"action": "add", "content": MARK})) == BLOCK
    monkeypatch.delenv("HERMES_SESSION_PLATFORM")
    monkeypatch.delenv("HERMES_SESSION_CHAT_ID")

    # An error while deciding refuses: in a request conversation with the store text (in a peer chat and the notices
    # chat an error gets the host-tools text whatever TOKENBAR_PEER_HOST_TOOLS says: test_peer_host_tools.py).
    def broken():
        raise RuntimeError("config unreadable")
    monkeypatch.setattr(tools_mod, "_settings", broken)
    caplog.clear()
    with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
        assert _bound(lambda: _gate("skill_manage", {"action": "create", "content": MARK}),
                      chat_id=text_mod.request_chat_id(PEER)) == BLOCK
    assert _blocked_lines(caplog) == ["[tokenbar] store_write_blocked tool=skill_manage place=request"]


def test_with_request_toolsets_empty_both_store_tools_get_the_host_tools_text_of_a_request_or_work_conversation(
        caplog, monkeypatch):
    """The default (no host tool set named): the hook refuses both there as it refuses every host tool, with the text of
    that place and whatever TOKENBAR_PEER_SELF_LEARNING says; the store text and its log line never come
    (test_request_toolsets.py pins the other names)."""
    monkeypatch.delenv(REQUEST_ENV)
    for learn in (None, "on"):
        if learn is None:
            monkeypatch.delenv(ENV, raising=False)
        else:
            monkeypatch.setenv(ENV, learn)
        for place, chat in (("request", text_mod.request_chat_id(PEER)), ("work", text_mod.work_chat_id(PEER))):
            assert _bound(tools_mod.session_place, chat_id=chat) == place
            for name, args in CALLS:
                caplog.clear()
                with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
                    assert _bound(lambda: _gate(name, args), chat_id=chat) == {
                        "action": "block", "message": text_mod.host_tools_refused(name, place)}, (learn, place, name)
                assert _blocked_lines(caplog) == []
                assert [r.getMessage() for r in caplog.records if "host_tool_blocked" in r.getMessage()] == [
                    f"[tokenbar] host_tool_blocked tool={name} place={place}"]
                assert MARK not in caplog.text


def test_skill_view_and_skills_list_pass_in_a_peer_chat(caplog, monkeypatch):
    with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
        for name in ("skill_view", "skills_list", "read_file", "search_files", "terminal", "tokenbar_send", ""):
            assert _bound(lambda: _gate(name, {"name": MARK})) is None, name
        assert tools_mod.store_write_gate(None) is None
        assert tools_mod.store_write_gate(["memory"]) is None  # not a str: passes, never raises

    # In the agent's own chat the hook reads no setting, for any tool.
    def must_not_run():
        raise AssertionError("a setting read in the agent's own chat")
    monkeypatch.setattr(tools_mod, "_settings", must_not_run)
    for name in ("skill_view", "skills_list", "skill_manage", "memory", "terminal"):
        assert _bound(lambda: _gate(name, {"name": "digest"}), platform="telegram", chat_id="123") is None, name
        assert _unbound(lambda: _gate(name)) is None, name
    assert _blocked_lines(caplog) == []


def test_nothing_is_refused_in_the_agents_own_chat_or_off_the_tokenbar_platform(monkeypatch, caplog):
    with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
        for name, args in CALLS:
            # Another platform: the agent's own chat.
            assert _bound(lambda: _gate(name, args), platform="telegram", chat_id="123") is None, name
            assert _bound(lambda: _gate(name, args), platform="cli", chat_id="") is None, name
            # No platform bound: neither a ContextVar nor the environment (conftest clears HERMES_SESSION_*).
            assert _unbound(tools_mod.session_place) == "own"
            assert _unbound(lambda: _gate(name, args)) is None, name

        # A ContextVar cleared to "" masks the environment: the host's get_session_env answers "", so "own".
        from gateway.session_context import clear_session_vars, set_session_vars
        monkeypatch.setenv("HERMES_SESSION_PLATFORM", "tokenbar")
        monkeypatch.setenv("HERMES_SESSION_CHAT_ID", PEER)

        def cleared():
            tokens = set_session_vars(platform="tokenbar", chat_id=PEER, session_id="s1")
            clear_session_vars(tokens)
            return tools_mod.session_place(), _gate("skill_manage", {"action": "create"}), _gate("memory", {"action": "add"})
        assert contextvars.copy_context().run(cleared) == ("own", None, None)
    assert _blocked_lines(caplog) == []


# ── the setting ──────────────────────────────────────────────────────────────────────────────────────

def test_peer_self_learning_on_lets_both_through_any_other_value_is_off(monkeypatch):
    from hermes_yaml import safe_load as host_yaml  # the host's YAML 1.1 reader of config.yaml

    def load(env=None, extra=None) -> bool:
        if env is None:
            monkeypatch.delenv(ENV, raising=False)
        else:
            monkeypatch.setenv(ENV, env)
        return settings_mod.Settings.load(extra or {}).peer_self_learning

    def peer_answers():
        return [_bound(lambda: _gate(name, args)) for name, args in CALLS]

    for raw in ("on", " ON ", "On", "true", "TRUE", "yes", "1"):
        assert load(env=raw) is True, raw
        assert peer_answers() == [None] * len(CALLS), raw
    for raw in ("off", "no", "0", "", "   ", "false", "enabled", "onn"):
        assert load(env=raw) is False, raw
        assert peer_answers() == [BLOCK] * len(CALLS), raw
    assert load() is False
    assert settings_mod.Settings.load({}).peer_self_learning is False
    assert peer_answers() == [BLOCK] * len(CALLS)

    # config.yaml's platforms.tokenbar.extra: a bare YAML 1.1 on is a boolean True, and on; off and no are False.
    assert host_yaml("peer_self_learning: on") == {"peer_self_learning": True}
    for doc, want in (("peer_self_learning: on", True), ("peer_self_learning: true", True), ("peer_self_learning: yes", True),
                      ("peer_self_learning: 'on'", True), ("peer_self_learning: '1'", True),
                      ("peer_self_learning: off", False), ("peer_self_learning: no", False),
                      ("peer_self_learning: '0'", False), ("peer_self_learning: ''", False), ("{}", False)):
        extra = host_yaml(doc)
        assert load(extra=extra) is want, doc
        monkeypatch.setattr(tools_mod, "config_extra", lambda extra=extra: extra)
        assert peer_answers() == ([None] if want else [BLOCK]) * len(CALLS), doc
    # The environment wins over the config extra, as for every key.
    monkeypatch.setattr(tools_mod, "config_extra", lambda: {"peer_self_learning": True})
    monkeypatch.setenv(ENV, "off")
    assert peer_answers() == [BLOCK] * len(CALLS)
    assert load(env="off", extra={"peer_self_learning": True}) is False
    assert load(env="on", extra={"peer_self_learning": False}) is True

    # The name is a key and a manifest entry, right after the request setting.
    assert ("peer_self_learning", ENV) in [(k, e) for k, e, _ in settings_mod.KEYS]
    keys = [e for _, e, _ in settings_mod.KEYS]
    assert keys.index(ENV) == keys.index("TOKENBAR_REQUEST_TOOLSETS") + 1
    manifest = yaml.safe_load((PLUGIN_DIR / "plugin.yaml").read_text())
    names = [e["name"] for e in manifest["optional_env"]]
    assert names.index(ENV) == names.index("TOKENBAR_REQUEST_TOOLSETS") + 1
    entry = manifest["optional_env"][names.index(ENV)]
    assert entry["password"] is False and entry["description"] and entry["prompt"]


# ── the host's review thread ─────────────────────────────────────────────────────────────────────────

def test_the_hook_refuses_inside_a_thread_started_with_propagate_context_to_thread_from_a_peer_turn(caplog):
    """The host's background review starts its thread with propagate_context_to_thread (run_agent.py, the bg-review
    thread), and the host runs a pre_tool_call callback under a copy of the caller's context; so what a peer turn bound
    is what the review's hook sees. Whether the platform is still bound when the review starts is a gateway run's
    question, not this test's."""
    from gateway.session_context import set_session_vars
    host_tools()
    from tools.thread_context import propagate_context_to_thread
    seen: dict = {}

    def review():
        seen["place"] = tools_mod.session_place()
        seen["skill_manage"] = _gate("skill_manage", {"action": "create", "name": "digest", "content": MARK})
        seen["memory"] = _gate("memory", {"action": "add", "content": MARK})
        seen["skill_view"] = _gate("skill_view", {"name": "digest"})

    def peer_turn():
        set_session_vars(platform="tokenbar", chat_id=PEER, session_id="s1")
        t = threading.Thread(target=propagate_context_to_thread(review), daemon=True, name="bg-review")
        t.start()
        t.join(10)
        assert not t.is_alive()

    with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
        contextvars.copy_context().run(peer_turn)
    assert seen == {"place": "peer", "skill_manage": BLOCK, "memory": BLOCK, "skill_view": None}
    assert _blocked_lines(caplog) == ["[tokenbar] store_write_blocked tool=skill_manage place=peer",
                                      "[tokenbar] store_write_blocked tool=memory place=peer"]
    assert MARK not in caplog.text


# ── no tool list changes ─────────────────────────────────────────────────────────────────────────────

def _peer_source():
    from gateway.config import PlatformConfig
    a = adapter_mod.TokenbarAdapter(PlatformConfig(enabled=True, extra={}))
    return a, a.build_source(chat_id=PEER, chat_name=PEER, chat_type="dm", user_id=PEER, user_name=PEER)


def _resolved(a, source, tokenbar_toolsets: list) -> list:
    """GatewayRunner._resolve_enabled_toolsets_for_source as tests/test_request_toolsets.py _resolved calls it, with
    ``platform_toolsets.tokenbar`` given."""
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


def test_the_hook_never_adds_a_tool_the_resolved_tool_sets_for_web_and_empty_are_unchanged():
    from hermes_cli.plugins import PluginContext, get_plugin_manager
    from hermes_cli.plugins_manifest import PluginManifest
    a, peer = _peer_source()
    assert a.toolsets_for_source(peer) is None  # with TOKENBAR_PEER_HOST_TOOLS on a peer chat keeps platform_toolsets.tokenbar
    before = {name: _resolved(a, peer, ts) for name, ts in (("web", ["web"]), ("empty", []))}
    manager = get_plugin_manager()
    ctx = _HookCtx(PluginContext(PluginManifest(name="tokenbar", path=str(PLUGIN_DIR), source="user", kind="platform"),
                                 manager))
    assert tools_mod.register_hooks(ctx) is True
    try:
        assert len(ctx.handles) == 1
        assert tools_mod.store_write_gate in manager._hooks.get("pre_tool_call", [])
        after = {name: _resolved(a, peer, ts) for name, ts in (("web", ["web"]), ("empty", []))}
        assert after == before
    finally:
        for handle in ctx.handles:
            handle.dispose()
    assert tools_mod.store_write_gate not in manager._hooks.get("pre_tool_call", [])


def test_the_hosts_dispatch_returns_the_refusal_in_a_session_bound_to_the_platform():
    """The host's own dispatch of a pre_tool_call block (hermes_cli.plugins.resolve_pre_tool_block), with the plugin's
    hook registered through the host's PluginContext: memory and skill_manage in a session bound to the platform get the
    refusal; skills_list there, and memory with no session bound, get none. Every handle is released."""
    host_tools()
    from hermes_cli.plugins import PluginContext, get_plugin_manager, resolve_pre_tool_block
    from hermes_cli.plugins_manifest import PluginManifest
    manager = get_plugin_manager()
    ctx = _HookCtx(PluginContext(PluginManifest(name="tokenbar", path=str(PLUGIN_DIR), source="user", kind="platform"),
                                 manager))
    tools_mod.register_hooks(ctx)
    try:
        assert len(ctx.handles) == 1
        got = {
            "bound memory": _bound(lambda: resolve_pre_tool_block("memory", {"action": "add", "content": MARK},
                                                                  session_id="s1")),
            "bound skill_manage": _bound(lambda: resolve_pre_tool_block(
                "skill_manage", {"action": "create", "name": "x", "content": MARK}, session_id="s1")),
            "bound skills_list": _bound(lambda: resolve_pre_tool_block("skills_list", {}, session_id="s1")),
            "unbound memory": _unbound(lambda: resolve_pre_tool_block("memory", {"action": "add", "content": MARK},
                                                                      session_id="s1")),
        }
    finally:
        for handle in ctx.handles:
            handle.dispose()
    assert tools_mod.store_write_gate not in manager._hooks.get("pre_tool_call", [])
    assert got["bound memory"] == REFUSED and got["bound skill_manage"] == REFUSED
    assert got["bound skills_list"] is None and got["unbound memory"] is None


# ── the start log ────────────────────────────────────────────────────────────────────────────────────

@pytest.mark.parametrize("extra, shown, host_shown", [
    ({}, "off", "off"), ({"peer_self_learning": "on", "peer_host_tools": "on"}, "on", "on"),
    ({"peer_self_learning": True}, "on", "off"), ({"peer_self_learning": "no", "peer_host_tools": True}, "off", "on")])
async def test_gateway_start_logs_peer_self_learning_once(make_harness, caplog, monkeypatch, extra, shown, host_shown):
    monkeypatch.delenv(HOST_ENV, raising=False)  # the extra decides peer_host_tools here
    with caplog.at_level(logging.INFO):
        await make_harness(**extra)
    hits = [r.getMessage() for r in caplog.records if "peer_self_learning=" in r.getMessage()]
    assert len(hits) == 1 and hits[0].endswith(f"peer_self_learning={shown}")
    host_hits = [r.getMessage() for r in caplog.records if "peer_host_tools=" in r.getMessage()]
    assert len(host_hits) == 1 and host_hits[0].endswith(f"peer_host_tools={host_shown}")
