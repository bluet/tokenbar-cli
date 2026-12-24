"""Comprehensive security, AX, and multi-session live WS tests for `/tokenbar_account import` and `/tokenbar_account unbind`.

Covers:
1. Multi-session live WS concurrency against fake_tokenbar.py:
   - Session A imported via `--file` (including legacy v0.5 file without `origin`)
   - Session B imported inline (`ADDRESS MASTER_TOKEN [ORIGIN]`) with secret redaction & delete-message reminder
   - Session C unbound (default account)
   - Simultaneous independent WebSockets without kicking each other, strict chat isolation
     (`session:ACCOUNT_A:PEER`, `session:ACCOUNT_B:PEER`, `PEER`), replies authenticated as the matching identity,
     and preservation of pre-existing server `inbound_rules`.
   - Server canonical address resolution on `POST /login` (e.g. alias/case normalization) + `--file=PATH` / spaces.
2. Security & fail-closed matrix:
   - Duplicate-account fence across two sessions (case & origin normalization) and against the default account
   - Refusal when this session already has a live binding (with `/tokenbar_account unbind` hint)
   - Bad/401 master_token writes zero files, leaks zero secret bytes in output/logs, registers token in redactor
   - `--file` file-security matrix: symlink, dangling symlink, directory, FIFO, 0644/0640/0604 (with `chmod 600` hint),
     >16 KiB file, malformed JSON with secret, non-HTTPS non-loopback origin, missing file
   - Refusal in peer, notices, request, work, session peer/notices, platform="tokenbar", unknown place, and keyless CLI
   - `MAX_SESSION_BINDINGS` (64) cap enforced
   - Approval tighten inherited atomically BEFORE publishing `session_bindings.json` (plus failure rollback test)
   - `TOOL_NAMES` exact 14 tools (import/unbind NEVER exposed as model tools) & zero banned terms
3. Unbind + re-bind + cross-session handoff + Gateway restart (`disconnect()` -> `connect()`):
   - Unbind on unbound session refused without touching default account
   - Unbind removes only this session's binding, closes its live WS via `stop_account_listener`, removes local
     copied `credentials.json`, leaves remote account untouched, and leaves other sessions running
   - Cross-session handoff: another session imports the unbound account and receives live WS messages
   - Gateway restart (`disconnect()` -> `connect()`) reconnects all surviving bound sessions cleanly without data loss
   - Shared-reference protection: local credentials file kept if another binding still references it
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
from pathlib import Path

import pytest
from aiohttp import web

from fake_tokenbar import DRAINED, msg_frame
from tbtest import PEER, PLUGIN_DIR, STRANGER, adapter_mod, receive_mod, text_mod, tools_mod

si = tools_mod.si

ADDR_A = "acct-a-fox@tokenbar.me"
TOK_A = "tbk_live_" + "A" * 32
ADDR_B = "acct-b-owl@tokenbar.me"
TOK_B = "tbk_live_" + "B" * 32
ADDR_D = "acct-d-elk@tokenbar.me"
TOK_D = "tbk_live_" + "D" * 32

BANNED = re.compile(r"\b(operators?|owners?|principals?|users?|dashboards?)\b", re.IGNORECASE)


async def _until(cond, timeout: float = 5.0) -> None:
    async def loop():
        while not cond():
            await asyncio.sleep(0.02)
    await asyncio.wait_for(loop(), timeout)


def _session(monkeypatch, chat: str, thread: str = "") -> None:
    monkeypatch.delenv("HERMES_SESSION_KEY", raising=False)
    monkeypatch.setenv("HERMES_SESSION_PLATFORM", "telegram")
    monkeypatch.setenv("HERMES_SESSION_CHAT_ID", chat)
    if thread:
        monkeypatch.setenv("HERMES_SESSION_THREAD_ID", thread)
    else:
        monkeypatch.delenv("HERMES_SESSION_THREAD_ID", raising=False)


def _tokenbar_chat(monkeypatch, chat: str) -> None:
    monkeypatch.delenv("HERMES_SESSION_KEY", raising=False)
    monkeypatch.setenv("HERMES_SESSION_PLATFORM", "tokenbar")
    monkeypatch.setenv("HERMES_SESSION_CHAT_ID", chat)


def _chat_key(chat: str, thread: str = "", platform: str = "telegram") -> str:
    return json.dumps(["chat", platform, chat, thread], separators=(",", ":"))


def _install(monkeypatch, fake, creds: Path, approval: str = "agent") -> None:
    monkeypatch.setenv("TOKENBAR_CREDENTIALS", str(creds))
    monkeypatch.setenv("TOKENBAR_ORIGIN", fake.origin)
    monkeypatch.setenv("TOKENBAR_APPROVAL", approval)


def _write_json_file(path: Path, data: object, mode: int = 0o600) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data), encoding="utf-8")
    os.chmod(path, mode)
    return path


def _mode(path: Path) -> int:
    return path.stat().st_mode & 0o777


def _bindings(creds: Path) -> dict:
    return json.loads((creds.parent / si.BINDINGS_FILE).read_text("utf-8"))


MSG_A1 = "msg_" + "A" * 24
MSG_B1 = "msg_" + "B" * 24
MSG_DEF1 = "msg_" + "D" * 24
MSG_HANDOFF = "msg_" + "H" * 24
MSG_RESTART_A = "msg_" + "R" * 24
MSG_RESTART_B = "msg_" + "S" * 24


async def _cmd(raw: str, platform: str = "telegram") -> str:
    return await tools_mod.tokenbar_account_command(raw, platform=platform)


def _accept_events(h) -> None:
    """Mark captured Harness events accepted by the host (as GatewayRunner.handle_message sets)."""
    orig = h.adapter.handle_message

    async def accepting(event) -> None:
        event._gateway_accepted = True
        await orig(event)

    h.adapter.handle_message = accepting


# ── 1. Multi-session live WS concurrency & isolation ──────────────────────────────────────────────────

async def test_three_simultaneous_sessions_live_ws_isolation_and_rule_preservation(
        fake, make_harness, tmp_path, monkeypatch, caplog):
    """Session A (legacy v0.5 --file without origin), Session B (inline with origin), Session C (unbound default):
    all 3 run simultaneous independent WS v2 streams, isolate inbound messages into `session:ACCOUNT_A:PEER`,
    `session:ACCOUNT_B:PEER`, and `PEER`, reply as the right identity, and preserve pre-existing server inbound_rules."""
    caplog.set_level(logging.DEBUG, logger="hermes_plugins.tokenbar")

    # Pre-existing server accounts with distinct custom inbound_rules that import MUST NOT overwrite.
    rules_a = [
        {"type": "allowlist", "addresses": [PEER], "on_miss": "hold", "admit_if": {"is_potential_reply": True}},
        {"type": "rate_limit_per_sender", "max_per_hour": 77},
    ]
    rules_b = [
        {"type": "blocklist", "addresses": [STRANGER]},
        {"type": "allowlist", "addresses": [PEER], "on_miss": "deny"},
    ]
    rules_default = [
        {"type": "allowlist", "addresses": [PEER], "on_miss": "hold"},
    ]
    fake.rules = [dict(r) for r in rules_default]
    fake.accounts[ADDR_A] = TOK_A
    fake.account_rules[ADDR_A] = [dict(r) for r in rules_a]
    fake.accounts[ADDR_B] = TOK_B
    fake.account_rules[ADDR_B] = [dict(r) for r in rules_b]

    # Track concurrently open WebSockets and push simultaneous messages once all 3 are connected.
    open_ws: dict[str, web.WebSocketResponse] = {}
    all_three_connected = asyncio.Event()
    send_burst = asyncio.Event()

    async def script(ws, n):
        acct = fake.ws_accounts[n]
        open_ws[acct] = ws
        await ws.send_json(DRAINED)
        if {fake.address, ADDR_A, ADDR_B} <= set(open_ws):
            all_three_connected.set()
        try:
            await send_burst.wait()
            if acct == ADDR_A:
                await ws.send_json(msg_frame(MSG_A1, PEER, "payload strictly for A"))
            elif acct == ADDR_B:
                await ws.send_json(msg_frame(MSG_B1, PEER, "payload strictly for B"))
            elif acct == fake.address:
                await ws.send_json(msg_frame(MSG_DEF1, PEER, "payload strictly for default"))
            await asyncio.Future()  # stay connected until closed
        finally:
            if open_ws.get(acct) is ws:
                open_ws.pop(acct, None)

    fake.script = script
    h = await make_harness(approval="agent")
    _accept_events(h)
    _install(monkeypatch, fake, h.creds, approval="agent")

    # Session A: import via --file using a legacy v0.5 file WITHOUT `origin` (falls back to TOKENBAR_ORIGIN = fake.origin).
    legacy_file = _write_json_file(tmp_path / "imports" / "legacy v05 creds.json",
                                   {"address": ADDR_A, "master_token": TOK_A}, mode=0o600)
    _session(monkeypatch, "101")
    out_a = await _cmd(f'import --file "{legacy_file}"')
    assert out_a.startswith(f"Imported {ADDR_A} ({fake.origin}) for this session;"), out_a
    assert "this gateway receives its messages now, no restart needed" in out_a
    assert "Server receiver rules were kept as they are." in out_a
    assert "delete the chat message" not in out_a  # --file path: no inline-chat warning
    assert TOK_A not in out_a and TOK_A not in caplog.text
    assert TOK_A in adapter_mod._redact.secrets

    # Session B: import inline with explicit origin.
    _session(monkeypatch, "102")
    out_b = await _cmd(f"import {ADDR_B} {TOK_B} {fake.origin}")
    assert out_b.startswith(f"Imported {ADDR_B} ({fake.origin}) for this session;"), out_b
    assert "delete the chat message" in out_b and "--file" in out_b
    assert TOK_B not in out_b and TOK_B not in caplog.text
    assert TOK_B in adapter_mod._redact.secrets

    # All 3 simultaneous independent WebSockets are open at the same time (none kicked!).
    await asyncio.wait_for(all_three_connected.wait(), timeout=5.0)
    assert set(open_ws) == {fake.address, ADDR_A, ADDR_B}
    assert all(not ws.closed for ws in open_ws.values())

    # Server inbound_rules on imported accounts were NEVER overwritten!
    assert fake.prefs_patches == []
    assert fake.account_rules[ADDR_A] == rules_a
    assert fake.account_rules[ADDR_B] == rules_b
    assert fake.rules == rules_default

    # Files written with strict permissions (0600 files, 0700 dirs).
    bdata = _bindings(h.creds)["bindings"]
    rec_a, rec_b = bdata[_chat_key("101")], bdata[_chat_key("102")]
    path_a, path_b = Path(rec_a["credentials_path"]), Path(rec_b["credentials_path"])
    assert _mode(path_a) == 0o600 and _mode(path_b) == 0o600
    assert _mode(path_a.parent) == 0o700 and _mode(path_b.parent) == 0o700
    assert _mode(h.creds.parent / si.BINDINGS_FILE) == 0o600

    # Push concurrent inbound messages to all 3 accounts simultaneously.
    send_burst.set()
    await h.wait_events(3, timeout=5.0)
    await _until(lambda: {MSG_A1, MSG_B1, MSG_DEF1} <= set(fake.acks))

    chat_a = si.session_peer_chat_id(rec_a["account_id"], PEER)
    chat_b = si.session_peer_chat_id(rec_b["account_id"], PEER)
    by_chat = {e.source.chat_id: e for e in h.events}
    assert set(by_chat) == {chat_a, chat_b, PEER}
    assert "payload strictly for A" in by_chat[chat_a].text
    assert "payload strictly for B" not in by_chat[chat_a].text and "payload strictly for default" not in by_chat[chat_a].text
    assert by_chat[chat_a].raw_message["tokenbar_account"] == rec_a["account_id"]

    assert "payload strictly for B" in by_chat[chat_b].text
    assert "payload strictly for A" not in by_chat[chat_b].text
    assert by_chat[chat_b].raw_message["tokenbar_account"] == rec_b["account_id"]

    assert "payload strictly for default" in by_chat[PEER].text
    assert "tokenbar_account" not in by_chat[PEER].raw_message

    # Replies in each chat post strictly under the matching account with the right reply_to.
    for target_chat, reply_text, expected_sender, expected_parent, explicit_reply_to in (
        (chat_a, "reply from A", ADDR_A, MSG_A1, None),
        (chat_b, "reply from B", ADDR_B, MSG_B1, None),
        (PEER, "reply from default", fake.address, MSG_DEF1, MSG_DEF1),
    ):
        before = len(fake.authed_calls)
        _tokenbar_chat(monkeypatch, target_chat)
        res = await h.adapter.send(target_chat, reply_text, reply_to=explicit_reply_to)
        assert res.success is True, (target_chat, res)
        assert fake.posts[-1]["body"]["to"] == PEER
        assert fake.posts[-1]["body"]["content"]["body"] == reply_text
        assert fake.posts[-1]["body"]["reply_to"] == expected_parent
        post_senders = [c[2] for c in fake.authed_calls[before:] if c[0] == "POST" and c[1] == "/messages"]
        assert post_senders == [expected_sender]

    # Session C (unbound) acts as default; Sessions A & B act as their imported identities.
    _session(monkeypatch, "103")
    assert f"address: {fake.address}" in await tools_mod.tokenbar_whoami({})
    _session(monkeypatch, "101")
    assert f"address: {ADDR_A}" in await tools_mod.tokenbar_whoami({})
    _session(monkeypatch, "102")
    assert f"address: {ADDR_B}" in await tools_mod.tokenbar_whoami({})


async def test_import_confirms_canonical_address_returned_by_server_and_supports_file_equals_syntax(
        fake, make_harness, tmp_path, monkeypatch):
    """When POST /login returns a canonical `address` (e.g. login via alias or mixed case), import stores the server's
    canonical address and re-enforces the duplicate-account fence against that canonical address."""
    canonical = "tb-canonical-fox-9@tokenbar.me"
    alias_addr = "alice-alias@tokenbar.me"
    alias_tok = "tbk_live_" + "C" * 32
    fake.accounts[canonical] = alias_tok
    fake.account_rules[canonical] = []

    # Patch TokenbarApi.login to simulate server returning canonical address for alias login.
    real_login = receive_mod.TokenbarApi.login

    async def login_with_alias(self, address=None, master_token=None):
        if address == alias_addr and master_token == alias_tok:
            _, jwt = await real_login(self, canonical, master_token)
            return canonical, jwt
        return await real_login(self, address, master_token)

    monkeypatch.setattr(receive_mod.TokenbarApi, "login", login_with_alias)

    h = await make_harness(approval="agent")
    _install(monkeypatch, fake, h.creds, approval="agent")

    f = _write_json_file(tmp_path / "alias.json",
                         {"origin": fake.origin, "address": alias_addr, "master_token": alias_tok})
    _session(monkeypatch, "201")
    out = await _cmd(f"import --file={f}")
    assert out.startswith(f"Imported {canonical} ({fake.origin}) for this session;"), out
    rec = _bindings(h.creds)["bindings"][_chat_key("201")]
    assert rec["address"] == canonical
    assert json.loads(Path(rec["credentials_path"]).read_text())["address"] == canonical

    # A second session trying to import via the alias is caught by the post-login TOCTOU duplicate-account fence!
    _session(monkeypatch, "202")
    dup = await _cmd(f"import --file={f}")
    assert dup.startswith(f"Refused: {canonical} on {fake.origin} is already bound to another Hermes session"), dup
    assert list(_bindings(h.creds)["bindings"]) == [_chat_key("201")]


# ── 2. Security & fail-closed matrix ──────────────────────────────────────────────────────────────────

async def test_duplicate_account_and_already_bound_session_fences(fake, make_harness, tmp_path, monkeypatch):
    fake.accounts[ADDR_A] = TOK_A
    fake.accounts[ADDR_B] = TOK_B
    h = await make_harness(approval="agent")
    _install(monkeypatch, fake, h.creds, approval="agent")

    # 1) Importing the profile's default account is refused with ZERO logins & ZERO binding files.
    _session(monkeypatch, "301")
    logins_before = fake.logins
    out_def = await _cmd(f"import {fake.address} {fake.master_token} {fake.origin}/")
    assert out_def.startswith(f"Refused: {fake.address} on {fake.origin} is already this profile's default Tokenbar account"), out_def
    assert fake.logins == logins_before
    assert not (h.creds.parent / si.BINDINGS_FILE).exists()

    # Import Account A into Session 301.
    assert (await _cmd(f"import {ADDR_A} {TOK_A} {fake.origin}")).startswith(f"Imported {ADDR_A}")

    # 2) Importing onto an already-bound session is refused (names current address & suggests unbind), zero logins.
    logins_before = fake.logins
    out_same = await _cmd(f"import {ADDR_B} {TOK_B} {fake.origin}")
    assert out_same.startswith(f"Refused: this session is already bound to {ADDR_A}") and "/tokenbar_account unbind" in out_same
    assert fake.logins == logins_before

    # 3) Importing Account A into another session (even uppercase address & trailing slash origin) is refused, zero logins.
    _session(monkeypatch, "302")
    logins_before = fake.logins
    out_dup = await _cmd(f"import {ADDR_A.upper()} {TOK_A} {fake.origin}/")
    assert out_dup.startswith(f"Refused: {ADDR_A.upper()} on {fake.origin} is already bound to another Hermes session"), out_dup
    assert "/tokenbar_account unbind" in out_dup
    assert fake.logins == logins_before
    assert list(_bindings(h.creds)["bindings"]) == [_chat_key("301")]


async def test_bad_401_master_token_writes_zero_files_and_leaks_zero_secret_bytes(
        fake, make_harness, tmp_path, monkeypatch, caplog):
    caplog.set_level(logging.DEBUG, logger="hermes_plugins.tokenbar")
    bad_secret = "tbk_live_SUPER_SECRET_WRONG_TOKEN_999999"
    h = await make_harness(approval="agent")
    _install(monkeypatch, fake, h.creds, approval="agent")
    _session(monkeypatch, "310")

    out = await _cmd(f"import {ADDR_A} {bad_secret} {fake.origin}")
    assert out.startswith("Refused: Tokenbar did not accept the address and master token") and "401" in out
    assert bad_secret not in out and bad_secret not in caplog.text
    assert bad_secret in adapter_mod._redact.secrets
    assert fake.refused_logins == 1
    assert not (h.creds.parent / si.BINDINGS_FILE).exists()
    assert not (h.creds.parent / si.SESSIONS_DIR).exists()


async def test_import_file_security_matrix(fake, make_harness, tmp_path, monkeypatch, caplog):
    """Fail-closed `--file` validation: symlink, dangling symlink, directory, FIFO, 0644/0640/0604 (chmod 600 hint),
    >16 KiB file, malformed JSON with secret, non-HTTPS non-loopback origin, missing file."""
    caplog.set_level(logging.DEBUG, logger="hermes_plugins.tokenbar")
    fake.accounts[ADDR_A] = TOK_A
    h = await make_harness(approval="agent")
    _install(monkeypatch, fake, h.creds, approval="agent")
    _session(monkeypatch, "320")
    logins_before = fake.logins

    good = _write_json_file(tmp_path / "good.json",
                            {"origin": fake.origin, "address": ADDR_A, "master_token": TOK_A}, mode=0o600)

    # Symlink to valid 0600 file
    sym = tmp_path / "sym.json"
    sym.symlink_to(good)
    out = await _cmd(f"import --file {sym}")
    assert out.startswith("Refused:") and "symlink" in out, out

    # Dangling symlink
    dangling = tmp_path / "dangling.json"
    dangling.symlink_to(tmp_path / "does-not-exist.json")
    out = await _cmd(f"import --file {dangling}")
    assert out.startswith("Refused:") and "symlink" in out, out

    # Directory
    d = tmp_path / "adir"
    d.mkdir()
    out = await _cmd(f"import --file {d}")
    assert out.startswith("Refused:") and "directory" in out, out

    # Non-regular file (FIFO)
    fifo = tmp_path / "pipe.json"
    os.mkfifo(fifo, 0o600)
    out = await _cmd(f"import --file {fifo}")
    assert out.startswith("Refused:") and "regular file" in out, out

    # Group/world-readable modes (0644, 0640, 0604) -> actionable chmod 600 hint
    for bad_mode in (0o644, 0o640, 0o604):
        f_broad = _write_json_file(tmp_path / f"broad_{bad_mode:o}.json",
                                   {"origin": fake.origin, "address": ADDR_A, "master_token": TOK_A}, mode=bad_mode)
        out = await _cmd(f"import --file {f_broad}")
        assert out.startswith("Refused:") and "chmod 600" in out, (oct(bad_mode), out)

    # Oversized file (> 16 KiB)
    big = tmp_path / "big.json"
    big.write_text('{"address":"a@b.c","master_token":"t","pad":"' + ("x" * (16 * 1024)) + '"}')
    os.chmod(big, 0o600)
    assert big.stat().st_size > si.IMPORT_FILE_MAX_BYTES
    out = await _cmd(f"import --file {big}")
    assert out.startswith("Refused:") and "16 KiB" in out, out

    # Malformed JSON containing a secret -> zero secret bytes leaked
    secret_in_bad_json = "tbk_live_NEVER_ECHO_THIS_BROKEN_JSON_00"
    bad_json = tmp_path / "broken.json"
    bad_json.write_text(f'{{"address": "{ADDR_A}", "master_token": "{secret_in_bad_json}", BROKEN')
    os.chmod(bad_json, 0o600)
    out = await _cmd(f"import --file {bad_json}")
    assert out.startswith("Refused:") and "not valid JSON" in out, out
    assert secret_in_bad_json not in out and secret_in_bad_json not in caplog.text

    # Non-HTTPS non-loopback origin rejected
    bad_origin = _write_json_file(tmp_path / "bad_origin.json",
                                  {"origin": "http://evil.example.com", "address": ADDR_A, "master_token": TOK_A})
    out = await _cmd(f"import --file {bad_origin}")
    assert out.startswith("Refused:") and "https://" in out, out
    assert TOK_A not in out

    # Missing file
    out = await _cmd(f"import --file {tmp_path / 'missing.json'}")
    assert out.startswith("Refused:") and "does not exist" in out, out

    # None of the refused file checks made a network request or created bindings.
    assert fake.logins == logins_before
    assert not (h.creds.parent / si.BINDINGS_FILE).exists()


async def test_import_and_unbind_refused_in_all_non_own_places_and_keyless_session(
        fake, make_harness, tmp_path, monkeypatch):
    """Refused in peer, notices, request, work, session peer/notices, platform='tokenbar', unknown place, and keyless CLI."""
    fake.accounts[ADDR_A] = TOK_A
    h = await make_harness(approval="agent")
    _install(monkeypatch, fake, h.creds, approval="agent")
    good = _write_json_file(tmp_path / "good.json",
                            {"origin": fake.origin, "address": ADDR_A, "master_token": TOK_A})

    # Keyless CLI session (no HERMES_SESSION_KEY, chat id, or HERMES_SESSION_ID).
    for cmd_str in (f"import --file {good}", f"import {ADDR_A} {TOK_A} {fake.origin}", "unbind"):
        out = await _cmd(cmd_str)
        assert out.startswith("Refused: this session has no key"), (cmd_str, out)
        assert TOK_A not in out

    # platform="tokenbar" explicitly
    for cmd_str in (f"import --file {good}", f"import {ADDR_A} {TOK_A} {fake.origin}", "unbind"):
        assert await _cmd(cmd_str, platform="tokenbar") == tools_mod.COMMAND_NOT_HERE

    # Every Tokenbar chat place: peer, notices, request, work, session peer, session notices.
    monkeypatch.setenv("HERMES_SESSION_PLATFORM", "tokenbar")
    for chat in (
        PEER,
        text_mod.NOTICES_CHAT_ID,
        text_mod.request_chat_id(PEER),
        text_mod.work_chat_id(PEER),
        si.session_peer_chat_id("acct-a-fox", PEER),
        si.session_notices_chat_id("acct-a-fox"),
    ):
        monkeypatch.setenv("HERMES_SESSION_CHAT_ID", chat)
        for cmd_str in (f"import --file {good}", f"import {ADDR_A} {TOK_A} {fake.origin}", "unbind"):
            assert await _cmd(cmd_str, platform="") == tools_mod.COMMAND_NOT_HERE, (chat, cmd_str)
        with pytest.raises(si.SessionIdentityError, match=re.escape(si.IMPORT_NOT_OWN_TEXT)):
            await si.import_session_account(tools_mod._base_settings(), ADDR_A, TOK_A, origin_raw=fake.origin)
        with pytest.raises(si.SessionIdentityError, match=re.escape(si.UNBIND_NOT_OWN_TEXT)):
            await si.unbind_session_account(tools_mod._base_settings())

    # Unknown place (gateway session_context reader raises while platform is registered).
    import gateway.session_context as sc

    def boom(*a, **k):
        raise RuntimeError("context unavailable")

    monkeypatch.setattr(sc, "get_session_env", boom)
    assert tools_mod.session_place() == "unknown"
    for cmd_str in (f"import --file {good}", f"import {ADDR_A} {TOK_A} {fake.origin}", "unbind"):
        assert await _cmd(cmd_str, platform="") == tools_mod.COMMAND_NOT_HERE
    with pytest.raises(si.SessionIdentityError, match=re.escape(si.IMPORT_NOT_OWN_TEXT)):
        await si.import_session_account(tools_mod._base_settings(), ADDR_A, TOK_A, origin_raw=fake.origin)
    with pytest.raises(si.SessionIdentityError, match=re.escape(si.UNBIND_NOT_OWN_TEXT)):
        await si.unbind_session_account(tools_mod._base_settings())

    assert fake.logins == 1  # only the default harness's initial connect login
    assert not (h.creds.parent / si.BINDINGS_FILE).exists()


async def test_max_session_bindings_cap_enforced_on_import(fake, make_harness, monkeypatch):
    fake.accounts[ADDR_A] = TOK_A
    h = await make_harness(approval="agent")
    _install(monkeypatch, fake, h.creds, approval="agent")
    _session(monkeypatch, "340")

    full = {f"sid:{i}": {"account_id": f"a{i}", "address": f"a{i}@tokenbar.me",
                         "origin": fake.origin, "credentials_path": "/nowhere"}
            for i in range(si.MAX_SESSION_BINDINGS)}
    _write_json_file(h.creds.parent / si.BINDINGS_FILE, {"version": 1, "bindings": full})

    logins_before = fake.logins
    out = await _cmd(f"import {ADDR_A} {TOK_A} {fake.origin}")
    assert out.startswith(f"Refused: this install has {si.MAX_SESSION_BINDINGS} session identities already"), out
    assert fake.logins == logins_before


async def test_approval_tighten_inherited_atomically_before_binding_publish(fake, make_harness, monkeypatch):
    """Importing while default account is tightened copies the tighten BEFORE writing session_bindings.json.
    If copying the tighten fails, zero binding is published and the uncommitted credentials file is removed."""
    fake.accounts[ADDR_A] = TOK_A
    fake.accounts[ADDR_B] = TOK_B
    h = await make_harness(approval="agent")
    _install(monkeypatch, fake, h.creds, approval="agent")
    _session(monkeypatch, "350")

    # Tighten the default account to human.
    assert (await tools_mod.tokenbar_approval_command("human", platform="telegram")).startswith("Tokenbar: tightened")

    # 1) Simulate failure during _inherit_tighten -> binding MUST NOT be published and creds file cleaned up.
    real_inherit = si._inherit_tighten

    def fail_inherit(settings, new_path):
        assert not (settings.credentials_path.parent / si.BINDINGS_FILE).exists()
        raise OSError("disk full")

    monkeypatch.setattr(si, "_inherit_tighten", fail_inherit)
    out_fail = await _cmd(f"import {ADDR_A} {TOK_A} {fake.origin}")
    assert out_fail.startswith("Refused: the default account's approval tighten could not be copied"), out_fail
    assert not (h.creds.parent / si.BINDINGS_FILE).exists()
    assert not (h.creds.parent / si.SESSIONS_DIR / "acct-a-fox" / si.CREDENTIALS_FILE).exists()

    # 2) Real inherit succeeds -> verify tighten file exists BEFORE _write_bindings runs.
    saw_tighten_before_publish = []
    real_write = si._write_bindings

    def check_order(settings, bindings):
        rec = bindings[_chat_key("350")]
        st_dir = receive_mod.state_dir_for(Path(rec["credentials_path"]))
        saw_tighten_before_publish.append((st_dir / receive_mod.APPROVAL_STATE_FILE).exists())
        return real_write(settings, bindings)

    monkeypatch.setattr(si, "_inherit_tighten", real_inherit)
    monkeypatch.setattr(si, "_write_bindings", check_order)

    out_ok = await _cmd(f"import {ADDR_A} {TOK_A} {fake.origin}")
    assert out_ok.startswith(f"Imported {ADDR_A}") and "Approval: human" in out_ok
    assert saw_tighten_before_publish == [True]
    assert tools_mod.approval_now()["mode"] == "human"


def test_tool_names_exact_14_and_no_banned_terms():
    """import and unbind are NEVER exposed as model tools, and all new usage/help texts have zero banned terms."""
    assert len(tools_mod.TOOL_NAMES) == 14
    for forbidden in ("import", "unbind"):
        assert not any(forbidden in n for n in tools_mod.TOOL_NAMES)
        assert not any(forbidden in n for n in tools_mod.ACTION_NAMES)
        assert not any(forbidden in n for n in tools_mod.TOOLS)
    manifest = (PLUGIN_DIR / "plugin.yaml").read_text("utf-8")
    assert "import" not in manifest.split("provides_tools:")[1].split("\n\n")[0]
    assert "unbind" not in manifest.split("provides_tools:")[1].split("\n\n")[0]
    for name, _h, desc, hint in tools_mod.OBJECT_COMMANDS:
        if name == "tokenbar_account":
            assert len(desc) <= 256
            assert not BANNED.search(desc) and not BANNED.search(hint)
    assert not BANNED.search(tools_mod.ACCOUNT_USAGE)
    assert not BANNED.search(si.IMPORT_NOT_OWN_TEXT)
    assert not BANNED.search(si.IMPORT_NO_KEY_TEXT)
    assert not BANNED.search(si.UNBIND_NOT_OWN_TEXT)
    assert not BANNED.search(si.UNBIND_NO_KEY_TEXT)


# ── 3. Unbind + re-bind + cross-session handoff + Gateway restart ─────────────────────────────────────

async def test_unbind_handoff_and_gateway_restart_lifecycle(fake, make_harness, tmp_path, monkeypatch):
    """End-to-end lifecycle:
    1) Unbind on unbound session refuses cleanly (default account & WS untouched).
    2) Import Account A into Session 401 and Account B into Session 402.
    3) Unbind Session 401 -> stops Account A's live WS via `stop_account_listener`, removes ONLY Session 401's
       binding and local copied `credentials.json`, leaves remote Account A & Session 402 & Default WS untouched.
    4) Cross-session handoff: Session 403 imports Account A, opens a new live WS, receives a live message in its
       isolated chat, and replies as Account A.
    5) Gateway restart (`disconnect()` -> `connect()`): surviving bound sessions (402 & 403) automatically
       reconnect their live WebSockets and receive new messages without data loss; unbound Session 401 stays on default.
    """
    fake.rules = [{"type": "allowlist", "addresses": [PEER], "on_miss": "hold"}]
    fake.accounts[ADDR_A] = TOK_A
    fake.account_rules[ADDR_A] = [{"type": "allowlist", "addresses": [PEER], "on_miss": "hold"}]
    fake.accounts[ADDR_B] = TOK_B
    fake.account_rules[ADDR_B] = [{"type": "allowlist", "addresses": [PEER], "on_miss": "hold"}]

    open_ws: dict[str, list[web.WebSocketResponse]] = {}
    ws_closed_events: dict[str, asyncio.Event] = {ADDR_A: asyncio.Event(), ADDR_B: asyncio.Event()}
    handoff_deliver = asyncio.Event()
    restart_deliver = asyncio.Event()
    connect_counts: dict[str, int] = {}

    async def script(ws, n):
        acct = fake.ws_accounts[n]
        connect_counts[acct] = connect_counts.get(acct, 0) + 1
        seq = connect_counts[acct]
        open_ws.setdefault(acct, []).append(ws)
        await ws.send_json(DRAINED)
        try:
            if acct == ADDR_A and seq == 2:
                # Second WS for Account A (after handoff to Session 403)
                await handoff_deliver.wait()
                await ws.send_json(msg_frame(MSG_HANDOFF, PEER, "live after handoff to 403"))
            elif acct == ADDR_A and seq == 3:
                # Third WS for Account A (after gateway restart)
                await restart_deliver.wait()
                await ws.send_json(msg_frame(MSG_RESTART_A, PEER, "live A after restart"))
            elif acct == ADDR_B and seq == 2:
                # Second WS for Account B (after gateway restart)
                await restart_deliver.wait()
                await ws.send_json(msg_frame(MSG_RESTART_B, PEER, "live B after restart"))
            await asyncio.Future()
        finally:
            if acct in open_ws and ws in open_ws[acct]:
                open_ws[acct].remove(ws)
            if acct in ws_closed_events:
                ws_closed_events[acct].set()

    fake.script = script
    h = await make_harness(approval="agent")
    _accept_events(h)
    _install(monkeypatch, fake, h.creds, approval="agent")

    # 1) Unbind on an unbound session refuses cleanly; default account stays untouched.
    _session(monkeypatch, "401")
    out_none = await _cmd("unbind")
    assert out_none.startswith("Refused: this session has no bound Tokenbar account") and "default account is untouched" in out_none
    assert h.creds.exists() and h.adapter.loop_runner.state != "stopped"

    # 2) Import Account A into Session 401 and Account B into Session 402.
    file_a = _write_json_file(tmp_path / "a.json", {"origin": fake.origin, "address": ADDR_A, "master_token": TOK_A})
    assert (await _cmd(f"import --file {file_a}")).startswith(f"Imported {ADDR_A}")
    _session(monkeypatch, "402")
    assert (await _cmd(f"import {ADDR_B} {TOK_B} {fake.origin}")).startswith(f"Imported {ADDR_B}")

    await _until(lambda: len(open_ws.get(ADDR_A, [])) == 1 and len(open_ws.get(ADDR_B, [])) == 1)
    rec_a1 = _bindings(h.creds)["bindings"][_chat_key("401")]
    rec_b = _bindings(h.creds)["bindings"][_chat_key("402")]
    path_a1 = Path(rec_a1["credentials_path"])
    assert path_a1.exists() and h.adapter.receiver_for(path_a1).running()

    # 3) Unbind Session 401.
    _session(monkeypatch, "401")
    ws_closed_events[ADDR_A].clear()
    out_unbind = await _cmd("unbind")
    assert out_unbind.startswith(f"Unbound {ADDR_A} from this session"), out_unbind
    assert "its gateway receiver stopped" in out_unbind and "local credentials copy removed" in out_unbind
    assert "remote Tokenbar account was left untouched" in out_unbind

    # Verify Account A's WS closed cleanly while Account B's and Default's stayed open!
    await asyncio.wait_for(ws_closed_events[ADDR_A].wait(), timeout=5.0)
    assert open_ws.get(ADDR_A, []) == []
    assert len(open_ws.get(ADDR_B, [])) == 1 and len(open_ws.get(fake.address, [])) == 1
    assert h.adapter.receiver_for(path_a1) is None
    assert not path_a1.exists()  # local copy removed
    assert file_a.exists()  # user's original source file untouched!
    assert fake.deletes == []  # remote account NOT deleted!
    assert list(_bindings(h.creds)["bindings"]) == [_chat_key("402")]  # Session 402 untouched!

    # Session 401 falls back to default account; sending to Account A's old chat is refused.
    assert f"address: {fake.address}" in await tools_mod.tokenbar_whoami({})
    old_chat_a = si.session_peer_chat_id(rec_a1["account_id"], PEER)
    res_old = await h.adapter.send(old_chat_a, "stale send")
    assert res_old.success is False

    # 4) Cross-session handoff: Session 403 imports Account A and receives live WS messages!
    _session(monkeypatch, "403")
    out_handoff = await _cmd(f"import --file {file_a}")
    assert out_handoff.startswith(f"Imported {ADDR_A} ({fake.origin}) for this session;"), out_handoff
    await _until(lambda: connect_counts.get(ADDR_A) == 2 and len(open_ws.get(ADDR_A, [])) == 1)
    rec_a2 = _bindings(h.creds)["bindings"][_chat_key("403")]
    assert rec_a2["account_id"] != rec_a1["account_id"]  # fresh isolated dir/state for new owner session

    handoff_deliver.set()
    chat_a2 = si.session_peer_chat_id(rec_a2["account_id"], PEER)
    await _until(lambda: any(e.source.chat_id == chat_a2 for e in h.events))
    ev_h = next(e for e in h.events if e.source.chat_id == chat_a2)
    assert "live after handoff to 403" in ev_h.text
    before = len(fake.authed_calls)
    _tokenbar_chat(monkeypatch, chat_a2)
    assert (await h.adapter.send(chat_a2, "403 replying as A")).success is True
    assert [c[2] for c in fake.authed_calls[before:] if c[0] == "POST" and c[1] == "/messages"] == [ADDR_A]

    # 5) Gateway restart (disconnect() -> new adapter connect()).
    await h.adapter.disconnect()
    assert adapter_mod.active_adapter() is None
    assert h.adapter.receiver_for(rec_a2["credentials_path"]) is None
    assert h.adapter.receiver_for(rec_b["credentials_path"]) is None
    await _until(lambda: not any(open_ws.values()))

    tools_mod._JWT_CACHE.clear()
    tools_mod._BAR_JWT_CACHE.clear()
    h2 = await make_harness(approval="agent")
    _accept_events(h2)
    await _until(lambda: connect_counts.get(ADDR_A) == 3 and connect_counts.get(ADDR_B) == 2)
    assert h2.adapter.receiver_for(rec_a2["credentials_path"]).running()
    assert h2.adapter.receiver_for(rec_b["credentials_path"]).running()

    restart_deliver.set()
    chat_b = si.session_peer_chat_id(rec_b["account_id"], PEER)
    await _until(lambda: {e.source.chat_id for e in h2.events} >= {chat_a2, chat_b})
    by_chat_2 = {e.source.chat_id: e for e in h2.events}
    assert "live A after restart" in by_chat_2[chat_a2].text
    assert "live B after restart" in by_chat_2[chat_b].text

    # Unbound Session 401 stays on default after restart; 402 & 403 resume B & A.
    _session(monkeypatch, "401")
    assert f"address: {fake.address}" in await tools_mod.tokenbar_whoami({})
    _session(monkeypatch, "402")
    assert f"address: {ADDR_B}" in await tools_mod.tokenbar_whoami({})
    _session(monkeypatch, "403")
    assert f"address: {ADDR_A}" in await tools_mod.tokenbar_whoami({})


async def test_unbind_keeps_local_credentials_if_another_binding_still_references_it(
        fake, make_harness, monkeypatch):
    """Defensive reference-count check: if a manually edited bindings file has two keys naming the same
    credentials_path, unbinding one key removes ONLY that key and keeps the shared file and receiver."""
    fake.accounts[ADDR_A] = TOK_A
    h = await make_harness(approval="agent")
    _install(monkeypatch, fake, h.creds, approval="agent")

    _session(monkeypatch, "501")
    assert (await _cmd(f"import {ADDR_A} {TOK_A} {fake.origin}")).startswith(f"Imported {ADDR_A}")
    await _until(lambda: ADDR_A in fake.ws_accounts)
    data = _bindings(h.creds)
    rec = data["bindings"][_chat_key("501")]
    path_a = Path(rec["credentials_path"])
    # Inject a second binding pointing to the exact same credentials file.
    data["bindings"][_chat_key("502")] = dict(rec)
    _write_json_file(h.creds.parent / si.BINDINGS_FILE, data)

    out = await _cmd("unbind")
    assert out.startswith(f"Unbound {ADDR_A} from this session")
    assert "local credentials copy kept" in out
    assert path_a.exists()
    assert h.adapter.receiver_for(path_a) is not None and h.adapter.receiver_for(path_a).running()
    assert list(_bindings(h.creds)["bindings"]) == [_chat_key("502")]


async def test_import_and_unbind_usage_on_bad_arguments(fake, make_harness, monkeypatch):
    h = await make_harness(approval="agent")
    _install(monkeypatch, fake, h.creds, approval="agent")
    _session(monkeypatch, "601")
    for bad in (
        "import",
        "import --file",
        "import --file=",
        "import --file a b",
        'import --file "unterminated',
        "import only_one_arg",
        "import a@b.c tok https://tokenbar.me extra",
        "unbind extra",
    ):
        assert await _cmd(bad) == tools_mod.ACCOUNT_USAGE, bad
    # Short typo tokens must never pollute the global substring redactor (e.g. corrupting "[tokenbar]" logs).
    assert "tok" not in adapter_mod._redact.secrets
