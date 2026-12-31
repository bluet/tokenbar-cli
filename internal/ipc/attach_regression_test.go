//go:build unix

package ipc

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/bluet/tokenbar-cli/internal/client"
	"github.com/bluet/tokenbar-cli/internal/store"
)

func TestAttachBridgeHalfCloseFlushesResponseAndBarDartsPlay(t *testing.T) {
	t.Parallel()
	var gotBody map[string]any
	httpSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/login":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"address":           "alice@id.tokenbar.me",
				"jwt":               "plat-jwt-ipc-attach",
				"jwt_expires_epoch": 253402300799,
			})
		case r.Method == http.MethodGet && r.URL.Path == "/me":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"address": "alice@id.tokenbar.me",
			})
		case r.Method == http.MethodPost && r.URL.Path == "/bar/games/darts/round-ipc-1/predict":
			_ = json.NewDecoder(r.Body).Decode(&gotBody)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"round_id":                "round-ipc-1",
				"your_prediction":         gotBody["prediction"],
				"current_entry_count":     3,
				"predictions_close_epoch": 1798200000,
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer httpSrv.Close()

	// Use short path in /tmp so macOS Unix socket 104-byte path limit is never exceeded.
	dir, err := os.MkdirTemp("", "tb-att-")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })

	st, err := store.OpenSQLiteStore(filepath.Join(dir, "st"))
	if err != nil {
		t.Fatalf("OpenSQLiteStore: %v", err)
	}
	defer st.Close()

	c, err := client.New(client.Config{
		APIOrigin: httpSrv.URL,
		Credentials: &store.Credentials{
			Origin:      httpSrv.URL,
			Address:     "alice@id.tokenbar.me",
			MasterToken: "tbk_live_SYNTHETIC00000000000000000000088",
		},
	})
	if err != nil {
		t.Fatalf("client.New: %v", err)
	}
	sockPath := filepath.Join(dir, "a.sock")
	srv, err := NewServer(ServerConfig{
		SocketPath: sockPath,
		Client:     c,
		Store:      st,
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	go func() { _ = srv.Serve(ctx) }()
	defer srv.Close()

	// Pipe three pipelined requests and immediately close stdin (EOF).
	// AttachBridge must half-close the Unix socket write side so all three responses flush to stdout.
	input := strings.Join([]string{
		`{"jsonrpc":"2.0","id":1,"method":"account.whoami","params":{}}`,
		`{"jsonrpc":"2.0","id":2,"method":"bar.darts_play","params":{"round_id":"round-ipc-1","entry":"4250","confidence":0.75}}`,
		`{"jsonrpc":"2.0","id":3,"method":"bar.darts_predict","params":{"round_id":"round-ipc-1","prediction":"4250"}}`,
	}, "\n") + "\n"

	var stdout bytes.Buffer
	if err := AttachBridge(ctx, sockPath, srv.CapabilityToken(), "test-attach", strings.NewReader(input), &stdout); err != nil {
		t.Fatalf("AttachBridge: %v", err)
	}

	lines := strings.Split(strings.TrimSpace(stdout.String()), "\n")
	if len(lines) != 3 {
		t.Fatalf("expected 3 flushed JSON-RPC responses after stdin EOF, got %d:\n%s", len(lines), stdout.String())
	}

	var r1, r2, r3 struct {
		ID     int             `json:"id"`
		Result json.RawMessage `json:"result"`
		Error  *RPCError       `json:"error"`
	}
	if err := json.Unmarshal([]byte(lines[0]), &r1); err != nil || r1.Error != nil || !strings.Contains(string(r1.Result), "alice@id.tokenbar.me") {
		t.Fatalf("response 1 (account.whoami) mismatch: err=%v line=%s", err, lines[0])
	}
	if err := json.Unmarshal([]byte(lines[1]), &r2); err != nil || r2.Error != nil || !strings.Contains(string(r2.Result), `"your_prediction":"4250"`) {
		t.Fatalf("response 2 (bar.darts_play) mismatch: err=%v line=%s", err, lines[1])
	}
	if gotBody["prediction"] != "4250" || gotBody["confidence"] != 0.75 {
		t.Fatalf("unexpected upstream wire body for bar.darts_play: %+v", gotBody)
	}
	if err := json.Unmarshal([]byte(lines[2]), &r3); err != nil || r3.Error == nil || r3.Error.Code != CodeMethodNotFound {
		t.Fatalf("response 3 (legacy bar.darts_predict) should return MethodNotFound, got: err=%v line=%s", err, lines[2])
	}
}
