package sanitize

import (
	"fmt"
	"regexp"
	"strings"
	"unicode/utf8"
)

const unicodeWS = `[\s\p{Zs}\x{2028}\x{2029}\x{3164}\x{2800}\x{180E}\x{115F}\x{1160}\x{FFA0}]`

var (
	reWrapperTag = regexp.MustCompile(`(?i)[<\x{FF1C}]` + unicodeWS + `*(?:([/\x{FF0F}])` + unicodeWS + `*)?untrusted_tokenbar_message`)
	reHookTag    = regexp.MustCompile(`(?i)[<\x{FF1C}]` + unicodeWS + `*(?:([/\x{FF0F}])` + unicodeWS + `*)?untrusted_hook_label`)
	rePipeDelim  = regexp.MustCompile(`[<\x{FF1C}]` + unicodeWS + `*[|\x{FF5C}]`)
	reLlamaSys   = regexp.MustCompile(`(?i)[<\x{FF1C}]{2}` + unicodeWS + `*(?:([/\x{FF0F}])` + unicodeWS + `*)?SYS` + unicodeWS + `*[>\x{FF1E}]{2}`)
	reXMLRoleTag = regexp.MustCompile(`(?i)[<\x{FF1C}]` + unicodeWS + `*(?:([/\x{FF0F}])` + unicodeWS + `*)?(system(?:[-_][a-z0-9_-]+)?|developer|human|assistant|user|instructions?|tool(?:[-_][a-z0-9_-]+)?|function_calls?|invoke|thinking|channel|im_start|im_end|sys|start_header_id|end_header_id|eot_id)([\s\p{Zs}\x{2028}\x{2029}\x{3164}\x{2800}\x{180E}\x{115F}\x{1160}\x{FFA0}>/\x{FF0F}\x{FF1E}]|$)`)
)

// isControlRune reports whether r is a C0/C1/DEL control character (excluding \n and \t).
func isControlRune(r rune) bool {
	if r == '\n' || r == '\t' {
		return false
	}
	return r < 0x20 || r == 0x7F || (r >= 0x80 && r <= 0x9F)
}

// isBiDiRune reports whether r is a Unicode BiDi override, isolate, embedding, or mark.
func isBiDiRune(r rune) bool {
	return (r >= 0x202A && r <= 0x202E) ||
		(r >= 0x2066 && r <= 0x2069) ||
		r == 0x200E || r == 0x200F || r == 0x061C
}

// isInvisibleSupplementary reports whether r is in Unicode Tags (U+E0000–U+E007F)
// or Variation Selectors Supplement (U+E0100–U+E01EF).
func isInvisibleSupplementary(r rune) bool {
	return (r >= 0xE0000 && r <= 0xE007F) || (r >= 0xE0100 && r <= 0xE01EF)
}

// isInvisibleBMP reports whether r is a BMP invisible smuggling/format control rune.
// Note: U+200C (ZWNJ), U+200D (ZWJ), and U+FE00–U+FE0F (BMP variation selectors) are
// intentionally excluded here so legitimate emoji sequences (👨‍👩‍👧‍👦, ❤️) stay zero-copy
// and are only stripped when adjacent to forged delimiter tags.
func isInvisibleBMP(r rune) bool {
	return r == 0x200B ||
		(r >= 0x2060 && r <= 0x2064) ||
		(r >= 0x206A && r <= 0x206F) ||
		r == 0xFEFF ||
		r == 0x00AD ||
		r == 0x034F ||
		(r >= 0x180B && r <= 0x180F)
}

func isDelimiterJoiner(r rune) bool {
	return r == 0x200C || r == 0x200D || (r >= 0xFE00 && r <= 0xFE0F) ||
		r == 0x3164 || r == 0x2800 || r == 0x180E || r == 0x115F || r == 0x1160 || r == 0xFFA0
}

func isDelimChar(r rune) bool {
	switch r {
	case '<', '\uFF1C', '/', '\uFF0F', '|', '\uFF5C', '>', '\uFF1E', '_', '-':
		return true
	}
	return (r >= 'A' && r <= 'Z') || (r >= 'a' && r <= 'z')
}

// scanString inspects s with zero allocations.
// needsEscape is true if s contains invalid UTF-8, C0/C1 controls (other than \n/\t),
// BiDi overrides/marks, or invisible Unicode Tag/Variation/zero-width runes.
// hasAngle is true if s contains '<' or fullwidth '\uFF1C'.
func scanString(s string) (needsEscape bool, hasAngle bool) {
	for i := 0; i < len(s); {
		c := s[i]
		if c < utf8.RuneSelf {
			if c == '<' {
				hasAngle = true
			} else if c != '\n' && c != '\t' && (c < 0x20 || c == 0x7F) {
				needsEscape = true
			}
			i++
			continue
		}
		r, size := utf8.DecodeRuneInString(s[i:])
		if r == utf8.RuneError && size == 1 {
			needsEscape = true
			i++
			continue
		}
		if r == '\uFF1C' {
			hasAngle = true
		} else if isControlRune(r) || isBiDiRune(r) || isInvisibleBMP(r) || isInvisibleSupplementary(r) {
			needsEscape = true
		}
		i += size
	}
	return needsEscape, hasAngle
}

// EscapeTerminal escapes ANSI/OSC/C0/C1 control characters (keeping \n and \t),
// BiDi override/isolate/mark runes, and invisible Unicode Tag / Variation Supplement /
// zero-width smuggling runes into visible printable escape sequences.
// Clean UTF-8 (ASCII, CJK, European scripts, Emoji) returns s directly with zero allocations.
func EscapeTerminal(s string) string {
	needsEscape, _ := scanString(s)
	if !needsEscape {
		return s
	}
	valid := strings.ToValidUTF8(s, string(utf8.RuneError))
	var b strings.Builder
	b.Grow(len(valid) + 16)
	for _, r := range valid {
		switch {
		case r == '\n' || r == '\t':
			b.WriteRune(r)
		case isControlRune(r):
			fmt.Fprintf(&b, `\x%02x`, r)
		case isBiDiRune(r) || isInvisibleBMP(r):
			fmt.Fprintf(&b, `\u%04x`, r)
		case isInvisibleSupplementary(r):
			fmt.Fprintf(&b, `\U%08x`, r)
		default:
			b.WriteRune(r)
		}
	}
	return b.String()
}

func stripDelimiterJoiners(s string) string {
	hasJoiner := false
	for _, r := range s {
		if isDelimiterJoiner(r) {
			hasJoiner = true
			break
		}
	}
	if !hasJoiner {
		return s
	}
	runes := []rune(s)
	var b strings.Builder
	b.Grow(len(s))
	n := len(runes)
	changed := false
	for i := 0; i < n; {
		if !isDelimiterJoiner(runes[i]) {
			b.WriteRune(runes[i])
			i++
			continue
		}
		start := i
		for i < n && isDelimiterJoiner(runes[i]) {
			i++
		}
		prevDelim := start > 0 && isDelimChar(runes[start-1])
		nextDelim := i < n && isDelimChar(runes[i])
		if prevDelim || nextDelim {
			changed = true
			continue
		}
		for j := start; j < i; j++ {
			b.WriteRune(runes[j])
		}
	}
	if !changed {
		return s
	}
	return b.String()
}

func neutralizeDelimiters(s string) string {
	out := stripDelimiterJoiners(s)
	if reWrapperTag.MatchString(out) {
		out = reWrapperTag.ReplaceAllString(out, "&lt;${1}untrusted_tokenbar_message")
	}
	if reHookTag.MatchString(out) {
		out = reHookTag.ReplaceAllString(out, "&lt;${1}untrusted_hook_label")
	}
	if rePipeDelim.MatchString(out) {
		out = rePipeDelim.ReplaceAllString(out, "&lt;|")
	}
	if reLlamaSys.MatchString(out) {
		out = reLlamaSys.ReplaceAllString(out, "&lt;&lt;${1}SYS>>")
	}
	if reXMLRoleTag.MatchString(out) {
		out = reXMLRoleTag.ReplaceAllString(out, "&lt;${1}${2}${3}")
	}
	return out
}

// Neutralize applies full CLI output-sink neutralization to peer-authored UTF-8 text:
//   - Fast-path zero-copy return for clean UTF-8 (ASCII, CJK, European scripts, Emoji).
//   - Escapes ANSI/OSC/C0/C1 controls (preserving \n and \t), BiDi overrides/marks,
//     and invisible Unicode Tag / Variation Supplement blocks.
//   - Defangs forged LLM prompt-delimiter tags (system-reminder, im_start, im_end,
//     SYS, start_header_id, untrusted_tokenbar_message, etc.).
func Neutralize(s string) string {
	needsEscape, hasAngle := scanString(s)
	if !needsEscape && !hasAngle {
		return s
	}
	out := s
	if needsEscape {
		out = EscapeTerminal(out)
	}
	if hasAngle {
		out = neutralizeDelimiters(out)
	}
	return out
}

// NeutralizeLine renders peer-authored text on a single terminal-safe line,
// replacing newlines with literal `\n` and tabs with spaces before neutralization.
func NeutralizeLine(s string) string {
	if !strings.ContainsAny(s, "\n\t") {
		return Neutralize(s)
	}
	out := EscapeTerminal(s)
	out = strings.ReplaceAll(out, "\n", `\n`)
	out = strings.ReplaceAll(out, "\t", " ")
	if strings.ContainsAny(out, "<\uFF1C") {
		out = neutralizeDelimiters(out)
	}
	return out
}

// Text returns s untouched when raw is true, or Neutralize(s) otherwise.
func Text(s string, raw bool) string {
	if raw {
		return s
	}
	return Neutralize(s)
}

// Line returns s untouched when raw is true, or NeutralizeLine(s) otherwise.
func Line(s string, raw bool) string {
	if raw {
		return s
	}
	return NeutralizeLine(s)
}

// Any recursively neutralizes string values inside arbitrary JSON-decoded maps/slices
// when raw is false, or returns v untouched when raw is true.
func Any(v any, raw bool) any {
	if raw || v == nil {
		return v
	}
	switch x := v.(type) {
	case string:
		return Neutralize(x)
	case []string:
		out := make([]string, len(x))
		for i, item := range x {
			out[i] = Neutralize(item)
		}
		return out
	case []any:
		out := make([]any, len(x))
		for i, item := range x {
			out[i] = Any(item, false)
		}
		return out
	case map[string]any:
		out := make(map[string]any, len(x))
		for k, val := range x {
			out[Neutralize(k)] = Any(val, false)
		}
		return out
	case map[string]string:
		out := make(map[string]string, len(x))
		for k, val := range x {
			out[Neutralize(k)] = Neutralize(val)
		}
		return out
	default:
		return v
	}
}
