"""An `approval` value that is neither mode means human (fail-closed) and is made visible (Sol eval 2026-11-09 #4):
one approval_value_unrecognized warning at gateway start and one tokenbar_whoami line. settings.approval_from and
approval_warning mirror receive-core approval.ts byte for byte (parity test below). "person", human mode's name until
2026-11-11, means human without a warning."""

from __future__ import annotations

import json
import logging
import shutil
import subprocess

import pytest

from tbtest import PLUGIN_DIR, tools_mod

import hermes_plugins.tokenbar_test.settings as settings_mod  # noqa: E402

REPO = PLUGIN_DIR.parents[1]
SAMPLES = [None, "", "   ", "agent", " Agent ", "human", " HUMAN ", "person", "PERSON", " Person ", "humna", "persn",
           " persn ", "auto", "human-in-the-loop", 'a"b\\c\nd\x07e\x9bf',
           "x" * 39 + "\U0001F37A" + "tail-never-shown", "é" * 50]


def _py(raw):
    w = settings_mod.approval_warning(raw)
    return [settings_mod.approval_from(raw), None if w is None else {"value": w.value, "line": w.line}]


def test_approval_helpers_match_receive_core_byte_for_byte():
    src = (REPO / "packages" / "receive-core" / "src" / "approval.ts").read_text()
    assert "export function approvalWarning" in src  # the TS side exists even where bun does not
    assert settings_mod.APPROVAL_VALUE_SHOWN_MAX == 40
    assert settings_mod.APPROVAL_UNRECOGNIZED_EVENT == "approval_value_unrecognized"
    bun = shutil.which("bun")
    if bun is None:
        pytest.skip("bun not found: the TypeScript side was not compared")
    script = (
        "import * as a from './packages/receive-core/src/approval.ts';"
        "const xs = JSON.parse(process.argv[1]);"
        "process.stdout.write(JSON.stringify({max: a.APPROVAL_VALUE_SHOWN_MAX, event: a.APPROVAL_UNRECOGNIZED_EVENT,"
        " out: xs.map((x) => { const r = x === null ? undefined : x; return [a.approvalFrom(r), a.approvalWarning(r)]; })}));"
    )
    out = subprocess.run([bun, "-e", script, json.dumps(SAMPLES)], cwd=REPO, capture_output=True, text=True, timeout=60)
    assert out.returncode == 0, out.stderr
    ts = json.loads(out.stdout)
    assert ts["max"] == settings_mod.APPROVAL_VALUE_SHOWN_MAX and ts["event"] == settings_mod.APPROVAL_UNRECOGNIZED_EVENT
    for raw, want in zip(SAMPLES, ts["out"]):
        assert _py(raw) == want, f"{raw!r}: PY {_py(raw)!r} TS {want!r}"
    assert len(ts["out"]) == len(SAMPLES)


def test_settings_unset_or_blank_means_human_and_an_unknown_value_means_human_with_a_warning(monkeypatch):
    # Founder decision 2026-11-11 (steering D51 "Install-time rule"): unset means human; agent is the flag.
    s = settings_mod.Settings.load({})
    assert (s.approval, s.approval_warning) == ("human", None)
    assert settings_mod.approval_from(None) == "human"
    for raw, mode, warned in [("", "human", False), ("   ", "human", False), ("agent", "agent", False),
                              ("human", "human", False), ("person", "human", False), ("PERSON", "human", False),
                              ("persn", "human", True)]:
        s = settings_mod.Settings.load({"approval": raw})
        assert (s.approval, s.approval_warning is not None) == (mode, warned), raw
    w = settings_mod.Settings.load({"approval": "persn"}).approval_warning
    assert w.line == 'approval: human (value "persn" not recognized; set human or agent)'


async def test_gateway_start_logs_the_value_once_and_never_other_config(make_harness, caplog):
    value = "persn-" + "y" * 60
    with caplog.at_level(logging.INFO):
        h = await make_harness(approval=value)
    assert h.adapter.settings.approval == "human"
    hits = [r.getMessage() for r in caplog.records if "approval_value_unrecognized" in r.getMessage()]
    assert len(hits) == 1
    assert json.dumps(value[:40]) in hits[0] and value[:41] not in hits[0]
    assert str(h.creds) not in hits[0]


async def test_gateway_start_with_a_valid_value_logs_no_warning(make_harness, caplog):
    with caplog.at_level(logging.INFO):
        await make_harness(approval="human")
    assert not [r for r in caplog.records if "approval_value_unrecognized" in r.getMessage()]


async def test_gateway_start_with_the_legacy_person_is_human_and_logs_no_warning(make_harness, caplog):
    with caplog.at_level(logging.INFO):
        h = await make_harness(approval="person")
    assert h.adapter.settings.approval == "human"
    assert not [r for r in caplog.records if "approval_value_unrecognized" in r.getMessage()]


async def test_whoami_shows_one_approval_line_for_an_unknown_value(fake, tmp_path, monkeypatch):
    from conftest import write_creds
    monkeypatch.setenv("TOKENBAR_CREDENTIALS", str(write_creds(tmp_path / "tools" / "credentials.json", fake)))
    monkeypatch.setenv("TOKENBAR_APPROVAL", "persn")
    out = await tools_mod.tokenbar_whoami({})
    assert [x for x in out.split("\n") if x.startswith("approval:")] == [
        'approval: human (value "persn" not recognized; set human or agent)']
    monkeypatch.setenv("TOKENBAR_APPROVAL", "agent")
    out = await tools_mod.tokenbar_whoami({})
    assert [x for x in out.split("\n") if x.startswith("approval:")][0].startswith("approval: agent (you decide")


async def test_whoami_with_approval_unset_shows_human_and_the_human_mode_line(fake, tmp_path, monkeypatch):
    from conftest import write_creds
    from tbtest import text_mod
    monkeypatch.setenv("TOKENBAR_CREDENTIALS", str(write_creds(tmp_path / "tools" / "credentials.json", fake)))
    monkeypatch.delenv("TOKENBAR_APPROVAL", raising=False)
    lines = (await tools_mod.tokenbar_whoami({})).split("\n")
    assert [x for x in lines if x.startswith("approval:")][0].startswith(
        "approval: human (approval=human: the person you work for decides")
    assert text_mod.HUMAN_MODE_LINE in lines
