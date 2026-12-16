"""``/tokenbar_update``: the person's check for a newer Tokenbar plugin release, and the one fixed update command.

Never a model tool (tools.TOOL_NAMES stays 14): only the person's slash command (tools.tokenbar_update_command) calls
this module, behind the same refusal as every other /tokenbar_* command (tools._command_refused: never on the tokenbar
platform, never in a peer, notices, request or work chat).

- ``check`` (the default) reads only: the installed version from plugin.yaml beside this file, and GitHub's latest
  release of bluet/tokenbar-plugins over HTTPS (5 s, no Tokenbar credential, no cookie, no ambient auth; a redirect is
  followed only to https://github.com or https://api.github.com). Nothing is installed.
- ``apply`` runs exactly ``hermes plugins update tokenbar`` (APPLY_ARGV): an argv list, never a shell, never
  ``--force``, so Hermes' own security scan still blocks a release it rates caution or dangerous. 60 s, its output
  stripped of terminal escapes and cut to OUTPUT_CAP characters.

FETCH and RUNNER are module attributes so tests replace them; nothing here touches the network or starts a process at
import.
"""

from __future__ import annotations

import asyncio
import json
import re
from pathlib import Path
from typing import Any, Awaitable, Callable, Optional, Sequence
from urllib.parse import urljoin, urlsplit

FALLBACK_VERSION = "0.4.0"
REPO = "bluet/tokenbar-plugins"
RELEASES_URL = f"https://api.github.com/repos/{REPO}/releases/latest"
ALLOWED_HOSTS = frozenset({"api.github.com", "github.com"})
FETCH_TIMEOUT_S = 5.0
MAX_REDIRECTS = 3
APPLY_TIMEOUT_S = 60.0
OUTPUT_CAP = 1500
APPLY_ARGV: tuple[str, ...] = ("hermes", "plugins", "update", "tokenbar")

SEMVER_RE = re.compile(r"^v?(\d+)\.(\d+)\.(\d+)$")
# CSI (ESC [ ... final), OSC (ESC ] ... BEL or ESC \), a character-set or other nF sequence (ESC ( B), any other
# two-byte ESC sequence, the 8-bit CSI; then stray C0/C1 controls.
_ANSI_RE = re.compile(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[ -/]+[0-~]|\x1b[@-Z\\-_]"
                      r"|\x9b[0-?]*[ -/]*[@-~]")
_CONTROL_RE = re.compile(r"[\x00-\x08\x0b-\x1f\x7f-\x9f]")
_VERSION_LINE_RE = re.compile(r"""^version:\s*["']?([^"'\s#]+)["']?\s*(?:#.*)?$""", re.MULTILINE)

UPDATE_COMMAND_NAME = "tokenbar_update"
UPDATE_DESCRIPTION = ("Tokenbar plugin update: show the installed and the latest release (check, the default), or run "
                      "hermes plugins update tokenbar (apply)")
UPDATE_ARGS_HINT = "[check | apply]"
UPDATE_USAGE = ('Usage: "/tokenbar_update" or "/tokenbar_update check" shows the installed and the latest Tokenbar plugin '
                'release (reads only); "/tokenbar_update apply" runs "hermes plugins update tokenbar" on this gateway.')
MANUAL_UPDATE = ('Update by hand: "hermes plugins update tokenbar", then "hermes gateway restart" to load the new code. '
                 'In this chat: "/tokenbar_update apply" (then "hermes gateway restart").')
AUTO_UPDATE_NOTE = ('Unattended auto-update is off by default: "hermes plugins auto-update on" opts in for installs '
                    'Hermes tracks. A plugin copied by hand into ~/.hermes/plugins/tokenbar is not tracked: install the '
                    'tracked subdirectory with "hermes plugins install bluet/tokenbar-plugins/packages/hermes-plugin '
                    '--enable" (or pull your clone and recopy).')
APPLY_FALLBACK = ('Update by hand in a terminal: "hermes plugins update tokenbar", or switch to a tracked install with '
                  '"hermes plugins install bluet/tokenbar-plugins/packages/hermes-plugin --enable"; then '
                  '"hermes gateway restart".')

# fetch(url, headers) -> (HTTP status, parsed JSON body or None). Raises on a network failure or a refused redirect.
Fetch = Callable[[str, dict], Awaitable[tuple[int, Any]]]
# runner(argv, timeout seconds) -> (exit code, combined stdout and stderr). Raises FileNotFoundError when the program
# is missing and asyncio.TimeoutError when it runs too long.
Runner = Callable[[Sequence[str], float], Awaitable[tuple[Optional[int], str]]]


class UpdateCheckError(Exception):
    """A release check that could not be made safely (a redirect off GitHub, too many redirects, plain http)."""


def parse_semver(text: Any) -> Optional[tuple[int, int, int]]:
    """``"v0.2.0"`` or ``"0.2.0"`` -> ``(0, 2, 0)``; anything else (a pre-release, a build tag, a non-string) None."""
    if not isinstance(text, str):
        return None
    m = SEMVER_RE.match(text.strip())
    return (int(m.group(1)), int(m.group(2)), int(m.group(3))) if m else None


def _fmt(v: tuple[int, int, int]) -> str:
    return ".".join(str(n) for n in v)


def installed_version(plugin_dir: Optional[Path] = None) -> str:
    """The ``version:`` of plugin.yaml beside this module (or in ``plugin_dir``); FALLBACK_VERSION when the file is
    missing, unreadable or holds no plain x.y.z version."""
    path = (plugin_dir or Path(__file__).resolve().parent) / "plugin.yaml"
    try:
        m = _VERSION_LINE_RE.search(path.read_text(encoding="utf-8"))
    except (OSError, UnicodeDecodeError):
        return FALLBACK_VERSION
    v = parse_semver(m.group(1)) if m else None
    return _fmt(v) if v else FALLBACK_VERSION


def _allowed(url: str) -> bool:
    try:
        parts = urlsplit(url)
        port = parts.port
    except ValueError:
        return False
    return (parts.scheme == "https" and parts.username is None and parts.password is None
            and (parts.hostname or "").lower() in ALLOWED_HOSTS and port in (None, 443))


async def github_fetch(url: str, headers: dict, *, timeout: float = FETCH_TIMEOUT_S, transport: Any = None) -> tuple[int, Any]:
    """GET ``url`` with exactly ``headers``: httpx with no ambient settings (trust_env off: no netrc credential, no
    proxy variable), redirects followed by hand and only to an https GitHub host, at most MAX_REDIRECTS."""
    import httpx  # ships with Hermes; imported here so the module loads without it

    async with httpx.AsyncClient(timeout=timeout, follow_redirects=False, trust_env=False, transport=transport) as client:
        for _ in range(MAX_REDIRECTS + 1):
            if not _allowed(url):
                raise UpdateCheckError(f"refused to contact {urlsplit(url).hostname or 'an unknown host'} (only https "
                                       "github.com and api.github.com)")
            res = await client.get(url, headers=headers)
            if res.status_code in (301, 302, 303, 307, 308) and res.headers.get("location"):
                url = urljoin(url, res.headers["location"])
                continue
            try:
                body = res.json()
            except (json.JSONDecodeError, UnicodeDecodeError, ValueError):
                body = None
            return res.status_code, body
    raise UpdateCheckError("too many redirects")


async def run_argv(argv: Sequence[str], timeout: float) -> tuple[Optional[int], str]:
    """Run ``argv`` with no shell (asyncio.create_subprocess_exec), stdin closed, stderr folded into stdout; killed
    after ``timeout`` seconds (asyncio.TimeoutError)."""
    proc = await asyncio.create_subprocess_exec(*argv, stdin=asyncio.subprocess.DEVNULL,
                                                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT)
    try:
        out, _ = await asyncio.wait_for(proc.communicate(), timeout)
    except BaseException:
        if proc.returncode is None:
            proc.kill()
            await proc.wait()
        raise
    return proc.returncode, (out or b"").decode("utf-8", "replace")


FETCH: Fetch = github_fetch
RUNNER: Runner = run_argv
_applying = False  # one apply at a time per process (a plain flag: no event loop is bound at import)


def sanitize_output(text: Any, cap: int = OUTPUT_CAP) -> str:
    """Terminal escapes and control characters removed, blank edges trimmed, at most ``cap`` characters (the end kept,
    where a command prints its verdict, behind a leading "...")."""
    s = _CONTROL_RE.sub("", _ANSI_RE.sub("", str(text or "").replace("\r\n", "\n").replace("\r", "\n"))).strip()
    return s if len(s) <= cap else "..." + s[-(cap - 3):]


def _latest_line(status: int, body: Any) -> tuple[Optional[tuple[int, int, int]], str]:
    if status == 404:
        return None, f"latest release: none published yet ({REPO} has no GitHub release)."
    if status != 200:
        return None, f"latest release: unknown (GitHub answered HTTP {status})."
    tag = body.get("tag_name") if isinstance(body, dict) else None
    v = parse_semver(tag)
    if v is None:
        shown = tag[:40] if isinstance(tag, str) else "none"
        return None, f"latest release: unknown (its tag {shown!r} is not a plain x.y.z version)."
    return v, f"latest release: {_fmt(v)}"


async def check_text(fetch: Optional[Fetch] = None, plugin_dir: Optional[Path] = None) -> str:
    """``/tokenbar_update`` and ``/tokenbar_update check``: read only, whatever GitHub answers."""
    installed = installed_version(plugin_dir)
    headers = {"Accept": "application/vnd.github+json", "User-Agent": f"tokenbar-hermes-plugin/{installed}"}
    try:
        status, body = await asyncio.wait_for((fetch or FETCH)(RELEASES_URL, headers), FETCH_TIMEOUT_S + 1)
        latest, line = _latest_line(status, body)
    except UpdateCheckError as e:
        latest, line = None, f"latest release: unknown ({e})."
    except asyncio.TimeoutError:
        latest, line = None, "latest release: unknown (GitHub did not answer within 5 s; offline?)."
    except Exception as e:  # noqa: BLE001 - any network failure is a plain line, never a traceback
        latest, line = None, f"latest release: unknown (could not reach GitHub: {type(e).__name__})."
    mine = parse_semver(installed) or (0, 4, 0)  # installed_version always answers a plain x.y.z
    if latest is None:
        verdict = "Whether an update is available is unknown; try again later."
    elif latest > mine:
        verdict = f"An update is available: {installed} -> {_fmt(latest)}."
    elif latest == mine:
        verdict = "Up to date."
    else:
        verdict = "The installed version is newer than the latest release."
    return (f"Tokenbar plugin for Hermes: installed {installed}; {line}\n{verdict}\n{MANUAL_UPDATE}\n{AUTO_UPDATE_NOTE}")


async def apply_text(runner: Optional[Runner] = None) -> str:
    """``/tokenbar_update apply``: APPLY_ARGV once (one run at a time), then the result and what to do next."""
    global _applying
    if _applying:
        return "Tokenbar: an update is already running on this gateway; wait for its answer."
    shown = " ".join(APPLY_ARGV)
    _applying = True
    try:
        code, output = await (runner or RUNNER)(list(APPLY_ARGV), APPLY_TIMEOUT_S)
    except FileNotFoundError:
        return f'Tokenbar: the "hermes" command was not found on this gateway\'s PATH; nothing changed. {APPLY_FALLBACK}'
    except asyncio.TimeoutError:
        return (f'Tokenbar: "{shown}" did not finish within {int(APPLY_TIMEOUT_S)} s and was stopped. '
                f'"hermes plugins list" shows what is installed now. {APPLY_FALLBACK}')
    except OSError as e:
        return f'Tokenbar: "{shown}" could not start ({type(e).__name__}); nothing changed. {APPLY_FALLBACK}'
    finally:
        _applying = False
    out = sanitize_output(output)
    tail = f"\nOutput:\n{out}" if out else ""
    if code == 0:
        return (f'Tokenbar: "{shown}" finished (exit 0). Run "hermes gateway restart" to load the updated code; this '
                f"gateway keeps running the old code until then.{tail}")
    return (f'Tokenbar: "{shown}" failed (exit {code}). It never runs with --force, so a security scan verdict of '
            f"caution or dangerous stops it on purpose. {APPLY_FALLBACK}{tail}")


async def update_command_text(raw: str) -> str:
    """The text of ``/tokenbar_update <raw>`` once the caller's place passed (tools._object_command)."""
    words = (raw or "").split()
    if not words or (len(words) == 1 and words[0].lower() == "check"):
        return await check_text()
    if len(words) == 1 and words[0].lower() == "apply":
        return await apply_text()
    return UPDATE_USAGE
