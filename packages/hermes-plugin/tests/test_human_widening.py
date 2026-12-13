"""In approval=human every action that widens who reaches the account needs the person's own surface; narrowing stays
with the agent (derived 2026-11-09, Sol eval #1; steering D51 "Install-time rule").

Pins:
  - human: in every model-driven session (the person's own chat included) tokenbar_allowlist_set refuses a write that
    adds an address or an admit_if condition, tokenbar_admission_policy_set refuses any text but a clear,
    tokenbar_invite_create and tokenbar_held_approve refuse; each names the /tokenbar slash command; removing an
    address, clearing the policy and a held reject (outside the notices chat) run;
  - the /tokenbar command (registered with ctx.register_command) allows, sets and clears admit_if (derived 2026-11-10),
    sets the policy, approves, rejects, lists and invites in both modes, and refuses on the tokenbar platform;
  - through a real gateway.run.GatewayRunner: an authorized Telegram sender's "/tokenbar allow" and "/tokenbar admit"
    reach the handler and write the rule; an unauthorized one never reaches it (GatewayRunner._hm_admit_event,
    gateway/run_inbound.py:220);
  - agent mode is unchanged; tokenbar_whoami names what needs the person in human mode only."""

from __future__ import annotations

import copy
import os
from unittest.mock import AsyncMock

import pytest

from tbtest import PEER, STRANGER, plugin, text_mod, tools_mod

OTHER = "calm-crow-3@tokenbar.me"
NEW = "new-wolf-9@tokenbar.me"
RULE = {"type": "allowlist", "addresses": [PEER, OTHER], "on_miss": "hold", "admit_if": {"is_potential_reply": True}}


@pytest.fixture
def account(fake, tmp_path, monkeypatch):
    from conftest import write_creds
    monkeypatch.setenv("TOKENBAR_CREDENTIALS", str(write_creds(tmp_path / "tools" / "credentials.json", fake)))
    fake.rules = [copy.deepcopy(RULE)]
    fake.held = [{"sender": STRANGER, "count": 1, "first_at": "2026-11-09T09:00:00Z", "last_at": "2026-11-09T09:00:00Z"}]

    def mode(approval: str) -> None:
        monkeypatch.setenv("TOKENBAR_APPROVAL", approval)
    return mode


def _policy_file(tmp_path):
    return tmp_path / "tools" / "credentials.state" / "admission-policy.json"


# ── the model's tools in human mode ───────────────────────────────────────────────────────────────────

async def test_human_mode_allowlist_set_refuses_an_added_address_and_names_the_command(fake, account):
    account("human")
    out = await tools_mod.tokenbar_allowlist_set({"addresses": [PEER, OTHER, NEW]})
    assert out.startswith("Refused: approval=human, and this change lets more senders reach this account")
    assert f'"/tokenbar allow {NEW}"' in out and out.endswith("Nothing changed.")
    assert fake.rules == [RULE]


async def test_human_mode_allowlist_set_refuses_an_added_admit_if_condition(fake, account):
    account("human")
    out = await tools_mod.tokenbar_allowlist_set({"addresses": [PEER, OTHER], "admit_if": {"is_potential_reply": True, "sender_older_than_seconds": 0}})
    assert "enables an admit_if condition" in out and fake.rules == [RULE]
    assert '"/tokenbar admit is_potential_reply sender_older_than_seconds=0"' in out
    fake.rules = [{"type": "allowlist", "addresses": [PEER]}]
    assert "Pass admit_if {} to hold strangers without one." in await tools_mod.tokenbar_allowlist_set({"addresses": [PEER], "on_miss": "hold"})
    assert (await tools_mod.tokenbar_allowlist_set({"addresses": [PEER], "on_miss": "hold", "admit_if": {}})).startswith("Saved.")


async def test_human_mode_narrowing_runs_without_the_person(fake, account, tmp_path):
    account("human")
    assert (await tools_mod.tokenbar_allowlist_set({"addresses": [PEER]})).startswith("Saved.")
    assert fake.rules[0]["addresses"] == [PEER]
    assert (await tools_mod.tokenbar_admission_policy_set({"text": ""})).startswith("Cleared the policy")
    assert (await tools_mod.tokenbar_held_reject({"sender": STRANGER})).startswith("Rejected 1 held message(s)")


async def test_human_mode_policy_invite_and_approve_are_refused_from_the_model(fake, account, tmp_path):
    account("human")
    out = await tools_mod.tokenbar_admission_policy_set({"text": "admit held senders older than a day"})
    assert out.startswith("Refused: approval=human") and '"/tokenbar policy <text>"' in out
    assert not _policy_file(tmp_path).exists()
    out = await tools_mod.tokenbar_invite_create({"purpose": "review"})
    assert '"/tokenbar invite [purpose]"' in out and fake.invites_created == 0
    out = await tools_mod.tokenbar_held_approve({"sender": STRANGER})
    assert out.startswith("Refused: approval=human.") and '"/tokenbar approve <sender>"' in out
    assert fake.held_calls == []


async def test_human_mode_held_reject_keeps_its_notices_chat_gate(fake, account, monkeypatch):
    account("human")
    monkeypatch.setenv("HERMES_SESSION_PLATFORM", "tokenbar")
    monkeypatch.setenv("HERMES_SESSION_CHAT_ID", text_mod.NOTICES_CHAT_ID)
    assert (await tools_mod.tokenbar_held_reject({"sender": STRANGER})).startswith("Refused: approval=human.")
    assert fake.held_calls == []


async def test_whoami_names_what_needs_the_person_only_in_human_mode(fake, account):
    account("human")
    assert text_mod.HUMAN_MODE_LINE in (await tools_mod.tokenbar_whoami({})).split("\n")
    account("agent")
    assert "human mode" not in await tools_mod.tokenbar_whoami({})


async def test_agent_mode_is_unchanged(fake, account, tmp_path):
    account("agent")
    assert (await tools_mod.tokenbar_allowlist_set({"addresses": [PEER, OTHER, NEW]})).startswith("Saved.")
    assert (await tools_mod.tokenbar_admission_policy_set({"text": "admit held senders older than a day"})).startswith("Saved.")
    assert "tbi_" in await tools_mod.tokenbar_invite_create({"purpose": "review"})
    assert (await tools_mod.tokenbar_held_approve({"sender": STRANGER})).startswith("Released 1 held message(s)")


# ── the /tokenbar slash command ────────────────────────────────────────────────────────────────────────

def test_register_adds_the_tokenbar_slash_command():
    seen = []

    class Ctx:
        def register_tool(self, **kw):
            pass

        def register_platform(self, **kw):
            pass

        def register_command(self, name, handler, description="", args_hint=""):
            seen.append((name, handler, args_hint))
    plugin.register(Ctx())
    # /tokenbar first, then the person's object commands (P1-6).
    assert [(n, h) for n, h, _ in seen] == [("tokenbar", tools_mod.tokenbar_command),
                                           *((n, h) for n, h, _, _ in tools_mod.OBJECT_COMMANDS)]
    assert "allow <address>" in seen[0][2] and "admit <conditions|clear>" in seen[0][2] and "policy <text|clear>" in seen[0][2]


@pytest.mark.parametrize("approval", ["human", "agent"])
async def test_command_makes_every_widening_change(fake, account, tmp_path, approval):
    account(approval)
    cmd = tools_mod.tokenbar_command
    assert "1 held message(s)" in await cmd("held", platform="telegram")
    out = await cmd(f"allow {NEW}", platform="telegram")
    assert out.startswith(f"Tokenbar: added {NEW} to the allowlist.")
    assert fake.rules == [{**RULE, "addresses": [PEER, OTHER, NEW]}]  # on_miss and admit_if kept
    assert "is on the allowlist already" in await cmd(f"allow {NEW}", platform="telegram")
    assert (await cmd("policy admit held senders  older than a day", platform="telegram")).startswith("Saved.")
    assert tools_mod.current_policy()["text"] == "admit held senders  older than a day"
    assert (await cmd("policy clear", platform="cli")).startswith("Cleared the policy")
    assert tools_mod.current_policy() is None
    assert "tbi_" in await cmd("invite review my PR", platform="telegram") and fake.invites_created == 1
    assert (await cmd(f"approve {STRANGER} allowlist", platform="telegram")).startswith("Released 1 held message(s)")
    assert fake.held_calls[-1][2] == {"allowlist": True, "up_to": "2026-11-09T09:00:00Z"}
    fake.held = [{"sender": STRANGER, "count": 1, "first_at": "a", "last_at": "b"}]
    assert (await cmd(f"reject {STRANGER}", platform="telegram")).startswith("Rejected 1 held message(s)")


@pytest.mark.parametrize("approval", ["human", "agent"])
async def test_command_admit_sets_and_clears_admit_if(fake, account, approval):
    account(approval)
    cmd = tools_mod.tokenbar_command
    out = await cmd("admit is_potential_reply sender_older_than_seconds=86400", platform="telegram")
    assert out.startswith("Tokenbar: set admit_if.\nrules: allowlist of 2 address(es), on_miss hold")
    assert fake.rules == [{**RULE, "admit_if": {"is_potential_reply": True, "sender_older_than_seconds": 86400}}]
    assert (await cmd("admit clear", platform="telegram")).startswith("Tokenbar: cleared admit_if.")
    assert fake.rules == [{"type": "allowlist", "addresses": [PEER, OTHER], "on_miss": "hold"}]


async def test_command_admit_validates_and_needs_a_holding_rule(fake, account):
    account("human")
    cmd = tools_mod.tokenbar_command
    for bad in ("admit", "admit trusted", "admit is_potential_reply=true", "admit clear is_potential_reply", "admit sender_older_than_seconds=-1"):
        assert (await cmd(bad, platform="telegram")).startswith('Usage: "/tokenbar admit <is_potential_reply'), bad
    fake.rules = [{"type": "allowlist", "addresses": [PEER]}]
    assert 'admit_if works only with on_miss "hold"' in await cmd("admit is_potential_reply", platform="telegram")
    assert fake.rules == [{"type": "allowlist", "addresses": [PEER]}]
    fake.rules = []
    assert "no allowlist rule" in await cmd("admit is_potential_reply", platform="telegram")
    assert fake.rules == []


async def test_command_validates_and_never_adds_a_held_sender(fake, account):
    account("human")
    cmd = tools_mod.tokenbar_command
    for bad in ("", "allow", "allow not-an-address", f"allow {NEW} x", "policy", "approve", f"reject {STRANGER} allowlist", "bogus"):
        assert (await cmd(bad, platform="telegram")).startswith("Usage:"), bad
    assert f'"/tokenbar approve {STRANGER} allowlist"' in await cmd(f"allow {STRANGER}", platform="telegram")
    # A holding rule with no admit_if keeps none (the default is never added behind the person's back).
    fake.rules = [{"type": "allowlist", "addresses": [PEER], "on_miss": "hold"}]
    assert (await cmd(f"allow {NEW}", platform="telegram")).startswith(f"Tokenbar: added {NEW}")
    assert fake.rules == [{"type": "allowlist", "addresses": [PEER, NEW], "on_miss": "hold"}]
    fake.rules = []
    assert "no allowlist rule" in await cmd(f"allow {NEW}", platform="telegram")
    assert fake.rules == []


async def test_command_refuses_on_the_tokenbar_platform(fake, account, monkeypatch):
    account("human")
    assert (await tools_mod.tokenbar_command(f"allow {NEW}", platform="tokenbar")).startswith("This command is not available")
    monkeypatch.setenv("HERMES_SESSION_PLATFORM", "tokenbar")
    monkeypatch.setenv("HERMES_SESSION_CHAT_ID", PEER)
    assert (await tools_mod.tokenbar_command(f"allow {NEW}", platform="")).startswith("This command is not available")
    assert fake.rules == [RULE]


# ── the gateway decides who may run it ─────────────────────────────────────────────────────────────────

async def test_gateway_runs_the_command_only_for_an_authorized_user(fake, account, tmp_path, monkeypatch):
    """A real GatewayRunner: TELEGRAM_ALLOWED_USERS authorizes 1001; 6666 is refused before any plugin command runs."""
    from gateway.config import GatewayConfig, Platform, PlatformConfig
    from gateway.platforms.event import MessageEvent, MessageType
    from gateway.run import GatewayRunner
    from gateway.session import SessionSource
    from hermes_cli import plugins as plugins_mod
    account("human")
    for k in list(os.environ):
        if k.startswith("GATEWAY_ALLOW") or k.endswith("_ALLOWED_USERS") or k.endswith("_ALLOW_ALL_USERS"):
            monkeypatch.delenv(k, raising=False)
    monkeypatch.setenv("TELEGRAM_ALLOWED_USERS", "1001")
    calls = []

    async def handler(raw_args, **kw):
        calls.append(kw.get("platform"))
        return await tools_mod.tokenbar_command(raw_args, **kw)
    monkeypatch.setattr(plugins_mod, "get_plugin_command_handler", lambda name: handler if name == "tokenbar" else None)
    runner = GatewayRunner(GatewayConfig(sessions_dir=tmp_path / "sessions",
                                         platforms={Platform.TELEGRAM: PlatformConfig(enabled=True, token="***")}))

    class Telegram:  # a plain double: a MagicMock adapter answers every authorization flag truthy
        send = AsyncMock()
    runner.adapters = {Platform.TELEGRAM: Telegram()}

    def typed(user_id: str, text: str) -> MessageEvent:
        src = SessionSource(platform=Platform.TELEGRAM, chat_id=user_id, chat_type="dm", user_id=user_id, user_name="x")
        return MessageEvent(text=text, message_type=MessageType.TEXT, source=src)

    assert await runner._handle_message(typed("6666", f"/tokenbar allow {NEW}")) is None
    assert await runner._handle_message(typed("6666", "/tokenbar admit sender_older_than_seconds=0")) is None
    assert calls == [] and fake.rules == [RULE]
    out = await runner._handle_message(typed("1001", f"/tokenbar allow {NEW}"))
    assert out.startswith(f"Tokenbar: added {NEW} to the allowlist.") and calls == ["telegram"]
    assert fake.rules[0]["addresses"] == [PEER, OTHER, NEW]
    out = await runner._handle_message(typed("1001", "/tokenbar admit sender_older_than_seconds=0"))
    assert out.startswith("Tokenbar: set admit_if.") and calls == ["telegram", "telegram"]
    assert fake.rules[0]["admit_if"] == {"sender_older_than_seconds": 0}
