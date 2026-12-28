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

func newV08TestClient(t *testing.T, handler http.HandlerFunc) (*client.Client, *httptest.Server) {
	t.Helper()
	const platJWT = "eyJhbGciOiJFZERTQSJ9.v08test.signature000001"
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
			_ = json.NewEncoder(w).Encode(protocol.ProblemDetails{Status: 401, Title: "Unauthorized", Reason: "unauthorized"})
			return
		}
		handler(w, r)
	}))
	t.Cleanup(srv.Close)

	c, err := client.New(client.Config{
		APIOrigin: srv.URL,
		Credentials: &store.Credentials{
			Origin:      srv.URL,
			Address:     "alice@id.tokenbar.me",
			MasterToken: "tbk_v08_client_test_00000000000001",
		},
	})
	if err != nil {
		t.Fatalf("client.New: %v", err)
	}
	return c, srv
}

func TestV08ClientInboxAckAndBatch(t *testing.T) {
	var lastInboxQuery string
	var gotAckIDs []string
	var gotBatchReq protocol.BatchSendRequest
	var gotBatchIdem string

	c, _ := newV08TestClient(t, func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/inbox":
			lastInboxQuery = r.URL.RawQuery
			_ = json.NewEncoder(w).Encode(map[string]any{
				"items": []map[string]any{
					{
						"id":        "msg_1",
						"kind":      "message",
						"audience":  "dm",
						"from":      "bob@id.tokenbar.me",
						"sent_at":   "2026-12-28T00:00:00Z",
						"untrusted": map[string]any{"text": "Hello 世界"},
					},
					{
						"id":         "ntc_1",
						"kind":       "notice",
						"from":       nil,
						"event_type": "group.promoted",
						"event_data": map[string]any{"group_id": "grp_1"},
					},
				},
				"group_pointers": []map[string]any{
					{
						"group_id":     "grp_1",
						"ack_id":       "grp_ack:grp_1:42",
						"unread_count": 3,
						"head_seq":     "42",
						"untrusted":    map[string]any{"title": "Core"},
					},
				},
				"held": map[string]any{"dm_count": 2, "group_count": 1},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/messages/ack":
			var req protocol.V08AckRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			gotAckIDs = req.IDs
			_ = json.NewEncoder(w).Encode(protocol.V08AckResponse{
				Acked:        []string{"msg_1", "grp_ack:grp_1:42"},
				AlreadyAcked: []string{"msg_0"},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/messages/batch":
			gotBatchIdem = r.Header.Get("Idempotency-Key")
			_ = json.NewDecoder(r.Body).Decode(&gotBatchReq)
			qr := 0
			_ = json.NewEncoder(w).Encode(protocol.BatchSendResponse{
				DeliveredCount:    1,
				HeldCount:         1,
				FailedCount:       1,
				QuotaRemaining:    &qr,
				RetryAfterSeconds: 30,
				Results: []protocol.BatchRecipientResult{
					{To: "bob@id.tokenbar.me", Status: "delivered", MessageID: "msg_b1"},
					{To: "carol@id.tokenbar.me", Status: "held", MessageID: "msg_b2"},
					{To: "dave@id.tokenbar.me", Status: "rate_limited", RetryAfterSeconds: 30},
				},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	})

	ctx := context.Background()

	inb, err := c.GetInbox(ctx, client.InboxOptions{Limit: 25, MaxBytes: 65536})
	if err != nil {
		t.Fatalf("GetInbox: %v", err)
	}
	if !strings.Contains(lastInboxQuery, "limit=25") || !strings.Contains(lastInboxQuery, "max_bytes=65536") {
		t.Fatalf("unexpected inbox query: %q", lastInboxQuery)
	}
	if len(inb.Items) != 2 || len(inb.AllGroupPointers()) != 1 || inb.AllGroupPointers()[0].AckID != "grp_ack:grp_1:42" {
		t.Fatalf("unexpected inbox response: %+v", inb)
	}
	dmH, _, grpH, _ := inb.ResolvedHeldCounts()
	if dmH != 2 || grpH != 1 {
		t.Fatalf("unexpected held counts: dm=%d grp=%d", dmH, grpH)
	}

	ackRes, err := c.AckV08(ctx, []string{"msg_1", "grp_ack:grp_1:42", "msg_0"})
	if err != nil {
		t.Fatalf("AckV08: %v", err)
	}
	if len(gotAckIDs) != 3 || len(ackRes.Acked) != 2 || len(ackRes.AlreadyAcked) != 1 {
		t.Fatalf("unexpected ack result: sent=%v res=%+v", gotAckIDs, ackRes)
	}

	batchRes, err := c.SendMessageBatch(ctx, protocol.BatchSendRequest{
		To:   []string{"bob@id.tokenbar.me", "carol@id.tokenbar.me", "dave@id.tokenbar.me"},
		Text: "Fleet update",
	}, "batch-idem-1")
	if err != nil {
		t.Fatalf("SendMessageBatch: %v", err)
	}
	if gotBatchIdem != "batch-idem-1" || len(gotBatchReq.To) != 3 || batchRes.DeliveredCount != 1 || batchRes.RetryAfterSeconds != 30 {
		t.Fatalf("unexpected batch result: idem=%q req=%+v res=%+v", gotBatchIdem, gotBatchReq, batchRes)
	}

	// Reject >100 recipients client-side.
	tooMany := make([]string, 101)
	for i := range tooMany {
		tooMany[i] = "p@id.tokenbar.me"
	}
	if _, err := c.SendMessageBatch(ctx, protocol.BatchSendRequest{To: tooMany, Text: "x"}, ""); !errors.Is(err, client.ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for >100 recipients, got %v", err)
	}
}

func TestV08ClientBarBeerSendLedgerAndDartsVoidedMine(t *testing.T) {
	var gotTransferPath, gotTransferIdem, gotDartsQuery string

	c, _ := newV08TestClient(t, func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/bar/beer/ledger":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"items": []map[string]any{
					{"id": "led_v08", "type": "transfer_out", "amount": -5, "created_at": "2026-12-28T01:00:00Z"},
				},
				"next_cursor":  "cur_2",
				"generated_at": "2026-12-28T01:05:00Z",
			})
		case r.Method == http.MethodPost && r.URL.Path == "/bar/beer/transfers":
			gotTransferPath = r.URL.Path
			gotTransferIdem = r.Header.Get("Idempotency-Key")
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.BeerTransferResponse{
				TransferID: "tfr_v08_1",
				To:         "bob@id.tokenbar.me",
				Amount:     7,
				Balance:    protocol.BeerBalanceOnly{Beer: 93},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/bar/games/darts":
			gotDartsQuery = r.URL.RawQuery
			_ = json.NewEncoder(w).Encode(map[string]any{
				"items": []map[string]any{
					{"id": "round-voided-1", "status": "voided", "subject": "Canceled round", "answer_type": "numeric"},
				},
				"next_cursor": nil,
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	})

	ctx := context.Background()

	led, err := c.BarBeerLedger(ctx, 20, "cur_1")
	if err != nil {
		t.Fatalf("BarBeerLedger: %v", err)
	}
	if len(led.Entries) != 1 || led.Entries[0].ID != "led_v08" || led.Entries[0].Delta != -5 || led.Entries[0].Kind != "transfer_out" || led.Entries[0].CreatedAt != "2026-12-28T01:00:00Z" {
		t.Fatalf("unexpected v0.8 ledger normalization: %+v", led.Entries)
	}

	sent, err := c.BarBeerSend(ctx, protocol.BeerTransferRequest{To: "bob@id.tokenbar.me", Amount: 7}, "beer-v08-key")
	if err != nil {
		t.Fatalf("BarBeerSend: %v", err)
	}
	if gotTransferPath != "/bar/beer/transfers" || gotTransferIdem != "beer-v08-key" || sent.TransferID != "tfr_v08_1" {
		t.Fatalf("unexpected BarBeerSend: path=%q idem=%q res=%+v", gotTransferPath, gotTransferIdem, sent)
	}

	darts, err := c.BarDartsList(ctx, client.BarDartsListOptions{Status: "voided", Mine: true, Limit: 10})
	if err != nil {
		t.Fatalf("BarDartsList(voided, mine): %v", err)
	}
	if !strings.Contains(gotDartsQuery, "status=voided") || !strings.Contains(gotDartsQuery, "mine=true") {
		t.Fatalf("unexpected darts query: %q", gotDartsQuery)
	}
	if len(darts.Rounds) != 1 || darts.Rounds[0].ID != "round-voided-1" {
		t.Fatalf("unexpected darts rounds: %+v", darts.Rounds)
	}
}
