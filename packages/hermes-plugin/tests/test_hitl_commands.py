"""The person's object commands (P1-6): /tokenbar_account, /tokenbar_requests, /tokenbar_contacts, /tokenbar_invites,
/tokenbar_approval and /tokenbar_update (test_update_command.py), registered after /tokenbar (which keeps working). Each refuses on the tokenbar platform and in every
Tokenbar chat with no request; with no argument each only shows; a release covers only what was shown (D48 up_to); trust
refuses a held sender (pointing to "/tokenbar_requests trust") and a blocked one; block and unblock edit the blocklist
only; the master token rotation saves the new token atomically (0600), hands it to the live receiver and never shows or
logs it; in a session with an identity of its own every command acts as that identity."""

from __future__ import annotations

import copy
import json
import logging
import re

import pytest

from tbtest import PEER, STRANGER, receive_mod, text_mod, tools_mod

OTHER = "calm-crow-3@tokenbar.me"
NEW = "new-wolf-9@tokenbar.me"
FAR = "far-hawk-5@tokenbar.me"
RULE = {"type": "allowlist", "addresses": [PEER, OTHER], "on_miss": "hold", "admit_if": {"is_potential_reply": True}}
HELD = {"sender": STRANGER, "count": 2, "first_at": "2026-11-09T09:00:00Z", "last_at": "2026-11-09T09:05:00Z"}
COMMANDS = {name: handler for name, handler, _, _ in tools_mod.OBJECT_COMMANDS}
NAMES = ["tokenbar_account", "tokenbar_requests", "tokenbar_contacts", "tokenbar_invites", "tokenbar_approval",
         "tokenbar_alert_contact"]
ALL_NAMES = [*NAMES, "tokenbar_update"]
BANNED = re.compile(r"\b(operators?|owners?|principals?|users?|dashboards?)\b", re.IGNORECASE)


@pytest.fixture
def account(fake, tmp_path, monkeypatch):
    from conftest import write_creds
    creds = write_creds(tmp_path / "tools" / "credentials.json", fake)
    monkeypatch.setenv("TOKENBAR_CREDENTIALS", str(creds))
    monkeypatch.setenv("TOKENBAR_ORIGIN", fake.origin)
    fake.rules = [copy.deepcopy(RULE)]
    fake.held = [dict(HELD)]
    return creds


def _cmd(name: str):
    handler = COMMANDS[name]

    async def run(raw: str = "", platform: str = "telegram") -> str:
        return await handler(raw, platform=platform)
    return run


# ── registration ─────────────────────────────────────────────────────────────────────────────────────

def test_the_six_object_commands_register_after_tokenbar_with_short_clean_texts():
    seen = []

    class Ctx:
        def register_command(self, name, handler, description="", args_hint=""):
            seen.append((name, handler, description, args_hint))

    tools_mod.register_commands(Ctx())
    assert [s[0] for s in seen] == ["tokenbar", *ALL_NAMES] and tools_mod.OBJECT_COMMAND_NAMES == tuple(ALL_NAMES)
    assert seen[0][1] is tools_mod.tokenbar_command
    for name, handler, description, args_hint in seen[1:]:
        assert handler is COMMANDS[name] and 0 < len(description) <= 256 and args_hint, name
    texts = [s[2] for s in seen] + [s[3] for s in seen] + [
        tools_mod.ACCOUNT_USAGE, tools_mod.REQUESTS_USAGE, tools_mod.REQUESTS_GUIDANCE, tools_mod.CONTACTS_USAGE,
        tools_mod.INVITES_USAGE, tools_mod.APPROVAL_USAGE, tools_mod.ACCOUNT_REGISTER_DESCRIPTION, tools_mod.ROTATE_LOST,
        tools_mod.up.UPDATE_USAGE, tools_mod.up.MANUAL_UPDATE, tools_mod.up.AUTO_UPDATE_NOTE, tools_mod.up.APPLY_FALLBACK]
    for t in texts:
        assert not BANNED.search(t), t


def test_a_command_the_host_refuses_never_hides_the_others():
    seen = []

    class Ctx:
        def register_command(self, name, handler, description="", args_hint=""):
            if name == "tokenbar_contacts":
                raise ValueError("taken")
            seen.append(name)

    tools_mod.register_commands(Ctx())
    assert seen == ["tokenbar", "tokenbar_account", "tokenbar_requests", "tokenbar_invites", "tokenbar_approval",
                    "tokenbar_alert_contact", "tokenbar_update"]


# ── where they run ───────────────────────────────────────────────────────────────────────────────────

@pytest.mark.parametrize("name", ALL_NAMES)
async def test_every_object_command_refuses_in_a_tokenbar_chat_with_no_request(fake, account, monkeypatch, name):
    cmd = _cmd(name)
    assert await cmd("", platform="tokenbar") == tools_mod.COMMAND_NOT_HERE
    monkeypatch.setenv("HERMES_SESSION_PLATFORM", "tokenbar")
    for chat in (PEER, text_mod.NOTICES_CHAT_ID, text_mod.request_chat_id(PEER), text_mod.work_chat_id(PEER)):
        monkeypatch.setenv("HERMES_SESSION_CHAT_ID", chat)
        for raw in ("", f"trust {NEW}", "register", "rotate", "human", "check", "apply"):
            assert await cmd(raw, platform="") == tools_mod.COMMAND_NOT_HERE, (chat, raw)
    assert fake.authed_calls == [] and fake.logins == 0 and fake.registrations == 0


@pytest.mark.parametrize("name", NAMES)
async def test_no_argument_only_shows(fake, account, name):
    out = await _cmd(name)("")
    assert all(method == "GET" for method, _, _ in fake.authed_calls), fake.authed_calls
    assert fake.rules == [RULE] and fake.held == [HELD] and fake.held_calls == [] and fake.deletes == []
    assert fake.rotations == [] and fake.invites_created == 0 and fake.registrations == 0 and fake.prefs_patches == []
    assert not (account.parent / "credentials.state" / receive_mod.APPROVAL_STATE_FILE).exists()
    assert fake.master_token not in out
    expected = {
        "tokenbar_account": f"Tokenbar account: {fake.address} (the default account",
        "tokenbar_requests": "1 sender(s) awaiting approval (bodies withheld):",
        "tokenbar_contacts": f"Tokenbar contacts of {fake.address}:",
        "tokenbar_invites": f"Tokenbar: {fake.address} has no invites.",
        "tokenbar_approval": "Tokenbar: approval: human (install value)",
        "tokenbar_alert_contact": "Alert contact: not configured.",
    }[name]
    assert out.startswith(expected), out
    if name == "tokenbar_account":
        assert "master token signs in: yes" in out and f"active address: {fake.address}" in out
        assert "session binding: none possible (no session key)" in out and "session identities on this install" not in out
    if name == "tokenbar_requests":
        assert out.endswith(tools_mod.REQUESTS_GUIDANCE) and '"/tokenbar approve' not in out
    if name == "tokenbar_contacts":
        assert f"allowlist (on_miss: hold): {PEER}, {OTHER}" in out and "blocked: nobody" in out


# ── /tokenbar_requests ───────────────────────────────────────────────────────────────────────────────

async def test_requests_once_trust_and_reject_release_only_what_was_shown(fake, account):
    cmd = _cmd("tokenbar_requests")
    await cmd("")
    fake.held = [{**HELD, "last_at": "2026-11-09T09:30:00Z", "still_held": 1}]  # one more arrived after the list
    out = await cmd(f"once {STRANGER}")
    assert out.startswith(f"Released 2 held message(s) from {STRANGER}") and "still held: 1" in out
    assert fake.held_calls[-1] == (STRANGER, "approve", {"up_to": "2026-11-09T09:05:00Z"})  # D48: what was shown
    assert fake.rules == [RULE]

    fake.held = [dict(HELD)]
    await cmd("")
    out = await cmd(f"trust {STRANGER}")
    assert out.startswith(f"Released 2 held message(s) from {STRANGER}; the sender is on the allowlist now")
    assert fake.held_calls[-1] == (STRANGER, "approve", {"allowlist": True, "up_to": "2026-11-09T09:05:00Z"})
    assert fake.rules[0]["addresses"] == [PEER, OTHER, STRANGER]

    fake.held = [dict(HELD)]
    assert (await cmd(f"reject {STRANGER}")).startswith(f"Rejected 2 held message(s) from {STRANGER}")
    assert fake.held == []
    assert (await cmd(f"once {STRANGER}")) == f"Nothing is held from {STRANGER}; nothing changed."
    for bad in ("once", "once not-an-address", f"approve {STRANGER}", f"trust {STRANGER} now", "list"):
        assert await cmd(bad) == tools_mod.REQUESTS_USAGE, bad


# ── /tokenbar_contacts ───────────────────────────────────────────────────────────────────────────────

async def test_contacts_trust_and_untrust_keep_the_rule_and_never_admit_a_held_sender(fake, account):
    cmd = _cmd("tokenbar_contacts")
    assert (await cmd(f"trust {NEW}")).startswith(f"Tokenbar: added {NEW} to the allowlist.")
    assert fake.rules == [{**RULE, "addresses": [PEER, OTHER, NEW]}]  # on_miss and admit_if kept
    out = await cmd(f"trust {STRANGER}")
    assert f'"/tokenbar_requests trust {STRANGER}"' in out and out.endswith("Nothing changed.")
    assert (await cmd(f"untrust {NEW}")).startswith(f"Tokenbar: removed {NEW} from the allowlist")
    assert fake.rules == [RULE]
    assert await cmd(f"untrust {NEW}") == f"Tokenbar: {NEW} is not on the allowlist; nothing changed."


async def test_contacts_block_and_unblock_edit_the_blocklist_only(fake, account):
    cmd = _cmd("tokenbar_contacts")
    assert (await cmd(f"block {NEW}")).startswith(f"Tokenbar: blocked {NEW}; Tokenbar refuses its messages")
    assert fake.rules == [{"type": "blocklist", "addresses": [NEW]}, RULE]
    assert await cmd(f"block {NEW}") == f"Tokenbar: {NEW} is blocked already; nothing changed."
    out = await cmd(f"trust {NEW}")
    assert "is blocked" in out and f'"/tokenbar_contacts unblock {NEW}"' in out
    assert fake.rules == [{"type": "blocklist", "addresses": [NEW]}, RULE]
    await cmd(f"block {FAR}")
    assert fake.rules[0] == {"type": "blocklist", "addresses": [NEW, FAR]}
    assert "blocked: " in await cmd("") and f"blocked: {NEW}, {FAR}" in await cmd("")
    assert (await cmd(f"unblock {NEW}")).startswith(f"Tokenbar: unblocked {NEW}")
    assert fake.rules == [{"type": "blocklist", "addresses": [FAR]}, RULE]
    await cmd(f"unblock {FAR}")
    assert fake.rules == [RULE]  # an emptied blocklist rule is dropped
    assert await cmd(f"unblock {FAR}") == f"Tokenbar: {FAR} is not blocked; nothing changed."


async def test_contacts_policy_applies_a_preset_and_validates(fake, account):
    cmd = _cmd("tokenbar_contacts")
    out = await cmd("policy strict")
    assert out.startswith("Tokenbar: saved: applied strict receiver rules."), out
    assert fake.prefs_patches[-1] == {"preset": "strict"}
    assert fake.rules[0] == {
        "type": "allowlist",
        "addresses": [PEER, OTHER, *receive_mod.DEFAULT_PRESET_ALLOWLIST_ADDRESSES],
        "on_miss": "deny",
    }
    for bad in ("policy", "policy loose", "policy strict now", "trust", "trust not-an-address", "befriend " + NEW):
        assert await cmd(bad) == tools_mod.CONTACTS_USAGE, bad


# ── /tokenbar_invites ────────────────────────────────────────────────────────────────────────────────

async def test_invites_list_create_and_revoke(fake, account):
    cmd = _cmd("tokenbar_invites")
    out = await cmd("create review my patch")
    assert "tbi_" + "A" * 32 in out and fake.invites_created == 1  # the person's command: both approval modes
    listed = await cmd("")
    assert listed.startswith(f"Tokenbar invites of {fake.address} (1):")
    assert "- inv_abc123: 0 of 1 sender(s), expires 2026-11-09T10:00:00Z, allowlists its senders, secret tbi_AAAA...AAAA" in listed
    assert "tbi_" + "A" * 32 not in listed
    out = await cmd("revoke inv_abc123")
    assert out.startswith("Tokenbar: revoked invite inv_abc123;") and "/tokenbar_contacts untrust <address>" in out
    assert fake.invite_revokes == ["inv_abc123"] and "revoked 2026-11-09T10:20:00.000Z" in await cmd("")
    assert await cmd("revoke inv_missing") == "Tokenbar: this account has no invite inv_missing; nothing changed."
    assert (await cmd("revoke ../me")).startswith("Tokenbar: an invite id is inv_")
    assert fake.invite_revokes == ["inv_abc123"]
    for bad in ("revoke", "revoke a b", "delete inv_abc123"):
        assert await cmd(bad) == tools_mod.INVITES_USAGE, bad


# ── /tokenbar_approval ───────────────────────────────────────────────────────────────────────────────

async def test_approval_shows_tightens_and_unlocks_never_below_the_install_value(fake, account, monkeypatch):
    cmd = _cmd("tokenbar_approval")
    out = await cmd("agent")
    assert out.startswith("Tokenbar: the install value is human, so approval=agent needs the install config")
    monkeypatch.setenv("TOKENBAR_APPROVAL", "agent")
    assert (await cmd("")).startswith("Tokenbar: approval: agent (install value)")
    out = await cmd("human")
    assert out.startswith("Tokenbar: tightened; approval: human (tightened at ")
    assert out.endswith('"/tokenbar_approval unlock" returns to the install value.')
    assert (await cmd("")).startswith("Tokenbar: approval: human (tightened at ")
    assert (await cmd("unlock")).startswith("Tokenbar: cleared the tighten from ")
    assert (await cmd("")).startswith("Tokenbar: approval: agent (install value)")
    assert (await cmd("unlock")).startswith("Tokenbar: nothing to clear; approval: agent")
    for bad in ("clear", "human now", "person"):
        assert await cmd(bad) == tools_mod.APPROVAL_USAGE, bad


# ── /tokenbar_account ────────────────────────────────────────────────────────────────────────────────

async def test_account_rotate_saves_the_new_token_privately_and_never_shows_or_logs_it(fake, account, caplog):
    caplog.set_level(logging.DEBUG, logger="hermes_plugins.tokenbar")
    cmd = _cmd("tokenbar_account")
    old = fake.master_token
    out = await cmd("rotate")
    new = fake.master_token
    assert new != old and fake.rotations == [fake.address]
    assert out.startswith(f"Tokenbar: rotated the master token of {fake.address}; the new one is saved in {account}")
    assert json.loads(account.read_text()) == {"origin": fake.origin, "address": fake.address, "master_token": new}
    assert (account.stat().st_mode & 0o777) == 0o600
    for secret in (new, old):
        assert secret not in out and secret not in caplog.text
    # The next tool call uses the JWT the rotation answered (no login), and the new token signs in.
    logins = fake.logins
    await tools_mod.tokenbar_allowlist_get({})
    assert fake.logins == logins
    assert "master token signs in: yes" in await cmd("")


@pytest.mark.parametrize("answer, expected", [
    ((401, {"type": "about:blank", "status": 401, "reason": "login_failed"}), "Tokenbar: the master token was not accepted"),
    ((409, {"type": "about:blank", "status": 409, "reason": "conflict"}), "Tokenbar: this account's master token cannot be rotated (HTTP 409)"),
    ((503, {}), tools_mod.ROTATE_LOST),
    ((200, {"master_token": "tbk_live_short", "jwt": "x"}), "Tokenbar: the master token was rotated, but the answer held no usable new token"),
    ((200, {"address": "other-fox-2@tokenbar.me", "master_token": "tbk_live_" + "Z" * 32}), "Tokenbar: the master token was rotated, but"),
])
async def test_account_rotate_saves_nothing_unless_the_answer_holds_a_usable_token(fake, account, answer, expected):
    before = account.read_text()
    fake.rotate_answer = answer
    out = await _cmd("tokenbar_account")("rotate")
    assert out.startswith(expected), out
    assert account.read_text() == before and "tbk_live_" not in out


async def test_account_delete_and_usage(fake, account):
    cmd = _cmd("tokenbar_account")
    assert (await cmd(f"delete {PEER}")).startswith("refused: confirm_mismatch") and fake.deletes == []
    for bad in ("delete", "rotate now", f"delete {fake.address} now", "remove"):
        assert await cmd(bad) == tools_mod.ACCOUNT_USAGE, bad
    out = await cmd(f"delete {fake.address}")
    assert out.startswith(f"deleted: {fake.address} no longer exists") and "Credentials moved to " in out
    assert not account.exists() and fake.master_token not in out and len(fake.deletes) == 1


# ── in a session with an identity of its own ─────────────────────────────────────────────────────────

async def test_object_commands_act_as_the_sessions_own_identity(fake, make_harness, monkeypatch):
    h = await make_harness()
    fake.multi_register = True
    monkeypatch.setenv("TOKENBAR_CREDENTIALS", str(h.creds))
    monkeypatch.setenv("TOKENBAR_ORIGIN", fake.origin)
    monkeypatch.setenv("TOKENBAR_APPROVAL", "agent")
    monkeypatch.setenv("HERMES_SESSION_PLATFORM", "telegram")
    monkeypatch.setenv("HERMES_SESSION_CHAT_ID", "42")
    addr = "sess-1-otter@tokenbar.me"
    account_cmd = _cmd("tokenbar_account")
    assert (await account_cmd("register Research topic")).startswith(f"Registered {addr} for this session;")
    assert fake.register_bodies[-1]["name"] == "Research topic"
    shown = await account_cmd("")
    assert shown.startswith(f"Tokenbar account: {addr} (this session's own account, bound ")
    assert f"session binding: bound to {addr}" in shown and f"active address: {addr}" in shown
    assert "session identities on this install" not in shown  # never another session's count
    assert (await account_cmd("register")).startswith("Refused: this session already has its own Tokenbar account")

    before = len(fake.authed_calls)
    await _cmd("tokenbar_contacts")(f"block {NEW}")
    patches = [c for c in fake.authed_calls[before:] if c[0] == "PATCH"]
    assert patches and all(c[2] == addr for c in patches)
    assert fake.account_rules[addr][0] == {"type": "blocklist", "addresses": [NEW]} and fake.rules == []

    path = h.creds.parent / "sessions" / "sess-1-otter" / "credentials.json"
    await _cmd("tokenbar_approval")("human")
    assert (receive_mod.state_dir_for(path) / receive_mod.APPROVAL_STATE_FILE).exists()
    assert not (receive_mod.state_dir_for(h.creds) / receive_mod.APPROVAL_STATE_FILE).exists()

    out = await account_cmd("rotate")
    assert out.startswith(f"Tokenbar: rotated the master token of {addr}") and "This gateway's receiver uses it" in out
    assert fake.rotations == [addr] and json.loads(path.read_text())["master_token"] == fake.accounts[addr]
    assert json.loads(h.creds.read_text())["master_token"] == fake.master_token  # the default account untouched


async def test_the_legacy_tokenbar_command_keeps_working(fake, account, monkeypatch):
    monkeypatch.setenv("TOKENBAR_APPROVAL", "agent")
    assert "1 sender(s) awaiting approval" in await tools_mod.tokenbar_command("held", platform="telegram")
    out = await tools_mod.tokenbar_command("approval human", platform="telegram")
    assert out.endswith('"/tokenbar approval clear" returns to the install value.')
    assert (await tools_mod.tokenbar_command("", platform="telegram")).startswith("Usage:")


# ── Pass-2 fixes ─────────────────────────────────────────────────────────────────────────────────────

async def test_the_model_cannot_register_a_session_account_with_approval_human(fake, make_harness, monkeypatch):
    h = await make_harness()
    fake.multi_register = True
    monkeypatch.setenv("TOKENBAR_CREDENTIALS", str(h.creds))
    monkeypatch.setenv("TOKENBAR_ORIGIN", fake.origin)
    monkeypatch.setenv("HERMES_SESSION_PLATFORM", "telegram")
    monkeypatch.setenv("HERMES_SESSION_CHAT_ID", "42")
    monkeypatch.delenv("TOKENBAR_APPROVAL", raising=False)  # human (the default)
    assert await tools_mod.tokenbar_account_register({}) == tools_mod.REGISTER_PERSON_ONLY
    # An install value of agent made human by a tighten: still refused (a new identity never escapes the tighten).
    monkeypatch.setenv("TOKENBAR_APPROVAL", "agent")
    assert (await _cmd("tokenbar_approval")("human")).startswith("Tokenbar: tightened")
    assert await tools_mod.tokenbar_account_register({}) == tools_mod.REGISTER_PERSON_ONLY
    assert fake.registrations == 0 and not (h.creds.parent / "session_bindings.json").exists()


async def test_registering_while_tightened_copies_the_tighten_to_the_new_account(fake, make_harness, monkeypatch):
    h = await make_harness()
    fake.multi_register = True
    monkeypatch.setenv("TOKENBAR_CREDENTIALS", str(h.creds))
    monkeypatch.setenv("TOKENBAR_ORIGIN", fake.origin)
    monkeypatch.setenv("TOKENBAR_APPROVAL", "agent")
    monkeypatch.setenv("HERMES_SESSION_PLATFORM", "telegram")
    monkeypatch.setenv("HERMES_SESSION_CHAT_ID", "42")
    assert (await _cmd("tokenbar_approval")("human")).startswith("Tokenbar: tightened")  # the default account
    out = await _cmd("tokenbar_account")("register")  # the person's command registers in human mode
    assert out.startswith("Registered sess-1-otter@tokenbar.me for this session;") and "Approval: human" in out
    path = h.creds.parent / "sessions" / "sess-1-otter" / "credentials.json"
    assert receive_mod.ApprovalStateStore(receive_mod.state_dir_for(path)).effective("agent")["source"] == "tightened"
    assert tools_mod.approval_now()["mode"] == "human"  # this session acts as the new account: still human


async def test_untrust_removes_the_address_from_every_allowlist_rule(fake, account):
    second = {"type": "allowlist", "addresses": [NEW.upper(), FAR], "on_miss": "deny"}
    fake.rules = [{**RULE, "addresses": [PEER, NEW, OTHER]}, second]
    out = await _cmd("tokenbar_contacts")(f"untrust {NEW}")
    assert out.startswith(f"Tokenbar: removed {NEW} from the allowlist"), out
    assert fake.rules == [RULE, {**second, "addresses": [FAR]}]


@pytest.mark.parametrize("body", [{}, {"inbound_rules": None}, {"inbound_rules": "x"}])
async def test_contacts_writes_refuse_an_unreadable_rule_list(fake, account, monkeypatch, body):
    real = tools_mod._Session.expect

    async def expect(self, method, path, ok=(200,), **kw):
        res = await real(self, method, path, ok, **kw)
        if method == "GET" and path == "/me/communication-preferences":
            return receive_mod.ApiResponse(200, body, res.headers)
        return res
    monkeypatch.setattr(tools_mod._Session, "expect", expect)
    for raw in (f"trust {NEW}", f"untrust {PEER}", f"block {NEW}", f"unblock {NEW}"):
        assert await _cmd("tokenbar_contacts")(raw) == tools_mod.UNREADABLE_RULES, raw
    assert fake.prefs_patches == [] and fake.rules == [RULE]


async def test_contacts_read_and_write_one_pinned_session(fake, account, monkeypatch):
    opened = []
    real_init = tools_mod._Session.__init__

    def init(self):
        real_init(self)
        opened.append(self)
    monkeypatch.setattr(tools_mod._Session, "__init__", init)
    for raw in (f"trust {NEW}", f"untrust {NEW}", f"block {NEW}", f"unblock {NEW}"):
        opened.clear()
        await _cmd("tokenbar_contacts")(raw)
        assert len(opened) == 1, raw  # one account read and written, never a second session in between


async def test_a_formatting_failure_never_advances_what_counts_as_shown(fake, account, monkeypatch):
    def boom(*a, **k):
        raise receive_mod.StoreCorrupt("format failed")
    monkeypatch.setattr(tools_mod, "format_held", boom)
    receive_mod.shown_held(account).show_list([])
    assert (await _cmd("tokenbar_requests")("")).startswith("Tokenbar: format failed")
    assert receive_mod.shown_held(account).last_at(STRANGER) is None  # nothing counts as shown
    assert "approval releases only up to what this list showed" in tools_mod.REQUESTS_GUIDANCE
    assert "deletes every message held from it now" in tools_mod.REQUESTS_GUIDANCE


async def test_rotate_keeps_a_token_of_an_unusual_shape_and_never_shows_it(fake, account, caplog):
    caplog.set_level(logging.DEBUG, logger="hermes_plugins.tokenbar")
    token = "srv-" + "q" * 28  # not tbk_live_..., but usable: saved, never thrown away
    fake.rotate_answer = (200, {"address": fake.address, "master_token": token})
    out = await _cmd("tokenbar_account")("rotate")
    assert out.startswith(f"Tokenbar: rotated the master token of {fake.address}"), out
    assert json.loads(account.read_text())["master_token"] == token
    assert token not in out and token not in caplog.text and "shape=unusual" in caplog.text


@pytest.mark.parametrize("token", ["short", "has space inside the token", "x" * 257, "line\nbreak-token-value", None, 7])
async def test_rotate_refuses_a_token_that_cannot_sign_in(fake, account, token):
    before = account.read_text()
    fake.rotate_answer = (200, {"master_token": token})
    out = await _cmd("tokenbar_account")("rotate")
    assert out.startswith("Tokenbar: the master token was rotated, but the answer held no usable new token"), out
    assert account.read_text() == before


async def test_rotate_refuses_the_old_token_as_the_new_one(fake, account):
    before = account.read_text()
    fake.rotate_answer = (200, {"master_token": fake.master_token})
    out = await _cmd("tokenbar_account")("rotate")
    assert "no usable new token" in out and account.read_text() == before
