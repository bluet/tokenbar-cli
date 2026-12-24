package client

import (
	"context"
	"fmt"
	"net/http"
	"net/url"
	"strings"
	"unicode/utf8"

	"github.com/bluet/tokenbar-cli/internal/protocol"
)

// AllowedMCPTokenScopes lists the permitted scope subset for v0.7d tbmcp_* opaque tokens.
// "all", "identity", and "bar:beer" are never permitted on tbmcp_* tokens.
var AllowedMCPTokenScopes = []string{
	"identity:read",
	"messaging:read",
	"messaging",
	"bar:read",
	"bar:write",
}

var allowedMCPTokenScopeSet = map[string]bool{
	"identity:read":  true,
	"messaging:read": true,
	"messaging":      true,
	"bar:read":       true,
	"bar:write":      true,
}

// ValidateMCPTokenLabel checks that label is 1..80 runes without control characters
// and returns the trimmed label.
func ValidateMCPTokenLabel(label string) (string, error) {
	if hasControlChars(label) {
		return "", fmt.Errorf("%w: mcp token label contains control character", ErrInvalidInput)
	}
	trimmed := strings.TrimSpace(label)
	if trimmed == "" {
		return "", fmt.Errorf("%w: mcp token label is required (1..%d chars)", ErrInvalidInput, protocol.MCPTokenMaxLabelRunes)
	}
	if n := utf8.RuneCountInString(trimmed); n > protocol.MCPTokenMaxLabelRunes {
		return "", fmt.Errorf("%w: mcp token label is %d chars, exceeds max %d", ErrInvalidInput, n, protocol.MCPTokenMaxLabelRunes)
	}
	return trimmed, nil
}

// ValidateMCPTokenScopes validates an optional list of scopes for tbmcp_* opaque tokens,
// deduplicating while preserving order. Nil/empty input returns (nil, nil) so the server
// applies its default scope set.
func ValidateMCPTokenScopes(scopes []string) ([]string, error) {
	if len(scopes) == 0 {
		return nil, nil
	}
	seen := make(map[string]bool, len(scopes))
	out := make([]string, 0, len(scopes))
	for _, raw := range scopes {
		if hasControlChars(raw) {
			return nil, fmt.Errorf("%w: mcp token scope contains control character", ErrInvalidInput)
		}
		s := strings.TrimSpace(raw)
		if s == "" {
			return nil, fmt.Errorf("%w: mcp token scope must not be empty", ErrInvalidInput)
		}
		if !allowedMCPTokenScopeSet[s] {
			return nil, fmt.Errorf("%w: unsupported mcp token scope %q (allowed: %s)", ErrInvalidInput, s, strings.Join(AllowedMCPTokenScopes, ", "))
		}
		if !seen[s] {
			seen[s] = true
			out = append(out, s)
		}
	}
	return out, nil
}

// ValidateMCPTokenExpiresInDays checks that expires_in_days is in 1..365 (or 0 when omitted and !required).
func ValidateMCPTokenExpiresInDays(days int, required bool) error {
	if !required && days == 0 {
		return nil
	}
	if days < protocol.MCPTokenMinExpiresDays || days > protocol.MCPTokenMaxExpiresDays {
		return fmt.Errorf("%w: expires_in_days must be between %d and %d, got %d",
			ErrInvalidInput, protocol.MCPTokenMinExpiresDays, protocol.MCPTokenMaxExpiresDays, days)
	}
	return nil
}

// ValidateMCPTokenID validates an MCP token ID path segment before sending a request.
func ValidateMCPTokenID(id string) (string, error) {
	return validatePathSegment("mcp_token_id", id)
}

// CreateMCPToken mints a revocable, narrow-scoped tbmcp_* opaque token via POST /me/mcp-tokens
// (Platform JWT only; raw token is returned once and never again).
func (c *Client) CreateMCPToken(ctx context.Context, req protocol.CreateMCPTokenRequest) (*protocol.CreateMCPTokenResponse, error) {
	label, err := ValidateMCPTokenLabel(req.Label)
	if err != nil {
		return nil, err
	}
	scopes, err := ValidateMCPTokenScopes(req.Scopes)
	if err != nil {
		return nil, err
	}
	if err := ValidateMCPTokenExpiresInDays(req.ExpiresInDays, false); err != nil {
		return nil, err
	}

	payload := protocol.CreateMCPTokenRequest{
		Label:         label,
		Scopes:        scopes,
		ExpiresInDays: req.ExpiresInDays,
	}
	var out protocol.CreateMCPTokenResponse
	if err := c.doPlatformAuth(ctx, http.MethodPost, "/me/mcp-tokens", nil, payload, &out, http.StatusCreated, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// ListMCPTokens lists remote MCP tokens (metadata only; never raw token or hash) via GET /me/mcp-tokens.
func (c *Client) ListMCPTokens(ctx context.Context) (*protocol.ListMCPTokensResponse, error) {
	var out protocol.ListMCPTokensResponse
	if err := c.doPlatformAuth(ctx, http.MethodGet, "/me/mcp-tokens", nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	if out.Tokens == nil {
		out.Tokens = []protocol.MCPTokenMetadata{}
	}
	return &out, nil
}

// RevokeMCPToken idempotently revokes an MCP token via DELETE /me/mcp-tokens/{id}.
func (c *Client) RevokeMCPToken(ctx context.Context, tokenID string) (*protocol.RevokeMCPTokenResponse, error) {
	tid, err := ValidateMCPTokenID(tokenID)
	if err != nil {
		return nil, fmt.Errorf("revoke mcp token: %w", err)
	}
	path := "/me/mcp-tokens/" + url.PathEscape(tid)
	var rawOut struct {
		ID      string `json:"id"`
		Revoked *bool  `json:"revoked"`
	}
	status, err := c.doPlatformAuthWithStatus(ctx, http.MethodDelete, path, nil, nil, &rawOut, http.StatusOK)
	if err != nil {
		return nil, err
	}
	if rawOut.Revoked == nil || !*rawOut.Revoked {
		return nil, fmt.Errorf("revoke mcp token %s: server returned HTTP %d without revoked=true", tid, status)
	}
	out := protocol.RevokeMCPTokenResponse{
		ID:      rawOut.ID,
		Revoked: true,
	}
	if out.ID == "" {
		out.ID = tid
	}
	return &out, nil
}
