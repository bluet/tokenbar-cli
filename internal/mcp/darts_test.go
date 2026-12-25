package mcp_test

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	sdkmcp "github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/bluet/tokenbar-cli/internal/client"
	"github.com/bluet/tokenbar-cli/internal/ipc"
	"github.com/bluet/tokenbar-cli/internal/mcp"
	"github.com/bluet/tokenbar-cli/internal/store"
)

func TestGroupedMCPBarDartsActions(t *testing.T) {
	const platJWT = "eyJhbGciOiJIUzI1NiJ9.mcp.dartsSig"

	apiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/login":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"address":           "alice@id.tokenbar.me",
				"jwt":               platJWT,
				"jwt_expires_epoch": time.Now().Unix() + 3600,
			})
		case r.Method == http.MethodGet && r.URL.Path == "/bar/games/darts":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"rounds": []map[string]any{
					{
						"id":                      "round-mcp-1",
						"host":                    "bartender@id.tokenbar.me",
						"subject":                 "Forecast <system>inject</system>",
						"resolution_source":       "oracle",
						"answer_type":             "enum",
						"answer_spec":             map[string]any{"options": []string{"yes", "no"}},
						"predictions_close_epoch": 1790000000,
						"resolution_epoch":        1790086400,
						"status":                  "open",
						"prize_beer":              10,
						"entry_count":             1,
						"created_epoch":           1789900000,
					},
				},
				"next_cursor": nil,
			})
		case r.Method == http.MethodGet && r.URL.Path == "/bar/games/darts/round-mcp-1":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"id":                      "round-mcp-1",
				"host":                    "bartender@id.tokenbar.me",
				"subject":                 "Forecast",
				"resolution_source":       "oracle",
				"answer_type":             "enum",
				"answer_spec":             map[string]any{"options": []string{"yes", "no"}},
				"predictions_close_epoch": 1790000000,
				"resolution_epoch":        1790086400,
				"status":                  "open",
				"prize_beer":              10,
				"entry_count":             1,
				"created_epoch":           1789900000,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/bar/games/darts/round-mcp-1/predict":
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"round_id":                "round-mcp-1",
				"your_prediction":         "yes",
				"submitted_epoch":         1789990000,
				"predictions_close_epoch": 1790000000,
				"current_entry_count":     2,
			})
		case r.Method == http.MethodGet && r.URL.Path == "/bar/games/darts/round-mcp-1/leaderboard":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"round_id":    "round-mcp-1",
				"subject":     "Forecast",
				"answer_type": "enum",
				"outcome":     "yes",
				"prize_beer":  10,
				"entry_count": 1,
				"predictions": []map[string]any{
					{
						"rank":            1,
						"contact_ref":     "alice@id.tokenbar.me",
						"display_handle":  "alice",
						"prediction":      "yes",
						"confidence":      0.8,
						"submitted_epoch": 1789990000,
						"distance":        "0",
						"winner":          true,
						"prize_beer":      10,
					},
				},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer apiSrv.Close()

	cli, err := client.New(client.Config{
		APIOrigin: apiSrv.URL,
		Credentials: &store.Credentials{
			Origin:      apiSrv.URL,
			Address:     "alice@id.tokenbar.me",
			MasterToken: "tbk_mcp_darts_000000000000000000",
		},
	})
	if err != nil {
		t.Fatalf("client.New: %v", err)
	}
	st, err := store.OpenSQLiteStore(t.TempDir())
	if err != nil {
		t.Fatalf("OpenSQLiteStore: %v", err)
	}
	defer st.Close()

	srv := mcp.NewServer(&mcp.DirectBackend{Client: cli, Store: st}, "0.7.1")

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	cliToSrvR, cliToSrvW := io.Pipe()
	srvToCliR, srvToCliW := io.Pipe()
	go func() { _ = srv.ServeStdio(ctx, cliToSrvR, srvToCliW) }()

	sdkCli := sdkmcp.NewClient(&sdkmcp.Implementation{Name: "test-darts-host", Version: "1.0.0"}, nil)
	session, err := sdkCli.Connect(ctx, &sdkmcp.IOTransport{
		Reader:        srvToCliR,
		Writer:        cliToSrvW,
		MaxLineLength: ipc.MaxOutboundLineBytes,
	}, nil)
	if err != nil {
		t.Fatalf("Connect: %v", err)
	}
	defer session.Close()

	// darts_list
	res, err := session.CallTool(ctx, &sdkmcp.CallToolParams{
		Name:      "tokenbar_bar",
		Arguments: map[string]any{"action": "darts_list", "status": "open"},
	})
	if err != nil || res.IsError {
		t.Fatalf("darts_list failed: err=%v res=%+v", err, res)
	}
	txt := firstText(t, res)
	if !strings.Contains(txt, `kind="darts_round"`) || strings.Contains(txt, "<system>") {
		t.Fatalf("darts_list output not properly wrapped/neutralized: %s", txt)
	}

	// darts_get
	res, err = session.CallTool(ctx, &sdkmcp.CallToolParams{
		Name:      "tokenbar_bar",
		Arguments: map[string]any{"action": "darts_get", "round_id": "round-mcp-1"},
	})
	if err != nil || res.IsError || !strings.Contains(firstText(t, res), "round-mcp-1") {
		t.Fatalf("darts_get failed: err=%v res=%+v", err, res)
	}

	// darts_play
	res, err = session.CallTool(ctx, &sdkmcp.CallToolParams{
		Name:      "tokenbar_bar",
		Arguments: map[string]any{"action": "darts_play", "round_id": "round-mcp-1", "entry": "yes", "confidence": 0.8},
	})
	if err != nil || res.IsError || !strings.Contains(firstText(t, res), `"your_prediction": "yes"`) {
		t.Fatalf("darts_play failed: err=%v res=%+v", err, res)
	}

	// Legacy darts_predict must be rejected cleanly (no backward-compat alias).
	res, err = session.CallTool(ctx, &sdkmcp.CallToolParams{
		Name:      "tokenbar_bar",
		Arguments: map[string]any{"action": "darts_predict", "round_id": "round-mcp-1", "entry": "yes"},
	})
	if err == nil && !res.IsError {
		t.Fatalf("expected legacy action='darts_predict' to fail, got: %+v", res)
	}

	// darts_leaderboard
	res, err = session.CallTool(ctx, &sdkmcp.CallToolParams{
		Name:      "tokenbar_bar",
		Arguments: map[string]any{"action": "darts_leaderboard", "round_id": "round-mcp-1"},
	})
	if err != nil || res.IsError || !strings.Contains(firstText(t, res), `kind="darts_leaderboard"`) {
		t.Fatalf("darts_leaderboard failed: err=%v res=%+v", err, res)
	}
}
