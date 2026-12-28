"""v0.8 output-sink neutralization at the LLM model boundary (1:1 mirror of packages/receive-core/src/neutralize.ts).

Server stores & emits lossless raw UTF-8 inside ``untrusted: { ... }``. This module neutralizes peer-authored strings
right at the model boundary:
  - Fast path (single compiled regex): clean English, CJK (中文/日文/韓文), European scripts, Emoji return untouched
    with zero copy (``is`` same ``str`` object).
  - Slow path (only on match):
      1. Lone surrogates -> U+FFFD (JavaScript ``toWellFormed``) before stripping so removed controls cannot recombine.
      2. Invisible prompt-smuggling chars: Unicode Tags (U+E0000-U+E007F), Variation Selectors Supplement
         (U+E0100-U+E01EF), BiDi controls (U+202A-U+202E, U+2066-U+2069, U+200E, U+200F, U+061C), and zero-width /
         default-ignorable smuggling chars (U+200B, U+2060-U+2064, U+206A-U+206F, U+FEFF, U+00AD, U+034F, U+180B-U+180F).
      3. ANSI CSI, OSC, DCS/SOS/PM/APC, 2-byte ESC, and remaining C0/C1 controls (preserving ``\\n`` and ``\\t``,
         normalizing ``\\r\\n`` -> ``\\n`` and stripping bare ``\\r``).
      4. Joiners / basic variation selectors immediately adjacent to a delimiter char (keeps emoji ZWJ & scripts intact).
      5. Forged LLM prompt-delimiter & wrapper tags (``untrusted_tokenbar_message``, ``untrusted_hook_label``, ``<|``,
         ``<<SYS>>``, ``system-reminder``, ``im_start``, ``im_end``, ``start_header_id``, ``end_header_id``,
         ``eot_id``, ``endoftext``, and common XML role/envelope tags).
"""

from __future__ import annotations

import re

TAG = "untrusted_tokenbar_message"

_INVISIBLE_RANGES = (
    "\U000e0000-\U000e007f\U000e0100-\U000e01ef"
    "\u202a-\u202e\u2066-\u2069\u206a-\u206f\u200e\u200f\u061c"
    "\u200b\u2060-\u2064\ufeff\u00ad\u034f\u180b-\u180f"
)

# Single compiled fast-path trigger regex (mirrors neutralize.ts NEEDS_NEUTRALIZE_RE).
# Clean English, CJK (中文/日文/韓文), European scripts, and Emoji (including ZWJ/VS16 sequences) do NOT match
# and return the exact same str object with zero copy.
NEEDS_NEUTRALIZE_RE = re.compile(
    f"[\x00-\x08\x0b-\x1f\x7f-\x9f<\uff1c\ud800-\udfff{_INVISIBLE_RANGES}]"
)

_INVISIBLE_RE = re.compile(f"[{_INVISIBLE_RANGES}]")
_SURROGATE_RE = re.compile("[\ud800-\udfff]")

# ANSI / terminal escape sequences (linear-time, non-backtracking).
_OSC_RE = re.compile(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x9d[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)")
_DCS_RE = re.compile(r"\x1b[PX^_][^\x1b]*\x1b\\")
_CSI_RE = re.compile(r"(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]")
_ESC2_RE = re.compile(r"\x1b[ -/]*[0-~]")
_C0_C1_RE = re.compile(r"[\x00-\x08\x0b-\x1f\x7f-\x9f]")

# Match JavaScript's `\s` set so spacing around `/` and tag boundaries stays byte-for-byte identical with TS.
_JS_WS = " \t\n\v\f\r\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
_WS = f"[{_JS_WS}]"
_LT = r"[<\uff1c]"
_GT = r"[>\uff1e]"
_BAR = r"[|\uff5c]"
_OPT_SLASH = f"(?:([/\uff0f]){_WS}*)?"
_FLAGS = re.IGNORECASE | re.ASCII

_DELIM_CHAR_RE = re.compile(r"^[<\uff1c/\uff0f|\uff5c>\uff1eA-Za-z_-]$")
_JOINER_RUN_RE = re.compile(r"[\u200c\u200d\ufe00-\ufe0f]+")

_ROLE_NAMES = (
    "system(?:[-_][a-z0-9_-]+)?|developer|human|assistant|user|instructions?"
    "|tool(?:[-_][a-z0-9_-]+)?|function_calls?|invoke|thinking|channel"
    "|im_start|im_end|start_header_id|end_header_id|eot_id|endoftext"
)

_DELIMITERS = (
    (re.compile(f"{_LT}{_WS}*{_OPT_SLASH}{TAG}", _FLAGS), lambda m: f"&lt;{m.group(1) or ''}{TAG}"),
    (re.compile(f"{_LT}{_WS}*{_OPT_SLASH}untrusted_hook_label", _FLAGS),
     lambda m: f"&lt;{m.group(1) or ''}untrusted_hook_label"),
    (re.compile(f"{_LT}{_WS}*{_BAR}", _FLAGS), lambda m: "&lt;|"),
    (re.compile(f"{_LT}{{2}}{_WS}*{_OPT_SLASH}SYS{_WS}*{_GT}{{2}}", _FLAGS),
     lambda m: f"&lt;&lt;{m.group(1) or ''}SYS>>"),
    (re.compile(f"{_LT}{_WS}*{_OPT_SLASH}({_ROLE_NAMES})(?={_WS}|[>/\\uff0f\\uff1e]|\\Z)", _FLAGS),
     lambda m: f"&lt;{m.group(1) or ''}{m.group(2)}"),
)


def strip_invisible(value: str) -> str:
    """neutralize.ts stripInvisible: lone surrogates become U+FFFD first (JavaScript toWellFormed), then drop invisible set."""
    if _SURROGATE_RE.search(value):
        value = value.encode("utf-16-le", "surrogatepass").decode("utf-16-le", "replace")
    return _INVISIBLE_RE.sub("", value)


def strip_controls_and_ansi(value: str) -> str:
    """neutralize.ts stripControlsAndAnsi: strip ANSI CSI/OSC/DCS/ESC and C0/C1 controls, keeping \\n and \\t."""
    out = _OSC_RE.sub("", value)
    out = _DCS_RE.sub("", out)
    out = _CSI_RE.sub("", out)
    out = _ESC2_RE.sub("", out)
    out = out.replace("\r\n", "\n")
    return _C0_C1_RE.sub("", out)


def _strip_delimiter_joiners(s: str) -> str:
    def _drop(m: re.Match) -> str:
        prev = s[m.start() - 1] if m.start() > 0 else ""
        nxt = s[m.end()] if m.end() < len(s) else ""
        return "" if (_DELIM_CHAR_RE.match(prev) or _DELIM_CHAR_RE.match(nxt)) else m.group(0)
    return _JOINER_RUN_RE.sub(_drop, s)


def neutralize(body: str) -> str:
    """Fast-path zero-copy output-sink neutralization at the LLM model boundary (1:1 mirror of neutralize.ts)."""
    if not NEEDS_NEUTRALIZE_RE.search(body):
        return body
    out = _strip_delimiter_joiners(strip_controls_and_ansi(strip_invisible(body)))
    for pattern, to in _DELIMITERS:
        out = pattern.sub(to, out)
    return out
