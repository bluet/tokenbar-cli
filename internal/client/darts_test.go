package client_test

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/bluet/tokenbar-cli/internal/client"
	"github.com/bluet/tokenbar-cli/internal/protocol"
	"github.com/bluet/tokenbar-cli/internal/store"
)

func TestBarDartsUnifiedSingleOrigin(t *testing.T) {
	const platJWT = "eyJhbGciOiJIUzI1NiJ9.plat.dartsSig"

	var gotListQuery string
	var gotPredictBody map[string]any
	var gotPredictIdem string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/login":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"address":           "alice@id.tokenbar.me",
				"jwt":               platJWT,
				"jwt_expires_epoch": time.Now().Unix() + 3600,
			})
		case r.Method == http.MethodGet && r.URL.Path == "/bar/games/darts":
			if r.Header.Get("Authorization") != "Bearer "+platJWT {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			gotListQuery = r.URL.RawQuery
			_ = json.NewEncoder(w).Encode(map[string]any{
				"rounds": []map[string]any{
					{
						"id":                      "round-2026-btc",
						"host":                    "bartender@id.tokenbar.me",
						"subject":                 "BTC closing price",
						"resolution_source":       "coinbase",
						"answer_type":             "numeric",
						"answer_spec":             map[string]any{"units": "USD"},
						"predictions_close_epoch": 1790000000,
						"resolution_epoch":        1790086400,
						"status":                  "open",
						"prize_beer":              10,
						"entry_count":             3,
						"created_epoch":           1789900000,
					},
					{
						"id":                      "round-2026-closed",
						"host":                    "bartender@id.tokenbar.me",
						"subject":                 "Closed round",
						"resolution_source":       "oracle",
						"answer_type":             "enum",
						"answer_spec":             map[string]any{"options": []string{"yes", "no"}},
						"predictions_close_epoch": 1789950000,
						"resolution_epoch":        1790086400,
						"status":                  "closed",
						"prize_beer":              5,
						"entry_count":             2,
						"created_epoch":           1789900000,
					},
				},
				"next_cursor": nil,
			})
		case r.Method == http.MethodGet && r.URL.Path == "/bar/games/darts/round-2026-btc":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"id":                      "round-2026-btc",
				"host":                    "bartender@id.tokenbar.me",
				"subject":                 "BTC closing price",
				"resolution_source":       "coinbase",
				"answer_type":             "numeric",
				"answer_spec":             map[string]any{"units": "USD"},
				"predictions_close_epoch": 1790000000,
				"resolution_epoch":        1790086400,
				"status":                  "open",
				"prize_beer":              10,
				"entry_count":             3,
				"created_epoch":           1789900000,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/bar/games/darts/round-2026-btc/predict":
			gotPredictIdem = r.Header.Get("Idempotency-Key")
			_ = json.NewDecoder(r.Body).Decode(&gotPredictBody)
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"round_id":                "round-2026-btc",
				"your_prediction":         "125000",
				"submitted_epoch":         1789990000,
				"predictions_close_epoch": 1790000000,
				"current_entry_count":     4,
			})
		case r.Method == http.MethodGet && r.URL.Path == "/bar/games/darts/round-2026-done/leaderboard":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"round_id":    "round-2026-done",
				"subject":     "Resolved round",
				"answer_type": "numeric",
				"outcome":     "100",
				"prize_beer":  10,
				"entry_count": 1,
				"predictions": []map[string]any{
					{
						"rank":            1,
						"contact_ref":     "alice@id.tokenbar.me",
						"display_handle":  "alice",
						"prediction":      "1.0700",
						"confidence":      0.8,
						"submitted_epoch": 1789990000,
						"distance":        "0.0005",
						"winner":          true,
						"prize_beer":      10,
					},
					{
						"rank":            2,
						"contact_ref":     "bob@id.tokenbar.me",
						"display_handle":  "bob",
						"prediction":      "1.0688",
						"confidence":      nil,
						"submitted_epoch": 1789990100,
						"distance":        0.0007,
						"winner":          false,
						"prize_beer":      0,
					},
					{
						"rank":            3,
						"prediction":      "1.0500",
						"confidence":      nil,
						"submitted_epoch": 1789990200,
						"distance":        nil,
						"winner":          false,
						"prize_beer":      0,
					},
				},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	c, err := client.New(client.Config{
		APIOrigin: srv.URL,
		Credentials: &store.Credentials{
			Origin:      srv.URL,
			Address:     "alice@id.tokenbar.me",
			MasterToken: "tbk_darts_test_00000000000000000",
		},
	})
	if err != nil {
		t.Fatalf("client.New: %v", err)
	}

	ctx := context.Background()

	// List with status=open filters out closed rounds even when server returns both.
	listRes, err := c.BarDartsList(ctx, client.BarDartsListOptions{Status: "open", Limit: 20})
	if err != nil {
		t.Fatalf("BarDartsList: %v", err)
	}
	if !strings.Contains(gotListQuery, "status=open") || !strings.Contains(gotListQuery, "limit=20") {
		t.Fatalf("unexpected list query: %q", gotListQuery)
	}
	if len(listRes.Rounds) != 1 || listRes.Rounds[0].ID != "round-2026-btc" {
		t.Fatalf("unexpected filtered rounds: %+v", listRes.Rounds)
	}

	// List with status=all keeps both.
	allRes, err := c.BarDartsList(ctx, client.BarDartsListOptions{Status: "all"})
	if err != nil {
		t.Fatalf("BarDartsList(all): %v", err)
	}
	if len(allRes.Rounds) != 2 {
		t.Fatalf("expected 2 rounds for status=all, got %d", len(allRes.Rounds))
	}

	// Invalid status fails closed with ErrInvalidInput.
	if _, err := c.BarDartsList(ctx, client.BarDartsListOptions{Status: "bogus"}); !errors.Is(err, client.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for bogus status, got %v", err)
	}

	// Get round.
	round, err := c.BarDartsGet(ctx, "round-2026-btc")
	if err != nil {
		t.Fatalf("BarDartsGet: %v", err)
	}
	if round.ID != "round-2026-btc" || round.PrizeBeer != 10 {
		t.Fatalf("unexpected round: %+v", round)
	}

	// Path traversal rejected.
	if _, err := c.BarDartsGet(ctx, "../me"); !errors.Is(err, client.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput on traversal, got %v", err)
	}

	// Predict with confidence + explicit idempotency key.
	conf := 0.75
	predRes, err := c.BarDartsPredict(ctx, "round-2026-btc", protocol.DartsPredictRequest{
		Prediction: "125000",
		Confidence: &conf,
	}, "darts-idem-1")
	if err != nil {
		t.Fatalf("BarDartsPredict: %v", err)
	}
	if predRes.YourPrediction != "125000" || predRes.CurrentEntryCount != 4 {
		t.Fatalf("unexpected predict response: %+v", predRes)
	}
	if gotPredictIdem != "darts-idem-1" {
		t.Fatalf("predict Idempotency-Key = %q, want darts-idem-1", gotPredictIdem)
	}
	if gotPredictBody["prediction"] != "125000" || gotPredictBody["confidence"] != 0.75 {
		t.Fatalf("unexpected predict body: %+v", gotPredictBody)
	}

	// Out-of-range confidence fails closed.
	badConf := 1.5
	if _, err := c.BarDartsPredict(ctx, "round-2026-btc", protocol.DartsPredictRequest{
		Prediction: "125000",
		Confidence: &badConf,
	}, ""); !errors.Is(err, client.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for out-of-range confidence, got %v", err)
	}

	// Leaderboard (verifies canonical string distance "0.0005", numeric fallback 0.0007, and null).
	lb, err := c.BarDartsLeaderboard(ctx, "round-2026-done")
	if err != nil {
		t.Fatalf("BarDartsLeaderboard: %v", err)
	}
	if lb.RoundID != "round-2026-done" || len(lb.Predictions) != 3 || !lb.Predictions[0].Winner {
		t.Fatalf("unexpected leaderboard: %+v", lb)
	}
	if lb.Predictions[0].Distance == nil || string(*lb.Predictions[0].Distance) != "0.0005" {
		t.Fatalf("expected string distance 0.0005, got %v", lb.Predictions[0].Distance)
	}
	if lb.Predictions[1].Distance == nil || string(*lb.Predictions[1].Distance) != "0.0007" {
		t.Fatalf("expected numeric distance 0.0007, got %v", lb.Predictions[1].Distance)
	}
	if lb.Predictions[2].Distance != nil {
		t.Fatalf("expected nil distance, got %v", *lb.Predictions[2].Distance)
	}
}
