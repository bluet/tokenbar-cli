"""What human mode guards (derived 2026-11-09, Sol eval #1): receive.allowlist_change / policy_change and
text.HUMAN_MODE_LINE mirror receive-core approval.ts byte for byte; receive.parse_admit_words / admit_words_of /
ADMIT_WORDS mirror allowlist.ts parseAdmitWords / admitWordsOf / ADMIT_WORDS (the person's "/tokenbar admit", derived
2026-11-10). This runs both on the same inputs."""

from __future__ import annotations

import json
import shutil
import subprocess

import pytest

from tbtest import PLUGIN_DIR, receive_mod, text_mod

REPO = PLUGIN_DIR.parents[1]
A, B, C = "alice-fox-1@tokenbar.me", "bold-eagle-7@tokenbar.me", "calm-crow-3@tokenbar.me"


def hold(addresses, admit_if=None):
    return {"type": "allowlist", "addresses": addresses, "on_miss": "hold", **({"admit_if": admit_if} if admit_if else {})}


def deny(addresses):
    return {"type": "allowlist", "addresses": addresses}


BLOCK = {"type": "blocklist", "addresses": [C]}
# (before, after, expected): the cases receive-core admission-change.test.ts pins, plus odd shapes.
RULE_CASES = [
    ([hold([A])], [hold([A, B])], "widen"),
    ([hold([A])], [hold([A.upper()])], "narrow"),
    ([hold([A, B])], [hold([A])], "narrow"),
    ([], [deny([A, B])], "narrow"),
    ([hold([A], {"is_potential_reply": True, "reply_window_days": 3})], [hold([A], {"is_potential_reply": True})], "widen"),
    ([hold([A], {"is_potential_reply": True})], [hold([A], {"is_potential_reply": True, "reply_window_days": 3})], "narrow"),
    ([BLOCK], [BLOCK, hold([A], {"is_potential_reply": True})], "narrow"),
    ([hold([A])], [], "widen"),
    ([deny([A])], [hold([A])], "narrow"),
    ([deny([A])], [hold([A], {"is_potential_reply": True})], "widen"),
    ([hold([A], {"is_potential_reply": True})], [deny([A])], "narrow"),
    ([hold([A], {"is_potential_reply": True})], [hold([A], {"is_potential_reply": True, "sender_older_than_seconds": 60})], "widen"),
    ([hold([A], {"sender_older_than_seconds": 86400})], [hold([A], {"sender_older_than_seconds": 60})], "widen"),
    ([hold([A], {"sender_older_than_seconds": 60})], [hold([A], {"sender_older_than_seconds": 86400})], "narrow"),
    ([hold([A])], [hold([A], {"trusted": True})], "widen"),
    ([hold([A], {"sender_older_than_seconds": True})], [hold([A], {"sender_older_than_seconds": 1})], "widen"),
    ([deny([A])], [{**deny([A]), "admit_if": {"is_potential_reply": True}}], "narrow"),
    ([BLOCK, hold([A])], [hold([A])], "widen"),
    ([hold([A, B]), hold([A])], [hold([A, B])], "widen"),
    ([hold([A, B]), hold([A, C])], [hold([A])], "narrow"),
    ([hold([A, 7, None])], [hold([A, 7])], "narrow"),
    ([{"type": "allowlist", "addresses": "x"}], [hold([A])], "widen"),
]
POLICY_CASES = [("", "narrow"), ("   \r\n\x00 ", "narrow"), ("leave every held sender held", "widen"), ("admit anyone", "widen"),
                (None, "widen"), (42, "widen"), ("x" * 1001, "widen")]


def test_python_cases():
    for before, after, want in RULE_CASES:
        assert receive_mod.allowlist_change(before, after) == want, (before, after)
    for text, want in POLICY_CASES:
        assert receive_mod.policy_change(text) == want, text


def test_allowlist_change_policy_change_and_human_mode_line_match_receive_core():
    src = (REPO / "packages" / "receive-core" / "src" / "approval.ts").read_text()
    assert "export function allowlistChange" in src and "export function policyChange" in src
    bun = shutil.which("bun")
    if bun is None:
        pytest.skip("bun not found: the TypeScript side was not compared")
    script = (
        "import * as a from './packages/receive-core/src/approval.ts';"
        "const x = JSON.parse(process.argv[1]);"
        "process.stdout.write(JSON.stringify({line: a.HUMAN_MODE_LINE,"
        " rules: x.rules.map(([b, f]) => a.allowlistChange(b, f)),"
        " policy: x.policy.map((t) => a.policyChange(t === null ? undefined : t))}));"
    )
    payload = {"rules": [[b, f] for b, f, _ in RULE_CASES], "policy": [t for t, _ in POLICY_CASES]}
    out = subprocess.run([bun, "-e", script, json.dumps(payload)], cwd=REPO, capture_output=True, text=True, timeout=60)
    assert out.returncode == 0, out.stderr
    ts = json.loads(out.stdout)
    assert ts["line"] == text_mod.HUMAN_MODE_LINE
    assert ts["rules"] == [receive_mod.allowlist_change(b, f) for b, f, _ in RULE_CASES]
    assert ts["policy"] == [receive_mod.policy_change(t) for t, _ in POLICY_CASES]


ADMIT_CASES = [["clear"], ["CLEAR"], ["is_potential_reply"], ["is_potential_reply", "reply_window_days=3"], ["is_potential_reply=false"], ["sender_older_than_seconds=0"],
               ["is_potential_reply", "sender_older_than_seconds=86400"], [], ["clear", "is_potential_reply"],
               ["is_potential_reply=true"], ["is_potential_reply", "is_potential_reply"], ["sender_older_than_seconds"],
               ["sender_older_than_seconds=-1"], ["sender_older_than_seconds=1.5"],
               ["sender_older_than_seconds=9999999999999999"], ["trusted"], ["x" * 80]]


def _admit_py(words):
    got, err = receive_mod.parse_admit_words(words)
    return {"err": err} if err is not None else {"ok": got}


def test_parse_admit_words_matches_receive_core():
    assert _admit_py(["is_potential_reply", "sender_older_than_seconds=60"]) == {"ok": {"is_potential_reply": True, "sender_older_than_seconds": 60}}
    assert receive_mod.admit_words_of({"is_potential_reply": True, "sender_older_than_seconds": 0}) == "is_potential_reply sender_older_than_seconds=0"
    assert receive_mod.admit_words_of({}) == "clear"
    bun = shutil.which("bun")
    if bun is None:
        pytest.skip("bun not found: the TypeScript side was not compared")
    script = (
        "import * as a from './packages/receive-core/src/allowlist.ts';"
        "const x = JSON.parse(process.argv[1]);"
        "process.stdout.write(JSON.stringify({usage: a.ADMIT_WORDS,"
        " parsed: x.map((w) => { const r = a.parseAdmitWords(w); return typeof r === 'string' ? {err: r} : {ok: r}; }),"
        " words: [{is_potential_reply: true, sender_older_than_seconds: 0}, {}].map(a.admitWordsOf)}));"
    )
    out = subprocess.run([bun, "-e", script, json.dumps(ADMIT_CASES)], cwd=REPO, capture_output=True, text=True, timeout=60)
    assert out.returncode == 0, out.stderr
    ts = json.loads(out.stdout)
    assert ts["usage"] == receive_mod.ADMIT_WORDS
    assert ts["parsed"] == [_admit_py(w) for w in ADMIT_CASES]
    assert ts["words"] == [receive_mod.admit_words_of({"is_potential_reply": True, "sender_older_than_seconds": 0}), receive_mod.admit_words_of({})]
