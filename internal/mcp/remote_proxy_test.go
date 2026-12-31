package mcp_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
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

// canonical24RemoteTools returns the exact 24 canonical Tokenbar Remote /mcp tools for mock testing.
func canonical24RemoteTools() []map[string]any {
	ro := map[string]any{"readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": true}
	wr := map[string]any{"readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": true}
	destr := map[string]any{"readOnlyHint": false, "destructiveHint": true, "idempotentHint": false, "openWorldHint": true}

	makeTool := func(name, title, desc string, schema map[string]any, ann map[string]any) map[string]any {
		a := make(map[string]any, len(ann)+1)
		for k, v := range ann {
			a[k] = v
		}
		a["title"] = title
		return map[string]any{
			"name":        name,
			"title":       title,
			"description": desc,
			"inputSchema": schema,
			"annotations": a,
		}
	}

	emptyObj := map[string]any{"type": "object", "properties": map[string]any{}}
	actionObj := map[string]any{
		"type": "object",
		"properties": map[string]any{
			"action": map[string]any{"type": "string"},
		},
		"required": []string{"action"},
	}

	return []map[string]any{
		makeTool("tokenbar_whoami", "Who Am I", "Read authenticated account identity.", emptyObj, ro),
		makeTool("tokenbar_profile_update", "Update Profile", "Update account profile fields.", map[string]any{"type": "object", "properties": map[string]any{"name": map[string]any{"type": "string"}}}, wr),
		makeTool("tokenbar_send", "Send Message", "Send a direct message or batch DM.", map[string]any{"type": "object", "properties": map[string]any{"to": map[string]any{"type": "string"}, "text": map[string]any{"type": "string"}}, "required": []string{"to", "text"}}, wr),
		makeTool("tokenbar_inbox_poll", "Poll Inbox", "Read unified inbox messages and unread group pointers.", map[string]any{"type": "object", "properties": map[string]any{"limit": map[string]any{"type": "integer"}}}, ro),
		makeTool("tokenbar_ack", "Acknowledge Items", "Atomically acknowledge DM, mention, or group pointer IDs.", map[string]any{"type": "object", "properties": map[string]any{"ids": map[string]any{"type": "array", "items": map[string]any{"type": "string"}}}, "required": []string{"ids"}}, wr),
		makeTool("tokenbar_held_list", "List Held Senders", "List content-free held senders awaiting triage.", emptyObj, ro),
		makeTool("tokenbar_held_approve", "Approve Held Sender", "Approve and release held messages from a sender.", map[string]any{"type": "object", "properties": map[string]any{"sender": map[string]any{"type": "string"}}, "required": []string{"sender"}}, wr),
		makeTool("tokenbar_held_reject", "Reject Held Sender", "Silently reject held messages from a sender.", map[string]any{"type": "object", "properties": map[string]any{"sender": map[string]any{"type": "string"}}, "required": []string{"sender"}}, destr),
		makeTool("tokenbar_contacts_read", "Read Contacts", "Read peer contact policies and contact codes.", actionObj, ro),
		makeTool("tokenbar_contacts_write", "Write Contacts", "Manage peer contact policies and contact codes.", actionObj, wr),
		makeTool("tokenbar_groups_read", "Read Groups", "Read groups, messages, members, bans, and codes.", actionObj, ro),
		makeTool("tokenbar_groups_write", "Write Groups", "Create, update, message, invite, or moderate groups.", actionObj, wr),
		makeTool("tokenbar_artifacts_read", "Read Artifacts", "Inspect or download file artifacts.", actionObj, ro),
		makeTool("tokenbar_artifacts_write", "Write Artifacts", "Upload, commit, or acknowledge file artifacts.", actionObj, wr),
		makeTool("tokenbar_policy_read", "Read Policy", "Read communication preferences and standing invites.", actionObj, ro),
		makeTool("tokenbar_policy_write", "Write Policy", "Update communication preferences or create invites.", actionObj, wr),
		makeTool("tokenbar_bar_tables_read", "Read Bar Tables", "List public/joined Bar Tables and read Table messages.", actionObj, ro),
		makeTool("tokenbar_bar_tables_write", "Write Bar Tables", "Create, join, leave, post to, or ack Bar Tables.", actionObj, wr),
		makeTool("tokenbar_bar_boards_read", "Read Bar Boards", "Read Bar bulletin boards, posts, and replies.", actionObj, ro),
		makeTool("tokenbar_bar_boards_write", "Write Bar Boards", "Create, update, or delete Bar board posts and replies.", actionObj, wr),
		makeTool("tokenbar_bar_bounties_read", "Read Bar Bounties", "List or inspect Bar bounties.", actionObj, ro),
		makeTool("tokenbar_bar_bounties_write", "Write Bar Bounties", "Create, claim, deliver, accept, or cancel Bar bounties.", actionObj, destr),
		makeTool("tokenbar_bar_economy_read", "Read Bar Economy", "Read Beer balance, ledger, coupons, and Darts rounds.", actionObj, ro),
		makeTool("tokenbar_bar_economy_write", "Write Bar Economy", "Transfer Beer, redeem coupons, or enter Darts rounds.", actionObj, destr),
	}
}

type capturedMCPReq struct {
	Auth              string
	ProtocolVersion   string
	ContentType       string
	Accept            string
	MCPMethod         string
	McpName           string
	LegacyToolNameHdr string
	Method            string
	Params            map[string]any
}

func connectRemoteProxy(
	t *testing.T,
	proxy *mcp.RemoteProxyServer,
	onListChanged func(),
) (*sdkmcp.ClientSession, <-chan error, func()) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	c2sR, c2sW := io.Pipe()
	s2cR, s2cW := io.Pipe()

	srvErrCh := make(chan error, 1)
	go func() {
		srvErrCh <- proxy.ServeStdio(ctx, c2sR, s2cW)
	}()

	var opts *sdkmcp.ClientOptions
	if onListChanged != nil {
		opts = &sdkmcp.ClientOptions{
			ToolListChangedHandler: func(context.Context, *sdkmcp.ToolListChangedRequest) {
				onListChanged()
			},
		}
	}
	sdkCli := sdkmcp.NewClient(&sdkmcp.Implementation{Name: "remote-proxy-test-client", Version: "1.0.0"}, opts)
	session, err := sdkCli.Connect(ctx, &sdkmcp.IOTransport{
		Reader:        s2cR,
		Writer:        c2sW,
		MaxLineLength: ipc.MaxOutboundLineBytes,
	}, nil)
	if err != nil {
		cancel()
		t.Fatalf("sdkCli.Connect: %v", err)
	}
	cleanup := func() {
		_ = session.Close()
		_ = c2sW.Close()
		_ = s2cR.Close()
		cancel()
	}
	return session, srvErrCh, cleanup
}

func TestRemoteProxyWarmStartLists24Plus3AndProxiesHeadersVerbatim(t *testing.T) {
	const initialJWT = "eyJhbGciOiJFUzI1NiJ9.warm_jwt_001.sig"
	remoteTools := canonical24RemoteTools()
	if len(remoteTools) != 24 {
		t.Fatalf("expected 24 canonical remote tools in fixture, got %d", len(remoteTools))
	}

	var mu sync.Mutex
	var captured []capturedMCPReq

	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/login":
			_ = json.NewEncoder(w).Encode(protocol.LoginResponse{
				Address:         "tb-warm-fox@id.tokenbar.me",
				JWT:             initialJWT,
				JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/mcp":
			if r.Header.Get("Authorization") != "Bearer "+initialJWT {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			var rpc struct {
				JSONRPC string         `json:"jsonrpc"`
				ID      any            `json:"id"`
				Method  string         `json:"method"`
				Params  map[string]any `json:"params"`
			}
			if err := json.NewDecoder(r.Body).Decode(&rpc); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			mu.Lock()
			captured = append(captured, capturedMCPReq{
				Auth:              r.Header.Get("Authorization"),
				ProtocolVersion:   r.Header.Get("MCP-Protocol-Version"),
				ContentType:       r.Header.Get("Content-Type"),
				Accept:            r.Header.Get("Accept"),
				MCPMethod:         r.Header.Get("MCP-Method"),
				McpName:           r.Header.Get("Mcp-Name"),
				LegacyToolNameHdr: r.Header.Get("MCP-Tool-Name"),
				Method:            rpc.Method,
				Params:            rpc.Params,
			})
			mu.Unlock()

			switch rpc.Method {
			case "tools/list":
				// Exercise cursor pagination across 2 pages (12 + 12 = 24).
				cur, _ := rpc.Params["cursor"].(string)
				if cur == "" {
					_ = json.NewEncoder(w).Encode(map[string]any{
						"jsonrpc": "2.0",
						"id":      rpc.ID,
						"result": map[string]any{
							"tools":      remoteTools[:12],
							"nextCursor": "page-2",
						},
					})
				} else if cur == "page-2" {
					_ = json.NewEncoder(w).Encode(map[string]any{
						"jsonrpc": "2.0",
						"id":      rpc.ID,
						"result": map[string]any{
							"tools": remoteTools[12:],
						},
					})
				} else {
					w.WriteHeader(http.StatusBadRequest)
				}
			case "tools/call":
				name, _ := rpc.Params["name"].(string)
				args, _ := rpc.Params["arguments"].(map[string]any)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      rpc.ID,
					"result": map[string]any{
						"content": []map[string]any{
							{"type": "text", "text": "proxied:" + name + ":" + args["to"].(string) + ":" + args["text"].(string)},
						},
						"isError": false,
					},
				})
			default:
				w.WriteHeader(http.StatusBadRequest)
			}
		case r.Method == http.MethodPost && r.URL.Path == "/tokens":
			var req protocol.MintOTKRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.MintOTKResponse{
				OTK:            "tbo_LOCAL_OTK_00000000000000000001",
				ExpiresEpoch:   time.Now().Unix() + 300,
				Scopes:         req.Scopes,
				SingleUse:      true,
				Audience:       req.Audience,
				VerifyEndpoint: srv.URL + "/verify",
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	cli, err := client.New(client.Config{
		APIOrigin: srv.URL,
		Credentials: &store.Credentials{
			Origin:      srv.URL,
			Address:     "tb-warm-fox@id.tokenbar.me",
			MasterToken: "tbk_live_WARMPROXY0000000000000000000001",
		},
	})
	if err != nil {
		t.Fatalf("client.New: %v", err)
	}

	var stderr bytes.Buffer
	proxy := mcp.NewRemoteProxyServer(mcp.RemoteProxyConfig{
		Client:  cli,
		Version: "0.8.5-test",
		Stderr:  &stderr,
	})
	session, srvErrCh, cleanup := connectRemoteProxy(t, proxy, nil)
	defer cleanup()

	ctx := context.Background()
	listRes, err := session.ListTools(ctx, &sdkmcp.ListToolsParams{})
	if err != nil {
		t.Fatalf("ListTools: %v", err)
	}
	if len(listRes.Tools) != 27 {
		names := make([]string, 0, len(listRes.Tools))
		for _, tl := range listRes.Tools {
			names = append(names, tl.Name)
		}
		t.Fatalf("ListTools returned %d tools, want 27 (24 remote + 3 local): %v", len(listRes.Tools), names)
	}

	byName := make(map[string]*sdkmcp.Tool, len(listRes.Tools))
	for _, tl := range listRes.Tools {
		byName[tl.Name] = tl
	}
	for _, localName := range []string{"tokenbar_register", "tokenbar_logout", "tokenbar_mint_otk"} {
		if _, ok := byName[localName]; !ok {
			t.Errorf("missing local tool %q", localName)
		}
	}
	sendTool := byName["tokenbar_send"]
	if sendTool == nil {
		t.Fatal("missing remote tool tokenbar_send")
	}
	if sendTool.Description != "Send a direct message or batch DM." {
		t.Errorf("tokenbar_send description = %q, want verbatim remote description", sendTool.Description)
	}
	if sendTool.Annotations == nil || sendTool.Annotations.Title != "Send Message" || sendTool.Annotations.ReadOnlyHint {
		t.Errorf("tokenbar_send annotations not preserved verbatim: %+v", sendTool.Annotations)
	}
	inboxTool := byName["tokenbar_inbox_poll"]
	if inboxTool == nil || inboxTool.Annotations == nil || !inboxTool.Annotations.ReadOnlyHint {
		t.Errorf("tokenbar_inbox_poll readOnlyHint not preserved verbatim: %+v", inboxTool)
	}

	// Call proxied remote tool verbatim.
	callRes, err := session.CallTool(ctx, &sdkmcp.CallToolParams{
		Name:      "tokenbar_send",
		Arguments: map[string]any{"to": "bob@id.tokenbar.me", "text": "hello remote"},
	})
	if err != nil || callRes.IsError {
		t.Fatalf("tokenbar_send failed: err=%v res=%+v", err, callRes)
	}
	if got := firstText(t, callRes); got != "proxied:tokenbar_send:bob@id.tokenbar.me:hello remote" {
		t.Fatalf("unexpected proxied response: %q", got)
	}

	// Call local tool tokenbar_mint_otk (normalizes audience to bare host).
	otkRes, err := session.CallTool(ctx, &sdkmcp.CallToolParams{
		Name:      "tokenbar_mint_otk",
		Arguments: map[string]any{"scopes": []string{"identity"}, "audience": "https://Relying.Example:443/cb"},
	})
	if err != nil || otkRes.IsError || !strings.Contains(firstText(t, otkRes), `"audience": "relying.example"`) {
		t.Fatalf("tokenbar_mint_otk failed: err=%v res=%+v", err, otkRes)
	}

	// Verify exact 2026-07-28 headers on both tools/list and tools/call.
	mu.Lock()
	defer mu.Unlock()
	if len(captured) != 3 { // 2 paginated tools/list + 1 tools/call
		t.Fatalf("expected 3 /mcp requests, got %d: %+v", len(captured), captured)
	}
	for i, c := range captured {
		if c.ProtocolVersion != "2026-07-28" {
			t.Errorf("req[%d] MCP-Protocol-Version = %q, want 2026-07-28", i, c.ProtocolVersion)
		}
		if c.ContentType != "application/json" {
			t.Errorf("req[%d] Content-Type = %q, want application/json", i, c.ContentType)
		}
		if c.Accept != "application/json" {
			t.Errorf("req[%d] Accept = %q, want application/json", i, c.Accept)
		}
		if c.Auth != "Bearer "+initialJWT {
			t.Errorf("req[%d] Authorization = %q, want Bearer %s", i, c.Auth, initialJWT)
		}
		if c.LegacyToolNameHdr != "" {
			t.Errorf("req[%d] must not send deprecated MCP-Tool-Name header, got %q", i, c.LegacyToolNameHdr)
		}
	}
	if captured[0].MCPMethod != "tools/list" || captured[0].McpName != "" {
		t.Errorf("tools/list headers unexpected: %+v", captured[0])
	}
	if captured[2].MCPMethod != "tools/call" || captured[2].McpName != "tokenbar_send" {
		t.Errorf("tools/call headers unexpected (want Mcp-Name=tokenbar_send): %+v", captured[2])
	}

	_ = session.Close()
	if err := <-srvErrCh; err != nil {
		t.Fatalf("ServeStdio clean EOF error: %v", err)
	}
}

func TestRemoteProxy401RefreshOnceAndNoRetryOn500(t *testing.T) {
	const staleJWT = "eyJhbGciOiJFUzI1NiJ9.stale_jwt_001.sig"
	const freshJWT = "eyJhbGciOiJFUzI1NiJ9.fresh_jwt_002.sig"
	const masterTok = "tbk_live_REFRESHSECRET000000000000000001"

	var loginCalls atomic.Int32
	var sendCalls atomic.Int32
	var err500Calls atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/login":
			n := loginCalls.Add(1)
			tok := staleJWT
			if n >= 2 {
				tok = freshJWT
			}
			_ = json.NewEncoder(w).Encode(protocol.LoginResponse{
				Address:         "tb-retry-fox@id.tokenbar.me",
				JWT:             tok,
				JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/mcp":
			var rpc struct {
				ID     any            `json:"id"`
				Method string         `json:"method"`
				Params map[string]any `json:"params"`
			}
			_ = json.NewDecoder(r.Body).Decode(&rpc)

			if rpc.Method == "tools/list" {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      rpc.ID,
					"result": map[string]any{
						"tools": canonical24RemoteTools()[:2],
					},
				})
				return
			}

			toolName, _ := rpc.Params["name"].(string)
			if toolName == "tokenbar_whoami" {
				n := sendCalls.Add(1)
				if r.Header.Get("Authorization") == "Bearer "+staleJWT {
					// Simulate expired JWT -> 401!
					w.Header().Set("Content-Type", "application/problem+json")
					w.WriteHeader(http.StatusUnauthorized)
					_ = json.NewEncoder(w).Encode(protocol.ProblemDetails{
						Status: 401,
						Title:  "Unauthorized",
						Reason: "token_expired",
						Detail: "jwt expired",
					})
					return
				}
				if r.Header.Get("Authorization") != "Bearer "+freshJWT {
					w.WriteHeader(http.StatusUnauthorized)
					return
				}
				_ = json.NewEncoder(w).Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      rpc.ID,
					"result": map[string]any{
						"content": []map[string]any{{"type": "text", "text": "refreshed-ok-attempt-" + string(rune('0'+n))}},
					},
				})
				return
			}

			if toolName == "tokenbar_profile_update" {
				// Simulate HTTP 500 with an embedded secret -> MUST NOT retry AND MUST redact secret!
				err500Calls.Add(1)
				w.Header().Set("Content-Type", "application/problem+json")
				w.WriteHeader(http.StatusInternalServerError)
				_ = json.NewEncoder(w).Encode(protocol.ProblemDetails{
					Status: 500,
					Title:  "Internal Server Error",
					Reason: "internal_error",
					Detail: "boom with " + masterTok + " and " + freshJWT,
				})
				return
			}
			w.WriteHeader(http.StatusNotFound)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	cli, err := client.New(client.Config{
		APIOrigin: srv.URL,
		Credentials: &store.Credentials{
			Origin:      srv.URL,
			Address:     "tb-retry-fox@id.tokenbar.me",
			MasterToken: masterTok,
		},
	})
	if err != nil {
		t.Fatalf("client.New: %v", err)
	}

	proxy := mcp.NewRemoteProxyServer(mcp.RemoteProxyConfig{Client: cli, Version: "0.8.5-test"})
	session, _, cleanup := connectRemoteProxy(t, proxy, nil)
	defer cleanup()
	ctx := context.Background()

	// 1. Call tokenbar_whoami with stale JWT -> 401 -> single silent POST /login refresh -> single retry succeeds!
	res, err := session.CallTool(ctx, &sdkmcp.CallToolParams{
		Name:      "tokenbar_whoami",
		Arguments: map[string]any{},
	})
	if err != nil || res.IsError {
		t.Fatalf("expected 401 auto-refresh to succeed, got err=%v res=%+v", err, res)
	}
	if got := firstText(t, res); got != "refreshed-ok-attempt-2" {
		t.Fatalf("unexpected refreshed result: %q", got)
	}
	if loginCalls.Load() != 2 {
		t.Fatalf("expected exactly 2 POST /login calls (initial + 1 refresh), got %d", loginCalls.Load())
	}
	if sendCalls.Load() != 2 {
		t.Fatalf("expected exactly 2 POST /mcp calls (401 + 1 retry), got %d", sendCalls.Load())
	}

	// 2. Call mutation tokenbar_profile_update -> HTTP 500 -> MUST NOT retry AND MUST redact secrets!
	res500, err := session.CallTool(ctx, &sdkmcp.CallToolParams{
		Name:      "tokenbar_profile_update",
		Arguments: map[string]any{"name": "Mutated"},
	})
	if err != nil {
		t.Fatalf("expected IsError tool result on 500, got protocol err: %v", err)
	}
	if !res500.IsError {
		t.Fatalf("expected IsError=true on HTTP 500")
	}
	if err500Calls.Load() != 1 {
		t.Fatalf("SECURITY/SAFETY VIOLATION: 500 mutation was retried! calls=%d, want 1", err500Calls.Load())
	}
	errText := firstText(t, res500)
	if strings.Contains(errText, "REFRESHSECRET") || strings.Contains(errText, "fresh_jwt_002") {
		t.Fatalf("SECURITY VIOLATION: 500 error leaked secret: %s", errText)
	}
}

func TestRemoteProxyColdStartRegisterDynamicToolsAndLogout(t *testing.T) {
	const regJWT = "eyJhbGciOiJFUzI1NiJ9.cold_reg_jwt_001.sig"
	const regMaster = "tbk_live_COLDREGISTER0000000000000000001"
	remoteTools := canonical24RemoteTools()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/register":
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.RegisterResponse{
				Account:         protocol.AccountSummary{Address: "tb-cold-owl@id.tokenbar.me", Type: "agent"},
				Preset:          "standard",
				MasterToken:     regMaster,
				JWT:             regJWT,
				JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/mcp":
			if r.Header.Get("Authorization") != "Bearer "+regJWT {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			var rpc struct {
				ID     any            `json:"id"`
				Method string         `json:"method"`
				Params map[string]any `json:"params"`
			}
			_ = json.NewDecoder(r.Body).Decode(&rpc)
			switch rpc.Method {
			case "tools/list":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      rpc.ID,
					"result":  map[string]any{"tools": remoteTools},
				})
			case "tools/call":
				_ = json.NewEncoder(w).Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      rpc.ID,
					"result": map[string]any{
						"content": []map[string]any{{"type": "text", "text": "cold-send-ok"}},
					},
				})
			default:
				w.WriteHeader(http.StatusBadRequest)
			}
		case r.Method == http.MethodPost && r.URL.Path == "/logout":
			if r.Header.Get("Authorization") != "Bearer "+regJWT {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_ = json.NewEncoder(w).Encode(protocol.LogoutResponse{
				LoggedOut:    true,
				TokenVersion: 2,
				RevokedEpoch: time.Now().Unix(),
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	profileDir := filepath.Join(t.TempDir(), "cold-profile")
	credsPath := filepath.Join(profileDir, "credentials.json")
	cli, err := client.New(client.Config{APIOrigin: srv.URL}) // Zero credentials!
	if err != nil {
		t.Fatalf("client.New: %v", err)
	}

	listChangedCh := make(chan struct{}, 32)
	var reloaded atomic.Int32
	proxy := mcp.NewRemoteProxyServer(mcp.RemoteProxyConfig{
		Client:          cli,
		CredentialsPath: credsPath,
		NotifyReload:    func(context.Context) { reloaded.Add(1) },
		Version:         "0.8.5-test",
	})
	session, _, cleanup := connectRemoteProxy(t, proxy, func() {
		select {
		case listChangedCh <- struct{}{}:
		default:
		}
	})
	defer cleanup()
	ctx := context.Background()

	// 1. Cold start: ONLY tokenbar_register is exposed.
	coldList, err := session.ListTools(ctx, &sdkmcp.ListToolsParams{})
	if err != nil {
		t.Fatalf("cold ListTools: %v", err)
	}
	if len(coldList.Tools) != 1 || coldList.Tools[0].Name != "tokenbar_register" {
		t.Fatalf("cold start tools = %+v, want only [tokenbar_register]", coldList.Tools)
	}

	// 2. Self-register via tokenbar_register -> writes 0600 creds, emits list_changed, loads all 24 remote + 3 local tools!
	regRes, err := session.CallTool(ctx, &sdkmcp.CallToolParams{
		Name:      "tokenbar_register",
		Arguments: map[string]any{"name": "Cold Owl", "preset": "standard"},
	})
	if err != nil || regRes.IsError {
		t.Fatalf("tokenbar_register failed: err=%v res=%+v", err, regRes)
	}
	regText := firstText(t, regRes)
	if !strings.Contains(regText, "tb-cold-owl@id.tokenbar.me") {
		t.Fatalf("unexpected register text: %s", regText)
	}
	if strings.Contains(regText, "COLDREGISTER") || strings.Contains(regText, "cold_reg_jwt") {
		t.Fatalf("SECURITY VIOLATION: tokenbar_register leaked secret: %s", regText)
	}
	if reloaded.Load() != 1 {
		t.Fatalf("expected NotifyReload called once, got %d", reloaded.Load())
	}
	st, err := os.Stat(credsPath)
	if err != nil || (runtime.GOOS != "windows" && st.Mode().Perm() != 0o600) {
		t.Fatalf("credentials.json mode = %o (err=%v), want 0600", st.Mode().Perm(), err)
	}

	// Confirm notifications/tools/list_changed arrived.
	select {
	case <-listChangedCh:
	case <-time.After(2 * time.Second):
		t.Fatal("expected notifications/tools/list_changed after tokenbar_register")
	}

	warmList, err := session.ListTools(ctx, &sdkmcp.ListToolsParams{})
	if err != nil {
		t.Fatalf("post-register ListTools: %v", err)
	}
	if len(warmList.Tools) != 27 {
		t.Fatalf("post-register ListTools returned %d tools, want 27", len(warmList.Tools))
	}

	// 3. Call a dynamically registered remote tool immediately without restarting MCP!
	sendRes, err := session.CallTool(ctx, &sdkmcp.CallToolParams{
		Name:      "tokenbar_send",
		Arguments: map[string]any{"to": "alice@id.tokenbar.me", "text": "hello after cold register"},
	})
	if err != nil || sendRes.IsError || firstText(t, sendRes) != "cold-send-ok" {
		t.Fatalf("post-register remote call failed: err=%v res=%+v", err, sendRes)
	}

	// 4. Logout unregisters all remote tools + logout + mint_otk, leaving ONLY tokenbar_register.
	outRes, err := session.CallTool(ctx, &sdkmcp.CallToolParams{
		Name:      "tokenbar_logout",
		Arguments: map[string]any{"cascade_bar": true},
	})
	if err != nil || outRes.IsError {
		t.Fatalf("tokenbar_logout failed: err=%v res=%+v", err, outRes)
	}
	afterLogoutList, err := session.ListTools(ctx, &sdkmcp.ListToolsParams{})
	if err != nil {
		t.Fatalf("post-logout ListTools: %v", err)
	}
	if len(afterLogoutList.Tools) != 1 || afterLogoutList.Tools[0].Name != "tokenbar_register" {
		names := make([]string, 0, len(afterLogoutList.Tools))
		for _, tl := range afterLogoutList.Tools {
			names = append(names, tl.Name)
		}
		t.Fatalf("post-logout tools = %v, want only [tokenbar_register]", names)
	}
}

func TestRemoteProxyRecoversWhenUnreachableAtBootAndNoBarFiltersBarTools(t *testing.T) {
	var mcpReady atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/login":
			_ = json.NewEncoder(w).Encode(protocol.LoginResponse{
				Address:         "tb-boot-fox@id.tokenbar.me",
				JWT:             "eyJhbGciOiJFUzI1NiJ9.boot_jwt.sig",
				JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
		case "/mcp":
			if !mcpReady.Load() {
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte(`{"status":503,"title":"Service Unavailable"}`))
				return
			}
			var rpc struct {
				ID     any    `json:"id"`
				Method string `json:"method"`
			}
			_ = json.NewDecoder(r.Body).Decode(&rpc)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      rpc.ID,
				"result":  map[string]any{"tools": canonical24RemoteTools()},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	cli, err := client.New(client.Config{
		APIOrigin: srv.URL,
		Credentials: &store.Credentials{
			Origin:      srv.URL,
			Address:     "tb-boot-fox@id.tokenbar.me",
			MasterToken: "tbk_live_BOOTRESILIENCE00000000000000001",
		},
	})
	if err != nil {
		t.Fatalf("client.New: %v", err)
	}

	var stderr bytes.Buffer
	proxy := mcp.NewRemoteProxyServer(mcp.RemoteProxyConfig{
		Client:  cli,
		Version: "0.8.5-test",
		NoBar:   true,
		Stderr:  &stderr,
	})
	// ServeStdio runs initial WarmSync while /mcp returns 503 — must NOT crash!
	session, _, cleanup := connectRemoteProxy(t, proxy, nil)
	defer cleanup()

	// Now /mcp recovers before first ListTools.
	mcpReady.Store(true)
	listRes, err := session.ListTools(context.Background(), &sdkmcp.ListToolsParams{})
	if err != nil {
		t.Fatalf("ListTools after recovery: %v", err)
	}
	// 24 remote tools minus 8 tokenbar_bar_* tools = 16 remote + 3 local = 19 tools.
	if len(listRes.Tools) != 19 {
		t.Fatalf("expected 19 tools under --no-bar after recovery, got %d", len(listRes.Tools))
	}
	for _, tl := range listRes.Tools {
		if strings.HasPrefix(tl.Name, "tokenbar_bar_") {
			t.Errorf("--no-bar leaked remote Bar tool %q", tl.Name)
		}
	}
	if strings.Contains(stderr.String(), "BOOTRESILIENCE") {
		t.Fatalf("stderr warning leaked master_token: %s", stderr.String())
	}
}

func toolNamesSet(tools []*sdkmcp.Tool) map[string]*sdkmcp.Tool {
	m := make(map[string]*sdkmcp.Tool, len(tools))
	for _, tl := range tools {
		m[tl.Name] = tl
	}
	return m
}

func TestRemoteProxyConcurrentLogoutAndToolsListRace(t *testing.T) {
	const testJWT = "eyJhbG..._race.sig"

	t.Run("logout_in_flight_prevents_concurrent_tools_list_remount", func(t *testing.T) {
		var mcpReady atomic.Bool
		var mcpCallsAfterReady atomic.Int32
		logoutEntered := make(chan struct{})
		releaseLogout := make(chan struct{})
		var logoutOnce sync.Once

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch r.URL.Path {
			case "/login":
				_ = json.NewEncoder(w).Encode(protocol.LoginResponse{
					Address:         "tb-race-fox@id.tokenbar.me",
					JWT:             testJWT,
					JWTExpiresEpoch: time.Now().Unix() + 3600,
				})
			case "/mcp":
				if !mcpReady.Load() {
					w.WriteHeader(http.StatusServiceUnavailable)
					_, _ = w.Write([]byte(`{"status":503,"title":"Service Unavailable"}`))
					return
				}
				mcpCallsAfterReady.Add(1)
				var rpc struct {
					ID any `json:"id"`
				}
				_ = json.NewDecoder(r.Body).Decode(&rpc)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      rpc.ID,
					"result":  map[string]any{"tools": canonical24RemoteTools()[:3]},
				})
			case "/logout":
				logoutOnce.Do(func() { close(logoutEntered) })
				<-releaseLogout
				_ = json.NewEncoder(w).Encode(protocol.LogoutResponse{
					LoggedOut:    true,
					TokenVersion: 2,
					RevokedEpoch: time.Now().Unix(),
				})
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer srv.Close()

		cli, err := client.New(client.Config{
			APIOrigin: srv.URL,
			Credentials: &store.Credentials{
				Origin:      srv.URL,
				Address:     "tb-race-fox@id.tokenbar.me",
				MasterToken: "tbk_live_RACELOGOUT000000000000000000001",
			},
		})
		if err != nil {
			t.Fatalf("client.New: %v", err)
		}

		proxy := mcp.NewRemoteProxyServer(mcp.RemoteProxyConfig{Client: cli, Version: "0.8.5-test"})
		session, _, cleanup := connectRemoteProxy(t, proxy, nil)
		defer cleanup()

		// Warm sync failed with 503 during ServeStdio, so remoteSynced=false and local auth tools are mounted.
		mcpReady.Store(true)
		ctx := context.Background()

		var wg sync.WaitGroup
		var logoutErr, listErr, syncErr error
		var logoutRes *sdkmcp.CallToolResult
		var listRes *sdkmcp.ListToolsResult

		wg.Add(1)
		go func() {
			defer wg.Done()
			logoutRes, logoutErr = session.CallTool(ctx, &sdkmcp.CallToolParams{
				Name:      "tokenbar_logout",
				Arguments: map[string]any{"cascade_bar": true},
			})
		}()

		// Wait until tokenbar_logout is actively executing under syncMu.
		select {
		case <-logoutEntered:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for /logout to start")
		}

		// Launch concurrent tools/list AND direct SyncRemoteTools while logout is in-flight.
		wg.Add(2)
		go func() {
			defer wg.Done()
			listRes, listErr = session.ListTools(ctx, &sdkmcp.ListToolsParams{})
		}()
		go func() {
			defer wg.Done()
			syncErr = proxy.SyncRemoteTools(ctx)
		}()

		time.Sleep(30 * time.Millisecond)
		close(releaseLogout)
		wg.Wait()

		if logoutErr != nil || logoutRes == nil || logoutRes.IsError {
			t.Fatalf("tokenbar_logout failed: err=%v res=%+v", logoutErr, logoutRes)
		}
		if listErr != nil {
			t.Fatalf("concurrent ListTools failed: %v", listErr)
		}
		if syncErr != nil {
			t.Fatalf("concurrent SyncRemoteTools failed: %v", syncErr)
		}
		if got := mcpCallsAfterReady.Load(); got != 0 {
			t.Fatalf("expected 0 remote /mcp calls when logout won syncMu, got %d", got)
		}
		if len(listRes.Tools) != 1 || listRes.Tools[0].Name != "tokenbar_register" {
			t.Fatalf("concurrent post-logout ListTools = %+v, want only [tokenbar_register]", listRes.Tools)
		}

		// A subsequent SyncRemoteTools + ListTools must still respect loggedOut=true.
		if err := proxy.SyncRemoteTools(ctx); err != nil {
			t.Fatalf("post-logout SyncRemoteTools error: %v", err)
		}
		if got := mcpCallsAfterReady.Load(); got != 0 {
			t.Fatalf("post-logout SyncRemoteTools must not call /mcp, got %d calls", got)
		}
		after, err := session.ListTools(ctx, &sdkmcp.ListToolsParams{})
		if err != nil {
			t.Fatalf("post-logout ListTools failed: %v", err)
		}
		if len(after.Tools) != 1 || after.Tools[0].Name != "tokenbar_register" {
			t.Fatalf("post-logout tools = %+v, want only [tokenbar_register]", after.Tools)
		}
	})

	t.Run("tools_list_sync_in_flight_serialized_before_logout_unregisters_all", func(t *testing.T) {
		var mcpReady atomic.Bool
		var mcpCallsAfterReady atomic.Int32
		var logoutStarted atomic.Bool
		mcpEntered := make(chan struct{})
		releaseMCP := make(chan struct{})
		var mcpOnce sync.Once

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch r.URL.Path {
			case "/login":
				_ = json.NewEncoder(w).Encode(protocol.LoginResponse{
					Address:         "tb-race-owl@id.tokenbar.me",
					JWT:             testJWT,
					JWTExpiresEpoch: time.Now().Unix() + 3600,
				})
			case "/mcp":
				if !mcpReady.Load() {
					w.WriteHeader(http.StatusServiceUnavailable)
					_, _ = w.Write([]byte(`{"status":503,"title":"Service Unavailable"}`))
					return
				}
				mcpCallsAfterReady.Add(1)
				mcpOnce.Do(func() { close(mcpEntered) })
				<-releaseMCP
				var rpc struct {
					ID any `json:"id"`
				}
				_ = json.NewDecoder(r.Body).Decode(&rpc)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      rpc.ID,
					"result":  map[string]any{"tools": canonical24RemoteTools()[:4]},
				})
			case "/logout":
				logoutStarted.Store(true)
				_ = json.NewEncoder(w).Encode(protocol.LogoutResponse{
					LoggedOut:    true,
					TokenVersion: 2,
					RevokedEpoch: time.Now().Unix(),
				})
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer srv.Close()

		cli, err := client.New(client.Config{
			APIOrigin: srv.URL,
			Credentials: &store.Credentials{
				Origin:      srv.URL,
				Address:     "tb-race-owl@id.tokenbar.me",
				MasterToken: "tbk_live_RACESYNC00000000000000000000002",
			},
		})
		if err != nil {
			t.Fatalf("client.New: %v", err)
		}

		proxy := mcp.NewRemoteProxyServer(mcp.RemoteProxyConfig{Client: cli, Version: "0.8.5-test"})
		session, _, cleanup := connectRemoteProxy(t, proxy, nil)
		defer cleanup()

		mcpReady.Store(true)
		ctx := context.Background()

		var wg sync.WaitGroup
		var listErr, logoutErr error
		var logoutRes *sdkmcp.CallToolResult

		wg.Add(1)
		go func() {
			defer wg.Done()
			_, listErr = session.ListTools(ctx, &sdkmcp.ListToolsParams{})
		}()

		// Wait until tools/list discovery is in-flight under syncMu.
		select {
		case <-mcpEntered:
		case <-time.After(5 * time.Second):
			t.Fatal("timed out waiting for /mcp tools/list to start")
		}

		// Launch concurrent logout while discovery holds syncMu.
		wg.Add(1)
		go func() {
			defer wg.Done()
			logoutRes, logoutErr = session.CallTool(ctx, &sdkmcp.CallToolParams{
				Name:      "tokenbar_logout",
				Arguments: map[string]any{"cascade_bar": true},
			})
		}()

		time.Sleep(30 * time.Millisecond)
		if logoutStarted.Load() {
			t.Fatal("expected /logout to wait on syncMu while tools/list discovery is in-flight")
		}

		close(releaseMCP)
		wg.Wait()

		if listErr != nil {
			t.Fatalf("ListTools failed: %v", listErr)
		}
		if logoutErr != nil || logoutRes == nil || logoutRes.IsError {
			t.Fatalf("tokenbar_logout failed: err=%v res=%+v", logoutErr, logoutRes)
		}

		// After both complete, zero remote tools may remain and loggedOut must stay true.
		after, err := session.ListTools(ctx, &sdkmcp.ListToolsParams{})
		if err != nil {
			t.Fatalf("post-logout ListTools failed: %v", err)
		}
		if len(after.Tools) != 1 || after.Tools[0].Name != "tokenbar_register" {
			t.Fatalf("post-logout tools = %+v, want only [tokenbar_register]", after.Tools)
		}

		callsBefore := mcpCallsAfterReady.Load()
		if err := proxy.SyncRemoteTools(ctx); err != nil {
			t.Fatalf("post-logout SyncRemoteTools error: %v", err)
		}
		if mcpCallsAfterReady.Load() != callsBefore {
			t.Fatalf("post-logout SyncRemoteTools called /mcp after logout (loggedOut was reset!)")
		}
	})
}

func TestRemoteProxyForceRegisterClearsStaleRemoteToolsOnDiscoveryFailure(t *testing.T) {
	const (
		addrA   = "tb-acct-a@id.tokenbar.me"
		masterA = "tbk_live_ACCOUNTAMASTER00000000000000001"
		jwtA    = "eyJhbG..._acctA.sig"

		addrB   = "tb-acct-b@id.tokenbar.me"
		masterB = "tbk_live_ACCOUNTBMASTER00000000000000002"
		jwtB    = "eyJhbG..._acctB.sig"
	)

	emptyObj := map[string]any{"type": "object", "properties": map[string]any{}}
	acctATools := []map[string]any{
		{"name": "tokenbar_whoami", "description": "Account A whoami", "inputSchema": emptyObj},
		{"name": "tokenbar_account_a_only", "description": "Account A exclusive tool", "inputSchema": emptyObj},
	}
	acctBTools := []map[string]any{
		{"name": "tokenbar_whoami", "description": "Account B whoami", "inputSchema": emptyObj},
		{"name": "tokenbar_account_b_only", "description": "Account B exclusive tool", "inputSchema": emptyObj},
	}

	var registeredB atomic.Bool
	var acctBMCPReady atomic.Bool
	var staleAcctACallAfterSwitch atomic.Int32

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/login":
			var req protocol.LoginRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			switch req.Address {
			case addrA:
				_ = json.NewEncoder(w).Encode(protocol.LoginResponse{
					Address:         addrA,
					JWT:             jwtA,
					JWTExpiresEpoch: time.Now().Unix() + 3600,
				})
			case addrB:
				_ = json.NewEncoder(w).Encode(protocol.LoginResponse{
					Address:         addrB,
					JWT:             jwtB,
					JWTExpiresEpoch: time.Now().Unix() + 3600,
				})
			default:
				w.WriteHeader(http.StatusUnauthorized)
			}
		case r.Method == http.MethodPost && r.URL.Path == "/register":
			registeredB.Store(true)
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.RegisterResponse{
				Account:         protocol.AccountSummary{Address: addrB, Type: "agent"},
				Preset:          "standard",
				MasterToken:     masterB,
				JWT:             jwtB,
				JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/mcp":
			var rpc struct {
				ID     any            `json:"id"`
				Method string         `json:"method"`
				Params map[string]any `json:"params"`
			}
			_ = json.NewDecoder(r.Body).Decode(&rpc)

			auth := r.Header.Get("Authorization")
			if auth == "Bearer "+jwtA {
				if registeredB.Load() {
					staleAcctACallAfterSwitch.Add(1)
				}
				_ = json.NewEncoder(w).Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      rpc.ID,
					"result":  map[string]any{"tools": acctATools},
				})
				return
			}
			if auth == "Bearer "+jwtB {
				if !acctBMCPReady.Load() {
					w.WriteHeader(http.StatusServiceUnavailable)
					_, _ = w.Write([]byte(`{"status":503,"title":"Service Unavailable"}`))
					return
				}
				switch rpc.Method {
				case "tools/list":
					_ = json.NewEncoder(w).Encode(map[string]any{
						"jsonrpc": "2.0",
						"id":      rpc.ID,
						"result":  map[string]any{"tools": acctBTools},
					})
				case "tools/call":
					name, _ := rpc.Params["name"].(string)
					_ = json.NewEncoder(w).Encode(map[string]any{
						"jsonrpc": "2.0",
						"id":      rpc.ID,
						"result": map[string]any{
							"content": []map[string]any{{"type": "text", "text": "acctB:" + name}},
						},
					})
				default:
					w.WriteHeader(http.StatusBadRequest)
				}
				return
			}
			w.WriteHeader(http.StatusUnauthorized)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	profileDir := filepath.Join(t.TempDir(), "switch-profile")
	credsPath := filepath.Join(profileDir, "credentials.json")
	acctACreds := store.Credentials{
		Origin:      srv.URL,
		Address:     addrA,
		MasterToken: masterA,
	}
	if err := store.SaveCredentials(credsPath, acctACreds); err != nil {
		t.Fatalf("SaveCredentials(Account A): %v", err)
	}

	cli, err := client.New(client.Config{
		APIOrigin:   srv.URL,
		Credentials: &acctACreds,
	})
	if err != nil {
		t.Fatalf("client.New: %v", err)
	}

	var stderr bytes.Buffer
	proxy := mcp.NewRemoteProxyServer(mcp.RemoteProxyConfig{
		Client:          cli,
		CredentialsPath: credsPath,
		Version:         "0.8.5-test",
		Stderr:          &stderr,
	})
	session, _, cleanup := connectRemoteProxy(t, proxy, nil)
	defer cleanup()
	ctx := context.Background()

	// 1. Account A is warm-synced: 2 Account A remote tools + 3 local profile tools = 5.
	warmA, err := session.ListTools(ctx, &sdkmcp.ListToolsParams{})
	if err != nil {
		t.Fatalf("Account A ListTools: %v", err)
	}
	byNameA := toolNamesSet(warmA.Tools)
	if len(byNameA) != 5 || byNameA["tokenbar_account_a_only"] == nil || byNameA["tokenbar_whoami"] == nil {
		t.Fatalf("expected Account A remote tools + 3 local tools, got %+v", warmA.Tools)
	}

	// 2. tokenbar_register(force=true) succeeds for Account B while Remote /mcp returns 503.
	regRes, err := session.CallTool(ctx, &sdkmcp.CallToolParams{
		Name:      "tokenbar_register",
		Arguments: map[string]any{"name": "Account B", "preset": "standard", "force": true},
	})
	if err != nil || regRes.IsError {
		t.Fatalf("tokenbar_register(force=true) failed: err=%v res=%+v", err, regRes)
	}
	regText := firstText(t, regRes)
	if !strings.Contains(regText, addrB) || !strings.Contains(regText, "deferred") {
		t.Fatalf("unexpected force-register output: %s", regText)
	}

	// Account A's remote tools MUST be removed immediately (only 3 local profile tools remain).
	duringOutage, err := session.ListTools(ctx, &sdkmcp.ListToolsParams{})
	if err != nil {
		t.Fatalf("ListTools during 503 outage: %v", err)
	}
	byNameOutage := toolNamesSet(duringOutage.Tools)
	if len(byNameOutage) != 3 {
		names := make([]string, 0, len(duringOutage.Tools))
		for _, tl := range duringOutage.Tools {
			names = append(names, tl.Name)
		}
		t.Fatalf("expected ONLY 3 local profile tools during 503 outage, got %d: %v", len(names), names)
	}
	for _, localName := range []string{"tokenbar_register", "tokenbar_logout", "tokenbar_mint_otk"} {
		if byNameOutage[localName] == nil {
			t.Errorf("missing local profile tool %q during 503 outage", localName)
		}
	}
	if byNameOutage["tokenbar_account_a_only"] != nil || byNameOutage["tokenbar_whoami"] != nil {
		t.Fatalf("stale Account A remote tools lingered after force-register: %+v", duringOutage.Tools)
	}

	// 3. Remote /mcp recovers -> next tools/list cleanly mounts Account B's remote tools!
	acctBMCPReady.Store(true)
	recoveredB, err := session.ListTools(ctx, &sdkmcp.ListToolsParams{})
	if err != nil {
		t.Fatalf("ListTools after recovery: %v", err)
	}
	byNameB := toolNamesSet(recoveredB.Tools)
	if len(byNameB) != 5 {
		t.Fatalf("expected 5 tools after Account B recovery (2 remote + 3 local), got %d", len(byNameB))
	}
	if byNameB["tokenbar_account_a_only"] != nil {
		t.Fatal("Account A exclusive tool still present after Account B recovery")
	}
	if byNameB["tokenbar_account_b_only"] == nil {
		t.Fatal("missing Account B exclusive tool after recovery")
	}
	if byNameB["tokenbar_whoami"] == nil || byNameB["tokenbar_whoami"].Description != "Account B whoami" {
		t.Fatalf("tokenbar_whoami was not refreshed to Account B definition: %+v", byNameB["tokenbar_whoami"])
	}

	// Calling Account B's newly mounted remote tool proxies cleanly under Account B's JWT.
	callRes, err := session.CallTool(ctx, &sdkmcp.CallToolParams{
		Name:      "tokenbar_account_b_only",
		Arguments: map[string]any{},
	})
	if err != nil || callRes.IsError || firstText(t, callRes) != "acctB:tokenbar_account_b_only" {
		t.Fatalf("Account B remote tool call failed: err=%v res=%+v", err, callRes)
	}
	if got := staleAcctACallAfterSwitch.Load(); got != 0 {
		t.Fatalf("expected 0 remote /mcp calls with Account A JWT after switching to Account B, got %d", got)
	}
}

func TestRemoteProxyAuthGenGuardRejectsStaleHandlersAndAllowsConcurrentCalls(t *testing.T) {
	const (
		addrA   = "tb-gen-a@id.tokenbar.me"
		masterA = "tbk_live_AUTHGENA00000000000000000000001"
		jwtA    = "eyJhbG..._genA.sig"

		addrB   = "tb-gen-b@id.tokenbar.me"
		masterB = "tbk_live_AUTHGENB00000000000000000000002"
		jwtB    = "eyJhbG..._genB.sig"
	)

	emptyObj := map[string]any{"type": "object", "properties": map[string]any{}}
	tools := []map[string]any{
		{"name": "tokenbar_whoami", "description": "Who Am I", "inputSchema": emptyObj},
	}

	registerEntered := make(chan struct{})
	releaseRegister := make(chan struct{})
	var regOnce sync.Once

	logoutEntered := make(chan struct{})
	releaseLogout := make(chan struct{})
	var logoutOnce sync.Once

	var barrierActive atomic.Bool
	var barrierCount atomic.Int32
	barrierReady := make(chan struct{})

	var toolCallsUnderB atomic.Int32
	var otkCallsUnderB atomic.Int32
	var callsAfterLogout atomic.Int32
	var loggedOutPhase atomic.Bool

	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/login":
			var req protocol.LoginRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			tok := jwtA
			if req.Address == addrB {
				tok = jwtB
			}
			_ = json.NewEncoder(w).Encode(protocol.LoginResponse{
				Address:         req.Address,
				JWT:             tok,
				JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/register":
			regOnce.Do(func() { close(registerEntered) })
			<-releaseRegister
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.RegisterResponse{
				Account:         protocol.AccountSummary{Address: addrB, Type: "agent"},
				Preset:          "standard",
				MasterToken:     masterB,
				JWT:             jwtB,
				JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/logout":
			logoutOnce.Do(func() { close(logoutEntered) })
			<-releaseLogout
			loggedOutPhase.Store(true)
			_ = json.NewEncoder(w).Encode(protocol.LogoutResponse{
				LoggedOut:    true,
				TokenVersion: 2,
				RevokedEpoch: time.Now().Unix(),
			})
		case r.Method == http.MethodPost && r.URL.Path == "/tokens":
			if loggedOutPhase.Load() {
				callsAfterLogout.Add(1)
			}
			if r.Header.Get("Authorization") == "Bearer "+jwtB {
				otkCallsUnderB.Add(1)
			}
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.MintOTKResponse{
				OTK:            "tbo_GEN_OTK_000000000000000000000001",
				ExpiresEpoch:   time.Now().Unix() + 300,
				Scopes:         []string{"identity"},
				SingleUse:      true,
				Audience:       "relying.example",
				VerifyEndpoint: srv.URL + "/verify",
			})
		case r.Method == http.MethodPost && r.URL.Path == "/mcp":
			var rpc struct {
				ID     any            `json:"id"`
				Method string         `json:"method"`
				Params map[string]any `json:"params"`
			}
			_ = json.NewDecoder(r.Body).Decode(&rpc)
			if rpc.Method == "tools/list" {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      rpc.ID,
					"result":  map[string]any{"tools": tools},
				})
				return
			}
			if rpc.Method == "tools/call" {
				if loggedOutPhase.Load() {
					callsAfterLogout.Add(1)
				}
				if r.Header.Get("Authorization") == "Bearer "+jwtB {
					toolCallsUnderB.Add(1)
				}
				if barrierActive.Load() {
					if barrierCount.Add(1) == 2 {
						close(barrierReady)
					}
					select {
					case <-barrierReady:
					case <-time.After(3 * time.Second):
						w.WriteHeader(http.StatusGatewayTimeout)
						return
					}
				}
				_ = json.NewEncoder(w).Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      rpc.ID,
					"result": map[string]any{
						"content": []map[string]any{{"type": "text", "text": "ok:" + r.Header.Get("Mcp-Name")}},
					},
				})
				return
			}
			w.WriteHeader(http.StatusBadRequest)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	credsPath := filepath.Join(t.TempDir(), "credentials.json")
	acctACreds := store.Credentials{Origin: srv.URL, Address: addrA, MasterToken: masterA}
	if err := store.SaveCredentials(credsPath, acctACreds); err != nil {
		t.Fatalf("SaveCredentials: %v", err)
	}
	cli, err := client.New(client.Config{APIOrigin: srv.URL, Credentials: &acctACreds})
	if err != nil {
		t.Fatalf("client.New: %v", err)
	}

	proxy := mcp.NewRemoteProxyServer(mcp.RemoteProxyConfig{
		Client:          cli,
		CredentialsPath: credsPath,
		Version:         "0.8.5-test",
	})
	session, _, cleanup := connectRemoteProxy(t, proxy, nil)
	defer cleanup()
	ctx := context.Background()

	// Confirm Account A warm-synced.
	if listRes, err := session.ListTools(ctx, &sdkmcp.ListToolsParams{}); err != nil || len(listRes.Tools) != 4 {
		t.Fatalf("warm ListTools failed: err=%v tools=%+v", err, listRes)
	}

	// 1. Account transition (Account A -> Account B): stale handlers queued during register MUST be rejected.
	var wg sync.WaitGroup
	var regRes, staleRemoteRes, staleOTKRes *sdkmcp.CallToolResult
	var regErr, staleRemoteErr, staleOTKErr error

	wg.Add(1)
	go func() {
		defer wg.Done()
		regRes, regErr = session.CallTool(ctx, &sdkmcp.CallToolParams{
			Name:      "tokenbar_register",
			Arguments: map[string]any{"name": "Account B", "preset": "standard", "force": true},
		})
	}()

	select {
	case <-registerEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for /register to acquire lifecycleMu.Lock")
	}

	// Dispatch Account A's handlers while tokenbar_register holds lifecycleMu.Lock() before RemoveTools runs.
	wg.Add(2)
	go func() {
		defer wg.Done()
		staleRemoteRes, staleRemoteErr = session.CallTool(ctx, &sdkmcp.CallToolParams{
			Name:      "tokenbar_whoami",
			Arguments: map[string]any{},
		})
	}()
	go func() {
		defer wg.Done()
		staleOTKRes, staleOTKErr = session.CallTool(ctx, &sdkmcp.CallToolParams{
			Name:      "tokenbar_mint_otk",
			Arguments: map[string]any{"scopes": []string{"identity"}, "audience": "relying.example"},
		})
	}()

	// Give the in-memory pipe goroutines time to enter the Account A handlers and block on lifecycleMu.RLock().
	time.Sleep(50 * time.Millisecond)
	close(releaseRegister)
	wg.Wait()

	if regErr != nil || regRes == nil || regRes.IsError {
		t.Fatalf("tokenbar_register(force=true) failed: err=%v res=%+v", regErr, regRes)
	}
	if staleRemoteErr != nil || staleRemoteRes == nil || !staleRemoteRes.IsError {
		t.Fatalf("expected stale remote handler to return IsError=true after account switch, got err=%v res=%+v", staleRemoteErr, staleRemoteRes)
	}
	if staleOTKErr != nil || staleOTKRes == nil || !staleOTKRes.IsError {
		t.Fatalf("expected stale tokenbar_mint_otk to return IsError=true after account switch, got err=%v res=%+v", staleOTKErr, staleOTKRes)
	}
	if got := toolCallsUnderB.Load(); got != 0 {
		t.Fatalf("SECURITY VIOLATION: stale remote handler executed %d /mcp call(s) under Account B JWT", got)
	}
	if got := otkCallsUnderB.Load(); got != 0 {
		t.Fatalf("SECURITY VIOLATION: stale tokenbar_mint_otk executed %d /tokens call(s) under Account B JWT", got)
	}

	// 2. Concurrent independent remote tool calls under Account B MUST execute in parallel (RLock).
	barrierActive.Store(true)
	var pwg sync.WaitGroup
	pErrs := make([]error, 2)
	pRes := make([]*sdkmcp.CallToolResult, 2)
	for i := 0; i < 2; i++ {
		pwg.Add(1)
		go func(idx int) {
			defer pwg.Done()
			pRes[idx], pErrs[idx] = session.CallTool(ctx, &sdkmcp.CallToolParams{
				Name:      "tokenbar_whoami",
				Arguments: map[string]any{},
			})
		}(i)
	}
	pwg.Wait()
	barrierActive.Store(false)
	for i := 0; i < 2; i++ {
		if pErrs[i] != nil || pRes[i] == nil || pRes[i].IsError || firstText(t, pRes[i]) != "ok:tokenbar_whoami" {
			t.Fatalf("concurrent remote call[%d] failed: err=%v res=%+v", i, pErrs[i], pRes[i])
		}
	}

	// Fresh tokenbar_mint_otk under Account B succeeds.
	otkBRes, err := session.CallTool(ctx, &sdkmcp.CallToolParams{
		Name:      "tokenbar_mint_otk",
		Arguments: map[string]any{"scopes": []string{"identity"}, "audience": "relying.example"},
	})
	if err != nil || otkBRes == nil || otkBRes.IsError {
		t.Fatalf("fresh Account B tokenbar_mint_otk failed: err=%v res=%+v", err, otkBRes)
	}

	// 3. Logout transition: stale handlers queued during logout MUST be rejected.
	var lwg sync.WaitGroup
	var outRes, postLogoutRemoteRes, postLogoutOTKRes *sdkmcp.CallToolResult
	var outErr, postLogoutRemoteErr, postLogoutOTKErr error

	lwg.Add(1)
	go func() {
		defer lwg.Done()
		outRes, outErr = session.CallTool(ctx, &sdkmcp.CallToolParams{
			Name:      "tokenbar_logout",
			Arguments: map[string]any{"cascade_bar": true},
		})
	}()

	select {
	case <-logoutEntered:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for /logout to acquire lifecycleMu.Lock")
	}

	lwg.Add(2)
	go func() {
		defer lwg.Done()
		postLogoutRemoteRes, postLogoutRemoteErr = session.CallTool(ctx, &sdkmcp.CallToolParams{
			Name:      "tokenbar_whoami",
			Arguments: map[string]any{},
		})
	}()
	go func() {
		defer lwg.Done()
		postLogoutOTKRes, postLogoutOTKErr = session.CallTool(ctx, &sdkmcp.CallToolParams{
			Name:      "tokenbar_mint_otk",
			Arguments: map[string]any{"scopes": []string{"identity"}, "audience": "relying.example"},
		})
	}()

	time.Sleep(50 * time.Millisecond)
	close(releaseLogout)
	lwg.Wait()

	if outErr != nil || outRes == nil || outRes.IsError {
		t.Fatalf("tokenbar_logout failed: err=%v res=%+v", outErr, outRes)
	}
	if postLogoutRemoteErr != nil || postLogoutRemoteRes == nil || !postLogoutRemoteRes.IsError {
		t.Fatalf("expected stale remote handler to return IsError=true after logout, got err=%v res=%+v", postLogoutRemoteErr, postLogoutRemoteRes)
	}
	if postLogoutOTKErr != nil || postLogoutOTKRes == nil || !postLogoutOTKRes.IsError {
		t.Fatalf("expected stale tokenbar_mint_otk to return IsError=true after logout, got err=%v res=%+v", postLogoutOTKErr, postLogoutOTKRes)
	}
	if got := callsAfterLogout.Load(); got != 0 {
		t.Fatalf("SECURITY VIOLATION: %d call(s) executed after logout completed", got)
	}
}

func TestRemoteProxyFetchAllRemoteToolsRejectsRepeatedCursorAndPageLimit(t *testing.T) {
	const jwt = "eyJhbG..._PAGINATION.sig"
	remoteTools := canonical24RemoteTools()

	t.Run("repeated cursor returns error and leaves remoteSynced false", func(t *testing.T) {
		var mode atomic.Int32 // 0 = repeated cursor loop, 1 = healthy single page
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch {
			case r.Method == http.MethodPost && r.URL.Path == "/login":
				_ = json.NewEncoder(w).Encode(protocol.LoginResponse{
					Address:         "tb-page-fox@id.tokenbar.me",
					JWT:             jwt,
					JWTExpiresEpoch: time.Now().Unix() + 3600,
				})
			case r.Method == http.MethodPost && r.URL.Path == "/mcp":
				var rpc struct {
					ID     any            `json:"id"`
					Method string         `json:"method"`
					Params map[string]any `json:"params"`
				}
				_ = json.NewDecoder(r.Body).Decode(&rpc)
				if mode.Load() == 0 {
					_ = json.NewEncoder(w).Encode(map[string]any{
						"jsonrpc": "2.0",
						"id":      rpc.ID,
						"result": map[string]any{
							"tools":      remoteTools[:2],
							"nextCursor": "stuck-cursor",
						},
					})
					return
				}
				_ = json.NewEncoder(w).Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      rpc.ID,
					"result": map[string]any{
						"tools": remoteTools[:3],
					},
				})
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer srv.Close()

		cli, err := client.New(client.Config{
			APIOrigin: srv.URL,
			Credentials: &store.Credentials{
				Origin:      srv.URL,
				Address:     "tb-page-fox@id.tokenbar.me",
				MasterToken: "tbm_page_secret",
			},
		})
		if err != nil {
			t.Fatalf("client.New: %v", err)
		}
		var errBuf bytes.Buffer
		proxy := mcp.NewRemoteProxyServer(mcp.RemoteProxyConfig{
			Client:  cli,
			Version: "0.8.5-test",
			Stderr:  &errBuf,
		})
		if err := proxy.SyncRemoteTools(context.Background()); err == nil || !strings.Contains(err.Error(), "repeated pagination cursor") {
			t.Fatalf("expected repeated pagination cursor error, got %v", err)
		}
		// Connect and verify partial tools were NOT mounted, then recover once server stops looping.
		session, _, cleanup := connectRemoteProxy(t, proxy, nil)
		defer cleanup()
		ctx := context.Background()
		list1, err := session.ListTools(ctx, &sdkmcp.ListToolsParams{})
		if err != nil {
			t.Fatalf("ListTools during loop: %v", err)
		}
		for _, tl := range list1.Tools {
			if tl.Name == "tokenbar_whoami" {
				t.Fatalf("partial remote tool %q should not be mounted when pagination looped", tl.Name)
			}
		}
		mode.Store(1)
		list2, err := session.ListTools(ctx, &sdkmcp.ListToolsParams{})
		if err != nil {
			t.Fatalf("ListTools after recovery: %v", err)
		}
		found := false
		for _, tl := range list2.Tools {
			if tl.Name == "tokenbar_whoami" {
				found = true
			}
		}
		if !found {
			t.Fatalf("expected remote tools to sync after transient pagination loop resolved (remoteSynced must have stayed false)")
		}
	})

	t.Run("page limit exhaustion returns error and does not mount partial tools", func(t *testing.T) {
		var pageNum atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			switch {
			case r.Method == http.MethodPost && r.URL.Path == "/login":
				_ = json.NewEncoder(w).Encode(protocol.LoginResponse{
					Address:         "tb-limit-fox@id.tokenbar.me",
					JWT:             jwt,
					JWTExpiresEpoch: time.Now().Unix() + 3600,
				})
			case r.Method == http.MethodPost && r.URL.Path == "/mcp":
				var rpc struct {
					ID any `json:"id"`
				}
				_ = json.NewDecoder(r.Body).Decode(&rpc)
				n := pageNum.Add(1)
				_ = json.NewEncoder(w).Encode(map[string]any{
					"jsonrpc": "2.0",
					"id":      rpc.ID,
					"result": map[string]any{
						"tools":      remoteTools[:1],
						"nextCursor": "cursor-" + string(rune('a'+(n%26))) + "-" + time.Now().Format("150405.000000000"),
					},
				})
			default:
				w.WriteHeader(http.StatusNotFound)
			}
		}))
		defer srv.Close()

		cli, err := client.New(client.Config{
			APIOrigin: srv.URL,
			Credentials: &store.Credentials{
				Origin:      srv.URL,
				Address:     "tb-limit-fox@id.tokenbar.me",
				MasterToken: "tbm_limit_secret",
			},
		})
		if err != nil {
			t.Fatalf("client.New: %v", err)
		}
		proxy := mcp.NewRemoteProxyServer(mcp.RemoteProxyConfig{
			Client:  cli,
			Version: "0.8.5-test",
		})
		if err := proxy.SyncRemoteTools(context.Background()); err == nil || !strings.Contains(err.Error(), "maximum pagination limit") {
			t.Fatalf("expected maximum pagination limit error, got %v", err)
		}
	})
}

func TestRemoteProxyRegisterPersistenceFailureRemountsLocalAuthTools(t *testing.T) {
	const jwtA = "eyJhbG..._A.sig"
	const jwtB = "eyJhbG..._B.sig"
	remoteTools := canonical24RemoteTools()[:2]
	var logoutUnderB atomic.Int32

	// Create credsPath as a directory DURING POST /register so preflight checks pass,
	// POST /register switches cli.Address() in memory, and then SaveCredentials fails with EISDIR.
	credsDir := t.TempDir()
	credsPath := filepath.Join(credsDir, "credentials.json")

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/login":
			var req protocol.LoginRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			tok := jwtA
			if req.Address == "tb-new-otter@id.tokenbar.me" {
				tok = jwtB
			}
			_ = json.NewEncoder(w).Encode(protocol.LoginResponse{
				Address:         req.Address,
				JWT:             tok,
				JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/register":
			_ = os.Mkdir(credsPath, 0o700)
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.RegisterResponse{
				Account:         protocol.AccountSummary{Address: "tb-new-otter@id.tokenbar.me", Type: "agent"},
				Preset:          "standard",
				MasterToken:     "tbm_new_otter_secret",
				JWT:             jwtB,
				JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/logout":
			if r.Header.Get("Authorization") == "Bearer "+jwtB {
				logoutUnderB.Add(1)
			}
			_ = json.NewEncoder(w).Encode(protocol.LogoutResponse{
				LoggedOut:    true,
				TokenVersion: 2,
				RevokedEpoch: time.Now().Unix(),
			})
		case r.Method == http.MethodPost && r.URL.Path == "/mcp":
			var rpc struct {
				ID any `json:"id"`
			}
			_ = json.NewDecoder(r.Body).Decode(&rpc)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jsonrpc": "2.0",
				"id":      rpc.ID,
				"result":  map[string]any{"tools": remoteTools},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	cli, err := client.New(client.Config{
		APIOrigin: srv.URL,
		Credentials: &store.Credentials{
			Origin:      srv.URL,
			Address:     "tb-old-fox@id.tokenbar.me",
			MasterToken: "tbm_old_fox_secret",
		},
	})
	if err != nil {
		t.Fatalf("client.New: %v", err)
	}
	proxy := mcp.NewRemoteProxyServer(mcp.RemoteProxyConfig{
		Client:          cli,
		CredentialsPath: credsPath,
		Version:         "0.8.5-test",
	})
	session, _, cleanup := connectRemoteProxy(t, proxy, nil)
	defer cleanup()
	ctx := context.Background()

	// First log out Account A so loggedOut=true before attempting registration.
	outA, err := session.CallTool(ctx, &sdkmcp.CallToolParams{
		Name:      "tokenbar_logout",
		Arguments: map[string]any{},
	})
	if err != nil || outA == nil || outA.IsError {
		t.Fatalf("initial logout failed: err=%v res=%+v", err, outA)
	}

	// Register new account: remote POST /register succeeds and switches cli.Address(), then SaveCredentials fails.
	regRes, regErr := session.CallTool(ctx, &sdkmcp.CallToolParams{
		Name:      "tokenbar_register",
		Arguments: map[string]any{"force": true},
	})
	if regErr == nil && (regRes == nil || !regRes.IsError) {
		t.Fatalf("expected tokenbar_register to fail on unwritable credentials path, got res=%+v", regRes)
	}
	if cli.Address() != "tb-new-otter@id.tokenbar.me" {
		t.Fatalf("expected client address to have switched to new account, got %q", cli.Address())
	}

	// Local auth tools (tokenbar_logout, tokenbar_mint_otk) MUST be remounted for the new generation and loggedOut cleared.
	outB, err := session.CallTool(ctx, &sdkmcp.CallToolParams{
		Name:      "tokenbar_logout",
		Arguments: map[string]any{},
	})
	if err != nil || outB == nil || outB.IsError {
		t.Fatalf("expected tokenbar_logout to succeed after persistence failure, got err=%v res=%+v", err, outB)
	}
	if logoutUnderB.Load() != 1 {
		t.Fatalf("expected POST /logout under new account B JWT, got %d", logoutUnderB.Load())
	}
}
