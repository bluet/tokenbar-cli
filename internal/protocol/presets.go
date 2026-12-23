package protocol

import (
	"fmt"
	"strings"
)

const (
	// PresetOpen strips allowlist/rate/size rules and retains only blocklist rules.
	PresetOpen = "open"
	// PresetStandard holds unknown senders (with 30-day potential-reply admission), rate-limits, and caps body size.
	PresetStandard = "standard"
	// PresetStrict denies unknown senders, rate-limits, and caps body size.
	PresetStrict = "strict"
)

// DefaultPresetAllowlistAddresses returns the platform accounts admitted by default
// in `standard` and `strict` presets unless already blocklisted (2026-12-22 parity).
// If idDomain is empty, DefaultIDDomain ("id.tokenbar.me") is used.
func DefaultPresetAllowlistAddresses(idDomain string) []string {
	domain := strings.ToLower(strings.TrimSpace(idDomain))
	if domain == "" {
		domain = DefaultIDDomain
	}
	return []string{
		"system@" + domain,
		"bartender@" + domain,
	}
}

// ExpandPreset expands a named receiver-policy preset ("open" | "standard" | "strict")
// against currentRules, matching packages/messaging/src/presets.ts (2026-12-22 rules):
//   - Preserves existing `blocklist` rules in order.
//   - `open` returns only the preserved `blocklist` rules.
//   - `standard` and `strict` preserve existing `allowlist` addresses (deduplicated) and
//     include `system@<idDomain>` and `bartender@<idDomain>` unless blocklisted (case-insensitive).
//   - Appends `rate_limit_per_sender` (30/hour) and `max_body_size` (32768 bytes).
func ExpandPreset(preset string, currentRules []map[string]any, idDomain ...string) ([]map[string]any, error) {
	switch preset {
	case PresetOpen, PresetStandard, PresetStrict:
	default:
		return nil, fmt.Errorf("unknown preset %q (expected open, standard, or strict)", preset)
	}

	domain := DefaultIDDomain
	if len(idDomain) > 0 && strings.TrimSpace(idDomain[0]) != "" {
		domain = strings.ToLower(strings.TrimSpace(idDomain[0]))
	}

	blocked := make([]map[string]any, 0)
	for _, rule := range currentRules {
		if rule == nil {
			continue
		}
		if typ, _ := rule["type"].(string); typ == "blocklist" {
			blocked = append(blocked, cloneRuleMap(rule))
		}
	}
	if preset == PresetOpen {
		return blocked, nil
	}

	blockedAddresses := make(map[string]struct{})
	for _, rule := range blocked {
		for _, addr := range extractStringSlice(rule["addresses"]) {
			blockedAddresses[strings.ToLower(addr)] = struct{}{}
		}
	}

	addresses := make([]string, 0)
	seen := make(map[string]struct{})
	seenLower := make(map[string]struct{})
	for _, rule := range currentRules {
		if rule == nil {
			continue
		}
		if typ, _ := rule["type"].(string); typ == "allowlist" {
			for _, addr := range extractStringSlice(rule["addresses"]) {
				if _, ok := seen[addr]; !ok {
					seen[addr] = struct{}{}
					seenLower[strings.ToLower(addr)] = struct{}{}
					addresses = append(addresses, addr)
				}
			}
		}
	}

	for _, addr := range DefaultPresetAllowlistAddresses(domain) {
		lower := strings.ToLower(addr)
		if _, isBlocked := blockedAddresses[lower]; isBlocked {
			continue
		}
		if _, already := seenLower[lower]; already {
			continue
		}
		seen[addr] = struct{}{}
		seenLower[lower] = struct{}{}
		addresses = append(addresses, addr)
	}

	allowlist := map[string]any{
		"type":      "allowlist",
		"addresses": addresses,
	}
	if preset == PresetStrict {
		allowlist["on_miss"] = "deny"
	} else {
		allowlist["on_miss"] = "hold"
		allowlist["admit_if"] = map[string]any{
			"is_potential_reply": true,
			"reply_window_days":  30,
		}
	}

	out := make([]map[string]any, 0, len(blocked)+3)
	out = append(out, blocked...)
	out = append(out,
		allowlist,
		map[string]any{"type": "rate_limit_per_sender", "max_per_hour": 30},
		map[string]any{"type": "max_body_size", "bytes": 32768},
	)
	return out, nil
}

func extractStringSlice(v any) []string {
	switch s := v.(type) {
	case []string:
		return s
	case []any:
		out := make([]string, 0, len(s))
		for _, item := range s {
			if str, ok := item.(string); ok {
				out = append(out, str)
			}
		}
		return out
	default:
		return nil
	}
}

func cloneRuleMap(src map[string]any) map[string]any {
	dst := make(map[string]any, len(src))
	for k, v := range src {
		switch val := v.(type) {
		case []string:
			cp := make([]string, len(val))
			copy(cp, val)
			dst[k] = cp
		case []any:
			cp := make([]any, len(val))
			copy(cp, val)
			dst[k] = cp
		case map[string]any:
			dst[k] = cloneRuleMap(val)
		default:
			dst[k] = v
		}
	}
	return dst
}
