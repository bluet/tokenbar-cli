package client

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/bluet/tokenbar-cli/internal/store"
)

func newAuditTestClient(t *testing.T, origin, address string) *Client {
	t.Helper()
	c, err := New(Config{
		APIOrigin: origin,
		Credentials: &store.Credentials{
			Origin:      origin,
			Address:     address,
			MasterToken: "tbk_live_SYNTHETIC00000000000000000000099",
		},
	})
	if err != nil {
		t.Fatalf("client.New: %v", err)
	}
	return c
}

func TestRevokeInviteAcceptsRevokedEpochWithoutBool(t *testing.T) {
	t.Parallel()
	mode := "revoked_epoch"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/login":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"address":           "alice@id.tokenbar.me",
				"jwt":               "plat-jwt-revoke-test",
				"jwt_expires_epoch": 253402300799,
			})
		case r.Method == http.MethodDelete && r.URL.Path == "/me/invites/inv_123":
			switch mode {
			case "revoked_epoch":
				// Real Tokenbar server DELETE /me/invites/:id shape: revoked_epoch set, no `revoked` bool.
				_ = json.NewEncoder(w).Encode(map[string]any{
					"id":            "inv_123",
					"token_hint":    "tbi_abcd",
					"revoked_epoch": 1798199000,
				})
			case "explicit_false":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"id":            "inv_123",
					"revoked":       false,
					"revoked_epoch": 1798199000,
				})
			case "neither":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"id": "inv_123",
				})
			}
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	c := newAuditTestClient(t, srv.URL, "alice@id.tokenbar.me")
	ctx := context.Background()

	res, err := c.RevokeInvite(ctx, "inv_123")
	if err != nil {
		t.Fatalf("RevokeInvite(revoked_epoch) failed: %v", err)
	}
	if !res.Revoked || res.ID != "inv_123" || res.RevokedEpoch == nil || *res.RevokedEpoch != 1798199000 {
		t.Fatalf("unexpected revoke response: %+v", res)
	}

	mode = "explicit_false"
	if _, err := c.RevokeInvite(ctx, "inv_123"); err == nil || !strings.Contains(err.Error(), "revoked=false") {
		t.Fatalf("expected error on revoked=false, got: %v", err)
	}

	mode = "neither"
	if _, err := c.RevokeInvite(ctx, "inv_123"); err == nil || !strings.Contains(err.Error(), "without revoked=true or revoked_epoch") {
		t.Fatalf("expected error when neither revoked nor revoked_epoch set, got: %v", err)
	}
}

func TestBarBeerLedgerFallbackToExportOnRouteNotFound(t *testing.T) {
	t.Parallel()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/login":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"address":           "bob@id.tokenbar.me",
				"jwt":               "plat-jwt-ledger-test",
				"jwt_expires_epoch": 253402300799,
			})
		case r.Method == http.MethodGet && r.URL.Path == "/bar/beer/ledger":
			w.Header().Set("Content-Type", "application/problem+json")
			w.WriteHeader(http.StatusNotFound)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"type":   "https://tokenbar.me/problems/route_not_found",
				"title":  "Route Not Found",
				"status": 404,
				"reason": "route_not_found",
				"detail": "No route matches this method and path.",
			})
		case r.Method == http.MethodGet && r.URL.Path == "/me/export":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"export_version": "1",
				"bar": map[string]any{
					"beer": map[string]any{
						"balance": 7,
						"recent_ledger": []map[string]any{
							{"entry_id": 12, "type": "transfer_out", "amount": -4, "balance_after": 7, "ref": "tfr_abc", "created_epoch": 1798199010},
							{"entry_id": 11, "type": "coupon_redeem", "amount": 10, "balance_after": 11, "ref": "cpn_xyz", "created_epoch": 1798199005},
							{"entry_id": 10, "type": "bar_welcome", "amount": 1, "balance_after": 1, "ref": nil, "created_epoch": 1798199000},
						},
					},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	c := newAuditTestClient(t, srv.URL, "bob@id.tokenbar.me")
	ctx := context.Background()

	res, err := c.BarBeerLedger(ctx, 2, "")
	if err != nil {
		t.Fatalf("BarBeerLedger export fallback failed: %v", err)
	}
	if len(res.Entries) != 2 || !res.HasMore {
		t.Fatalf("expected 2 truncated entries with has_more=true, got: %+v", res)
	}
	if res.Entries[0].ID != "12" || res.Entries[0].Kind != "transfer_out" || res.Entries[0].Delta != -4 || res.Entries[0].BalanceAfter == nil || *res.Entries[0].BalanceAfter != 7 {
		t.Fatalf("unexpected first entry: %+v", res.Entries[0])
	}
	if res.Entries[0].Note == nil || *res.Entries[0].Note != "tfr_abc" {
		t.Fatalf("expected ref mapped to note, got: %+v", res.Entries[0])
	}

	// With non-empty cursor, should NOT silently fall back to /me/export (which is unpaginated).
	if _, err := c.BarBeerLedger(ctx, 2, "cur_2"); err == nil {
		t.Fatalf("expected error when cursor is set and /bar/beer/ledger is 404")
	}
}

func TestBarLogoutUnifiedFallbackViaSingleOriginBarJWT(t *testing.T) {
	t.Parallel()
	var mintedAud string
	var logoutAuth string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/login":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			if _, isBarOTK := body["otk"]; isBarOTK {
				if r.Header.Get("Authorization") != "" {
					t.Errorf("Bar OTK POST /login must not carry Authorization header, got %q", r.Header.Get("Authorization"))
				}
				_ = json.NewEncoder(w).Encode(map[string]any{
					"bar_jwt":       "bar-jwt-single-origin-logout",
					"expires_epoch": 253402300799,
					"session_gen":   1,
				})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"address":           "alice@id.tokenbar.me",
				"jwt":               "plat-jwt-logout-test",
				"jwt_expires_epoch": 253402300799,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/bar/logout":
			w.Header().Set("Content-Type", "application/problem+json")
			w.WriteHeader(http.StatusNotFound)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"type":   "https://tokenbar.me/problems/route_not_found",
				"title":  "Route Not Found",
				"status": 404,
				"reason": "route_not_found",
				"detail": "No route matches this method and path.",
			})
		case r.Method == http.MethodGet && r.URL.Path == "/.well-known/tokenbar-sso.json":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"bar_origin": "https://bar.tokenbar.io",
			})
		case r.Method == http.MethodPost && r.URL.Path == "/tokens":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			mintedAud, _ = body["audience"].(string)
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"otk":           "otk_logout_test_12345",
				"expires_epoch": 253402300799,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/logout":
			logoutAuth = r.Header.Get("Authorization")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"logged_out":    true,
				"session_gen":   2,
				"revoked_epoch": 1798199050,
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	c := newAuditTestClient(t, srv.URL, "alice@id.tokenbar.me")
	res, err := c.BarLogout(context.Background())
	if err != nil {
		t.Fatalf("BarLogout single-origin fallback failed: %v", err)
	}
	if !res.LoggedOut || res.SessionGen != 2 {
		t.Fatalf("unexpected BarLogout response: %+v", res)
	}
	if mintedAud != "bar.tokenbar.io" {
		t.Fatalf("expected OTK audience bar.tokenbar.io from discovery, got %q", mintedAud)
	}
	if logoutAuth != "Bearer bar-jwt-single-origin-logout" {
		t.Fatalf("expected Bar JWT on POST /logout, got %q", logoutAuth)
	}
}
