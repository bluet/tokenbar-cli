"""tokenbar_account_delete in the Hermes plugin (identity-and-sso §11 "Account deletion"; steering "Founder decisions —
2026-11-09 (account deletion)", "Clients"): same name, schema and texts as receive-core account-delete.ts (byte parity,
bun runs the TS side); the master token comes from the credentials file, never an argument; a wrong confirm_address is
refused with no request; a deletion stops this gateway's receiving, moves the credentials file aside (0600) and no
connect() in this process registers a replacement; a 4001 stream close stops the loop for good; peer and notices chats
cannot run it."""

from __future__ import annotations

import asyncio
import json
import shutil
import subprocess
from datetime import datetime, timezone

import pytest

from tbtest import PEER, PLUGIN_DIR, receive_mod, text_mod, tools_mod

REPO = PLUGIN_DIR.parents[1]


async def _until(cond, timeout: float = 5.0) -> None:
    async def loop():
        while not cond():
            await asyncio.sleep(0.02)
    await asyncio.wait_for(loop(), timeout)


# ── parity with receive-core ─────────────────────────────────────────────────────────────────────────

def test_texts_schema_and_file_name_match_receive_core_byte_for_byte():
    bun = shutil.which("bun")
    if bun is None:
        pytest.skip("bun not found: the TypeScript side was not compared")
    script = (
        "import * as d from './packages/receive-core/src/account-delete.ts';"
        "import * as r from './packages/receive-core/src/receiver.ts';"
        "const me = 'hermes-fox-1@tokenbar.me';"
        "process.stdout.write(JSON.stringify([d.ACCOUNT_DELETE_TOOL_NAME, d.ACCOUNT_DELETE_DESCRIPTION,"
        " d.ACCOUNT_DELETE_CONFIRM_DESCRIPTION, d.ACCOUNT_DELETE_SCHEMA.required, Object.keys(d.ACCOUNT_DELETE_SCHEMA.properties),"
        " d.ACCOUNT_DELETED_REGISTER_REFUSAL, d.ACCOUNT_DELETED_NOTE, r.ACCOUNT_DELETED_STREAM_FAILURE, r.CLOSE_ACCOUNT_DELETED,"
        " d.deletedStamp(new Date('2026-11-09T10:15:00.987Z')), d.accountDeletedTail('/x/credentials.json.deleted-1'),"
        " d.parseAccountDeleteArgs({}, me), d.parseAccountDeleteArgs({confirm_address: 'bold-eagle-7@tokenbar.me'}, me)]));"
    )
    out = subprocess.run([bun, "-e", script], cwd=REPO, capture_output=True, text=True, timeout=60)
    assert out.returncode == 0, out.stderr
    ts = json.loads(out.stdout)
    handler, description, properties, required = tools_mod.ACTION_TOOLS["tokenbar_account_delete"]
    me = "hermes-fox-1@tokenbar.me"
    py = [receive_mod.ACCOUNT_DELETE_TOOL_NAME, description, properties["confirm_address"]["description"], required,
          list(properties), receive_mod.ACCOUNT_DELETED_REGISTER_REFUSAL, receive_mod.ACCOUNT_DELETED_NOTE,
          receive_mod.ACCOUNT_DELETED_STREAM_FAILURE, receive_mod.CLOSE_ACCOUNT_DELETED,
          receive_mod.deleted_stamp(datetime(2026, 11, 9, 10, 15, 0, 987000, tzinfo=timezone.utc)),
          receive_mod.account_deleted_tail("/x/credentials.json.deleted-1"),
          receive_mod.parse_account_delete_args({}, me)[1],
          receive_mod.parse_account_delete_args({"confirm_address": "bold-eagle-7@tokenbar.me"}, me)[1]]
    assert py == ts
    assert description == text_mod.ACCOUNT_DELETE_DESCRIPTION and "tokenbar_account_delete" in tools_mod.TOOL_NAMES


# ── the tool ─────────────────────────────────────────────────────────────────────────────────────────

async def test_wrong_or_missing_confirm_address_is_refused_with_no_request(fake, make_harness, monkeypatch):
    h = await make_harness()
    monkeypatch.setenv("TOKENBAR_CREDENTIALS", str(h.creds))
    assert (await tools_mod.tokenbar_account_delete({})).startswith("refused: confirm_address is required")
    out = await tools_mod.tokenbar_account_delete({"confirm_address": PEER})
    assert out.startswith("refused: confirm_mismatch")
    assert fake.deletes == [] and h.creds.exists()


async def test_peer_and_notices_chats_cannot_delete(fake, make_harness, monkeypatch):
    h = await make_harness()
    monkeypatch.setenv("TOKENBAR_CREDENTIALS", str(h.creds))
    monkeypatch.setenv("HERMES_SESSION_PLATFORM", "tokenbar")
    for chat in (PEER, text_mod.NOTICES_CHAT_ID):
        monkeypatch.setenv("HERMES_SESSION_CHAT_ID", chat)
        assert (await tools_mod.tokenbar_account_delete({"confirm_address": fake.address})).startswith("Refused:")
    assert fake.deletes == []


async def test_deletion_stops_receiving_moves_the_credentials_and_never_registers_again(fake, make_harness, monkeypatch):
    h = await make_harness(auto_register=True)
    monkeypatch.setenv("TOKENBAR_CREDENTIALS", str(h.creds))
    await _until(lambda: fake.ws_connections == 1)
    out = await tools_mod.tokenbar_account_delete({"confirm_address": fake.address.upper()})
    assert out.startswith(f"deleted: {fake.address} no longer exists (deleted_at 2026-11-09T10:15:00.000Z). "
                          "The address is retired and never reissued. Credentials moved to ")
    assert fake.master_token not in out
    assert fake.deletes == [{"master_token": fake.master_token, "confirm_address": fake.address.upper()}]

    # Receiving stopped and stays stopped.
    assert h.adapter.note == "deleted"
    await asyncio.sleep(0.3)
    assert fake.ws_connections == 1

    # The file moved aside, mode 0600.
    assert not h.creds.exists()
    moved = [p for p in h.creds.parent.iterdir() if p.name.startswith("credentials.json.deleted-")]
    assert len(moved) == 1 and (moved[0].stat().st_mode & 0o777) == 0o600

    # No replacement identity in this process: connect() refuses even with auto_register on.
    assert await h.adapter.connect(is_reconnect=True) is False
    assert fake.registrations == 0 and not h.creds.exists()
    assert receive_mod.ACCOUNT_DELETED_REGISTER_REFUSAL in h.adapter.note
    # Tools say why.
    assert receive_mod.ACCOUNT_DELETED_NOTE in await tools_mod.tokenbar_inbox({})


async def test_a_server_refusal_changes_nothing_locally(fake, make_harness, monkeypatch):
    h = await make_harness()
    monkeypatch.setenv("TOKENBAR_CREDENTIALS", str(h.creds))
    fake.delete_answer = (409, {"type": "account_not_deletable", "status": 409})
    out = await tools_mod.tokenbar_account_delete({"confirm_address": fake.address})
    assert out.startswith("refused: not_deletable (")
    assert h.creds.exists() and h.adapter.note != "deleted"


async def test_a_4001_close_stops_the_loop_for_good(fake, make_harness):
    async def close_deleted(ws, n):
        await ws.close(code=receive_mod.CLOSE_ACCOUNT_DELETED, message=b"account deleted")
    fake.script = close_deleted
    h = await make_harness()
    await _until(lambda: h.adapter.loop_runner.failure is not None)
    assert h.adapter.loop_runner.failure == receive_mod.ACCOUNT_DELETED_STREAM_FAILURE
    await asyncio.sleep(0.3)
    assert fake.ws_connections == 1
