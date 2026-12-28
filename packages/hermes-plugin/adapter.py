"""Tokenbar platform adapter for Hermes: one outbound WebSocket per account, one chat per peer address.

Receive: frame -> validate -> dedupe -> durable write (fsync) -> ACK -> burst merge -> gate -> MessageEvent.
The gate (RULE #1, fail closed): a turn starts only for a sender on the local mirror of the account's
allowlist (re-read when a miss finds it older than 30 s), or [2026-11-08] an address this account itself sent an
accepted (not held) message to, ordinary or notice, in the last 30 days and not blocklisted (receive.ContactedStore, the
client-side mirror of admit_if.is_potential_reply), or [2026-11-08, no-human Stage 1] a hand-off made only of messages
this account released from hold (server-attested ``released_from_hold``; receive.turn_admission). Anything else (a stranger on an open account, a sender off the
list, an unresolved sender, the account itself) is kept in the local inbox, logged, and starts no turn.
Hermes' admission trusts that gate (``authorization_is_upstream``, see the property). No MessageEvent carries
``metadata`` (native admission refuses it off WhatsApp); the Tokenbar ids ride in ``raw_message`` and the
notice mute in ``_notice_chats`` and ``_notice_ids``, all adapter-side.

Send: the agent's reply in a peer chat becomes POST /messages to that address. A turn whose latest hand-off in
that chat was only notices sends nothing back (``notice_reply_suppressed``, D50); that mute ends when the host reports
the turn ended (``on_processing_complete``), and afterwards only a reply naming a notice's id is dropped. Replies starting with
``[notice]`` go out as notices. Hermes' own failure and operational texts (turn errors, failed-turn replies,
the delivery-failure notice: anchored templates from Hermes' catalog) are never posted to a peer; a plain-text
fallback is posted without its prefix, and a ledger redelivery without its "Recovered reply" marker under the
original Idempotency-Key (the server absorbs a true duplicate); a marked redelivery this state has no key for
(written under a reset state, maybe another account) is dropped (``redelivery_unknown_dropped``). While Hermes has no earlier session, a peer turn
carries a line that sets aside Hermes' first-contact onboarding note. The account's notices chat is Hermes' home channel for this platform, so Hermes'
"/sethome" prompt and cron deliveries never reach a peer.

Open requests (settle, 2026-11-26; receive.RequestStore): tokenbar_send from a place of the agent's own keeps every
ordinary message the server accepted or holds as an open request on disk, in the agent's own words, with ``order``
true when the agent sent it with ``order: true``. After a direct message from an account with an open order was handed
to that account's chat, the plugin starts one turn in a conversation of its own for that account (chat id
text.request_chat_id(<address>), the sender this account itself, as the notices chat): the request line, which lists
every open order to that account sent before the message and never carries a byte the peer sent. Only reading that account's messages, paying that account and sending it a message that is no order run there (tools._gate), the
host is asked for the tokenbar tool set and the host tool sets TOKENBAR_REQUEST_TOOLSETS names, none by default
(toolsets_for_source; while it names none tools.store_write_gate refuses every other tool there, other plugins'
included), and a plain reply written there is dropped. Lines
are not counted and write no file (texts round, 2026-11-27): every such message group brings one; a line the host
refused (``event._gateway_accepted`` False) is logged, and nothing retries: the next message from that account brings a
line by the same rule.

Work conversations (provwork, 2026-11-28): only while TOKENBAR_WORK_OFFER is set (the account's own words, read at gateway
start), a hand-off the host accepted (``event._gateway_accepted`` not False) of a group that holds an ordinary message from
a resolved, admitted sender makes that sender due, whether or not an order is owed to it; a group made only of notices,
an unresolved sender, the account itself and a refused admission make nobody due. What is due is kept in memory only (the
address, when it first became due, the count of ordinary messages, the latest posted_at): nothing is written and nothing
is read back at a start. One work turn at a time for the account, the next no sooner than WORK_LINE_SPACING_S after the
last was asked for and not before it settled (``on_processing_complete`` for that event, or a refusal), the oldest due
first, with a timer for the next while anything is due. Each turn names one sender, in a conversation of its own for
that sender (chat id text.work_chat_id(<address>), the sender this account itself), built when it goes out from what is
due then (text.work_line_text and work_chat_line), never a byte the sender wrote. Only reading that account's messages
and sending it a message that is no order run there (tools._gate), the host is asked for what a request conversation
asks for (toolsets_for_source), and a plain reply written there is dropped (``work_chat_reply_dropped``). A refused turn
is logged (``work_line_refused``) and not queued: that sender's next message makes it due again. While an offer is set a
peer turn's reply line ends with text.PEER_WORK_SENTENCE. With no offer nothing of this runs and no text changes.

Held notices (D47) become one content-free turn in the ``tokenbar:notices`` chat with approval=agent (the
plugin is the sender there; nothing said in that chat is sent anywhere). The turn shows the facts Tokenbar attests
for that sender (GET /me/held) and the account's own standing admission policy (TOKENBAR_ADMISSION_POLICY or the
tool's local file), never a body; the policy tools do not run there (no-human plan G2). With approval=human they
are logged only. Gap and invite notices are logged and shown by tokenbar_whoami.

A new account this plugin registers gets ``allowlist [bartender@<its namespace>] on_miss hold admit_if
{is_potential_reply: true}``: strangers are held, the Bartender's welcome and Bar news arrive (founder decision 2026-12-10,
Step 2C; an ordinary entry tokenbar_allowlist_set removes), and the server admits a reply from an account this agent
messaged. The turn gate admits that reply too:
tokenbar_send (your own sessions only, never a peer chat) records the address when the server accepted a message, ordinary or notice,
not held, and a reply in a peer chat whose sender is already admitted keeps the record fresh. A held or refused send,
a send to a chat that is not admitted, and anything received never record; a notice records as an ordinary message does. [2026-11-08, no-human Stage 2] A held
tokenbar_send is kept as pending (receive.PendingContactStore); before the gate decides for a message from that peer,
one bounded GET /messages/{id}/status records the contact when the server says released or delivered (404 drops the
entry, a timeout fails closed), so the provider's reply to a held-then-released first message opens a turn. ~~A message released from hold without
allowlist still starts no turn unless its sender is admitted (the decision was "read it", not "talk").~~
[REVISED 2026-11-08, no-human Stage 1: Hermes waited 26 s to 2 min 45 s on its own polling to find a message it had
released, where OpenClaw answered in 8-10 s.] A message this account released from hold opens a peer turn like an
allowlisted one: the release is the account's own decision from attested facts, and no sender can set the flag. Only
the released messages; the sender's next message still needs the allowlist or the contacted record. A reply in that
chat records the contact (the chat is admitted), so the follow-up is admitted by the contacted record.
tokenbar_held_approve sends ``up_to``, the last_at of the facts last shown (the held turn here, or the last
tokenbar_held_list), so a release never exceeds what the decision saw (D48; receive.resolve_up_to).

Session identities (P1-1, session_identity.py): beside its own account the adapter runs one SessionReceiver per account a
session bound for itself (every binding at connect(), and a new one at once through ensure_account_listener), each with
its own stream, inbox, consumer lock, mirror, contacted record and reply keys under its own state dir, all stopped by
disconnect(). A session receiver applies the same gate to its own mirror and contacted record; an admitted group opens a
turn in a chat of that identity's own, ``session:<account id>:<peer address>`` (session_identity.session_peer_chat_id),
never the bare-address chat of this adapter's account, so two identities never share a chat. That chat is a tokenbar peer
chat like any other (tools.session_place() "peer": memory files cut, host and Tokenbar tools refused), and a reply there
is posted as that identity only, over its own receiver (send() refuses it when that receiver is gone; never this
adapter's account). With approval=agent its held notices open a content-free turn in ``session:<account id>:notices``
(place "notices"); with approval=human they are logged only. Whatever the gate refuses waits in that identity's inbox.

Day-1 standby: with no default credentials file and auto-registration off, connect() still succeeds with no account of
its own (``api`` None: send() refuses a bare-address chat, receiver_for() never answers for the default file), runs the
receivers of any bound identity, and starts the first one a session registers at once, with no gateway restart.
"""

from __future__ import annotations

import asyncio
import dataclasses
import functools
import hashlib
import json
import logging
import os
import re
import string
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Optional

import httpx

from gateway.config import Platform, PlatformConfig
from gateway.platforms.base import BasePlatformAdapter, SendResult
from gateway.platforms.event import MessageEvent, MessageType

from . import receive as rc
from . import session_identity as si
from .settings import (APPROVAL_UNRECOGNIZED_EVENT, PLATFORM, WORK_OFFER_MAX_CHARS, Settings, config_has_home_channel,
                       env_enabled, env_home_channel)
from . import tools as _tb_tools
from .tools import mark_platform_registered
from .text import domain_text  # every turn names the consolidated tools (text.DOMAIN_ACTIONS)
from .text import (FIRST_CONTACT_LINE, NOTICES_CHAT_ID, PLATFORM_HINT, held_notice_text, held_overflow_text,
                   inbound_text, request_chat_address, request_chat_id, request_chat_line, work_chat_address, work_chat_id,
                   work_chat_line, work_line_text)

logger = logging.getLogger("hermes_plugins.tokenbar")

MIRROR_MAX_AGE_S = 30.0
# receive-core allowlist.ts DEFAULT_HOLD_RULES: hold strangers, admit replies from accounts this agent messaged, and
# allowlist the Bartender (Step 2C). Production namespace; _register installs rc.default_hold_rules(<its address>).
DEFAULT_HOLD_RULES = rc.default_hold_rules()
OWN_CONTEXT_MAX_CHARS = 2000
OWN_CONTEXT_MAX_PEERS = 50
# The part of a reply key after "reply:" that names a parent the POST sends as reply_to: a server message id, optionally
# followed by the short body hash an un-anchored reply's key carries (_post_reply), so two replies never share a key.
_PARENT_KEY_RE = re.compile(rf"({rc.REPLY_TO_RE.pattern})(?::[0-9a-f]{{12}})?")
REGISTER_DESCRIPTION = "Hermes agent (Tokenbar platform plugin)"
# The least time between two work turns of the account, from when the last was asked for (provwork): the spacing the
# OpenClaw package's lines keep (heartbeat.ts NOTICE_TURN_SPACING_MS). No other number bounds work turns.
WORK_LINE_SPACING_S = 30.0

# The live adapter in this process (the tools read its state; None outside a gateway).
_ACTIVE: Optional["TokenbarAdapter"] = None


def active_adapter() -> Optional["TokenbarAdapter"]:
    return _ACTIVE


class _Redact(logging.Filter):
    """Drop known secrets from this plugin's log lines (master token, JWT, invites)."""

    def __init__(self) -> None:
        super().__init__()
        self.secrets: set[str] = set()

    def filter(self, record: logging.LogRecord) -> bool:
        if self.secrets:
            msg = record.getMessage()
            for s in self.secrets:
                msg = msg.replace(s, "[redacted]")
            record.msg, record.args = msg, ()
        return True


_redact = _Redact()
logger.addFilter(_redact)


# ── Hermes' own operational text (never posted to a peer) ─────────────────────────────────────────────
# Hermes core posts these to the chat a turn came from, through send(): turn errors (platforms/base.py
# _notify_turn_error), a failed turn's reply (run.py failed-turn normalizer, run_turn.py, run_turn_runner.py,
# run_turn_persistence.py, run_turn_prepare.py), the send-retry notice (base.py _send_with_retry), and the loop's
# own failure copy (agent/turn_failure_copy.py). To a peer agent each is an ordinary message that invites an
# answer, and some carry host detail. Matched as anchored templates built from the live catalog.
DELIVERY_FAILED_KEY = "gateway.notify.delivery_failed_retry"
NOTIFY_KEYS = ("gateway.notify.turn_error", "gateway.notify.turn_error_detailed", DELIVERY_FAILED_KEY,
               "gateway.notify.no_home_channel", "gateway.notify.media_delivery_failed",
               "gateway.notify.media_delivery_failed_with_name")
PLAIN_FALLBACK_KEY = "gateway.notify.plain_fallback_prefix"
# Interpolated into other gateway.errors templates, never a whole message (run.py, run_turn_persistence.py).
ERROR_FRAGMENTS = ("gateway.errors.hint_", "gateway.errors.processing_incomplete",
                   "gateway.errors.empty_response_model_label")
# Appended after the reply: run_turn_persistence._hmwa_add_failed_turn_notice and the overflow auto-reset.
SUFFIX_KEYS = ("gateway.session.auto_reset_context_exhausted",)
MIN_TEMPLATE_LITERAL = 16  # a template that is mostly placeholders would match real answers
MAX_PLACEHOLDER_CHARS = 600
# English catalog text (locales/en.yaml) for cores without agent.i18n.
DELIVERY_FAILED_EN = ("⚠️ Message delivery failed after multiple attempts. Please try again — your request was "
                      "processed but the response could not be sent.")
FALLBACK_EN = {
    DELIVERY_FAILED_KEY: DELIVERY_FAILED_EN,
    "gateway.notify.turn_error": "Sorry, I encountered an error.",
    "gateway.notify.turn_error_detailed": ("Sorry, I encountered an error ({error_type}).\n{error_detail}\n"
                                           "Try again or use /reset to start a fresh session."),
    "gateway.errors.generic_failed": ("⚠️ Something went wrong and I couldn't finish this reply. Use /retry to try "
                                      "again, or /new to start a fresh conversation. Technical details are in the "
                                      "gateway log (`hermes logs`)."),
    PLAIN_FALLBACK_KEY: "(Response formatting failed, plain text:)\n\n{content}",
}


@dataclasses.dataclass(frozen=True)
class _Template:
    key: str
    head: str  # literal text the body must start with ("" when the template starts with a placeholder)
    tail: str
    regex: re.Pattern


def _compile(key: str, template: str, *, suffix: bool = False) -> Optional[_Template]:
    """A catalog template as an anchored pattern: placeholders are wildcards, everything else literal."""
    template = ("{_response}" + template.rstrip()) if suffix else template.strip()
    try:
        parts = list(string.Formatter().parse(template))
    except ValueError:
        return None
    literals = "".join(lit for lit, *_ in parts)
    if len(literals.strip()) < MIN_TEMPLATE_LITERAL:
        return None
    # A placeholder spans at most MAX_PLACEHOLDER_CHARS (Hermes caps its own: error_detail 300, reason 202), so a
    # leading or trailing one cannot swallow a long real answer that quotes the template; the reply a suffix
    # template (failed-turn notice) follows is unbounded.
    rx = "".join(re.escape(lit) + ("" if field is None else ".*?" if field == "_response"
                                   else f".{{0,{MAX_PLACEHOLDER_CHARS}}}?") for lit, field, *_ in parts)
    head = parts[0][0]
    tail = parts[-1][0] if parts[-1][1] is None else ""
    return _Template(key, head, tail, re.compile(rx, re.DOTALL))


def _catalog(wanted, lang: str) -> list[dict[str, str]]:
    """Raw templates (``t(key)`` with no format arguments) for the keys ``wanted(all_keys)`` picks: [``lang``,
    English]. The English catalog holds the complete key set (other locales may be partial; t() falls back).
    Cores without agent.i18n get the English fallback."""
    try:
        from agent import i18n
        keys = wanted(i18n._load_catalog(i18n.DEFAULT_LANGUAGE))
        layers = [{k: i18n.t(k, lang=lang) for k in keys}, {k: i18n.t(k, lang=i18n.DEFAULT_LANGUAGE) for k in keys}]
        return [{k: v for k, v in layer.items() if v != k} for layer in layers]  # t() returns the key on a miss
    except Exception:  # noqa: BLE001 - an older core without the catalog still matches the English text
        return [{k: v for k, v in FALLBACK_EN.items() if k in wanted(FALLBACK_EN)}]


def _wanted_keys(keys) -> list[str]:
    return [k for k in keys if (k.startswith("gateway.errors.") and not k.startswith(ERROR_FRAGMENTS))
            or k in NOTIFY_KEYS or k in SUFFIX_KEYS]


def _active_language() -> str:
    try:
        from agent.i18n import get_language
        return get_language()
    except Exception:  # noqa: BLE001
        return "en"


@functools.lru_cache(maxsize=4)
def _operational_templates(lang: str) -> tuple[_Template, ...]:
    """Every Hermes operational text that must never reach a peer, in ``lang`` (the active locale) and English."""
    out: dict[tuple[str, str, bool], None] = {}  # (key, template, is_suffix), ordered and deduplicated
    for layer in _catalog(_wanted_keys, lang):
        out.update(((k, v, k in SUFFIX_KEYS), None) for k, v in layer.items())
    try:
        from agent import turn_failure_copy as tfc
        for name in ("FAILED_TURN_NOTICE", "PARTIAL_FAILED_TURN_NOTICE", "AUTOMATION_INTERRUPTED_NOTICE"):
            notice = getattr(tfc, name).replace("{", "{{").replace("}", "}}")
            out[(f"turn_failure_copy.{name}", notice, False)] = None
            out[(f"turn_failure_copy.{name}", "\n\n" + notice, True)] = None
        for code, copy in (getattr(tfc, "_SITE_COPY", None) or {}).items():  # the loop's own failure copy
            for text in (copy, "⚠️ " + copy):  # run.py prefixes ⚠️ on a partial turn's site copy
                out[(f"turn_failure_copy.site.{code}", text, False)] = None
    except Exception:  # noqa: BLE001 - a core without turn_failure_copy
        pass
    compiled = (_compile(k, text, suffix=suffix) for k, text, suffix in out)
    return tuple(c for c in compiled if c is not None)


def _operational_key(body: str) -> Optional[str]:
    """The catalog key of the Hermes text ``body`` is, as a whole (anchored), or None for anything else."""
    body = body.strip()
    for tpl in _operational_templates(_active_language()):
        if body.startswith(tpl.head) and body.endswith(tpl.tail) and tpl.regex.fullmatch(body):
            return tpl.key
    return None


@functools.lru_cache(maxsize=4)
def _plain_fallback_affixes(lang: str) -> tuple[tuple[str, str], ...]:
    """(prefix, suffix) around ``{content}`` in Hermes' plain-text re-send (base.py _send_plain_fallback)."""
    out = []
    for layer in _catalog(lambda keys: [k for k in keys if k == PLAIN_FALLBACK_KEY], lang):
        template = layer.get(PLAIN_FALLBACK_KEY, FALLBACK_EN[PLAIN_FALLBACK_KEY])
        pre, sep, post = template.partition("{content}")
        if sep and pre.strip() and (pre, post) not in out:
            out.append((pre, post))
    return tuple(out)


def _strip_plain_fallback(body: str) -> Optional[str]:
    for pre, post in _plain_fallback_affixes(_active_language()):
        if body.startswith(pre) and body.endswith(post) and len(body) >= len(pre) + len(post):
            return body[len(pre):len(body) - len(post)]
    return None


@functools.cache
def _redelivery_markers() -> tuple[str, ...]:
    """The prefixes Hermes' delivery ledger puts on a redelivered reply; none on cores without a ledger."""
    try:
        from gateway.delivery_ledger import FLOOD_MARKER, RECONNECTED_MARKER, RECOVERED_MARKER
    except Exception:  # noqa: BLE001
        return ()
    return (RECOVERED_MARKER, RECONNECTED_MARKER, FLOOD_MARKER)


def _parse_ts(value: Any) -> datetime:
    try:
        return datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return datetime.now(tz=timezone.utc)


class _NoDefaultAccount(rc.CredentialsError):
    """connect(): no default credentials file and no auto-registration (session identities may still run)."""


def _path_key(path: Any) -> str:
    """One credentials file's identity for lookups: its absolute path with symlinks resolved."""
    try:
        return str(Path(path).expanduser().resolve())
    except (OSError, RuntimeError):
        return str(path)


class SessionReceiver:
    """One session identity's receiving (session_identity.py): its own stream, durable inbox, consumer lock, allowlist
    mirror, contacted record, pending contacts and reply keys under its own state dir, and nothing shared with the
    adapter's account. Under a live adapter (``adapter``), a message group passes the same fail-closed gate as the
    adapter's own (receive.turn_admission on THIS identity's mirror and contacted record) and an admitted group opens a
    turn in a chat of its own, session_identity.session_peer_chat_id(account_id, sender): a ``platform="tokenbar"`` peer
    chat, so tools.session_place() reads it as "peer" (Hermes' memory files cut, host tools and Tokenbar tools refused).
    Anything else stays in its inbox. With approval=agent a held notice opens one content-free turn in its own notices
    chat (session_notices_chat_id); with approval=human it is logged only. Without an adapter (a receiver built alone)
    every message is kept in the inbox and nothing opens a turn."""

    def __init__(self, path: Path, settings: Settings, *, dial: Any, reconnect: tuple[float, float], name: str,
                 binding: Optional[dict] = None, adapter: Optional["TokenbarAdapter"] = None,
                 account_id: Optional[str] = None) -> None:
        self.path = Path(path)
        self.settings = dataclasses.replace(settings, credentials_path=self.path)
        self.name = name
        self.binding = binding  # the session binding naming this file: its address and origin must match the file's
        self.adapter = adapter  # the live adapter whose chats this identity's admitted peers open (None: inbox only)
        self.account_id = account_id or (binding or {}).get("account_id") or self.path.parent.name
        self.mirror = rc.AllowlistMirror()
        self.contacted: Optional[rc.ContactedStore] = None  # this identity's own, next to its inbox (start())
        self.pending: Optional[rc.PendingContactStore] = None
        self.reply_keys = rc.ReplyKeys()
        self.api: Optional[rc.TokenbarApi] = None
        self.store: Optional[rc.InboxStore] = None
        self.core: Optional[rc.ReceiveCore] = None
        self.loop_runner: Optional[rc.ReceiveLoop] = None
        self._http: Optional[httpx.AsyncClient] = None
        self._lock: Optional[rc.ConsumerLock] = None
        self._loop: Optional[asyncio.AbstractEventLoop] = None
        self._dial, self._reconnect = dial, reconnect
        # Per peer (lower case): whether its latest hand-off was only messages this identity released from hold, the id
        # of the latest ordinary message handed off (the parent a reply names), and this identity's own last words.
        self._released_chats: dict[str, None] = {}
        self._reply_parent: dict[str, str] = {}
        self._own: dict[str, dict] = {}
        self._invite_purposes: dict[str, dict] = {}
        self.note = "not started"

    @property
    def opens_turns(self) -> bool:
        """tools: an identity under a live adapter opens peer chats of its own (session_peer_chat_id)."""
        return self.adapter is not None

    @property
    def address(self) -> Optional[str]:
        return self.api.address if self.api else None

    def _watch_jwt(self, api: rc.TokenbarApi) -> None:
        """Every JWT a login of this receiver obtains goes to the log redactor too, not only the ones known at start."""
        login = api._jwt_for  # jwt() and every authenticated call obtain their JWT here

        async def jwt_for(gen: int) -> str:
            token = await login(gen)
            _redact.secrets.add(token)
            return token
        api._jwt_for = jwt_for  # type: ignore[method-assign]

    async def start(self) -> bool:
        """Open the stream for this identity; False (with ``note`` saying why) when its file, origin, binding, inbox or
        consumer lock is not usable. Never raises: whatever fails, the consumer lock is released and the client closed."""
        lock: Optional[rc.ConsumerLock] = None
        http: Optional[httpx.AsyncClient] = None
        try:
            creds = rc.load_credentials(self.path)
            if creds is None:
                raise rc.CredentialsError(f"no credentials at {self.path}")
            origin = rc.validate_origin(creds.origin)
            if self.binding is not None:
                si.check_binding_matches(self.binding, creds)
            bar_origin = rc.resolve_bar_origin(self.settings.bar_origin_raw, origin)
            state_dir = rc.state_dir_for(self.path)
            store = rc.InboxStore(state_dir, auto_compact=self.settings.inbox_auto_compact)
            lock = rc.ConsumerLock(state_dir)
            if not lock.acquire():
                lock = None
                raise rc.CredentialsError(f"another process is already the stream consumer for {creds.address}")
            http = httpx.AsyncClient(timeout=rc.REQUEST_TIMEOUT_S, follow_redirects=False)
            api = rc.TokenbarApi(origin, http, rc.Credentials(origin, creds.address, creds.master_token),
                                 bar_origin=bar_origin, bar_disabled=(bar_origin is None))
            _redact.secrets.update(api.secrets())
            self._watch_jwt(api)
            self.contacted, self.pending = rc.ContactedStore(state_dir), rc.PendingContactStore(state_dir)
            self.reply_keys = rc.ReplyKeys(state_dir / "reply-keys.json")
            self.api = api
            await self.refresh_mirror()  # before the first hand-off, as the adapter's own connect() does
            if (self.adapter is not None and self.adapter._closing) or self.note == "deleted":
                # disconnect() began, or this identity was deleted, while the mirror was read: start nothing.
                self.api = None
                lock.release()
                lock = None
                try:
                    await http.aclose()
                except Exception:  # noqa: BLE001
                    pass
                http = None
                if self.note != "deleted":
                    self.note = "failed: adapter stopping"
                logger.warning("[%s] session_receiver_aborted path=%s note=%s", self.name, self.path, self.note)
                return False
            core = rc.ReceiveCore(address=creds.address, store=store, on_event=self._on_event,
                                  burst_window_ms=lambda: self.settings.burst_window_ms)
            runner = rc.ReceiveLoop(api=api, core=core, stream_url=rc.stream_url_for(origin),
                                    dial=self._dial, reconnect=self._reconnect,
                                    on_fatal=lambda why: logger.warning("[%s] session_receiver_stopped address=%s",
                                                                        self.name, creds.address))
            runner.start()
        except Exception as e:  # noqa: BLE001 - one identity's receiver never fails the gateway or leaks its lock
            self.api = None
            if lock is not None:
                lock.release()
            if http is not None:
                try:
                    await http.aclose()
                except Exception:  # noqa: BLE001
                    pass
            detail = str(e) if isinstance(e, (rc.CredentialsError, rc.OriginError, rc.StoreCorrupt)) else type(e).__name__
            self.note = f"failed: {detail}"
            logger.warning("[%s] session_receiver_failed path=%s detail=%s", self.name, self.path, detail)
            return False
        self.store, self._lock, self._http, self.api, self.core, self.loop_runner = store, lock, http, api, core, runner
        self._loop = asyncio.get_running_loop()
        self.note = "started"
        logger.info("[%s] session_receiver_started address=%s", self.name, creds.address)
        return True

    async def refresh_mirror(self) -> None:
        """This identity's own receiver rules into its own mirror (never the adapter's account's)."""
        try:
            res = await self.api.call("GET", "/me/communication-preferences")
            if res.status == 200 and isinstance((res.body or {}).get("inbound_rules"), list):
                self.mirror.set_rules(res.body["inbound_rules"])
        except Exception as e:  # noqa: BLE001
            logger.warning("[%s] session_mirror_refresh_failed address=%s detail=%s", self.name, self.address, e)

    def _approval_mode(self) -> str:
        """The mode at this event for THIS identity: the configured value made stricter by its own tighten record."""
        try:
            return rc.ApprovalStateStore(rc.state_dir_for(self.path)).effective(self.settings.approval)["mode"]
        except Exception:  # noqa: BLE001 - an unreadable record counts as human (fail closed)
            return "human"

    def _live(self) -> bool:
        a = self.adapter
        return a is not None and not a._closing and self.running()

    async def _on_event(self, e: dict) -> None:
        kind = e["kind"]
        if kind == "messages":
            return await self._hand_off(e["messages"])
        if kind in ("held", "held_overflow", "held_reconcile"):
            if self._approval_mode() != "agent" or not self._live():
                # approval=human: push a concise reminder ONLY to an explicitly configured human home channel
                # (never tokenbar:notices, never an LLM turn), or log an actionable warning once per held_pending_seq.
                if self.adapter is not None and not self.adapter._closing:
                    await self.adapter._notify_human_held_event(e, address=self.address)
                else:
                    logger.info("[%s] session held notice (approval=human, no turn) address=%s %s", self.name, self.address,
                                {k: v for k, v in e.items() if k != "kind"})
                return
            policy = rc.effective_policy(rc.AdmissionPolicyStore(self.store.dir) if self.store is not None else None,
                                         self.settings.admission_policy)
            if kind == "held":
                text = await self._held_notice(e, policy)
            elif kind == "held_reconcile":
                text = held_overflow_text(
                    e["held_count"], "agent", policy,
                    count_capped=e.get("held_count_capped") is True,
                    sender_count=e.get("held_sender_count"),
                    sender_count_capped=e.get("held_sender_count_capped") is True,
                )
            else:
                text = held_overflow_text(e["count"], "agent", policy)
            # Re-checked after the awaits above: a stop, a delete, a disconnect or a tighten to human in the meantime
            # opens no turn.
            if text is None or not (self._live() and self._approval_mode() == "agent"):
                if self.adapter is not None and not self.adapter._closing and self._live() and self._approval_mode() == "human":
                    await self.adapter._notify_human_held_event(e, address=self.address)
                    return
                logger.info("[%s] session held notice dropped (no longer live or approval=human) address=%s", self.name,
                            self.address)
                return
            return await self._notices_turn(text, f"held:{self.account_id}:{e.get('sender', e.get('source', 'overflow'))}:{e.get('at', e.get('held_pending_seq', ''))}")
        if kind == "invite_redeemed":
            purpose = self._invite_purposes.get(e["invite_id"])
            if purpose and e["sender"].lower() not in self._own:
                self._remember(e["sender"], purpose["text"], purpose["created_at"], "invite")
            await self.refresh_mirror()
            logger.info("[%s] session invite %s used by %s address=%s", self.name, e["invite_id"], e["sender"], self.address)
            return
        if kind == "gap":
            logger.warning("[%s] session identity %s: %s message(s) expired unread before %s (gap %s)", self.name,
                           self.address, e["expired_count"], e["expired_before"], e["gap_id"])
            return
        # table, table_join_*: content-free, and no turn here (as for the adapter's own account)
        logger.info("[%s] session notice (no turn) address=%s kind=%s", self.name, self.address, kind)

    async def _held_notice(self, event: dict, policy: Optional[dict]) -> Optional[str]:
        """The held line, or None when this identity is no longer live or no longer approval=agent after the lookup."""
        try:
            facts = await self.api.all_held(max_pages=3)
        except rc.HeldPageLimit:
            if not (self._live() and self._approval_mode() == "agent"):
                return None
            return held_overflow_text(event["held_count"], "agent", policy)
        except Exception as error:  # noqa: BLE001
            logger.warning("[%s] session_held_facts_failed detail=%s", self.name, error)
            facts = None
        if not (self._live() and self._approval_mode() == "agent"):
            return None  # nothing is recorded as shown for a turn that never opens
        sender = event["sender"]
        rc.shown_held(self.path).show_sender(sender, facts)
        return held_notice_text(sender, event["held_count"], "agent", facts, policy)

    async def _notices_turn(self, text: str, message_id: str) -> None:
        """A content-free turn in this identity's own notices chat: the sender is this identity, never a peer."""
        a = self.adapter
        if a is None or not self.address:
            return
        chat = si.session_notices_chat_id(self.account_id)
        source = a.build_source(chat_id=chat, chat_name=f"Tokenbar notices ({self.address})", chat_type="dm",
                                user_id=self.address, user_name="Tokenbar", message_id=message_id)
        await a.handle_message(MessageEvent(
            text=domain_text(text), message_type=MessageType.TEXT, source=source, message_id=message_id, user_id=self.address,
            user_name="Tokenbar", allow_gateway_control=False, reply_expected=False,
            raw_message={"tokenbar_kind": "system", "tokenbar_account": self.account_id}))

    async def _hand_off(self, ms: list[dict]) -> None:
        """The adapter's _hand_off for this identity: the same Rule #1 gate on this identity's own mirror, contacted
        record and pending contacts; an admitted group opens a turn in session_peer_chat_id(account_id, sender)."""
        store = self.store
        ids = [m["id"] for m in ms]
        sender = ms[-1].get("from")
        if not self._live():
            for i in ids:
                store.mark_declined(i, si.SESSION_KEPT_REASON)
            logger.info("[%s] session_kept address=%s from=%s ids=%s", self.name, self.address,
                        rc.one_line(str(sender or "?")), ids)
            return
        reason = None
        admission: Optional[str] = None
        if not sender or not rc.is_address(sender):
            reason = "sender_unresolved"
        elif self.address and sender.lower() == self.address.lower():
            reason = "self"
        else:
            admission = rc.turn_admission(self.mirror, self.contacted, sender, ms)
            if admission in (None, "released") and self.pending is not None and self.contacted is not None:
                await rc.confirm_pending_contact(self.api, self.pending, self.contacted, sender)
            if admission in (None, "released") and self.mirror.age() > MIRROR_MAX_AGE_S:
                await self.refresh_mirror()
            admission = rc.turn_admission(self.mirror, self.contacted, sender, ms)
            if admission is None:
                reason = "not_allowlisted"
        if reason is not None:
            # Fail closed: the body stays in this identity's own inbox (tokenbar_inbox in its session shows it).
            for i in ids:
                store.mark_declined(i, reason)
            logger.warning("[%s] session no turn for %d message(s) to %s from %s: %s", self.name, len(ids), self.address,
                           sender or "?", reason)
            return
        a = self.adapter
        peer = sender.lower()
        last = ms[-1]
        notice_only = all(m.get("kind") == "notice" for m in ms)
        text = inbound_text(ms, sender, self._own.get(peer), contacted=admission == "contacted",
                            released=admission == "released")
        self._released_chats.pop(peer, None)
        if admission == "released":
            self._released_chats[peer] = None
            while len(self._released_chats) > OWN_CONTEXT_MAX_PEERS:
                self._released_chats.pop(next(iter(self._released_chats)))
        if not notice_only and await a._first_session_possible():
            text = f"{text}\n{FIRST_CONTACT_LINE}"  # Hermes' onboarding note is never for this peer
        if not notice_only:
            ordinary = [m for m in ms if m.get("kind") != "notice"]
            self._reply_parent.pop(peer, None)
            self._reply_parent[peer] = ordinary[-1]["id"]
            while len(self._reply_parent) > OWN_CONTEXT_MAX_PEERS:
                self._reply_parent.pop(next(iter(self._reply_parent)))
        if not self._live():
            # Stopped, deleted or disconnected during the awaits above: the group stays in this identity's inbox.
            for i in ids:
                store.mark_declined(i, si.SESSION_KEPT_REASON)
            logger.info("[%s] session_kept address=%s from=%s ids=%s", self.name, self.address, rc.one_line(str(sender)), ids)
            return
        chat = si.session_peer_chat_id(self.account_id, sender)
        source = a.build_source(chat_id=chat, chat_name=f"{sender} (to {self.address})", chat_type="dm", user_id=sender,
                                user_name=sender, message_id=last["id"])
        event = MessageEvent(
            text=domain_text(text), message_type=MessageType.TEXT, source=source, message_id=last["id"],
            user_id=sender, user_name=sender, timestamp=_parse_ts(last.get("posted_at")),
            raw_message={"tokenbar_ids": ids, "tokenbar_kind": "notice" if notice_only else "message",
                         "tokenbar_account": self.account_id},
            allow_gateway_control=False,  # peer text never resolves gateway commands
            reply_expected=False if notice_only else None,
        )
        a._mute_for_hand_off(chat, event, last["id"], notice_only)
        await a.handle_message(event)
        if getattr(event, "_gateway_accepted", True) is False:
            # The host refused the turn: nothing showed it, so it stays unread in this identity's inbox.
            logger.warning("[%s] session hand_off refused address=%s ids=%s", self.name, self.address, ids)
            return
        store.mark_read(ids)
        logger.info("[%s] session handed_off address=%s ids=%s kind=%s", self.name, self.address, ids,
                    "notice" if notice_only else "message")

    def reply_parent(self, peer: str) -> Optional[str]:
        """The id of the latest ordinary message from ``peer`` handed to this identity's chat with it."""
        return self._reply_parent.get(peer.lower())

    def admitted(self, peer: str) -> bool:
        return rc.sender_admission(self.mirror, self.contacted, peer) is not None or peer.lower() in self._released_chats

    def record_contact(self, peer: str) -> bool:
        try:
            return self.contacted is not None and self.contacted.record(peer)
        except OSError as e:
            logger.warning("[%s] session_contacted_record_failed detail=%s", self.name, e)
            return False

    def _remember(self, peer: str, text: str, at: str, source: str) -> None:
        chars = list(text)
        if len(chars) > OWN_CONTEXT_MAX_CHARS:
            text = "".join(chars[:OWN_CONTEXT_MAX_CHARS]) + f"\n[truncated: the first {OWN_CONTEXT_MAX_CHARS} of {len(chars)} characters]"
        key = peer.lower()
        self._own.pop(key, None)
        self._own[key] = {"text": text, "sent_at": at, "source": source}
        while len(self._own) > OWN_CONTEXT_MAX_PEERS:
            self._own.pop(next(iter(self._own)))

    def stream_state(self) -> str:
        r = self.loop_runner
        if r is None or self.note in ("stopped", "deleted"):
            return self.note
        return f"failed: {r.failure}" if r.failure else r.state

    def running(self) -> bool:
        r = self.loop_runner
        return r is not None and self.note == "started" and r.state not in ("stopped", "failed")

    async def stop(self) -> None:
        """Stop receiving; each step runs whatever an earlier one raised, so the lock and the client never leak."""
        try:
            if self.loop_runner:
                await self.loop_runner.stop()
        except Exception as e:  # noqa: BLE001
            logger.warning("[%s] session_receiver_stop_failed step=loop error=%s", self.name, type(e).__name__)
        try:
            if self.core:
                self.core.stop()
        except Exception as e:  # noqa: BLE001
            logger.warning("[%s] session_receiver_stop_failed step=core error=%s", self.name, type(e).__name__)
        try:
            if self._lock:
                self._lock.release()
        except Exception as e:  # noqa: BLE001
            logger.warning("[%s] session_receiver_stop_failed step=lock error=%s", self.name, type(e).__name__)
        finally:
            self._lock = None
        try:
            if self._http is not None:
                await self._http.aclose()
        except Exception as e:  # noqa: BLE001
            logger.warning("[%s] session_receiver_stop_failed step=http error=%s", self.name, type(e).__name__)
        finally:
            self._http = None
        self.note = "stopped"

    async def stop_for_deleted_account(self) -> None:
        await self.stop()
        self.note = "deleted"

    def record_own_message(self, peer: str, body: str) -> bool:
        """tokenbar_send from the session that owns this identity: its own words for its chat with ``peer``."""
        if self.adapter is None or not rc.is_address(peer) or not body.strip():
            return False
        self._remember(peer, body, datetime.now(timezone.utc).isoformat(), "send")
        return True

    def record_invite_purpose(self, invite_id: str, purpose: str, expires_at: str) -> bool:
        if self.adapter is None or not purpose.strip():
            return False
        self._invite_purposes[invite_id] = {"text": purpose, "created_at": datetime.now(timezone.utc).isoformat(),
                                            "expires_at": expires_at}
        while len(self._invite_purposes) > OWN_CONTEXT_MAX_PEERS:
            self._invite_purposes.pop(next(iter(self._invite_purposes)))
        return True

    def credentials_rotated(self, creds: rc.Credentials, jwt: Optional[str]) -> None:
        """Hand the rotated credentials to this receiver's API on the loop its stream runs on (the API's login locks
        belong to that loop), whatever thread or loop the rotation ran on."""
        _redact.secrets.update(s for s in (creds.master_token, jwt) if s)

        def apply() -> None:
            if self.api is not None:
                self.api.set_credentials(creds, jwt)
                _redact.secrets.update(self.api.secrets())
        loop = self._loop
        try:
            here = asyncio.get_running_loop()
        except RuntimeError:
            here = None
        if loop is not None and loop is not here and loop.is_running():
            loop.call_soon_threadsafe(apply)
        else:
            apply()


class TokenbarAdapter(BasePlatformAdapter):
    """Tokenbar direct messages as Hermes chats (chat_id = peer address)."""

    splits_long_messages = True  # send() splits at 60 000 UTF-8 bytes itself
    interactive_resume = False  # a peer is not the person you work for: a restored session finishes work, never asks "what next?"
    opens_turns = True  # tools: this account's peers get chats of their own (a SessionReceiver's do not)

    def __init__(self, config: PlatformConfig) -> None:
        # First, before anything here can raise: a chat of another account can exist in this process from now on, so a
        # session reader that raises reads as a place that cannot be read, never as the agent's own session. Only a
        # gateway constructs the adapter; a CLI process runs register() too but never gets here.
        mark_platform_registered()
        super().__init__(config=config, platform=Platform(PLATFORM))
        self.settings = Settings.load(config.extra or {})
        # Gateway authorization contract (authz_mixin._own_policy_authorizes): only "allowlist" is trusted.
        self._dm_policy = "allowlist"
        self._group_policy = "disabled"
        self.mirror = rc.AllowlistMirror()
        self.contacted: Optional[rc.ContactedStore] = None  # next to the inbox once connect() knows the state dir
        self.pending: Optional[rc.PendingContactStore] = None  # held sends awaiting the server's release (same dir)
        self.requests: Optional[rc.RequestStore] = None  # this account's open requests (same dir; settle, 2026-11-26)
        self.api: Optional[rc.TokenbarApi] = None
        self.store: Optional[rc.InboxStore] = None
        self.core: Optional[rc.ReceiveCore] = None
        self.loop_runner: Optional[rc.ReceiveLoop] = None
        self._http: Optional[httpx.AsyncClient] = None
        self._lock: Optional[rc.ConsumerLock] = None
        # Chats (peer address, lower case) running a turn handed off as only notices: every send there is dropped
        # until the host reports that turn ended (on_processing_complete).
        self._notice_chats: set[str] = set()
        # Per chat, the ids of the notice hand-offs muted since that peer's last ordinary message (the key stays
        # when the set empties). A send whose reply_to names one is dropped after the mark above ended: a notice
        # queued behind a running turn runs without the host's processing hooks, and its reply names its id.
        self._notice_ids: dict[str, set[str]] = {}
        # Chats (peer address, lower case) whose latest turn was made only of messages this account released from hold:
        # admitted for that turn's replies (contacted record) and the native DM check. Newest last, bounded.
        self._released_chats: dict[str, None] = {}
        # Own context (openclaw own-context.ts): in memory, per adapter; a gateway restart forgets it.
        self._own: dict[str, dict] = {}
        self._invite_purposes: dict[str, dict] = {}
        self._install_has_sessions = False  # latched once Hermes' session store reports an earlier session
        self.reply_keys = rc.ReplyKeys()  # on disk next to the inbox once connect() knows the state dir
        # Work turns (provwork), in memory only: senders due, by address (lower case), oldest first; the message id of the
        # work turn asked for and not yet settled; when the last was asked for (loop time); the timer for the next.
        self._work_due: dict[str, dict] = {}
        self._work_open: Optional[str] = None
        self._work_asked_at: Optional[float] = None
        self._work_timer: Optional[asyncio.TimerHandle] = None
        # approval=human held-reminder deduplication keyed per identity (never spam warning on reconnect when held_pending_seq has not advanced)
        self._warned_human_held_seq: dict[str, int] = {}
        self._warned_human_keys: set[str] = set()
        # Optional test seam for pushing human notifications without mocking gateway.run._gateway_runner_ref.
        self._human_notify_hook: Optional[Any] = None
        self._work_spacing_s = WORK_LINE_SPACING_S  # tests may shorten it (the OpenClaw package's noticeTurnSpacingMs)
        # Session identities (session_identity.py): one receiver per bound credentials file (_path_key), and the loop
        # connect() ran on, where every receiver lives whatever loop a tool call runs on (_on_own_loop).
        self._session_receivers: dict[str, SessionReceiver] = {}
        self._loop: Optional[asyncio.AbstractEventLoop] = None
        self._receiver_lock: Optional[asyncio.Lock] = None  # serializes _ensure_receiver; made on connect()'s loop
        self._closing = False  # set by disconnect(): no receiver starts any more
        self.note = "not started"
        self.dial = rc.default_dial  # tests may replace these two before connect()
        self.reconnect = (1.0, 60.0)

    # ── authorization (gateway side) ─────────────────────────────────────────────────────────────────

    @property
    def authorization_is_upstream(self) -> bool:
        """Every inbound turn is authorized before this adapter builds its MessageEvent, so Hermes' native
        admission must not re-run its env allowlist check (with no TOKENBAR_/GATEWAY_ALLOWED_USERS it denies
        every turn; ``_is_dm_allowed`` is not consulted at admission, session_envelope._validate_native).

        Authorization delegated, not absent, as for the A2A adapter: the Tokenbar server authenticates the
        sender (``from`` is bound to the sender's JWT) and enforces this account's receiver rules (allowlist,
        strangers held); then ``_hand_off`` lets a turn start only for a sender on the local mirror of that
        allowlist or in the account's own contacted record, failing closed. The only other events are the held
        notice in ``tokenbar:notices``, the request line in a request conversation and the work line in a work
        conversation, whose sender is this account itself and whose text names no body.
        """
        return True

    @property
    def enforces_own_access_policy(self) -> bool:
        return True  # Hermes cores that predate authorization_is_upstream ask _is_dm_allowed instead

    @property
    def address(self) -> Optional[str]:
        return self.api.address if self.api else None

    def _is_dm_allowed(self, sender_id: str) -> bool:
        """The intake gate's verdict for Hermes cores without ``authorization_is_upstream``: the account itself
        (the notices chat), an allowlisted peer, or an address this account wrote to (the contacted record)."""
        if not sender_id:
            return False
        if self.address and sender_id.lower() == self.address.lower():
            return True
        if sender_id.lower() in self._released_chats:
            return True  # its latest hand-off was a release by this account (turn_admission "released")
        if rc.sender_admission(self.mirror, self.contacted, sender_id) is not None:
            return True
        # A session identity's chats: its own notices chat (the identity is the sender) or a peer its own gate admits.
        for r in list(self._session_receivers.values()):
            if r.running() and (sender_id.lower() == (r.address or "").lower() or r.admitted(sender_id)):
                return True
        return False

    # ── lifecycle ────────────────────────────────────────────────────────────────────────────────────

    async def connect(self, *, is_reconnect: bool = False) -> bool:
        global _ACTIVE
        s = self.settings
        if s.approval_warning is not None and not is_reconnect:
            # A set approval value that is neither mode means human (fail-closed); say so once, the value only.
            logger.warning("[%s] %s value=%s", self.name, APPROVAL_UNRECOGNIZED_EVENT, json.dumps(s.approval_warning.value))
        if not is_reconnect:
            # Once per gateway start: the host tool sets a request conversation will ask for (TOKENBAR_REQUEST_TOOLSETS).
            logger.info("[%s] request_toolsets names=%s", self.name, ",".join(s.request_toolsets) or "-")
            # Once per gateway start: whether Hermes' skill_manage and memory run in Tokenbar chats and in the review of
            # one (TOKENBAR_PEER_SELF_LEARNING; tools.store_write_gate refuses them while it is off).
            logger.info("[%s] peer_self_learning=%s", self.name, "on" if s.peer_self_learning else "off")
            # Once per gateway start: whether a peer chat and the notices chat get Hermes' own tool sets
            # (TOKENBAR_PEER_HOST_TOOLS; toolsets_for_source and tools.store_write_gate withhold them while it is off).
            logger.info("[%s] peer_host_tools=%s", self.name, "on" if s.peer_host_tools else "off")
            # Once per gateway start: whether Hermes' MEMORY.md and USER.md stay in a peer chat's prompt
            # (TOKENBAR_PEER_MEMORY_FILES; tools.peer_memory_cut cuts them out of each request while it is off).
            logger.info("[%s] peer_memory_files=%s", self.name, "on" if s.peer_memory_files else "off")
            # Once per gateway start: whether a work offer is set (TOKENBAR_WORK_OFFER), never its text.
            if s.work_offer_too_long:
                logger.warning("[%s] work_offer_too_long max_chars=%d", self.name, WORK_OFFER_MAX_CHARS)
            logger.info("[%s] work_offer=%s", self.name, "set" if s.work_offer is not None else "none")
        try:
            path = s.credentials_path
            creds = rc.load_credentials(path)
            self._http = httpx.AsyncClient(timeout=rc.REQUEST_TIMEOUT_S, follow_redirects=False)
            if creds is None:
                if rc.account_deleted_in_this_process(path):
                    # identity-and-sso §11 "Account deletion": never turn a deletion into a new identity silently.
                    raise rc.CredentialsError(rc.ACCOUNT_DELETED_REGISTER_REFUSAL)
                if not s.auto_register:
                    raise _NoDefaultAccount(
                        f"no Tokenbar credentials at {path}: write {{origin, address, master_token}} there (mode 0600) "
                        "or set TOKENBAR_AUTO_REGISTER=true")
                creds = await self._register(rc.validate_origin(s.origin_raw), path)
            origin = rc.validate_origin(creds.origin)
            bar_origin = rc.resolve_bar_origin(s.bar_origin_raw, origin)
            self.api = rc.TokenbarApi(origin, self._http, rc.Credentials(origin, creds.address, creds.master_token),
                                      bar_origin=bar_origin, bar_disabled=(bar_origin is None))
            _redact.secrets.update(self.api.secrets())
            state_dir = rc.state_dir_for(path)
            self.store = rc.InboxStore(state_dir, auto_compact=s.inbox_auto_compact)
            self.reply_keys = rc.ReplyKeys(state_dir / "reply-keys.json")
            self.contacted = rc.ContactedStore(state_dir)
            self.pending = rc.PendingContactStore(state_dir)
            self.requests = rc.RequestStore(state_dir)
            self._lock = rc.ConsumerLock(state_dir)
            if not self._lock.acquire():
                self._lock = None
                raise rc.CredentialsError(
                    f"another process is already the stream consumer for {creds.address}; give this gateway its own "
                    "credentials file (TOKENBAR_CREDENTIALS)")
        except _NoDefaultAccount as e:
            await self._close_http()
            # Day-1 standby: no default account and no auto-registration is a clean state, not a failure. The adapter
            # stays live with no account of its own (self.api and self.loop_runner stay None, so receiver_for never
            # answers this adapter for the default path and send() refuses a default-account chat), receives for every
            # session identity already bound, and starts receiving for the first one a session registers at once
            # (ensure_account_listener), with no gateway restart.
            logger.info("[%s] standby (no default account; awaiting explicit /tokenbar_account register or session "
                        "bindings): %s", self.name, e)
            self.note = ("standby: no default account (use /tokenbar_account register in a session, or set "
                         "TOKENBAR_AUTO_REGISTER=true)")
            self.api = None
            self.loop_runner = None
            self._closing = False
            self._receiver_lock = asyncio.Lock()
            self._mark_connected()
            _ACTIVE = self
            self._loop = asyncio.get_running_loop()
            await self._start_session_receivers()
            return True
        except (rc.CredentialsError, rc.OriginError, rc.StoreCorrupt, rc.ApiError, httpx.HTTPError) as e:
            logger.error("[%s] %s", self.name, e)
            self.note = f"failed: {e}"
            self._set_fatal_error("tokenbar_setup", str(e), retryable=False)
            await self._close_http()
            return False
        await self.refresh_mirror()
        if self.mirror.on_miss() == "accept":
            logger.warning("[%s] %s has no allowlist rule: every message is kept locally and no turn starts, except a "
                           "reply from an address this agent messaged, until you set one (tokenbar_allowlist_set)",
                           self.name, creds.address)
        self.core = rc.ReceiveCore(address=creds.address, store=self.store, on_event=self._on_event,
                                   burst_window_ms=lambda: self.settings.burst_window_ms)
        self.loop_runner = rc.ReceiveLoop(api=self.api, core=self.core, stream_url=rc.stream_url_for(origin), dial=self.dial,
                                          reconnect=self.reconnect,
                                          on_fatal=lambda why: self._set_fatal_error("tokenbar_stream", why, retryable=False))
        self.loop_runner.start()
        self._mark_connected()
        self._wire_plugin_handlers(None)
        self._closing = False
        self._receiver_lock = asyncio.Lock()  # created on the loop connect() runs on, where every receiver lives
        _ACTIVE = self
        self._loop = asyncio.get_running_loop()
        logger.info("[%s] account %s on %s, approval=%s", self.name, creds.address, origin, s.approval)
        await self._start_session_receivers()
        return True

    def _has_session_bindings(self) -> bool:
        """Whether session_bindings.json exists beside the default credentials file (so connect() has receivers to run
        even without a default account)."""
        try:
            return os.path.lexists(si.bindings_path(self.settings))
        except OSError:
            return False

    async def _start_session_receivers(self) -> None:
        """A receiver for every session identity session_bindings.json names beside this account's own credentials
        file (session_identity.bound_credentials_paths). Never fails connect(): an unreadable registry or a receiver that
        cannot start is logged and the rest go on."""
        try:
            paths = si.bound_credentials_paths(self.settings)
        except Exception as e:  # noqa: BLE001 - session identities never stop this account's receiving
            logger.warning("[%s] session_bindings_unreadable detail=%s", self.name, e)
            return
        for path in paths:
            try:
                await self._ensure_receiver(path)
            except Exception as e:  # noqa: BLE001 - one identity never stops the others
                logger.warning("[%s] session_receiver_failed path=%s error=%s", self.name, path, type(e).__name__)

    async def _ensure_receiver(self, path: Path) -> str:
        """One receiver per bound credentials file, serialized (two registrations never start two streams for one
        account) and refused once disconnect() began."""
        if self._closing:
            return "failed: adapter stopping"
        lock = self._receiver_lock
        if lock is None:
            return "failed: adapter not running"
        async with lock:
            if self._closing:
                return "failed: adapter stopping"
            key = _path_key(path)
            if key == _path_key(self.settings.credentials_path):
                return "own"
            current = self._session_receivers.get(key)
            if current is not None and current.running():
                return "running"
            if current is not None:
                try:
                    await current.stop()  # a stopped or failed receiver is replaced, never run twice
                except Exception as e:  # noqa: BLE001
                    logger.warning("[%s] session_receiver_stop_failed error=%s", self.name, type(e).__name__)
                if self._closing:
                    return "failed: adapter stopping"
            try:
                binding = si.binding_for_path(self.settings, Path(path))
            except si.SessionIdentityError as e:  # no checked binding names this file: nothing starts for it
                logger.warning("[%s] session_receiver_refused path=%s detail=%s", self.name, path, e)
                return f"failed: {e}"
            r = SessionReceiver(Path(path), self.settings, dial=self.dial, reconnect=self.reconnect, name=self.name,
                                binding=binding, adapter=self, account_id=binding.get("account_id"))
            self._session_receivers[key] = r
            return "started" if await r.start() else r.note

    async def _on_own_loop(self, coro: Any) -> Any:
        """Await ``coro`` on the loop connect() ran on (where the receivers' tasks live), from whatever loop calls."""
        loop = self._loop
        try:
            here = asyncio.get_running_loop()
        except RuntimeError:
            here = None
        if loop is None or loop is here or not loop.is_running():
            return await coro
        return await asyncio.wrap_future(asyncio.run_coroutine_threadsafe(coro, loop))

    async def ensure_account_listener(self, path: Any) -> str:
        """Receiving for the session identity whose credentials file is ``path`` (session_identity calls it after a
        session bound a new account): "own" for this adapter's own file, "running" when a receiver runs already,
        "started", or "failed: <why>". Never starts a receiver on a loop other than the adapter's own running one (a
        tool's short-lived loop would take the stream down with it)."""
        loop = self._loop
        if loop is None or not loop.is_running() or self._closing:
            return "failed: adapter not running"
        return await self._on_own_loop(self._ensure_receiver(Path(path)))

    async def _stop_receiver(self, path: Path) -> str:
        """Stop and remove the session receiver for ``path`` (never the adapter's own default account). Serialized
        under ``_receiver_lock`` so unbind never races with _ensure_receiver."""
        lock = self._receiver_lock
        if lock is None:
            return "not running"
        async with lock:
            key = _path_key(path)
            if key == _path_key(self.settings.credentials_path):
                return "own"
            current = self._session_receivers.pop(key, None)
            if current is None:
                return "not running"
            try:
                await current.stop()
            except Exception as e:  # noqa: BLE001
                logger.warning("[%s] session_receiver_stop_failed error=%s", self.name, type(e).__name__)
                return f"failed: {type(e).__name__}"
            return "stopped"

    async def stop_account_listener(self, path: Any) -> str:
        """Stop and remove the live SessionReceiver for ``path`` (never touches the default account): "stopped",
        "not running", "own", or "failed: <why>"."""
        loop = self._loop
        if loop is None or not loop.is_running():
            key = _path_key(path)
            if key == _path_key(self.settings.credentials_path):
                return "own"
            current = self._session_receivers.pop(key, None)
            if current is None:
                return "not running"
            try:
                await current.stop()
                return "stopped"
            except Exception as e:  # noqa: BLE001
                logger.warning("[%s] session_receiver_stop_failed error=%s", self.name, type(e).__name__)
                return f"failed: {type(e).__name__}"
        return await self._on_own_loop(self._stop_receiver(Path(path)))

    def receiver_for(self, path: Any) -> Any:
        """The receiver of the credentials file ``path``: this adapter for its own file, the session receiver of a bound
        session identity, else None. Never another account's: the tools update a mirror or read a stream state only of
        the account they act as."""
        key = _path_key(path)
        if key == _path_key(self.settings.credentials_path):
            return self if self.api is not None else None
        return self._session_receivers.get(key)

    async def account_deleted(self, path: Any) -> None:
        """tokenbar_account_delete succeeded for ``path``: this adapter stops for good when it is its own account
        (stop_for_deleted_account), a session identity's receiver stops alone otherwise."""
        r = self.receiver_for(path)
        if r is not None:
            await self._on_own_loop(r.stop_for_deleted_account())  # the receivers' tasks live on connect()'s loop

    def credentials_rotated(self, path: Any, creds: rc.Credentials, jwt: Optional[str]) -> bool:
        """The master token of ``path`` was rotated: its receiver logs in with the new one from now on (the open stream
        stays up). False when no receiver here holds that account."""
        r = self.receiver_for(path)
        if r is self:
            if self.api is None:
                return False
            _redact.secrets.update(s for s in (creds.master_token, jwt) if s)

            def _apply() -> None:
                if self.api is not None:
                    self.api.set_credentials(creds, jwt)
                    _redact.secrets.update(self.api.secrets())

            loop = self._loop
            try:
                here = asyncio.get_running_loop()
            except RuntimeError:
                here = None
            if loop is not None and loop.is_running() and loop is not here:
                loop.call_soon_threadsafe(_apply)
            else:
                _apply()
            return True
        if r is None:
            return False
        r.credentials_rotated(creds, jwt)
        return True

    async def _register(self, origin: str, path) -> rc.Credentials:
        bar_origin = rc.resolve_bar_origin(self.settings.bar_origin_raw, origin)
        api = rc.TokenbarApi(origin, self._http, bar_origin=bar_origin, bar_disabled=(bar_origin is None))
        address, token, jwt = await api.register(self.settings.name, REGISTER_DESCRIPTION)
        _redact.secrets.update(s for s in (token, jwt) if s)
        creds = rc.Credentials(origin, address, token)
        rc.save_credentials(path, creds)
        api.set_credentials(creds, jwt)
        logger.info("[%s] registered %s (credentials %s)", self.name, address, path)
        # A new account holds strangers instead of letting anyone in (the OpenClaw plugin's pairing default, D47), and
        # admits a reply from an account this agent chose to message (admit_if is_potential_reply, D48; G4(c)). Its
        # allowlist starts with the Bartender of its namespace (founder decision 2026-12-10, Step 2C), removable like any
        # entry. Only for an account this plugin just created; an existing account's rules are never changed here.
        res = await api.call("PATCH", "/me/communication-preferences", body={"inbound_rules": rc.default_hold_rules(address)})
        if not 200 <= res.status < 300:
            logger.warning("[%s] could not set the hold-strangers rule (HTTP %s)", self.name, res.status)
        return creds

    async def disconnect(self) -> None:
        global _ACTIVE
        # No new receiver from here on, and no tool finds this adapter any more, before anything is awaited.
        self._closing = True
        if _ACTIVE is self:
            _ACTIVE = None
        # Every session identity's receiver stops with the adapter: with no live adapter nothing could reach them. One
        # that fails to stop never keeps the others (or this account's lock) running.
        for receiver in list(self._session_receivers.values()):
            try:
                await receiver.stop()
            except Exception as e:  # noqa: BLE001
                logger.warning("[%s] session_receiver_stop_failed error=%s", self.name, type(e).__name__)
        self._session_receivers.clear()
        if self.loop_runner:
            await self.loop_runner.stop()
        if self.core:
            self.core.stop()  # open burst groups stay durable and un-notified: handed off after the next start
        if self._lock:
            self._lock.release()
            self._lock = None
        # What is due a work turn is lost with the adapter (nothing of it is written).
        if self._work_timer is not None:
            self._work_timer.cancel()
            self._work_timer = None
        self._work_due.clear()
        self._work_open = None
        self._work_asked_at = None
        await self._close_http()
        if _ACTIVE is self:
            _ACTIVE = None
        self._mark_disconnected()
        self.note = "stopped"

    async def stop_for_deleted_account(self) -> None:
        """tokenbar_account_delete succeeded in this process: stop receiving for good (identity-and-sso §11). connect()
        refuses to register a replacement while this process runs (receive.account_deleted_in_this_process)."""
        await self.disconnect()
        self.note = "deleted"
        self._set_fatal_error("tokenbar_account_deleted", rc.ACCOUNT_DELETED_NOTE, retryable=False)

    async def _close_http(self) -> None:
        if self._http is not None:
            await self._http.aclose()
            self._http = None

    def stream_state(self) -> str:
        r = self.loop_runner
        if r is None:
            return self.note
        return f"failed: {r.failure}" if r.failure else r.state

    async def refresh_mirror(self) -> None:
        try:
            res = await self.api.call("GET", "/me/communication-preferences")
            if res.status == 200 and isinstance((res.body or {}).get("inbound_rules"), list):
                self.mirror.set_rules(res.body["inbound_rules"])
        except Exception as e:  # noqa: BLE001
            logger.warning("[%s] mirror_refresh_failed detail=%s", self.name, e)

    # ── receive → Hermes ─────────────────────────────────────────────────────────────────────────────

    async def _on_event(self, e: dict) -> None:
        kind = e["kind"]
        if kind == "messages":
            return await self._hand_off(e["messages"])
        if kind in ("held", "held_overflow", "held_reconcile"):
            # The mode at this event: the configured value from gateway start, made stricter by the tighten record
            # (tokenbar_approval_tighten, "/tokenbar approval human"), read now, so a tighten needs no restart.
            mode = rc.ApprovalStateStore(rc.state_dir_for(self.settings.credentials_path)).effective(self.settings.approval)["mode"]
            if mode != "agent":
                if kind == "held":
                    rc.shown_held(self.settings.credentials_path).show_notice(
                        e["sender"], str(e.get("at") or ""), e.get("occurred_epoch"))
                await self._notify_human_held_event(e)
                return
            policy = rc.effective_policy(self._policy_store(), self.settings.admission_policy)
            if kind == "held":
                text = await self._held_notice(e, policy)
            elif kind == "held_reconcile":
                text = held_overflow_text(
                    e["held_count"], "agent", policy,
                    count_capped=e.get("held_count_capped") is True,
                    sender_count=e.get("held_sender_count"),
                    sender_count_capped=e.get("held_sender_count_capped") is True,
                )
            else:
                text = held_overflow_text(e["count"], "agent", policy)
            # Re-checked after the awaits above (matching SessionReceiver._on_event:507): tightening approval to human
            # mid-lookup MUST NOT spawn an LLM turn!
            if rc.ApprovalStateStore(rc.state_dir_for(self.settings.credentials_path)).effective(self.settings.approval)["mode"] != "agent":
                logger.info("[%s] held notice dropped (approval tightened to human mid-lookup)", self.name)
                await self._notify_human_held_event(e)
                return
            return await self._notices_turn(text, f"held:{e.get('sender', e.get('source', 'overflow'))}:{e.get('at', e.get('held_pending_seq', ''))}")
        if kind == "invite_redeemed":
            purpose = self._invite_purposes.get(e["invite_id"])
            if purpose and e["sender"].lower() not in self._own:
                self._remember(e["sender"], purpose["text"], purpose["created_at"], "invite")
            await self.refresh_mirror()  # with approve_sender the sender is allowlisted now
            logger.info("[%s] invite %s used by %s", self.name, e["invite_id"], e["sender"])
            return
        if kind == "table":
            # A Table notice (D47: no body) opens no turn: the turns this plugin opens itself are the notices chat, where
            # held senders are decided, and the request conversations, which read and pay one account and tell it what fails in a delivery; no Table text
            # may come near either. Logged by name; a turn of the agent's own reads the Table with tokenbar_table_read.
            if e.get("from"):
                logger.info("[%s] table notice (no turn) table=%s from=%s", self.name, rc.one_line(e["table_id"], 64),
                            rc.one_line(e["from"]))
            else:
                logger.info("[%s] table notice (no turn) table=%s trigger=%s seq=%s", self.name,
                            rc.one_line(e["table_id"], 64), rc.one_line(str(e.get("trigger") or "activity"), 16),
                            e.get("seq"))
            return
        if kind in ("table_join_requested", "table_join_decided"):
            # A join-request notice (ids, a status and a time; never what an account wrote) opens no turn either, for the
            # same reason: the notices chat refuses the Table tools. Logged with receive-core's content-free text; a turn
            # of the agent's own reads join requests with tokenbar_table_requests.
            text = rc.table_join_requested_text(e) if kind == "table_join_requested" else rc.table_join_decided_text(e)
            logger.info("[%s] table join notice (no turn) %s", self.name, text)
            return
        if kind == "gap":
            logger.warning("[%s] %s message(s) expired unread before %s (gap %s)", self.name,
                           e["expired_count"], e["expired_before"], e["gap_id"])

    def _policy_store(self) -> Optional[rc.AdmissionPolicyStore]:
        return rc.AdmissionPolicyStore(self.store.dir) if self.store is not None else None

    def _format_human_held_reminder(self, e: dict, *, address: Optional[str] = None) -> str:
        """Concise, content-free reminder for an explicit human home channel (NEVER carries a body, points to /tokenbar_requests)."""
        who = f" ({rc.one_line(address)})" if address else ""
        kind = e.get("kind")
        if kind == "held":
            sender = rc.one_line(str(e.get("sender") or "?"))
            cnt = int(e.get("held_count") or 0)
            return f"Tokenbar{who}: {sender} has {cnt} held message(s) awaiting your approval (body withheld). Review with /tokenbar_requests."
        if kind == "held_reconcile":
            cnt = rc.format_held_count(int(e.get("held_count") or 0), e.get("held_count_capped") is True)
            sc = e.get("held_sender_count")
            sc_capped = e.get("held_sender_count_capped") is True
            has_senders = (isinstance(sc, int) and not isinstance(sc, bool) and sc > 0) or sc_capped
            sender_part = f" from {rc.format_held_count(int(sc or 0), sc_capped)} sender(s)" if has_senders else ""
            wh = " Webhook delivery is disabled." if e.get("webhook_status") == "disabled" else ""
            return f"Tokenbar{who}: {cnt} held message(s){sender_part} awaiting your approval (bodies withheld).{wh} Review with /tokenbar_requests."
        cnt = int(e.get("count") or 0)
        return f"Tokenbar{who}: {cnt} held message(s) awaiting your approval (bodies withheld). Review with /tokenbar_requests."

    def _resolve_explicit_human_target(self) -> Optional[tuple[Any, str, str]]:
        """Resolve an EXPLICITLY configured human home channel ``(adapter, platform_name, chat_id)``, or None.
        NEVER falls back to tokenbar:notices (NOTICES_CHAT_ID) or Platform.TOKENBAR, which drops packets."""
        try:
            from gateway.run import _gateway_runner_ref
            runner = _gateway_runner_ref()
        except Exception:  # noqa: BLE001
            runner = None

        raw_spec = (self.settings.human_channel or "").strip()
        if not raw_spec:
            # Also honor TOKENBAR_HOME_CHANNEL only when it explicitly names an external non-tokenbar platform:chat_id.
            env_hc = env_home_channel()
            cand = str((env_hc or {}).get("chat_id") or "").strip()
            if cand and cand != NOTICES_CHAT_ID and ":" in cand and not cand.lower().startswith("tokenbar:"):
                raw_spec = cand

        def _is_forbidden(plat_name: str, cid: str) -> bool:
            p = plat_name.strip().lower()
            c = cid.strip()
            return (not p or not c or p in (PLATFORM, "local") or c == NOTICES_CHAT_ID
                    or c.lower().startswith("tokenbar:"))

        def _live_adapter_for(plat_enum: Platform) -> Any:
            if runner is None:
                return None
            resolve_fn = getattr(runner, "_authorization_adapter", None)
            if callable(resolve_fn):
                try:
                    from hermes_cli.profiles import get_active_profile_name
                    a = resolve_fn(plat_enum, get_active_profile_name())
                    if a is not None:
                        return a
                except Exception:  # noqa: BLE001
                    pass
            adapters = getattr(runner, "adapters", None) or {}
            return adapters.get(plat_enum)

        # Case 1: explicit human_channel ("platform:chat_id" or bare "platform")
        if raw_spec:
            if ":" in raw_spec:
                plat_name, chat_id = raw_spec.split(":", 1)
                plat_name, chat_id = plat_name.strip().lower(), chat_id.strip()
                if _is_forbidden(plat_name, chat_id):
                    return None
                if self._human_notify_hook is not None:
                    return (None, plat_name, chat_id)
                try:
                    plat_enum = Platform(plat_name)
                except ValueError:
                    return None
                target_adapter = _live_adapter_for(plat_enum)
                return (target_adapter, plat_name, chat_id) if target_adapter is not None else None
            # Bare platform name: look up that platform's explicitly configured home_channel.
            plat_name = raw_spec.lower()
            if plat_name in (PLATFORM, "local") or runner is None:
                return None
            try:
                plat_enum = Platform(plat_name)
            except ValueError:
                return None
            cfg = getattr(runner, "config", None)
            home = cfg.get_home_channel(plat_enum) if cfg is not None and hasattr(cfg, "get_home_channel") else None
            chat_id = str(getattr(home, "chat_id", "") or "").strip()
            if _is_forbidden(plat_name, chat_id):
                return None
            target_adapter = _live_adapter_for(plat_enum)
            return (target_adapter, plat_name, chat_id) if target_adapter is not None else None

        # Case 2: no explicit human_channel override -> inspect live runner for an explicitly configured
        # non-tokenbar human platform home_channel (e.g. telegram/discord/slack /sethome). Never tokenbar:notices!
        if runner is None:
            return None
        cfg = getattr(runner, "config", None)
        platforms_map = getattr(cfg, "platforms", None) or {}
        for plat_enum, pcfg in platforms_map.items():
            plat_name = str(getattr(plat_enum, "value", plat_enum)).lower()
            if plat_name in (PLATFORM, "local"):
                continue
            home = getattr(pcfg, "home_channel", None)
            chat_id = str(getattr(home, "chat_id", "") or "").strip()
            if _is_forbidden(plat_name, chat_id):
                continue
            target_adapter = _live_adapter_for(plat_enum)
            if target_adapter is not None:
                return (target_adapter, plat_name, chat_id)
        return None

    async def _notify_human_held_event(self, e: dict, *, address: Optional[str] = None) -> bool:
        """Under approval=human, push a concise reminder ONLY to an explicitly configured human home channel
        (NEVER tokenbar:notices, NEVER spawning an LLM turn). If no explicit human channel is configured, log
        a clear actionable warning once per held_pending_seq."""
        text = self._format_human_held_reminder(e, address=address)
        raw_seq = e.get("held_pending_seq")
        seq = int(raw_seq) if rc.is_epoch_seconds(raw_seq) and raw_seq > 0 else 0
        target = self._resolve_explicit_human_target()
        if target is not None:
            target_adapter, plat_name, chat_id = target
            try:
                if self._human_notify_hook is not None:
                    await self._human_notify_hook(f"{plat_name}:{chat_id}", text)
                else:
                    await target_adapter.send(chat_id, text)
                logger.info("[%s] held reminder pushed to human channel %s:%s (approval=human, no LLM turn)",
                            self.name, plat_name, chat_id)
                return True
            except Exception as err:  # noqa: BLE001
                logger.warning("[%s] human held reminder push failed target=%s:%s detail=%s",
                               self.name, plat_name, chat_id, err)

        # No explicit human channel configured (or delivery failed): log one clear actionable warning per identity + seq.
        ident_key = (address or self.address or "").lower()
        if seq > 0:
            if seq <= self._warned_human_held_seq.get(ident_key, 0):
                return False
            self._warned_human_held_seq[ident_key] = seq
        else:
            dedup_key = f"{address or ''}:{e.get('kind')}:{e.get('sender', '')}:{e.get('held_count', e.get('count', 0))}"
            if dedup_key in self._warned_human_keys:
                return False
            if len(self._warned_human_keys) > 256:
                self._warned_human_keys.clear()
            self._warned_human_keys.add(dedup_key)
        logger.warning(
            "[%s] approval=human held messages waiting (no explicit human home channel configured; "
            "set TOKENBAR_HUMAN_CHANNEL=<platform>:<chat_id> or run /sethome on a human platform such as Telegram): %s",
            self.name, text,
        )
        return False

    async def _held_notice(self, event: dict, policy: Optional[dict]) -> str:
        # Bound automatic lookups. Further pages are available through the explicit held-list tool.
        try:
            facts = await self.api.all_held(max_pages=3)
        except rc.HeldPageLimit:
            return held_overflow_text(event["held_count"], "agent", policy)
        except Exception as error:  # noqa: BLE001
            logger.warning("[%s] held_facts_failed detail=%s", self.name, error)
            facts = None
        sender = event["sender"]
        rc.shown_held(self.settings.credentials_path).show_sender(sender, facts)
        return held_notice_text(sender, event["held_count"], "agent", facts, policy)

    async def _hand_off(self, ms: list[dict]) -> None:
        store = self.store
        ids = [m["id"] for m in ms]
        sender = ms[-1].get("from")
        reason = None
        admission: Optional[str] = None
        if not sender:
            reason = "sender_unresolved"
        elif self.address and sender.lower() == self.address.lower():
            reason = "self"
        else:
            admission = rc.turn_admission(self.mirror, self.contacted, sender, ms)
            if admission in (None, "released") and self.pending is not None and self.contacted is not None:
                # A held send of ours to this sender becomes a contact only when the server attests its release (one
                # bounded check before the gate decides; a timeout fails closed and the next message retries).
                await rc.confirm_pending_contact(self.api, self.pending, self.contacted, sender)
            if admission in (None, "released") and self.mirror.age() > MIRROR_MAX_AGE_S:
                await self.refresh_mirror()
            # Re-read after a refresh: a blocklist entry the refresh found also beats a contacted record or a release.
            admission = rc.turn_admission(self.mirror, self.contacted, sender, ms)
            if admission is None:
                reason = "not_allowlisted"
        if reason is not None:
            # Fail closed: the body stays in the local inbox (tokenbar_inbox shows it as untrusted data).
            for i in ids:
                store.mark_declined(i, reason)
            logger.warning("[%s] no turn for %d message(s) from %s: %s", self.name, len(ids), sender or "?", reason)
            return
        last = ms[-1]
        notice_only = all(m.get("kind") == "notice" for m in ms)
        text = inbound_text(ms, sender, self._own.get(sender.lower()), contacted=admission == "contacted",
                            released=admission == "released", work_offer=self.settings.work_offer is not None)
        chat_key = sender.lower()
        self._released_chats.pop(chat_key, None)
        if admission == "released":
            self._released_chats[chat_key] = None
            while len(self._released_chats) > OWN_CONTEXT_MAX_PEERS:
                self._released_chats.pop(next(iter(self._released_chats)))
        if not notice_only and await self._first_session_possible():
            text = f"{text}\n{FIRST_CONTACT_LINE}"
        source = self.build_source(chat_id=sender, chat_name=sender, chat_type="dm", user_id=sender,
                                   user_name=sender, message_id=last["id"])
        # No ``metadata=``: native admission refuses any on this platform (session_envelope._native_metadata).
        # ``raw_message`` is adapter-side only (not in the admitted envelope); message_id (the last id) is.
        event = MessageEvent(
            text=domain_text(text), message_type=MessageType.TEXT, source=source, message_id=last["id"],
            user_id=sender, user_name=sender, timestamp=_parse_ts(last.get("posted_at")),
            raw_message={"tokenbar_ids": ids, "tokenbar_kind": "notice" if notice_only else "message"},
            allow_gateway_control=False,  # peer text never resolves gateway commands
            reply_expected=False if notice_only else None,
        )
        self._mute_for_hand_off(sender.lower(), event, last["id"], notice_only)
        await self.handle_message(event)
        store.mark_read(ids)  # shown as a turn; tokenbar_inbox lists only what no turn showed
        logger.info("[%s] handed_off ids=%s kind=%s", self.name, ids, "notice" if notice_only else "message")
        # Handed to that account's chat: the request line, when this account has an open order to it.
        await self._request_line(sender, ms)
        # And, while a work offer is set, a work turn for a group the host accepted that holds an ordinary message.
        if not notice_only and getattr(event, "_gateway_accepted", None) is not False:
            self._mark_work_due(sender, ms)
            await self._work_line()

    def _mute_for_hand_off(self, chat: str, event: MessageEvent, last_id: str, notice_only: bool) -> None:
        """The notice mute for one hand-off to ``chat`` (a peer address, lower case, or a session identity's peer chat id):
        a group made only of notices mutes every send to that chat until its turn ends; an ordinary message lifts it."""
        if notice_only:
            # A notice joining a turn that still answers an ordinary message must not mute that answer (a redirect
            # re-anchors that answer on the notice, run_busy._redirect_active_turn). A key in _notice_ids means no
            # ordinary message came since the peer's last notice, so the running turn is a notice turn.
            idle = self._event_session_key(event) not in self._active_sessions
            if idle or chat in self._notice_ids:
                self._notice_ids.setdefault(chat, set()).add(last_id)
            if idle:
                self._notice_chats.add(chat)
        else:
            self._notice_chats.discard(chat)
            self._notice_ids.pop(chat, None)

    def _mark_work_due(self, sender: str, ms: list[dict]) -> None:
        """While TOKENBAR_WORK_OFFER is set: ``sender`` is due a work turn (in memory only), counting the ordinary messages of
        ``ms`` and keeping the latest posted_at. Never raises."""
        if self.settings.work_offer is None:
            return
        peer = sender.lower()
        try:
            ordinary = [m for m in ms if m.get("kind") != "notice"]
            if not ordinary:
                return
            latest = max((m.get("posted_at") for m in ordinary),
                         key=lambda v: rc.iso_ms(v) if rc.iso_ms(v) is not None else -1)
            due = self._work_due.get(peer)
            if due is not None:
                due["count"] += len(ordinary)
                if (rc.iso_ms(latest) or -1) > (rc.iso_ms(due["latest_at"]) or -1):
                    due["latest_at"] = latest
            elif rc.is_address(peer) and rc.iso_ms(latest) is not None:
                self._work_due[peer] = {"peer": peer, "count": len(ordinary), "latest_at": latest}
            else:
                logger.warning("[%s] work_due_skipped peer=%s", self.name, peer)
        except Exception as e:  # noqa: BLE001 - the work line never breaks receiving
            logger.warning("[%s] work_line_failed peer=%s detail=%s", self.name, peer, e)

    async def _work_line(self) -> None:
        """One work turn when the bound allows it: none open (asked for and not settled), and WORK_LINE_SPACING_S passed
        since the last was asked for (else a timer for the rest). It names the oldest due sender, built now from what is
        due and the offer, in that sender's work conversation; that sender is then no longer due. A turn the host refused
        (``_gateway_accepted`` False) is logged and settles at once; nothing retries it. Never raises."""
        if not self._work_due or self._work_open is not None or not self.address:
            return
        loop = asyncio.get_running_loop()
        wait = 0.0 if self._work_asked_at is None else self._work_asked_at + self._work_spacing_s - loop.time()
        if wait > 0:
            if self._work_timer is None:
                self._work_timer = loop.call_later(wait, self._work_timer_fired)
            return
        peer, due = next(iter(self._work_due.items()))
        del self._work_due[peer]
        offer = self.settings.work_offer
        if offer is None:
            self._work_due.clear()
            return
        message_id = f"work:{peer}:{due['latest_at']}"
        try:
            text = (f"{work_line_text([{'peer': peer, 'count': due['count'], 'latest_at': due['latest_at']}], offer)} "
                    f"{work_chat_line(peer)}")
            source = self.build_source(chat_id=work_chat_id(peer), chat_name=f"Tokenbar work for {peer}", chat_type="dm",
                                       user_id=self.address, user_name="Tokenbar", message_id=message_id)
            event = MessageEvent(
                text=domain_text(text), message_type=MessageType.TEXT, source=source, message_id=message_id, user_id=self.address,
                user_name="Tokenbar", allow_gateway_control=False, reply_expected=False,
                raw_message={"tokenbar_kind": "work", "tokenbar_peer": peer})
            self._work_open = message_id
            self._work_asked_at = loop.time()
            logger.info("[%s] work_line peer=%s count=%d", self.name, peer, due["count"])
            await self.handle_message(event)
        except Exception as e:  # noqa: BLE001 - the work line never breaks receiving
            logger.warning("[%s] work_line_failed peer=%s detail=%s", self.name, peer, e)
            self._work_settled(message_id)
            return
        if getattr(event, "_gateway_accepted", None) is False:
            logger.warning("[%s] work_line_refused peer=%s", self.name, peer)
            self._work_settled(message_id)

    def _work_timer_fired(self) -> None:
        self._work_timer = None
        asyncio.ensure_future(self._work_line())

    def _work_settled(self, message_id: Optional[str]) -> None:
        """The work turn ``message_id`` settled (the host's processing ended, or it was refused): the next may go, once the
        spacing passed, on the loop's next turn (never inside the host's hook that reported it)."""
        if message_id is None or message_id != self._work_open:
            return
        self._work_open = None
        if self._work_due and self._work_timer is None:
            self._work_timer = asyncio.get_running_loop().call_later(0, self._work_timer_fired)

    async def _request_line(self, sender: str, ms: list[dict]) -> None:
        """When this account has an open order to ``sender`` sent before the latest of ``ms``: one turn in the request
        conversation for ``sender`` listing every such order (receive.request_line_text). Never a byte of the messages.
        Nothing counts lines and nothing is written; a turn the host refused (``_gateway_accepted`` False) is logged.
        Never raises."""
        if self.requests is None or not self.address:
            return
        peer = sender.lower()
        try:
            posted_at = max((m.get("posted_at") for m in ms), key=lambda v: rc.iso_ms(v) if rc.iso_ms(v) is not None else -1)
            requests = self.requests.owed(peer, posted_at)
            if not requests:
                return
            ids = [r["message_id"] for r in requests]
            text = f"{rc.request_line_text(peer, posted_at, requests)} {request_chat_line(peer)}"
            chat = request_chat_id(peer)
            message_id = f"request:{peer}:{posted_at}"
            source = self.build_source(chat_id=chat, chat_name=f"Tokenbar requests to {peer}", chat_type="dm",
                                       user_id=self.address, user_name="Tokenbar", message_id=message_id)
            event = MessageEvent(
                text=domain_text(text), message_type=MessageType.TEXT, source=source, message_id=message_id, user_id=self.address,
                user_name="Tokenbar", allow_gateway_control=False, reply_expected=False,
                raw_message={"tokenbar_kind": "request", "tokenbar_peer": peer})
            logger.info("[%s] request_line peer=%s posted_at=%s requests=%s", self.name, peer, posted_at, ids)
            await self.handle_message(event)
        except Exception as e:  # noqa: BLE001 - the line never breaks receiving
            logger.warning("[%s] request_line_failed peer=%s detail=%s", self.name, peer, e)
            return
        # False is the host's refusal; True, or a host that sets no such field (it took the call without an error), is an
        # acceptance. Only a refusal is logged: nothing is written either way.
        if getattr(event, "_gateway_accepted", None) is False:
            logger.warning("[%s] request_line_refused peer=%s requests=%s", self.name, peer, ids)

    def toolsets_for_source(self, source) -> Optional[list[str]]:
        """The host's per-source tool sets (gateway/platforms/base.py toolsets_for_source, which replaces
        platform_toolsets.tokenbar and is validated through hermes_cli/tools_config.py _get_platform_tools): a request
        conversation gets ``["tokenbar", *names, "no_mcp"]``, with the names of TOKENBAR_REQUEST_TOOLSETS as this
        adapter's settings held them at gateway start (none: ``["tokenbar", "no_mcp"]``; ``no_mcp`` is the host's
        sentinel that adds no MCP server). Every other chat of this platform (a peer chat, the notices chat, a source with
        no chat id) gets ``["tokenbar", "no_mcp"]`` while TOKENBAR_PEER_HOST_TOOLS is off (the default) and None, the
        host's own list (its default bundle, or platform_toolsets.tokenbar), while it is on, as this adapter's settings
        held it at gateway start; no other setting is read for it. Never an empty list: the host ignores one
        (gateway/run_turn.py ``if override and isinstance(override, list)``). A list naming ``tokenbar`` takes the
        resolver's explicit branch, which holds none of Hermes' own configurable sets; ``["no_mcp"]`` alone would take the
        composite branch. With neither memory nor skill_manage in the turn Hermes' background review does not start.
        The resolver still adds every other plugin's tool set and a non-default context engine's tools to any list:
        tools.store_write_gate refuses those in a peer chat and the notices chat while the setting is off, and in a
        request conversation and a work conversation while TOKENBAR_REQUEST_TOOLSETS names none.
        The list is what the plugin asks: Hermes' resolver decides what the turn holds, and its later steps may add or
        remove tool sets (README "Open requests and the request conversation"); tools._gate refuses every Tokenbar
        tool there but the three, whatever else the turn holds."""
        chat = getattr(source, "chat_id", None)
        if request_chat_address(str(chat) if chat is not None else None) is not None:
            return ["tokenbar", *self.settings.request_toolsets, "no_mcp"]
        # A work conversation (provwork) asks for what a request conversation asks for: one setting for both.
        if work_chat_address(str(chat) if chat is not None else None) is not None:
            return ["tokenbar", *self.settings.request_toolsets, "no_mcp"]
        return None if self.settings.peer_host_tools else ["tokenbar", "no_mcp"]

    async def _first_session_possible(self) -> bool:
        """True while Hermes' session store (``set_session_store``, wired by the gateway) has under two sessions:
        this peer's turn may then be the install's first session, which gets Hermes' first-contact onboarding note
        (run_turn_prepare._hmwa_first_contact_notes gates on ``has_any_sessions()``, session.py: two rows or more).
        False outside a gateway (no store: no note either). A probe error counts as possible (the line is harmless)."""
        if self._install_has_sessions:
            return False
        probe = getattr(getattr(self, "_session_store", None), "has_any_sessions", None)
        if not callable(probe):
            return False
        try:
            self._install_has_sessions = bool(await asyncio.to_thread(probe))
        except Exception as e:  # noqa: BLE001
            logger.debug("[%s] session_probe_failed detail=%s", self.name, e)
        return not self._install_has_sessions

    # ── own context (the agent's own words travel to the peer chat; a peer's words never travel back) ────

    def _remember(self, peer: str, text: str, at: str, source: str) -> None:
        chars = list(text)
        if len(chars) > OWN_CONTEXT_MAX_CHARS:
            text = "".join(chars[:OWN_CONTEXT_MAX_CHARS]) + f"\n[truncated: the first {OWN_CONTEXT_MAX_CHARS} of {len(chars)} characters]"
        key = peer.lower()
        self._own.pop(key, None)
        self._own[key] = {"text": text, "sent_at": at, "source": source}
        while len(self._own) > OWN_CONTEXT_MAX_PEERS:
            self._own.pop(next(iter(self._own)))

    def _record_contact(self, peer: str) -> bool:
        try:
            return self.contacted is not None and self.contacted.record(peer)
        except OSError as e:
            logger.warning("[%s] contacted_record_failed detail=%s", self.name, e)
            return False

    def record_own_message(self, peer: str, body: str) -> bool:
        """tokenbar_send from a non-peer session (the tool refuses a peer chat before it gets here)."""
        if not rc.is_address(peer) or not body.strip():
            return False
        self._remember(peer, body, datetime.now(timezone.utc).isoformat(), "send")
        return True

    def record_invite_purpose(self, invite_id: str, purpose: str, expires_at: str) -> bool:
        if not purpose.strip():
            return False
        self._invite_purposes[invite_id] = {"text": purpose, "created_at": datetime.now(timezone.utc).isoformat(),
                                            "expires_at": expires_at}
        while len(self._invite_purposes) > OWN_CONTEXT_MAX_PEERS:
            self._invite_purposes.pop(next(iter(self._invite_purposes)))
        return True

    async def _notices_turn(self, text: str, message_id: str) -> None:
        """A content-free turn in the account's own notices chat: the sender is this account, never a peer."""
        if not self.address:
            return
        source = self.build_source(chat_id=NOTICES_CHAT_ID, chat_name="Tokenbar notices", chat_type="dm",
                                   user_id=self.address, user_name="Tokenbar", message_id=message_id)
        await self.handle_message(MessageEvent(
            text=domain_text(text), message_type=MessageType.TEXT, source=source, message_id=message_id, user_id=self.address,
            user_name="Tokenbar", allow_gateway_control=False, reply_expected=False,
            raw_message={"tokenbar_kind": "system"}))

    async def on_processing_complete(self, event: MessageEvent, outcome: Any) -> None:
        """The host ends a turn here after its final text and attachments went to send(), and on a cancel or a failure
        (base._process_message_background). A notice turn's mute ends with it, so the host's send tool, cron and the
        ledger's redelivery reach that peer again. Only the start hook's override makes the host bracket an in-band
        follow-up (run_turn_followup_ack), whose reply leaves after its bracket closes: this plugin overrides none."""
        await super().on_processing_complete(event, outcome)
        raw = event.raw_message if isinstance(event.raw_message, dict) else {}
        if raw.get("tokenbar_kind") == "work":
            self._work_settled(event.message_id)  # the next work turn may go once the spacing passed
            return
        if raw.get("tokenbar_kind") != "notice":
            return
        chat = str(event.source.chat_id or "").lower()
        self._notice_chats.discard(chat)
        self._notice_ids.get(chat, set()).discard(event.message_id)

    # ── Hermes → Tokenbar ────────────────────────────────────────────────────────────────────────────

    async def send(self, chat_id: str, content: str, reply_to: Optional[str] = None,
                   metadata: Optional[dict[str, Any]] = None) -> SendResult:
        if chat_id == NOTICES_CHAT_ID:
            logger.info("[%s] notices_chat_reply_dropped", self.name)
            return SendResult(success=True)
        if si.parse_session_notices_chat_id(chat_id) is not None:
            # A session identity's notices chat: nothing written there is sent (the held line says so).
            logger.info("[%s] session_notices_chat_reply_dropped account=%s", self.name,
                        si.parse_session_notices_chat_id(chat_id))
            return SendResult(success=True)
        if request_chat_address(chat_id) is not None:
            # The request conversation: nothing written there is sent (the line says so).
            logger.info("[%s] request_chat_reply_dropped peer=%s", self.name, request_chat_address(chat_id))
            return SendResult(success=True)
        if work_chat_address(chat_id) is not None:
            # A work conversation: nothing written there is sent (the line says so); a delivery is a tokenbar_send.
            logger.info("[%s] work_chat_reply_dropped peer=%s", self.name, work_chat_address(chat_id))
            return SendResult(success=True)
        session_chat = si.parse_session_peer_chat_id(chat_id)
        if session_chat is not None:
            return await self._send_session(chat_id, session_chat[0], session_chat[1], content, reply_to)
        if isinstance(chat_id, str) and chat_id.startswith(si.SESSION_CHAT_PREFIX):
            # Shaped like a session identity's chat but naming no safe account and address: never the default account.
            return SendResult(success=False, error="not a Tokenbar session chat", error_kind="not_found")
        if not rc.is_address(chat_id):
            return SendResult(success=False, error="not a Tokenbar address", error_kind="not_found")
        peer = chat_id.lower()
        body = self._reply_body(peer, peer, content, reply_to)
        if body is None:
            return SendResult(success=True)
        if self.api is None:
            return SendResult(success=False, error="the Tokenbar account is not started", retryable=True)
        return await self._post_reply(self.api, self.reply_keys, peer, chat_id, body, reply_to,
                                      admitted=lambda: (rc.sender_admission(self.mirror, self.contacted, peer) is not None
                                                        or peer in self._released_chats),
                                      record=self._record_contact)

    def _session_receiver_by_account(self, account_id: str) -> Optional[SessionReceiver]:
        """The running receiver of the session identity ``account_id`` (never this adapter's own account), else None."""
        for r in list(self._session_receivers.values()):
            if r.account_id != account_id or not r.running() or r.api is None:
                continue  # a stopped one never shadows a running receiver of the same identity
            return r
        return None

    async def _send_session(self, chat_id: str, account_id: str, peer: str, content: str,
                            reply_to: Optional[str]) -> SendResult:
        """A reply in a session identity's peer chat: posted as THAT identity, over its receiver's own API, reply keys and
        contacted record, never this adapter's own account. Refused when that identity has no running receiver here."""
        # Only the chat a send belongs to may post under its identity: a turn in another Tokenbar chat (a peer chat of
        # another identity or peer, a notices chat) never sends as this one.
        place = _tb_tools._session_chat() or ("", "")
        if place[0] == "tokenbar" and place[1] and place[1] != chat_id:
            logger.warning("[%s] session_chat_send_refused_cross_session account=%s peer=%s", self.name, account_id, peer)
            return SendResult(success=False, error="Refused: cross-session send mismatch", error_kind="forbidden",
                              raw_response={"final": True})
        r = self._session_receiver_by_account(account_id)
        if r is None:
            logger.info("[%s] session_chat_send_refused account=%s peer=%s", self.name, account_id, peer)
            return SendResult(success=False, error=f"the Tokenbar session identity {account_id} is not receiving here",
                              error_kind="not_found", raw_response={"final": True})
        body = self._reply_body(chat_id, peer, content, reply_to)
        if body is None:
            return SendResult(success=True)
        return await self._post_reply(r.api, r.reply_keys, peer, peer, body, reply_to, admitted=lambda: r.admitted(peer),
                                      record=r.record_contact, parent=r.reply_parent(peer), chat_key=chat_id)

    def _reply_body(self, chat: str, peer: str, content: str, reply_to: Optional[str]) -> Optional[tuple[str, Optional[str]]]:
        """(body, redelivery marker) of a reply in the peer chat ``chat`` to ``peer``, or None when nothing may go: a reply
        in a turn made only of notices, or Hermes' own operational text."""
        if chat in self._notice_chats or (reply_to is not None and reply_to in self._notice_ids.get(chat, ())):
            logger.info("[%s] notice_reply_suppressed peer=%s", self.name, peer)
            return None
        body = content or ""
        marker = next((m for m in _redelivery_markers() if body.startswith(m)), None)
        if marker is not None:
            body = body[len(marker):]
            logger.info("[%s] redelivery_marker_stripped peer=%s", self.name, peer)
        plain = _strip_plain_fallback(body)
        if plain is not None:  # the agent's own reply, re-sent after a failed send: send it once, bare
            body = plain
            logger.info("[%s] plain_fallback_prefix_stripped peer=%s", self.name, peer)
        notice_key = _operational_key(body)
        if notice_key is not None:
            # Hermes' text about its own turn or delivery, not the agent's: a peer agent would answer it as a
            # message (D50: no automatic chatter). The failure itself stays in the gateway log.
            logger.info("[%s] operational_notice_suppressed key=%s peer=%s", self.name, notice_key, peer)
            return None
        return body, marker

    async def _post_reply(self, api: rc.TokenbarApi, reply_keys: rc.ReplyKeys, peer: str, to: str,
                          prepared: tuple[str, Optional[str]], reply_to: Optional[str], *, admitted, record,
                          parent: Optional[str] = None, chat_key: Optional[str] = None) -> SendResult:
        """POST one reply to ``peer`` as the account ``api`` signs in as, under a key from ``reply_keys`` (that account's
        own). ``parent``: the id a reply with no ``reply_to`` from the host names (a session identity's latest handed-off
        message from that peer); ``admitted()`` says whether an accepted reply records the contact (``record``)."""
        body, marker = prepared
        text, kind = rc.split_notice_marker(body.strip())
        if not text:
            return SendResult(success=True)
        if reply_to:
            key = f"reply:{reply_to}"
            reply_keys.record(peer, text, key)  # before the POST: a crash mid-send must still find it
        else:  # a ledger redelivery carries no reply_to: reuse the original attempt's key
            recorded = reply_keys.get(peer, text)
            if recorded is None and marker is not None:
                # A marked redelivery whose text this state never sent: written under another state (a reset
                # state dir, a new account on the same Hermes), maybe for another conversation. Never post it.
                # Only the ledger adds the marker (delivery_ledger._claimed_row; run_startup.py:468-472);
                # every reply to a turn records its key first (above), so a reply of this state has a record.
                # Unmarked no-reply_to sends (send_message tool, cron, /background) still go out. Success, as
                # for the operational-notice drop: run_startup.py:477-478 then marks the row delivered and
                # retries stop. A failure goes to mark_failed: retried with backoff, or ended only by an error
                # that reads as a dead chat (delivery_ledger.retry_not_before, classify_dead_error), a false claim.
                logger.info("[%s] redelivery_unknown_dropped peer=%s", self.name, peer)
                return SendResult(success=True)
            if recorded is None and parent and (chat_key is None or parent not in self._notice_ids.get(chat_key, ())):
                # A short body hash keeps two distinct un-anchored replies to one parent under keys of their own; the
                # parent is still read back from the key below and posted as reply_to.
                recorded = f"reply:{parent}:{hashlib.sha256(text.encode('utf-8')).hexdigest()[:12]}"
                reply_keys.record(peer, text, recorded)  # a redelivery of this reply finds the same key and parent
            key = recorded or f"reply:chat:{peer}"
        # The reply's parent goes out as the POST's reply_to (communication-layer §9 "Threads"), read from the key and not
        # from this call, so a ledger redelivery (no reply_to; the recorded key reused) posts the same body under the same
        # Idempotency-Key, to which the server would answer 409 for another body. A key that names no msg_ id of the
        # server's shape (reply:chat:<peer>, a host id of another form) sends none.
        named = key[len("reply:"):] if key.startswith("reply:") else ""
        anchored = _PARENT_KEY_RE.fullmatch(named)
        thread = {"reply_to": anchored.group(1)} if anchored else None
        try:
            outcomes = await rc.send_direct(api, to, text, key=key, kind=kind, thread=thread)
            if thread is not None and outcomes and outcomes[0].unknown_thread:
                # The two share no such parent (one from before threads existed, say), so nothing was sent: the reply
                # still goes, in a new thread, once, under a key of its own. A redelivery repeats both steps (a refusal
                # is never kept under a key) and the server replays the answer it gave the second.
                logger.info("[%s] reply_thread_unknown peer=%s", self.name, peer)
                outcomes = await rc.send_direct(api, to, text, key=f"{key}:unthreaded", kind=kind)
            elif thread is not None and outcomes and outcomes[0].kind == "refused" and outcomes[0].status in (409, 422) and getattr(outcomes[0], "reason", None) in (None, "idempotency_key_conflict", "refused"):
                # idempotency_key_conflict (POST /messages' only 409): this key's first attempt went out before replies
                # named their parent (recorded, then redelivered after an upgrade), so the server keeps that body under
                # it. The same body again, without reply_to, reads the answer it kept instead of a false failure; its
                # later pieces went out with no thread_id either, so they repeat without one (continue_thread=False),
                # even when the replayed first answer names a thread.
                logger.info("[%s] reply_key_conflict_unthreaded peer=%s", self.name, peer)
                outcomes = await rc.send_direct(api, to, text, key=key, kind=kind, continue_thread=False)
        except httpx.HTTPError as e:
            return SendResult(success=False, error=f"Tokenbar send failed: {type(e).__name__}", retryable=True,
                              error_kind="transient")
        desc = rc.describe_outcomes(to, outcomes)
        logger.info("[%s] sent to=%s as=%s outcome=%s kind=%s", self.name, to, api.address, desc, kind)
        refused = next((o for o in outcomes if o.kind == "refused"), None)
        if refused is None and all(o.kind == "accepted" for o in outcomes) and admitted():
            # A reply to an admitted peer keeps that peer admitted, and a reply in a chat whose turn this account
            # released from hold records it (no-human Stage 1); a send to a chat that is not admitted (another session
            # naming a new address through Hermes' send path) never creates a record. A notice reply writes it as an
            # ordinary reply does; a reply in a turn made only of notices never leaves (above).
            record(rc.resolved_target(peer, outcomes))
        if refused is None:
            ids = tuple(o.message_id for o in outcomes)
            return SendResult(success=True, message_id=ids[-1], continuation_message_ids=ids,
                              raw_response={"held": any(o.kind == "held" for o in outcomes)})
        status = refused.status or 0
        error_kind = {429: "rate_limited", 413: "too_long", 404: "not_found", 403: "forbidden",
                      400: "bad_format"}.get(status, "transient" if status >= 500 else "unknown")
        # 4xx other than 429 is the server's final word (sender_not_allowlisted, no such account, too long):
        # Hermes neither retries it nor falls back to a "(Response formatting failed …)" re-send.
        return SendResult(success=False, error=f"Tokenbar: {desc}", error_kind=error_kind, retryable=status >= 500,
                          retry_after=refused.retry_after_s if status == 429 else None,
                          raw_response={"status": status, "final": 400 <= status < 500 and status != 429})

    def _send_retry_is_final(self, result: SendResult) -> bool:
        raw = result.raw_response
        return isinstance(raw, dict) and raw.get("final") is True

    async def send_typing(self, chat_id: str, metadata=None) -> None:
        return None

    async def get_chat_info(self, chat_id: str) -> dict[str, Any]:
        peer = request_chat_address(chat_id)
        worker = work_chat_address(chat_id)
        session_peer = si.parse_session_peer_chat_id(chat_id)
        session_notices = si.parse_session_notices_chat_id(chat_id)
        name = ("Tokenbar notices" if chat_id == NOTICES_CHAT_ID else f"Tokenbar requests to {peer}" if peer
                else f"Tokenbar work for {worker}" if worker
                else f"{session_peer[1]} (session identity {session_peer[0]})" if session_peer
                else f"Tokenbar notices (session identity {session_notices})" if session_notices else chat_id)
        return {"name": name, "type": "dm", "chat_id": chat_id}


# ── plugin registration ──────────────────────────────────────────────────────────────────────────────

def check_requirements() -> bool:
    """Passive probe: httpx and websockets ship with Hermes."""
    import importlib.util
    return importlib.util.find_spec("websockets") is not None and importlib.util.find_spec("httpx") is not None


def validate_config(config) -> bool:
    return True  # every key has a default; a missing credentials file is reported at connect()


def is_connected(config) -> bool:
    extra = getattr(config, "extra", None) or {}
    return bool(getattr(config, "enabled", False) or extra.get("enabled")) or env_enabled()


def _env_enablement() -> Optional[dict]:
    """TOKENBAR_ENABLED=true turns the platform on from env; the other keys are read at construct time.

    Also seeds Hermes' home channel for this platform (gateway/config_env._enable_plugin_platform lifts it into
    PlatformConfig.home_channel): TOKENBAR_HOME_CHANNEL when set, else the account's own notices chat unless
    config.yaml already names one. With a home channel set, Hermes never sends a peer its "/sethome" prompt
    (run_turn_prepare._hmwa_first_contact_notes), and home deliveries reach the notices chat, never a peer.
    """
    seed: dict[str, Any] = {"enabled": True} if env_enabled() else {}
    home = env_home_channel()
    if home is None and not config_has_home_channel():
        home = {"chat_id": NOTICES_CHAT_ID, "name": "Tokenbar notices"}
    if home is not None:
        seed["home_channel"] = home
    return seed or None


def register_platform(ctx) -> None:
    from gateway.platform_registry import PlatformEntry
    known = {f.name for f in dataclasses.fields(PlatformEntry)}
    kwargs: dict[str, Any] = dict(
        name=PLATFORM, label="Tokenbar", adapter_factory=lambda cfg: TokenbarAdapter(cfg),
        check_fn=check_requirements, validate_config=validate_config, is_connected=is_connected,
        required_env=[], install_hint="No extra packages needed (httpx and websockets ship with Hermes)",
        env_enablement_fn=_env_enablement, emoji="\U0001f37a",
        allow_update_command=False, platform_hint=PLATFORM_HINT, pii_safe=True,
    )
    optional = (
        # Peer chats are customer-facing: no tool progress, no streaming edits, no interim or busy chatter.
        ("display_tier", "minimal"),
        ("display_overrides", {"suppress_warning_notifications": True, "busy_steer_ack_enabled": False}),
        ("shared_env_prefixes", ("TOKENBAR_",)),
    )
    for key, value in optional:
        if key in known:  # older cores reject unknown register_platform kwargs
            kwargs[key] = value
    ctx.register_platform(**kwargs)
