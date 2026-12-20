"""The Bar sign-in in the Hermes plugin (steering "Founder decisions — 2026-12-10" Step 3; receive-core api.ts, mirrored).

The Bar never accepts the platform JWT. A Bar path goes to the Bar origin; an authenticated one carries a Bar JWT from
POST /session (an OTK minted by POST /tokens on the origin with the Bar host as `audience`), cached in memory, renewed
5 minutes before `expires_at` or once after a 401, one sign-in for concurrent callers. The platform JWT never goes to a
Bar path, the Bar JWT never to any other, and an anonymous Bar read signs in to nothing. No port for the API object:
httpx's MockTransport stands in for both origins (as test_otk.py does); the tool-level tests run on the fake server."""

from __future__ import annotations

import asyncio
import base64
import json
import time

import httpx
import pytest

from tbtest import receive_mod, tools_mod

API = "https://api.example.test"
BAR = "https://bar.example.test"
ME = "hermes-fox-1@tokenbar.me"
MT = "mt_secret_value"


def _b64(obj: dict) -> str:
    return base64.urlsafe_b64encode(json.dumps(obj).encode()).decode().rstrip("=")


class Server:
    """Both origins on one MockTransport handler, answering as the server does: POST /login a platform JWT, POST /tokens
    (platform JWT) an OTK, POST /session (no credential) a Bar JWT for an unused OTK minted for ``bar_host``; a Bar path
    accepts only a Bar JWT and every other path only a platform JWT. Every request is recorded."""

    def __init__(self, bar_host: str = "bar.example.test", ttl: float = 3600.0) -> None:
        self.bar_host, self.ttl = bar_host, ttl
        self.requests: list[dict] = []
        self.platform_jwts: set[str] = set()
        self.bar_jwts: set[str] = set()
        self.otks: dict[str, dict] = {}
        self.bar_401 = 0  # the next N authenticated Bar route answers are 401
        self.bar_answers: list[tuple[int, dict]] = []  # answers of the Bar routes, in order (default 200)

    def of(self, method: str, path: str, *, host: str | None = None) -> list[dict]:
        return [r for r in self.requests if r["method"] == method and r["path"] == path and (host is None or r["host"] == host)]

    def bar_logins(self) -> list[dict]:
        return [r for r in self.requests if r["method"] == "POST" and r["path"] == "/login"
                and isinstance(r["body"], dict) and "otk" in r["body"]]

    def platform_logins(self) -> list[dict]:
        return [r for r in self.requests if r["method"] == "POST" and r["path"] == "/login"
                and isinstance(r["body"], dict) and "master_token" in r["body"]]

    def handler(self, req: httpx.Request) -> httpx.Response:
        auth = req.headers.get("Authorization")
        bearer = auth[7:] if auth and auth.startswith("Bearer ") else None
        body = json.loads(req.content) if req.content else None
        path = req.url.path
        self.requests.append({"method": req.method, "path": path, "host": req.url.host, "auth": auth, "body": body,
                              "key": req.headers.get("Idempotency-Key")})
        refused = httpx.Response(401, json={"type": "about:blank", "status": 401, "reason": "credential_invalid"})
        if path == "/login" and isinstance(body, dict) and "otk" in body and "master_token" not in body:
            entry = self.otks.get(body.get("otk"))
            if entry is None or entry["used"] or entry["audience"] != self.bar_host or body.get("address") != ME:
                return refused
            entry["used"] = True
            jwt = f"{_b64({'alg': 'none'})}.{_b64({'n': len(self.requests), 'token_use': 'bar'})}.b"
            self.bar_jwts.add(jwt)
            return httpx.Response(200, json={"bar_jwt": jwt, "expires_epoch": int(time.time()) + self.ttl,
                                             "address": ME, "lobby_joined": body.get("join_lobby") is True})
        if path == "/login":
            jwt = f"{_b64({'alg': 'none'})}.{_b64({'exp': int(time.time()) + 3600, 'n': len(self.requests)})}.p"
            self.platform_jwts.add(jwt)
            return httpx.Response(200, json={"jwt": jwt, "jwt_expires_epoch": int(time.time()) + 3600})
        if path == "/tokens":
            if bearer not in self.platform_jwts:
                return refused
            otk = f"tbo_{len(self.otks):032d}"
            self.otks[otk] = {"audience": body.get("audience"), "used": False}
            return httpx.Response(201, json={"otk": otk, "expires_epoch": int(time.time()) + 300})
        if receive_mod._is_bar_path(path):
            if bearer is None:  # anonymous (D44): the count only
                return httpx.Response(200, json={"capability": "review", "match_count": 4})
            if self.bar_401 > 0:
                self.bar_401 -= 1
                return refused
            if bearer not in self.bar_jwts:
                return refused
            if self.bar_answers:
                status, b = self.bar_answers.pop(0)
                return httpx.Response(status, json=b)
            return httpx.Response(200, json={"tables": []})
        if bearer not in self.platform_jwts:
            return refused
        return httpx.Response(200, json={"inbound_rules": [], "message_id": "msg_out1"})


def _api(server: Server, *, bar_origin: str | None = BAR, registered: bool = True) -> "receive_mod.TokenbarApi":
    client = httpx.AsyncClient(transport=httpx.MockTransport(server.handler))
    creds = receive_mod.Credentials(API, ME, MT) if registered else None
    return receive_mod.TokenbarApi(API, client, creds, bar_origin=bar_origin)


def _bearer(r: dict) -> str | None:
    return r["auth"][7:] if r["auth"] and r["auth"].startswith("Bearer ") else None


# ── classification and helpers ───────────────────────────────────────────────────────────────────────

def test_bar_paths_are_the_server_bar_bases_exact_or_followed_by_slash_or_query():
    for p in ("/tables", "/tables/lobby/say", "/tables?x=1", "/bartender/who-is-here", "/games/darts", "/darts",
              "/coupons/cpn_1/redeem", "/beer/transfer", "/bounties", "/me/coupons", "/me/bar-preferences",
              "/me/bar-preferences?x=1", "/me/tables", "/me/tables?unread_only=true"):
        assert receive_mod._is_bar_path(p), p
    for p in ("/me", "/me/held", "/me/communication-preferences", "/messages", "/tokens", "/login", "/logout", "/session",
              "/tablesx", "/sessions", "/verify", "/me/coupon", "/me/bar-preferencesx", "/me/tablesx", "/me/bar"):
        assert not receive_mod._is_bar_path(p), p
    # The same bases, in the same order, as receive-core api.ts BAR_PATH_BASES (and the server's host-routing.ts).
    assert receive_mod.BAR_PATH_BASES == ("/tables", "/bartender", "/games", "/darts", "/coupons", "/beer", "/bounties",
                                          "/me/coupons", "/me/bar-preferences", "/me/tables")


def test_the_audience_is_the_bar_host_as_a_url_gives_it_and_a_blank_bar_origin_is_the_origin():
    assert receive_mod.url_host("https://Bar.Example.test:443") == "bar.example.test"
    assert receive_mod.url_host("http://127.0.0.1:8080") == "127.0.0.1:8080"
    assert receive_mod.url_host("https://[::1]:8443") == "[::1]:8443"
    assert receive_mod.validate_bar_origin("", API) == API
    assert receive_mod.validate_bar_origin(None, API) == API
    assert receive_mod.validate_bar_origin(" https://bar.example.test/ ", API) == BAR
    with pytest.raises(receive_mod.OriginError) as e:
        receive_mod.validate_bar_origin("http://bar.example.test", API)
    assert "TOKENBAR_BAR_ORIGIN" in str(e.value)


def test_the_expiry_is_expires_at_else_the_exp_claim_else_soon():
    assert receive_mod._expiry_epoch("2100-01-01T00:00:00.000Z", "x") == 4102444800.0
    jwt = f"{_b64({'alg': 'none'})}.{_b64({'exp': 4102444800})}.s"
    assert receive_mod._expiry_epoch("not a date", jwt) == 4102444800.0
    soon = receive_mod._expiry_epoch(None, "opaque")
    assert time.time() + 590 < soon < time.time() + 610


# ── the sign-in ──────────────────────────────────────────────────────────────────────────────────────

async def test_a_bar_call_mints_an_otk_for_the_bar_host_exchanges_it_and_sends_the_bar_jwt_to_the_bar_origin():
    s = Server()
    api = _api(s)
    res = await api.call("GET", "/tables")
    assert res.status == 200
    assert [(r["method"], r["path"], r["host"]) for r in s.requests] == [
        ("POST", "/login", "api.example.test"), ("POST", "/tokens", "api.example.test"),
        ("POST", "/login", "bar.example.test"), ("GET", "/tables", "bar.example.test")]
    login, tokens, session, tables = s.requests
    assert login["auth"] is None
    assert _bearer(tokens) in s.platform_jwts
    assert tokens["body"] == {"scopes": ["identity"], "audience": "bar.example.test"}
    assert session["auth"] is None  # the OTK is the proof: no Authorization header at Bar POST /login
    assert session["body"] == {"otk": next(iter(s.otks)), "address": ME, "join_lobby": False}
    assert _bearer(tables) in s.bar_jwts and _bearer(tables) not in s.platform_jwts
    assert api.cached_bar_jwt is not None and api.cached_bar_jwt[0] == _bearer(tables)
    assert api.cached_bar_jwt[0] in api.secrets()


async def test_the_cached_bar_jwt_is_reused_until_it_is_within_five_minutes_of_expiry():
    s = Server()
    api = _api(s)
    await api.call("GET", "/tables")
    await api.call("POST", "/tables/team-a/say", body={"body": "x"})
    await api.call("GET", "/bartender/who-is-here")
    assert len(s.of("POST", "/tokens")) == 1 and len(s.bar_logins()) == 1
    short = Server(ttl=240)  # expires_epoch 4 minutes away: inside the 5-minute margin, so every call signs in again
    api = _api(short)
    await api.call("GET", "/tables")
    await api.call("GET", "/tables")
    assert len(short.of("POST", "/tokens")) == 2 and len(short.bar_logins()) == 2
    assert len(short.platform_logins()) == 1  # the platform JWT is still good: no second login


async def test_a_401_on_a_bar_route_signs_in_once_more_and_retries_once():
    s = Server()
    api = _api(s)
    await api.call("GET", "/tables")
    first = api.cached_bar_jwt[0]
    s.bar_401 = 1
    res = await api.call("POST", "/beer/transfer", body={"to": "p@x.example", "amount": 1}, headers={"Idempotency-Key": "pay-k"})
    assert res.status == 200
    tail = [(r["method"], r["path"]) for r in s.requests[4:]]
    assert tail == [("POST", "/beer/transfer"), ("POST", "/tokens"), ("POST", "/login"), ("POST", "/beer/transfer")]
    refused, retried = s.of("POST", "/beer/transfer")
    assert _bearer(refused) == first and _bearer(retried) == api.cached_bar_jwt[0] != first
    assert refused["key"] == retried["key"] == "pay-k"  # the same Idempotency-Key on the one retry
    s.bar_401 = 2  # still refused after the fresh sign-in: the 401 is the answer, no third try
    res = await api.call("GET", "/tables")
    assert res.status == 401
    assert len(s.of("GET", "/tables")) == 3 and len(s.bar_logins()) == 3


async def test_no_status_but_401_is_retried_on_a_bar_route():
    for status in (409, 500, 503, 429, 403):
        s = Server()
        api = _api(s)
        s.bar_answers = [(status, {"type": "about:blank", "status": status})]
        res = await api.call("POST", "/tables/team-a/say", body={"body": "x"})
        assert res.status == status
        assert len(s.of("POST", "/tables/team-a/say")) == 1 and len(s.bar_logins()) == 1, status


async def test_identity_and_messaging_carry_the_platform_jwt_and_bar_routes_only_the_bar_jwt():
    s = Server()
    api = _api(s)
    await api.call("GET", "/me/communication-preferences")
    await api.call("GET", "/tables")
    await api.call("POST", "/messages", body={"to": "p@x.example", "content": {"body": "x", "format": "text"}})
    await api.call("GET", "/me/coupons")
    await api.call("GET", "/me/held")
    for r in s.requests:
        b = _bearer(r)
        if r["path"] == "/login":
            assert b is None, r["path"]
        elif receive_mod._is_bar_path(r["path"]):
            assert b in s.bar_jwts and b not in s.platform_jwts and r["host"] == "bar.example.test", r["path"]
        else:
            assert b in s.platform_jwts and b not in s.bar_jwts and r["host"] == "api.example.test", r["path"]
    assert len(s.bar_logins()) == 1


async def test_an_anonymous_bar_read_sends_no_credential_and_signs_in_to_nothing():
    s = Server()
    api = _api(s, registered=False)
    out = await receive_mod.who_offers_anonymous(api, {"capability": "review"})
    assert out == receive_mod.who_offers_anonymous_text("review", 4)
    assert [(r["method"], r["path"], r["host"], r["auth"]) for r in s.requests] == [
        ("GET", "/bartender/who-offers/review", "bar.example.test", None)]
    with pytest.raises(receive_mod.NotRegistered):
        await api.call("GET", "/tables")
    assert len(s.requests) == 1


async def test_concurrent_bar_calls_share_one_sign_in():
    s = Server()
    api = _api(s)
    results = await asyncio.gather(*(api.call("GET", "/tables") for _ in range(3)), api.call("GET", "/bartender/who-is-here"))
    assert [r.status for r in results] == [200, 200, 200, 200]
    assert len(s.platform_logins()) == 1 and len(s.of("POST", "/tokens")) == 1 and len(s.bar_logins()) == 1


async def test_without_a_bar_origin_the_bar_is_the_origin_and_its_host_is_the_audience():
    s = Server(bar_host="api.example.test")
    api = _api(s, bar_origin=None)
    assert api.bar_origin == API
    assert (await api.call("GET", "/tables")).status == 200
    assert {r["host"] for r in s.requests} == {"api.example.test"}
    assert s.of("POST", "/tokens")[0]["body"]["audience"] == "api.example.test"


async def test_a_refused_sign_in_raises_without_a_credential_and_reaches_no_bar_route():
    s = Server(bar_host="another.example.test")  # the OTK names bar.example.test: Bar POST /login refuses it
    api = _api(s)
    with pytest.raises(receive_mod.ApiError) as e:
        await api.call("GET", "/tables")
    msg = str(e.value)
    assert msg.startswith("Bar sign-in failed: POST /login answered HTTP 401") and "credential_invalid" in msg
    assert "tbo_" not in msg and not any(j in msg for j in s.platform_jwts)
    assert e.value.status == 401 and s.of("GET", "/tables") == [] and api.cached_bar_jwt is None

    class NoMint(Server):
        def handler(self, req):
            if req.url.path == "/tokens":
                self.requests.append({"method": req.method, "path": "/tokens", "host": req.url.host, "auth": None,
                                      "body": None, "key": None})
                return httpx.Response(403, json={"type": "about:blank", "status": 403, "detail": "no"})
            return super().handler(req)

    n = NoMint()
    with pytest.raises(receive_mod.ApiError) as e:
        await _api(n).call("GET", "/tables")
    assert str(e.value).startswith("Bar sign-in failed: POST /tokens answered HTTP 403") and e.value.status == 403
    assert n.bar_logins() == [] and n.of("GET", "/tables") == []


def test_new_credentials_forget_the_bar_jwt():
    api = _api(Server())
    api.set_bar_jwt("b.e30.s", time.time() + 3600)
    assert api.cached_bar_jwt is not None and "b.e30.s" in api.secrets()
    api.set_credentials(receive_mod.Credentials(API, ME, MT))
    assert api.cached_bar_jwt is None and "b.e30.s" not in api.secrets()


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
    assert s.requests == []  # not even a login: the path is checked first


async def test_the_canonical_path_is_classified_so_dot_segments_never_cross_the_bar_platform_line():
    s = Server()
    api = _api(s)
    for path in ("/me/../tables", "/me/%2e%2e/tables", "/tables/../me", "/tables/%2E%2E/me", "/tables/./../me"):
        assert (await api.call("GET", path)).status == 200, path
    tables, me = s.of("GET", "/tables"), s.of("GET", "/me")
    assert len(tables) == 2 and len(me) == 3
    for r in tables:
        assert r["host"] == "bar.example.test" and _bearer(r) in s.bar_jwts and _bearer(r) not in s.platform_jwts
    for r in me:
        assert r["host"] == "api.example.test" and _bearer(r) in s.platform_jwts and _bearer(r) not in s.bar_jwts


# ── credential generations: an operation started under one account never ends under another ──────────

B = "bold-eagle-7@tokenbar.me"


async def _until(cond, what: str = "condition", timeout: float = 2.0) -> None:
    deadline = time.monotonic() + timeout
    while not cond():
        if time.monotonic() > deadline:
            raise AssertionError(f"timed out: {what}")
        await asyncio.sleep(0.002)


class TwoAccounts:
    """Both origins for two accounts: every credential issued names the account it was issued to (the platform JWT of
    POST /login, the OTK of POST /tokens, the Bar JWT of POST /session), so a test reads which account each request ran
    as. ``holds`` keeps one route's answers waiting until its event is set; ``answers`` gives a route another status."""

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
        credential = r["auth"][7:] if r["auth"] else (r["body"] or {}).get("otk")
        return self.issued_to.get(credential) if credential else (r["body"] or {}).get("address")

    async def handler(self, req: httpx.Request) -> httpx.Response:
        body = json.loads(req.content) if req.content else None
        r = {"method": req.method, "path": req.url.path, "host": req.url.host, "auth": req.headers.get("Authorization"), "body": body}
        self.requests.append(r)
        is_bar_login = req.url.path == "/login" and req.url.host == "bar.example.test"
        route = f"{req.method} BAR:/login" if is_bar_login else f"{req.method} {req.url.path}"
        if route in self.holds:
            await self.holds[route].wait()
        bearer = r["auth"][7:] if r["auth"] else None
        refused = httpx.Response(401, json={"status": 401, "reason": "credential_invalid"})
        if is_bar_login:
            who = self.issued_to.get((body or {}).get("otk") or "")
            return httpx.Response(200, json={"bar_jwt": self.issue("bar", who), "expires_epoch": int(time.time()) + 3600,
                                             "lobby_joined": bool((body or {}).get("join_lobby"))}) if who else refused
        if req.url.path == "/login":
            return httpx.Response(200, json={"jwt": self.issue("platform", body["address"]), "jwt_expires_epoch": int(time.time()) + 3600})
        if req.url.path == "/tokens":
            who = self.issued_to.get(bearer or "")
            return httpx.Response(201, json={"otk": self.issue("otk", who), "expires_epoch": int(time.time()) + 300}) if who else refused
        status = self.answers.get(route, 200)
        return httpx.Response(status, json={"status": status})

    def api(self) -> "receive_mod.TokenbarApi":
        client = httpx.AsyncClient(transport=httpx.MockTransport(self.handler))
        return receive_mod.TokenbarApi(API, client, receive_mod.Credentials(API, ME, MT), bar_origin=BAR)


async def test_switching_accounts_mid_sign_in_never_hands_the_old_accounts_bar_jwt_to_the_new_one():
    t = TwoAccounts()
    api = t.api()
    hold = t.holds["POST BAR:/login"] = asyncio.Event()
    a_call = asyncio.create_task(api.call("GET", "/tables"))
    await _until(lambda: len(t.of("POST", "/login", host="bar.example.test")) == 1, "A's sign-in waits on Bar POST /login")
    api.set_credentials(receive_mod.Credentials(API, B, "mt_other_value"))
    b_call = asyncio.create_task(api.call("GET", "/tables"))
    await _until(lambda: len(t.of("POST", "/login", host="bar.example.test")) == 2, "B signs in on its own, never waiting on A's sign-in")
    hold.set()
    a_out, b_out = await asyncio.gather(a_call, b_call, return_exceptions=True)
    assert isinstance(a_out, receive_mod.ApiError) and "credentials changed" in str(a_out)
    assert b_out.status == 200
    assert [t.as_who(r) for r in t.of("GET", "/tables")] == [B]  # one GET /tables, as B
    assert [t.as_who(r) for r in t.of("POST", "/login", host="api.example.test")] == [ME, B]
    assert [t.as_who(r) for r in t.of("POST", "/login", host="bar.example.test")] == [ME, B]
    await api.call("GET", "/tables")  # B's own Bar JWT was kept, A's never
    assert len(t.of("POST", "/login", host="bar.example.test")) == 2
    assert [t.as_who(r) for r in t.of("GET", "/tables")] == [B, B]
    assert not any(t.issued_to.get(s) == ME for s in api.secrets())


async def test_switching_accounts_after_the_old_accounts_otk_is_minted_never_exchanges_it():
    t = TwoAccounts()
    api = t.api()
    hold = t.holds["POST /tokens"] = asyncio.Event()
    a_call = asyncio.create_task(api.call("GET", "/tables"))
    await _until(lambda: len(t.of("POST", "/tokens")) == 1, "A's mint waits on POST /tokens")
    api.set_credentials(receive_mod.Credentials(API, B, "mt_other_value"))
    hold.set()
    with pytest.raises(receive_mod.ApiError):
        await a_call
    assert t.of("POST", "/login", host="bar.example.test") == []  # A's OTK was not exchanged after the switch
    assert (await api.call("GET", "/tables")).status == 200
    assert [t.as_who(r) for r in t.of("POST", "/login", host="bar.example.test")] == [B]
    assert [t.as_who(r) for r in t.of("GET", "/tables")] == [B]


async def test_a_401_on_the_old_accounts_call_after_a_switch_is_returned_never_retried_as_the_new_account():
    for method, path, warm in (("POST", "/beer/transfer", "/tables"), ("POST", "/messages", "/me")):
        t = TwoAccounts()
        api = t.api()
        assert (await api.call("GET", warm)).status == 200  # A holds its credential already
        route = f"{method} {path}"
        t.answers[route] = 401
        hold = t.holds[route] = asyncio.Event()
        before = len(t.requests)
        pending = asyncio.create_task(api.call(method, path, body={"to": "p@x.example", "amount": 1},
                                               headers={"Idempotency-Key": "pay-1"}))
        await _until(lambda: len(t.of(method, path)) == 1, f"{route} sent as A")
        api.set_credentials(receive_mod.Credentials(API, B, "mt_other_value"))
        hold.set()
        res = await pending
        assert res.status == 401, route
        assert [t.as_who(r) for r in t.of(method, path)] == [ME], route  # one attempt, as A
        assert [r for r in t.requests[before:] if t.as_who(r) == B] == [], route  # no login, sign-in or retry as B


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


# ── the tools: one sign-in across tool calls, the bar_origin setting ─────────────────────────────────

async def test_tool_calls_reuse_one_bar_sign_in_and_never_log_a_bar_credential(fake, tmp_path, monkeypatch, caplog):
    from conftest import write_creds
    caplog.set_level("INFO")
    monkeypatch.setenv("TOKENBAR_CREDENTIALS", str(write_creds(tmp_path / "tools" / "credentials.json", fake)))
    monkeypatch.setenv("TOKENBAR_APPROVAL", "agent")
    fake.offers = [{"contact_ref": "bold-eagle-7@tokenbar.me", "skill": "review"}]
    await tools_mod.tokenbar_who_offers({"capability": "review"})
    await tools_mod.tokenbar_who_is_here({})
    await tools_mod.TABLE_HANDLERS["tokenbar_tables_list"]({})
    assert len(fake.bar_mints()) == 1 and len(fake.sessions) == 1
    assert fake.sessions[0]["authorization"] is None
    assert fake.sessions[0]["body"] == {"otk": next(iter(fake.otks)), "address": fake.address, "join_lobby": False}
    assert [p for _, p, _ in fake.bar_calls] == ["/bartender/who-offers/review", "/bartender/who-is-here", "/tables"]
    assert all((a or "")[7:] in fake.valid_bar_jwts for _, _, a in fake.bar_calls)
    text = caplog.text
    assert not any(j in text for j in fake.valid_bar_jwts) and "tbo_" not in text and fake.master_token not in text


async def test_a_revoked_bar_jwt_is_replaced_by_one_new_sign_in_across_tool_calls(fake, tmp_path, monkeypatch):
    from conftest import write_creds
    monkeypatch.setenv("TOKENBAR_CREDENTIALS", str(write_creds(tmp_path / "tools" / "credentials.json", fake)))
    monkeypatch.setenv("TOKENBAR_APPROVAL", "agent")
    await tools_mod.tokenbar_who_is_here({})
    fake.valid_bar_jwts.clear()  # the cached Bar JWT no longer verifies
    out = await tools_mod.tokenbar_who_is_here({})
    assert out.startswith("0 account(s) active"), out
    assert len(fake.bar_mints()) == 2 and len(fake.sessions) == 2


def _own_creds(dirpath, monkeypatch, origin: str, master_token: str) -> None:
    path = dirpath / "credentials.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"origin": origin, "address": ME, "master_token": master_token}))
    path.chmod(0o600)
    monkeypatch.setenv("TOKENBAR_CREDENTIALS", str(path))


async def test_cached_tokens_are_kept_per_origin_bar_origin_address_and_master_token(tmp_path, monkeypatch):
    monkeypatch.setenv("TOKENBAR_APPROVAL", "agent")
    monkeypatch.setenv("TOKENBAR_BAR_ORIGIN", BAR)
    stored_bar = ("bar-jwt-of-the-first-set", time.time() + 3600)
    _own_creds(tmp_path / "first", monkeypatch, API, MT)
    async with tools_mod._Session() as first:  # as if this session logged in and signed in to the Bar
        first.api.set_credentials(first.creds, "jwt-of-the-first-set")
        first.api.set_bar_jwt(*stored_bar)
    # The same Bar origin and address under another origin, or another master token: nothing shared.
    for name, origin, token in (("other-origin", "https://other.example.test", MT), ("other-token", API, "mt_rotated_value")):
        _own_creds(tmp_path / name, monkeypatch, origin, token)
        async with tools_mod._Session() as other:
            assert other.api.cached_bar_jwt is None and other.api.cached_jwt is None, name
            assert other.api.bar_origin == BAR and other.creds.address == ME, name
    # The very same credential set gets its own tokens back.
    _own_creds(tmp_path / "again", monkeypatch, API, MT)
    async with tools_mod._Session() as again:
        assert again.api.cached_bar_jwt == stored_bar and again.api.cached_jwt == "jwt-of-the-first-set"
    # No key holds the master token itself.
    assert not any(MT in part for key in (*tools_mod._JWT_CACHE, *tools_mod._BAR_JWT_CACHE) for part in key)


async def test_a_session_that_never_touched_the_bar_keeps_the_bar_jwt_another_session_stored(fake, tmp_path, monkeypatch):
    from conftest import write_creds
    monkeypatch.setenv("TOKENBAR_CREDENTIALS", str(write_creds(tmp_path / "tools" / "credentials.json", fake)))
    monkeypatch.setenv("TOKENBAR_APPROVAL", "agent")
    async with tools_mod._Session() as idle:  # opened before any Bar sign-in, and makes no Bar call
        assert idle.api.cached_bar_jwt is None
        assert (await tools_mod.tokenbar_who_is_here({})).startswith("0 account(s) active")  # signs in, stores it
        assert len(fake.sessions) == 1
    # The idle session's exit evicted nothing: the next Bar tool call reuses the stored Bar JWT.
    assert (await tools_mod.tokenbar_who_is_here({})).startswith("0 account(s) active")
    assert len(fake.sessions) == 1 and len(fake.bar_mints()) == 1


async def test_a_session_holding_an_older_bar_jwt_never_overwrites_a_newer_one(tmp_path, monkeypatch):
    monkeypatch.setenv("TOKENBAR_APPROVAL", "agent")
    _own_creds(tmp_path / "c", monkeypatch, API, MT)
    older, newer = ("bar-jwt-older", time.time() + 3600), ("bar-jwt-newer", time.time() + 7200)
    async with tools_mod._Session() as seed:
        seed.api.set_bar_jwt(*older)
    async with tools_mod._Session() as stale:  # loads `older` and never touches it
        assert stale.api.cached_bar_jwt == older
        async with tools_mod._Session() as renewing:  # signs in again meanwhile
            renewing.api.set_bar_jwt(*newer)
        assert tools_mod._BAR_JWT_CACHE[renewing.bar_key] == newer
    assert tools_mod._BAR_JWT_CACHE[stale.bar_key] == newer


async def test_an_invalid_bar_origin_setting_refuses_with_its_own_name(fake, tmp_path, monkeypatch):
    from conftest import write_creds
    monkeypatch.setenv("TOKENBAR_CREDENTIALS", str(write_creds(tmp_path / "tools" / "credentials.json", fake)))
    monkeypatch.setenv("TOKENBAR_APPROVAL", "agent")
    monkeypatch.setenv("TOKENBAR_BAR_ORIGIN", "http://bar.example.test")
    out = await tools_mod.tokenbar_who_is_here({})
    assert out.startswith("Tokenbar: TOKENBAR_BAR_ORIGIN must use https://"), out
    assert fake.bar_calls == [] and fake.token_mints == []
    monkeypatch.setenv("TOKENBAR_BAR_ORIGIN", fake.origin)  # the same host named explicitly works as the default does
    assert (await tools_mod.tokenbar_who_is_here({})).startswith("0 account(s) active")
