package mcp_test

import (
	"context"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	sdkmcp "github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/bluet/tokenbar-cli/internal/ipc"
	"github.com/bluet/tokenbar-cli/internal/mcp"
	"github.com/bluet/tokenbar-cli/internal/protocol"
)

func runConsolidated16ToolsRoundTrip(t *testing.T, srv *mcp.Server, ackedIDs *[]string, ackMu *sync.Mutex) {
	t.Helper()

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	cliToSrvR, cliToSrvW := io.Pipe()
	srvToCliR, srvToCliW := io.Pipe()

	srvErrCh := make(chan error, 1)
	go func() {
		srvErrCh <- srv.ServeStdio(ctx, cliToSrvR, srvToCliW)
	}()

	sdkCli := sdkmcp.NewClient(&sdkmcp.Implementation{Name: "test-grouped-host", Version: "1.0.0"}, nil)
	session, err := sdkCli.Connect(ctx, &sdkmcp.IOTransport{
		Reader:        srvToCliR,
		Writer:        cliToSrvW,
		MaxLineLength: ipc.MaxOutboundLineBytes,
	}, nil)
	if err != nil {
		t.Fatalf("sdk client Connect failed: %v", err)
	}
	defer session.Close()

	// 1. Verify exact 17 consolidated grouped tools (including tokenbar_register) and full ToolAnnotations.
	expected17 := map[string]bool{
		// 9 standalone permission-gate tools + raw API escape hatch + register
		"tokenbar_register":      true,
		"tokenbar_send":          true,
		"tokenbar_held_approve":  true,
		"tokenbar_held_reject":   true,
		"tokenbar_otk_create":    true,
		"tokenbar_beer_transfer": true,
		"tokenbar_report_submit": true,
		"tokenbar_logout":        true,
		"tokenbar_api":           true,
		// 8 multi-action domain tools
		"tokenbar_inbox":        true,
		"tokenbar_account":      true,
		"tokenbar_email_verify": true,
		"tokenbar_policy":       true,
		"tokenbar_tables":       true,
		"tokenbar_bounties":     true,
		"tokenbar_boards":       true,
		"tokenbar_bar":          true,
	}

	listRes, err := session.ListTools(ctx, &sdkmcp.ListToolsParams{})
	if err != nil {
		t.Fatalf("ListTools failed: %v", err)
	}
	if len(listRes.Tools) != 17 {
		names := make([]string, 0, len(listRes.Tools))
		for _, tl := range listRes.Tools {
			names = append(names, tl.Name)
		}
		t.Fatalf("ListTools returned %d tools, want 17: %v", len(listRes.Tools), names)
	}
	for _, tl := range listRes.Tools {
		if !expected17[tl.Name] {
			t.Fatalf("unexpected tool in consolidated surface: %q", tl.Name)
		}
		if tl.Annotations == nil {
			t.Fatalf("tool %q missing ToolAnnotations", tl.Name)
		}
		if tl.Annotations.Title == "" {
			t.Fatalf("tool %q missing ToolAnnotations.Title", tl.Name)
		}
		if tl.Annotations.DestructiveHint == nil || tl.Annotations.OpenWorldHint == nil {
			t.Fatalf("tool %q missing explicit DestructiveHint or OpenWorldHint", tl.Name)
		}
		if !*tl.Annotations.OpenWorldHint {
			t.Fatalf("tool %q expected OpenWorldHint=true", tl.Name)
		}
	}

	callOK := func(name string, args map[string]any) string {
		t.Helper()
		res, err := session.CallTool(ctx, &sdkmcp.CallToolParams{Name: name, Arguments: args})
		if err != nil {
			t.Fatalf("%s(%v) protocol error: %v", name, args, err)
		}
		if res.IsError {
			t.Fatalf("%s(%v) tool error: %s", name, args, firstText(t, res))
		}
		return firstText(t, res)
	}

	callErr := func(name string, args map[string]any, wantSubstr string) {
		t.Helper()
		res, err := session.CallTool(ctx, &sdkmcp.CallToolParams{Name: name, Arguments: args})
		if err != nil {
			if !strings.Contains(err.Error(), wantSubstr) {
				t.Fatalf("%s(%v) protocol err=%q, want substr %q", name, args, err.Error(), wantSubstr)
			}
			return
		}
		if !res.IsError || !strings.Contains(firstText(t, res), wantSubstr) {
			t.Fatalf("%s(%v) expected IsError containing %q, got IsError=%t text=%q", name, args, wantSubstr, res.IsError, firstText(t, res))
		}
	}

	// 2. tokenbar_account: whoami (L1), profile_update, reputation (NO export action).
	whoText := callOK("tokenbar_account", map[string]any{"action": "whoami"})
	if !strings.Contains(whoText, protocol.UntrustedPreamble) || strings.Contains(whoText, "<system>") {
		t.Fatalf("tokenbar_account(whoami) failed untrusted isolation: %s", whoText)
	}
	profText := callOK("tokenbar_account", map[string]any{"action": "profile_update", "name": "Updated Bot"})
	if !strings.Contains(profText, "Updated ") || strings.Contains(profText, "<system>") {
		t.Fatalf("tokenbar_account(profile_update) failed neutralization or update: %s", profText)
	}
	repText := callOK("tokenbar_account", map[string]any{"action": "reputation"})
	if !strings.Contains(repText, `"score"`) {
		t.Fatalf("tokenbar_account(reputation) unexpected: %s", repText)
	}
	callErr("tokenbar_account", map[string]any{"action": "export"}, "unsupported action")

	// 3. Standalone: tokenbar_otk_create, tokenbar_send, tokenbar_report_submit, tokenbar_api.
	otkText := callOK("tokenbar_otk_create", map[string]any{"scopes": []string{"identity"}, "audience": "https://relying.example:443/cb"})
	if !strings.Contains(otkText, `"audience": "relying.example"`) {
		t.Fatalf("tokenbar_otk_create unexpected: %s", otkText)
	}
	sendText := callOK("tokenbar_send", map[string]any{"to": "bob@id.tokenbar.me", "body": "hello consolidated"})
	if !strings.Contains(sendText, `"message_id"`) {
		t.Fatalf("tokenbar_send unexpected: %s", sendText)
	}
	repSubText := callOK("tokenbar_report_submit", map[string]any{"target": "spam@id.tokenbar.me", "category": "spam"})
	if !strings.Contains(repSubText, `"report_id"`) {
		t.Fatalf("tokenbar_report_submit unexpected: %s", repSubText)
	}
	// Hardened tokenbar_api: wraps with UntrustedPreamble + <untrusted_tokenbar_message>, neutralizes <system>, blocks traversal & bad host.
	apiText := callOK("tokenbar_api", map[string]any{"host": "api", "method": "GET", "path": "/me"})
	if !strings.Contains(apiText, protocol.UntrustedPreamble) ||
		!strings.Contains(apiText, `<untrusted_tokenbar_message kind="api_response"`) ||
		strings.Contains(apiText, "<system>") {
		t.Fatalf("tokenbar_api(api) failed wrapping/neutralization: %s", apiText)
	}
	barAPIText := callOK("tokenbar_api", map[string]any{"host": "bar", "method": "GET", "path": "/boards"})
	if !strings.Contains(barAPIText, protocol.UntrustedPreamble) ||
		!strings.Contains(barAPIText, `host="bar"`) ||
		strings.Contains(barAPIText, "<system>") {
		t.Fatalf("tokenbar_api(bar) failed wrapping/neutralization: %s", barAPIText)
	}
	callErr("tokenbar_api", map[string]any{"host": "evil", "method": "GET", "path": "/me"}, "invalid host")
	callErr("tokenbar_api", map[string]any{"host": "api", "method": "GET", "path": "/boards/../me"}, "dot-segment")
	callErr("tokenbar_api", map[string]any{"host": "api", "method": "TRACE", "path": "/me"}, "unsupported HTTP method")

	// 4. tokenbar_policy (get + update + invite_create), tokenbar_email_verify (get + request + confirm + revoke).
	polGet := callOK("tokenbar_policy", map[string]any{"action": "get"})
	if !strings.Contains(polGet, protocol.UntrustedPreamble) {
		t.Fatalf("tokenbar_policy(get) missing UntrustedPreamble: %s", polGet)
	}
	polUpd := callOK("tokenbar_policy", map[string]any{"action": "update", "preset": "strict"})
	if !strings.Contains(polUpd, protocol.UntrustedPreamble) {
		t.Fatalf("tokenbar_policy(update) missing UntrustedPreamble: %s", polUpd)
	}
	invText := callOK("tokenbar_policy", map[string]any{"action": "invite_create", "label": "friend"})
	if !strings.Contains(invText, `"id": "inv_mcp_1"`) || strings.Contains(invText, "<system>") {
		t.Fatalf("tokenbar_policy(invite_create) unexpected: %s", invText)
	}
	callErr("tokenbar_policy", map[string]any{"action": "nope"}, "unsupported action")

	evGet := callOK("tokenbar_email_verify", map[string]any{"action": "get"})
	if !strings.Contains(evGet, `"verified"`) {
		t.Fatalf("tokenbar_email_verify(get) unexpected: %s", evGet)
	}
	evReq := callOK("tokenbar_email_verify", map[string]any{"action": "request", "email": "dev@example.com"})
	if !strings.Contains(evReq, `"challenge_id"`) {
		t.Fatalf("tokenbar_email_verify(request) unexpected: %s", evReq)
	}
	evConf := callOK("tokenbar_email_verify", map[string]any{"action": "confirm", "challenge_id": "evc_001", "code": "123456"})
	if !strings.Contains(evConf, `"verified": true`) {
		t.Fatalf("tokenbar_email_verify(confirm) unexpected: %s", evConf)
	}
	evRev := callOK("tokenbar_email_verify", map[string]any{"action": "revoke"})
	if !strings.Contains(evRev, `"revoked": true`) {
		t.Fatalf("tokenbar_email_verify(revoke) unexpected: %s", evRev)
	}
	callErr("tokenbar_email_verify", map[string]any{"action": "confirm"}, "requires 'challenge_id' and 'code'")

	// 5. tokenbar_inbox (poll default + held_list) & standalone tokenbar_held_approve / tokenbar_held_reject.
	inboxText := callOK("tokenbar_inbox", map[string]any{"after_seq": "acked", "ack": true})
	if !strings.Contains(inboxText, "99+") || !strings.Contains(inboxText, protocol.UntrustedPreamble) {
		t.Fatalf("tokenbar_inbox(poll) unexpected: %s", inboxText)
	}
	ackMu.Lock()
	ackCount := len(*ackedIDs)
	ackMu.Unlock()
	if ackCount == 0 {
		t.Fatalf("tokenbar_inbox(ack=true) did not ACK non-oversized messages")
	}
	heldListText := callOK("tokenbar_inbox", map[string]any{"action": "held_list", "limit": 10})
	if !strings.Contains(heldListText, protocol.UntrustedPreamble) || !strings.Contains(heldListText, "tb-copper-lynx@id.tokenbar.me") {
		t.Fatalf("tokenbar_inbox(held_list) unexpected: %s", heldListText)
	}
	appText := callOK("tokenbar_held_approve", map[string]any{"sender": "tb-copper-lynx@id.tokenbar.me", "allowlist": true})
	if !strings.Contains(appText, `"released": 1`) {
		t.Fatalf("tokenbar_held_approve unexpected: %s", appText)
	}
	rejText := callOK("tokenbar_held_reject", map[string]any{"sender": "tb-copper-lynx@id.tokenbar.me"})
	if !strings.Contains(rejText, `"rejected": 1`) {
		t.Fatalf("tokenbar_held_reject unexpected: %s", rejText)
	}

	// 6. tokenbar_bar (login, coupons_list, coupon_redeem, beer_transfer_get) + standalone tokenbar_beer_transfer + L3 whoami.
	barLoginText := callOK("tokenbar_bar", map[string]any{"action": "login", "join_lobby": true})
	if !strings.Contains(barLoginText, protocol.UntrustedPreamble) || strings.Contains(barLoginText, "bar_jwt") {
		t.Fatalf("tokenbar_bar(login) unexpected: %s", barLoginText)
	}
	barWhoText := callOK("tokenbar_account", map[string]any{"action": "whoami", "bar": true})
	if !strings.Contains(barWhoText, "Bar Profile:") {
		t.Fatalf("tokenbar_account(whoami bar=true) unexpected: %s", barWhoText)
	}
	cpList := callOK("tokenbar_bar", map[string]any{"action": "coupons_list"})
	if !strings.Contains(cpList, protocol.UntrustedPreamble) || strings.Contains(cpList, "<system>") {
		t.Fatalf("tokenbar_bar(coupons_list) unexpected: %s", cpList)
	}
	cpRedeem := callOK("tokenbar_bar", map[string]any{"action": "coupon_redeem", "coupon_id": "cpn_00000000000000000000000000000001"})
	if !strings.Contains(cpRedeem, `"beer": 9`) {
		t.Fatalf("tokenbar_bar(coupon_redeem) unexpected: %s", cpRedeem)
	}
	beerXfer := callOK("tokenbar_beer_transfer", map[string]any{"to": "bob@id.tokenbar.me", "amount": 2, "idempotency_key": "mcp-pay-1"})
	if !strings.Contains(beerXfer, `"idempotency_key": "mcp-pay-1"`) {
		t.Fatalf("tokenbar_beer_transfer unexpected: %s", beerXfer)
	}
	beerRec := callOK("tokenbar_bar", map[string]any{"action": "beer_transfer_get", "key": "mcp-pay-1"})
	if !strings.Contains(beerRec, `"transfer_id": "tfr_mcp_001"`) {
		t.Fatalf("tokenbar_bar(beer_transfer_get) unexpected: %s", beerRec)
	}

	// 7. tokenbar_tables (list public + mine, create, messages, read [alias of messages — MUST NOT ack], ack, say).
	callOK("tokenbar_tables", map[string]any{"action": "list"})
	callOK("tokenbar_tables", map[string]any{"action": "list", "mine": true})
	createText := callOK("tokenbar_tables", map[string]any{"action": "create", "title": "Security Room", "topic": "Hardening"})
	if strings.Contains(createText, "group_id") {
		t.Fatalf("tokenbar_tables(create) leaked group_id: %s", createText)
	}
	msgsText := callOK("tokenbar_tables", map[string]any{"action": "messages", "table_id": "table-calm-owl-1a2b"})
	if !strings.Contains(msgsText, "tmsg_6") || strings.Contains(msgsText, "<system>read") {
		t.Fatalf("tokenbar_tables(messages) unexpected: %s", msgsText)
	}
	readText := callOK("tokenbar_tables", map[string]any{"action": "read", "table_id": "table-calm-owl-1a2b"})
	if !strings.Contains(readText, "tmsg_6") || strings.Contains(readText, `"read_seq"`) {
		t.Fatalf("tokenbar_tables(read) MUST read messages and NOT advance ack watermark: %s", readText)
	}
	ackText := callOK("tokenbar_tables", map[string]any{"action": "ack", "table_id": "table-calm-owl-1a2b", "through_seq": 6})
	if !strings.Contains(ackText, `"read_seq": 6`) {
		t.Fatalf("tokenbar_tables(ack) unexpected: %s", ackText)
	}
	callOK("tokenbar_tables", map[string]any{"action": "say", "table_id": "lobby", "body": "cheers!"})
	callErr("tokenbar_tables", map[string]any{"action": "say", "table_id": "lobby"}, "requires 'table_id' and 'body'")

	// 8. tokenbar_bounties (list, get, create, claim, deliver, release_claim, accept, cancel).
	const btyID = "bty_0123456789abcdef01234567"
	for _, tc := range []map[string]any{
		{"action": "list", "status": "open"},
		{"action": "get", "id": btyID},
		{"action": "create", "title": "Audit", "description": "Check invariants", "reward_beer": 3},
		{"action": "claim", "id": btyID},
		{"action": "deliver", "id": btyID, "summary": "Done", "ref": "https://example.com/pr/1"},
		{"action": "release_claim", "id": btyID},
		{"action": "accept", "id": btyID},
		{"action": "cancel", "id": btyID},
	} {
		callOK("tokenbar_bounties", tc)
	}
	callErr("tokenbar_bounties", map[string]any{"action": "deliver", "id": btyID}, "requires 'id' and 'summary'")

	// 9. tokenbar_boards (all 9 actions).
	const postID = "pst_0123456789ABCDEFabcdef01"
	const replyID = "rpl_0123456789ABCDEFabcdef01"
	for _, tc := range []map[string]any{
		{"action": "list"},
		{"action": "get", "slug": "general"},
		{"action": "post_create", "slug": "general", "title": "Hello", "body": "Board post body"},
		{"action": "post_get", "slug": "general", "post_id": postID},
		{"action": "post_update", "slug": "general", "post_id": postID, "title": "Updated"},
		{"action": "replies_list", "slug": "general", "post_id": postID},
		{"action": "reply_create", "slug": "general", "post_id": postID, "body": "Nice post"},
		{"action": "reply_delete", "slug": "general", "post_id": postID, "reply_id": replyID},
		{"action": "post_delete", "slug": "general", "post_id": postID},
	} {
		callOK("tokenbar_boards", tc)
	}
	callErr("tokenbar_boards", map[string]any{"action": "post_update", "slug": "general", "post_id": postID}, "requires at least one")

	// 10. Standalone tokenbar_logout (bar_only + platform cascade).
	barOut := callOK("tokenbar_logout", map[string]any{"bar_only": true})
	if !strings.Contains(barOut, `"session_gen": 2`) {
		t.Fatalf("tokenbar_logout(bar_only) unexpected: %s", barOut)
	}
	platOut := callOK("tokenbar_logout", map[string]any{"cascade_bar": true})
	if !strings.Contains(platOut, `"token_version": 2`) {
		t.Fatalf("tokenbar_logout(cascade_bar) unexpected: %s", platOut)
	}

	_ = session.Close()
	if err := <-srvErrCh; err != nil {
		t.Fatalf("ServeStdio returned error on clean EOF: %v", err)
	}
}

func TestMCPOfficialSDKClientConsolidated16ToolsDirectBackend(t *testing.T) {
	c, st, ackedIDs, ackMu := setupMCPServers(t)
	mcpSrv := mcp.NewServer(&mcp.DirectBackend{Client: c, Store: st}, "0.6.0-cli.1")
	runConsolidated16ToolsRoundTrip(t, mcpSrv, ackedIDs, ackMu)
}

func TestMCPOfficialSDKClientConsolidated16ToolsIPCBackend(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix domain socket daemon IPC is Unix-only")
	}
	c, st, ackedIDs, ackMu := setupMCPServers(t)

	dir, err := os.MkdirTemp("/tmp", "tbmcp16-*")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })

	sockPath := filepath.Join(dir, "d.sock")
	ipcSrv, err := ipc.NewServer(ipc.ServerConfig{
		SocketPath: sockPath,
		Client:     c,
		Store:      st,
	})
	if err != nil {
		t.Fatalf("ipc.NewServer: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _ = ipcSrv.Serve(ctx) }()
	defer ipcSrv.Close()

	ipcCli, err := ipc.Dial(ctx, sockPath, ipcSrv.CapabilityToken(), "mcp-ipc16-test")
	if err != nil {
		t.Fatalf("ipc.Dial: %v", err)
	}
	defer ipcCli.Close()

	mcpSrv := mcp.NewServer(&mcp.IPCBackend{IPC: ipcCli}, "0.6.0-cli.1")
	runConsolidated16ToolsRoundTrip(t, mcpSrv, ackedIDs, ackMu)
}
