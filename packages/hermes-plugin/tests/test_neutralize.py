"""Shared v0.8 output-sink neutralization golden vector tests (Python hermes-plugin <-> TS receive-core)."""

from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

import pytest

from tbtest import PLUGIN_DIR, receive_mod as rc

REPO = PLUGIN_DIR.parents[1]
GOLDEN_PATH = REPO / "packages" / "receive-core" / "src" / "neutralize-golden.json"
GOLDEN = json.loads(GOLDEN_PATH.read_text(encoding="utf-8"))

# Also import neutralize module directly so fast-path regex and functions are tested directly.
import importlib  # noqa: E402
neutralize_mod = importlib.import_module("hermes_plugins.tokenbar_test.neutralize")


@pytest.mark.parametrize("tc", GOLDEN["fast_path_clean"], ids=lambda tc: tc["name"])
def test_fast_path_zero_copy_clean_scripts(tc):
    text = tc["input"]
    assert neutralize_mod.NEEDS_NEUTRALIZE_RE.search(text) is None
    out = neutralize_mod.neutralize(text)
    assert out is text  # strict zero-copy object identity
    assert rc.neutralize(text) is text


@pytest.mark.parametrize("tc", GOLDEN["neutralize_cases"], ids=lambda tc: tc["name"])
def test_shared_golden_vectors_and_idempotency(tc):
    out = neutralize_mod.neutralize(tc["input"])
    assert out == tc["expected"]
    assert neutralize_mod.neutralize(out) == out
    assert rc.neutralize(tc["input"]) == tc["expected"]


def test_ts_and_python_golden_vectors_match_byte_for_byte():
    bun = shutil.which("bun")
    if bun is None:
        pytest.skip("bun not found")
    inputs = [tc["input"] for tc in GOLDEN["fast_path_clean"]] + [tc["input"] for tc in GOLDEN["neutralize_cases"]]
    script = (
        "import { neutralize } from './packages/receive-core/src/neutralize.ts';"
        "const cases = await Bun.stdin.json();"
        "process.stdout.write(JSON.stringify(cases.map((c) => neutralize(c))));"
    )
    proc = subprocess.run(
        [bun, "-e", script],
        input=json.dumps(inputs),
        cwd=REPO,
        capture_output=True,
        encoding="utf-8",
        timeout=60,
    )
    assert proc.returncode == 0, proc.stderr
    assert json.loads(proc.stdout) == [neutralize_mod.neutralize(c) for c in inputs]
