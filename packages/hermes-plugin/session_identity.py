"""Per-session Tokenbar identities (P1-1): explicit, durable, isolated.

A Hermes session (a Telegram DM or forum topic, a Discord thread, a CLI session that survives --resume) has no Tokenbar
account of its own until it asks for one (tokenbar_account_register or "/tokenbar_account register [name]"); nothing here
registers on its own. Once it has one, ``session_bindings.json`` beside the default credentials file binds the session's
key to that account for good: the same session resumes the same identity weeks later or after a gateway restart, and every
Tokenbar tool and command it runs acts as that identity (tools._settings). Each identity keeps its own
``sessions/<id>/credentials.json`` (0600) and ``credentials.state/`` (0700), so no inbox, mirror, approval record, policy,
contacted or request record is shared. A session without a binding keeps the default account. Only the agent's own
sessions have a key: a Tokenbar chat, or one whose place cannot be read, never binds.
"""

from __future__ import annotations

import dataclasses
import errno
import fcntl
import hashlib
import json
import logging
import os
import re
import secrets
import stat
import time
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Iterator, Optional, Union

import httpx

from . import receive as rc
from .settings import PLATFORM, Settings

logger = logging.getLogger("hermes_plugins.tokenbar")

BINDINGS_FILE = "session_bindings.json"
BINDINGS_VERSION = 1
LOCK_FILE = "session_bindings.lock"
SESSIONS_DIR = "sessions"
CREDENTIALS_FILE = "credentials.json"
SAFE_ACCOUNT_ID_RE = re.compile(r"[a-z0-9][a-z0-9_-]{0,63}")  # fullmatch: one path segment, never "." or ".."
SESSION_KEY_MAX = 512
MAX_SESSION_BINDINGS = 64  # new registrations past this many bindings are refused
ACCOUNT_NAME_MAX = 200  # POST /register caps `name` at 200 characters, trimmed (identity-and-sso, 2026-11-17)
REGISTER_DESCRIPTION = "Hermes agent session (Tokenbar platform plugin)"
# The inbox reason of a message a session identity's receiver kept (adapter.SessionReceiver; tools.tokenbar_inbox).
SESSION_KEPT_REASON = "session_identity"
# C0 controls, DEL, C1 controls, LINE SEPARATOR and PARAGRAPH SEPARATOR (named, so the source stays ASCII).
_CONTROL_RE = re.compile("[\x00-\x1f\x7f-\x9f\N{LINE SEPARATOR}\N{PARAGRAPH SEPARATOR}]")

NOT_OWN_TEXT = ("Refused: a Tokenbar identity is bound only from the agent's own session, never from a Tokenbar chat; "
                "nothing was registered.")
NO_KEY_TEXT = ("Refused: this session has no key a Tokenbar identity can be bound to (no HERMES_SESSION_KEY, chat id or "
               "session id); nothing was registered.")
IMPORT_NOT_OWN_TEXT = ("Refused: a Tokenbar identity is imported only from the agent's own session, never from a Tokenbar "
                       "chat; nothing was imported.")
IMPORT_NO_KEY_TEXT = ("Refused: this session has no key a Tokenbar identity can be bound to (no HERMES_SESSION_KEY, chat "
                      "id or session id); nothing was imported.")
UNBIND_NOT_OWN_TEXT = ("Refused: a Tokenbar identity is unbound only from the agent's own session, never from a Tokenbar "
                       "chat; nothing was changed.")
UNBIND_NO_KEY_TEXT = ("Refused: this session has no key a Tokenbar identity can be bound to (no HERMES_SESSION_KEY, chat "
                      "id or session id); nothing was changed.")
BUSY_TEXT = "Refused: another Tokenbar registration is changing the session bindings right now; try again in a moment."
IMPORT_FILE_MAX_BYTES = 16 * 1024  # 16 KiB cap on --file credentials imports
IMPORT_TOKEN_MAX_CHARS = 512


class SessionIdentityError(rc.CredentialsError):
    """A session identity cannot be used or made; the text says why and never holds a secret or a session key."""


# ── where am I ───────────────────────────────────────────────────────────────────────────────────────

def _valid_part(value: str) -> bool:
    return bool(value) and len(value) <= SESSION_KEY_MAX and "\x00" not in value and not _CONTROL_RE.search(value)


def read_session_key(settings: Optional[Settings] = None, *, registering: bool = False) -> str:
    """The running session's durable key, typed so no two sources can collide, or "" when it has none that may bind.

    In this order: HERMES_SESSION_KEY as ``key:<key>``; ``["chat",<platform>,<chat id>,<thread id>]`` (compact JSON)
    for a session of another platform than tokenbar; HERMES_SESSION_ID (a CLI session that survives --resume) as
    ``sid:<id>``; else "". Never a key outside the agent's own session (tools.session_place() "own").

    "No key at all" is "". A key that cannot be read (the host's reader raised) or is invalid (longer than
    SESSION_KEY_MAX, holding NUL or another control character) raises SessionIdentityError where a binding could apply
    (the bindings file of ``settings`` exists) or while ``registering``: it never falls back to the default account
    silently. Elsewhere (no bindings, nothing to fall back from) it is "" as before."""
    from .tools import session_place  # tools imports this module
    if session_place() != "own":
        return ""
    strict = registering or (settings is not None and _bindings_present(settings))

    def bad(why: str) -> str:
        if strict:
            raise SessionIdentityError(f"Refused: this session's key {why}; no Tokenbar account is chosen for it "
                                       "(nothing falls back to the default account).")
        return ""
    try:
        from gateway.session_context import get_session_env

        def env_raw(name: str) -> str:
            return str(get_session_env(name, "") or "")

        raw_key, raw_platform, raw_chat = env_raw("HERMES_SESSION_KEY"), env_raw("HERMES_SESSION_PLATFORM"), env_raw("HERMES_SESSION_CHAT_ID")
        raw_thread, raw_sid = env_raw("HERMES_SESSION_THREAD_ID"), env_raw("HERMES_SESSION_ID")
    except Exception as e:  # noqa: BLE001 - an unreadable key never picks an account
        return bad(f"cannot be read ({type(e).__name__})")
    # Validate raw values BEFORE stripping so control chars like "alice\n" or "\t" never silently resolve to another key or fall through.
    for raw in (raw_key, raw_platform, raw_chat, raw_thread, raw_sid):
        if raw and any(ord(c) < 0x20 or ord(c) == 0x7F for c in raw):
            return bad("is not valid (contains a control character)")
    key, platform, chat = raw_key.strip(), raw_platform.strip().lower(), raw_chat.strip()
    thread, sid = raw_thread.strip(), raw_sid.strip()
    if key:
        return f"key:{key}" if _valid_part(key) else bad("is not valid (too long or a control character)")
    if platform and chat and platform != PLATFORM:
        if not all(_valid_part(v) for v in (platform, chat)) or (thread and not _valid_part(thread)):
            return bad("is not valid (too long or a control character)")
        return json.dumps(["chat", platform, chat, thread], separators=(",", ":"))
    if sid:
        return f"sid:{sid}" if _valid_part(sid) else bad("is not valid (too long or a control character)")
    return ""


# ── the binding registry ─────────────────────────────────────────────────────────────────────────────

def base_dir(settings: Settings) -> Path:
    return settings.credentials_path.parent


def bindings_path(settings: Settings) -> Path:
    return base_dir(settings) / BINDINGS_FILE


def sessions_root(settings: Settings) -> Path:
    return base_dir(settings) / SESSIONS_DIR


def _bindings_present(settings: Settings) -> bool:
    try:
        return os.path.lexists(bindings_path(settings))  # a dangling symlink counts: it is refused, never ignored
    except (OSError, ValueError):
        return True


def _no_follow() -> int:
    return getattr(os, "O_NOFOLLOW", 0)


def check_sessions_root(settings: Settings) -> Path:
    """``<base>/sessions`` as a real directory (never a symlink) at its canonical place; SessionIdentityError else."""
    root = sessions_root(settings)
    try:
        if root.is_symlink():
            raise SessionIdentityError(f"{root} is a symlink; session identities are not used through it")
        canonical = base_dir(settings).resolve() / SESSIONS_DIR
        if os.path.lexists(root) and root.resolve() != canonical:
            raise SessionIdentityError(f"{root} does not resolve to {canonical}; session identities are not used")
    except (OSError, ValueError, RuntimeError) as e:
        raise SessionIdentityError(f"{root} cannot be checked ({type(e).__name__})") from e
    return canonical


def load_bindings(settings: Settings) -> dict:
    """Every binding in session_bindings.json ({} when the file does not exist). Raises SessionIdentityError when it
    is a symlink (a dangling one too), cannot be read or is not version 1's shape: never read as empty, which would hand
    a bound session another account."""
    path = bindings_path(settings)
    try:
        if path.is_symlink():
            raise SessionIdentityError(f"the session bindings file {path} is a symlink; it is not used")
        fd = os.open(path, os.O_RDONLY | _no_follow())
    except FileNotFoundError:
        return {}
    except OSError as e:
        raise SessionIdentityError(f"the session bindings file {path} cannot be read ({type(e).__name__})") from e
    try:
        with os.fdopen(fd, "r", encoding="utf-8") as f:
            raw = f.read()
    except (OSError, ValueError) as e:
        raise SessionIdentityError(f"the session bindings file {path} cannot be read ({type(e).__name__})") from e
    try:
        data = json.loads(raw)
    except ValueError as e:
        raise SessionIdentityError(f"the session bindings file {path} is not valid JSON; it is kept as it is") from e
    if not (isinstance(data, dict) and data.get("version") == BINDINGS_VERSION and isinstance(data.get("bindings"), dict)):
        raise SessionIdentityError(f"the session bindings file {path} is not version {BINDINGS_VERSION} of its format")
    return data["bindings"]


def checked_binding(settings: Settings, rec: object) -> dict:
    """``rec`` with its ``credentials_path`` made canonical, when it names exactly
    ``<canonical base>/sessions/<account_id>/credentials.json`` for a safe account id, with no symlink on the way (not
    sessions/, not the account's directory, not the file) and no NUL in any field; else SessionIdentityError (a
    traversal, a symlink, a malformed entry). Never raises anything else, so one corrupt entry cannot stop the others."""
    if not isinstance(rec, dict):
        raise SessionIdentityError("a session binding is malformed")
    account_id, cred = rec.get("account_id"), rec.get("credentials_path")
    if not (isinstance(account_id, str) and SAFE_ACCOUNT_ID_RE.fullmatch(account_id)) or not isinstance(cred, str):
        raise SessionIdentityError("a session binding names no safe account id or credentials file")
    if any(isinstance(v, str) and "\x00" in v for v in rec.values()):
        raise SessionIdentityError(f"the session binding of {account_id} holds a NUL character; it is not used")
    try:
        root = check_sessions_root(settings)
        expected = root / account_id / CREDENTIALS_FILE
        if (not Path(cred).is_absolute() or Path(cred) != expected or (root / account_id).is_symlink()
                or expected.is_symlink() or expected.resolve() != expected):
            raise SessionIdentityError(f"the session binding of {account_id} points outside {root}; it is not used")
    except SessionIdentityError:
        raise
    except (OSError, ValueError, RuntimeError) as e:
        raise SessionIdentityError(f"the session binding of {account_id} cannot be resolved ({type(e).__name__})") from e
    return {**rec, "credentials_path": str(expected)}


def check_binding_matches(rec: dict, creds: rc.Credentials) -> None:
    """The credentials file a binding names holds that binding's account: the same address (case-insensitive) on the
    same canonical origin. SessionIdentityError else, before anything authenticates with it."""
    want_addr, want_origin = rec.get("address"), rec.get("origin")
    try:
        same_origin = (isinstance(want_origin, str)
                       and rc.validate_origin(want_origin) == rc.validate_origin(creds.origin))
    except rc.OriginError:
        same_origin = False
    if not (isinstance(want_addr, str) and want_addr.lower() == creds.address.lower() and same_origin):
        raise SessionIdentityError(
            f"the credentials file of the session binding {rc.one_line(str(rec.get('account_id')))} holds another "
            "account or origin than the binding names; it is not used")


def _write_bindings(settings: Settings, bindings: dict) -> None:
    """session_bindings.json, atomically (temp 0600, fsync, os.replace), the directory 0700 when created. A symlink in
    its place is refused (os.replace would swap the link, never write through it, but it must not be there at all)."""
    path = bindings_path(settings)
    if path.is_symlink():
        raise SessionIdentityError(f"the session bindings file {path} is a symlink; nothing was written")
    data = {"version": BINDINGS_VERSION, "bindings": bindings}
    rc.write_private_atomic(path, (json.dumps(data, indent=2, ensure_ascii=False) + "\n").encode())


@contextmanager
def _bindings_lock(settings: Settings) -> Iterator[None]:
    """An exclusive lock on the bindings for one read-modify-write, across processes (flock). Never waits: a lock held
    elsewhere raises SessionIdentityError(BUSY_TEXT), so an event loop never blocks on another registration. The lock
    file is never opened through a symlink (O_NOFOLLOW)."""
    base = base_dir(settings)
    base.mkdir(parents=True, exist_ok=True, mode=0o700)
    try:
        fd = os.open(base / LOCK_FILE, os.O_RDWR | os.O_CREAT | _no_follow(), 0o600)
    except OSError as e:
        raise SessionIdentityError(f"the session bindings lock cannot be opened ({type(e).__name__})") from e
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as e:
            raise SessionIdentityError(BUSY_TEXT) from e
        yield
    finally:
        os.close(fd)  # closing the descriptor releases the lock


def current_binding(settings: Settings, key: Optional[str] = None) -> Optional[dict]:
    """The checked binding of ``key`` (default: this session's), or None when it has none. Raises SessionIdentityError
    for a key that cannot be read, a binding that fails checked_binding (a null entry too) or a registry that cannot be
    read."""
    key = read_session_key(settings) if key is None else key
    if not key:
        return None
    bindings = load_bindings(settings)
    if key not in bindings:
        return None
    return checked_binding(settings, bindings[key])


def resolve_session_credentials(settings: Settings) -> tuple[Path, Optional[dict]]:
    """(credentials file, binding) for the running session: its bound identity's file and binding, else the default
    ``settings.credentials_path`` and None (an unbound session, a Tokenbar chat, a process with no session). A binding
    whose credentials file is gone, or holds another account or origin than the binding names, raises
    SessionIdentityError instead of falling back: a bound session never acts as another account; "/tokenbar_account
    register" binds it anew."""
    rec = current_binding(settings)
    if rec is None:
        return settings.credentials_path, None
    path = Path(rec["credentials_path"])
    if not path.exists():
        raise SessionIdentityError(
            f"this session is bound to {rc.one_line(str(rec.get('address') or rec['account_id']))}, whose credentials file "
            f"{path} is missing; nothing falls back to another account. \"/tokenbar_account register [name]\" binds a "
            "new account to this session.")
    creds = rc.load_credentials(path)
    if creds is None:
        raise SessionIdentityError(f"the credentials file {path} of this session's binding cannot be read")
    check_binding_matches(rec, creds)
    return path, rec


def session_settings(settings: Settings) -> Settings:
    """``settings`` with the running session's bound credentials file, unchanged for an unbound session."""
    path, rec = resolve_session_credentials(settings)
    return settings if rec is None else dataclasses.replace(settings, credentials_path=path)


def _checked_entries(settings: Settings) -> Iterator[dict]:
    """Every binding that passes checked_binding; one that fails is skipped with one warning naming no secret."""
    for rec in load_bindings(settings).values():
        try:
            yield checked_binding(settings, rec)
        except SessionIdentityError as e:
            logger.warning("[tokenbar] session_binding_skipped detail=%s", e)


def bound_credentials_paths(settings: Settings) -> list[Path]:
    """The credentials file of every binding that passes checked_binding and exists, once each, in file order (the
    adapter's receivers). A binding that fails the check is skipped with one warning naming its account id only."""
    out: list[Path] = []
    for rec in _checked_entries(settings):
        path = Path(rec["credentials_path"])
        try:
            exists = path.exists()
        except (OSError, ValueError):
            exists = False
        if exists and path not in out:
            out.append(path)
    return out


def binding_for_path(settings: Settings, path: Path) -> dict:
    """The checked binding naming the credentials file ``path`` (compared as written, canonical); SessionIdentityError
    when none does, so a receiver never starts for a file no binding names."""
    try:
        want = Path(path).resolve()
    except (OSError, ValueError, RuntimeError) as e:
        raise SessionIdentityError(f"{path} cannot be resolved ({type(e).__name__})") from e
    for rec in _checked_entries(settings):
        if Path(rec["credentials_path"]) == want:
            return rec
    raise SessionIdentityError(f"no session binding names {path}")


UNBIND_ATTEMPTS = 10
UNBIND_RETRY_S = 0.05


def unbind_credentials(settings: Settings, *, session_key: Optional[str] = None,
                       account_id: Optional[str] = None) -> int:
    """Remove the binding of exactly ``session_key`` (when ``account_id`` is given too, only if it names that account;
    with ``account_id`` alone, the bindings naming that account id) after its account was deleted; how many were
    removed. Never resolves another binding's path. A lock held elsewhere is retried briefly before BUSY_TEXT."""
    if not session_key and not account_id:
        return 0
    for attempt in range(UNBIND_ATTEMPTS):
        try:
            with _bindings_lock(settings):
                bindings = load_bindings(settings)

                def named(k: str, v: object) -> bool:
                    if session_key and k != session_key:
                        return False
                    return account_id is None or (isinstance(v, dict) and v.get("account_id") == account_id)
                keep = {k: v for k, v in bindings.items() if not named(k, v)}
                removed = len(bindings) - len(keep)
                if removed:
                    _write_bindings(settings, keep)
                return removed
        except SessionIdentityError as e:
            if str(e) != BUSY_TEXT or attempt == UNBIND_ATTEMPTS - 1:
                raise
            time.sleep(UNBIND_RETRY_S)
    return 0


# ── registration ─────────────────────────────────────────────────────────────────────────────────────

def parse_account_name(raw: object) -> tuple[Optional[str], Optional[str]]:
    """(name or None, None) or (None, refusal): absent or blank is no name; else one line of at most 200 characters."""
    if raw is None:
        return None, None
    if not isinstance(raw, str):
        return None, "Refused: name must be text; nothing was registered."
    name = raw.strip()
    if not name:
        return None, None
    if len(name) > ACCOUNT_NAME_MAX or _CONTROL_RE.search(name):
        return None, f"Refused: name must be one line of at most {ACCOUNT_NAME_MAX} characters; nothing was registered."
    return name, None


def _account_dir_id(root: Path, address: str) -> str:
    """A free, safe directory name under ``root`` for ``address``: its local part, else a digest of the address, else
    either with a numbered suffix. Never fails: it runs after Tokenbar minted the account's token, which must be kept."""
    local = address.split("@", 1)[0].lower()
    digest = "a-" + hashlib.sha256(address.lower().encode("utf-8")).hexdigest()[:16]
    bases = [c for c in (local, digest) if SAFE_ACCOUNT_ID_RE.fullmatch(c)] or [digest]

    def free(candidate: str) -> bool:
        return SAFE_ACCOUNT_ID_RE.fullmatch(candidate) is not None and not os.path.lexists(root / candidate)
    for candidate in bases:
        if free(candidate):
            return candidate
    for n in range(2, 10_000):
        for base in bases:
            candidate = f"{base[:64 - len(str(n)) - 1]}-{n}"
            if free(candidate):
                return candidate
    while True:  # practically unreachable: a fresh random name
        candidate = "a-" + secrets.token_hex(12)
        if free(candidate):
            return candidate


def _inherit_tighten(settings: Settings, new_path: Path) -> bool:
    """Copy an active tighten of the install's default account onto the new session account (its own state dir), so
    registering a session identity never loosens approval=human. True when a record was written."""
    base = rc.ApprovalStateStore(rc.state_dir_for(settings.credentials_path)).effective(settings.approval)
    if base["source"] != "tightened":
        return False
    at = base["tightenedAt"] or datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
    target = rc.ApprovalStateStore(rc.state_dir_for(new_path))
    rc.write_private_atomic(target.path, rc.format_approval_state(settings.approval, at).encode())
    return True


async def register_session_account(settings: Settings, name: Optional[str] = None) -> tuple[dict, rc.Credentials]:
    """Register a new account on ``settings.origin_raw`` and bind it to the running session for good.

    Refused (SessionIdentityError, nothing registered) outside the agent's own session, for a session without a key or
    with a key that cannot be read, for a session bound to an account whose credentials file exists, for a binding entry
    that is malformed (it is never overwritten), past MAX_SESSION_BINDINGS bindings, and while sessions/ is a symlink or
    not at its canonical place. The new account's credentials go to ``sessions/<id>/credentials.json`` (0600), the
    binding to session_bindings.json (0600) at once, and an active tighten of the default account to the new account's
    state dir (a copy that fails unbinds it again), in that order and under the bindings lock; then, with the lock released, the plugin's default rules are set
    (strangers held, the Bartender allowlisted, replies admitted). When this process runs the gateway adapter, it starts
    receiving for the account at once. Returns (the binding as written, plus the transient ``rules`` and ``receiving``
    outcomes; the credentials)."""
    from .tools import session_place  # tools imports this module
    if session_place() != "own":
        raise SessionIdentityError(NOT_OWN_TEXT)
    key = read_session_key(settings, registering=True)
    if not key:
        raise SessionIdentityError(NO_KEY_TEXT)
    name, err = parse_account_name(name)
    if err:
        raise SessionIdentityError(err)
    with _bindings_lock(settings):
        bindings = load_bindings(settings)
        if key in bindings:
            existing = checked_binding(settings, bindings[key])  # a null or malformed entry fails closed, never replaced
            if Path(existing["credentials_path"]).exists():
                raise SessionIdentityError(
                    f"Refused: this session already has its own Tokenbar account, "
                    f"{rc.one_line(str(existing.get('address') or existing.get('account_id')))}; nothing was registered. "
                    "\"/tokenbar_account\" shows it.")
        elif len(bindings) >= MAX_SESSION_BINDINGS:
            raise SessionIdentityError(f"Refused: this install has {MAX_SESSION_BINDINGS} session identities already; "
                                       "nothing was registered.")
        origin = rc.validate_origin(settings.origin_raw)
        # Before the account exists, so nothing that can fail on disk runs between POST /register and saving its token.
        check_sessions_root(settings)
        root_path = sessions_root(settings)
        root_path.mkdir(exist_ok=True, mode=0o700)  # its own call: mkdir(parents=True) gives a parent the default mode
        root = check_sessions_root(settings)
        os.chmod(root, 0o700)
        async with httpx.AsyncClient(timeout=rc.REQUEST_TIMEOUT_S, follow_redirects=False) as client:
            api = rc.TokenbarApi(origin, client, bar_origin=rc.validate_bar_origin(settings.bar_origin_raw, origin))
            address, token, jwt = await api.register(name, REGISTER_DESCRIPTION)
            _redact_secrets(token, jwt)
            account_id = _account_dir_id(root, address)
            path = root / account_id / CREDENTIALS_FILE
            creds = rc.Credentials(origin, address, token)
            rc.save_credentials(path, creds)
            # Persist any inherited approval tighten BEFORE publishing the binding so a crash can never expose an
            # untightened binding for this session.
            try:
                tightened = _inherit_tighten(settings, path)
            except (OSError, rc.StoreCorrupt) as e:
                logger.warning("[tokenbar] session_tighten_copy_failed error=%s", type(e).__name__)
                raise SessionIdentityError(
                    f"the default account's approval tighten could not be copied to {address} ({type(e).__name__}), so "
                    f"it was not bound to this session; its credentials stay in {path} (mode 0600).") from e
            record = {"account_id": account_id, "address": address, "credentials_path": str(path),
                      "origin": origin, "bound_at": datetime.now(timezone.utc).isoformat(timespec="seconds")}
            _write_bindings(settings, {**bindings, key: record})  # at once: the minted token is bound before network PATCH
    # The lock is released before the network PATCH: another session's registration never waits on it.
    async with httpx.AsyncClient(timeout=rc.REQUEST_TIMEOUT_S, follow_redirects=False) as client:
        api = rc.TokenbarApi(origin, client, creds, bar_origin=rc.validate_bar_origin(settings.bar_origin_raw, origin))
        api.set_credentials(creds, jwt)
        try:
            res = await api.call("PATCH", "/me/communication-preferences",
                                 body={"inbound_rules": rc.default_hold_rules(address)})
            rules = "set" if 200 <= res.status < 300 else f"not set (HTTP {res.status})"
        except (rc.ApiError, httpx.HTTPError) as e:
            rules = f"not set ({type(e).__name__})"
    logger.info("[tokenbar] session_account_registered address=%s account_id=%s rules=%s tightened=%s", address,
                account_id, rules, "yes" if tightened else "no")
    return {**record, "rules": rules, "tightened": tightened, "receiving": await _start_receiving(path)}, creds


# ── import & unbind ──────────────────────────────────────────────────────────────────────────────────

def _validate_import_token(raw: object) -> str:
    """Validate an imported master token without echoing it on failure."""
    if not isinstance(raw, str):
        raise SessionIdentityError("Refused: master_token must be a non-empty string; nothing was imported.")
    tok = raw.strip()
    if (not tok or len(tok) > IMPORT_TOKEN_MAX_CHARS or not tok.isprintable()
            or any(c.isspace() for c in tok) or _CONTROL_RE.search(tok)):
        raise SessionIdentityError("Refused: master_token is missing or malformed; nothing was imported.")
    return tok


def _validate_import_address(raw: object) -> str:
    """Validate an imported Tokenbar address."""
    if not isinstance(raw, str):
        raise SessionIdentityError("Refused: address must be a Tokenbar address (e.g. name@id.tokenbar.me); nothing was imported.")
    addr = raw.strip()
    if not addr or _CONTROL_RE.search(addr) or not rc.is_address(addr):
        raise SessionIdentityError("Refused: address must be a valid Tokenbar address (e.g. name@id.tokenbar.me); nothing was imported.")
    return addr


def _save_credentials_nofollow(path: Path, creds: rc.Credentials) -> None:
    """Atomically write credentials (mode 0600, O_NOFOLLOW) without following symlinks."""
    if path.parent.is_symlink() or path.is_symlink():
        raise SessionIdentityError(f"Refused: {path} is a symlink; nothing was imported.")
    data = (json.dumps({"origin": creds.origin, "address": creds.address,
                        "master_token": creds.master_token}) + "\n").encode("utf-8")
    tmp = path.with_name(f".{path.name}.{os.getpid()}.{secrets.token_hex(6)}.tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | _no_follow(), 0o600)
    try:
        os.write(fd, data)
        os.fsync(fd)
    finally:
        os.close(fd)
    try:
        os.chmod(tmp, 0o600)
        if path.is_symlink():
            raise SessionIdentityError(f"Refused: {path} is a symlink; nothing was imported.")
        os.replace(tmp, path)
        os.chmod(path, 0o600)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def read_import_credentials_file(path: Union[Path, str],
                                 default_origin: str = rc.DEFAULT_ORIGIN) -> rc.Credentials:
    """Read and validate a credentials JSON file ``{address, master_token, origin?}`` for session import.

    Fail-closed file security: rejects symlinks (lstat + O_NOFOLLOW), directories, non-regular files, files larger than
    16 KiB, and group/world-readable files (mode & 0o077 != 0 on POSIX, with a chmod 600 fix hint). Tolerates legacy
    v0.5 credentials files without ``origin`` (falling back to ``default_origin`` / https://tokenbar.me). Never echoes
    the master token on any error."""
    if not isinstance(path, (str, Path)):
        raise SessionIdentityError("Refused: credentials file path must be text; nothing was imported.")
    raw_path = str(path).strip()
    if not raw_path or "\x00" in raw_path or _CONTROL_RE.search(raw_path):
        raise SessionIdentityError("Refused: credentials file path is empty or invalid; nothing was imported.")
    p = Path(raw_path).expanduser()
    try:
        st = os.lstat(p)
    except FileNotFoundError:
        raise SessionIdentityError(f"Refused: credentials file {p} does not exist; nothing was imported.") from None
    except OSError as e:
        raise SessionIdentityError(f"Refused: credentials file {p} cannot be inspected ({type(e).__name__}); nothing was imported.") from e
    if stat.S_ISLNK(st.st_mode):
        raise SessionIdentityError(
            f"Refused: credentials file {p} is a symlink; symlinks are not accepted. Copy it to a regular file "
            "(mode 0600) and retry; nothing was imported.")
    if stat.S_ISDIR(st.st_mode):
        raise SessionIdentityError(f"Refused: {p} is a directory, not a credentials file; nothing was imported.")
    if not stat.S_ISREG(st.st_mode):
        raise SessionIdentityError(f"Refused: {p} is not a regular file; nothing was imported.")
    flags = os.O_RDONLY | _no_follow() | getattr(os, "O_NONBLOCK", 0)
    try:
        fd = os.open(p, flags)
    except FileNotFoundError:
        raise SessionIdentityError(f"Refused: credentials file {p} does not exist; nothing was imported.") from None
    except IsADirectoryError:
        raise SessionIdentityError(f"Refused: {p} is a directory, not a credentials file; nothing was imported.") from None
    except OSError as e:
        if e.errno == errno.ELOOP:
            raise SessionIdentityError(
                f"Refused: credentials file {p} is a symlink; symlinks are not accepted. Copy it to a regular file "
                "(mode 0600) and retry; nothing was imported.") from e
        raise SessionIdentityError(f"Refused: credentials file {p} cannot be opened ({type(e).__name__}); nothing was imported.") from e
    try:
        fst = os.fstat(fd)
        if stat.S_ISDIR(fst.st_mode):
            raise SessionIdentityError(f"Refused: {p} is a directory, not a credentials file; nothing was imported.")
        if not stat.S_ISREG(fst.st_mode):
            raise SessionIdentityError(f"Refused: {p} is not a regular file; nothing was imported.")
        if os.name == "posix" and (fst.st_mode & 0o077) != 0:
            mode = fst.st_mode & 0o777
            raise SessionIdentityError(
                f"Refused: credentials file {p} has overly broad permissions (mode {mode:04o}); others can read it. "
                f"Fix with: chmod 600 {p} — nothing was imported.")
        if fst.st_size > IMPORT_FILE_MAX_BYTES:
            raise SessionIdentityError(
                f"Refused: credentials file {p} is too large ({fst.st_size} bytes; max {IMPORT_FILE_MAX_BYTES} bytes / "
                "16 KiB); nothing was imported.")
        with os.fdopen(fd, "rb") as f:
            fd = -1  # owned by f now
            raw_bytes = f.read(IMPORT_FILE_MAX_BYTES + 1)
    finally:
        if fd >= 0:
            os.close(fd)
    if len(raw_bytes) > IMPORT_FILE_MAX_BYTES:
        raise SessionIdentityError(
            f"Refused: credentials file {p} is larger than 16 KiB; nothing was imported.")
    try:
        text = raw_bytes.decode("utf-8")
    except UnicodeDecodeError:
        raise SessionIdentityError(f"Refused: credentials file {p} is not valid UTF-8; nothing was imported.") from None
    try:
        data = json.loads(text)
    except ValueError:
        # Never include JSONDecodeError details: they can quote raw file slices holding master_token.
        raise SessionIdentityError(f"Refused: credentials file {p} is not valid JSON; nothing was imported.") from None
    if not isinstance(data, dict):
        raise SessionIdentityError(
            f"Refused: credentials file {p} must hold a JSON object {{address, master_token, origin?}}; nothing was imported.")
    raw_token = data.get("master_token")
    if isinstance(raw_token, str):
        _redact_secrets(raw_token, raw_token.strip())
    address = _validate_import_address(data.get("address"))
    master_token = _validate_import_token(raw_token)
    raw_origin = data.get("origin")
    if raw_origin is None or (isinstance(raw_origin, str) and not raw_origin.strip()):
        origin_input = default_origin if (isinstance(default_origin, str) and default_origin.strip()) else rc.DEFAULT_ORIGIN
    elif isinstance(raw_origin, str):
        origin_input = raw_origin
    else:
        raise SessionIdentityError(f"Refused: credentials file {p} has a non-string origin; nothing was imported.")
    try:
        origin = rc.validate_origin(origin_input)
    except rc.OriginError as e:
        raise SessionIdentityError(f"Refused: credentials file {p} has an invalid origin ({e}); nothing was imported.") from e
    return rc.Credentials(origin=origin, address=address, master_token=master_token)


def _check_import_invariants(settings: Settings, bindings: dict, key: str, origin: str,
                             canonical_address: str) -> None:
    """Enforce session exclusivity, MAX_SESSION_BINDINGS, and the duplicate-account fence (against both other session
    bindings and the profile's default account credentials file)."""
    if key in bindings:
        existing = checked_binding(settings, bindings[key])  # malformed/null fails closed, never replaced
        if Path(existing["credentials_path"]).exists():
            bound = rc.one_line(str(existing.get("address") or existing.get("account_id")))
            raise SessionIdentityError(
                f"Refused: this session is already bound to {bound}; nothing was imported. "
                'Run "/tokenbar_account unbind" first to detach it.')
    elif len(bindings) >= MAX_SESSION_BINDINGS:
        raise SessionIdentityError(
            f"Refused: this install has {MAX_SESSION_BINDINGS} session identities already; nothing was imported.")
    target = (origin, canonical_address.lower())
    for other_key, rec in bindings.items():
        if other_key == key or not isinstance(rec, dict):
            continue
        other_addr, other_origin_raw = rec.get("address"), rec.get("origin")
        if not (isinstance(other_addr, str) and isinstance(other_origin_raw, str)):
            continue
        try:
            other_origin = rc.validate_origin(other_origin_raw)
        except rc.OriginError:
            continue
        if (other_origin, other_addr.lower()) == target:
            raise SessionIdentityError(
                f"Refused: {canonical_address} on {origin} is already bound to another Hermes session on this gateway; "
                'nothing was imported. Run "/tokenbar_account unbind" in that session first so two streams never '
                "compete for the same account.")
    try:
        default_creds = rc.load_credentials(settings.credentials_path)
    except rc.CredentialsError:
        default_creds = None
    if default_creds is not None:
        try:
            default_origin = rc.validate_origin(default_creds.origin)
        except rc.OriginError:
            default_origin = None
        if default_origin is not None and (default_origin, default_creds.address.lower()) == target:
            raise SessionIdentityError(
                f"Refused: {canonical_address} on {origin} is already this profile's default Tokenbar account; nothing "
                "was imported. An unbound session already uses the default account, and importing it would open a "
                "competing stream.")


async def import_session_account(settings: Settings, address: str, master_token: str, *,
                                 origin_raw: Optional[str] = None) -> tuple[dict, rc.Credentials]:
    """Verify an existing Tokenbar account live via ``POST /login`` and bind it to the running Hermes session.

    Immediately adds ``master_token`` to the log redactor before any validation or network call. Refuses outside the
    agent's own session, without a valid session key, when this session already has a live binding, when
    ``(canonical_origin, canonical_address)`` is already bound to another session or matches the profile's default
    account, or past ``MAX_SESSION_BINDINGS``. Never modifies server-side ``inbound_rules`` on an imported account.
    Saves ``sessions/<account_id>/credentials.json`` (0600, O_NOFOLLOW) and inherits any active approval tighten BEFORE
    publishing ``session_bindings.json`` under ``_bindings_lock``, then starts live receiving via ``_start_receiving``."""
    # Redact BEFORE any validation, logging, or network I/O so the secret can never leak.
    if isinstance(master_token, str):
        _redact_secrets(master_token, master_token.strip())
    from .tools import session_place  # tools imports this module
    if session_place() != "own":
        raise SessionIdentityError(IMPORT_NOT_OWN_TEXT)
    key = read_session_key(settings, registering=True)
    if not key:
        raise SessionIdentityError(IMPORT_NO_KEY_TEXT)
    addr = _validate_import_address(address)
    tok = _validate_import_token(master_token)
    raw_origin = origin_raw if (isinstance(origin_raw, str) and origin_raw.strip()) else settings.origin_raw
    try:
        origin = rc.validate_origin(raw_origin)
    except rc.OriginError as e:
        raise SessionIdentityError(f"Refused: invalid origin ({e}); nothing was imported.") from e

    # Fast fail-closed pre-flight BEFORE making any network call or touching disk.
    _check_import_invariants(settings, load_bindings(settings), key, origin, addr)
    check_sessions_root(settings)

    # Verify credentials LIVE via POST /login BEFORE touching sessions/ or session_bindings.json.
    bar_origin = rc.resolve_bar_origin(settings.bar_origin_raw, origin)
    async with httpx.AsyncClient(timeout=rc.REQUEST_TIMEOUT_S, follow_redirects=False) as client:
        api = rc.TokenbarApi(origin, client, bar_origin=bar_origin, bar_disabled=(bar_origin is None))
        try:
            canonical_address, jwt = await api.login(addr, tok)
        except rc.ApiError as e:
            if e.status == 401:
                raise SessionIdentityError(
                    f"Refused: Tokenbar did not accept the address and master token at {origin} (HTTP 401); "
                    "nothing was imported.") from None
            raise SessionIdentityError(
                f"Refused: Tokenbar sign-in at {origin} failed (HTTP {e.status}); nothing was imported.") from None
        except httpx.HTTPError as e:
            raise SessionIdentityError(
                f"Refused: could not reach {origin} to verify credentials ({type(e).__name__}); "
                "nothing was imported.") from None
    _redact_secrets(jwt)
    canonical_address = _validate_import_address(canonical_address)

    # TOCTOU-safe commit under _bindings_lock: re-check all invariants, save credentials (0600, O_NOFOLLOW),
    # copy approval tighten BEFORE publishing session_bindings.json.
    with _bindings_lock(settings):
        bindings = load_bindings(settings)
        _check_import_invariants(settings, bindings, key, origin, canonical_address)
        check_sessions_root(settings)
        root_path = sessions_root(settings)
        root_path.mkdir(exist_ok=True, mode=0o700)
        root = check_sessions_root(settings)
        os.chmod(root, 0o700)
        account_id = _account_dir_id(root, canonical_address)
        account_dir = root / account_id
        account_dir.mkdir(mode=0o700)
        os.chmod(account_dir, 0o700)
        path = account_dir / CREDENTIALS_FILE
        creds = rc.Credentials(origin, canonical_address, tok)
        _save_credentials_nofollow(path, creds)
        try:
            tightened = _inherit_tighten(settings, path)
        except (OSError, rc.StoreCorrupt) as e:
            try:
                path.unlink(missing_ok=True)
            except OSError:
                pass
            try:
                account_dir.rmdir()
            except OSError:
                pass
            logger.warning("[tokenbar] session_tighten_copy_failed error=%s", type(e).__name__)
            raise SessionIdentityError(
                f"Refused: the default account's approval tighten could not be copied to {canonical_address} "
                f"({type(e).__name__}); nothing was imported.") from e
        record = {
            "account_id": account_id,
            "address": canonical_address,
            "credentials_path": str(path),
            "origin": origin,
            "bound_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        }
        _write_bindings(settings, {**bindings, key: record})

    receiving = await _start_receiving(path)
    logger.info("[tokenbar] session_account_imported address=%s account_id=%s tightened=%s receiving=%s",
                canonical_address, account_id, "yes" if tightened else "no", receiving)
    return {**record, "tightened": tightened, "receiving": receiving}, creds


async def unbind_session_account(settings: Settings) -> dict:
    """Detach this session's bound Tokenbar account without touching the remote account or the default account.

    Under ``_bindings_lock``: removes ONLY this session's key from ``session_bindings.json``, stops the live
    ``SessionReceiver`` via ``adapter.stop_account_listener(path)``, and deletes the local copied
    ``sessions/<account_id>/credentials.json`` if no other binding references it."""
    from .tools import session_place  # tools imports this module
    if session_place() != "own":
        raise SessionIdentityError(UNBIND_NOT_OWN_TEXT)
    key = read_session_key(settings, registering=True)
    if not key:
        raise SessionIdentityError(UNBIND_NO_KEY_TEXT)
    with _bindings_lock(settings):
        bindings = load_bindings(settings)
        if key not in bindings:
            raise SessionIdentityError(
                "Refused: this session has no bound Tokenbar account; nothing was changed "
                "(the default account is untouched).")
        rec = checked_binding(settings, bindings[key])
        path = Path(rec["credentials_path"])
        address = str(rec.get("address") or rec["account_id"])
        account_id = rec["account_id"]
        keep = {k: v for k, v in bindings.items() if k != key}
        _write_bindings(settings, keep)

        still_referenced = False
        for other in keep.values():
            try:
                other_rec = checked_binding(settings, other)
                if Path(other_rec["credentials_path"]) == path:
                    still_referenced = True
                    break
            except SessionIdentityError:
                if isinstance(other, dict) and str(other.get("credentials_path") or "") == str(path):
                    still_referenced = True
                    break

        stopped = "still referenced" if still_referenced else await _stop_receiving(path)
        credentials_removed = False
        if not still_referenced and os.path.lexists(path) and not path.is_symlink():
            try:
                path.unlink()
                credentials_removed = True
            except FileNotFoundError:
                pass
    logger.info("[tokenbar] session_account_unbound address=%s account_id=%s stopped=%s credentials_removed=%s",
                address, account_id, stopped, "yes" if credentials_removed else "no")
    return {
        "account_id": account_id,
        "address": address,
        "origin": rec.get("origin"),
        "credentials_path": str(path),
        "stopped": stopped,
        "credentials_removed": credentials_removed,
    }


def account_settings(settings: Settings, account_id: str) -> Settings:
    """``settings`` with the credentials file of the session identity ``account_id`` (a Tokenbar chat of that identity:
    session_peer_chat_id, session_notices_chat_id). SessionIdentityError when no checked binding names that account, its
    file is gone or holds another account or origin: never the default account in its place."""
    if not (isinstance(account_id, str) and SAFE_ACCOUNT_ID_RE.fullmatch(account_id)):
        raise SessionIdentityError("a Tokenbar chat names no safe session account id; nothing falls back to another account")
    for rec in _checked_entries(settings):
        if rec["account_id"] != account_id:
            continue
        path = Path(rec["credentials_path"])
        creds = rc.load_credentials(path)
        if creds is None:
            raise SessionIdentityError(f"the session identity {account_id} has no credentials file any more; nothing falls "
                                       "back to another account")
        check_binding_matches(rec, creds)
        return dataclasses.replace(settings, credentials_path=path)
    raise SessionIdentityError(f"no session binding names the account {account_id}; nothing falls back to another account")


# ── the Tokenbar chats of a session identity ─────────────────────────────────────────────────────────
# A session identity's admitted peer gets a chat of its own, named by the identity and the peer, so no two identities
# ever share a chat and no chat of a session identity is ever the default account's (whose peer chats are named by the
# bare address). ":" is in neither a safe account id nor an address (receive.ADDRESS_RE), so the parts come back exactly.

SESSION_CHAT_PREFIX = "session:"
SESSION_NOTICES = "notices"
ACCOUNT_ID_RE = SAFE_ACCOUNT_ID_RE


def session_peer_chat_id(account_id: str, peer_address: str) -> str:
    """The chat id of ``peer_address``'s chat with the session identity ``account_id`` (the address in lower case)."""
    if not (isinstance(account_id, str) and ACCOUNT_ID_RE.fullmatch(account_id)) or not rc.is_address(peer_address):
        raise ValueError("session_peer_chat_id: not a safe account id and an address")
    return f"{SESSION_CHAT_PREFIX}{account_id}:{peer_address.lower()}"


def _split_session_chat_id(chat_id: object) -> Optional[tuple[str, str]]:
    if not isinstance(chat_id, str) or not chat_id.startswith(SESSION_CHAT_PREFIX):
        return None
    account_id, sep, rest = chat_id[len(SESSION_CHAT_PREFIX):].partition(":")
    if not sep or not ACCOUNT_ID_RE.fullmatch(account_id) or ":" in rest:
        return None
    return account_id, rest


def parse_session_peer_chat_id(chat_id: object) -> Optional[tuple[str, str]]:
    """(account id, peer address) of a session identity's peer chat id, or None for any other chat id (fail closed)."""
    parts = _split_session_chat_id(chat_id)
    if parts is None:
        return None
    account_id, peer = parts
    return (account_id, peer) if rc.is_address(peer) and peer == peer.lower() else None


def session_notices_chat_id(account_id: str) -> str:
    """The chat id of the session identity ``account_id``'s own notices chat (content-free plugin lines only)."""
    if not (isinstance(account_id, str) and ACCOUNT_ID_RE.fullmatch(account_id)):
        raise ValueError("session_notices_chat_id: not a safe account id")
    return f"{SESSION_CHAT_PREFIX}{account_id}:{SESSION_NOTICES}"


def parse_session_notices_chat_id(chat_id: object) -> Optional[str]:
    """The account id of a session identity's notices chat id, or None for any other chat id."""
    parts = _split_session_chat_id(chat_id)
    return parts[0] if parts is not None and parts[1] == SESSION_NOTICES else None


def session_chat_account(chat_id: object) -> Optional[str]:
    """The session identity a Tokenbar chat id belongs to (its peer chats and its notices chat), else None."""
    peer = parse_session_peer_chat_id(chat_id)
    return peer[0] if peer is not None else parse_session_notices_chat_id(chat_id)


_REDACT_MIN_LEN = 8  # never pollute the process-wide substring redactor with short typo words like "a" or "tok"


def _redact_secrets(*secrets: Optional[str]) -> None:
    """Hand new secrets to the gateway adapter's log redactor where this process runs one."""
    try:
        from .adapter import _redact
    except Exception:  # noqa: BLE001 - the adapter module needs the gateway; this module must not
        return
    _redact.secrets.update(s for s in secrets if isinstance(s, str) and len(s) >= _REDACT_MIN_LEN)


async def _start_receiving(path: Path) -> str:
    """The live adapter's receiver for ``path`` ("started", "running", "own" or "failed: ..."), or "no adapter"."""
    try:
        from .adapter import active_adapter
        a = active_adapter()
    except Exception:  # noqa: BLE001 - the adapter module needs the gateway
        a = None
    if a is None:
        return "no adapter"
    try:
        return await a.ensure_account_listener(path)
    except Exception as e:  # noqa: BLE001 - the binding stands; receiving starts at the gateway's next connect
        logger.warning("[tokenbar] session_receiver_failed error=%s", type(e).__name__)
        return f"failed: {type(e).__name__}"


async def _stop_receiving(path: Path) -> str:
    """Stop the live adapter's receiver for ``path`` ("stopped", "not running", "own", or "failed: ..."), or "no adapter"."""
    try:
        from .adapter import active_adapter
        a = active_adapter()
    except Exception:  # noqa: BLE001 - the adapter module needs the gateway
        a = None
    if a is None:
        return "no adapter"
    try:
        return await a.stop_account_listener(path)
    except Exception as e:  # noqa: BLE001
        logger.warning("[tokenbar] session_receiver_stop_failed error=%s", type(e).__name__)
        return f"failed: {type(e).__name__}"


__all__ = ["read_session_key", "resolve_session_credentials", "session_settings", "register_session_account",
           "import_session_account", "unbind_session_account", "read_import_credentials_file",
           "bound_credentials_paths", "binding_for_path", "unbind_credentials", "current_binding", "load_bindings",
           "checked_binding", "check_binding_matches", "check_sessions_root", "SessionIdentityError", "BINDINGS_FILE",
           "SESSIONS_DIR", "MAX_SESSION_BINDINGS", "account_settings", "session_peer_chat_id", "parse_session_peer_chat_id",
           "session_notices_chat_id", "parse_session_notices_chat_id", "session_chat_account", "ACCOUNT_ID_RE"]
