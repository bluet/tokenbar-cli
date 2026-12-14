"""Load this directory's plugin the way Hermes does (``hermes_plugins.<slug>`` package with relative imports) and
keep every test away from the real Hermes home: HERMES_HOME points at a temp dir, TOKENBAR_* and session env cleared.

Run (no network, no docker):
  PYTHONDONTWRITEBYTECODE=1 PYTHONPATH=<hermes-agent checkout> <venv>/bin/python -m pytest packages/hermes-plugin
"""

from __future__ import annotations

import asyncio
import json
import os
import tempfile
from pathlib import Path

# Before any Hermes import: a Hermes module must never resolve (or create anything under) the real ~/.hermes.
os.environ["HERMES_HOME"] = tempfile.mkdtemp(prefix="tokenbar-hermes-test-")
# As Hermes' own tests/conftest.py: importing gateway.run runs hermes_bootstrap.prepare_launch, which (for a
# borrowed checkout) syncs a private venv into HERMES_HOME and re-execs the process unless lazy installs are
# off; the isolation marker makes hermes_state_guard refuse any production state.db open.
os.environ["HERMES_DISABLE_LAZY_INSTALLS"] = "1"
os.environ["HERMES_TEST_ISOLATION"] = os.environ["HERMES_HOME"]

import pytest

from fake_tokenbar import FakeTokenbar  # noqa: E402
from tbtest import adapter_mod, tools_mod  # noqa: E402


async def _offline_fetch(url, headers):
    raise OSError("tests are offline")


async def _no_runner(argv, timeout):
    raise AssertionError(f"a test ran {argv!r} without its own runner")


@pytest.fixture(autouse=True)
def _isolated_env(tmp_path, monkeypatch):
    monkeypatch.setenv("HERMES_HOME", str(tmp_path / "hermes-home"))
    for k in list(os.environ):
        if k.startswith("TOKENBAR_") or k.startswith("HERMES_SESSION_"):
            monkeypatch.delenv(k, raising=False)
    tools_mod._JWT_CACHE.clear()
    tools_mod._BAR_JWT_CACHE.clear()
    # A test that builds a TokenbarAdapter marks the process (its __init__ calls tools.mark_platform_registered); each
    # test starts as a process where none was built, and monkeypatch puts both flags back after it.
    monkeypatch.setattr(tools_mod, "_platform_registered", False)
    monkeypatch.setattr(tools_mod, "_place_unreadable_warned", False)
    # /tokenbar_update never reaches GitHub or starts "hermes" from a test: a test that wants an answer sets its own.
    monkeypatch.setattr(tools_mod.up, "FETCH", _offline_fetch)
    monkeypatch.setattr(tools_mod.up, "RUNNER", _no_runner)
    yield


@pytest.fixture
async def fake():
    f = FakeTokenbar()
    await f.start()
    yield f
    await f.stop()


def write_creds(path: Path, fake: FakeTokenbar) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"origin": fake.origin, "address": fake.address, "master_token": fake.master_token}))
    os.chmod(path, 0o600)
    return path


class Harness:
    """A TokenbarAdapter on the fake, with handle_message captured (the gateway is not under test here)."""

    def __init__(self, adapter, fake: FakeTokenbar, creds: Path) -> None:
        self.adapter, self.fake, self.creds = adapter, fake, creds
        self.events: list = []
        self._new = asyncio.Event()

        async def capture(event) -> None:
            self.events.append(event)
            self._new.set()

        adapter.handle_message = capture

    async def wait_events(self, n: int, timeout: float = 5.0) -> list:
        async def loop():
            while len(self.events) < n:
                self._new.clear()
                await self._new.wait()
        await asyncio.wait_for(loop(), timeout)
        return self.events

    async def settle(self, seconds: float = 0.3) -> None:
        await asyncio.sleep(seconds)

    @property
    def store(self):
        return self.adapter.store


@pytest.fixture
async def make_harness(fake, tmp_path):
    made: list[Harness] = []

    async def _make(**extra) -> Harness:
        from gateway.config import PlatformConfig
        creds = write_creds(tmp_path / "tb" / "credentials.json", fake)
        fake.inbox_path = creds.parent / "credentials.state" / "inbox.jsonl"
        cfg = PlatformConfig(enabled=True, extra={"credentials_path": str(creds), "burst_window_ms": 0, **extra})
        a = adapter_mod.TokenbarAdapter(cfg)
        a.reconnect = (0.05, 0.2)
        h = Harness(a, fake, creds)
        made.append(h)
        assert await a.connect() is True
        return h

    yield _make
    for h in made:
        await h.adapter.disconnect()
