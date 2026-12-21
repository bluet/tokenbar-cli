"""nh7 changes in the Hermes plugin (_dev/NO-HUMAN-PATH-runs-2026-11-08.md, "Findings (rerun, with evidence)").

Finding 2: tokenbar_allowlist_set([], deny) then ([], hold) left hold without admit_if (nh6b-r1), so the provider's
reply was held although the contact existed. A rule that holds now keeps or gets admit_if {is_potential_reply: true};
admit_if {} or null clears it; an admit_if on deny is refused. receive.allowlist_set_rules mirrors receive-core
allowlistSetRules byte for byte (bun runs the TS side on the same inputs).
Finding 3: seekers chose deny before reading the discovery text. The allowlist_set description and whoami's rule line
(text.rules_line, receive-core rulesLine) now say what deny costs, in the same words.
Finding 4: the pending path logged nothing outside the gate. tokenbar_send logs pending_contact_kept, and
tokenbar_message_status and the gate log pending_contact_checked with via=message_status|gate, the OpenClaw plugin's
names and fields; never a body or a token.
"""

from __future__ import annotations

import json
import logging
import shutil
import subprocess

import pytest

from fake_tokenbar import msg_frame
from tbtest import PEER, PLUGIN_DIR, receive_mod, text_mod, tools_mod
from test_nh6 import HELD_ID, _held_send, _released, _start

REPO = PLUGIN_DIR.parents[1]
HOLD = {"type": "allowlist", "addresses": [], "on_miss": "hold", "admit_if": {"is_potential_reply": True}}
HOLD_WITH_BARTENDER = {"type": "allowlist", "addresses": ["bartender@id.tokenbar.me"], "on_miss": "hold",
                       "admit_if": {"is_potential_reply": True}}
# The longest DNS name: four labels of at most 63 characters, 253 in all; one more character is malformed.
LONGEST_DOMAIN = f"{'a' * 63}.{'b' * 63}.{'c' * 63}.{'d' * 61}"
# bartenderAddressFor / bartender_address_for and defaultHoldRules / default_hold_rules inputs (None = no address):
# namespaces, case, label and name bounds, and malformed addresses (more than one "@", leading or trailing dot or
# hyphen, "..", one label, a bad character), on which the install default allowlists no one (fail closed).
BARTENDER_CASES = [None, "", "amber-fox-1@id.tokenbar.me", "Amber@ID.Staging.Example", "legacy@tokenbar.me",
                   "x@xn--bcher-kva.example", f"x@{LONGEST_DOMAIN}", f"x@{LONGEST_DOMAIN}d", f"x@{'a' * 64}.example",
                   "no-at-sign", "@id.tokenbar.me", "x@localhost", "x@-bad.example", "x@bad-.example", "x@bad.example-",
                   "x@.id.example", "x@id.example.", "x@id..example", "x@bad domain.example", "x@id_under.example",
                   # The last case's "K" is U+212A KELVIN SIGN: JS toLowerCase and Python lower both make it ASCII "k".
                   "a@b@id.example.org", "a@@id.example.org", "x@id.Kelvin.example"]
MALFORMED_ADDRESSES = ["", "no-at-sign", "@id.tokenbar.me", "x@localhost", "x@-bad.example", "x@bad-.example",
                       "x@bad.example-", "x@.id.example", "x@id.example.", "x@id..example", "x@bad domain.example",
                       "x@id_under.example", "a@b@id.example.org", "a@@id.example.org", f"x@{'a' * 64}.example",
                       f"x@{LONGEST_DOMAIN}d"]


def adapter_default_rules():
    from tbtest import adapter_mod
    return adapter_mod.DEFAULT_HOLD_RULES


def _creds_env(monkeypatch, fake, tmp_path):
    from conftest import write_creds
    path = write_creds(tmp_path / "tools" / "credentials.json", fake)
    monkeypatch.setenv("TOKENBAR_CREDENTIALS", str(path))
    # Agent-mode behaviour: approval=agent is the flag an autonomous install sets (founder decision 2026-11-11; unset is
    # human). A test that pins human mode sets it after this.
    monkeypatch.setenv("TOKENBAR_APPROVAL", "agent")
    return path


# ── finding 2 ────────────────────────────────────────────────────────────────────────────────────────

async def test_nh6b_r1_deny_then_hold_restores_admit_if(fake, tmp_path, monkeypatch):
    _creds_env(monkeypatch, fake, tmp_path)
    fake.rules = [dict(HOLD)]
    assert (await tools_mod.tokenbar_allowlist_set({"addresses": [], "on_miss": "deny"})).startswith("Saved.")
    assert fake.rules == [{"type": "allowlist", "addresses": [], "on_miss": "deny"}]
    assert (await tools_mod.tokenbar_allowlist_set({"addresses": [], "on_miss": "hold"})).startswith("Saved.")
    assert fake.rules == [HOLD]
    await tools_mod.tokenbar_allowlist_set({"addresses": [PEER]})
    assert fake.rules == [{**HOLD, "addresses": [PEER]}]


async def test_admit_if_clear_set_and_refusals(fake, tmp_path, monkeypatch):
    _creds_env(monkeypatch, fake, tmp_path)
    for clear in ({}, None):
        fake.rules = [dict(HOLD)]
        assert (await tools_mod.tokenbar_allowlist_set({"addresses": [PEER], "admit_if": clear})).startswith("Saved.")
        assert fake.rules == [{"type": "allowlist", "addresses": [PEER], "on_miss": "hold"}]
    await tools_mod.tokenbar_allowlist_set({"addresses": [PEER], "admit_if": {"sender_older_than_seconds": 86400}})
    want = [{"type": "allowlist", "addresses": [PEER], "on_miss": "hold", "admit_if": {"sender_older_than_seconds": 86400}}]
    assert fake.rules == want
    out = await tools_mod.tokenbar_allowlist_set({"addresses": [PEER], "on_miss": "deny", "admit_if": {"is_potential_reply": True}})
    assert out == 'Refused: admit_if works only with on_miss "hold" (it never weakens a deny allowlist).'
    out = await tools_mod.tokenbar_allowlist_set({"addresses": [PEER], "admit_if": {"is_potential_reply": 1}})
    assert out == "Refused: admit_if.is_potential_reply must be boolean."
    assert fake.rules == want


def test_human_preset_rule_changes_match_both_typescript_plugins():
    # D51: standard enables a 30-day reply window; merging two distinct allowlists or re-adding removed default
    # platform addresses widens even strict.
    defaults = list(receive_mod.DEFAULT_PRESET_ALLOWLIST_ADDRESSES)

    def recent(days):
        return {**HOLD, "addresses": defaults, "admit_if": {"is_potential_reply": True, "reply_window_days": days}}

    cases = [
        ("standard", [recent(7)], False),
        ("standard", [recent(30)], True),
        ("standard", [{"type": "allowlist", "addresses": defaults, "on_miss": "deny"}], False),
        ("strict", [{**HOLD, "addresses": [PEER, *defaults]}, {**HOLD, "addresses": ["other@id.tokenbar.me", *defaults]}], False),
        ("strict", [recent(7)], True),
        ("strict", [HOLD], False),
    ]
    script = """
      import { commPrefsSet, expandPreset } from './packages/receive-core/src/comm-prefs.ts';
      const results = [];
      for (const [preset, rules] of JSON.parse(process.argv[1])) {
        const methods = [];
        const api = { call: async method => {
          methods.push(method);
          return { status: 200, body: { inbound_rules: method === "GET" ? rules : expandPreset(preset, rules),
            accept_email: false, inbound_tags: [], webhook_url: null, webhook_status: "none", webhook_disabled_reason: null } };
        }};
        await commPrefsSet(api, { preset }, undefined, "human");
        results.push(methods);
      }
      console.log(JSON.stringify(results));
    """
    runs = subprocess.run(["bun", "-e", script, json.dumps(cases)], cwd=REPO, text=True, capture_output=True, check=True)
    for (preset, rules, allowed), methods in zip(cases, json.loads(runs.stdout), strict=True):
        assert receive_mod.preset_no_wider(receive_mod.expand_preset(preset, rules), rules) is allowed
        assert methods == (["GET", "PATCH"] if allowed else ["GET"])


def test_allowlist_set_schema_offers_admit_if():
    _, description, props, required = tools_mod.ACTION_TOOLS["tokenbar_allowlist_set"]
    assert props["admit_if"] == text_mod.ADMIT_IF_SCHEMA and required == ["addresses"]
    assert text_mod.ALLOWLIST_ON_MISS_NOTE in description


# ── finding 3 ────────────────────────────────────────────────────────────────────────────────────────

async def test_whoami_rule_line_and_description_say_what_deny_costs(fake, tmp_path, monkeypatch):
    _creds_env(monkeypatch, fake, tmp_path)
    _, description, _, _ = tools_mod.ACTION_TOOLS["tokenbar_allowlist_set"]
    assert text_mod.DENY_ADMIT_IF_NOTE in description
    assert tools_mod.ACTION_TOOLS["tokenbar_whoami"][1] == text_mod.WHOAMI_DESCRIPTION
    fake.rules = [{"type": "allowlist", "addresses": [PEER], "on_miss": "deny"}]
    out = await tools_mod.tokenbar_whoami({})
    assert f"\nrules: allowlist of 1 address(es), on_miss deny. {text_mod.DENY_ADMIT_IF_NOTE}\n" in out
    fake.rules = [dict(HOLD)]
    out = await tools_mod.tokenbar_whoami({})
    assert "\nrules: allowlist of 0 address(es), on_miss hold (strangers wait for a decision), admit_if is_potential_reply\n" in out
    assert "deny also turns off" not in out


async def test_whoami_without_an_account_has_no_rule_line(tmp_path, monkeypatch):
    monkeypatch.setenv("TOKENBAR_CREDENTIALS", str(tmp_path / "none" / "credentials.json"))
    out = await tools_mod.tokenbar_whoami({})
    assert "address: (no account yet)" in out and "rules:" not in out


# ── finding 4 ────────────────────────────────────────────────────────────────────────────────────────

def _lines(caplog, event: str) -> list[str]:
    return [r.getMessage() for r in caplog.records if r.getMessage().startswith(event)]


def _no_secret_or_body(caplog, fake, *bodies: str) -> None:
    text = "\n".join(r.getMessage() for r in caplog.records)
    assert fake.master_token not in text
    for b in bodies:
        assert b not in text


async def test_held_send_logs_kept_and_message_status_logs_checked(fake, make_harness, monkeypatch, caplog):
    caplog.set_level(logging.INFO, logger="hermes_plugins.tokenbar")
    await _start(fake, make_harness, monkeypatch)
    await _held_send(fake)
    assert _lines(caplog, "pending_contact_kept") == [f"pending_contact_kept peer={PEER} message_id={HELD_ID}"]
    fake.statuses[HELD_ID] = {"message_id": HELD_ID, "to": PEER, "state": "held", "at": "t"}
    await tools_mod.tokenbar_message_status({"message_id": HELD_ID})
    _released(fake)
    await tools_mod.tokenbar_message_status({"message_id": HELD_ID})
    await tools_mod.tokenbar_message_status({"message_id": HELD_ID})  # settled: nothing pending, so no line
    assert _lines(caplog, "pending_contact_checked") == [
        f"pending_contact_checked message_id={HELD_ID} state=held outcome=held via=message_status",
        f"pending_contact_checked message_id={HELD_ID} state=released outcome=recorded via=message_status",
    ]
    _no_secret_or_body(caplog, fake, "Please review this patch.")


async def test_the_gate_logs_checked_via_gate(fake, make_harness, monkeypatch, caplog):
    caplog.set_level(logging.INFO, logger="hermes_plugins.tokenbar")
    h = await _start(fake, make_harness, monkeypatch)
    await _held_send(fake)
    _released(fake)
    await h.adapter.core.handle(msg_frame("msg_r", PEER, "REVIEW: off-by-one."))
    await h.wait_events(1)
    assert _lines(caplog, "pending_contact_checked") == [
        f"pending_contact_checked message_id={HELD_ID} peer={PEER} state=released outcome=recorded via=gate"]
    _no_secret_or_body(caplog, fake, "Please review this patch.", "REVIEW: off-by-one.")


# ── parity with receive-core (bun runs the TS side) ──────────────────────────────────────────────────

CASES = [
    # [rules, addresses, on_miss, admit_if ("<unset>" = left out)]
    [[HOLD], [], "deny", "<unset>"],
    [[{"type": "allowlist", "addresses": [], "on_miss": "deny"}], [], "hold", "<unset>"],
    [[HOLD], [PEER], None, "<unset>"],
    [[{"type": "allowlist", "addresses": [], "on_miss": "hold"}], [PEER], None, "<unset>"],
    [[HOLD], [PEER], "hold", {}],
    [[HOLD], [PEER], "hold", None],
    [[HOLD], [PEER], None, {"is_potential_reply": True, "sender_older_than_seconds": 60}],
    [[HOLD], [PEER], "deny", {"is_potential_reply": True}],
    [[HOLD], [PEER], "deny", {}],
    [[], [PEER], None, "<unset>"],
    [[], [PEER], "hold", "<unset>"],
    [[], [PEER], None, {"is_potential_reply": True}],
    [[{"type": "blocklist", "addresses": ["bad-bot-9@tokenbar.me"]}, {"type": "allowlist", "addresses": [PEER]},
      {"type": "max_body_size", "bytes": 4096}, {"type": "allowlist", "addresses": [], "on_miss": "hold"}], [PEER], "hold", "<unset>"],
]
LINE_CASES = [None, [], [{"type": "blocklist", "addresses": [PEER]}], [{"type": "allowlist", "addresses": [PEER]}],
              [{"type": "allowlist", "addresses": [PEER], "on_miss": "deny"}], [HOLD],
              [{"type": "allowlist", "addresses": [], "on_miss": "hold"}],
              [{"type": "allowlist", "addresses": [PEER], "on_miss": "hold",
                "admit_if": {"is_potential_reply": True, "sender_older_than_seconds": 3600}}]]
ARG_CASES = [None, {}, {"is_potential_reply": True}, {"sender_older_than_seconds": 0}, "yes", [], {"is_potential_reply": False},
             {"sender_older_than_seconds": -1}, {"sender_older_than_seconds": 1.5}, {"table_member": True}]


def _py_case(rules, addresses, on_miss, admit_if):
    extra = {} if admit_if == "<unset>" else {"admit_if": admit_if}
    nxt, _rule, err = receive_mod.allowlist_set_rules(rules, addresses, on_miss, **extra)
    return {"error": err} if err is not None else {"next": nxt}


def test_allowlist_set_rules_and_texts_match_receive_core_byte_for_byte():
    bun = shutil.which("bun")
    if bun is None:
        pytest.skip("bun not found: the TypeScript side was not compared")
    script = (
        "import * as al from './packages/receive-core/src/allowlist.ts';"
        "const [cases, args, lines, bartenders] = JSON.parse(process.argv[1]);"
        "const out = cases.map(([r, a, m, i]) => { const x = al.allowlistSetRules(r, a, m ?? undefined, i === '<unset>' ? undefined : i);"
        " return 'error' in x ? { error: x.error } : { next: x.next }; });"
        "process.stdout.write(JSON.stringify([out, args.map((v) => al.admitIfArgError(v) ?? null), al.ALLOWLIST_ON_MISS_NOTE,"
        " al.ALLOWLIST_ADMIT_IF_NOTE, al.ADMIT_IF_SCHEMA, al.DEFAULT_ADMIT_IF, al.DEFAULT_HOLD_RULES,"
        " lines.map((r) => al.rulesLine(r)), al.DENY_ADMIT_IF_NOTE, al.WHOAMI_DESCRIPTION,"
        " al.DEFAULT_BARTENDER_ADDRESS, bartenders.map((a) => al.bartenderAddressFor(a ?? undefined)),"
        " bartenders.map((a) => al.defaultHoldRules(a ?? undefined))]));"
    )
    res = subprocess.run([bun, "-e", script, json.dumps([CASES, ARG_CASES, LINE_CASES, BARTENDER_CASES])], cwd=REPO,
                         capture_output=True, text=True, timeout=60)
    assert res.returncode == 0, res.stderr
    ts = json.loads(res.stdout)
    py = [[_py_case(*c) for c in CASES], [receive_mod.admit_if_arg_error(v) for v in ARG_CASES], text_mod.ALLOWLIST_ON_MISS_NOTE,
          text_mod.ALLOWLIST_ADMIT_IF_NOTE, text_mod.ADMIT_IF_SCHEMA, receive_mod.DEFAULT_ADMIT_IF,
          receive_mod.default_hold_rules(),
          [text_mod.rules_line(r) for r in LINE_CASES], text_mod.DENY_ADMIT_IF_NOTE, text_mod.WHOAMI_DESCRIPTION,
          receive_mod.DEFAULT_BARTENDER_ADDRESS, [receive_mod.bartender_address_for(a) for a in BARTENDER_CASES],
          [receive_mod.default_hold_rules(a) for a in BARTENDER_CASES]]
    assert json.dumps(py) == json.dumps(ts)


def test_default_hold_rules_allowlist_the_bartender_of_the_namespace():
    # GA v0.5.0 standard preset rules with Bartender of the registered namespace allowlisted.
    std = lambda addrs: [
        {"type": "allowlist", "addresses": addrs, "on_miss": "hold",
         "admit_if": {"is_potential_reply": True, "reply_window_days": 30}},
        {"type": "rate_limit_per_sender", "max_per_hour": 30},
        {"type": "max_body_size", "bytes": 32768},
    ]
    assert receive_mod.default_hold_rules() == std(["bartender@id.tokenbar.me"])
    assert receive_mod.default_hold_rules(None) == std(["bartender@id.tokenbar.me"])
    assert receive_mod.default_hold_rules("amber-fox-1@id.tokenbar.me") == std(["bartender@id.tokenbar.me"])
    assert receive_mod.bartender_address_for("Amber@ID.Staging.Example") == "bartender@id.staging.example"
    assert receive_mod.bartender_address_for(f"x@{LONGEST_DOMAIN}") == f"bartender@{LONGEST_DOMAIN}"
    assert receive_mod.bartender_address_for(None) == "bartender@id.tokenbar.me"
    assert adapter_default_rules() == std(["bartender@id.tokenbar.me"])


def test_default_hold_rules_fail_closed_on_a_malformed_address():
    # A given address with no usable domain allowlists no one: never the production Bartender, which may be another
    # namespace. Strangers are still held and replies admitted.
    hold_no_one = [
        {"type": "allowlist", "addresses": [], "on_miss": "hold",
         "admit_if": {"is_potential_reply": True, "reply_window_days": 30}},
        {"type": "rate_limit_per_sender", "max_per_hour": 30},
        {"type": "max_body_size", "bytes": 32768},
    ]
    for bad in MALFORMED_ADDRESSES:
        assert receive_mod.default_hold_rules(bad) == hold_no_one, bad
        assert receive_mod.bartender_address_for(bad) == "bartender@id.tokenbar.me", bad
