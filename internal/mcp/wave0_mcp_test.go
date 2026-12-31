package mcp_test

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	sdkmcp "github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/bluet/tokenbar-cli/internal/client"
	"github.com/bluet/tokenbar-cli/internal/ipc"
	"github.com/bluet/tokenbar-cli/internal/mcp"
	"github.com/bluet/tokenbar-cli/internal/protocol"
	"github.com/bluet/tokenbar-cli/internal/store"
)

func connectMCP(t *testing.T, srv *mcp.Server) (*sdkmcp.ClientSession, func()) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	c2sR, c2sW := io.Pipe()
	s2cR, s2cW := io.Pipe()
	go func() {
		_ = srv.ServeStdio(ctx, c2sR, s2cW)
	}()
	sdkCli := sdkmcp.NewClient(&sdkmcp.Implementation{Name: "wave0-test", Version: "1.0.0"}, nil)
	session, err := sdkCli.Connect(ctx, &sdkmcp.IOTransport{
		Reader:        s2cR,
		Writer:        c2sW,
		MaxLineLength: ipc.MaxOutboundLineBytes,
	}, nil)
	if err != nil {
		cancel()
		t.Fatalf("Connect MCP: %v", err)
	}
	return session, func() {
		_ = session.Close()
		_ = c2sW.Close()
		_ = s2cR.Close()
		cancel()
	}
}

func TestMCPNoBarStripsBarToolsAndGuardsSharedTools(t *testing.T) {
	cli, st, _, _ := setupMCPServers(t)

	srv := mcp.NewServerWithOptions(&mcp.DirectBackend{Client: cli, Store: st}, "0.6.0-cli.1", mcp.ServerOptions{NoBar: true})
	session, cleanup := connectMCP(t, srv)
	defer cleanup()

	ctx := context.Background()
	listRes, err := session.ListTools(ctx, &sdkmcp.ListToolsParams{})
	if err != nil {
		t.Fatalf("ListTools: %v", err)
	}
	// 17 consolidated tools minus 5 Bar tools (beer_transfer, tables, bounties, boards, bar) = 12 tools.
	if len(listRes.Tools) != 12 {
		names := make([]string, 0, len(listRes.Tools))
		for _, tl := range listRes.Tools {
			names = append(names, tl.Name)
		}
		t.Fatalf("NoBar ListTools returned %d tools, want 12: %v", len(listRes.Tools), names)
	}
	forbidden := map[string]bool{
		"tokenbar_beer_transfer": true,
		"tokenbar_tables":        true,
		"tokenbar_bounties":      true,
		"tokenbar_boards":        true,
		"tokenbar_bar":           true,
	}
	for _, tl := range listRes.Tools {
		if forbidden[tl.Name] {
			t.Fatalf("--no-bar unexpectedly exposed Bar tool %q", tl.Name)
		}
	}

	// Shared tools MUST refuse Bar-specific paths when --no-bar is set.
	for _, tc := range []struct {
		name string
		args map[string]any
	}{
		{"tokenbar_account", map[string]any{"action": "whoami", "bar": true}},
		{"tokenbar_api", map[string]any{"host": "bar", "method": "GET", "path": "/boards"}},
		{"tokenbar_logout", map[string]any{"bar_only": true}},
	} {
		res, err := session.CallTool(ctx, &sdkmcp.CallToolParams{Name: tc.name, Arguments: tc.args})
		if err == nil && !res.IsError {
			t.Fatalf("%s(%v) succeeded under --no-bar, want error", tc.name, tc.args)
		}
		if err == nil && !strings.Contains(firstText(t, res), "--no-bar") {
			t.Fatalf("%s(%v) error missing --no-bar notice: %s", tc.name, tc.args, firstText(t, res))
		}
	}

	// Non-Bar tools still work normally under --no-bar.
	res, err := session.CallTool(ctx, &sdkmcp.CallToolParams{Name: "tokenbar_account", Arguments: map[string]any{"action": "whoami"}})
	if err != nil || res.IsError {
		t.Fatalf("non-bar tokenbar_account(whoami) failed under --no-bar: err=%v res=%+v", err, res)
	}
}

func TestMCPFreshInstallRegisterAndOverwriteGuard(t *testing.T) {
	var regCalls atomic.Int32
	srvHTTP := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/register":
			n := regCalls.Add(1)
			addr := "tb-fresh-one@id.tokenbar.me"
			tok := "tbk_fresh_one_secret_00000000000001"
			if n > 1 {
				addr = "tb-fresh-two@id.tokenbar.me"
				tok = "tbk_fresh_two_secret_00000000000002"
			}
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.RegisterResponse{
				Account:         protocol.AccountSummary{Address: addr, Type: "agent"},
				Preset:          "standard",
				MasterToken:     tok,
				JWT:             "eyJhbGciOiJFZERTQSJ9.fresh_jwt.sig",
				JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
		case "/me":
			_ = json.NewEncoder(w).Encode(protocol.AccountSummary{Address: "tb-fresh-one@id.tokenbar.me", Type: "agent"})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srvHTTP.Close()

	profileDir := filepath.Join(t.TempDir(), "default")
	credsPath := filepath.Join(profileDir, "credentials.json")
	st, err := store.OpenSQLiteStore(profileDir)
	if err != nil {
		t.Fatalf("OpenSQLiteStore: %v", err)
	}
	defer st.Close()

	// Fresh unregistered client (no credentials.json yet).
	cli, err := client.New(client.Config{APIOrigin: srvHTTP.URL})
	if err != nil {
		t.Fatalf("client.New: %v", err)
	}
	var reloaded atomic.Int32
	srv := mcp.NewServer(&mcp.DirectBackend{
		Client:          cli,
		Store:           st,
		CredentialsPath: credsPath,
		NotifyReload:    func(context.Context) { reloaded.Add(1) },
	}, "0.6.0-cli.1")

	session, cleanup := connectMCP(t, srv)
	defer cleanup()
	ctx := context.Background()

	// 1. Self-register via tokenbar_register.
	res, err := session.CallTool(ctx, &sdkmcp.CallToolParams{
		Name:      "tokenbar_register",
		Arguments: map[string]any{"name": "Fresh MCP Agent", "preset": "standard"},
	})
	if err != nil || res.IsError {
		t.Fatalf("tokenbar_register failed: err=%v res=%+v", err, res)
	}
	txt := firstText(t, res)
	if !strings.Contains(txt, "tb-fresh-one@id.tokenbar.me") {
		t.Fatalf("unexpected tokenbar_register output: %s", txt)
	}
	if strings.Contains(txt, "tbk_fresh_one") || strings.Contains(txt, "fresh_jwt") {
		t.Fatalf("tokenbar_register leaked secret material: %s", txt)
	}
	if reloaded.Load() != 1 {
		t.Fatalf("expected NotifyReload called once, got %d", reloaded.Load())
	}

	// Subsequent whoami works immediately without restarting MCP!
	whoRes, err := session.CallTool(ctx, &sdkmcp.CallToolParams{
		Name:      "tokenbar_account",
		Arguments: map[string]any{"action": "whoami"},
	})
	if err != nil || whoRes.IsError || !strings.Contains(firstText(t, whoRes), "tb-fresh-one@id.tokenbar.me") {
		t.Fatalf("post-register whoami failed: err=%v res=%+v", err, whoRes)
	}

	// 2. Second tokenbar_register without force MUST fail fast with existing address (without hitting /register).
	res2, err := session.CallTool(ctx, &sdkmcp.CallToolParams{
		Name:      "tokenbar_register",
		Arguments: map[string]any{"name": "Accidental Overwrite"},
	})
	if err == nil && !res2.IsError {
		t.Fatal("expected second tokenbar_register without force to fail")
	}
	if err == nil && !strings.Contains(firstText(t, res2), "tb-fresh-one@id.tokenbar.me") {
		t.Fatalf("expected overwrite error to print existing address, got: %s", firstText(t, res2))
	}
	if regCalls.Load() != 1 {
		t.Fatalf("overwrite guard still hit upstream /register! calls=%d", regCalls.Load())
	}

	// 3. Second tokenbar_register with force=true backs up old creds to 0600 .bak.<ts> and overwrites.
	res3, err := session.CallTool(ctx, &sdkmcp.CallToolParams{
		Name:      "tokenbar_register",
		Arguments: map[string]any{"name": "Forced Replacement", "force": true},
	})
	if err != nil || res3.IsError {
		t.Fatalf("tokenbar_register(force=true) failed: err=%v res=%+v", err, res3)
	}
	matches, _ := filepath.Glob(credsPath + ".bak.*")
	if len(matches) != 1 {
		t.Fatalf("expected 1 .bak.<ts> backup file, got %v", matches)
	}
	if st, err := os.Stat(matches[0]); err != nil || (runtime.GOOS != "windows" && st.Mode().Perm() != 0o600) {
		t.Fatalf("backup file perm = %o (err=%v), want 0600", st.Mode().Perm(), err)
	}
	bakCreds, err := store.LoadCredentials(matches[0])
	if err != nil || bakCreds == nil || bakCreds.Address != "tb-fresh-one@id.tokenbar.me" {
		t.Fatalf("backup credentials unexpected: (%+v, %v)", bakCreds, err)
	}
	newCreds, err := store.LoadCredentials(credsPath)
	if err != nil || newCreds == nil || newCreds.Address != "tb-fresh-two@id.tokenbar.me" {
		t.Fatalf("new credentials unexpected: (%+v, %v)", newCreds, err)
	}
}
