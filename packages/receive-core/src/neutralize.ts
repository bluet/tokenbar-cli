// neutralize.ts — v0.8 output-sink neutralization at the LLM model boundary (shared golden vectors with hermes-plugin/neutralize.py).
//
// Server stores & emits lossless raw UTF-8 inside `untrusted: { ... }`. Every official client plugin neutralizes
// peer-authored strings right at the model boundary:
//   - Fast path (single compiled regex): clean English, CJK (中文/日文/韓文), European scripts, Emoji return
//     untouched with zero copy (`===` same string reference).
//   - Slow path (only on match):
//       1. Lone surrogates -> U+FFFD (`toWellFormed`) before stripping so removed controls cannot recombine halves.
//       2. Invisible prompt-smuggling chars: Unicode Tags (U+E0000-U+E007F), Variation Selectors Supplement
//          (U+E0100-U+E01EF), BiDi controls (U+202A-U+202E, U+2066-U+2069, U+200E, U+200F, U+061C), and zero-width /
//          default-ignorable smuggling chars (U+200B, U+2060-U+2064, U+206A-U+206F, U+FEFF, U+00AD, U+034F, U+180B-U+180F).
//       3. ANSI CSI, OSC, DCS/SOS/PM/APC, 2-byte ESC, and remaining C0/C1 controls (preserving `\n` and `\t`,
//          normalizing `\r\n` -> `\n` and stripping bare `\r`).
//       4. Joiners / basic variation selectors immediately adjacent to a delimiter char (keeps emoji ZWJ & scripts intact).
//       5. Forged LLM prompt-delimiter & wrapper tags (`untrusted_tokenbar_message`, `untrusted_hook_label`, `<|`,
//          `<<SYS>>`, `system-reminder`, `im_start`, `im_end`, `start_header_id`, `end_header_id`, `eot_id`,
//          `endoftext`, and common XML role/envelope tags).

const TAG = "untrusted_tokenbar_message";

/**
 * Single compiled fast-path trigger regex. Matches ONLY if the string contains:
 * - C0 controls other than `\n` (`\x0a`) and `\t` (`\x09`), DEL (`\x7f`), or C1 controls (`\x80-\x9f`);
 * - `<` or fullwidth `＜` (`\uFF1C`) that can start a forged prompt delimiter;
 * - lone surrogates (`\uD800-\uDFFF` in `/u` mode never matches valid astral code points);
 * - invisible Unicode Tags, Variation Selectors Supplement, BiDi controls, or zero-width smuggling characters.
 * Clean English, CJK (中文/日文/韓文), European scripts, and Emoji (including ZWJ/VS16 sequences) do NOT match
 * and return untouched with zero copy.
 */
export const NEEDS_NEUTRALIZE_RE =
  /[\x00-\x08\x0b-\x1f\x7f-\x9f<\uFF1C\uD800-\uDFFF\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}\u202A-\u202E\u2066-\u2069\u206A-\u206F\u200E\u200F\u061C\u200B\u2060-\u2064\uFEFF\u00AD\u034F\u180B-\u180F]/u;

/** Invisible prompt-smuggling, BiDi, Tag, and Variation Selectors Supplement characters (dropped by stripInvisible). */
const INVISIBLE_RE =
  /[\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}\u202A-\u202E\u2066-\u2069\u206A-\u206F\u200E\u200F\u061C\u200B\u2060-\u2064\uFEFF\u00AD\u034F\u180B-\u180F]/gu;

/** ANSI / terminal escape sequences (linear-time, non-backtracking). */
const OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x9d[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)/g;
const DCS_RE = /\x1b[PX^_][^\x1b]*\x1b\\/g;
const CSI_RE = /(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g;
const ESC2_RE = /\x1b[ -/]*[0-~]/g;
/** Remaining C0 controls (except `\t` \x09 and `\n` \x0a), DEL (\x7f), and C1 controls (\x80-\x9f). */
const C0_C1_RE = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;

/** A character a delimiter is built from: `<`, `/`, `|`, `>` (ASCII or fullwidth), an ASCII letter, `_` or `-`. */
const DELIM_CHAR_RE = /^[<\uFF1C/\uFF0F|\uFF5C>\uFF1EA-Za-z_-]$/;
const JOINER_RUN_RE = /[\u200C\u200D\uFE00-\uFE0F]+/g;

const LT = "[<\\uFF1C]";
const OPT_SLASH = "(?:([/\\uFF0F])\\s*)?";

const ROLE_NAMES =
  "system(?:[-_][a-z0-9_-]+)?|developer|human|assistant|user|instructions?|tool(?:[-_][a-z0-9_-]+)?|function_calls?|invoke|thinking|channel|im_start|im_end|start_header_id|end_header_id|eot_id|endoftext";

const DELIMITERS: ReadonlyArray<readonly [RegExp, (...args: string[]) => string]> = [
  [new RegExp(`${LT}\\s*${OPT_SLASH}${TAG}`, "gi"), (_m, sl) => `&lt;${sl ?? ""}${TAG}`],
  [new RegExp(`${LT}\\s*${OPT_SLASH}untrusted_hook_label`, "gi"), (_m, sl) => `&lt;${sl ?? ""}untrusted_hook_label`],
  [/[<\uFF1C]\s*[|\uFF5C]/g, () => "&lt;|"],
  [/[<\uFF1C]{2}\s*(?:([/\uFF0F])\s*)?SYS\s*[>\uFF1E]{2}/gi, (_m, sl) => `&lt;&lt;${sl ?? ""}SYS>>`],
  [new RegExp(`${LT}\\s*${OPT_SLASH}(${ROLE_NAMES})(?=[\\s>/\\uFF0F\\uFF1E]|$)`, "gi"), (_m, sl, tag) => `&lt;${sl ?? ""}${tag}`],
];

/**
 * Remove invisible prompt-smuggling and BiDi control characters; every other character is kept as it is. Lone
 * surrogates become U+FFFD first, so removing a control between two halves (`\uDB40` U+202E `\uDC49`) can never join
 * them into a new character (U+E0049) after the strip.
 */
export function stripInvisible(value: string): string {
  return value.toWellFormed().replace(INVISIBLE_RE, "");
}

/**
 * Strip ANSI CSI, OSC, DCS/SOS/PM/APC, 2-byte ESC sequences, and remaining C0/C1 controls while preserving `\n` and `\t`
 * (CRLF `\r\n` is normalized to `\n`; bare `\r` is stripped).
 */
export function stripControlsAndAnsi(value: string): string {
  return value
    .replace(OSC_RE, "")
    .replace(DCS_RE, "")
    .replace(CSI_RE, "")
    .replace(ESC2_RE, "")
    .replace(/\r\n/g, "\n")
    .replace(C0_C1_RE, "");
}

/**
 * Drop ZWNJ, ZWJ and basic variation-selector runs right next to a delimiter character in strict O(N) linear time,
 * keeping emoji sequences and non-ASCII scripts untouched.
 */
function stripDelimiterJoiners(s: string): string {
  return s.replace(JOINER_RUN_RE, (m, off: number) => {
    const prev = off > 0 ? s[off - 1]! : "";
    const next = off + m.length < s.length ? s[off + m.length]! : "";
    return DELIM_CHAR_RE.test(prev) || DELIM_CHAR_RE.test(next) ? "" : m;
  });
}

/**
 * Fast-path zero-copy output-sink neutralization at the LLM model boundary.
 * Clean strings return the exact input reference untouched; strings matching {@link NEEDS_NEUTRALIZE_RE} run the
 * slow path (lone-surrogate safety, invisible/BiDi/Tag stripping, ANSI/OSC/C0/C1 stripping keeping `\n`/`\t`,
 * delimiter-adjacent joiner stripping, and prompt-delimiter escaping). Idempotent.
 */
export function neutralize(body: string): string {
  if (!NEEDS_NEUTRALIZE_RE.test(body)) return body;
  let out = stripDelimiterJoiners(stripControlsAndAnsi(stripInvisible(body)));
  for (const [re, to] of DELIMITERS) out = out.replace(re, to);
  return out;
}
