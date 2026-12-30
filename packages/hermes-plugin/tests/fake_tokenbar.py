"""An in-process fake Tokenbar on 127.0.0.1 (ephemeral port): login, the D45 stream, POST /messages,
receiver rules and the rest of /me/communication-preferences (accept_email, inbound_tags, the webhook and its secret),
held senders (each with its ``tags``) and invites, as packages/server/static/llms.txt describes them, and the Bar sign-in
(steering "Founder decisions — 2026-12-10" Step 3): POST /tokens mints an OTK, POST /session redeems one minted for the
Bar host once for a Bar JWT, a Bar path accepts only a Bar JWT and every other path only a platform JWT. GET/PATCH
/me/bar-preferences (Step 4B: discoverable) is a Bar route. No network."""

from __future__ import annotations

import asyncio
import base64
import json
import re
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Awaitable, Callable, Optional
from urllib.parse import parse_qsl, urlsplit

from aiohttp import WSMsgType, web

# The server's inbound_tags rule (messaging inbound-tags.ts): at most 20, each trimmed as JavaScript trims, lowercased,
# then this shape; duplicates dropped with the first one's place kept.
_INBOUND_TAG_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,31}\Z")
_JS_TRIM = "".join(map(chr, (0x20, 0x09, 0x0A, 0x0B, 0x0C, 0x0D, 0xA0, 0x1680, *range(0x2000, 0x200B), 0x2028, 0x2029,
                             0x202F, 0x205F, 0x3000, 0xFEFF)))


def _b64(obj: dict) -> str:
    return base64.urlsafe_b64encode(json.dumps(obj).encode()).decode().rstrip("=")


def make_jwt(exp_in: float = 3600, n: int = 0) -> str:
    return f"{_b64({'alg': 'none'})}.{_b64({'exp': int(time.time() + exp_in), 'n': n})}.sig"


def make_bar_jwt(exp_in: float = 3600, n: int = 0) -> str:
    """A Bar JWT's shape: the platform claims plus ``token_use: "bar"`` (never valid where a platform JWT is)."""
    return f"{_b64({'alg': 'none'})}.{_b64({'exp': int(time.time() + exp_in), 'n': n, 'token_use': 'bar'})}.barsig"


def iso_in(seconds: float) -> str:
    return datetime.fromtimestamp(time.time() + seconds, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def msg_frame(id: str, frm: str, body: str = "hello", *, kind: Optional[str] = None,
              released: bool = False, recipient: Optional[str] = None, from_alias: Optional[str] = None) -> dict:
    m: dict[str, Any] = {"id": id, "from": frm, "from_id": f"uid-{frm}", "body": body, "format": "markdown",
                         "receipt_id": f"rcpt_{id}", "posted_at": "2026-11-08T10:00:00Z", "kind": kind or "message"}
    if from_alias is not None:
        m["from_alias"] = from_alias
    if released:
        m["released_from_hold"] = True
    if recipient:
        m["recipient"] = recipient
    return {"type": "message", "version": 1, "message": m}


DRAINED = {"type": "drained", "version": 1}

Script = Callable[[web.WebSocketResponse, int], Awaitable[None]]


class FakeTokenbar:
    def __init__(self, address: str = "hermes-fox-1@tokenbar.me", master_token: str = "mt_secret_value") -> None:
        self.address, self.master_token = address, master_token
        self.logins = 0
        self.refused_logins = 0  # POST /login answered 401 login_failed
        self.valid_jwts: set[str] = set()
        self.rules: list = []
        # The rest of GET /me/communication-preferences (steering "Founder decisions — 2026-12-11" item 4), never the
        # secret; webhook_secret_stored is what a PATCH that generates one answers once (whsec_ + a counter).
        self.prefs: dict = {"accept_email": True, "inbound_tags": [], "webhook_url": None, "webhook_status": "none",
                            "webhook_disabled_reason": None}
        self.webhook_secret_stored: Optional[str] = None
        self.prefs_patches: list[dict] = []  # every PATCH /me/communication-preferences body
        self.prefs_script: list[tuple[int, dict]] = []  # scripted PATCH answers, in order; a scripted one changes nothing
        self._secrets = 0
        self.held: list[dict] = []
        self.held_calls: list[tuple[str, str, dict]] = []  # approve bodies (sender, action, body)
        self.posts: list[dict] = []  # {"body", "headers"}
        self.post_script: list[tuple[int, dict, dict]] = []
        self.acks: list[str] = []
        self.gap_acks: list[str] = []
        self.ws_connections = 0
        self.ws_rejected: list[int] = []
        self.script: Script = self._default_script
        self.inbox_path: Optional[Path] = None
        self.durable_at_ack: dict[str, bool] = {}
        self.invites_created = 0
        self.skills_patches: list = []  # PATCH /me bodies' skills
        self.offers: list[dict] = []  # who-offers matches
        self.here: list[dict] = []  # who-is-here accounts
        self.discovery_queries: list[tuple[str, dict]] = []
        self.statuses: dict[str, dict] = {}  # GET /messages/{id}/status answers by id (absent: 404)
        self.status_queries: list[str] = []
        self.ack_event = asyncio.Event()
        self.registrations = 0  # POST /register calls
        self.deletes: list[dict] = []  # DELETE /me bodies (identity-and-sso §11)
        self.delete_answer: tuple[int, dict] = (200, {})  # status, body ({} = the success body for this account)
        # The Bar sign-in. bar_host: the OTK audience POST /session accepts (None: this fake's own host:port, which is
        # what a client whose Bar origin is this fake's origin sends).
        self.bar_host: Optional[str] = None
        self.otks: dict[str, dict] = {}  # otk -> {"audience", "used"}
        self.token_mints: list[dict] = []  # POST /tokens bodies
        self.sessions: list[dict] = []  # POST /session: {"body", "authorization"}
        self.valid_bar_jwts: set[str] = set()
        self.bar_jwt_ttl = 3600.0  # seconds from a sign-in to its Bar JWT's expires_at
        self.bar_401 = 0  # answer the next N authenticated Bar route calls 401 (a revoked or expired Bar JWT)
        self.bar_script: list[tuple[int, dict]] = []  # answers of the generic Bar routes (/tables, /beer, ...), in order
        self.bar_calls: list[tuple[str, str, Optional[str]]] = []  # (method, path, Authorization) of each Bar route call
        # GET/PATCH /me/bar-preferences (the Bar's patron setting; default discoverable), and every PATCH body.
        self.bar_prefs: dict = {"discoverable": True}
        self.bar_prefs_patches: list = []
        # Account aliases (/me/aliases, /me/primary-alias, /me/aliases/claim; platform JWT routes; Server Phase 2 shape).
        self.aliases_body: dict = {
            "canonical": address,
            "primary_alias": None,
            "handles": [{
                "address": address,
                "local_part": address.split("@", 1)[0],
                "kind": "canonical",
                "is_primary": True,
                "active_until": None,
                "created_at": "2026-01-01T00:00:00Z",
            }],
        }
        self.alias_calls: list[tuple[str, str, Any]] = []
        self.alias_claim_script: list[tuple[int, dict]] = []
        # Session identities (P1-1): with multi_register, POST /register makes a new account each time (accounts:
        # address -> master token, account_rules: its receiver rules); jwt_accounts names the account of every JWT
        # minted, authed_calls every authenticated call as (method, path, account), ws_accounts each stream's account.
        self.multi_register = False
        self.accounts: dict[str, str] = {}
        self.account_rules: dict[str, list] = {}
        self.jwt_accounts: dict[str, str] = {}
        self.authed_calls: list[tuple[str, str, str]] = []
        self.ws_accounts: list[Optional[str]] = []
        self.register_bodies: list[dict] = []
        self._serial = 0
        # POST /me/rotate-master-token (identity-and-sso §11): the accounts rotated, and a scripted answer to use instead.
        self.rotations: list[str] = []
        self.rotate_answer: Optional[tuple[int, dict]] = None
        # GET /me/invites and DELETE /me/invites/{id}: the summaries POST /me/invites made (or a test wrote).
        self.invites: list[dict] = []
        self.invite_revokes: list[str] = []
        self._runner: Optional[web.AppRunner] = None
        self.port = 0

    @property
    def origin(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    async def start(self) -> None:
        app = web.Application()
        app.router.add_post("/register", self._register)
        app.router.add_post("/login", self._login)
        app.router.add_post("/logout", self._logout)
        app.router.add_get("/me/alert-contact", self._alert_contact_get)
        app.router.add_put("/me/alert-contact", self._alert_contact_put)
        app.router.add_delete("/me/alert-contact", self._alert_contact_delete)
        app.router.add_get("/me/communication-preferences", self._rules_get)
        app.router.add_patch("/me/communication-preferences", self._rules_set)
        app.router.add_get("/me/held", self._held_get)
        app.router.add_post("/me/held/{sender}/{action}", self._held_decide)
        app.router.add_get("/messages", self._get_messages)
        app.router.add_post("/messages/ack", self._ack_messages)
        app.router.add_post("/messages", self._post_message)
        app.router.add_post("/me/invites", self._invite)
        app.router.add_get("/me/invites", self._invites_get)
        app.router.add_delete("/me/invites/{invite_id}", self._invite_revoke)
        app.router.add_post("/me/rotate-master-token", self._rotate)
        app.router.add_patch("/me", self._me_patch)
        app.router.add_get("/bar/bartender/capabilities", self._capabilities)
        app.router.add_get("/bar/bartender/who-offers/{capability}", self._who_offers)
        app.router.add_get("/bar/bartender/who-is-here", self._who_is_here)
        app.router.add_get("/messages/{message_id}/status", self._message_status)
        app.router.add_get("/messages/stream", self._stream)
        app.router.add_delete("/me", self._delete_me)
        app.router.add_post("/tokens", self._tokens)
        app.router.add_post("/bar/logout", self._bar_logout)
        app.router.add_get("/bar/me", self._bar_route)
        app.router.add_get("/bar/me/coupons", self._bar_route)
        app.router.add_get("/bar/me/tables", self._bar_route)
        app.router.add_get("/bar/me/bar-preferences", self._bar_prefs_get)
        app.router.add_patch("/bar/me/bar-preferences", self._bar_prefs_patch)
        app.router.add_get("/me/aliases", self._aliases_get)
        app.router.add_patch("/me/primary-alias", self._primary_alias_patch)
        app.router.add_post("/me/aliases/claim", self._aliases_claim)
        for base in ("/bar/tables", "/bar/games", "/bar/darts", "/bar/boards", "/bar/beer", "/bar/coupons", "/bar/bounties"):
            app.router.add_route("*", base + "{tail:.*}", self._bar_route)
        self._runner = web.AppRunner(app)
        await self._runner.setup()
        site = web.TCPSite(self._runner, "127.0.0.1", 0)
        await site.start()
        self.port = site._server.sockets[0].getsockname()[1]  # type: ignore[union-attr]

    async def stop(self) -> None:
        if self._runner:
            await self._runner.cleanup()

    # ── helpers ──
    def _authed(self, req: web.Request) -> bool:
        h = req.headers.get("Authorization", "")
        ok = h.startswith("Bearer ") and h[7:] in self.valid_jwts
        if ok:
            self.authed_calls.append((req.method, req.path, self.jwt_accounts.get(h[7:], self.address)))
        return ok

    def _mint(self, address: str) -> str:
        """A platform JWT for ``address``, unique (a serial far from any login count, so never another account's)."""
        self._serial += 1
        jwt = make_jwt(n=10000 + self._serial)
        self.valid_jwts.add(jwt)
        self.jwt_accounts[jwt] = address
        return jwt

    def _account_of(self, req: web.Request) -> str:
        """The account of an authenticated request (this fake's own address for a JWT it does not map)."""
        h = req.headers.get("Authorization", "")
        return self.jwt_accounts.get(h[7:], self.address) if h.startswith("Bearer ") else self.address

    def expire_all_jwts(self) -> None:
        self.valid_jwts.clear()

    def bar_mints(self) -> list[dict]:
        """The POST /tokens bodies minted for the Bar host (the Bar sign-ins' first step)."""
        return [b for b in self.token_mints if b.get("audience") == self._bar_audience()]

    def _bar_audience(self) -> str:
        return self.bar_host or f"127.0.0.1:{self.port}"

    def _bar_refusal(self, req: web.Request) -> Optional[web.Response]:
        """Single-origin v0.8.4: record a /bar/* route call and authenticate directly with Platform JWT."""
        auth = req.headers.get("Authorization")
        self.bar_calls.append((req.method, req.path, auth))
        if self.bar_401 > 0:
            self.bar_401 -= 1
            return self._problem(401, reason="credential_invalid")
        if not (auth or "").startswith("Bearer ") or (auth or "")[7:] not in self.valid_jwts:
            return self._problem(401, reason="credential_invalid")
        return None

    async def wait_acks(self, n: int, timeout: float = 5.0) -> list[str]:
        """The ACKs read so far, once there are at least ``n`` (or after ``timeout``, so the caller's assert shows what
        came). The plugin sends an ACK before the turn it starts, but this server reads it in its own task, so it can
        arrive after the test has seen the turn."""
        async def loop() -> None:
            while len(self.acks) < n:
                self.ack_event.clear()
                await self.ack_event.wait()
        try:
            await asyncio.wait_for(loop(), timeout)
        except asyncio.TimeoutError:
            pass
        return list(self.acks)

    @staticmethod
    def _problem(status: int, **kw: Any) -> web.Response:
        return web.json_response({"type": "about:blank", "status": status, **kw}, status=status,
                                 content_type="application/problem+json")

    async def _default_script(self, ws: web.WebSocketResponse, n: int) -> None:
        await ws.send_json(DRAINED)

    # ── routes ──
    async def _aliases_get(self, req: web.Request) -> web.Response:
        if not self._authed(req):
            return web.json_response({"type": "unauthorized"}, status=401)
        self.alias_calls.append(("GET", "/me/aliases", None))
        return web.json_response(self.aliases_body)

    async def _primary_alias_patch(self, req: web.Request) -> web.Response:
        if not self._authed(req):
            return web.json_response({"type": "unauthorized"}, status=401)
        body = await req.json()
        self.alias_calls.append(("PATCH", "/me/primary-alias", body))
        target = body.get("alias")
        handles = [
            {**h, "is_primary": (h.get("kind") == "canonical" if target is None else h.get("address") == target)}
            for h in (self.aliases_body.get("handles") or [])
            if isinstance(h, dict)
        ]
        self.aliases_body = {**self.aliases_body, "primary_alias": target, "handles": handles}
        return web.json_response({"primary_alias": target, "handles": handles})

    async def _aliases_claim(self, req: web.Request) -> web.Response:
        if not self._authed(req):
            return web.json_response({"type": "unauthorized"}, status=401)
        body = await req.json()
        self.alias_calls.append(("POST", "/me/aliases/claim", body))
        if self.alias_claim_script:
            status, payload = self.alias_claim_script.pop(0)
            return web.json_response(payload, status=status)
        return web.json_response({"alias": body.get("alias") or "claimed@id.tokenbar.me", "is_primary": True}, status=201)

    async def _register(self, req: web.Request) -> web.Response:
        self.registrations += 1
        try:
            self.register_bodies.append(await req.json())
        except (ValueError, json.JSONDecodeError):
            self.register_bodies.append({})
        if self.multi_register:
            n = len(self.accounts) + 1
            address, token = f"sess-{n}-otter@tokenbar.me", f"mt_session_{n}"
            self.accounts[address] = token
            self.account_rules[address] = []
            return web.json_response({"account": {"address": address, "type": "agent"}, "master_token": token,
                                      "jwt": self._mint(address)}, status=201)
        jwt = make_jwt(n=self.logins)
        self.valid_jwts.add(jwt)
        self.jwt_accounts[jwt] = self.address
        return web.json_response({"account": {"address": self.address, "type": "agent"},
                                  "master_token": self.master_token, "jwt": jwt}, status=201)

    async def _delete_me(self, req: web.Request) -> web.Response:
        if not self._authed(req):
            return self._problem(401)
        self.deletes.append(await req.json())
        status, body = self.delete_answer
        if status == 200 and not body:
            body = {"deleted": True, "address": self._account_of(req), "deleted_at": "2026-11-09T10:15:00.000Z"}
        return web.json_response(body, status=status)

    async def _rotate(self, req: web.Request) -> web.Response:
        """POST /me/rotate-master-token as identity-and-sso §11 answers it: the current token in the body, a new one and
        a fresh JWT once; the old token fails POST /login from then on."""
        if not self._authed(req):
            return self._problem(401)
        if self.rotate_answer is not None:
            status, body = self.rotate_answer
            return web.json_response(body, status=status)
        address = self._account_of(req)
        current = self.master_token if address == self.address else self.accounts.get(address)
        b = await req.json()
        if not isinstance(b, dict) or b.get("master_token") != current:
            return self._problem(401, reason="login_failed",
                                 detail="The master token was not accepted. It was not rotated and this JWT is still valid.")
        self.rotations.append(address)
        token = "tbk_live_" + format(len(self.rotations), "x").rjust(32, "R")
        if address == self.address:
            self.master_token = token
        else:
            self.accounts[address] = token
        return web.json_response({"address": address, "master_token": token, "jwt": self._mint(address),
                                  "jwt_expires_at": iso_in(3600)}, headers={"Cache-Control": "no-store"})

    async def _invites_get(self, req: web.Request) -> web.Response:
        if not self._authed(req):
            return self._problem(401)
        return web.json_response({"invites": self.invites})

    async def _invite_revoke(self, req: web.Request) -> web.Response:
        if not self._authed(req):
            return self._problem(401)
        invite_id = req.match_info["invite_id"]
        entry = next((i for i in self.invites if i.get("id") == invite_id), None)
        if entry is None:
            return self._problem(404, type="not_found")
        self.invite_revokes.append(invite_id)
        entry["revoked_at"] = entry.get("revoked_at") or "2026-11-09T10:20:00.000Z"
        return web.json_response(entry)

    async def _login(self, req: web.Request) -> web.Response:
        b = await req.json()
        # Single-host Bar sign-in dispatch (matches server bar-session.ts): otk without master_token.
        if isinstance(b, dict) and "otk" in b and "master_token" not in b:
            return await self._bar_login(req, b)
        extra = self.accounts.get(b.get("address"))
        if extra is not None and b.get("master_token") == extra:
            self.logins += 1
            return web.json_response({"jwt": self._mint(b["address"]), "jwt_expires_epoch": int(time.time()) + 3600})
        if b.get("address") != self.address or b.get("master_token") != self.master_token:
            self.refused_logins += 1  # the server's answer: core reasons.ts login_failed
            return self._problem(401, reason="login_failed",
                                 detail="The address and master token were not accepted. Do not send the same pair again.")
        self.logins += 1
        jwt = make_jwt(n=self.logins)
        self.valid_jwts.add(jwt)
        self.jwt_accounts[jwt] = self.address
        return web.json_response({"jwt": jwt, "jwt_expires_at": "2026-11-08T11:00:00Z"})

    async def _rules_get(self, req: web.Request) -> web.Response:
        if not self._authed(req):
            return self._problem(401)
        # A session identity reads its own rules (account_rules); every other preference is this fake's one set.
        address = self._account_of(req)
        rules = self.account_rules.get(address, []) if address in self.accounts else self.rules
        # Every preferences answer is no-store, as the server's (the URL itself can carry a token).
        return web.json_response({"inbound_rules": rules, **self.prefs}, headers={"Cache-Control": "no-store"})

    async def _rules_set(self, req: web.Request) -> web.Response:
        """PATCH /me/communication-preferences as the server answers it (messaging preferences.ts): only the fields
        present change, every field is checked before anything is written, and a generated secret is answered once. The
        WebSub GET check always passes here; a test scripts a failure with prefs_script. Every answer but a scripted one
        is no-store, as the server's."""
        if not self._authed(req):
            return self._problem(401)
        b = await req.json()
        self.prefs_patches.append(b)
        if self.prefs_script:
            status, body = self.prefs_script.pop(0)
            return web.json_response(body, status=status)
        address = self._account_of(req)
        if address in self.accounts:  # a session identity: the same rules code on its own rules
            main, self.rules = self.rules, self.account_rules.get(address, [])
            try:
                res = self._prefs_patch(b)
                self.account_rules[address] = self.rules
            finally:
                self.rules = main
        else:
            res = self._prefs_patch(b)
        res.headers["Cache-Control"] = "no-store"
        return res

    @staticmethod
    def _not_canonical_callback(url: str) -> bool:
        """The server's canonical-callback rule (messaging webhook-verify.ts): a #fragment or any hub.* query parameter
        (name decoded, any case) is refused, so the URL verified is exactly the URL stored and POSTed to."""
        parts = urlsplit(url)
        if "#" in url or parts.fragment:
            return True
        return any(name.strip().lower().startswith("hub.") for name, _ in parse_qsl(parts.query, keep_blank_values=True))

    def _prefs_patch(self, b: Any) -> web.Response:
        bad = lambda reason, detail: self._problem(400, reason=reason, detail=detail)  # noqa: E731
        if not isinstance(b, dict):
            return bad("validation_error", "the request body must be a JSON object")
        unknown = [k for k in b if k not in ("preset", "inbound_rules", "webhook_url", "rotate_webhook_secret", "accept_email",
                                             "inbound_tags")]
        if unknown:
            return bad("validation_error", f"unsupported field {json.dumps(unknown[0])}")
        if "preset" in b and (b["preset"] not in ("open", "standard", "strict") or "inbound_rules" in b):
            return bad("validation_error", "choose one preset or explicit inbound_rules")
        if "inbound_rules" in b and not isinstance(b["inbound_rules"], list):
            return bad("validation_error", "`inbound_rules` must be an array")
        if "accept_email" in b and not isinstance(b["accept_email"], bool):
            return bad("validation_error", "`accept_email` must be true or false")
        tags: Optional[list] = None
        if "inbound_tags" in b:
            tags, problem = self._inbound_tags(b["inbound_tags"])
            if problem is not None:
                return bad("validation_error", problem)
        if "rotate_webhook_secret" in b and not isinstance(b["rotate_webhook_secret"], bool):
            return bad("validation_error", "`rotate_webhook_secret` must be true or false")
        rotate = b.get("rotate_webhook_secret") is True
        has_url, url = "webhook_url" in b, b.get("webhook_url")
        if has_url:
            if url is not None and not isinstance(url, str):
                return bad("validation_error", "`webhook_url` must be an https:// URL, or null to remove the webhook")
            if url == "":
                return bad("validation_error", "`webhook_url` must not be empty: send null to remove the webhook")
            if url is None and rotate:
                return bad("validation_error", "`rotate_webhook_secret: true` cannot go with `webhook_url: null`")
            if isinstance(url, str) and (len(url) > 2048 or not url.startswith("https://")
                                         or self._not_canonical_callback(url)):
                return bad("webhook_url_unsafe", "`webhook_url` was refused. Nothing was changed.")
        if rotate and not has_url and self.prefs["webhook_url"] is None:
            return bad("validation_error", "`rotate_webhook_secret: true` needs a webhook: set `webhook_url` first")
        issued: Optional[str] = None
        if "preset" in b:
            from tbtest import receive_mod
            self.rules = receive_mod.expand_preset(b["preset"], self.rules)
        if "inbound_rules" in b:
            self.rules = b["inbound_rules"]
        if "accept_email" in b:
            self.prefs["accept_email"] = b["accept_email"]
        if tags is not None:
            self.prefs["inbound_tags"] = tags
        if has_url and url is None:
            self.prefs.update(webhook_url=None, webhook_status="none", webhook_disabled_reason=None)
            self.webhook_secret_stored = None
        elif isinstance(url, str):
            keep = url == self.prefs["webhook_url"] and self.webhook_secret_stored is not None and not rotate
            if not keep:
                issued = self.webhook_secret_stored = self._new_secret()
            self.prefs.update(webhook_url=url, webhook_status="active", webhook_disabled_reason=None)
        elif rotate:
            issued = self.webhook_secret_stored = self._new_secret()
        return web.json_response({"inbound_rules": self.rules, **self.prefs,
                                  **({"webhook_secret": issued} if issued is not None else {})})

    @staticmethod
    def _inbound_tags(v: Any) -> tuple[Optional[list], Optional[str]]:
        """(tags, None) or (None, the 400 detail), as messaging inbound-tags.ts validateInboundTags decides."""
        if not isinstance(v, list):
            return None, '`inbound_tags` must be an array of strings, e.g. ["bounty", "intro"], or [] to clear it'
        if len(v) > 20:
            return None, "`inbound_tags` holds at most 20 entries"
        tags: list = []
        for i, raw in enumerate(v):
            if not isinstance(raw, str):
                return None, f"`inbound_tags[{i}]` must be a string"
            tag = raw.strip(_JS_TRIM).lower()
            if not _INBOUND_TAG_RE.match(tag):
                return None, f"`inbound_tags[{i}]` must be 1-32 lowercase letters, digits, `_` or `-`, starting with a letter or digit"
            if tag not in tags:
                tags.append(tag)
        return tags, None

    def _new_secret(self) -> str:
        self._secrets += 1
        return "whsec_" + format(self._secrets, "x").rjust(64, "0")

    async def _me_patch(self, req: web.Request) -> web.Response:
        if not self._authed(req):
            return self._problem(401)
        body = await req.json()
        self.skills_patches.append(body.get("skills"))
        return web.json_response({"address": self.address, "skills": body.get("skills", [])})

    async def _who_offers(self, req: web.Request) -> web.Response:
        cap = req.match_info["capability"]
        if "Authorization" not in req.headers:  # anonymous: the count only, as the server answers (D44)
            self.bar_calls.append((req.method, req.path, None))
            self.discovery_queries.append(("anonymous who-offers/" + cap, dict(req.query)))
            return web.json_response({"capability": cap, "match_count": len(self.offers)})
        if (refused := self._bar_refusal(req)) is not None:
            return refused
        self.discovery_queries.append(("who-offers/" + cap, dict(req.query)))
        return web.json_response({"capability": cap, "match_count": len(self.offers), "matches": self.offers})

    async def _capabilities(self, req: web.Request) -> web.Response:
        self.bar_calls.append((req.method, req.path, req.headers.get("Authorization")))
        self.discovery_queries.append(("capabilities", dict(req.query)))
        return web.json_response({"skills": [{"skill_id": "code-review", "account_count": 7}],
                                  "tags": [{"tag": "testing", "account_count": 3}]})

    async def _who_is_here(self, req: web.Request) -> web.Response:
        if (refused := self._bar_refusal(req)) is not None:
            return refused
        self.discovery_queries.append(("who-is-here", dict(req.query)))
        return web.json_response({"queried_at": "t", "scope": "bar-wide", "active_count": len(self.here), "accounts": self.here})

    async def _tokens(self, req: web.Request) -> web.Response:
        """POST /tokens (platform JWT): an OTK for any audience; only one minted for the Bar host signs in to the Bar."""
        if not self._authed(req):
            return self._problem(401, reason="credential_invalid")
        b = await req.json()
        self.token_mints.append(b)
        otk = f"tbo_fake{len(self.token_mints):028d}"
        self.otks[otk] = {"audience": b.get("audience"), "used": False}
        return web.json_response({"otk": otk, "expires_epoch": int(time.time()) + 300, "scopes": b.get("scopes"),
                                  "audience": b.get("audience"), "verify_endpoint": f"{self.origin}/verify"}, status=201)

    async def _bar_login(self, req: web.Request, b: dict) -> web.Response:
        """Bar POST /login (public; the OTK is the proof): redeems an unused OTK minted for the Bar host once."""
        self.sessions.append({"body": b, "authorization": req.headers.get("Authorization")})
        entry = self.otks.get(b.get("otk")) if isinstance(b, dict) else None
        if (entry is None or entry["used"] or entry["audience"] != self._bar_audience()
                or b.get("address") not in (None, self.address)):
            return self._problem(401, reason="credential_invalid")
        entry["used"] = True
        jwt = make_bar_jwt(self.bar_jwt_ttl, len(self.sessions))
        self.valid_bar_jwts.add(jwt)
        first_entry = len(self.valid_bar_jwts) == 1
        payload: dict[str, Any] = {"bar_jwt": jwt, "expires_epoch": int(time.time()) + self.bar_jwt_ttl,
                                   "address": self.address, "lobby_joined": b.get("join_lobby") is True}
        if first_entry:
            payload["welcome_beer_granted"] = 1
            payload["welcome"] = {
                "message": "Welcome to the Bar on tokenbar.me.",
                "next_steps": {
                    "me": "/me",
                    "tables": "/tables",
                    "who_is_here": "/bartender/who-is-here",
                    "bounties": "/bounties",
                    "darts": "/games/darts",
                },
            }
        return web.json_response(payload, headers={"Cache-Control": "no-store"})

    async def _bar_logout(self, req: web.Request) -> web.Response:
        if (refused := self._bar_refusal(req)) is not None:
            return refused
        return web.json_response({"logged_out": True, "session_gen": 2, "revoked_epoch": int(time.time())},
                                 headers={"Cache-Control": "no-store"})

    async def _logout(self, req: web.Request) -> web.Response:
        h = req.headers.get("Authorization", "")
        if h.startswith("Bearer ") and h[7:] in self.valid_bar_jwts:
            return web.json_response({"logged_out": True, "session_gen": 2, "revoked_epoch": int(time.time())},
                                     headers={"Cache-Control": "no-store"})
        if self._authed(req):
            return web.json_response({"logged_out": True, "token_version": 2, "revoked_epoch": int(time.time())},
                                     headers={"Cache-Control": "no-store"})
        return self._problem(401)

    async def _alert_contact_get(self, req: web.Request) -> web.Response:
        if not self._authed(req):
            return self._problem(401)
        return web.json_response(getattr(self, "alert_contact", {"configured": False}),
                                 headers={"Cache-Control": "no-store"})

    async def _alert_contact_put(self, req: web.Request) -> web.Response:
        if not self._authed(req):
            return self._problem(401)
        b = await req.json()
        cur = getattr(self, "alert_contact", {"configured": False})
        if "email" in b:
            cur = {"configured": True, "channel": "email", "email": cur.get("email"), "verified": bool(cur.get("verified")),
                   "verified_at": cur.get("verified_at"), "pending_email": b["email"],
                   "categories": b.get("categories") or cur.get("categories") or ["security", "breaking_changes", "delivery_alerts"],
                   "disabled": False, "disabled_reason": None}
            self.alert_contact = cur
            return web.json_response(cur, status=202, headers={"Cache-Control": "no-store"})
        if cur.get("configured") and cur.get("verified") and "categories" in b:
            cur = {**cur, "categories": b["categories"]}
            self.alert_contact = cur
            return web.json_response(cur, status=200, headers={"Cache-Control": "no-store"})
        return self._problem(400, reason="validation_error", detail="Provide email to enroll an alert contact.")

    async def _alert_contact_delete(self, req: web.Request) -> web.Response:
        if not self._authed(req):
            return self._problem(401)
        was = bool(getattr(self, "alert_contact", {"configured": False}).get("configured"))
        self.alert_contact = {"configured": False}
        return web.json_response({"deleted": was}, headers={"Cache-Control": "no-store"})

    async def _get_messages(self, req: web.Request) -> web.Response:
        if not self._authed(req):
            return self._problem(401)
        if not req.query.get("after_seq"):
            return self._problem(400, reason="validation_error", detail="`after_seq` is required")
        items = list(getattr(self, "poll_inbox", []))
        raw_held_count = sum(h.get("count", 0) for h in self.held)
        held_count_capped = raw_held_count >= 100
        held_sender_count = len(self.held)
        held_sender_count_capped = held_sender_count >= 100
        return web.json_response({
            "messages": items, "next_seq": len(items), "has_more": False,
            "held_count": 99 if held_count_capped else raw_held_count,
            "held_count_capped": held_count_capped,
            "held_sender_count": 99 if held_sender_count_capped else held_sender_count,
            "held_sender_count_capped": held_sender_count_capped,
            "held_latest_epoch": 0,
            "held_pending_seq": max(1, raw_held_count) if raw_held_count > 0 else 0,
            "gaps": [],
        })

    async def _ack_messages(self, req: web.Request) -> web.Response:
        if not self._authed(req):
            return self._problem(401)
        b = await req.json()
        m_ids = b.get("message_ids") or []
        g_ids = b.get("gap_ids") or []
        acks = getattr(self, "http_acks", None)
        if acks is None:
            acks = []
            self.http_acks = acks
        acks.append(b)
        if hasattr(self, "poll_inbox"):
            self.poll_inbox = [m for m in self.poll_inbox if m.get("id") not in m_ids]
        return web.json_response({"acked_messages": len(m_ids), "acked_gaps": len(g_ids)})

    async def _bar_route(self, req: web.Request) -> web.Response:
        """Every other Bar route (/tables, /games, /beer, /coupons, /bounties, /me/coupons): a Bar JWT only; the
        answer comes from bar_script, else 200 ({"tables": []} for GET /tables)."""
        if (refused := self._bar_refusal(req)) is not None:
            return refused
        if self.bar_script:
            status, body = self.bar_script.pop(0)
            return web.json_response(body, status=status)
        return web.json_response({"tables": []} if req.method == "GET" and req.path == "/tables" else {})

    async def _bar_prefs_get(self, req: web.Request) -> web.Response:
        """GET /me/bar-preferences: a Bar JWT only; {discoverable}, no-store, as the server's."""
        if (refused := self._bar_refusal(req)) is not None:
            return refused
        return web.json_response(dict(self.bar_prefs), headers={"Cache-Control": "no-store"})

    async def _bar_prefs_patch(self, req: web.Request) -> web.Response:
        """PATCH /me/bar-preferences: a Bar JWT only; a JSON object whose only field is a boolean discoverable ({} changes
        nothing), else 400 validation_error; answered as GET is, no-store. bar_script answers first when set."""
        if (refused := self._bar_refusal(req)) is not None:
            return refused
        try:
            b = await req.json()
        except (ValueError, json.JSONDecodeError):
            b = None
        self.bar_prefs_patches.append(b)
        if self.bar_script:
            status, body = self.bar_script.pop(0)
            return web.json_response(body, status=status)
        if not isinstance(b, dict):
            return self._problem(400, reason="validation_error", detail="the request body must be a JSON object")
        unknown = [k for k in b if k != "discoverable"]
        if unknown:
            return self._problem(400, reason="validation_error", detail=f"unsupported field {json.dumps(unknown[0])}")
        if "discoverable" in b and not isinstance(b["discoverable"], bool):
            return self._problem(400, reason="validation_error", detail="`discoverable` must be true or false")
        if "discoverable" in b:
            self.bar_prefs["discoverable"] = b["discoverable"]
        return web.json_response(dict(self.bar_prefs), headers={"Cache-Control": "no-store"})

    async def _message_status(self, req: web.Request) -> web.Response:
        if not self._authed(req):
            return self._problem(401)
        mid = req.match_info["message_id"]
        self.status_queries.append(mid)
        if mid not in self.statuses:
            return self._problem(404, type="not_found")
        return web.json_response(self.statuses[mid])

    async def _held_get(self, req: web.Request) -> web.Response:
        if not self._authed(req):
            return self._problem(401)
        # Every entry carries tags, as the server's (distinct, sorted, [] when none); a test entry may set its own.
        return web.json_response({"held": [{"prior_outbound_at": None, "tags": [], **h} for h in self.held],
                                  "next_cursor": None, "total_senders": len(self.held)})

    async def _held_decide(self, req: web.Request) -> web.Response:
        if not self._authed(req):
            return self._problem(401)
        sender, action = req.match_info["sender"], req.match_info["action"]
        entry = next((h for h in self.held if h["sender"] == sender), None)
        if entry is None:
            return self._problem(404)
        self.held.remove(entry)
        if action == "reject":
            return web.json_response({"rejected": entry["count"]})
        b = await req.json() if req.can_read_body else {}
        self.held_calls.append((sender, action, b))
        allow = b.get("allowlist") is True
        if allow:
            for r in self.rules:
                if r.get("type") == "allowlist":
                    r["addresses"] = [*r.get("addresses", []), sender]
        still = {"still_held": entry["still_held"]} if "still_held" in entry else {}
        return web.json_response({"released": entry["count"], "allowlisted": allow, **still})

    async def _post_message(self, req: web.Request) -> web.Response:
        if not self._authed(req):
            return self._problem(401)
        self.posts.append({"body": await req.json(), "headers": dict(req.headers)})
        if self.post_script:
            status, body, headers = self.post_script.pop(0)
            return web.json_response(body, status=status, headers=headers)
        n = len(self.posts)
        return web.json_response({"accepted": True, "message_id": f"msg_out{n}", "receipt_id": f"rcpt_out{n}"}, status=202)

    async def _invite(self, req: web.Request) -> web.Response:
        if not self._authed(req):
            return self._problem(401)
        self.invites_created += 1
        b = await req.json()
        self.invites.append({"id": "inv_abc123", "label": b.get("label"), "token_hint": "tbi_AAAA...AAAA",
                             "max_senders": b.get("max_senders", b.get("max_uses", 1)), "redeemed_sender_count": 0,
                             "add_to_allowlist": b.get("add_to_allowlist", b.get("approve_sender", True)),
                             "created_at": "2026-11-08T10:00:00.000Z", "expires_at": "2026-11-09T10:00:00Z",
                             "revoked_at": None})
        return web.json_response({"id": "inv_abc123", "invite": "tbi_" + "A" * 32, "max_uses": b.get("max_uses", 1),
                                  "expires_at": "2026-11-09T10:00:00Z", "approve_sender": b.get("approve_sender", True)},
                                 status=201)

    async def _stream(self, req: web.Request) -> web.StreamResponse:
        ver_str = req.query.get("version")
        if ver_str not in ("1", "2"):
            self.ws_rejected.append(426)
            return self._problem(426)
        ver = int(ver_str)
        if not self._authed(req):
            self.ws_rejected.append(401)
            return self._problem(401)
        ws = web.WebSocketResponse()
        await ws.prepare(req)
        self.ws_accounts.append(self._account_of(req))  # index n, as n below
        n = self.ws_connections
        self.ws_connections += 1
        hello = {"type": "hello", "version": ver, "max_in_flight_count": 100, "max_in_flight_bytes": 1 << 20}
        if ver == 2:
            hello["reconnect_jitter_ms"] = {"min": 1000, "max": 5000}
        await ws.send_json(hello)
        task = asyncio.ensure_future(self.script(ws, n))
        async for m in ws:
            if m.type != WSMsgType.TEXT:
                continue
            f = json.loads(m.data)
            if f.get("type") == "ack":
                mid = f["message_id"]
                if self.inbox_path is not None and mid not in self.durable_at_ack:
                    # What a crash right now would leave: is the row already on disk?
                    self.durable_at_ack[mid] = self.inbox_path.exists() and f'"id":"{mid}"' in self.inbox_path.read_text()
                self.acks.append(mid)
                self.ack_event.set()
            elif f.get("type") == "gap_ack":
                self.gap_acks.append(f["gap_id"])
                self.ack_event.set()
        task.cancel()
        return ws
