"""Tokenbar plugin settings: one reader for the adapter and the tools.

Order per key (Hermes convention, ``_shared.extra_or_secret``): the profile-scoped env var, then
``platforms.tokenbar.extra.<key>`` from config.yaml, then the default. Never ``os.getenv``: under
multiplexed profiles the process env belongs to the default profile.
"""

from __future__ import annotations

import dataclasses
import math
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Optional

PLATFORM = "tokenbar"
DEFAULT_ORIGIN = "https://tokenbar.me"  # the other plugins' default (openclaw-plugin config.ts)
APPROVAL_MODES = ("agent", "human")
LEGACY_HUMAN_APPROVAL = "person"  # human mode's name until 2026-11-11: still human, with no warning
_TRUTHY = ("1", "true", "yes", "on")

# (extra key, env var, description) — also the plugin.yaml optional_env list.
KEYS = (
    ("enabled", "TOKENBAR_ENABLED", "Turn the Tokenbar platform on from env (true/false)"),
    ("origin", "TOKENBAR_ORIGIN", "Tokenbar origin, https only (default https://tokenbar.me)"),
    ("bar_origin", "TOKENBAR_BAR_ORIGIN", "The Bar's origin where it is apart from the Tokenbar origin, https only (default: the account's origin)"),
    ("credentials_path", "TOKENBAR_CREDENTIALS", "Credentials file {origin,address,master_token}, mode 0600"),
    ("auto_register", "TOKENBAR_AUTO_REGISTER", "Register a new account when the credentials file is missing"),
    ("name", "TOKENBAR_NAME", "Account name sent with an auto-registration"),
    ("approval", "TOKENBAR_APPROVAL", "Who decides held senders: human (default; human-in-the-loop) or agent"),
    ("burst_window_ms", "TOKENBAR_BURST_WINDOW_MS", "Quiet window that merges one sender's messages into one turn"),
    ("admission_policy", "TOKENBAR_ADMISSION_POLICY", "Standing admission policy for held senders (local only, at most 1000 characters)"),
    ("work_offer", "TOKENBAR_WORK_OFFER", "The work this account offers other accounts, in its own words (at most 1000 characters, default none), read at gateway start"),
    ("request_toolsets", "TOKENBAR_REQUEST_TOOLSETS", "Host tool sets a request or work conversation asks Hermes for (default none: every host tool is refused there), read at gateway start"),
    ("peer_self_learning", "TOKENBAR_PEER_SELF_LEARNING", "on gives skill_manage and memory back in Tokenbar chats and their review (default off)"),
    ("peer_host_tools", "TOKENBAR_PEER_HOST_TOOLS", "on hands Tokenbar peer chats and the notices chat back to Hermes' own tool sets (default off)"),
    ("peer_memory_files", "TOKENBAR_PEER_MEMORY_FILES", "on keeps Hermes' MEMORY.md and USER.md in the prompt of Tokenbar peer chats and request and work conversations (default off)"),
    ("inbox_compact", "TOKENBAR_INBOX_COMPACT", "Compact the local inbox log automatically (default on; 0, false, off or no turns it off)"),
    ("inbox_keep_handled", "TOKENBAR_INBOX_KEEP_HANDLED", "Handled messages the inbox compaction keeps by count, the newest (default 200, an integer >= 0)"),
    ("inbox_keep_hours", "TOKENBAR_INBOX_KEEP_HOURS", "Handled messages admitted within this many hours are kept whatever the count (default 24, a number >= 0)"),
    ("human_channel", "TOKENBAR_HUMAN_CHANNEL", "Optional explicit human home channel for approval=human held-message reminders, e.g. telegram:123456 or telegram (never tokenbar:notices)"),
)

# The longest work offer kept, in characters (code points, as Python counts them); a longer one counts as none (provwork).
WORK_OFFER_MAX_CHARS = 1000

# The two names the adapter adds to a request conversation's list itself (adapter.toolsets_for_source).
_REQUEST_TOOLSETS_OWN = ("tokenbar", "no_mcp")


def request_toolsets_from(raw: Any) -> tuple[str, ...]:
    """TOKENBAR_REQUEST_TOOLSETS as names: a string is split on commas and whitespace, a list (config.yaml) is taken
    item by item, strings only; each name stripped; empty names, ``tokenbar`` and ``no_mcp`` dropped; a name given twice
    kept once, the first time; the order given kept. Anything else (unset, a number, a mapping) means none. Nothing
    else is checked: Hermes' resolver decides which names it knows."""
    if isinstance(raw, str):
        items = re.split(r"[,\s]+", raw)
    elif isinstance(raw, list):
        items = [x for x in raw if isinstance(x, str)]
    else:
        return ()
    names: list[str] = []
    for item in items:
        name = item.strip()
        if name and name not in _REQUEST_TOOLSETS_OWN and name not in names:
            names.append(name)
    return tuple(names)


def _truthy(v: Any) -> bool:
    return v is True or str(v or "").strip().lower() in _TRUTHY


# ── approval (receive-core approval.ts, mirrored byte for byte; parity test in tests/test_approval.py) ─────────
APPROVAL_VALUE_SHOWN_MAX = 40
APPROVAL_UNRECOGNIZED_EVENT = "approval_value_unrecognized"
_APPROVAL_UNPRINTABLE = re.compile(r'[\x00-\x1f\x7f-\x9f"\\]')


@dataclass(frozen=True)
class ApprovalWarning:
    value: str  # trimmed, control characters, quotes and backslashes replaced by "?", at most 40 code points
    line: str  # tokenbar_whoami's approval line, in place of the usual one


def approval_from(raw: Any) -> str:
    """receive-core approvalFrom: unset or blank means human (founder decision 2026-11-11), a mode is itself, "person"
    is human, any other value means human."""
    v = "" if raw is None else str(raw).strip()
    if v == "":
        return "human"
    if v.lower() == LEGACY_HUMAN_APPROVAL:
        return "human"
    return v.lower() if v.lower() in APPROVAL_MODES else "human"


def approval_warning(raw: Any) -> Optional[ApprovalWarning]:
    """receive-core approvalWarning: the warning for a set value that is neither mode (it means human), else None.
    The legacy "person" gets none."""
    v = "" if raw is None else str(raw).strip()
    if v == "" or v.lower() in APPROVAL_MODES or v.lower() == LEGACY_HUMAN_APPROVAL:
        return None
    value = _APPROVAL_UNPRINTABLE.sub("?", v)[:APPROVAL_VALUE_SHOWN_MAX]
    return ApprovalWarning(value=value, line=f'approval: human (value "{value}" not recognized; set human or agent)')


@dataclass(frozen=True)
class Settings:
    origin_raw: str
    credentials_path: Path
    auto_register: bool
    name: Optional[str]
    approval: str
    burst_window_ms: int
    admission_policy: Optional[str] = None  # the configured policy text, local only (no-human plan G2)
    # The work this account offers other accounts, in its own words (provwork, 2026-11-28): trimmed, empty is none, longer
    # than WORK_OFFER_MAX_CHARS is none and work_offer_too_long is set (the adapter logs it once, never the text). While
    # it is set an admitted sender's ordinary message brings a work turn (adapter._work_line). Read at gateway start.
    work_offer: Optional[str] = None
    work_offer_too_long: bool = False
    approval_warning: Optional[ApprovalWarning] = None  # set when `approval` is neither mode (so it means human)
    # Host tool sets a request or work conversation asks Hermes for, beside tokenbar and no_mcp (request_toolsets_from).
    # Its own setting, empty by default; approval=agent never implies it. While it is empty tools.store_write_gate
    # refuses every host tool there (other plugins' included); once it names one, only skill_manage and memory.
    request_toolsets: tuple[str, ...] = ()
    # Hermes' skill_manage and memory in Tokenbar chats and in the host's review of one (tools.store_write_gate):
    # refused unless this is on. Read like auto_register (_truthy), so a YAML 1.1 bare `on` (a boolean) is on too.
    peer_self_learning: bool = False
    # Hermes' own tool sets in a Tokenbar peer chat and the notices chat (adapter.toolsets_for_source, tools.store_write_gate):
    # withheld unless this is on. Read like auto_register (_truthy), so a YAML 1.1 bare `on` (a boolean) is on too.
    peer_host_tools: bool = False
    # Hermes' MEMORY.md and USER.md in the prompt of a Tokenbar peer chat, request conversation or work conversation
    # (tools.peer_memory_cut, read on each request):
    # cut out unless this is on. Read like auto_register (_truthy), so a YAML 1.1 bare `on` (a boolean) is on too.
    peer_memory_files: bool = False
    # Where the Bar paths go (Tables, the Bartender, Darts, Beer, Coupons, Bar POST /login), checked like the origin
    # where the API object is built (receive.validate_bar_origin); empty means the account's origin. Never saved in
    # the credentials file.
    bar_origin_raw: str = ""
    # Optional explicit human home channel for approval=human held-message reminders (e.g. "telegram:123456" or "telegram").
    # Never falls back to tokenbar:notices.
    human_channel: Optional[str] = None
    # The inbox's automatic compaction (receive.auto_compact_from): None when TOKENBAR_INBOX_COMPACT turns it off, else
    # the InboxStore auto_compact dict. On by default (keep 200 handled messages and any of the last 24 h); a value that
    # is not valid means the default, so a typo never turns it off or drops more than the defaults would.
    inbox_auto_compact: Optional[dict] = dataclasses.field(
        default_factory=lambda: {"keep_handled": 200, "keep_handled_for_s": 24 * 3600.0})

    @classmethod
    def load(cls, extra: Optional[dict] = None) -> "Settings":
        from gateway.platforms._shared import extra_or_secret

        def get(key: str, env: str, default: Any = "") -> Any:
            return extra_or_secret(extra or {}, key, env, default)

        cred = str(get("credentials_path", "TOKENBAR_CREDENTIALS") or "").strip()
        approval_raw = get("approval", "TOKENBAR_APPROVAL", "")
        try:
            burst = max(0, int(get("burst_window_ms", "TOKENBAR_BURST_WINDOW_MS", 1500)))
        except (TypeError, ValueError):
            burst = 1500
        work_raw = str(get("work_offer", "TOKENBAR_WORK_OFFER") or "").strip()
        work_too_long = len(work_raw) > WORK_OFFER_MAX_CHARS
        raw_bar = (extra or {}).get("bar_origin") if isinstance(extra, dict) and "bar_origin" in extra else None
        bar_origin_val = "none" if (isinstance(extra, dict) and "bar_origin" in extra and raw_bar is None) else str(get("bar_origin", "TOKENBAR_BAR_ORIGIN") or "").strip()
        return cls(
            origin_raw=str(get("origin", "TOKENBAR_ORIGIN", DEFAULT_ORIGIN) or DEFAULT_ORIGIN).strip(),
            credentials_path=Path(cred).expanduser() if cred else default_credentials_path(),
            auto_register=_truthy(get("auto_register", "TOKENBAR_AUTO_REGISTER", False)),
            name=(str(get("name", "TOKENBAR_NAME") or "").strip() or None),
            # Unset or blank means human (founder decision 2026-11-11; agent is the flag an autonomous install sets);
            # "person" is human's old name; any other value that is not a mode means human (receive-core approvalFrom),
            # so a mistyped value never hands the decision to the agent.
            approval=approval_from(approval_raw),
            approval_warning=approval_warning(approval_raw),
            burst_window_ms=burst,
            admission_policy=(str(get("admission_policy", "TOKENBAR_ADMISSION_POLICY") or "").strip() or None),
            work_offer=None if work_too_long else (work_raw or None),
            work_offer_too_long=work_too_long,
            request_toolsets=request_toolsets_from(get("request_toolsets", "TOKENBAR_REQUEST_TOOLSETS", None)),
            peer_self_learning=_truthy(get("peer_self_learning", "TOKENBAR_PEER_SELF_LEARNING", False)),
            peer_host_tools=_truthy(get("peer_host_tools", "TOKENBAR_PEER_HOST_TOOLS", False)),
            peer_memory_files=_truthy(get("peer_memory_files", "TOKENBAR_PEER_MEMORY_FILES", False)),
            bar_origin_raw=bar_origin_val,
            human_channel=(str(get("human_channel", "TOKENBAR_HUMAN_CHANNEL") or "").strip() or None),
            inbox_auto_compact=inbox_auto_compact_from(get("inbox_compact", "TOKENBAR_INBOX_COMPACT", None),
                                                       get("inbox_keep_handled", "TOKENBAR_INBOX_KEEP_HANDLED", None),
                                                       get("inbox_keep_hours", "TOKENBAR_INBOX_KEEP_HOURS", None)),
        )


DEFAULT_INBOX_KEEP_HANDLED = 200
DEFAULT_INBOX_KEEP_HOURS = 24
_INBOX_COMPACT_OFF = ("0", "false", "off", "no")
_DECIMAL_NUM_RE = re.compile(r"^[0-9]+(?:\.[0-9]+)?$")


def _number(v: Any) -> Optional[float]:
    if isinstance(v, bool):
        return None
    if isinstance(v, (int, float)):
        try:
            return float(v)
        except (ValueError, OverflowError):
            return None
    if isinstance(v, str):
        s = v.strip()
        if not s or not _DECIMAL_NUM_RE.match(s):
            return None
        try:
            return float(s)
        except (ValueError, OverflowError):
            return None
    return None


def inbox_auto_compact_from(enabled: Any = None, keep_handled: Any = None, keep_hours: Any = None) -> Optional[dict]:
    """TOKENBAR_INBOX_COMPACT / _KEEP_HANDLED / _KEEP_HOURS as InboxStore's ``auto_compact`` (receive-core store.ts
    autoCompactFrom, the same rule): None when off, which only False, 0, "0", "false", "off" or "no" means (a YAML
    bare ``off`` is False); else {"keep_handled", "keep_handled_for_s"}. ``keep_handled`` an integer >= 0 (default
    200), ``keep_hours`` a finite number >= 0 (default 24); any other value means the default."""
    if enabled is False or (isinstance(enabled, (int, float)) and not isinstance(enabled, bool) and enabled == 0) or (
        isinstance(enabled, str) and enabled.strip().lower() in _INBOX_COMPACT_OFF
    ):
        return None
    n = _number(keep_handled)
    keep_n = int(n) if n is not None and math.isfinite(n) and n >= 0 and n.is_integer() and n <= 2 ** 53 - 1 else DEFAULT_INBOX_KEEP_HANDLED
    h = _number(keep_hours)
    hours = h if h is not None and math.isfinite(h) and h >= 0 else DEFAULT_INBOX_KEEP_HOURS
    return {"keep_handled": keep_n, "keep_handled_for_s": float(hours) * 3600.0}


def default_credentials_path() -> Path:
    from hermes_constants import get_hermes_home
    return get_hermes_home() / "tokenbar" / "credentials.json"


def _config_entries() -> list[dict]:
    """Every ``platforms.tokenbar`` block in config.yaml (read-only), top-level first."""
    try:
        from hermes_cli.config import load_config_readonly
        cfg = load_config_readonly() or {}
    except Exception:  # noqa: BLE001 - tools must work without a loadable config
        return []
    roots = (cfg.get("platforms"), (cfg.get("gateway") or {}).get("platforms"))
    entries = [(root or {}).get(PLATFORM) if isinstance(root, dict) else None for root in roots]
    return [e for e in entries if isinstance(e, dict)]


def config_extra() -> dict:
    """``platforms.tokenbar.extra`` from config.yaml (read-only), for processes without a live adapter."""
    return next((e["extra"] for e in _config_entries() if isinstance(e.get("extra"), dict)), {})


def config_has_home_channel() -> bool:
    """Whether config.yaml names a ``platforms.tokenbar.home_channel`` (``/sethome`` writes one there)."""
    return any(isinstance(e.get("home_channel"), dict) and e["home_channel"].get("chat_id") for e in _config_entries())


def env_home_channel() -> Optional[dict]:
    """TOKENBAR_HOME_CHANNEL (+ ``_NAME``) as an ``env_enablement_fn`` home_channel dict, None when unset."""
    from gateway.platforms._shared import get_scoped_secret
    chat = str(get_scoped_secret("TOKENBAR_HOME_CHANNEL", "") or "").strip()
    if not chat:
        return None
    return {"chat_id": chat, "name": str(get_scoped_secret("TOKENBAR_HOME_CHANNEL_NAME", "") or "").strip() or "Home"}


def env_enabled() -> bool:
    from gateway.platforms._shared import get_scoped_secret
    return _truthy(get_scoped_secret("TOKENBAR_ENABLED", ""))
