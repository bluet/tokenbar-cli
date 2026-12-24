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

func newConnectorTestClient(t *testing.T, apiOrigin string) *Client {
	t.Helper()
	c, err := New(Config{
		APIOrigin: apiOrigin,
		Credentials: &store.Credentials{
			Origin:      apiOrigin,
			Address:     "alice@id.tokenbar.me",
			MasterToken: "tbk_connector_test_master_00000001",
		},
	})
	if err != nil {
		t.Fatalf("New client: %v", err)
	}
	return c
}

func TestConnectors_BindListUnbindResumeContract(t *testing.T) {
	const (
		platJWT      = "eyJhbG...connector_jwt"
		tgBotToken   = "123456789:AAH_abcdefghijklmnopqrstuvwxyz12345"
		discBotToken = "MTIzNDU2Nzg5MDEyMzQ1Njc4" + "." + "GhIjKl" + "." + "MnOpQrStUvWxYz0123456789_-abcdef"
	)

	var (
		mu             sync.Mutex
		ticketPaths    []string
		bindPaths      []string
		bindPayloads   []map[string]any
		bindAuthHdrs   []string
		unbindPaths    []string
		resumePaths    []string
		listCalls      atomic.Int32
		ticketSequence atomic.Int32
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

		// Public direct-to-connector bind routes MUST NOT require or receive Platform JWT.
		if r.Method == http.MethodPost && (r.URL.Path == "/connectors/telegram/bind" || r.URL.Path == "/connectors/discord/bind") {
			var raw map[string]any
			if err := json.NewDecoder(r.Body).Decode(&raw); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			mu.Lock()
			bindPaths = append(bindPaths, r.URL.Path)
			bindPayloads = append(bindPayloads, raw)
			bindAuthHdrs = append(bindAuthHdrs, r.Header.Get("Authorization"))
			mu.Unlock()

			if r.URL.Path == "/connectors/telegram/bind" {
				w.WriteHeader(http.StatusCreated)
				_ = json.NewEncoder(w).Encode(protocol.BindConnectorResponse{
					BindingID:           "cb_tg_01",
					ConnectorType:       "telegram",
					ExternalBotID:       "123456789",
					ExternalBotUsername: "alice_tg_bot",
					Status:              "active",
					Rotated:             false,
				})
				return
			}
			w.WriteHeader(http.StatusOK)
			_ = json.NewEncoder(w).Encode(protocol.BindConnectorResponse{
				BindingID:           "cb_dc_01",
				ConnectorType:       "discord",
				ExternalBotID:       "987654321012345678",
				ExternalBotUsername: "alice_discord_bot",
				Status:              "active",
				Rotated:             true,
			})
			return
		}

		// All /me/connectors* endpoints require Platform JWT.
		if r.Header.Get("Authorization") != "Bearer "+platJWT {
			w.WriteHeader(http.StatusUnauthorized)
			_ = json.NewEncoder(w).Encode(protocol.ProblemDetails{Status: 401, Reason: "unauthorized"})
			return
		}

		switch {
		case r.Method == http.MethodPost && (r.URL.Path == "/me/connectors/telegram/setup-tickets" || r.URL.Path == "/me/connectors/discord/setup-tickets"):
			ct := "telegram"
			if strings.Contains(r.URL.Path, "/discord/") {
				ct = "discord"
			}
			n := ticketSequence.Add(1)
			mu.Lock()
			ticketPaths = append(ticketPaths, r.URL.Path)
			mu.Unlock()
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.CreateConnectorSetupTicketResponse{
				SetupTicket:   "cst_ticket_value_0123456789abcdef_" + string(rune('0'+n)),
				ConnectorType: ct,
				ExpiresAt:     "2026-12-24T00:02:00Z",
			})

		case r.Method == http.MethodGet && r.URL.Path == "/me/connectors":
			listCalls.Add(1)
			detail := "missing_dm_intent"
			_ = json.NewEncoder(w).Encode(protocol.ListConnectorsResponse{
				Bindings: []protocol.ConnectorBinding{
					{
						ID:                  "cb_tg_01",
						ConnectorType:       "telegram",
						ExternalBotID:       "123456789",
						ExternalBotUsername: "alice_tg_bot",
						Status:              "active",
						StatusDetail:        nil,
						CreatedAt:           "2026-12-24T00:00:00Z",
						UpdatedAt:           "2026-12-24T00:01:00Z",
					},
					{
						ID:                  "cb_dc_01",
						ConnectorType:       "discord",
						ExternalBotID:       "987654321012345678",
						ExternalBotUsername: "alice_discord_bot",
						Status:              "paused_config_error",
						StatusDetail:        &detail,
						CreatedAt:           "2026-12-24T00:00:00Z",
						UpdatedAt:           "2026-12-24T00:02:00Z",
					},
				},
			})

		case r.Method == http.MethodDelete && strings.HasPrefix(r.URL.Path, "/me/connectors/"):
			id := strings.TrimPrefix(r.URL.Path, "/me/connectors/")
			if id == "" || strings.Contains(id, "/") {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			mu.Lock()
			unbindPaths = append(unbindPaths, r.URL.Path)
			already := len(unbindPaths) > 1
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(protocol.UnbindConnectorResponse{
				ID:             id,
				ConnectorType:  "telegram",
				Status:         "deleting",
				Generation:     2,
				RevokedGrants:  3,
				CancelledJobs:  1,
				AlreadyDeleted: already,
			})

		case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/me/connectors/") && strings.HasSuffix(r.URL.Path, "/resume"):
			id := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/me/connectors/"), "/resume")
			if id == "" || strings.Contains(id, "/") {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			mu.Lock()
			resumePaths = append(resumePaths, r.URL.Path)
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(protocol.ResumeConnectorResponse{
				ID:            id,
				ConnectorType: "discord",
				Status:        "active",
				Generation:    3,
				Resumed:       true,
			})

		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	c := newConnectorTestClient(t, srv.URL)
	ctx := context.Background()

	// 1. Bind Telegram (takeover=false -> omitted in JSON)
	tgRes, err := c.BindConnector(ctx, "TELEGRAM", "  "+tgBotToken+"\n", false)
	if err != nil {
		t.Fatalf("BindConnector telegram: %v", err)
	}
	if tgRes.BindingID != "cb_tg_01" || tgRes.ConnectorType != "telegram" || tgRes.Status != "active" || tgRes.Rotated {
		t.Fatalf("unexpected telegram bind response: %+v", tgRes)
	}

	// 2. Bind Discord (takeover=true, rotated=true)
	dcRes, err := c.BindConnector(ctx, "discord", discBotToken, true)
	if err != nil {
		t.Fatalf("BindConnector discord: %v", err)
	}
	if dcRes.BindingID != "cb_dc_01" || !dcRes.Rotated || dcRes.ExternalBotUsername != "alice_discord_bot" {
		t.Fatalf("unexpected discord bind response: %+v", dcRes)
	}

	mu.Lock()
	if len(ticketPaths) != 2 || ticketPaths[0] != "/me/connectors/telegram/setup-tickets" || ticketPaths[1] != "/me/connectors/discord/setup-tickets" {
		t.Fatalf("unexpected ticket paths: %v", ticketPaths)
	}
	if len(bindPaths) != 2 || bindPaths[0] != "/connectors/telegram/bind" || bindPaths[1] != "/connectors/discord/bind" {
		t.Fatalf("unexpected bind paths: %v", bindPaths)
	}
	for i, auth := range bindAuthHdrs {
		if auth != "" {
			t.Fatalf("POST /connectors/*/bind[%d] MUST NOT send Authorization header, got %q", i, auth)
		}
	}
	if bindPayloads[0]["bot_token"] != tgBotToken {
		t.Fatalf("telegram bind payload bot_token mismatch")
	}
	if _, hasTakeover := bindPayloads[0]["takeover"]; hasTakeover {
		t.Fatalf("expected takeover omitted when false, got %v", bindPayloads[0]["takeover"])
	}
	if bindPayloads[1]["bot_token"] != discBotToken || bindPayloads[1]["takeover"] != true {
		t.Fatalf("discord bind payload mismatch: %+v", bindPayloads[1])
	}
	mu.Unlock()

	// 3. List connectors
	listed, err := c.ListConnectors(ctx)
	if err != nil {
		t.Fatalf("ListConnectors: %v", err)
	}
	if listCalls.Load() != 1 || len(listed.Bindings) != 2 {
		t.Fatalf("ListConnectors got %d bindings (calls=%d)", len(listed.Bindings), listCalls.Load())
	}
	if listed.Bindings[1].StatusDetail == nil || *listed.Bindings[1].StatusDetail != "missing_dm_intent" {
		t.Fatalf("unexpected StatusDetail: %+v", listed.Bindings[1])
	}

	// 4. Unbind connector (DELETE /me/connectors/:binding_id)
	unbRes, err := c.UnbindConnector(ctx, "cb_tg_01")
	if err != nil {
		t.Fatalf("UnbindConnector: %v", err)
	}
	if unbRes.ID != "cb_tg_01" || unbRes.ConnectorType != "telegram" || unbRes.Status != "deleting" ||
		unbRes.Generation != 2 || unbRes.RevokedGrants != 3 || unbRes.CancelledJobs != 1 || unbRes.AlreadyDeleted {
		t.Fatalf("unexpected unbind response: %+v", unbRes)
	}
	// Idempotent second unbind returns already_deleted=true
	unbRes2, err := c.UnbindConnector(ctx, "cb_tg_01")
	if err != nil {
		t.Fatalf("UnbindConnector second call: %v", err)
	}
	if !unbRes2.AlreadyDeleted || unbRes2.ID != "cb_tg_01" {
		t.Fatalf("unexpected second unbind response: %+v", unbRes2)
	}

	// 5. Resume connector (POST /me/connectors/:binding_id/resume)
	resRes, err := c.ResumeConnector(ctx, "cb_dc_01")
	if err != nil {
		t.Fatalf("ResumeConnector: %v", err)
	}
	if resRes.ID != "cb_dc_01" || resRes.ConnectorType != "discord" || resRes.Status != "active" ||
		resRes.Generation != 3 || !resRes.Resumed {
		t.Fatalf("unexpected resume response: %+v", resRes)
	}

	mu.Lock()
	if len(unbindPaths) != 2 || unbindPaths[0] != "/me/connectors/cb_tg_01" || unbindPaths[1] != "/me/connectors/cb_tg_01" {
		t.Fatalf("unexpected unbind paths: %v", unbindPaths)
	}
	if len(resumePaths) != 1 || resumePaths[0] != "/me/connectors/cb_dc_01/resume" {
		t.Fatalf("unexpected resume paths: %v", resumePaths)
	}
	mu.Unlock()
}

func TestConnectors_LocalValidationZeroNetworkCalls(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer srv.Close()

	c := newConnectorTestClient(t, srv.URL)
	ctx := context.Background()

	badTypes := []string{"", "   ", "slack", "whatsapp", "telegram\x00", "../telegram"}
	for _, ct := range badTypes {
		if _, err := c.CreateConnectorSetupTicket(ctx, ct); !errors.Is(err, ErrInvalidInput) {
			t.Errorf("CreateConnectorSetupTicket(%q): err=%v, want ErrInvalidInput", ct, err)
		}
		if _, err := c.BindConnector(ctx, ct, "123456789:AAH_abcdefghijklmnopqrstuvwxyz12345", false); !errors.Is(err, ErrInvalidInput) {
			t.Errorf("BindConnector(%q): err=%v, want ErrInvalidInput", ct, err)
		}
	}

	badTokens := []string{"", "   ", "tok with space", "tok\x1bctrl", strings.Repeat("x", maxConnectorBotTokenBytes+1)}
	for _, tok := range badTokens {
		if _, err := c.BindConnector(ctx, "telegram", tok, false); !errors.Is(err, ErrInvalidInput) {
			t.Errorf("BindConnector(bad token len=%d): err=%v, want ErrInvalidInput", len(tok), err)
		} else if len(tok) >= 6 && strings.Contains(err.Error(), tok) {
			t.Errorf("BindConnector error echoed secret token!")
		}
	}

	badTickets := []string{"", "   ", "not_cst_prefix", "cst_has space", "cst_\x00bad"}
	for _, tk := range badTickets {
		if _, err := c.BindConnectorWithTicket(ctx, "discord", protocol.BindConnectorRequest{
			SetupTicket: tk,
			BotToken:    "valid_token_value",
		}); !errors.Is(err, ErrInvalidInput) {
			t.Errorf("BindConnectorWithTicket(ticket=%q): err=%v, want ErrInvalidInput", tk, err)
		}
	}

	badIDs := []string{"", "   ", ".", "..", "../other", "cb/1", "cb?x=1", "cb#frag", "cb%2f1", "cb\x00id"}
	for _, id := range badIDs {
		if _, err := c.UnbindConnector(ctx, id); !errors.Is(err, ErrInvalidInput) {
			t.Errorf("UnbindConnector(id=%q): err=%v, want ErrInvalidInput", id, err)
		}
		if _, err := c.ResumeConnector(ctx, id); !errors.Is(err, ErrInvalidInput) {
			t.Errorf("ResumeConnector(id=%q): err=%v, want ErrInvalidInput", id, err)
		}
	}

	if hits.Load() != 0 {
		t.Fatalf("expected 0 network calls on local validation errors, got %d", hits.Load())
	}
}

func TestConnectors_ErrorRedactionAndNullListNormalization(t *testing.T) {
	const (
		platJWT      = "eyJhbG...connector_err_jwt"
		discBotToken = "MTIzNDU2Nzg5MDEyMzQ1Njc4" + "." + "GhIjKl" + "." + "MnOpQrStUvWxYz0123456789_-secret"
		setupTicket  = "cst_secret_ticket_0123456789abcdef"
	)

	var mode atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/login" {
			_ = json.NewEncoder(w).Encode(protocol.LoginResponse{
				Address: "alice@id.tokenbar.me", JWT: platJWT, JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
			return
		}
		switch {
		case r.URL.Path == "/me/connectors/discord/setup-tickets":
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.CreateConnectorSetupTicketResponse{
				SetupTicket:   setupTicket,
				ConnectorType: "discord",
				ExpiresAt:     "2026-12-24T00:02:00Z",
			})
		case r.URL.Path == "/connectors/discord/bind":
			// Simulate a buggy upstream echoing back both bot_token and setup_ticket in 409 detail.
			w.Header().Set("Content-Type", "application/problem+json")
			w.WriteHeader(http.StatusConflict)
			_ = json.NewEncoder(w).Encode(protocol.ProblemDetails{
				Status: 409,
				Reason: "bot_already_bound",
				Detail: "failed for token " + discBotToken + " using " + setupTicket,
			})
		case r.URL.Path == "/me/connectors" && mode.Load() == 1:
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`{"bindings":null}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	c := newConnectorTestClient(t, srv.URL)
	ctx := context.Background()

	_, err := c.BindConnector(ctx, "discord", discBotToken, false)
	if err == nil {
		t.Fatalf("expected 409 error on bind")
	}
	var apiErr *APIError
	if !errors.As(err, &apiErr) || apiErr.Status != http.StatusConflict || apiErr.Problem.Reason != "bot_already_bound" {
		t.Fatalf("unexpected 409 error: %v", err)
	}
	if strings.Contains(err.Error(), discBotToken) || strings.Contains(err.Error(), setupTicket) ||
		strings.Contains(apiErr.Problem.Detail, discBotToken) || strings.Contains(apiErr.Problem.Detail, setupTicket) {
		t.Fatalf("connector error leaked secret: err=%q detail=%q", err.Error(), apiErr.Problem.Detail)
	}

	mode.Store(1)
	res, err := c.ListConnectors(ctx)
	if err != nil {
		t.Fatalf("ListConnectors null slice: %v", err)
	}
	if res.Bindings == nil || len(res.Bindings) != 0 {
		t.Fatalf("expected non-nil empty slice, got %#v", res.Bindings)
	}
}
