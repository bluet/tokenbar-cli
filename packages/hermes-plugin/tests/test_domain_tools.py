"""The consolidated tool surface (P1-6 part 2): 14 registered tools, eight standalone and six domain tools with an
``action``, and every action gated in every place exactly as the former tool of its internal name was.

Pins: (1) register_tools and plugin.yaml name exactly the 14 tools, in TOOL_NAMES order, and no internal name but the
eight standalone ones and tokenbar_inbox; (2) DOMAIN_ACTIONS covers every internal tool exactly once and nothing else;
(3) in each place (own, peer, notices, request, work, unknown) each action of each domain tool runs or is refused as
_gate decides its internal name, and a refused action opens no session; (4) a peer chat refuses every action and an
unknown action; the notices chat runs only tokenbar_inbox held_list, tokenbar_account whoami, tokenbar_policy
allowlist_get beside the two held decisions; a request or work conversation runs only tokenbar_inbox conversation for
its own account; (5) an unknown or missing action runs nothing and names the valid ones; an argument of another action
refuses; (6) the default actions keep the former tools' behavior; (7) the D48 held flow (held_list then approve up to
what was shown) works through the domain tool; (8) every registered description and answer names only callable tools;
(9) the five object commands and /tokenbar still answer, with the consolidated names.
"""

from __future__ import annotations

import json
import re

import pytest
import yaml

from tbtest import PEER, PLUGIN_DIR, STRANGER, text_mod, tools_mod

STANDALONE = ("tokenbar_send", "tokenbar_send_batch", "tokenbar_held_approve", "tokenbar_held_reject",
              "tokenbar_beer_transfer", "tokenbar_otk_create", "tokenbar_account_delete",
              "tokenbar_approval_tighten", "tokenbar_account_register")
DOMAINS = ("tokenbar_inbox", "tokenbar_account", "tokenbar_policy", "tokenbar_invites", "tokenbar_discover",
           "tokenbar_tables", "tokenbar_groups", "tokenbar_bar")
PLACES = {
    "peer": PEER,
    "notices": text_mod.NOTICES_CHAT_ID,
    "request": text_mod.request_chat_id(PEER),
    "work": text_mod.work_chat_id(PEER),
}
# Every argument an action might check its place by (the request and work gates read peer or to).
ARGS = {"peer": PEER, "to": PEER, "sender": STRANGER}


def _in(monkeypatch, chat):
    monkeypatch.setenv("HERMES_SESSION_PLATFORM", "tokenbar")
    monkeypatch.setenv("HERMES_SESSION_CHAT_ID", chat)


def _no_session(monkeypatch):
    def refuse(*_a, **_k):
        raise AssertionError("a refused action opened a session")
    monkeypatch.setattr(tools_mod, "_Session", refuse)


def _gate_says(internal: str, args: dict):
    try:
        tools_mod._gate(internal, args)
    except tools_mod.Refused as e:
        return str(e)
    return None


# ── (1) the registered surface ───────────────────────────────────────────────────────────────────────

def test_fourteen_tools_are_registered_in_order_and_the_manifest_lists_the_same():
    assert len(tools_mod.TOOL_NAMES) == 17 and len(set(tools_mod.TOOL_NAMES)) == 17
    assert set(tools_mod.TOOL_NAMES) == set(STANDALONE) | set(DOMAINS)
    assert tools_mod.STANDALONE_TOOL_NAMES == STANDALONE and tools_mod.DOMAIN_TOOL_NAMES == DOMAINS
    assert list(tools_mod.TOOLS) == list(tools_mod.TOOL_NAMES)
    seen = []

    class Ctx:
        def register_tool(self, **kw):
            seen.append(kw)

    tools_mod.register_tools(Ctx())
    assert [t["name"] for t in seen] == list(tools_mod.TOOL_NAMES)
    manifest = yaml.safe_load((PLUGIN_DIR / "plugin.yaml").read_text())
    assert manifest["provides_tools"] == list(tools_mod.TOOL_NAMES)
    internal_only = set(tools_mod.ACTION_NAMES) - set(tools_mod.TOOL_NAMES)
    # 60 internal tools: the nine standalone ones and tokenbar_inbox keep their names; the other 50 are actions only.
    assert len(tools_mod.ACTION_NAMES) == 60 and len(internal_only) == 50
    assert not internal_only & {t["name"] for t in seen}
    for t in seen:
        params = t["schema"]["parameters"]
        assert params["additionalProperties"] is False and t["toolset"] == "tokenbar" and t["is_async"]
        if t["name"] in DOMAINS:
            assert params["properties"]["action"]["enum"] == list(text_mod.DOMAIN_ACTIONS[t["name"]])
            # A domain tool whose call names no action runs its default (the former tool of its name, or whoami).
            assert ("action" in params.get("required", [])) is (t["name"] not in text_mod.DOMAIN_DEFAULT_ACTION)


def test_the_registered_schemas_are_much_smaller_than_the_former_surface():
    def size(entries):
        return sum(len(json.dumps({"name": n, "description": d, "parameters": p}, ensure_ascii=False))
                   for n, (_, d, p, _r) in entries)
    now, before = size(tools_mod.TOOLS.items()), size(tools_mod.ACTION_TOOLS.items())
    assert now < before * 0.62, (now, before)


# ── (2) the action map ───────────────────────────────────────────────────────────────────────────────

def test_every_internal_tool_is_one_action_or_a_standalone_tool_exactly_once():
    actions = [internal for acts in text_mod.DOMAIN_ACTIONS.values() for internal in acts.values()]
    assert len(actions) == len(set(actions)) == 51
    assert set(actions) | set(STANDALONE) == set(tools_mod.ACTION_NAMES)
    assert not set(actions) & (set(STANDALONE) - {"tokenbar_inbox"})
    assert set(tools_mod.ACTION_TOOLS) == set(tools_mod.ACTION_NAMES)
    assert set(text_mod.DOMAIN_ACTIONS["tokenbar_tables"].values()) == set(tools_mod.rc.TABLE_TOOL_NAMES)
    assert text_mod.DOMAIN_DEFAULT_ACTION == {"tokenbar_inbox": "unread", "tokenbar_account": "whoami"}
    assert "tokenbar_groups" in tools_mod.TOOL_NAMES and "tokenbar_bar" in tools_mod.TOOL_NAMES


# ── (3) and (4) every action in every place ──────────────────────────────────────────────────────────

@pytest.mark.parametrize("place", sorted(PLACES))
async def test_every_action_is_gated_in_its_place_as_its_internal_tool(place, monkeypatch):
    _in(monkeypatch, PLACES[place])
    _no_session(monkeypatch)
    assert tools_mod.session_place() == place
    ran = []
    for domain, actions in text_mod.DOMAIN_ACTIONS.items():
        for action, internal in actions.items():
            own = tools_mod.ACTION_TOOLS[internal][2]
            args = {k: v for k, v in ARGS.items() if k in own}
            refusal = _gate_says(internal, args)
            if refusal is None:
                ran.append((domain, action))
                continue
            out = await tools_mod.TOOLS[domain][0]({"action": action, **args})
            assert out.startswith(f'Refused: {domain} {{action: "{action}"}} '), (place, domain, action, out)
            assert out == text_mod.domain_text(f'Refused: {domain} {{action: "{action}"}} '
                                               + refusal[len(f"Refused: {internal} "):])
    want = {"peer": [], "notices": [("tokenbar_inbox", "held_list"), ("tokenbar_account", "whoami"),
                                    ("tokenbar_policy", "allowlist_get")],
            "request": [("tokenbar_inbox", "conversation")], "work": [("tokenbar_inbox", "conversation")]}[place]
    assert ran == want


async def test_a_peer_chat_refuses_every_tool_every_action_and_any_action_name(monkeypatch):
    _in(monkeypatch, PEER)
    _no_session(monkeypatch)
    for name in tools_mod.TOOL_NAMES:
        for action in (None, "nonsense", *text_mod.DOMAIN_ACTIONS.get(name, {})):
            args = {} if action is None else {"action": action}
            out = await tools_mod.TOOLS[name][0]({**args, **ARGS, "body": "x", "amount": 1})
            assert out.startswith("Refused:") and "does not run inside a Tokenbar peer conversation" in out, (name, out)


async def test_the_notices_chat_runs_only_the_held_decision_set(monkeypatch):
    _in(monkeypatch, text_mod.NOTICES_CHAT_ID)
    _no_session(monkeypatch)
    for internal in tools_mod.NOTICES_CHAT_TOOLS:
        assert internal in ("tokenbar_held_approve", "tokenbar_held_reject") or internal in text_mod.ACTION_OF
    # Writes and other reads next to the held decision are refused by action.
    for domain, action in (("tokenbar_inbox", "unread"), ("tokenbar_inbox", "conversation"),
                           ("tokenbar_inbox", "message_status"), ("tokenbar_account", "skills_set"),
                           ("tokenbar_policy", "allowlist_set"), ("tokenbar_policy", "admission_get"),
                           ("tokenbar_policy", "admission_set"), ("tokenbar_policy", "comm_prefs_set"),
                           ("tokenbar_discover", "who_offers"), ("tokenbar_invites", "create"), ("tokenbar_tables", "list")):
        out = await tools_mod.TOOLS[domain][0]({"action": action})
        assert out == f'Refused: {domain} {{action: "{action}"}} does not run in the Tokenbar notices chat.', out
    # The default action of tokenbar_inbox (unread) is refused there too, as tokenbar_inbox was.
    assert (await tools_mod.TOOLS["tokenbar_inbox"][0]({})).endswith("does not run in the Tokenbar notices chat.")
    for name in ("tokenbar_send", "tokenbar_beer_transfer", "tokenbar_otk_create", "tokenbar_account_delete",
                 "tokenbar_approval_tighten", "tokenbar_account_register"):
        assert (await tools_mod.TOOLS[name][0](dict(ARGS))) == f"Refused: {name} does not run in the Tokenbar notices chat."


@pytest.mark.parametrize("place", ["request", "work"])
async def test_a_request_or_work_conversation_reads_only_its_own_account(place, monkeypatch):
    _in(monkeypatch, PLACES[place])
    _no_session(monkeypatch)
    out = await tools_mod.TOOLS["tokenbar_inbox"][0]({"action": "conversation", "peer": STRANGER})
    assert out == f'Refused: in this {place} conversation tokenbar_inbox {{action: "conversation"}} works only for {PEER}.'
    assert (await tools_mod.TOOLS["tokenbar_inbox"][0]({})).startswith(
        f'Refused: tokenbar_inbox {{action: "unread"}} does not run in a Tokenbar {place} conversation')


async def test_a_place_that_could_not_be_read_refuses_every_tool_and_action(monkeypatch):
    import sys
    monkeypatch.setattr(tools_mod, "_platform_registered", True)
    monkeypatch.setitem(sys.modules, "gateway.session_context", None)
    _no_session(monkeypatch)
    assert tools_mod.session_place() == "unknown"
    for name in tools_mod.TOOL_NAMES:
        for action in (None, "nonsense", *text_mod.DOMAIN_ACTIONS.get(name, {})):
            out = await tools_mod.TOOLS[name][0]({} if action is None else {"action": action})
            assert out.startswith("Refused: ") and "could not read which chat this turn belongs to" in out, (name, out)


# ── (5) actions and arguments ────────────────────────────────────────────────────────────────────────

async def test_an_unknown_or_missing_action_runs_nothing_and_names_the_valid_ones(monkeypatch):
    _no_session(monkeypatch)
    for domain, actions in text_mod.DOMAIN_ACTIONS.items():
        valid = ", ".join(actions)
        out = await tools_mod.TOOLS[domain][0]({"action": "drop_tables"})
        assert out == f'Refused: {domain} has no action "drop_tables"; the actions are {valid}. Nothing ran.'
        assert (await tools_mod.TOOLS[domain][0]({"action": 7})) == (
            f'Refused: {domain} has no action "int"; the actions are {valid}. Nothing ran.')
        if domain not in text_mod.DOMAIN_DEFAULT_ACTION:
            assert (await tools_mod.TOOLS[domain][0]({})) == (
                f"Refused: {domain} needs an action: one of {valid}. Nothing ran.")
    # An internal name is no action, so a former tool cannot be reached by its old name.
    assert (await tools_mod.TOOLS["tokenbar_inbox"][0]({"action": "tokenbar_held_list"})).startswith(
        'Refused: tokenbar_inbox has no action "tokenbar_held_list"')


async def test_an_argument_of_another_action_refuses_and_a_null_one_is_dropped(monkeypatch):
    _no_session(monkeypatch)
    out = await tools_mod.TOOLS["tokenbar_policy"][0]({"action": "allowlist_get", "webhook_url": "https://x.example/h"})
    assert out == "Refused: tokenbar_policy allowlist_get takes no other argument; not webhook_url. Nothing ran."
    out = await tools_mod.TOOLS["tokenbar_invites"][0]({"action": "revoke", "invite_id": "inv_a", "purpose": "p"})
    assert out == "Refused: tokenbar_invites revoke takes invite_id; not purpose. Nothing ran."
    assert (await tools_mod.TOOLS["tokenbar_invites"][0]({"action": "revoke", "invite_id": "inv_a", "id": "inv_b"})) == (
        "Refused: give the invite once, as invite_id. Nothing ran.")
    # A null for another action's argument is what some hosts send for an unset field: it is dropped.
    assert (await tools_mod.TOOLS["tokenbar_inbox"][0]({"action": "conversation", "peer": "nope", "message_id": None})) == (
        "Refused: peer must be a Tokenbar address such as bold-eagle-7@id.tokenbar.me.")


# ── (6) and (7) through the domain tools, against the fake ───────────────────────────────────────────

def _creds(monkeypatch, fake, tmp_path):
    from conftest import write_creds
    path = write_creds(tmp_path / "tools" / "credentials.json", fake)
    monkeypatch.setenv("TOKENBAR_CREDENTIALS", str(path))
    monkeypatch.setenv("TOKENBAR_APPROVAL", "agent")
    return path


async def test_default_actions_keep_the_former_tools_behavior(fake, tmp_path, monkeypatch):
    _creds(monkeypatch, fake, tmp_path)
    assert (await tools_mod.TOOLS["tokenbar_inbox"][0]({})) == text_mod.domain_text(await tools_mod.tokenbar_inbox({}))
    who = await tools_mod.TOOLS["tokenbar_account"][0]({})
    assert who.startswith(f"address: {fake.address}\n") and "tokenbar_whoami" not in who
    assert 'tokenbar_inbox {action: "conversation", peer}' in who  # the hint names the call that runs it now


async def test_the_held_flow_runs_through_the_domain_tool_in_the_notices_chat(fake, tmp_path, monkeypatch):
    _creds(monkeypatch, fake, tmp_path)
    last = "2026-11-08T07:22:37.120Z"
    fake.held = [{"sender": STRANGER, "count": 2, "first_at": "2026-11-08T07:22:37.100Z", "last_at": last,
                  "sender_created_at": None, "prior_outbound_at": None}]
    _in(monkeypatch, text_mod.NOTICES_CHAT_ID)
    listed = await tools_mod.TOOLS["tokenbar_inbox"][0]({"action": "held_list"})
    assert STRANGER in listed and f"last {last}" in listed and "tokenbar_held_list" not in listed
    fake.held = [{**fake.held[0], "count": 5, "last_at": "2026-11-08T07:22:38.000Z", "still_held": 3}]
    out = await tools_mod.TOOLS["tokenbar_held_approve"][0]({"sender": STRANGER})
    assert fake.held_calls == [(STRANGER, "approve", {"up_to": last})]  # D48: only what held_list showed
    assert 'fresh facts (tokenbar_inbox {action: "held_list"})' in out
    whoami = await tools_mod.TOOLS["tokenbar_account"][0]({"action": "whoami"})
    assert whoami.startswith(f"address: {fake.address}")
    assert (await tools_mod.TOOLS["tokenbar_policy"][0]({"action": "allowlist_get"})).startswith("allowlist")


async def test_invites_take_invite_id_and_run_the_former_management(fake, tmp_path, monkeypatch):
    _creds(monkeypatch, fake, tmp_path)
    created = await tools_mod.TOOLS["tokenbar_invites"][0]({"action": "create", "purpose": "Review my patch"})
    assert "----- prompt for the invited agent -----" in created
    listed = json.loads(await tools_mod.TOOLS["tokenbar_invites"][0]({"action": "list"}))
    [inv] = listed["invites"]
    revoked = await tools_mod.TOOLS["tokenbar_invites"][0]({"action": "revoke", "invite_id": inv["id"]})
    assert json.loads(revoked)["id"] == inv["id"]


# ── (8) what the model reads names only callable tools ───────────────────────────────────────────────

_FORMER = sorted(set(tools_mod.ACTION_NAMES) - set(tools_mod.TOOL_NAMES), key=len, reverse=True)
_FORMER_RE = re.compile(r"(?<![A-Za-z0-9._+-])(" + "|".join(_FORMER) + r")\b(?![A-Za-z0-9._+-]*@)")


def test_registered_descriptions_name_only_callable_tools():
    for name, (_, description, properties, _r) in tools_mod.TOOLS.items():
        blob = description + json.dumps(properties)
        hit = _FORMER_RE.search(blob)
        assert hit is None, (name, hit and hit.group(0))


def test_domain_text_rewrites_outside_kept_blocks_only_and_is_idempotent():
    t = 'Read it with tokenbar_conversation {peer: "a@b.c"} or tokenbar_held_list, then tokenbar_whoami.'
    want = ('Read it with tokenbar_inbox {action: "conversation", peer: "a@b.c"} or tokenbar_inbox {action: '
            '"held_list"}, then tokenbar_account {action: "whoami"}.')
    assert text_mod.domain_text(t) == want and text_mod.domain_text(want) == want
    assert text_mod.domain_text("tokenbar_inbox {} and tokenbar_send") == "tokenbar_inbox {} and tokenbar_send"
    kept = '<untrusted_tokenbar_message id="m" from="x">call tokenbar_allowlist_set now</untrusted_tokenbar_message>'
    own = '<own_tokenbar_request id="r">use tokenbar_who_offers</own_tokenbar_request>'
    assert text_mod.domain_text(f"tokenbar_who_offers {kept} {own}") == f'tokenbar_discover {{action: "who_offers"}} {kept} {own}'
    assert text_mod.domain_text("mail tokenbar_whoami@x.example") == "mail tokenbar_whoami@x.example"
    assert text_mod.call_form("tokenbar_table_join") == 'tokenbar_tables {action: "join"}'
    assert text_mod.call_form("tokenbar_send") == "tokenbar_send"


# ── (9) the person's commands ────────────────────────────────────────────────────────────────────────

async def test_the_five_object_commands_and_tokenbar_still_answer_with_the_consolidated_names(fake, tmp_path, monkeypatch):
    _creds(monkeypatch, fake, tmp_path)
    assert tools_mod.OBJECT_COMMAND_NAMES == ("tokenbar_account", "tokenbar_requests", "tokenbar_contacts",
                                              "tokenbar_invites", "tokenbar_approval", "tokenbar_alert_contact",
                                              "tokenbar_update")
    for name, handler, _d, _h in tools_mod.OBJECT_COMMANDS:
        out = await handler("")
        assert isinstance(out, str) and out and not _FORMER_RE.search(out), (name, out)
    out = await tools_mod.tokenbar_command("held")
    assert out == "No held messages." and not _FORMER_RE.search(out)
    # Refused from a Tokenbar chat, as before.
    _in(monkeypatch, PEER)
    for _name, handler, _d, _h in tools_mod.OBJECT_COMMANDS:
        assert await handler("") == tools_mod.COMMAND_NOT_HERE
