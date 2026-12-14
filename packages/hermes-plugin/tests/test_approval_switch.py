"""The in-session approval switch in the Hermes plugin (founder 2026-11-09: "要能夠在 session 中切換"; design
_dev/DESIGN-approval-person-agent-2026-11-09.md §3.2 and §8; steering D51 "Install-time rule").

Pins:
  - receive.py mirrors receive-core approval-state.ts byte for byte (parse, effective mode, source text, health,
    tighten arguments and answer, the tool's description and schema): parity test;
  - tokenbar_approval_tighten: agent -> human takes effect on the next call without a restart; when already human it
    changes nothing; it takes no mode; it is refused in a Tokenbar peer chat and in the notices chat; logged
    content-free (the reason's length only);
  - "/tokenbar approval human|agent|clear" (the person's slash command): human tightens, agent and clear remove the
    tighten; with a human install value agent is refused and names the config; an unknown word prints the usage;
  - stricter wins, for all four combinations; a held notice after a tighten opens no agent turn (no restart);
  - a switch in the middle of a turn releases nothing, and the person's approve stays bounded by up_to;
  - tokenbar_whoami's approval line and its content-free health line."""

from __future__ import annotations

import json
import logging
import shutil
import subprocess

import pytest

from tbtest import PLUGIN_DIR, PEER, STRANGER, text_mod, tools_mod

import hermes_plugins.tokenbar_test.receive as rc  # noqa: E402

REPO = PLUGIN_DIR.parents[1]
T1 = "2026-11-11T08:00:00Z"
T2 = "2026-11-11T08:05:00Z"


@pytest.fixture
def account(fake, tmp_path, monkeypatch):
    from conftest import write_creds
    creds = write_creds(tmp_path / "tools" / "credentials.json", fake)
    monkeypatch.setenv("TOKENBAR_CREDENTIALS", str(creds))
    fake.rules = [{"type": "allowlist", "addresses": [PEER], "on_miss": "hold"}]
    fake.held = [{"sender": STRANGER, "count": 1, "first_at": T1, "last_at": T1}]

    def mode(approval: str):
        monkeypatch.setenv("TOKENBAR_APPROVAL", approval)
        return rc.ApprovalStateStore(creds.parent / "credentials.state")
    return mode


def _health(out: str) -> dict:
    return json.loads(next(line for line in out.split("\n") if line.startswith("health: "))[len("health: "):])


# ── parity with receive-core approval-state.ts ─────────────────────────────────────────────────────────────

STATE_TEXTS = ["", "agent\n", "human\n", "agent\ntightened 2026-11-11T08:00:00.000Z\n", "agent\ngarbage\n",
               "agent\ntightened yesterday\n", "agent\n\n\n", "  person  \n\ntightened 2026-11-11T08:00:00.000Z",
               "agent\ntightened 2026-13-11T08:00:00.000Z\n", "agent\ntightened 2026-11-11T08:00:00Z\n"]
HELD_LISTS = [None, [], [{"sender": STRANGER, "count": 2, "first_at": "2026-11-09T09:00:00Z", "last_at": T1},
                         {"sender": PEER, "count": 1, "first_at": "2026-11-08T12:00:00.123456Z", "last_at": T1}],
              [{"sender": STRANGER, "count": 3, "first_at": "a", "last_at": "b"}]]
TIGHTEN_ARGS = [{}, {"reason": "a burst of strangers \U0001F642"}, {"mode": "agent"}, {"approval": "agent", "x": 1},
                {"reason": 5}, {"reason": "x" * 501}, {"reason": "x" * 500}]


def _py_side() -> dict:
    states = [rc.parse_approval_state(t) for t in STATE_TEXTS]
    effs = [rc.effective_approval(i, st) for i in ("agent", "human") for st in states]
    return {
        "file": rc.APPROVAL_STATE_FILE, "ttl": rc.HOLD_TTL_MS, "name": rc.APPROVAL_TIGHTEN_TOOL_NAME,
        "description": rc.APPROVAL_TIGHTEN_DESCRIPTION,
        "schema": tools_mod.ACTION_TOOLS["tokenbar_approval_tighten"][2],
        "states": states,
        "formats": [rc.format_approval_state("agent", None), rc.format_approval_state("human", "2026-11-11T08:00:00.000Z")],
        "stricter": [rc.stricter_approval(a, b) for a in ("agent", "human") for b in ("agent", "human")],
        "effective": effs,
        "sources": [rc.approval_source_text(e) for e in effs],
        "health": [rc.health_line(rc.approval_health(e, p, h)) for e in effs[:4] for p in (True, False) for h in HELD_LISTS],
        "args": [(lambda r: {"reasonChars": r[0]} if r[1] is None else r[1])(rc.parse_tighten_args(a)) for a in TIGHTEN_ARGS],
        "answers": [rc.tighten_answer({"changed": c, "effective": e}, "LOOSEN.") for c in (True, False) for e in effs if e["mode"] == "human"],
    }


def test_approval_state_matches_receive_core_byte_for_byte():
    src = (REPO / "packages" / "receive-core" / "src" / "approval-state.ts").read_text()
    assert "export function approvalHealth" in src  # the TS side exists even where bun does not
    bun = shutil.which("bun")
    if bun is None:
        pytest.skip("bun not found: the TypeScript side was not compared")
    script = (
        "import * as a from './packages/receive-core/src/approval-state.ts';"
        "const [texts, helds, args] = JSON.parse(process.argv[1]);"
        "const states = texts.map(a.parseApprovalState);"
        "const effs = ['agent','human'].flatMap((i) => states.map((st) => a.effectiveApproval(i, st)));"
        "const health = effs.slice(0, 4).flatMap((e) => [true, false].flatMap((p) => helds.map((h) => a.healthLine(a.approvalHealth(e, p, h)))));"
        "process.stdout.write(JSON.stringify({file: a.APPROVAL_STATE_FILE, ttl: a.HOLD_TTL_MS, name: a.APPROVAL_TIGHTEN_TOOL_NAME,"
        " description: a.APPROVAL_TIGHTEN_DESCRIPTION, schema: a.APPROVAL_TIGHTEN_SCHEMA.properties, states,"
        " formats: [a.formatApprovalState('agent', null), a.formatApprovalState('human', '2026-11-11T08:00:00.000Z')],"
        " stricter: ['agent','human'].flatMap((x) => ['agent','human'].map((y) => a.stricterApproval(x, y))),"
        " effective: effs, sources: effs.map(a.approvalSourceText), health,"
        " args: args.map(a.parseTightenArgs),"
        " answers: [true, false].flatMap((c) => effs.filter((e) => e.mode === 'human').map((e) => a.tightenAnswer({changed: c, effective: e}, 'LOOSEN.')))}));"
    )
    out = subprocess.run([bun, "-e", script, json.dumps([STATE_TEXTS, HELD_LISTS, TIGHTEN_ARGS])], cwd=REPO,
                         capture_output=True, text=True, timeout=60)
    assert out.returncode == 0, out.stderr
    ts, py = json.loads(out.stdout), _py_side()
    for key in ts:
        assert py[key] == ts[key], f"{key}: PY {py[key]!r} TS {ts[key]!r}"


# ── the tighten tool ───────────────────────────────────────────────────────────────────────────────────

async def test_tighten_from_agent_takes_effect_on_the_next_call(fake, account, caplog):
    store = account("agent")
    assert _health(await tools_mod.tokenbar_whoami({}))["approval"] == "agent"
    with caplog.at_level(logging.INFO):
        out = await tools_mod.tokenbar_approval_tighten({"reason": "too many strangers today"})
    assert out.startswith("Tightened: approval: human (tightened at ") and "; install value agent)." in out
    assert '"/tokenbar approval clear"' in out
    assert store.read()["tightened"]["at"].endswith("Z")
    refused = await tools_mod.tokenbar_held_approve({"sender": STRANGER})
    assert refused.startswith("Refused: approval=human.") and fake.held_calls == []
    assert "approval=human" in await tools_mod.tokenbar_held_list({})
    logged = "\n".join(r.getMessage() for r in caplog.records)
    assert "approval_mode approval=human source=tightened" in logged and "reason_chars=24" in logged
    assert "too many strangers" not in logged


async def test_tighten_when_already_human_changes_nothing_and_takes_no_mode(fake, account):
    store = account("human")
    assert await tools_mod.tokenbar_approval_tighten({}) == "approval: human (install value); it was human already, nothing changed."
    assert store.read() is None
    account("agent")
    out = await tools_mod.tokenbar_approval_tighten({"mode": "agent"})
    assert out.startswith("Refused: tokenbar_approval_tighten takes no mode") and out.endswith("Nothing changed.")
    assert store.read() is None
    await tools_mod.tokenbar_approval_tighten({})
    assert "it was tightened already, nothing changed." in await tools_mod.tokenbar_approval_tighten({})


@pytest.mark.parametrize("chat", [STRANGER, text_mod.NOTICES_CHAT_ID])
async def test_tighten_is_refused_in_a_peer_chat_and_the_notices_chat(fake, account, monkeypatch, chat):
    store = account("agent")
    monkeypatch.setenv("HERMES_SESSION_PLATFORM", "tokenbar")
    monkeypatch.setenv("HERMES_SESSION_CHAT_ID", chat)
    assert (await tools_mod.tokenbar_approval_tighten({})).startswith("Refused: tokenbar_approval_tighten does not run")
    assert store.read() is None


def test_the_tool_is_registered_with_the_shared_schema():
    handler, description, properties, required = tools_mod.ACTION_TOOLS["tokenbar_approval_tighten"]
    assert description == rc.APPROVAL_TIGHTEN_DESCRIPTION and required == []
    assert set(properties) == {"reason"} and "tokenbar_approval_tighten" in tools_mod.TOOL_NAMES
    assert "tokenbar_approval_tighten" not in tools_mod.NOTICES_CHAT_TOOLS


# ── the person's /tokenbar approval command ───────────────────────────────────────────────────────────────

async def test_command_human_tightens_agent_and_clear_remove_it(fake, account, caplog):
    store = account("agent")
    with caplog.at_level(logging.INFO):
        out = await tools_mod.tokenbar_command("approval human", platform="cli")
        assert out.startswith("Tokenbar: tightened; approval: human (tightened at ")
        assert _health(await tools_mod.tokenbar_whoami({}))["approval"] == "human"
        out = await tools_mod.tokenbar_command("approval agent", platform="cli")
        assert out.startswith("Tokenbar: cleared the tighten from ") and out.endswith("; approval: agent (install value).")
        assert store.read()["tightened"] is None
        await tools_mod.tokenbar_command("approval human", platform="cli")
        assert "approval: agent (install value)" in await tools_mod.tokenbar_command("approval clear", platform="cli")
        assert await tools_mod.tokenbar_command("approval clear", platform="cli") == "Tokenbar: nothing to clear; approval: agent (install value)."
    sources = [m.split("source=")[1].split()[0] for m in (r.getMessage() for r in caplog.records) if "approval_mode" in m]
    assert sources == ["tightened", "cleared", "tightened", "cleared"]


async def test_command_with_a_human_install_value(fake, account):
    store = account("human")
    store.tighten("agent")  # a tighten from when the install value was agent
    out = await tools_mod.tokenbar_command("approval agent", platform="cli")
    assert out.startswith("Tokenbar: the install value is human, so approval=agent needs the install config:")
    assert "TOKENBAR_APPROVAL=agent" in out and out.endswith("Nothing changed.")
    assert store.read()["tightened"] is not None
    out = await tools_mod.tokenbar_command("approval clear", platform="cli")
    assert "approval: human (install value)" in out and "TOKENBAR_APPROVAL=agent" in out
    assert _health(await tools_mod.tokenbar_whoami({}))["approval"] == "human"


async def test_command_unknown_word_prints_usage_and_never_runs_from_tokenbar(fake, account, monkeypatch):
    store = account("agent")
    for args in ("approval", "approval loose", "approval agent now", "approval off"):
        assert (await tools_mod.tokenbar_command(args, platform="cli")).startswith("Usage:")
    assert await tools_mod.tokenbar_command("approval human", platform="tokenbar") == "This command is not available from a Tokenbar conversation."
    monkeypatch.setenv("HERMES_SESSION_PLATFORM", "tokenbar")
    monkeypatch.setenv("HERMES_SESSION_CHAT_ID", STRANGER)
    assert await tools_mod.tokenbar_command("approval clear", platform="cli") == "This command is not available from a Tokenbar conversation."
    assert store.read() is None
    assert '"/tokenbar approval human|agent|clear"' in tools_mod.COMMAND_USAGE


# ── stricter wins; held notices; mid-turn; whoami ─────────────────────────────────────────────────────────

@pytest.mark.parametrize("install,tightened,want", [("agent", False, "agent"), ("agent", True, "human"),
                                                     ("human", False, "human"), ("human", True, "human")])
async def test_stricter_wins(fake, account, install, tightened, want):
    store = account(install)
    if tightened:
        store.tighten("agent")
    h = _health(await tools_mod.tokenbar_whoami({}))
    assert (h["approval"], h["install_approval"], h["approval_source"]) == (want, install, "tightened" if tightened else "install")


async def test_a_held_notice_after_a_tighten_opens_no_agent_turn(fake, make_harness, tmp_path):
    from fake_tokenbar import DRAINED
    from test_receive import script
    fake.held = [{"sender": STRANGER, "count": 1, "first_at": T1, "last_at": T1}]
    rc.ApprovalStateStore(tmp_path / "tb" / "credentials.state").tighten("agent")  # before the gateway even started
    fake.script = script(DRAINED, {"type": "notice", "version": 1, "notice": {
        "kind": "held", "sender": STRANGER, "held_count": 1, "at": T1}})
    h = await make_harness(approval="agent")
    import asyncio
    await asyncio.sleep(0.5)
    assert h.events == []  # human mode: logged only, no notices-chat turn for the agent to decide


async def test_a_switch_mid_turn_releases_nothing_and_the_person_stays_bounded(fake, account):
    account("agent")
    assert f"last {T1}" in await tools_mod.tokenbar_held_list({})  # the facts this turn decides from
    await tools_mod.tokenbar_approval_tighten({})
    fake.held = [{"sender": STRANGER, "count": 2, "first_at": T1, "last_at": T2}]  # a second message arrives mid-turn
    assert (await tools_mod.tokenbar_held_approve({"sender": STRANGER})).startswith("Refused: approval=human.")
    assert fake.held_calls == []
    assert (await tools_mod.tokenbar_command(f"approve {STRANGER}", platform="cli")).startswith("Released")
    assert fake.held_calls[0][2] == {"up_to": T1}  # only what was shown


async def test_whoami_names_the_source_and_prints_content_free_health(fake, account):
    account("agent")
    fake.held = [{"sender": STRANGER, "count": 3, "first_at": T1, "last_at": T2}]
    await tools_mod.tokenbar_approval_tighten({})
    out = await tools_mod.tokenbar_whoami({})
    line = next(x for x in out.split("\n") if x.startswith("approval:"))
    assert line.startswith("approval: human (tightened at ") and '; install value agent; only the person clears it, with "/tokenbar approval clear"; ' in line
    h = _health(out)
    assert h == {"approval": "human", "approval_source": "tightened", "install_approval": "agent",
                 "tightened_at": h["tightened_at"], "admission_policy": False, "held_senders": 1, "held_messages": 3,
                 "oldest_hold_expires_at": rc._iso_ms(rc._parse_ms(T1) + rc.HOLD_TTL_MS)}
    assert h["tightened_at"].endswith("Z")
    assert "@" not in next(x for x in out.split("\n") if x.startswith("health: "))
