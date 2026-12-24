package client

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/bluet/tokenbar-cli/internal/protocol"
	"github.com/bluet/tokenbar-cli/internal/store"
)

func newMCPTokenTestClient(t *testing.T, apiOrigin string) *Client {
	t.Helper()
	c, err := New(Config{
		APIOrigin: apiOrigin,
		Credentials: &store.Credentials{
			Origin:      apiOrigin,
			Address:     "alice@id.tokenbar.me",
			MasterToken: "tbk_mcptoken_test_master_00000001",
		},
	})
	if err != nil {
		t.Fatalf("New client: %v", err)
	}
	return c
}

func TestMCPTokens_CreateListRevokeContract(t *testing.T) {
	const platJWT = "eyJhbG...mcptoken_jwt"
	const sampleRawToken = "tbmcp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-abcde"

	var (
		mu             sync.Mutex
		createPayloads []map[string]any
		revokedPaths   []string
		listCalls      atomic.Int32
		revokeCalls    atomic.Int32
	)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method == http.MethodPost && r.URL.Path == "/login" {
			_ = json.NewEncoder(w).Encode(protocol.LoginResponse{
				Address:         "alice@id.tokenbar.me",
				JWT:             platJWT,
				JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
			return
		}
		if r.Header.Get("Authorization") != "Bearer "+platJWT {
			w.WriteHeader(http.StatusUnauthorized)
			_ = json.NewEncoder(w).Encode(protocol.ProblemDetails{Status: 401, Reason: "unauthorized"})
			return
		}

		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/me/mcp-tokens":
			var raw map[string]any
			if err := json.NewDecoder(r.Body).Decode(&raw); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			mu.Lock()
			createPayloads = append(createPayloads, raw)
			mu.Unlock()
			scopes := []string{"identity:read", "messaging", "bar:read", "bar:write"}
			if s, ok := raw["scopes"].([]any); ok && len(s) > 0 {
				scopes = make([]string, 0, len(s))
				for _, item := range s {
					if str, ok := item.(string); ok {
						scopes = append(scopes, str)
					}
				}
			}
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.CreateMCPTokenResponse{
				ID:          "mcp_0123456789abcdef01234567",
				Token:       sampleRawToken,
				TokenPrefix: "tbmcp_ABCDEFGH",
				Label:       raw["label"].(string),
				Scopes:      scopes,
				ExpiresAt:   "2027-03-24T00:00:00Z",
				CreatedAt:   "2026-12-24T00:00:00Z",
			})

		case r.Method == http.MethodGet && r.URL.Path == "/me/mcp-tokens":
			listCalls.Add(1)
			used := "2026-12-24T01:23:45Z"
			rev := "2026-12-24T02:00:00Z"
			_ = json.NewEncoder(w).Encode(protocol.ListMCPTokensResponse{
				Tokens: []protocol.MCPTokenMetadata{
					{
						ID:          "mcp_0123456789abcdef01234567",
						Label:       "Claude Code",
						TokenPrefix: "tbmcp_ABCDEFGH",
						Scopes:      []string{"identity:read", "messaging", "bar:read", "bar:write"},
						ExpiresAt:   "2027-03-24T00:00:00Z",
						LastUsedAt:  &used,
						RevokedAt:   nil,
						CreatedAt:   "2026-12-24T00:00:00Z",
					},
					{
						ID:          "mcp_9999999999abcdef01234567",
						Label:       "Old Cursor",
						TokenPrefix: "tbmcp_12345678",
						Scopes:      []string{"identity:read"},
						ExpiresAt:   "2027-01-24T00:00:00Z",
						LastUsedAt:  nil,
						RevokedAt:   &rev,
						CreatedAt:   "2026-12-01T00:00:00Z",
					},
				},
			})

		case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/me/mcp-tokens/"):
			revokeCalls.Add(1)
			id := strings.TrimPrefix(r.URL.Path, "/me/mcp-tokens/")
			mu.Lock()
			revokedPaths = append(revokedPaths, r.URL.Path)
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(protocol.RevokeMCPTokenResponse{
				ID:      id,
				Revoked: true,
			})

		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	c := newMCPTokenTestClient(t, srv.URL)
	ctx := context.Background()

	// 1. Create with defaults (scopes & expires_in_days omitted in wire JSON).
	createdDefault, err := c.CreateMCPToken(ctx, protocol.CreateMCPTokenRequest{
		Label: "  Claude Code  ",
	})
	if err != nil {
		t.Fatalf("CreateMCPToken default: %v", err)
	}
	if createdDefault.ID != "mcp_0123456789abcdef01234567" || createdDefault.Token != sampleRawToken || createdDefault.TokenPrefix != "tbmcp_ABCDEFGH" {
		t.Fatalf("unexpected CreateMCPTokenResponse: %+v", createdDefault)
	}

	// 2. Create with explicit scopes (including duplicate dedup) & expires_in_days.
	createdCustom, err := c.CreateMCPToken(ctx, protocol.CreateMCPTokenRequest{
		Label:         "Read-Only Hermes",
		Scopes:        []string{"identity:read", "messaging:read", "identity:read"},
		ExpiresInDays: 30,
	})
	if err != nil {
		t.Fatalf("CreateMCPToken custom: %v", err)
	}
	if len(createdCustom.Scopes) != 2 || createdCustom.Scopes[0] != "identity:read" || createdCustom.Scopes[1] != "messaging:read" {
		t.Fatalf("unexpected custom scopes: %+v", createdCustom.Scopes)
	}

	mu.Lock()
	if len(createPayloads) != 2 {
		t.Fatalf("expected 2 POST /me/mcp-tokens calls, got %d", len(createPayloads))
	}
	p0 := createPayloads[0]
	p1 := createPayloads[1]
	mu.Unlock()

	if p0["label"] != "Claude Code" {
		t.Fatalf("first create label = %v, want trimmed 'Claude Code'", p0["label"])
	}
	if _, hasScopes := p0["scopes"]; hasScopes {
		t.Fatalf("expected scopes omitted on default create, got %v", p0["scopes"])
	}
	if _, hasExp := p0["expires_in_days"]; hasExp {
		t.Fatalf("expected expires_in_days omitted on default create, got %v", p0["expires_in_days"])
	}
	if p1["label"] != "Read-Only Hermes" || p1["expires_in_days"] != float64(30) {
		t.Fatalf("unexpected second create payload: %+v", p1)
	}

	// 3. List tokens.
	listed, err := c.ListMCPTokens(ctx)
	if err != nil {
		t.Fatalf("ListMCPTokens: %v", err)
	}
	if listCalls.Load() != 1 || len(listed.Tokens) != 2 {
		t.Fatalf("ListMCPTokens got %d tokens (calls=%d)", len(listed.Tokens), listCalls.Load())
	}
	if listed.Tokens[0].LastUsedAt == nil || *listed.Tokens[0].LastUsedAt != "2026-12-24T01:23:45Z" || listed.Tokens[0].RevokedAt != nil {
		t.Fatalf("unexpected active token metadata: %+v", listed.Tokens[0])
	}
	if listed.Tokens[1].RevokedAt == nil || *listed.Tokens[1].RevokedAt != "2026-12-24T02:00:00Z" || listed.Tokens[1].LastUsedAt != nil {
		t.Fatalf("unexpected revoked token metadata: %+v", listed.Tokens[1])
	}

	// 4. Revoke token.
	revRes, err := c.RevokeMCPToken(ctx, "mcp_0123456789abcdef01234567")
	if err != nil {
		t.Fatalf("RevokeMCPToken: %v", err)
	}
	if !revRes.Revoked || revRes.ID != "mcp_0123456789abcdef01234567" || revokeCalls.Load() != 1 {
		t.Fatalf("unexpected revoke result: %+v (calls=%d)", revRes, revokeCalls.Load())
	}
	mu.Lock()
	if len(revokedPaths) != 1 || revokedPaths[0] != "/me/mcp-tokens/mcp_0123456789abcdef01234567" {
		t.Fatalf("unexpected revoke paths: %v", revokedPaths)
	}
	mu.Unlock()
}

func TestMCPTokens_LocalValidationZeroNetworkCalls(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer srv.Close()

	c := newMCPTokenTestClient(t, srv.URL)
	ctx := context.Background()

	badCreateReqs := []struct {
		name string
		req  protocol.CreateMCPTokenRequest
	}{
		{"empty_label", protocol.CreateMCPTokenRequest{Label: ""}},
		{"whitespace_label", protocol.CreateMCPTokenRequest{Label: "   "}},
		{"label_too_long_81", protocol.CreateMCPTokenRequest{Label: strings.Repeat("a", 81)}},
		{"label_control_char", protocol.CreateMCPTokenRequest{Label: "bad\x1blabel"}},
		{"forbidden_scope_all", protocol.CreateMCPTokenRequest{Label: "ok", Scopes: []string{"all"}}},
		{"forbidden_scope_identity", protocol.CreateMCPTokenRequest{Label: "ok", Scopes: []string{"identity"}}},
		{"forbidden_scope_bar_beer", protocol.CreateMCPTokenRequest{Label: "ok", Scopes: []string{"bar:beer"}}},
		{"unknown_scope", protocol.CreateMCPTokenRequest{Label: "ok", Scopes: []string{"admin:write"}}},
		{"empty_scope_entry", protocol.CreateMCPTokenRequest{Label: "ok", Scopes: []string{"identity:read", ""}}},
		{"negative_expires", protocol.CreateMCPTokenRequest{Label: "ok", ExpiresInDays: -1}},
		{"expires_over_365", protocol.CreateMCPTokenRequest{Label: "ok", ExpiresInDays: 366}},
	}
	for _, tc := range badCreateReqs {
		if _, err := c.CreateMCPToken(ctx, tc.req); !errors.Is(err, ErrInvalidInput) {
			t.Errorf("%s: err=%v, want ErrInvalidInput", tc.name, err)
		}
	}

	badIDs := []string{"", "   ", ".", "..", "../other", "mcp/1", "mcp?x=1", "mcp#frag", "mcp%2f1", "mcp\x00id"}
	for _, id := range badIDs {
		if _, err := c.RevokeMCPToken(ctx, id); !errors.Is(err, ErrInvalidInput) {
			t.Errorf("RevokeMCPToken(%q): err=%v, want ErrInvalidInput", id, err)
		}
	}

	if hits.Load() != 0 {
		t.Fatalf("expected 0 network calls on local validation errors, got %d", hits.Load())
	}
}

func TestMCPTokens_ErrorResponsesAndRevokedFalseGuard(t *testing.T) {
	const platJWT = "eyJhbG...mcptoken_err_jwt"

	var mode atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/login" {
			_ = json.NewEncoder(w).Encode(protocol.LoginResponse{
				Address: "alice@id.tokenbar.me", JWT: platJWT, JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
			return
		}
		switch mode.Load() {
		case 1:
			// 409 max active tokens (10)
			w.Header().Set("Content-Type", "application/problem+json")
			w.WriteHeader(http.StatusConflict)
			_ = json.NewEncoder(w).Encode(protocol.ProblemDetails{
				Status: 409, Reason: "mcp_token_limit_reached", Detail: "maximum 10 active MCP tokens",
			})
		case 2:
			// 403 delegated_forbidden
			w.Header().Set("Content-Type", "application/problem+json")
			w.WriteHeader(http.StatusForbidden)
			_ = json.NewEncoder(w).Encode(protocol.ProblemDetails{
				Status: 403, Reason: "delegated_forbidden", Detail: "delegated JWTs cannot manage MCP tokens",
			})
		case 3:
			// 200 with revoked=false -> must fail closed
			w.WriteHeader(http.StatusOK)
			_ = json.NewEncoder(w).Encode(map[string]any{"id": "mcp_1", "revoked": false})
		case 4:
			// 200 with null tokens slice -> normalized to non-nil empty slice
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"tokens":null}`))
		}
	}))
	defer srv.Close()

	c := newMCPTokenTestClient(t, srv.URL)
	ctx := context.Background()

	mode.Store(1)
	if _, err := c.CreateMCPToken(ctx, protocol.CreateMCPTokenRequest{Label: "11th"}); err == nil {
		t.Fatalf("expected 409 error")
	} else {
		var apiErr *APIError
		if !errors.As(err, &apiErr) || apiErr.Status != http.StatusConflict || apiErr.Problem.Reason != "mcp_token_limit_reached" {
			t.Fatalf("unexpected 409 error: %v", err)
		}
	}

	mode.Store(2)
	if _, err := c.ListMCPTokens(ctx); err == nil {
		t.Fatalf("expected 403 error")
	} else {
		var apiErr *APIError
		if !errors.As(err, &apiErr) || apiErr.Status != http.StatusForbidden || apiErr.Problem.Reason != "delegated_forbidden" {
			t.Fatalf("unexpected 403 error: %v", err)
		}
	}

	mode.Store(3)
	if _, err := c.RevokeMCPToken(ctx, "mcp_1"); err == nil || !strings.Contains(err.Error(), "without revoked=true") {
		t.Fatalf("expected revoked=false guard error, got: %v", err)
	}

	mode.Store(4)
	res, err := c.ListMCPTokens(ctx)
	if err != nil {
		t.Fatalf("ListMCPTokens null slice: %v", err)
	}
	if res.Tokens == nil || len(res.Tokens) != 0 {
		t.Fatalf("expected non-nil empty slice, got %#v", res.Tokens)
	}
}
