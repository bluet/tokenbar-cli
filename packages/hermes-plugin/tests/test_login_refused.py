"""A login the server refuses (brief plug1, 2026-11-22), the Hermes mirror of receive-core's stream-loop tests.

POST /login answers 401 login_failed for an address and master token that do not verify, also for a deleted account
(identity routes/auth.ts :54-80), and that code's text is "Do not send the same pair again" (core reasons.ts). A 401
ends the receive loop in its failed state and tokenbar_whoami names it; any other failure, and an account with no
credentials yet, back off as before."""

from __future__ import annotations

import asyncio

import httpx

from tbtest import receive_mod as rc, tools_mod


async def _until(pred, timeout=5.0):
    for _ in range(int(timeout / 0.02)):
        if pred():
            return
        await asyncio.sleep(0.02)
    raise AssertionError("timed out")


async def _refused(fake, make_harness):
    """A started account whose pair the server stops accepting, connected again (as a gateway restart does)."""
    h = await make_harness()
    await h.adapter.disconnect()
    fake.master_token = "mt_another_value"
    assert await h.adapter.connect() is True
    await _until(lambda: h.adapter.loop_runner.state == "failed")
    return h


async def test_a_401_ends_the_loop_failed_and_the_loop_sends_no_further_login(fake, make_harness):
    h = await _refused(fake, make_harness)
    failure = h.adapter.loop_runner.failure
    assert "refused the login" in failure and "login_failed" in failure
    refused = fake.refused_logins
    await asyncio.sleep(0.5)  # the harness's backoff is 0.05 to 0.2 s
    assert fake.refused_logins == refused


async def test_tokenbar_whoami_names_the_refusal(fake, make_harness, monkeypatch):
    h = await _refused(fake, make_harness)
    monkeypatch.setenv("TOKENBAR_CREDENTIALS", str(h.creds))
    stream = next(line for line in (await tools_mod.tokenbar_whoami({})).split("\n") if line.startswith("stream: "))
    assert stream.startswith("stream: failed: ") and "refused the login" in stream and "login_failed" in stream


class _Api:
    """jwt() fails with the given error every time; counts the attempts."""

    def __init__(self, err: Exception) -> None:
        self.err, self.attempts = err, 0

    async def jwt(self) -> str:
        self.attempts += 1
        raise self.err

    def invalidate_jwt(self) -> None:
        pass


async def test_no_connection_a_timeout_500_503_and_429_keep_the_backoff():
    for err in (httpx.ConnectError("connection refused"), httpx.ReadTimeout("timed out"),
                rc.ApiError(500, "login failed (HTTP 500)", {"reason": "internal_error"}),
                rc.ApiError(503, "login failed (HTTP 503)", {"reason": "service_unavailable"}),
                rc.ApiError(429, "login failed (HTTP 429)", {"reason": "rate_limited"})):
        api = _Api(err)
        loop = rc.ReceiveLoop(api=api, core=None, stream_url="wss://test.tokenbar.me/messages/stream?version=1", reconnect=(0.01, 0.05))
        loop.start()
        await _until(lambda: api.attempts >= 3)
        assert loop.failure is None and loop.state != "failed"
        await loop.stop()


async def test_an_account_with_no_credentials_yet_backs_off_as_before():
    api = _Api(rc.NotRegistered("no Tokenbar credentials"))
    loop = rc.ReceiveLoop(api=api, core=None, stream_url="wss://test.tokenbar.me/messages/stream?version=1", reconnect=(0.01, 0.05))
    loop.start()
    await _until(lambda: api.attempts >= 3)
    assert loop.failure is None and loop.state != "failed"
    await loop.stop()
