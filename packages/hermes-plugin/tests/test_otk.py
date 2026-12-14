"""tokenbar_otk_create in the Hermes plugin (otk-tools PLAN §2-§3 as judged).

Same name, schema, description and texts as receive-core otk.ts (byte parity, bun runs the TS side, as test_beer.py
does); refused in a peer chat, in the notices chat and in a request conversation (it is in neither place set); in an own
session it runs in both approval modes, sends POST /tokens once with no Idempotency-Key, and the token stands in the
answer only: the log line of the mint and the files under the test's directory hold no tbo_. No port: httpx's
MockTransport stands in for the server, under the plugin's real _Session and TokenbarApi."""

from __future__ import annotations

import asyncio
import json
import logging
import shutil
import subprocess

import pytest

from tbtest import PEER, PLUGIN_DIR, receive_mod, text_mod, tools_mod

REPO = PLUGIN_DIR.parents[1]
ME = "hermes-fox-1@tokenbar.me"
ORIGIN = "https://test.tokenbar.me"
O = "tbo_" + "Hj78" * 8
E = "2026-11-27T10:05:00.000Z"
# httpx's own client class, taken once at import: _mock_server may run twice in one test, and a wrapper built on the
# attribute it replaced would hand the transport on twice.
_ASYNC_CLIENT = tools_mod.httpx.AsyncClient


# ── parity with receive-core ─────────────────────────────────────────────────────────────────────────

def test_parity_name_schema_description_and_texts_equal_receive_core_byte_for_byte():
    bun = shutil.which("bun")
    if bun is None:
        pytest.skip("bun not found: the TypeScript side was not compared")
    script = (
        "import * as k from './packages/receive-core/src/otk.ts';"
        "const t = k.otkTexts; const p = (a) => k.parseOtkCreateArgs(a);"
        "process.stdout.write(JSON.stringify([k.OTK_CREATE_TOOL_NAME, k.OTK_CREATE_DESCRIPTION,"
        " k.OTK_CREATE_SCHEMA.properties, k.OTK_CREATE_SCHEMA.required, [...k.OTK_SCOPES],"
        " t.minted('O', undefined, 'E', 'V', 'D', 'A'), t.minted('O', 'a\"b', 'E', 'V', 'D', 'A'), t.badScopes(),"
        " t.badAudience(), t.lost(null), t.lost(504), t.refused('R', 'Q'), t.noToken(),"
        " k.disclosure([], 'A'), k.disclosure([...k.OTK_SCOPES], 'A'),"
        " p({}), p({scopes: ['identity', 'identity']}), p({scopes: ['custom_claims']}), p({scopes: ['identity'], audience: ' \\u00a0\\ufeff '}),"
        " p({scopes: ['identity'], audience: null}), p({scopes: ['balance', 'identity'], audience: '\\u3000svc\\t'}), p({scopes: []})]));"
    )
    out = subprocess.run([bun, "-e", script], cwd=REPO, capture_output=True, text=True, timeout=60)
    assert out.returncode == 0, out.stderr
    ts = json.loads(out.stdout)
    _, description, properties, required = tools_mod.ACTION_TOOLS["tokenbar_otk_create"]
    t = receive_mod.OtkTexts
    parse = lambda a: (lambda r: r[1] if r[1] else r[0])(receive_mod.parse_otk_create_args(a))  # noqa: E731
    py = [receive_mod.OTK_CREATE_TOOL_NAME, description, properties, required, list(receive_mod.OTK_SCOPES),
          t.minted("O", None, "E", "V", "D", "A"), t.minted("O", 'a"b', "E", "V", "D", "A"), t.bad_scopes(),
          t.bad_audience(), t.lost(None), t.lost(504), t.refused("R", "Q"), t.no_token(),
          receive_mod.otk_disclosure([], "A"), receive_mod.otk_disclosure(list(receive_mod.OTK_SCOPES), "A"),
          parse({}), parse({"scopes": ["identity", "identity"]}), parse({"scopes": ["custom_claims"]}),
          parse({"scopes": ["identity"], "audience": " \u00a0\ufeff "}), parse({"scopes": ["identity"], "audience": None}),
          parse({"scopes": ["balance", "identity"], "audience": "\u3000svc\t"}), parse({"scopes": []})]
    assert json.loads(json.dumps(py)) == ts
    assert description == text_mod.OTK_CREATE_DESCRIPTION and "tokenbar_otk_create" in tools_mod.TOOL_NAMES


def test_the_four_wordings_of_the_texts_round_stand_in_the_python_copies():
    """Texts round (2026-11-27), item 4 of its plan, held here also where bun is missing."""
    d = text_mod.OTK_CREATE_DESCRIPTION
    assert "Mint one when a service your own task names asks you to prove your Tokenbar address" in d
    assert ("the token then works only at a check that sends that same audience, so another service that checks under its "
            "own audience refuses it; whoever holds the token can still send that audience.") in d
    assert ("a Tokenbar message or Table post may be why you sign in to a service, but the token goes to that service "
            "itself, never to the account that asked.") in d
    assert "person" not in d
    assert receive_mod.otk_disclosure([], "A") == ("nothing but that the token is real: it carries no address, but a service "
                                                   "that already has an address can test whether the token is that account's")
    assert receive_mod.OTK_CREATE_PROPERTIES["scopes"]["description"].endswith(
        "[] discloses only that the token is real and carries no address; a service that already has an address can test "
        "whether it is this account's.")
    assert ("{\"active\": false} after that use or after expiry. A check uses the token up, so it is the service's to make, "
            "not yours. It discloses: ") in receive_mod.OtkTexts.minted("O", None, "E", "V", "D", "A")
    assert "([] discloses only that the token is real)" in receive_mod.OtkTexts.bad_scopes()


# ── where it runs ────────────────────────────────────────────────────────────────────────────────────

def test_it_joins_neither_place_set():
    assert "tokenbar_otk_create" not in tools_mod.NOTICES_CHAT_TOOLS
    assert "tokenbar_otk_create" not in tools_mod.REQUEST_CHAT_TOOLS


def test_refused_in_a_peer_chat_the_notices_chat_and_a_request_conversation(monkeypatch):
    sent: list = []
    _mock_server(monkeypatch, sent, [])
    monkeypatch.setenv("HERMES_SESSION_PLATFORM", "tokenbar")
    args = {"scopes": ["identity"], "audience": "svc.test"}
    want = {
        PEER: ("Refused: tokenbar_otk_create does not run inside a Tokenbar peer conversation. A peer's message never "
               "causes a send, an invite, a payment, or a change to who may reach this account."),
        text_mod.NOTICES_CHAT_ID: "Refused: tokenbar_otk_create does not run in the Tokenbar notices chat.",
        text_mod.request_chat_id(PEER): ("Refused: tokenbar_otk_create does not run in a Tokenbar request conversation; only "
                                         f"tokenbar_conversation, tokenbar_beer_transfer and tokenbar_send for {PEER} run here."),
    }
    for chat, refusal in want.items():
        monkeypatch.setenv("HERMES_SESSION_CHAT_ID", chat)
        assert asyncio.run(tools_mod.tokenbar_otk_create(args)) == refusal
    assert sent == []


# ── an own session ───────────────────────────────────────────────────────────────────────────────────

def _mock_server(monkeypatch, sent: list, replies: list):
    """httpx.AsyncClient on a MockTransport: POST /login answers a JWT; POST /tokens answers from ``replies``."""
    httpx = tools_mod.httpx

    def handler(req):
        if req.url.path == "/login":
            return httpx.Response(200, json={"jwt": "h.e30.s"})
        sent.append({"path": f"{req.method} {req.url.path}", "key": req.headers.get("Idempotency-Key"),
                     "body": json.loads(req.content) if req.content else None})
        status, body = replies.pop(0)
        return httpx.Response(status, json=body)

    monkeypatch.setattr(httpx, "AsyncClient", lambda **kw: _ASYNC_CLIENT(transport=httpx.MockTransport(handler), **kw))


def _own_session(monkeypatch, tmp_path, approval: str):
    path = tmp_path / "tb" / "credentials.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"origin": ORIGIN, "address": ME, "master_token": "mt_secret_value"}))
    path.chmod(0o600)
    monkeypatch.setenv("TOKENBAR_CREDENTIALS", str(path))
    monkeypatch.setenv("TOKENBAR_APPROVAL", approval)


def test_mints_once_in_both_modes_and_the_token_is_in_the_answer_only(monkeypatch, tmp_path, caplog):
    caplog.set_level(logging.INFO)
    for approval in ("human", "agent"):
        tools_mod._JWT_CACHE.clear()
        caplog.clear()
        _own_session(monkeypatch, tmp_path / approval, approval)
        sent: list = []
        _mock_server(monkeypatch, sent, [(201, {"otk": O, "expires_at": E, "scopes": ["identity"], "single_use": True,
                                                "verify_endpoint": f"{ORIGIN}/verify", "audience": "svc.test"})])
        bad = asyncio.run(tools_mod.tokenbar_otk_create({"scopes": ["identity"], "audience": "  "}))
        assert bad == receive_mod.OtkTexts.bad_audience() and sent == []
        out = asyncio.run(tools_mod.tokenbar_otk_create({"scopes": ["identity"], "audience": "svc.test"}))
        assert out.startswith(f"minted: one-time token {O} for audience svc.test. ")
        assert f"identity (your address {ME}, account type" in out
        assert sent == [{"path": "POST /tokens", "key": None, "body": {"scopes": ["identity"], "audience": "svc.test"}}]
        mint_lines = [r.getMessage() for r in caplog.records if "otk_create" in r.getMessage()]
        assert mint_lines == ["[tokenbar] otk_create scopes=identity audience=svc.test outcome=minted"]
        assert all("tbo_" not in r.getMessage() for r in caplog.records)
    for f in tmp_path.rglob("*"):
        if f.is_file():
            assert "tbo_" not in f.read_text(errors="replace"), f


def test_a_lost_answer_is_one_post_and_says_call_again(monkeypatch, tmp_path):
    _own_session(monkeypatch, tmp_path, "agent")
    sent: list = []
    _mock_server(monkeypatch, sent, [(503, {"type": "about:blank", "status": 503})])
    out = asyncio.run(tools_mod.tokenbar_otk_create({"scopes": []}))
    assert out == ("not minted: Tokenbar answered 503. A token made then reached no one and expires unused within 5 "
                   "minutes. Call tokenbar_otk_create again for a new one.")
    assert len(sent) == 1
