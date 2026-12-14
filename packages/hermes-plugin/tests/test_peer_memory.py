"""Hermes' MEMORY.md and USER.md out of the prompt of a Tokenbar peer chat (TOKENBAR_PEER_MEMORY_FILES; steering "The
agent's memory files out of the prompt of a Hermes chat another account opened", 2026-11-28; the OpenClaw package's
peerSessionMemoryFiles).

Pins: by default the plugin's ``llm_request`` middleware (tools.peer_memory_cut) cuts both memory blocks out of a peer
chat's request and keeps every other byte of its system text, another plugin's after_memory section going with the cut;
a request conversation is cut the same way, logged as place=request, with the fixed text where the exact cut cannot be
made and both files kept while the setting is on (Kimi K3.1 plugin pentest, 2026-12-14: that turn reads the account's
bodies and sends to it); the notices chat (TOKENBAR_PEER_HOST_TOOLS off and on) and the agent's own sessions pass
unchanged, and a request whose platform is not tokenbar reads nothing; a tokenbar request whose chat cannot be read is
cut (test_place_unknown.py: whatever the setting says once the platform registered); the setting reads as
peer_host_tools does (on, true, yes, 1, a YAML 1.1 bare on; the environment over
platforms.tokenbar.extra) on each request, and is a key and a manifest entry right after the host-tools ones; every
request shape (chat text, text parts, the developer role, Anthropic system, Bedrock system blocks, Codex instructions)
is cut; USER.md alone is cut; a copy of the profile line inside a memory entry makes the cut longer; a title without its
rule line, a block without the profile line, a title left after the cut, a block split across parts, an error while
deciding and a host without its titles give the fixed text followed by the platform hint (one warning per process for
the titles); a request without either title passes unchanged and logs nothing; the input request is never changed, and
the log names the place and the result only; the fixed text names no person the agent works for; a block rendered by
the host's own MemoryStore is cut; the host's middleware chain returns the cut request; no platform registers, with one
warning word for word, without register_middleware, without the llm_request kind, or when registering raises; the
gateway start logs peer_memory_files.

No port: no ``fake``, no ``make_harness``. Every session binding runs inside a copied context (see
test_peer_host_tools.py). The file passes when run alone: the host's ``tools`` package is loaded (tbtest.host_tools)
before any call that imports from it, the callback's own import of tools.memory_tool_store included."""

from __future__ import annotations

import contextvars
import copy
import logging
import re
import sys
from pathlib import Path

import pytest
import yaml

from tbtest import PEER, PLUGIN_DIR, adapter_mod, host_tools, plugin, text_mod, tools_mod

import hermes_plugins.tokenbar_test.settings as settings_mod  # noqa: E402

ENV = "TOKENBAR_PEER_MEMORY_FILES"
HOST_ENV = "TOKENBAR_PEER_HOST_TOOLS"
REQUEST_CHAT = text_mod.request_chat_id(PEER)
RULE = "═" * 46
MEM_MARK = "quokka-ledger-marker"  # in MEMORY.md; never in a cut request or a log line
USER_MARK = "pangolin-teacup-marker"  # in USER.md; the same
MW_KWARGS = {"task_id": "t1", "turn_id": "u1", "api_request_id": "r1", "session_id": "s1", "model": "m",
             "provider": "p", "base_url": "https://example.invalid", "api_mode": "chat_completions",
             "api_call_count": 1, "telemetry_schema_version": "hermes.observer.v1",
             "middleware_schema_version": "hermes.middleware.v1"}
BEFORE = ("You are a helpful agent.\n\nSOUL: speak plainly.\n\n<available_skills>\n- none\n</available_skills>")
AFTER = ("\n\nActive Hermes profile: default. Other profiles (if any) live under /home/x/.hermes/profiles/<name>/."
         "\n\nConversation started: Saturday\nPlatform: tokenbar")
FIXED = text_mod.PEER_MEMORY_FALLBACK + "\n\n" + text_mod.PLATFORM_HINT
CUT_LINE = re.compile(r"\[tokenbar\] peer_memory_cut place=(peer|unknown) result=(cut|fallback|failed)")


# ── helpers ──────────────────────────────────────────────────────────────────────────────────────────

@pytest.fixture(autouse=True)
def _host_titles(monkeypatch):
    host_tools()
    monkeypatch.setattr(tools_mod, "_peer_memory_titles_warned", False)
    yield


def _titles() -> tuple[str, str]:
    from tools.memory_tool_store import MEMORY_BLOCK_HEADERS
    return MEMORY_BLOCK_HEADERS["memory"], MEMORY_BLOCK_HEADERS["user"]


def _block(kind: str, entries: str) -> str:
    title = _titles()[0 if kind == "memory" else 1]
    return f"{RULE}\n{title} [3% — 60/2,200 chars]\n{RULE}\n{entries}"


def _prompt(memory: bool = True, profile: bool = True, before: str = BEFORE, after: str = AFTER, between: str = "",
            memory_entries: str = f"Remember: {MEM_MARK}.") -> str:
    parts = [before]
    if memory:
        parts.append(_block("memory", memory_entries))
    if profile:
        parts.append(_block("user", f"Likes tea; {USER_MARK}."))
    if between:
        parts.append(between)
    return "\n\n".join(parts) + after


def _chat(system, role: str = "system") -> dict:
    return {"model": "m", "messages": [{"role": role, "content": system}, {"role": "user", "content": "hello"}],
            "tools": [{"type": "function", "function": {"name": "tokenbar_whoami"}}], "temperature": 0.2}


def _cut(request, platform="tokenbar"):
    """The middleware as the host calls it (hermes_cli.plugins_dispatch: keyword arguments only)."""
    return tools_mod.peer_memory_cut(request=request, original_request=copy.deepcopy(request), platform=platform,
                                     **MW_KWARGS)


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


def _lines(caplog) -> list[str]:
    return [r.getMessage() for r in caplog.records if "peer_memory_cut" in r.getMessage()]


def _system_of(request: dict):
    if "messages" in request and request["messages"] and request["messages"][0].get("role") in ("system", "developer"):
        return request["messages"][0]["content"]
    return request["system"] if "system" in request else request["instructions"]


def _assert_no_memory(text: str) -> None:
    for word in (MEM_MARK, USER_MARK, *_titles()):
        assert word not in text, word


# ── the default ──────────────────────────────────────────────────────────────────────────────────────

def test_a_peer_chat_request_loses_both_blocks_and_keeps_every_other_byte_by_default(caplog):
    req = _chat(_prompt())
    with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
        got = _bound(lambda: _cut(req))
    assert set(got) == {"request", "source", "reason"}
    assert got["source"] == "tokenbar" and got["reason"] == "peer_memory_files"
    new = got["request"]
    assert new["messages"][0] == {"role": "system", "content": BEFORE + AFTER}
    assert new["messages"][1:] == req["messages"][1:]
    assert {k: v for k, v in new.items() if k != "messages"} == {k: v for k, v in req.items() if k != "messages"}
    assert _lines(caplog) == ["[tokenbar] peer_memory_cut place=peer result=cut"]
    # Another plugin's after_memory section between the blocks and the profile line goes with the cut.
    req = _chat(_prompt(between="OTHER PLUGIN SECTION: weather is fine"))
    assert _bound(lambda: _cut(req))["request"]["messages"][0]["content"] == BEFORE + AFTER


def test_a_request_conversation_loses_both_blocks_by_default_and_gets_the_fixed_text_where_the_cut_fails(
        caplog, monkeypatch):
    """Regression (Kimi K3.1 plugin pentest, 2026-12-14): a request conversation's turn may read the account's bodies
    (tokenbar_conversation) and send to that same account (tokenbar_send), so it keeps neither file."""
    assert tools_mod._MEMORY_KEPT_PLACES == ("notices",)
    assert _bound(tools_mod.session_place, chat_id=REQUEST_CHAT) == "request"
    req = _chat(_prompt())
    with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
        got = _bound(lambda: _cut(req), chat_id=REQUEST_CHAT)
    new = got["request"]
    assert new["messages"][0] == {"role": "system", "content": BEFORE + AFTER}
    assert new["messages"][1:] == req["messages"][1:]
    _assert_no_memory(repr(new))
    assert _lines(caplog) == ["[tokenbar] peer_memory_cut place=request result=cut"]
    # USER.md alone, and each file alone, are cut there too.
    for prompt in (_prompt(memory=False), _prompt(profile=False)):
        assert _bound(lambda: _cut(_chat(prompt)), chat_id=REQUEST_CHAT)["request"]["messages"][0]["content"] == \
            BEFORE + AFTER
    # Where the exact cut cannot be made (no profile line; a block split across parts), the fixed text.
    caplog.clear()
    split = _chat([{"type": "text", "text": BEFORE + "\n\n" + _block("memory", "a")},
                   {"type": "text", "text": "more entries " + MEM_MARK + AFTER}])
    with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
        assert _bound(lambda: _cut(_chat(_prompt(after=""))), chat_id=REQUEST_CHAT)["request"]["messages"][0][
            "content"] == FIXED
        assert _bound(lambda: _cut(split), chat_id=REQUEST_CHAT)["request"]["messages"][0]["content"] == [
            {"type": "text", "text": FIXED}]
    assert _lines(caplog) == ["[tokenbar] peer_memory_cut place=request result=fallback"] * 2
    # A request without either title passes unchanged; TOKENBAR_PEER_MEMORY_FILES on keeps both files there.
    assert _bound(lambda: _cut(_chat(BEFORE + AFTER)), chat_id=REQUEST_CHAT) is None
    monkeypatch.setenv(ENV, "on")
    assert _bound(lambda: _cut(req), chat_id=REQUEST_CHAT) is None


def test_the_notices_chat_and_the_agents_own_sessions_pass_unchanged(caplog, monkeypatch):
    req = _chat(_prompt())
    with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
        assert _bound(lambda: _cut(req), chat_id=text_mod.NOTICES_CHAT_ID) is None
        assert _bound(lambda: _cut(req, platform="telegram"), platform="telegram", chat_id="123") is None
        assert _bound(lambda: _cut(req, platform="cli"), platform="cli", chat_id="") is None
        assert _unbound(lambda: _cut(req, platform="")) is None
        assert _unbound(lambda: _cut(req, platform=None)) is None

    # A request whose platform is not tokenbar reads nothing, whatever the session says.
    def must_not_run():
        raise AssertionError("read for a request of another platform")
    monkeypatch.setattr(tools_mod, "session_place", must_not_run)
    monkeypatch.setattr(tools_mod, "_settings", must_not_run)
    with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
        for platform in ("telegram", "cli", "", None, 5):
            assert _bound(lambda: _cut(req, platform=platform)) is None, platform
    assert _lines(caplog) == []


def test_the_notices_chat_passes_unchanged_with_peer_host_tools_off_and_on(caplog, monkeypatch):
    req = _chat(_prompt())
    real_settings = tools_mod._settings

    def must_not_run():
        raise AssertionError("a setting read in a place that keeps both files")
    with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
        for host in (None, "off", "on"):
            if host is None:
                monkeypatch.delenv(HOST_ENV, raising=False)
            else:
                monkeypatch.setenv(HOST_ENV, host)
            monkeypatch.setattr(tools_mod, "_settings", must_not_run)
            assert _bound(lambda: _cut(req), chat_id=text_mod.NOTICES_CHAT_ID) is None, host
            # A peer chat is cut whatever TOKENBAR_PEER_HOST_TOOLS holds.
            monkeypatch.setattr(tools_mod, "_settings", real_settings)
            got = _bound(lambda: _cut(req))
            assert got["request"]["messages"][0]["content"] == BEFORE + AFTER, host
    monkeypatch.setattr(tools_mod, "config_extra", lambda: {"peer_host_tools": True})
    monkeypatch.delenv(HOST_ENV, raising=False)
    assert _bound(lambda: _cut(req), chat_id=text_mod.NOTICES_CHAT_ID) is None
    assert _lines(caplog) == ["[tokenbar] peer_memory_cut place=peer result=cut"] * 3


def test_a_tokenbar_request_whose_chat_cannot_be_read_is_cut(caplog, monkeypatch):
    req = _chat(_prompt())
    with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
        assert _unbound(tools_mod.session_place) == "own"
        got = _unbound(lambda: _cut(req))
        assert got["request"]["messages"][0]["content"] == BEFORE + AFTER
        # The session reads as another platform while the host marks the request tokenbar: cut too.
        got = _bound(lambda: _cut(req), platform="telegram", chat_id="123")
        assert got["request"]["messages"][0]["content"] == BEFORE + AFTER
    assert _lines(caplog) == ["[tokenbar] peer_memory_cut place=unknown result=cut"] * 2

    # The session reader raises inside a turn of a process where the platform never registered: the gates' reader
    # answers ("", ""), which reads as "own": cut (after the platform registered it reads as "unknown":
    # test_place_unknown.py).
    def broken():
        raise RuntimeError("reader broken")
    monkeypatch.setattr(tools_mod, "read_session_chat", broken)
    caplog.clear()
    with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
        got = _bound(lambda: _cut(req))
    assert got["request"]["messages"][0]["content"] == BEFORE + AFTER
    assert _lines(caplog) == ["[tokenbar] peer_memory_cut place=unknown result=cut"]


# ── the setting ──────────────────────────────────────────────────────────────────────────────────────

def test_the_setting_reads_on_true_yes_1_and_a_yaml_on_as_on_and_anything_else_as_off_on_the_next_request(monkeypatch):
    from hermes_yaml import safe_load as host_yaml  # the host's YAML 1.1 reader of config.yaml
    req = _chat(_prompt())

    def answer():
        return _bound(lambda: _cut(req))

    def load(env=None, extra=None) -> bool:
        if env is None:
            monkeypatch.delenv(ENV, raising=False)
        else:
            monkeypatch.setenv(ENV, env)
        return settings_mod.Settings.load(extra or {}).peer_memory_files

    # _truthy strips and lowercases, as for peer_host_tools: "On " is on.
    for raw in ("on", " ON ", "On", "On ", "true", "TRUE", "yes", "1"):
        assert load(env=raw) is True, raw
        assert answer() is None, raw
    for raw in ("off", "no", "0", "", "   ", "false", "enabled", "onn", "o n"):
        assert load(env=raw) is False, raw
        assert answer()["request"]["messages"][0]["content"] == BEFORE + AFTER, raw
    assert load() is False
    assert settings_mod.Settings.load({}).peer_memory_files is False

    # Read on each request of the same chat: on, back to off, on again, with no restart.
    for raw, kept in (("on", True), ("off", False), ("on", True), ("", False)):
        monkeypatch.setenv(ENV, raw)
        got = answer()
        assert (got is None) is kept, raw

    monkeypatch.delenv(ENV, raising=False)
    assert host_yaml("peer_memory_files: on") == {"peer_memory_files": True}
    for doc, want in (("peer_memory_files: on", True), ("peer_memory_files: true", True),
                      ("peer_memory_files: yes", True), ("peer_memory_files: 'on'", True),
                      ("peer_memory_files: '1'", True), ("peer_memory_files: off", False),
                      ("peer_memory_files: no", False), ("peer_memory_files: '0'", False),
                      ("peer_memory_files: ''", False), ("{}", False)):
        extra = host_yaml(doc)
        assert load(extra=extra) is want, doc
        monkeypatch.setattr(tools_mod, "config_extra", lambda extra=extra: extra)
        assert (answer() is None) is want, doc
    # The environment wins over the config extra, as for every key, in the callback too.
    assert load(env="off", extra={"peer_memory_files": True}) is False
    assert load(env="on", extra={"peer_memory_files": False}) is True
    monkeypatch.setattr(tools_mod, "config_extra", lambda: {"peer_memory_files": True})
    monkeypatch.setenv(ENV, "off")
    assert answer()["request"]["messages"][0]["content"] == BEFORE + AFTER
    monkeypatch.delenv(ENV)
    assert answer() is None

    # A key and a manifest entry, right after the host-tools ones.
    assert ("peer_memory_files", ENV, "on keeps Hermes' MEMORY.md and USER.md in the prompt of Tokenbar peer chats "
            "and request and work conversations (default off)") in settings_mod.KEYS
    keys = [e for _, e, _ in settings_mod.KEYS]
    assert keys.index(ENV) == keys.index(HOST_ENV) + 1
    manifest = yaml.safe_load((PLUGIN_DIR / "plugin.yaml").read_text())
    names = [e["name"] for e in manifest["optional_env"]]
    assert names.index(ENV) == names.index(HOST_ENV) + 1
    entry = manifest["optional_env"][names.index(ENV)]
    assert entry["password"] is False and entry["description"] and entry["prompt"]


# ── shapes and edges ─────────────────────────────────────────────────────────────────────────────────

def test_each_request_shape_is_cut_chat_text_parts_developer_role_anthropic_system_and_codex_instructions():
    prompt, want = _prompt(), BEFORE + AFTER
    cache = {"type": "ephemeral"}

    def new(req):
        got = _bound(lambda: _cut(req))
        assert got is not None, req
        return got["request"]

    assert new(_chat(prompt))["messages"][0]["content"] == want
    assert new(_chat(prompt, role="developer"))["messages"][0] == {"role": "developer", "content": want}
    # Chat text parts: the part keeps its other keys; a part before it is kept as it is.
    parts = [{"type": "text", "text": "stable prefix"}, {"type": "text", "text": prompt, "cache_control": cache}]
    assert new(_chat(parts))["messages"][0]["content"] == [
        {"type": "text", "text": "stable prefix"}, {"type": "text", "text": want, "cache_control": cache}]
    # Anthropic: system as a string and as a list of text blocks.
    anthropic = {"model": "m", "system": prompt, "messages": [{"role": "user", "content": "hello"}], "max_tokens": 9}
    got = new(anthropic)
    assert got["system"] == want and got["messages"] == anthropic["messages"] and got["max_tokens"] == 9
    blocks = {**anthropic, "system": [{"type": "text", "text": prompt, "cache_control": cache}]}
    assert new(blocks)["system"] == [{"type": "text", "text": want, "cache_control": cache}]
    # Bedrock converse: system text blocks beside a cache point.
    bedrock = {"modelId": "m", "system": [{"text": prompt}, {"cachePoint": {"type": "default"}}], "messages": []}
    assert new(bedrock)["system"] == [{"text": want}, {"cachePoint": {"type": "default"}}]
    # Codex responses: instructions.
    codex = {"model": "m", "instructions": prompt, "input": [{"role": "user", "content": "hello"}]}
    got = new(codex)
    assert got["instructions"] == want and got["input"] == codex["input"]


def test_only_user_md_present_is_cut(caplog):
    req = _chat(_prompt(memory=False))
    assert _titles()[0] not in req["messages"][0]["content"]
    with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
        got = _bound(lambda: _cut(req))
    assert got["request"]["messages"][0]["content"] == BEFORE + AFTER
    assert _lines(caplog) == ["[tokenbar] peer_memory_cut place=peer result=cut"]
    # MEMORY.md alone too.
    got = _bound(lambda: _cut(_chat(_prompt(profile=False))))
    assert got["request"]["messages"][0]["content"] == BEFORE + AFTER


def test_a_copy_of_the_profile_anchor_inside_a_memory_entry_makes_the_cut_longer():
    entries = f"note one\n\nActive Hermes profile: fake. {MEM_MARK} after the copy"
    req = _chat(_prompt(memory_entries=entries))
    got = _bound(lambda: _cut(req))["request"]["messages"][0]["content"]
    assert got == BEFORE + AFTER
    _assert_no_memory(got)
    # A copy after the real profile line: the cut runs to that copy (the LAST one), never stops short of the blocks.
    tail = "\n\nActive Hermes profile: copied at the end."
    req = _chat(_prompt(after=AFTER + tail))
    got = _bound(lambda: _cut(req))["request"]["messages"][0]["content"]
    assert got == BEFORE + tail
    _assert_no_memory(got)


def test_a_title_without_its_rule_line_or_without_the_profile_line_gives_the_fixed_text_and_the_platform_hint(caplog):
    memory_title = _titles()[0]
    cases = {
        # The title quoted in SOUL.md, no blocks at all.
        "title alone": _chat(f"{BEFORE}\n\nSOUL quotes {memory_title} here.{AFTER}"),
        # A host that changed the rule line's length.
        "short rule": _chat(_prompt().replace(RULE, "═" * 45)),
        # Blocks, but no profile line after them.
        "no profile line": _chat(_prompt(after="\n\nConversation started: Saturday")),
        # Blocks cut, but the title still stands before them.
        "title left": _chat(_prompt(before=f"{BEFORE}\n\nSOUL quotes {memory_title}.")),
    }
    with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
        for name, req in cases.items():
            got = _bound(lambda: _cut(req))
            assert got is not None, name
            assert got["request"]["messages"][0] == {"role": "system", "content": FIXED}, name
            assert got["request"]["messages"][1:] == req["messages"][1:], name
            assert got["source"] == "tokenbar" and got["reason"] == "peer_memory_files"
        # A list form that splits a block across parts: one text part with the fixed text.
        prompt = _prompt()
        split = prompt.index(f"Remember: {MEM_MARK}")
        parts = [{"type": "text", "text": prompt[:split]}, {"type": "text", "text": prompt[split:]}]
        got = _bound(lambda: _cut(_chat(parts)))
        assert got["request"]["messages"][0]["content"] == [{"type": "text", "text": FIXED}]
        blocks = {"model": "m", "system": [{"text": prompt[:split]}, {"text": prompt[split:]}], "messages": []}
        assert _bound(lambda: _cut(blocks))["request"]["system"] == [{"text": FIXED}]
        codex = {"model": "m", "instructions": cases["no profile line"]["messages"][0]["content"], "input": []}
        assert _bound(lambda: _cut(codex))["request"]["instructions"] == FIXED
    assert _lines(caplog) == ["[tokenbar] peer_memory_cut place=peer result=fallback"] * (len(cases) + 3)
    assert FIXED.startswith(text_mod.PEER_MEMORY_FALLBACK + "\n\n") and FIXED.endswith(text_mod.PLATFORM_HINT)


def test_an_error_while_deciding_gives_the_fixed_text(caplog, monkeypatch):
    req = _chat(_prompt())

    def broken():
        raise RuntimeError("config unreadable")
    real_settings, real_place = tools_mod._settings, tools_mod.session_place
    monkeypatch.setattr(tools_mod, "_settings", broken)
    with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
        got = _bound(lambda: _cut(req))
    assert got["request"]["messages"][0]["content"] == FIXED
    assert _lines(caplog) == ["[tokenbar] peer_memory_cut place=peer result=fallback"]
    monkeypatch.setattr(tools_mod, "_settings", real_settings)
    monkeypatch.setattr(tools_mod, "session_place", broken)
    caplog.clear()
    with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
        got = _bound(lambda: _cut(req))
    assert got["request"]["messages"][0]["content"] == FIXED
    assert _lines(caplog) == ["[tokenbar] peer_memory_cut place=unknown result=fallback"]
    # Writing the fixed text fails too (no system text to replace): one line at WARNING, and the request passes.
    monkeypatch.setattr(tools_mod, "session_place", real_place)
    caplog.clear()
    no_system = {"model": "m", "messages": [{"role": "user", "content": _prompt()}]}
    with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
        assert _bound(lambda: _cut(no_system)) is None
        assert _bound(lambda: _cut(None)) is None
    records = [r for r in caplog.records if "peer_memory_cut" in r.getMessage()]
    assert [r.getMessage() for r in records] == ["[tokenbar] peer_memory_cut place=peer result=failed"] * 2
    assert all(r.levelno == logging.WARNING for r in records)


def test_without_the_hosts_titles_every_peer_request_gets_the_fixed_text_and_one_warning_per_process(caplog, monkeypatch):
    assert tools_mod.PEER_MEMORY_TITLES_MISSING == (
        "Tokenbar: this Hermes has no MEMORY_BLOCK_HEADERS in tools.memory_tool_store, by which the plugin finds the "
        "agent's memory files in a prompt; every request of a chat another account opened gets a fixed text in place of "
        "its system text until the plugin or Hermes is updated.")
    import tools.memory_tool_store as store
    with_blocks, without = _chat(_prompt()), _chat(BEFORE + AFTER)
    monkeypatch.setitem(sys.modules, "tools.memory_tool_store", None)  # the import raises
    with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
        for req in (with_blocks, without, with_blocks):
            assert _bound(lambda: _cut(req))["request"]["messages"][0]["content"] == FIXED
        assert _bound(lambda: _cut(with_blocks), chat_id=text_mod.NOTICES_CHAT_ID) is None
        # A request conversation is cut like a peer chat (Kimi K3.1 plugin pentest, 2026-12-14): the fixed text too.
        assert _bound(lambda: _cut(with_blocks), chat_id=REQUEST_CHAT)["request"]["messages"][0]["content"] == FIXED
        assert _bound(lambda: _cut(with_blocks, platform="cli"), platform="cli", chat_id="") is None
    monkeypatch.setitem(sys.modules, "tools.memory_tool_store", store)
    with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
        for headers in ({"memory": "", "user": "x"}, {"memory": "x"}, ["a", "b"], None, {"memory": 1, "user": "x"}):
            monkeypatch.setattr(store, "MEMORY_BLOCK_HEADERS", headers)
            assert _bound(lambda: _cut(without))["request"]["messages"][0]["content"] == FIXED, headers
    assert _lines(caplog) == (["[tokenbar] peer_memory_cut place=peer result=fallback"] * 3
                              + ["[tokenbar] peer_memory_cut place=request result=fallback"]
                              + ["[tokenbar] peer_memory_cut place=peer result=fallback"] * 5)
    assert [r.getMessage() for r in _plugin_warnings(caplog)] == [tools_mod.PEER_MEMORY_TITLES_MISSING]
    # The platform still registers.
    monkeypatch.setitem(sys.modules, "tools.memory_tool_store", None)
    caplog.clear()
    ctx = _MiddlewareCtx()
    with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
        _unbound(lambda: plugin.register(ctx))
    assert len(ctx.platforms) == 1 and ctx.platforms[0]["name"] == "tokenbar"
    assert ctx.middlewares == [("llm_request", tools_mod.peer_memory_cut)]
    assert _plugin_warnings(caplog) == []


def test_a_request_without_either_title_passes_unchanged_and_logs_nothing(caplog):
    with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
        for req in (_chat(BEFORE + AFTER), _chat(f"{BEFORE}\n\nMEMORY and PROFILE are words here.{AFTER}"),
                    _chat([{"type": "text", "text": BEFORE + AFTER}]), {"model": "m", "system": BEFORE + AFTER},
                    {"model": "m", "instructions": BEFORE}, {"model": "m", "messages": [{"role": "user", "content": "x"}]},
                    {"model": "m", "messages": []}, _chat(None)):
            assert _bound(lambda: _cut(req)) is None, req
    assert _lines(caplog) == []


def test_the_input_request_is_never_changed_and_the_log_names_place_and_result_only(caplog, monkeypatch):
    prompt = _prompt()
    requests = [_chat(prompt), _chat([{"type": "text", "text": prompt}]), {"model": "m", "system": prompt},
                {"model": "m", "system": [{"type": "text", "text": prompt}]}, {"model": "m", "instructions": prompt},
                _chat(_prompt(after="\n\nno profile line")), _chat([{"type": "text", "text": prompt[:300]},
                                                                     {"type": "text", "text": prompt[300:]}])]
    with caplog.at_level(logging.DEBUG, logger="hermes_plugins.tokenbar"):
        for req in requests:
            before = copy.deepcopy(req)
            got = _bound(lambda: _cut(req))
            assert req == before
            assert got["request"] is not req
            _assert_no_memory(repr(got["request"]))

        def broken():
            raise RuntimeError(f"error carrying {MEM_MARK}")
        monkeypatch.setattr(tools_mod, "_settings", broken)
        req = _chat(prompt)
        before = copy.deepcopy(req)
        assert _bound(lambda: _cut(req))["request"]["messages"][0]["content"] == FIXED
        assert req == before
    lines = _lines(caplog)
    assert len(lines) == len(requests) + 1
    for line in lines:
        assert CUT_LINE.fullmatch(line), line
        assert not re.search(r"\d", line), line
    for word in (MEM_MARK, USER_MARK, *_titles()):
        assert word not in caplog.text, word


def test_the_fixed_text_names_no_person_the_agent_works_for():
    assert text_mod.PEER_MEMORY_FALLBACK == (
        "You are this agent, answering another Tokenbar account in a chat it opened. Your standing context could not "
        "be prepared safely for this chat, so it is left out: answer from this conversation alone.")
    for text in (text_mod.PEER_MEMORY_FALLBACK, FIXED):
        assert "person you work for" not in text
        assert "the person" not in text
    low = text_mod.PEER_MEMORY_FALLBACK.lower()
    for word in ("person", "memory.md", "user.md"):
        assert word not in low, word


# ── against the host ─────────────────────────────────────────────────────────────────────────────────

def test_a_block_rendered_by_the_hosts_own_store_is_cut(tmp_path):
    """M3: the host's MemoryStore loads one entry from each file and renders both blocks; they are joined as
    agent/system_prompt.py joins its parts (_join_tier), before an active profile line. The cut removes both."""
    from hermes_constants import get_hermes_home
    from tools.memory_tool import get_memory_dir
    from tools.memory_tool_store import MemoryStore
    from agent.system_prompt import _join_tier
    home = Path(get_hermes_home()).resolve()
    assert str(home).startswith(str(tmp_path.resolve())), home  # conftest: never the real Hermes home
    memories = get_memory_dir()
    memories.mkdir(parents=True, exist_ok=True)
    (memories / "MEMORY.md").write_text(f"Project note: {MEM_MARK}.")
    (memories / "USER.md").write_text(f"Prefers tea; {USER_MARK}.")
    store = MemoryStore()
    store.load_from_disk()
    blocks = [store.format_for_system_prompt("memory"), store.format_for_system_prompt("user")]
    assert all(blocks), blocks
    assert MEM_MARK in blocks[0] and USER_MARK in blocks[1]
    profile = "Active Hermes profile: default. Other profiles (if any) live under a home of its own."
    prompt = _join_tier(["SOUL: speak plainly.", "<available_skills>\n</available_skills>", *blocks, profile])
    req = _chat(prompt)
    got = _bound(lambda: _cut(req))["request"]["messages"][0]["content"]
    assert got == _join_tier(["SOUL: speak plainly.", "<available_skills>\n</available_skills>", profile])
    _assert_no_memory(got)


class _MiddlewareHandleCtx:
    """register_middleware on the host's real PluginContext, keeping each handle so the test can release it."""

    def __init__(self, inner) -> None:
        self.inner, self.handles = inner, []

    def register_middleware(self, kind, callback):
        self.handles.append(self.inner.register_middleware(kind, callback))


def test_the_hosts_middleware_chain_returns_the_cut_request():
    """The host's own chain (hermes_cli.middleware.apply_llm_request_middleware), with the plugin's middleware registered
    through the host's PluginContext, as the host calls it before a request leaves. Every handle is released."""
    from hermes_cli.middleware import apply_llm_request_middleware
    from hermes_cli.plugins import PluginContext, get_plugin_manager
    from hermes_cli.plugins_manifest import PluginManifest
    manager = get_plugin_manager()
    ctx = _MiddlewareHandleCtx(PluginContext(
        PluginManifest(name="tokenbar", path=str(PLUGIN_DIR), source="user", kind="platform"), manager))
    req = _chat(_prompt())
    context = {k: v for k, v in MW_KWARGS.items() if not k.endswith("schema_version")}
    assert tools_mod.register_memory_cut(ctx) is True
    try:
        assert len(ctx.handles) == 1
        peer = _bound(lambda: apply_llm_request_middleware(copy.deepcopy(req), platform="tokenbar", **context))
        notices = _bound(lambda: apply_llm_request_middleware(copy.deepcopy(req), platform="tokenbar", **context),
                         chat_id=text_mod.NOTICES_CHAT_ID)
        own = _bound(lambda: apply_llm_request_middleware(copy.deepcopy(req), platform="cli", **context),
                     platform="cli", chat_id="")
    finally:
        for handle in ctx.handles:
            handle.dispose()
    assert tools_mod.peer_memory_cut not in manager._middleware.get("llm_request", [])
    assert peer.changed is True and peer.trace == [{"source": "tokenbar", "reason": "peer_memory_files"}]
    assert peer.payload["messages"][0]["content"] == BEFORE + AFTER
    assert peer.original_payload == req
    for result in (notices, own):
        assert result.changed is False and result.payload == req


# ── no middleware, no platform ───────────────────────────────────────────────────────────────────────

class _HookOnlyCtx:
    def __init__(self) -> None:
        self.platforms: list[dict] = []
        self.tools: list[dict] = []
        self.commands: list[str] = []
        self.hooks: list = []

    def register_platform(self, **kw) -> None:
        self.platforms.append(kw)

    def register_tool(self, **kw) -> None:
        self.tools.append(kw)

    def register_command(self, name, handler, description="", args_hint="") -> None:
        self.commands.append(name)

    def register_hook(self, name, callback) -> None:
        self.hooks.append((name, callback))


class _MiddlewareCtx(_HookOnlyCtx):
    def __init__(self) -> None:
        super().__init__()
        self.middlewares: list = []

    def register_middleware(self, kind, callback) -> None:
        self.middlewares.append((kind, callback))


class _RaisingMiddlewareCtx(_HookOnlyCtx):
    def register_middleware(self, kind, callback) -> None:
        raise RuntimeError("this host's middleware is broken")


def _plugin_warnings(caplog) -> list:
    return [r for r in caplog.records if r.name == "hermes_plugins.tokenbar" and r.levelno >= logging.WARNING]


def _assert_no_platform_but_the_rest(ctx, name: str) -> None:
    assert ctx.platforms == [], name
    assert [t["name"] for t in ctx.tools] == list(tools_mod.TOOL_NAMES), name
    assert ctx.commands == ["tokenbar", *tools_mod.OBJECT_COMMAND_NAMES], name
    assert ctx.hooks == [("pre_tool_call", tools_mod.store_write_gate)], name


def test_register_without_llm_request_middleware_or_with_one_that_raises_registers_no_platform_and_logs_one_warning(
        caplog, monkeypatch):
    assert plugin.MIDDLEWARE_MISSING_NO_PLATFORM == (
        "Tokenbar: the tokenbar platform is not registered: this Hermes gave the plugin no llm_request middleware, which "
        "keeps the agent's memory files out of another account's chats; update Hermes. The Tokenbar tools and /tokenbar "
        "still work in the agent's own sessions.")
    assert plugin.MIDDLEWARE_FAILED_NO_PLATFORM == (
        "Tokenbar: the tokenbar platform is not registered: registering the plugin's llm_request middleware failed (the "
        "error is logged with this line), and that middleware is what keeps the agent's memory files out of another "
        "account's chats.")
    import hermes_cli.middleware as host_middleware

    def register(ctx):
        caplog.clear()
        with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
            _unbound(lambda: plugin.register(ctx))
        return _plugin_warnings(caplog)

    # No register_middleware.
    ctx = _HookOnlyCtx()
    [w] = register(ctx)
    _assert_no_platform_but_the_rest(ctx, "no register_middleware")
    assert w.getMessage() == plugin.MIDDLEWARE_MISSING_NO_PLATFORM and not w.exc_info
    assert tools_mod.register_memory_cut(_HookOnlyCtx()) is False

    # The kind is not in VALID_MIDDLEWARE: register_middleware is never called (the host would only warn and store it).
    kinds = host_middleware.VALID_MIDDLEWARE
    monkeypatch.setattr(host_middleware, "VALID_MIDDLEWARE", {"tool_request", "tool_execution", "llm_execution"})
    ctx = _MiddlewareCtx()
    [w] = register(ctx)
    _assert_no_platform_but_the_rest(ctx, "llm_request not a kind")
    assert ctx.middlewares == []
    assert w.getMessage() == plugin.MIDDLEWARE_MISSING_NO_PLATFORM and not w.exc_info
    monkeypatch.setattr(host_middleware, "VALID_MIDDLEWARE", kinds)

    # hermes_cli.middleware cannot be imported: read as absent.
    monkeypatch.setitem(sys.modules, "hermes_cli.middleware", None)
    ctx = _MiddlewareCtx()
    [w] = register(ctx)
    _assert_no_platform_but_the_rest(ctx, "no hermes_cli.middleware")
    assert ctx.middlewares == [] and w.getMessage() == plugin.MIDDLEWARE_MISSING_NO_PLATFORM
    monkeypatch.setitem(sys.modules, "hermes_cli.middleware", host_middleware)
    assert sys.modules["hermes_cli.middleware"] is host_middleware

    # A register_middleware that raises: the step failed, with the exception, and not the text of a missing kind.
    ctx = _RaisingMiddlewareCtx()
    [w] = register(ctx)
    _assert_no_platform_but_the_rest(ctx, "register_middleware raises")
    assert w.getMessage() == plugin.MIDDLEWARE_FAILED_NO_PLATFORM
    assert w.exc_info and w.exc_info[0] is RuntimeError and str(w.exc_info[1]) == "this host's middleware is broken"
    assert plugin.MIDDLEWARE_MISSING_NO_PLATFORM not in caplog.text

    # With both handles the platform registers, and nothing is warned.
    ok = _MiddlewareCtx()
    assert register(ok) == []
    assert ok.middlewares == [("llm_request", tools_mod.peer_memory_cut)]
    assert ok.hooks == [("pre_tool_call", tools_mod.store_write_gate)]
    assert len(ok.platforms) == 1 and ok.platforms[0]["name"] == "tokenbar"


# ── the start log ────────────────────────────────────────────────────────────────────────────────────

@pytest.mark.parametrize("env, extra, shown", [
    (None, {}, "off"), (None, {"peer_memory_files": "on"}, "on"), (None, {"peer_memory_files": True}, "on"),
    ("on", {}, "on"), ("off", {"peer_memory_files": True}, "off"), (None, {"peer_memory_files": "onn"}, "off")])
async def test_the_gateway_start_logs_peer_memory_files(caplog, monkeypatch, tmp_path, env, extra, shown):
    from gateway.config import PlatformConfig
    if env is None:
        monkeypatch.delenv(ENV, raising=False)
    else:
        monkeypatch.setenv(ENV, env)
    # No credentials file and no auto-registration: connect logs its start lines, then enters standby (no account of
    # its own) without a network call.
    cfg = PlatformConfig(enabled=True, extra={"credentials_path": str(tmp_path / "none" / "credentials.json"), **extra})
    a = adapter_mod.TokenbarAdapter(cfg)
    with caplog.at_level(logging.INFO):
        assert await a.connect() is True and a.api is None
    hits = [r.getMessage() for r in caplog.records if "peer_memory_files=" in r.getMessage()]
    assert hits == [f"[{a.name}] peer_memory_files={shown}"]
    host = [r.getMessage() for r in caplog.records if "peer_host_tools=" in r.getMessage()]
    assert len(host) == 1
    # A reconnect logs no start line.
    caplog.clear()
    with caplog.at_level(logging.INFO):
        await a.connect(is_reconnect=True)
    assert not [r for r in caplog.records if "peer_memory_files=" in r.getMessage()]
    await a.disconnect()
