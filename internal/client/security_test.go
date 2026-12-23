package client

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/bluet/tokenbar-cli/internal/protocol"
	"github.com/bluet/tokenbar-cli/internal/store"
)

func TestI2SplitHostAndOriginCanonicalization(t *testing.T) {
	// ADR-001 single-origin mode: omitted BarOrigin or identical canonical APIOrigin/BarOrigin enables unified /bar/* mode.
	unifiedCases := [][2]string{
		{"https://tokenbar.me", ""},
		{"https://api.tokenbar.me", "https://api.tokenbar.me"},
		{"https://API.TOKENBAR.ME:443", "https://api.tokenbar.me"},
		{"http://127.0.0.1:8080", "http://127.0.0.1:8080"},
	}
	for _, tc := range unifiedCases {
		c, err := New(Config{APIOrigin: tc[0], BarOrigin: tc[1]})
		if err != nil {
			t.Fatalf("New(%q, %q) failed, expected ADR-001 unified mode: %v", tc[0], tc[1], err)
		}
		if !c.UnifiedBar() {
			t.Fatalf("New(%q, %q) UnifiedBar() = false, want true", tc[0], tc[1])
		}
	}

	// Reject same non-loopback hostname on divergent ports (I2 split-host violation).
	if _, err := New(Config{APIOrigin: "https://api.tokenbar.me:8443", BarOrigin: "https://api.tokenbar.me:9443"}); err == nil {
		t.Fatal("New(same non-loopback host, different ports) succeeded, expected I2 split-host rejection")
	}

	// Allow distinct loopback ports for local legacy split-host integration testing.
	splitCli, err := New(Config{APIOrigin: "http://127.0.0.1:8080", BarOrigin: "http://127.0.0.1:8081"})
	if err != nil {
		t.Fatalf("expected distinct loopback ports to be allowed, got: %v", err)
	}
	if splitCli.UnifiedBar() {
		t.Fatal("distinct loopback ports should run in legacy split-host mode (UnifiedBar() == false)")
	}

	// Reject malformed / unsafe origins.
	badOrigins := []string{
		"http://api.tokenbar.me",
		"https://user:pass@api.tokenbar.me",
		"https://api.tokenbar.me/v1",
		"https://api.tokenbar.me?foo=bar",
		"https://api.tokenbar.me#frag",
		"ftp://api.tokenbar.me",
		"https://api.tokenbar.me\r\nX-Evil: 1",
		"",
	}
	for _, raw := range badOrigins {
		if _, err := CanonicalizeOrigin(raw); err == nil {
			t.Fatalf("CanonicalizeOrigin(%q) succeeded, want error", raw)
		}
	}

	got, err := CanonicalizeOrigin("HTTPS://API.Tokenbar.ME:443/")
	if err != nil || got != "https://api.tokenbar.me" {
		t.Fatalf("CanonicalizeOrigin canonical form = (%q, %v), want https://api.tokenbar.me", got, err)
	}
}

func TestPathSegmentAndOriginPathTraversalRejected(t *testing.T) {
	c, err := New(Config{
		APIOrigin: "http://127.0.0.1:18080",
		BarOrigin: "http://127.0.0.1:18081",
		Credentials: &store.Credentials{
			Origin:      "http://127.0.0.1:18080",
			BarOrigin:   "http://127.0.0.1:18081",
			Address:     "alice@id.tokenbar.me",
			MasterToken: "tbk_test_master_000000000000000000",
		},
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}

	ctx := context.Background()
	badSegments := []string{"", ".", "..", "a/b", `a\b`, "foo?bar=1", "foo#frag", "foo%2ebar", "bad\nid", "bad\x7fid"}
	for _, seg := range badSegments {
		if _, err := c.BarBoardGet(ctx, seg, BarBoardGetOptions{}); err == nil {
			t.Fatalf("BarBoardGet(%q) accepted forbidden path segment", seg)
		}
		if _, err := c.BarBoardPostGet(ctx, "general", seg, 10); err == nil {
			t.Fatalf("BarBoardPostGet(post=%q) accepted forbidden path segment", seg)
		}
		if _, err := c.BarBoardReplyDelete(ctx, "general", "post_1", seg); err == nil {
			t.Fatalf("BarBoardReplyDelete(reply=%q) accepted forbidden path segment", seg)
		}
		if _, err := c.BarBountyGet(ctx, seg); err == nil {
			t.Fatalf("BarBountyGet(%q) accepted forbidden path segment", seg)
		}
		if _, err := c.BarSay(ctx, seg, protocol.BarSayRequest{Body: "hi"}, ""); err == nil {
			t.Fatalf("BarSay(%q) accepted forbidden path segment", seg)
		}
		if _, err := c.BarTableRead(ctx, seg, protocol.BarTableReadRequest{MembershipGen: 1, ThroughSeq: 1}); err == nil {
			t.Fatalf("BarTableRead(%q) accepted forbidden path segment", seg)
		}
		if _, err := c.BarCouponRedeem(ctx, seg, ""); err == nil {
			t.Fatalf("BarCouponRedeem(%q) accepted forbidden path segment", seg)
		}
		if _, err := c.BarBeerTransferGet(ctx, seg); err == nil {
			t.Fatalf("BarBeerTransferGet(%q) accepted forbidden path segment", seg)
		}
		if _, err := c.ApproveHeld(ctx, seg, protocol.HeldApproveRequest{}, ""); err == nil {
			t.Fatalf("ApproveHeld(%q) accepted forbidden path segment", seg)
		}
		if _, err := c.RejectHeld(ctx, seg, ""); err == nil {
			t.Fatalf("RejectHeld(%q) accepted forbidden path segment", seg)
		}
	}

	// validateOriginPath directly rejects dot-segments and encoded traversal.
	badPaths := []string{
		"/boards/../me",
		"/boards/./general",
		"/boards/%2e%2e/me",
		"/boards/%2fme",
		"/boards/%5cme",
		"//evil.example/me",
		"/boards//general",
		"/boards/general#frag",
		"/boards/general\r\n",
	}
	for _, p := range badPaths {
		if err := validateOriginPath(p); err == nil {
			t.Fatalf("validateOriginPath(%q) succeeded, want error", p)
		}
	}
}

func TestPollMessagesExtendsDeadlineForWait(t *testing.T) {
	var seenIdem string
	apiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/login":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jwt":               "eyJhbGciOiJub25lIn0.eyJzdWIiOiJhbGljZSJ9.sig",
				"jwt_expires_epoch": time.Now().Unix() + 3600,
			})
		case "/messages":
			if r.Method == http.MethodGet {
				time.Sleep(300 * time.Millisecond)
				_ = json.NewEncoder(w).Encode(protocol.InboxPageResponse{
					Messages: []protocol.InboxItem{},
					NextSeq:  1,
				})
				return
			}
			if r.Method == http.MethodPost {
				seenIdem = r.Header.Get("Idempotency-Key")
				w.WriteHeader(http.StatusAccepted)
				_ = json.NewEncoder(w).Encode(protocol.SendMessageResponse{MessageID: "msg_1"})
				return
			}
		}
	}))
	defer apiSrv.Close()

	barSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusNotFound)
	}))
	defer barSrv.Close()

	c, err := New(Config{
		APIOrigin:  apiSrv.URL,
		BarOrigin:  barSrv.URL,
		HTTPClient: &http.Client{Timeout: 150 * time.Millisecond},
		Credentials: &store.Credentials{
			Origin:      apiSrv.URL,
			BarOrigin:   barSrv.URL,
			Address:     "alice@id.tokenbar.me",
			MasterToken: "tbk_test_master_000000000000000000",
		},
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}

	// Server delays 300ms > base 150ms timeout, but Wait=1 extends per-request deadline to 1.15s.
	if _, err := c.PollMessages(context.Background(), PollOptions{AfterSeq: "acked", Wait: 1}); err != nil {
		t.Fatalf("PollMessages(Wait=1) failed despite extended long-poll deadline: %v", err)
	}

	// Idempotency-Key trimming: padded value is trimmed, whitespace-only falls back to generated key.
	if _, err := c.SendMessage(context.Background(), protocol.SendMessageRequest{
		To:      "bob@id.tokenbar.me",
		Content: protocol.MessageContent{Body: "hello"},
	}, SendOptions{IdempotencyKey: "  trimmed-key-1  "}); err != nil {
		t.Fatalf("SendMessage padded key: %v", err)
	}
	if seenIdem != "trimmed-key-1" {
		t.Fatalf("expected trimmed Idempotency-Key 'trimmed-key-1', got %q", seenIdem)
	}

	if _, err := c.SendMessage(context.Background(), protocol.SendMessageRequest{
		To:      "bob@id.tokenbar.me",
		Content: protocol.MessageContent{Body: "hello"},
	}, SendOptions{IdempotencyKey: "   \t  "}); err != nil {
		t.Fatalf("SendMessage whitespace key: %v", err)
	}
	if strings.TrimSpace(seenIdem) == "" || seenIdem == "trimmed-key-1" {
		t.Fatalf("expected generated Idempotency-Key for whitespace input, got %q", seenIdem)
	}
}

func TestRawRequestI2IsolationAndPathTraversal(t *testing.T) {
	const (
		masterTok   = "tbk_raw_master_secret_0000000000"
		platformJWT = "eyJhbGciOiJub25lIn0.eyJhdWQiOiJhcGkifQ.platSig123456"
		barJWT      = "eyJhbGciOiJub25lIn0.eyJhdWQiOiJiYXIifQ.barSig123456"
	)

	var apiSawBar, barSawPlatform, anySawMaster bool
	var lastAPIIdem, lastBarMethod, lastBarPath string

	apiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth := r.Header.Get("Authorization")
		if r.URL.Path != "/login" && strings.Contains(auth, masterTok) {
			anySawMaster = true
		}
		if strings.Contains(auth, barJWT) {
			apiSawBar = true
		}
		switch r.URL.Path {
		case "/login":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jwt":               platformJWT,
				"jwt_expires_epoch": time.Now().Unix() + 3600,
			})
		case "/tokens":
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.MintOTKResponse{
				OTK:          "tbo_raw_test_otk_000000000",
				Audience:     "bar.test",
				ExpiresEpoch: time.Now().Unix() + 300,
			})
		case "/future/endpoint":
			lastAPIIdem = r.Header.Get("Idempotency-Key")
			w.Header().Set("X-Receipt-Id", "rcpt_raw_1")
			w.Header().Set("Set-Cookie", "should_not_echo=1")
			_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "query_a": r.URL.Query().Get("a")})
		case "/redir":
			http.Redirect(w, r, "https://evil.example/steal", http.StatusFound)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer apiSrv.Close()

	barSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth := r.Header.Get("Authorization")
		if strings.Contains(auth, masterTok) {
			anySawMaster = true
		}
		if strings.Contains(auth, platformJWT) {
			barSawPlatform = true
		}
		switch r.URL.Path {
		case "/login":
			_ = json.NewEncoder(w).Encode(protocol.BarLoginResponse{
				BarJWT:       barJWT,
				ExpiresEpoch: time.Now().Unix() + 3600,
				Address:      "alice@id.tokenbar.me",
			})
		case "/future/bar-feature":
			lastBarMethod = r.Method
			lastBarPath = r.URL.RequestURI()
			_ = json.NewEncoder(w).Encode(map[string]any{"bar_ok": true})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer barSrv.Close()

	c, err := New(Config{
		APIOrigin: apiSrv.URL,
		BarOrigin: barSrv.URL,
		Credentials: &store.Credentials{
			Origin:      apiSrv.URL,
			BarOrigin:   barSrv.URL,
			Address:     "alice@id.tokenbar.me",
			MasterToken: masterTok,
		},
	})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	ctx := context.Background()

	// 1. Valid API raw request uses Platform JWT ONLY, trims Idempotency-Key, does not echo Set-Cookie.
	resAPI, err := c.RawRequest(ctx, "api", "POST", "/future/endpoint", map[string]string{"a": "1"}, map[string]any{"k": "v"}, "  idem-raw-1  ")
	if err != nil || resAPI.StatusCode != 200 || lastAPIIdem != "idem-raw-1" {
		t.Fatalf("RawRequest(api) failed: res=%+v err=%v idem=%q", resAPI, err, lastAPIIdem)
	}
	if !strings.Contains(string(resAPI.Body), `"query_a":"1"`) {
		t.Fatalf("RawRequest(api) missing query param in body: %s", string(resAPI.Body))
	}
	if _, leakedCookie := resAPI.Headers["set-cookie"]; leakedCookie {
		t.Fatalf("RawRequest echoed non-allowlisted Set-Cookie header: %+v", resAPI.Headers)
	}
	if resAPI.Headers["x-receipt-id"] != "rcpt_raw_1" {
		t.Fatalf("RawRequest missing allowlisted X-Receipt-Id: %+v", resAPI.Headers)
	}

	// 2. Valid Bar raw request uses Bar JWT ONLY (never Platform JWT, never master_token).
	resBar, err := c.RawRequest(ctx, "bar", "PATCH", "/future/bar-feature", map[string]string{"limit": "5"}, map[string]any{"x": 1}, "")
	if err != nil || resBar.StatusCode != 200 || lastBarMethod != "PATCH" || !strings.Contains(lastBarPath, "limit=5") {
		t.Fatalf("RawRequest(bar) failed: res=%+v err=%v method=%q path=%q", resBar, err, lastBarMethod, lastBarPath)
	}

	// 3. Redirects are NEVER followed.
	resRedir, err := c.RawRequest(ctx, "api", "GET", "/redir", nil, nil, "")
	if err != nil || resRedir.StatusCode != http.StatusFound {
		t.Fatalf("RawRequest redirect expected 302 without following, got res=%+v err=%v", resRedir, err)
	}

	// 4. Negative tests: bad hosts, bad methods, path traversal, schemes, control chars.
	for _, badHost := range []string{"", "evil", "https://evil.example", "platform"} {
		if _, err := c.RawRequest(ctx, badHost, "GET", "/me", nil, nil, ""); err == nil {
			t.Fatalf("RawRequest accepted invalid host %q", badHost)
		}
	}
	for _, badMethod := range []string{"TRACE", "CONNECT", "OPTIONS", "GET\r\nX:1"} {
		if _, err := c.RawRequest(ctx, "api", badMethod, "/me", nil, nil, ""); err == nil {
			t.Fatalf("RawRequest accepted disallowed method %q", badMethod)
		}
	}
	for _, badPath := range []string{
		"",
		"me",
		"//evil.example/me",
		"https://evil.example/me",
		"/boards/../me",
		"/boards/./me",
		"/boards/%2e%2e/me",
		"/boards/%2fme",
		"/boards/%5cme",
		"/me#frag",
		"/me\r\nX-Evil: 1",
	} {
		if _, err := c.RawRequest(ctx, "api", "GET", badPath, nil, nil, ""); err == nil {
			t.Fatalf("RawRequest accepted forbidden path %q", badPath)
		}
	}

	if apiSawBar || barSawPlatform || anySawMaster {
		t.Fatalf("I2 isolation violated: apiSawBar=%t barSawPlatform=%t anySawMaster=%t", apiSawBar, barSawPlatform, anySawMaster)
	}
}
