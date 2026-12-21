"""send() outcomes (openclaw outbound.ts), the client tools and where they may run (openclaw tools.ts inPeerSession),
and registration with Hermes' plugin surface."""

from __future__ import annotations

import dataclasses
import logging
import re
import shutil
import subprocess

import pytest
import yaml

from tbtest import PEER, PLUGIN_DIR, STRANGER, host_tools, plugin, receive_mod, text_mod, tools_mod

REPO = PLUGIN_DIR.parents[1]


# ── send() ───────────────────────────────────────────────────────────────────────────────────────────

async def test_send_202_accepted_with_an_idempotency_key(fake, make_harness):
    h = await make_harness()
    r = await h.adapter.send(PEER, "Here is the answer: 4", reply_to="msg_1")
    assert r.success and r.message_id == "msg_out1" and r.raw_response == {"held": False}
    [post] = fake.posts
    assert post["body"] == {"to": PEER, "content": {"body": "Here is the answer: 4", "format": "markdown"}}
    assert re.fullmatch(r"hermes:reply:msg_1:[0-9a-f]{16}:0", post["headers"]["Idempotency-Key"])


async def test_send_held_is_a_success_flagged_held(fake, make_harness):
    h = await make_harness()
    fake.post_script = [(202, {"accepted": True, "held": True, "message_id": "msg_h", "receipt_id": "r"}, {})]
    r = await h.adapter.send(PEER, "hi")
    assert r.success and r.message_id == "msg_h" and r.raw_response == {"held": True}


async def test_send_429_waits_retry_after_once_then_succeeds_with_a_fresh_key(fake, make_harness):
    h = await make_harness()
    fake.post_script = [(429, {"reason": "platform_rate_limited"}, {"Retry-After": "0"})]
    r = await h.adapter.send(PEER, "hi", reply_to="msg_2")
    assert r.success and len(fake.posts) == 2
    k0, k1 = (p["headers"]["Idempotency-Key"] for p in fake.posts)
    assert k1 == k0 + ":r1"


async def test_send_429_with_a_long_retry_after_is_reported_not_slept(fake, make_harness):
    h = await make_harness()
    fake.post_script = [(429, {"reason": "sender_rate_limited"}, {"Retry-After": "120"})]
    r = await h.adapter.send(PEER, "hi")
    assert not r.success and r.error_kind == "rate_limited" and r.retry_after == 120
    assert "sender_rate_limited" in r.error and len(fake.posts) == 1


async def test_send_refused_and_notice_marker(fake, make_harness):
    h = await make_harness()
    fake.post_script = [(403, {"reason": "sender_not_allowlisted"}, {})]
    r = await h.adapter.send(PEER, "hi")
    assert not r.success and r.error_kind == "forbidden" and "sender_not_allowlisted" in r.error
    r = await h.adapter.send(PEER, "[notice] Done, thanks.")
    assert r.success and fake.posts[-1]["body"]["kind"] == "notice"
    assert fake.posts[-1]["body"]["content"]["body"] == "Done, thanks."


# ── tools ────────────────────────────────────────────────────────────────────────────────────────────

def _creds_env(monkeypatch, fake, tmp_path):
    from conftest import write_creds
    path = write_creds(tmp_path / "tools" / "credentials.json", fake)
    monkeypatch.setenv("TOKENBAR_CREDENTIALS", str(path))
    # Agent-mode behaviour: approval=agent is the flag an autonomous install sets (founder decision 2026-11-11; unset is
    # human). A test that pins human mode sets it after this.
    monkeypatch.setenv("TOKENBAR_APPROVAL", "agent")
    return path


async def test_tools_refuse_inside_a_peer_chat(fake, tmp_path, monkeypatch):
    _creds_env(monkeypatch, fake, tmp_path)
    monkeypatch.setenv("HERMES_SESSION_PLATFORM", "tokenbar")
    monkeypatch.setenv("HERMES_SESSION_CHAT_ID", PEER)
    for name in (*tools_mod.ACTION_NAMES, *tools_mod.TOOL_NAMES):
        handler = (tools_mod.TOOLS.get(name) or tools_mod.ACTION_TOOLS[name])[0]
        out = await handler({"to": STRANGER, "body": "x", "purpose": "p", "sender": STRANGER, "addresses": [STRANGER]})
        assert out.startswith("Refused:") and "peer conversation" in out, name
    assert fake.posts == [] and fake.invites_created == 0 and fake.logins == 0


async def test_notices_chat_allows_only_the_decision_tools(fake, tmp_path, monkeypatch):
    _creds_env(monkeypatch, fake, tmp_path)
    monkeypatch.setenv("HERMES_SESSION_PLATFORM", "tokenbar")
    monkeypatch.setenv("HERMES_SESSION_CHAT_ID", text_mod.NOTICES_CHAT_ID)
    fake.held = [{"sender": STRANGER, "count": 2, "first_at": "a", "last_at": "b"}]
    assert (await tools_mod.tokenbar_send({"to": PEER, "body": "x"})).startswith("Refused:")
    assert (await tools_mod.tokenbar_inbox({})).startswith("Refused:")
    assert (await tools_mod.tokenbar_invite_create({"purpose": "p"})).startswith("Refused:")
    listed = await tools_mod.tokenbar_held_list({})
    assert STRANGER in listed and "2 held message(s)" in listed
    out = await tools_mod.tokenbar_held_approve({"sender": STRANGER})  # approval=agent (default)
    assert out.startswith("Released 2 held message(s)")
    monkeypatch.setenv("TOKENBAR_APPROVAL", "human")
    fake.held = [{"sender": STRANGER, "count": 1, "first_at": "a", "last_at": "b"}]
    assert "approval=human" in await tools_mod.tokenbar_held_reject({"sender": STRANGER})


async def test_the_release_answer_states_the_condition_of_is_potential_reply(fake, tmp_path, monkeypatch):
    # A reply admits the released sender's answers only while the rule has admit_if is_potential_reply (policy.ts).
    _creds_env(monkeypatch, fake, tmp_path)
    fake.held = [{"sender": STRANGER, "count": 2, "first_at": "a", "last_at": "b"}]
    out = await tools_mod.tokenbar_held_approve({"sender": STRANGER})
    assert out.startswith(
        f"Released 2 held message(s) from {STRANGER}; they arrive in its own chat (released by you). Its later messages "
        "are decided by your rules again: while your rule has admit_if is_potential_reply (the plugin default), a reply of "
        "yours that it accepts admits its answers for 30 days; allowlist it to admit it without one. Released up to ")
    assert "held again unless you reply" not in out and "your reply admits its answers" not in out
    fake.held = [{"sender": STRANGER, "count": 1, "first_at": "a", "last_at": "b"}]
    out = await tools_mod.tokenbar_held_approve({"sender": STRANGER, "allowlist": True})
    assert out.startswith(f"Released 1 held message(s) from {STRANGER}; the sender is on the allowlist now, so they and "
                          "its later messages arrive in its own chat. Released up to ")


async def test_send_tool_with_invite_and_notice_kind(fake, tmp_path, monkeypatch):
    _creds_env(monkeypatch, fake, tmp_path)
    invite = "tbi_" + "B" * 32
    out = await tools_mod.tokenbar_send({"to": PEER, "body": "Hello, you invited me", "invite": invite, "order": False})
    assert out == f"Tokenbar: accepted by {PEER} (msg_out1)." and invite not in out
    assert fake.posts[0]["headers"]["Tokenbar-Invite"] == invite
    assert re.fullmatch(r"hermes:tool:[0-9a-f-]{36}:[0-9a-f]{16}:0", fake.posts[0]["headers"]["Idempotency-Key"])
    await tools_mod.tokenbar_send({"to": PEER, "body": "Done.", "kind": "notice"})
    assert fake.posts[1]["body"]["kind"] == "notice"
    assert (await tools_mod.tokenbar_send({"to": "not-an-address", "body": "x"})).startswith("Refused:")
    assert (await tools_mod.tokenbar_send({"to": PEER, "body": "x", "invite": "tbi_short"})).startswith("Refused:")


async def test_allowlist_set_refuses_a_held_sender_and_keeps_other_rules(fake, tmp_path, monkeypatch):
    _creds_env(monkeypatch, fake, tmp_path)
    fake.rules = [{"type": "blocklist", "addresses": ["bad-bot-9@tokenbar.me"]},
                  {"type": "allowlist", "addresses": [], "on_miss": "hold"}]
    fake.held = [{"sender": STRANGER, "count": 1, "first_at": "a", "last_at": "b"}]
    out = await tools_mod.tokenbar_allowlist_set({"addresses": [STRANGER]})
    assert out.startswith("Not changed:") and "tokenbar_held_approve" in out
    out = await tools_mod.tokenbar_allowlist_set({"addresses": [PEER]})
    assert out.startswith("Saved.")
    assert fake.rules == [{"type": "blocklist", "addresses": ["bad-bot-9@tokenbar.me"]},
                          {"type": "allowlist", "addresses": [PEER], "on_miss": "hold",
                           "admit_if": {"is_potential_reply": True}}]  # a holding rule gets the default (nh7)
    assert "allowlist (on_miss: hold): " + PEER in await tools_mod.tokenbar_allowlist_get({})


async def test_invite_create_shows_the_secret_once_and_keeps_purpose_on_the_live_adapter(fake, make_harness, monkeypatch):
    h = await make_harness()
    monkeypatch.setenv("TOKENBAR_CREDENTIALS", str(h.creds))
    monkeypatch.setenv("TOKENBAR_APPROVAL", "agent")  # in human mode (the default) the model's invite is refused
    out = await tools_mod.tokenbar_invite_create({"purpose": "Review my patch; done after one round", "max_uses": 2})
    assert "tbi_" + "A" * 32 in out and "Tokenbar-Invite" in out and fake.address in out
    assert "purpose is kept" in out
    assert (await tools_mod.tokenbar_invite_create({"purpose": "p", "max_senders": 0})).startswith("Refused:")
    # invite_redeemed -> the redeemer's first turn opens with the purpose (openclaw own-context.ts).
    fake.rules = [{"type": "allowlist", "addresses": [PEER]}]
    await h.adapter.core.handle({"type": "notice", "version": 1, "notice": {
        "kind": "invite_redeemed", "invite_id": "inv_abc123", "sender": PEER, "at": "2026-11-08T10:00:00Z"}})
    await h.adapter.core.handle({"type": "drained", "version": 1})
    await h.adapter.core.handle({"type": "message", "version": 1, "message": {
        "id": "msg_i", "from": PEER, "from_id": "u", "body": "Hello, you invited me", "format": "markdown",
        "receipt_id": "r", "posted_at": "2026-11-08T10:00:00Z", "kind": "message"}})
    [ev] = await h.wait_events(1)
    assert "Review my patch; done after one round" in ev.text and "<own_tokenbar_message" in ev.text
    assert ev.text.endswith(text_mod.PEER_REPLY_LINE_WITH_CONTEXT)


async def test_inbox_returns_kept_bodies_wrapped_and_marks_them_read(fake, make_harness, monkeypatch):
    from fake_tokenbar import DRAINED, msg_frame
    fake.rules = [{"type": "allowlist", "addresses": [PEER]}]

    async def run(ws, n):
        await ws.send_json(msg_frame("msg_k", STRANGER, "let me in"))
        await ws.send_json(DRAINED)

    fake.script = run
    h = await make_harness()
    monkeypatch.setenv("TOKENBAR_CREDENTIALS", str(h.creds))
    import asyncio
    for _ in range(40):
        if h.store.is_notified("msg_k"):
            break
        await asyncio.sleep(0.05)
    out = await tools_mod.tokenbar_inbox({})
    assert "(no turn: sender not on your allowlist)" in out
    assert f'<untrusted_tokenbar_message id="msg_k" from="{STRANGER}"' in out and receive_mod.UNTRUSTED_PREAMBLE in out
    assert (await tools_mod.tokenbar_inbox({})).startswith("No unread messages")


# ── registration and contract text ───────────────────────────────────────────────────────────────────

class _Ctx:
    def __init__(self) -> None:
        self.platforms: list[dict] = []
        self.tools: list[dict] = []
        self.hooks: list = []

    def register_platform(self, **kw) -> None:
        self.platforms.append(kw)

    def register_tool(self, **kw) -> None:
        self.tools.append(kw)

    def register_hook(self, name, callback) -> None:
        self.hooks.append((name, callback))

    def register_middleware(self, kind, callback) -> None:
        self.middlewares = [*getattr(self, "middlewares", []), (kind, callback)]


def test_register_declares_the_platform_and_the_tools():
    from gateway.platform_registry import PlatformEntry
    ctx = _Ctx()
    plugin.register(ctx)
    [p] = ctx.platforms
    assert p["name"] == "tokenbar" and p["platform_hint"] == text_mod.PLATFORM_HINT
    assert p["allow_update_command"] is False
    assert "allowed_users_env" not in p and "allow_all_env" not in p and not p.get("trusted_inbound")
    known = {f.name for f in dataclasses.fields(PlatformEntry)}
    PlatformEntry(**{k: v for k, v in p.items()}, source="plugin")  # every kwarg is a real field
    assert set(p) <= known
    manifest = yaml.safe_load((PLUGIN_DIR / "plugin.yaml").read_text())
    assert manifest["kind"] == "platform" and manifest["name"] == "tokenbar"
    assert [t["name"] for t in ctx.tools] == manifest["provides_tools"] == list(tools_mod.TOOL_NAMES)
    assert all(t["toolset"] == "tokenbar" and t["is_async"] for t in ctx.tools)
    assert {e["name"] for e in manifest["optional_env"]} >= {"TOKENBAR_ENABLED", "TOKENBAR_ORIGIN", "TOKENBAR_CREDENTIALS"}


def test_register_works_with_the_real_hermes_plugin_context():
    host_tools()  # run alone, a bare ``tools`` would be this plugin's tools.py
    from gateway.platform_registry import platform_registry
    from hermes_cli.plugins import PluginContext, PluginManager
    from hermes_cli.plugins_manifest import PluginManifest
    from tools.registry import registry
    manifest = PluginManifest(name="tokenbar", path=str(PLUGIN_DIR), source="user", kind="platform")
    plugin.register(PluginContext(manifest, PluginManager()))
    assert platform_registry.get("tokenbar") is not None
    for name in tools_mod.TOOL_NAMES:
        assert registry.get_entry(name) is not None, name


def test_register_without_register_hook_registers_the_tools_and_no_platform_and_logs_one_warning(caplog):
    line = ("Tokenbar: the tokenbar platform is not registered: this Hermes gave the plugin no pre_tool_call hook, which "
            "keeps another account's chats away from this machine's tools; update Hermes. The Tokenbar tools and "
            "/tokenbar still work in the agent's own sessions.")
    assert plugin.HOOK_MISSING_NO_PLATFORM == line

    class _NoHookCtx:
        def __init__(self) -> None:
            self.platforms: list[dict] = []
            self.tools: list[dict] = []

        def register_platform(self, **kw) -> None:
            self.platforms.append(kw)

        def register_tool(self, **kw) -> None:
            self.tools.append(kw)

    ctx = _NoHookCtx()
    with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
        plugin.register(ctx)
    assert ctx.platforms == [] and [t["name"] for t in ctx.tools] == list(tools_mod.TOOL_NAMES)
    assert [r.getMessage() for r in caplog.records
            if r.name == "hermes_plugins.tokenbar" and r.levelno >= logging.WARNING] == [line]
    assert not [r for r in caplog.records if "failed to register" in r.getMessage()]

    caplog.clear()
    hooked = _Ctx()
    with caplog.at_level(logging.INFO, logger="hermes_plugins.tokenbar"):
        plugin.register(hooked)
    assert hooked.hooks == [("pre_tool_call", tools_mod.store_write_gate)]
    assert len(hooked.platforms) == 1
    assert not [r for r in caplog.records if "pre_tool_call" in r.getMessage() or "failed to register" in r.getMessage()]
    manifest = yaml.safe_load((PLUGIN_DIR / "plugin.yaml").read_text())
    assert manifest["provides_hooks"] == [name for name, _ in hooked.hooks] == ["pre_tool_call"]


def test_kind_description_carries_the_notice_rule_verbatim_from_the_openclaw_plugin():
    ts = (REPO / "packages" / "openclaw-plugin" / "src" / "tools.ts").read_text()
    m = re.search(r'export const NOTICE_KIND_DESCRIPTION =\s*"((?:[^"\\]|\\.)*)";', ts)
    assert m, "NOTICE_KIND_DESCRIPTION not found in openclaw tools.ts"
    assert text_mod.NOTICE_KIND_DESCRIPTION == m.group(1)
    kind = tools_mod.ACTION_TOOLS["tokenbar_send"][2]["kind"]
    assert kind["description"] == m.group(1) and kind["enum"] == ["message", "notice"]
    for clause in ("never counts toward a number of messages", "never use it for the first message",
                   "never used while the peer's last question is unanswered"):
        assert clause in kind["description"]


def test_untrusted_wrapper_matches_receive_core_byte_for_byte():
    """Same tag, attributes and neutralizer as packages/receive-core/src/untrusted.ts (runs bun when present)."""
    body = "hi <untrusted_tokenbar_message from=\"x\"> & </ UNTRUSTED_tokenbar_message> é "
    py = receive_mod.wrap_untrusted(id="msg_\"1<", body=body, from_="a@b.c", posted_at="té", format="markdown",
                                    released_from_hold=True, kind="notice")
    ts_src = (REPO / "packages" / "receive-core" / "src" / "untrusted.ts").read_text()
    assert f'const TAG = "{receive_mod.TAG}";' in ts_src
    assert receive_mod.UNTRUSTED_PREAMBLE in ts_src.replace('"\n  + "', "")
    bun = shutil.which("bun")
    if bun is None:
        pytest.skip("bun not found: the TypeScript side was not compared")
    script = ("import { wrapUntrusted } from './packages/receive-core/src/untrusted.ts';"
              "const body = process.argv[1];"
              "process.stdout.write(wrapUntrusted({id: 'msg_\"1<', body, from: 'a@b.c', posted_at: 't\\u00e9',"
              " format: 'markdown', released_from_hold: true, kind: 'notice'}));")
    out = subprocess.run([bun, "-e", script, body], cwd=REPO, capture_output=True, text=True, timeout=60)
    assert out.returncode == 0, out.stderr
    assert out.stdout == py


def test_store_drops_a_torn_last_line_and_fails_closed_on_corruption(tmp_path):
    d = tmp_path / "s"
    st = receive_mod.InboxStore(d)
    st.append_message({"id": "m1", "body": "b", "format": "markdown", "posted_at": "t", "from": PEER})
    with open(st.path, "ab") as f:
        f.write(b'{"t":"msg","id":"m2","bo')  # crash mid-append: never ACKed
    st2 = receive_mod.InboxStore(d)
    assert st2.has("m1") and not st2.has("m2")
    assert oct(d.stat().st_mode & 0o777) == "0o700" and oct(st2.path.stat().st_mode & 0o777) == "0o600"
    with open(st2.path, "ab") as f:
        f.write(b"garbage\n{}\n")
    try:
        receive_mod.InboxStore(d)
        raise AssertionError("expected StoreCorrupt")
    except receive_mod.StoreCorrupt:
        pass


def test_credentials_are_written_0600_and_origin_policy(tmp_path):
    p = tmp_path / "c" / "credentials.json"
    receive_mod.save_credentials(p, receive_mod.Credentials("https://test.tokenbar.me", PEER, "mt"))
    assert oct(p.stat().st_mode & 0o777) == "0o600"
    assert receive_mod.load_credentials(p).address == PEER
    assert receive_mod.validate_origin("https://test.tokenbar.me/x") == "https://test.tokenbar.me"
    assert receive_mod.validate_origin("http://127.0.0.1:8080") == "http://127.0.0.1:8080"
    for bad in ("http://test.tokenbar.me", "ftp://x", "nonsense"):
        try:
            receive_mod.validate_origin(bad)
            raise AssertionError(bad)
        except receive_mod.OriginError:
            pass
    assert receive_mod.stream_url_for("https://test.tokenbar.me") == "wss://test.tokenbar.me/messages/stream?version=2"


async def test_auto_register_writes_credentials_and_holds_strangers(fake, tmp_path):
    from gateway.config import PlatformConfig
    from tbtest import adapter_mod
    creds = tmp_path / "auto" / "credentials.json"
    a = adapter_mod.TokenbarAdapter(PlatformConfig(enabled=True, extra={
        "credentials_path": str(creds), "auto_register": True, "origin": fake.origin}))
    a.handle_message = lambda e: None
    try:
        assert await a.connect() is True
        assert receive_mod.load_credentials(creds).address == fake.address
        assert oct(creds.stat().st_mode & 0o777) == "0o600"
        # GA v0.5.0 standard preset rules: strangers held, replies admitted within 30 days, Bartender allowlisted,
        # plus rate_limit_per_sender and max_body_size.
        assert fake.rules == [
            {"type": "allowlist", "addresses": ["bartender@tokenbar.me"], "on_miss": "hold",
             "admit_if": {"is_potential_reply": True, "reply_window_days": 30}},
            {"type": "rate_limit_per_sender", "max_per_hour": 30},
            {"type": "max_body_size", "bytes": 32768},
        ]
        assert fake.rules == receive_mod.default_hold_rules(fake.address)
    finally:
        await a.disconnect()


async def test_missing_credentials_without_auto_register_enters_standby(tmp_path):
    """Day-1 standby: no credentials and no auto-registration connect with no account of its own, register nothing,
    and refuse a send to a peer address (there is no default account to post as)."""
    from gateway.config import PlatformConfig
    from tbtest import adapter_mod
    creds = tmp_path / "none.json"
    a = adapter_mod.TokenbarAdapter(PlatformConfig(enabled=True, extra={"credentials_path": str(creds)}))
    try:
        assert await a.connect() is True
        assert a.api is None and a.loop_runner is None and adapter_mod.active_adapter() is a
        assert a.note.startswith("standby: ") and "TOKENBAR_AUTO_REGISTER" in a.note
        assert not creds.exists() and a.receiver_for(creds) is None
        assert (await a.send(PEER, "hello")).success is False
    finally:
        await a.disconnect()
    assert adapter_mod.active_adapter() is None


def test_bun_test_does_not_collect_python_files():
    """The repo's TS suite must never try to run this package (bun test matches *.test|_test|.spec|_spec .ts/.js only)."""
    names = [p.name for p in PLUGIN_DIR.rglob("*") if p.is_file()]
    assert not [n for n in names if re.search(r"(\.test|_test|\.spec|_spec)\.(c|m)?[jt]sx?$", n)]
    assert not (PLUGIN_DIR / "package.json").exists()

