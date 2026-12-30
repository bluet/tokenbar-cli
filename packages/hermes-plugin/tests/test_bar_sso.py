"""Single-origin `/bar/*` routing with direct Platform JWT authentication in the Hermes plugin (v0.8.4).

Pins:
  - ALL Bar routes (`_is_bar_path` or `bar=True`) route through the configured single API origin with the `/bar/*`
    prefix (`/bar/tables`, `/bar/me/tables`, `/bar/bartender/*`, `/bar/beer/*`, `/bar/darts`, `/bar/boards`, etc.)
    authenticated directly with the Platform JWT.
  - Legacy Bar-origin OTK `POST /tokens` + Bar `POST /login` exchange is removed (zero `/tokens` calls).
  - Platform JWT transmission is strictly pinned to the configured Tokenbar origin only.
  - Mutations NEVER auto-fallback or retry across paths on 404/409/403/429/5xx.
  - A 401 refreshes Platform JWT once and retries the exact same URL once, preserving headers & Idempotency-Key.
  - Credential generation safety: an operation started under account A never ends, retries, or caches under account B.
"""

from __future__ import annotations

import asyncio
import base64
import json
import time

import httpx
import pytest

from tbtest import receive_mod, tools_mod

API = "https://api.example.test"
FOREIGN_BAR = "https://bar.example.test"
ME = "hermes-fox-1@tokenbar.me"
MT = "mt_secret_value"


def _b64(obj: dict) -> str:
    return base64.urlsafe_b64encode(json.dumps(obj).encode()).decode().rstrip("=")


class Server:
    """Single-origin MockTransport handler answering POST /login with Platform JWT and authenticating all
    platform and `/bar/*` endpoints with Platform JWT."""

    def __init__(self) -> None:
        self.requests: list[dict] = []
        self.platform_jwts: set[str] = set()
        self.bar_401 = 0
        self.bar_answers: list[tuple[int, dict]] = []

    def of(self, method: str, path: str, *, host: str | None = None) -> list[dict]:
        return [r for r in self.requests if r["method"] == method and r["path"] == path and (host is None or r["host"] == host)]

    def platform_logins(self) -> list[dict]:
        return [r for r in self.requests if r["method"] == "POST" and r["path"] == "/login"
                and isinstance(r["body"], dict) and "master_token" in r["body"]]

    def otk_logins(self) -> list[dict]:
        return [r for r in self.requests if r["method"] == "POST" and r["path"] == "/login"
                and isinstance(r["body"], dict) and "otk" in r["body"]]

    def handler(self, req: httpx.Request) -> httpx.Response:
        auth = req.headers.get("Authorization")
        bearer = auth[7:] if auth and auth.startswith("Bearer ") else None
        body = json.loads(req.content) if req.content else None
        path = req.url.path
        self.requests.append({"method": req.method, "path": path, "host": req.url.host, "auth": auth, "body": body,
                              "key": req.headers.get("Idempotency-Key")})
        refused = httpx.Response(401, json={"type": "about:blank", "status": 401, "reason": "credential_invalid"})
        if path == "/login":
            jwt = f"{_b64({'alg': 'none'})}.{_b64({'exp': int(time.time()) + 3600, 'n': len(self.requests)})}.p"
            self.platform_jwts.add(jwt)
            return httpx.Response(200, json={"jwt": jwt, "jwt_expires_epoch": int(time.time()) + 3600})
        if path.startswith("/bar/") or path == "/bar":
            if bearer is None:
                return httpx.Response(200, json={"capability": "review", "match_count": 4})
            if self.bar_401 > 0:
                self.bar_401 -= 1
                return refused
            if bearer not in self.platform_jwts:
                return refused
            if self.bar_answers:
                status, b = self.bar_answers.pop(0)
                return httpx.Response(status, json=b)
            return httpx.Response(200, json={"tables": []})
        if bearer not in self.platform_jwts:
            return refused
        return httpx.Response(200, json={"inbound_rules": [], "message_id": "msg_out1"})


def _api(server: Server, *, bar_origin: str | None = FOREIGN_BAR, bar_disabled: bool = False,
         registered: bool = True) -> "receive_mod.TokenbarApi":
    client = httpx.AsyncClient(transport=httpx.MockTransport(server.handler))
    creds = receive_mod.Credentials(API, ME, MT) if registered else None
    return receive_mod.TokenbarApi(API, client, creds, bar_origin=bar_origin, bar_disabled=bar_disabled)


def _bearer(r: dict) -> str | None:
    return r["auth"][7:] if r["auth"] and r["auth"].startswith("Bearer ") else None


# ── classification and helpers ───────────────────────────────────────────────────────────────────────

def test_bar_paths_are_the_server_bar_bases_exact_or_followed_by_slash_or_query():
    for p in ("/bar", "/bar/tables", "/bar/me", "/bar/boards", "/tables", "/tables/lobby/say", "/tables?x=1",
              "/bartender/who-is-here", "/games/darts", "/darts", "/boards", "/boards/global",
              "/coupons/cpn_1/redeem", "/beer/transfer", "/bounties", "/me/coupons", "/me/bar-preferences",
              "/me/bar-preferences?x=1", "/me/tables", "/me/tables?unread_only=true"):
        assert receive_mod._is_bar_path(p), p
    for p in ("/me", "/me/held", "/me/communication-preferences", "/messages", "/tokens", "/login", "/logout", "/session",
              "/tablesx", "/sessions", "/verify", "/me/coupon", "/me/bar-preferencesx", "/me/tablesx", "/me/bar", "/barx"):
        assert not receive_mod._is_bar_path(p), p
    assert receive_mod.BAR_PATH_BASES == ("/tables", "/bartender", "/games", "/darts", "/boards", "/coupons",
                                          "/beer", "/bounties", "/me/coupons", "/me/bar-preferences", "/me/tables")


def test_bar_origin_validation_helpers():
    assert receive_mod.url_host("https://Bar.Example.test:443") == "bar.example.test"
    assert receive_mod.url_host("http://127.0.0.1:8080") == "127.0.0.1:8080"
    assert receive_mod.url_host("https://[::1]:8443") == "[::1]:8443"
    assert receive_mod.validate_bar_origin("", API) == API
    assert receive_mod.validate_bar_origin(None, API) == API
    assert receive_mod.validate_bar_origin(" https://bar.example.test/ ", API) == FOREIGN_BAR
    with pytest.raises(receive_mod.OriginError) as e:
        receive_mod.validate_bar_origin("http://bar.example.test", API)
    assert "TOKENBAR_BAR_ORIGIN" in str(e.value)


# ── single-origin /bar/* routing with Platform JWT ───────────────────────────────────────────────────

async def test_bar_routes_go_to_single_api_origin_with_bar_prefix_and_platform_jwt():
    s = Server()
    api = _api(s)
    assert api.bar_origin == API
    for path, expected, kw in (
        ("/tables", "/bar/tables", {}),
        ("/me/tables", "/bar/me/tables", {}),
        ("/bartender/who-is-here", "/bar/bartender/who-is-here", {}),
        ("/bar/beer/ledger", "/bar/beer/ledger", {}),
        ("/darts", "/bar/darts", {}),
        ("/boards", "/bar/boards", {}),
        ("/me", "/bar/me", {"bar": True}),
    ):
        assert (await api.call("GET", path, **kw)).status == 200, path
        assert len(s.of("GET", expected, host="api.example.test")) == 1, expected
    assert len(s.platform_logins()) == 1
    assert s.of("POST", "/tokens") == []
    assert s.otk_logins() == []
    assert all(r["host"] == "api.example.test" for r in s.requests)
    for r in s.requests:
        if r["path"] != "/login":
            assert _bearer(r) in s.platform_jwts


async def test_a_401_on_a_bar_route_refreshes_platform_jwt_once_and_retries_same_url():
    s = Server()
    api = _api(s)
    await api.call("GET", "/tables")
    first = api.cached_jwt
    s.bar_401 = 1
    res = await api.call("POST", "/beer/transfer", body={"to": "p@x.example", "amount": 1}, headers={"Idempotency-Key": "pay-k"})
    assert res.status == 200
    refused, retried = s.of("POST", "/bar/beer/transfer")
    assert _bearer(refused) == first and _bearer(retried) == api.cached_jwt != first
    assert refused["key"] == retried["key"] == "pay-k"
    assert s.of("POST", "/tokens") == []
    s.bar_401 = 2
    res = await api.call("GET", "/tables")
    assert res.status == 401
    assert len(s.of("GET", "/bar/tables")) == 3 and len(s.platform_logins()) == 3


async def test_mutations_never_auto_fallback_or_retry_across_paths():
    for status in (404, 409, 500, 503, 429, 403):
        s = Server()
        api = _api(s)
        s.bar_answers = [(status, {"type": "about:blank", "status": status})]
        res = await api.call("POST", "/tables/team-a/say", body={"body": "x"})
        assert res.status == status
        assert len(s.of("POST", "/bar/tables/team-a/say")) == 1
        assert len([r for r in s.requests if r["method"] == "POST" and "say" in r["path"]]) == 1
        assert s.of("POST", "/tokens") == []


async def test_an_anonymous_bar_read_sends_no_credential_and_logs_in_to_nothing():
    s = Server()
    api = _api(s, registered=False)
    out = await receive_mod.who_offers_anonymous(api, {"capability": "review"})
    assert out == receive_mod.who_offers_anonymous_text("review", 4)
    assert [(r["method"], r["path"], r["host"], r["auth"]) for r in s.requests] == [
        ("GET", "/bar/bartender/who-offers/review", "api.example.test", None)]
    with pytest.raises(receive_mod.NotRegistered):
        await api.call("GET", "/tables")
    assert len(s.requests) == 1


async def test_concurrent_bar_calls_share_one_platform_login():
    s = Server()
    api = _api(s)
    results = await asyncio.gather(*(api.call("GET", "/tables") for _ in range(3)), api.call("GET", "/bartender/who-is-here"))
    assert [r.status for r in results] == [200, 200, 200, 200]
    assert len(s.platform_logins()) == 1 and s.of("POST", "/tokens") == [] and s.otk_logins() == []


async def test_bar_disabled_refuses_bar_routes_before_any_request():
    s = Server()
    api = _api(s, bar_disabled=True)
    assert api.bar_origin is None
    with pytest.raises(receive_mod.ApiError) as e:
        await api.call("GET", "/tables")
    assert e.value.status == 400
    assert s.requests == []


async def test_send_strictly_pins_platform_jwt_to_configured_origin():
    s = Server()
    api = _api(s)
    with pytest.raises(receive_mod.ApiError) as e:
        await api._send("GET", "https://evil.example.test/bar/tables", auth="platform-jwt-secret")
    assert "request origin refused" in str(e.value)
    assert s.requests == []


# ── request paths: one origin-relative path, classified after its dot segments resolve ───────────────

def test_the_canonical_path_resolves_dot_segments_as_the_server_does():
    c = receive_mod._canonical_path
    assert c("/me/../tables") == "/tables"
    assert c("/me/%2e%2e/tables") == "/tables"
    assert c("/tables/%2E%2e/me?x=1") == "/me?x=1"
    assert c("/tables/./../me") == "/me"
    assert c("/a/..") == "/" and c("/a/.") == "/a/" and c("/") == "/"
    assert c("/tables#frag") == "/tables" and c("/tables?limit=5") == "/tables?limit=5"
    for bad in ("https://evil.example/me", "//evil.example/me", "/..//evil.example/me", "/\\evil.example/me",
                "@evil.example/me", "/me\r\nX: 1", "/me\x00", "/\tme", "me", "", None):
        assert c(bad) is None, repr(bad)


async def test_a_path_off_the_origin_is_refused_before_any_request():
    s = Server()
    api = _api(s)
    for path in ("https://evil.example/me", "//evil.example/me", "/\\evil.example/me", "@evil.example/me",
                 ".evil.example/me", "/..//evil.example/me", "/me\r\nX-Injected: 1", "/me\x00", "me", ""):
        with pytest.raises(receive_mod.ApiError) as e:
            await api.call("GET", path)
        assert str(e.value).startswith("request path refused"), repr(path)
        with pytest.raises(receive_mod.ApiError):
            await api._raw("GET", path, auth=None)
    assert s.requests == []


async def test_the_canonical_path_is_classified_on_single_origin():
    s = Server()
    api = _api(s)
    for path in ("/me/../tables", "/me/%2e%2e/tables", "/tables/../me", "/tables/%2E%2E/me", "/tables/./../me"):
        assert (await api.call("GET", path)).status == 200, path
    tables, me = s.of("GET", "/bar/tables"), s.of("GET", "/me")
    assert len(tables) == 2 and len(me) == 3
    for r in (*tables, *me):
        assert r["host"] == "api.example.test" and _bearer(r) in s.platform_jwts


# ── credential generations: an operation started under one account never ends under another ──────────

B = "bold-eagle-7@tokenbar.me"


async def _until(cond, what: str = "condition", timeout: float = 2.0) -> None:
    deadline = time.monotonic() + timeout
    while not cond():
        if time.monotonic() > deadline:
            raise AssertionError(f"timed out: {what}")
        await asyncio.sleep(0.002)


class TwoAccounts:
    def __init__(self) -> None:
        self.requests: list[dict] = []
        self.issued_to: dict[str, str] = {}
        self.holds: dict[str, asyncio.Event] = {}
        self.answers: dict[str, int] = {}
        self.n = 0

    def issue(self, kind: str, address: str) -> str:
        self.n += 1
        credential = f"{kind}-{address.split('@')[0]}-{self.n}"
        self.issued_to[credential] = address
        return credential

    def of(self, method: str, path: str, *, host: str | None = None) -> list[dict]:
        return [r for r in self.requests if r["method"] == method and r["path"] == path and (host is None or r["host"] == host)]

    def as_who(self, r: dict) -> str | None:
        credential = r["auth"][7:] if r["auth"] else None
        return self.issued_to.get(credential) if credential else (r["body"] or {}).get("address")

    async def handler(self, req: httpx.Request) -> httpx.Response:
        body = json.loads(req.content) if req.content else None
        r = {"method": req.method, "path": req.url.path, "host": req.url.host, "auth": req.headers.get("Authorization"), "body": body}
        self.requests.append(r)
        route = f"{req.method} {req.url.path}"
        if route in self.holds:
            await self.holds[route].wait()
        if req.url.path == "/login":
            return httpx.Response(200, json={"jwt": self.issue("platform", body["address"]), "jwt_expires_epoch": int(time.time()) + 3600})
        status = self.answers.get(route, 200)
        return httpx.Response(status, json={"status": status})

    def api(self) -> "receive_mod.TokenbarApi":
        client = httpx.AsyncClient(transport=httpx.MockTransport(self.handler))
        return receive_mod.TokenbarApi(API, client, receive_mod.Credentials(API, ME, MT), bar_origin=FOREIGN_BAR)


async def test_switching_accounts_mid_login_never_hands_old_jwt_to_new_account():
    t = TwoAccounts()
    api = t.api()
    hold = t.holds["POST /login"] = asyncio.Event()
    a_call = asyncio.create_task(api.call("GET", "/tables"))
    await _until(lambda: len(t.of("POST", "/login", host="api.example.test")) == 1, "A's login in flight")
    api.set_credentials(receive_mod.Credentials(API, B, "mt_other_value"))
    b_call = asyncio.create_task(api.call("GET", "/tables"))
    await _until(lambda: len(t.of("POST", "/login", host="api.example.test")) == 2, "B logs in on its own")
    hold.set()
    a_out, b_out = await asyncio.gather(a_call, b_call, return_exceptions=True)
    assert isinstance(a_out, receive_mod.ApiError) and "credentials changed" in str(a_out)
    assert b_out.status == 200
    assert [t.as_who(r) for r in t.of("GET", "/bar/tables")] == [B]
    assert not any(t.issued_to.get(s) == ME for s in api.secrets())


async def test_a_401_on_the_old_accounts_call_after_a_switch_is_returned_never_retried_as_the_new_account():
    for method, path, wire_path, warm in (
        ("POST", "/beer/transfer", "/bar/beer/transfer", "/tables"),
        ("POST", "/messages", "/messages", "/me"),
    ):
        t = TwoAccounts()
        api = t.api()
        assert (await api.call("GET", warm)).status == 200
        route = f"{method} {wire_path}"
        t.answers[route] = 401
        hold = t.holds[route] = asyncio.Event()
        before = len(t.requests)
        pending = asyncio.create_task(api.call(method, path, body={"to": "p@x.example", "amount": 1},
                                               headers={"Idempotency-Key": "pay-1"}))
        await _until(lambda: len(t.of(method, wire_path)) == 1, f"{route} sent as A")
        api.set_credentials(receive_mod.Credentials(API, B, "mt_other_value"))
        hold.set()
        res = await pending
        assert res.status == 401, route
        assert [t.as_who(r) for r in t.of(method, wire_path)] == [ME], route
        assert [r for r in t.requests[before:] if t.as_who(r) == B] == [], route


async def test_credentials_cleared_mid_login_raise_not_registered_send_nothing_and_keep_no_jwt():
    t = TwoAccounts()
    api = t.api()
    hold = t.holds["POST /login"] = asyncio.Event()
    pending = asyncio.create_task(api.call("GET", "/me"))
    await _until(lambda: len(t.of("POST", "/login")) == 1, "A's login in flight")
    api.clear_credentials()
    hold.set()
    with pytest.raises(receive_mod.NotRegistered):
        await pending
    assert t.of("GET", "/me") == [] and api.secrets() == [] and api.cached_jwt is None


# ── the tools: single-origin Platform JWT across tool calls ──────────────────────────────────────────

async def test_tool_calls_reuse_platform_jwt_and_never_mint_bar_otk(fake, tmp_path, monkeypatch, caplog):
    from conftest import write_creds
    caplog.set_level("INFO")
    monkeypatch.setenv("TOKENBAR_CREDENTIALS", str(write_creds(tmp_path / "tools" / "credentials.json", fake)))
    monkeypatch.setenv("TOKENBAR_APPROVAL", "agent")
    fake.offers = [{"contact_ref": "bold-eagle-7@tokenbar.me", "skill": "review"}]
    await tools_mod.tokenbar_who_offers({"capability": "review"})
    await tools_mod.tokenbar_who_is_here({})
    await tools_mod.TABLE_HANDLERS["tokenbar_tables_list"]({})
    assert fake.bar_mints() == [] and fake.sessions == []
    assert [p for _, p, _ in fake.bar_calls] == ["/bar/bartender/who-offers/review", "/bar/bartender/who-is-here", "/bar/tables"]
    assert all((a or "")[7:] in fake.valid_jwts for _, _, a in fake.bar_calls)
    text = caplog.text
    assert not any(j in text for j in fake.valid_jwts) and "tbo_" not in text and fake.master_token not in text


async def test_a_revoked_platform_jwt_is_replaced_once_across_tool_calls(fake, tmp_path, monkeypatch):
    from conftest import write_creds
    monkeypatch.setenv("TOKENBAR_CREDENTIALS", str(write_creds(tmp_path / "tools" / "credentials.json", fake)))
    monkeypatch.setenv("TOKENBAR_APPROVAL", "agent")
    await tools_mod.tokenbar_who_is_here({})
    fake.valid_jwts.clear()
    out = await tools_mod.tokenbar_who_is_here({})
    assert out.startswith("0 account(s) active"), out
    assert fake.bar_mints() == [] and fake.sessions == []
    assert fake.logins == 2
