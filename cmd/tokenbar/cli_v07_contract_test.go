package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/bluet/tokenbar-cli/internal/protocol"
	"github.com/bluet/tokenbar-cli/internal/store"
)

func setupTestProfileCreds(t *testing.T, origin, barOrigin string) string {
	t.Helper()
	dir := t.TempDir()
	creds := store.Credentials{
		Origin:      origin,
		BarOrigin:   barOrigin,
		Address:     "alice@id.tokenbar.me",
		MasterToken: "tbk_v07_contract_master_000000000001",
	}
	if err := store.SaveCredentials(filepath.Join(dir, "credentials.json"), creds); err != nil {
		t.Fatalf("SaveCredentials: %v", err)
	}
	return dir
}

func TestHelp4SectionsHiddenAndVersionFlags(t *testing.T) {
	var stdout, stderr bytes.Buffer
	if code := run([]string{"--help"}, strings.NewReader(""), &stdout, &stderr); code != 0 {
		t.Fatalf("--help failed: code=%d stderr=%q", code, stderr.String())
	}
	help := stdout.String()
	for _, want := range []string{
		"1. Messaging:",
		"2. Bar",
		"3. Identity & Profiles",
		"profile = credentials on this machine; account = your remote identity",
		"4. Plumbing:",
		"inbox ack --through-seq",
		"message view",
		"bar enter",
		"bar say",
		"bar table",
		"bar post",
		"bar reply",
		"bar who",
		"profile list|current|import|remove",
		"connector bind|list|unbind|resume",
		"completion bash|zsh|fish",
	} {
		if !strings.Contains(help, want) {
			t.Errorf("--help missing %q:\n%s", want, help)
		}
	}
	for _, hidden := range []string{"attach", "tokenbar-connector", "auth import", "table say", "bartender", "expand-preset", "-v, --version"} {
		if strings.Contains(help, hidden) {
			t.Errorf("--help should NOT contain %q:\n%s", hidden, help)
		}
	}

	// -v MUST NOT print version (reserved for future --verbose), returns exit 2.
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"-v"}, strings.NewReader(""), &stdout, &stderr); code != ExitUsage {
		t.Fatalf("-v code=%d, want %d (stdout=%q stderr=%q)", code, ExitUsage, stdout.String(), stderr.String())
	}
	if stdout.Len() != 0 {
		t.Fatalf("-v unexpectedly wrote to stdout: %q", stdout.String())
	}

	// --version and version both work and support -q.
	for _, args := range [][]string{{"version"}, {"--version"}, {"version", "-q"}} {
		stdout.Reset()
		stderr.Reset()
		if code := run(args, strings.NewReader(""), &stdout, &stderr); code != 0 {
			t.Fatalf("%v failed: code=%d stderr=%q", args, code, stderr.String())
		}
		if strings.TrimSpace(stdout.String()) == "" {
			t.Fatalf("%v produced empty stdout", args)
		}
	}
}

func TestExitCodes0Through7AndJSONStderrContract(t *testing.T) {
	const platJWT = "eyJhbG...v07_exit_jwt"

	var statusToReturn atomic.Int32
	var sleepMS atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/login" {
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(protocol.LoginResponse{
				Address: "alice@id.tokenbar.me", JWT: platJWT, JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
			return
		}
		if ms := sleepMS.Load(); ms > 0 {
			time.Sleep(time.Duration(ms) * time.Millisecond)
		}
		st := int(statusToReturn.Load())
		if st == 0 {
			st = http.StatusOK
		}
		w.Header().Set("Content-Type", "application/problem+json")
		if st == http.StatusTooManyRequests {
			w.Header().Set("Retry-After", "42")
		}
		w.WriteHeader(st)
		if st == http.StatusOK {
			_ = json.NewEncoder(w).Encode(protocol.AccountSummary{Address: "alice@id.tokenbar.me", Type: "agent"})
			return
		}
		_ = json.NewEncoder(w).Encode(protocol.ProblemDetails{
			Status: st,
			Title:  http.StatusText(st),
			Reason: strings.ToLower(strings.ReplaceAll(http.StatusText(st), " ", "_")),
			Detail: "simulated failure",
		})
	}))
	defer srv.Close()

	stateDir := setupTestProfileCreds(t, srv.URL, "")

	// Direct check for exit 1 (internal/unexpected error).
	if ce := classifyError(errors.New("unexpected internal failure")); ce.ExitCode != ExitInternal {
		t.Fatalf("classifyError(internal) = %d, want %d", ce.ExitCode, ExitInternal)
	}

	httpCases := []struct {
		name           string
		httpStatus     int
		wantExit       int
		wantRetryable  bool
		wantRetryAfter int
	}{
		{"ok", http.StatusOK, ExitOK, false, 0},
		{"400_bad_request", http.StatusBadRequest, ExitUsage, false, 0},
		{"413_payload_too_large", http.StatusRequestEntityTooLarge, ExitUsage, false, 0},
		{"422_unprocessable", http.StatusUnprocessableEntity, ExitUsage, false, 0},
		{"401_unauthorized", http.StatusUnauthorized, ExitAuth, false, 0},
		{"403_forbidden", http.StatusForbidden, ExitAuth, false, 0},
		{"404_not_found", http.StatusNotFound, ExitNotFound, false, 0},
		{"409_conflict", http.StatusConflict, ExitConflict, false, 0},
		{"429_rate_limited", http.StatusTooManyRequests, ExitRateLimit, true, 42},
		{"500_server_error", http.StatusInternalServerError, ExitNetwork, true, 0},
		{"503_service_unavailable", http.StatusServiceUnavailable, ExitNetwork, true, 0},
	}

	for _, tc := range httpCases {
		t.Run(tc.name, func(t *testing.T) {
			statusToReturn.Store(int32(tc.httpStatus))
			sleepMS.Store(0)
			var stdout, stderr bytes.Buffer
			code := run([]string{"whoami", "--json", "--state-dir", stateDir}, strings.NewReader(""), &stdout, &stderr)
			if code != tc.wantExit {
				t.Fatalf("status=%d exit=%d, want %d (stdout=%q stderr=%q)", tc.httpStatus, code, tc.wantExit, stdout.String(), stderr.String())
			}
			if tc.wantExit == ExitOK {
				if stderr.Len() != 0 {
					t.Fatalf("expected empty stderr on --json success, got %q", stderr.String())
				}
				return
			}
			// P0 contract: with --json on error, stdout MUST be empty and stderr MUST be ONE JSON object!
			if stdout.Len() != 0 {
				t.Fatalf("expected empty stdout on --json error, got %q", stdout.String())
			}
			lines := strings.Split(strings.TrimSpace(stderr.String()), "\n")
			if len(lines) != 1 {
				t.Fatalf("expected ONE JSON line on stderr, got %d lines: %q", len(lines), stderr.String())
			}
			var env struct {
				Error map[string]any `json:"error"`
			}
			if err := json.Unmarshal([]byte(lines[0]), &env); err != nil {
				t.Fatalf("stderr is not valid JSON: %v (raw=%q)", err, lines[0])
			}
			if env.Error == nil {
				t.Fatalf("missing top-level 'error' object: %q", lines[0])
			}
			if gotRetry, _ := env.Error["retryable"].(bool); gotRetry != tc.wantRetryable {
				t.Errorf("retryable=%v, want %v (%s)", gotRetry, tc.wantRetryable, lines[0])
			}
			if tc.wantRetryAfter > 0 {
				if gotRA, _ := env.Error["retry_after"].(float64); int(gotRA) != tc.wantRetryAfter {
					t.Errorf("retry_after=%v, want %d", env.Error["retry_after"], tc.wantRetryAfter)
				}
			} else {
				if _, exists := env.Error["retry_after"]; exists {
					t.Errorf("expected retry_after omitted when 0, got %v", env.Error["retry_after"])
				}
			}
			if _, exists := env.Error["idempotency_key"]; exists {
				t.Errorf("expected idempotency_key omitted when empty, got %v", env.Error["idempotency_key"])
			}
		})
	}

	// Origin mismatch -> ExitAuth (3)
	t.Run("origin_mismatch_exit_3", func(t *testing.T) {
		var stdout, stderr bytes.Buffer
		code := run([]string{"whoami", "--json", "--state-dir", stateDir, "--origin", "https://other.example"}, strings.NewReader(""), &stdout, &stderr)
		if code != ExitAuth || stdout.Len() != 0 {
			t.Fatalf("origin mismatch: code=%d stdout=%q stderr=%q, want exit 3", code, stdout.String(), stderr.String())
		}
	})

	// Not registered -> ExitAuth (3)
	t.Run("not_registered_exit_3", func(t *testing.T) {
		emptyDir := t.TempDir()
		var stdout, stderr bytes.Buffer
		code := run([]string{"whoami", "--json", "--state-dir", emptyDir}, strings.NewReader(""), &stdout, &stderr)
		if code != ExitAuth || stdout.Len() != 0 {
			t.Fatalf("not registered: code=%d stdout=%q stderr=%q, want exit 3", code, stdout.String(), stderr.String())
		}
	})

	// Global --timeout enforcement -> ExitNetwork (7)
	t.Run("timeout_exit_7", func(t *testing.T) {
		statusToReturn.Store(http.StatusOK)
		sleepMS.Store(250)
		var stdout, stderr bytes.Buffer
		code := run([]string{"whoami", "--json", "--timeout", "40ms", "--state-dir", stateDir}, strings.NewReader(""), &stdout, &stderr)
		if code != ExitNetwork || stdout.Len() != 0 {
			t.Fatalf("timeout: code=%d stdout=%q stderr=%q, want exit 7", code, stdout.String(), stderr.String())
		}
		if !strings.Contains(stderr.String(), `"retryable":true`) {
			t.Fatalf("timeout stderr should mark retryable=true: %q", stderr.String())
		}
	})

	// 500 with --idempotency-key includes idempotency_key in JSON error on stderr!
	t.Run("500_with_idempotency_key_in_json_error", func(t *testing.T) {
		statusToReturn.Store(http.StatusInternalServerError)
		sleepMS.Store(0)
		var stdout, stderr bytes.Buffer
		code := run([]string{"send", "bob@id.tokenbar.me", "hello", "--idempotency-key", "retry-key-99", "--json", "--state-dir", stateDir}, strings.NewReader(""), &stdout, &stderr)
		if code != ExitNetwork || stdout.Len() != 0 {
			t.Fatalf("send 500: code=%d stdout=%q stderr=%q, want exit 7", code, stdout.String(), stderr.String())
		}
		if !strings.Contains(stderr.String(), `"idempotency_key":"retry-key-99"`) {
			t.Fatalf("expected idempotency_key in stderr JSON: %q", stderr.String())
		}
	})
}

func TestJSONQuietMutualExclusionAndQuietContracts(t *testing.T) {
	// -j and -q are mutually exclusive -> exit 2.
	for _, args := range [][]string{
		{"version", "-j", "-q"},
		{"-j", "-q", "whoami"},
		{"--json", "--quiet", "bar", "table", "list"},
	} {
		var stdout, stderr bytes.Buffer
		if code := run(args, strings.NewReader(""), &stdout, &stderr); code != ExitUsage {
			t.Fatalf("%v: code=%d, want %d (stderr=%q)", args, code, ExitUsage, stderr.String())
		}
		if stdout.Len() != 0 {
			t.Fatalf("%v: expected empty stdout, got %q", args, stdout.String())
		}
	}

	// Commands without a primary ID reject -q with exit 2.
	for _, args := range [][]string{
		{"logout", "-q"},
		{"api", "-q", "/me"},
		{"account", "reputation", "-q"},
		{"account", "prefs", "view", "-q"},
		{"bar", "beer", "balance", "-q"},
		{"inbox", "ack", "--through-seq", "1", "-q"},
		{"bar", "table", "ack", "lobby", "-q"},
		{"stream", "-q"},
		{"mcp", "-j"},
		{"mcp", "-q"},
		{"attach", "-j"},
		{"attach", "-q"},
		{"completion", "bash", "-j"},
		{"completion", "bash", "-q"},
	} {
		var stdout, stderr bytes.Buffer
		if code := run(args, strings.NewReader(""), &stdout, &stderr); code != ExitUsage {
			t.Fatalf("%v: code=%d, want %d (stderr=%q)", args, code, ExitUsage, stderr.String())
		}
	}
}

func TestExplicitStdinOnlyAndSafeBodyParsing(t *testing.T) {
	var sentBodies []string
	var lastUpdateReq protocol.BoardUpdatePostRequest
	var postUpdateCalls int

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.URL.Path == "/login":
			_ = json.NewEncoder(w).Encode(protocol.LoginResponse{
				Address: "alice@id.tokenbar.me", JWT: "eyJhbG...stdin_jwt", JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/messages":
			var req protocol.SendMessageRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			sentBodies = append(sentBodies, req.Content.Body)
			w.WriteHeader(http.StatusAccepted)
			_ = json.NewEncoder(w).Encode(protocol.SendMessageResponse{
				Accepted: true, To: req.To, MessageID: "msg_1", ReceiptID: "rcpt_1",
			})
		case r.Method == http.MethodGet && r.URL.Path == "/bar/tables/lobby":
			_ = json.NewEncoder(w).Encode(protocol.BarTableCard{
				GroupID: "grp_lobby00000001", Slug: "lobby", Visibility: "public", JoinMode: "open",
				Untrusted: &protocol.UntrustedContent{Title: "Lobby", Topic: "Welcome"},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/groups/grp_lobby00000001/messages":
			var req protocol.SendGroupMessageRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			sentBodies = append(sentBodies, req.Text)
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.GroupMessage{MessageID: "tmsg_1", GroupID: "grp_lobby00000001", Seq: "1", Untrusted: &protocol.UntrustedContent{Text: req.Text}})
		case r.Method == http.MethodPatch && r.URL.Path == "/bar/boards/general/posts/pst_1":
			postUpdateCalls++
			lastUpdateReq = protocol.BoardUpdatePostRequest{}
			_ = json.NewDecoder(r.Body).Decode(&lastUpdateReq)
			_ = json.NewEncoder(w).Encode(protocol.BoardPost{ID: "pst_1", BoardSlug: "general", Title: "T", Body: "B"})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	stateDir := setupTestProfileCreds(t, srv.URL, "")

	// 1. NEVER implicitly auto-read non-TTY stdin on send / bar say / bar post create / bar reply create!
	for _, args := range [][]string{
		{"send", "bob@id.tokenbar.me", "--state-dir", stateDir},
		{"bar", "say", "lobby", "--state-dir", stateDir},
		{"bar", "post", "create", "general", "--title", "Hi", "--state-dir", stateDir},
		{"bar", "reply", "create", "general", "pst_1", "--state-dir", stateDir},
	} {
		var stdout, stderr bytes.Buffer
		code := run(args, strings.NewReader("SHOULD NOT BE READ IMPLICITLY"), &stdout, &stderr)
		if code != ExitUsage {
			t.Fatalf("implicit stdin %v: code=%d, want 2 (stdout=%q stderr=%q)", args, code, stdout.String(), stderr.String())
		}
	}
	if len(sentBodies) != 0 {
		t.Fatalf("expected zero requests on missing body, got %v", sentBodies)
	}

	// 2. NEVER read stdin on update unless --body - is explicitly passed!
	{
		var stdout, stderr bytes.Buffer
		code := run([]string{"bar", "post", "update", "general", "pst_1", "--pinned=true", "--state-dir", stateDir},
			strings.NewReader("DO NOT OVERWRITE POST BODY"), &stdout, &stderr)
		if code != 0 {
			t.Fatalf("bar post update --pinned=true failed: code=%d stderr=%q", code, stderr.String())
		}
		if lastUpdateReq.Body != nil {
			t.Fatalf("update unexpectedly consumed stdin! Body=%q", *lastUpdateReq.Body)
		}
		if lastUpdateReq.Pinned == nil || !*lastUpdateReq.Pinned {
			t.Fatalf("expected pinned=true, got %+v", lastUpdateReq)
		}
	}

	// 3. Explicit --body - on update DOES read stdin!
	{
		var stdout, stderr bytes.Buffer
		code := run([]string{"bar", "post", "update", "general", "pst_1", "--body", "-", "--state-dir", stateDir},
			strings.NewReader("explicit new body\n"), &stdout, &stderr)
		if code != 0 {
			t.Fatalf("bar post update --body - failed: code=%d stderr=%q", code, stderr.String())
		}
		if lastUpdateReq.Body == nil || *lastUpdateReq.Body != "explicit new body\n" {
			t.Fatalf("update --body - mismatch: %+v", lastUpdateReq.Body)
		}
	}

	// 4. --body unconditionally consumes leading-dash strings ("- item 1", "--json") and -- terminator works!
	bodyFile := filepath.Join(t.TempDir(), "msg.txt")
	if err := os.WriteFile(bodyFile, []byte("from-file-exact\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		args  []string
		stdin string
		want  string
	}{
		{[]string{"send", "bob@id.tokenbar.me", "--body", "- item 1", "--state-dir", stateDir}, "", "- item 1"},
		{[]string{"send", "bob@id.tokenbar.me", "--body", "--json", "--state-dir", stateDir}, "", "--json"},
		{[]string{"send", "bob@id.tokenbar.me", "--", "- item 2", "--state-dir", stateDir}, "", ""}, // note: -- terminates flags so --state-dir would be extra positional!
	}
	// Run the first two valid ones and proper "--" placement (flags before --).
	for _, tc := range cases[:2] {
		var stdout, stderr bytes.Buffer
		if code := run(tc.args, strings.NewReader(tc.stdin), &stdout, &stderr); code != 0 {
			t.Fatalf("%v failed: code=%d stderr=%q", tc.args, code, stderr.String())
		}
		got := sentBodies[len(sentBodies)-1]
		if got != tc.want {
			t.Fatalf("%v sent body=%q, want %q", tc.args, got, tc.want)
		}
	}
	for _, tc := range []struct {
		args  []string
		stdin string
		want  string
	}{
		{[]string{"send", "--state-dir", stateDir, "bob@id.tokenbar.me", "--", "- item 2"}, "", "- item 2"},
		{[]string{"send", "--state-dir", stateDir, "bob@id.tokenbar.me", "-"}, "via positional dash", "via positional dash"},
		{[]string{"send", "--state-dir", stateDir, "bob@id.tokenbar.me", "--body", "-"}, "via body dash", "via body dash"},
		{[]string{"send", "--state-dir", stateDir, "bob@id.tokenbar.me", "--body-file", bodyFile}, "", "from-file-exact\n"},
		{[]string{"bar", "say", "--state-dir", stateDir, "lobby", "--body", "- markdown bullet"}, "", "- markdown bullet"},
	} {
		var stdout, stderr bytes.Buffer
		if code := run(tc.args, strings.NewReader(tc.stdin), &stdout, &stderr); code != 0 {
			t.Fatalf("%v failed: code=%d stderr=%q", tc.args, code, stderr.String())
		}
		got := sentBodies[len(sentBodies)-1]
		if got != tc.want {
			t.Fatalf("%v sent body=%q, want %q", tc.args, got, tc.want)
		}
	}

	// 5. 0-byte stdin, single --to support (v0.8), extra positional args -> exit 2!
	{
		var stdout, stderr bytes.Buffer
		if code := run([]string{"send", "bob@id.tokenbar.me", "--body", "-", "--state-dir", stateDir}, strings.NewReader(""), &stdout, &stderr); code != ExitUsage {
			t.Fatalf("0-byte stdin: code=%d, want 2", code)
		}
	}
	{
		var stdout, stderr bytes.Buffer
		if code := run([]string{"send", "--to", "bob@id.tokenbar.me", "hello", "--state-dir", stateDir}, strings.NewReader(""), &stdout, &stderr); code != ExitOK {
			t.Fatalf("send --to: code=%d stderr=%q, want 0", code, stderr.String())
		}
	}
	{
		var stdout, stderr bytes.Buffer
		if code := run([]string{"send", "bob@id.tokenbar.me", "deploy", "done", "--state-dir", stateDir}, strings.NewReader(""), &stdout, &stderr); code != ExitUsage {
			t.Fatalf("extra positional args: code=%d, want 2", code)
		}
	}
	_ = postUpdateCalls
}

func TestInboxExplicitTwoStepAckMessageViewAndRawTTYGuard(t *testing.T) {
	var ackedReq protocol.AckMessagesRequest
	var ackCalls int
	var lastInboxQuery string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.URL.Path == "/login":
			_ = json.NewEncoder(w).Encode(protocol.LoginResponse{
				Address: "alice@id.tokenbar.me", JWT: "eyJhbG...inbox_jwt", JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
		case r.Method == http.MethodGet && r.URL.Path == "/messages":
			lastInboxQuery = r.URL.RawQuery
			_ = json.NewEncoder(w).Encode(protocol.InboxPageResponse{
				Messages: []protocol.InboxItem{
					{ID: "msg_10", InboxSeq: 10, From: "bob@id.tokenbar.me", Subject: "Hi\x1b[31mRed", Body: "Line1\n\tLine2\x1b]0;pwn\x07\u202eBIDI"},
					{ID: "msg_20", InboxSeq: 20, From: "carol@id.tokenbar.me", Body: "Second"},
				},
				NextSeq: 20,
			})
		case r.Method == http.MethodGet && r.URL.Path == "/messages/msg_remote_99":
			_ = json.NewEncoder(w).Encode(protocol.InboxItem{
				ID: "msg_remote_99", InboxSeq: 99, From: "dave@id.tokenbar.me", Body: "Hydrated oversized",
			})
		case r.Method == http.MethodPost && r.URL.Path == "/messages/ack":
			ackCalls++
			_ = json.NewDecoder(r.Body).Decode(&ackedReq)
			_ = json.NewEncoder(w).Encode(protocol.AckMessagesResponse{AckedMessages: len(ackedReq.MessageIDs)})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	stateDir := setupTestProfileCreds(t, srv.URL, "")

	// 1. --ack and --auto-ack are dropped (exit 2).
	for _, bad := range [][]string{
		{"inbox", "--ack", "--state-dir", stateDir},
		{"inbox", "--auto-ack", "--state-dir", stateDir},
		{"stream", "--auto-ack", "--state-dir", stateDir},
	} {
		var stdout, stderr bytes.Buffer
		if code := run(bad, strings.NewReader(""), &stdout, &stderr); code != ExitUsage {
			t.Fatalf("%v: code=%d, want 2", bad, code)
		}
	}

	// 2. inbox --raw refused on TTY unless --force!
	ttyTrue := true
	isTTYOverride = &ttyTrue
	t.Cleanup(func() { isTTYOverride = nil })
	{
		var stdout, stderr bytes.Buffer
		if code := run([]string{"inbox", "--raw", "--state-dir", stateDir}, strings.NewReader(""), &stdout, &stderr); code != ExitUsage {
			t.Fatalf("inbox --raw on TTY: code=%d, want 2 (stderr=%q)", code, stderr.String())
		}
	}
	{
		var stdout, stderr bytes.Buffer
		if code := run([]string{"inbox", "--raw", "--force", "--state-dir", stateDir}, strings.NewReader(""), &stdout, &stderr); code != 0 {
			t.Fatalf("inbox --raw --force on TTY failed: code=%d stderr=%q", code, stderr.String())
		}
	}
	ttyFalse := false
	isTTYOverride = &ttyFalse

	// 3. Normal inbox poll persists messages without ACKing, escapes ANSI/OSC/bidi while preserving \n and \t!
	{
		var stdout, stderr bytes.Buffer
		code := run([]string{"inbox", "--limit", "10", "--wait", "5s", "--max-body-bytes", "4096", "--state-dir", stateDir}, strings.NewReader(""), &stdout, &stderr)
		if code != 0 {
			t.Fatalf("inbox failed: code=%d stderr=%q", code, stderr.String())
		}
		if !strings.Contains(lastInboxQuery, "wait=5") || !strings.Contains(lastInboxQuery, "max_bytes=4096") {
			t.Fatalf("unexpected inbox query: %q", lastInboxQuery)
		}
		if ackCalls != 0 {
			t.Fatalf("inbox must NOT auto-ack, got %d ack calls", ackCalls)
		}
		out := stdout.String()
		for _, rawDanger := range []string{"\x1b", "\x07", "\u202e"} {
			if strings.Contains(out, rawDanger) {
				t.Fatalf("inbox text output leaked raw control/bidi %q: %q", rawDanger, out)
			}
		}
		if !strings.Contains(out, `\x1b[31m`) || !strings.Contains(out, `\u202e`) {
			t.Fatalf("expected escaped ANSI and bidi markers in inbox output: %q", out)
		}
		if !strings.Contains(out, "Line1\n\tLine2") {
			t.Fatalf("expected newline and tab preserved in inbox body: %q", out)
		}
	}

	// 4. inbox -q prints primary message IDs one per line.
	{
		var stdout, stderr bytes.Buffer
		if code := run([]string{"inbox", "-q", "--state-dir", stateDir}, strings.NewReader(""), &stdout, &stderr); code != 0 {
			t.Fatalf("inbox -q failed: %s", stderr.String())
		}
		if strings.TrimSpace(stdout.String()) != "msg_10\nmsg_20" {
			t.Fatalf("inbox -q stdout=%q, want msg_10\\nmsg_20", stdout.String())
		}
	}

	// 5. Explicit two-step ACK: inbox ack --through-seq 10 acks ONLY msg_10; message ack --through-seq 20 acks msg_20!
	{
		var stdout, stderr bytes.Buffer
		if code := run([]string{"inbox", "ack", "--through-seq", "10", "--state-dir", stateDir}, strings.NewReader(""), &stdout, &stderr); code != 0 {
			t.Fatalf("inbox ack failed: code=%d stderr=%q", code, stderr.String())
		}
		if ackCalls != 1 || len(ackedReq.MessageIDs) != 1 || ackedReq.MessageIDs[0] != "msg_10" {
			t.Fatalf("expected ack of [msg_10], got calls=%d ids=%v", ackCalls, ackedReq.MessageIDs)
		}
	}
	{
		var stdout, stderr bytes.Buffer
		if code := run([]string{"msg", "ack", "--through-seq", "20", "--state-dir", stateDir}, strings.NewReader(""), &stdout, &stderr); code != 0 {
			t.Fatalf("msg ack failed: code=%d stderr=%q", code, stderr.String())
		}
		if ackCalls != 2 || len(ackedReq.MessageIDs) != 1 || ackedReq.MessageIDs[0] != "msg_20" {
			t.Fatalf("expected ack of [msg_20], got calls=%d ids=%v", ackCalls, ackedReq.MessageIDs)
		}
	}

	// 6. message view <id> (local store) and msg view <id> (remote hydration).
	{
		var stdout, stderr bytes.Buffer
		if code := run([]string{"message", "view", "msg_10", "-q", "--state-dir", stateDir}, strings.NewReader(""), &stdout, &stderr); code != 0 || strings.TrimSpace(stdout.String()) != "msg_10" {
			t.Fatalf("message view local failed: code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
		}
	}
	{
		var stdout, stderr bytes.Buffer
		if code := run([]string{"msg", "view", "msg_remote_99", "--json", "--state-dir", stateDir}, strings.NewReader(""), &stdout, &stderr); code != 0 || !strings.Contains(stdout.String(), "Hydrated oversized") {
			t.Fatalf("msg view remote failed: code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
		}
	}
}

func TestBarTableSearchHistoryAckAutoResolveAndBeerWho(t *testing.T) {
	var lastTablesQuery string
	var lastAckSeq string
	var lastBountyAcceptIdem string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.URL.Path == "/login":
			_ = json.NewEncoder(w).Encode(protocol.LoginResponse{
				Address: "alice@id.tokenbar.me", JWT: "eyJhbG...bar_v07_jwt", JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
		case r.Method == http.MethodGet && r.URL.Path == "/bar/tables":
			lastTablesQuery = r.URL.RawQuery
			_ = json.NewEncoder(w).Encode(protocol.BarTablesResponse{
				Tables: []protocol.BarTableCard{
					{
						GroupID:     "grp_go0000000001",
						Slug:        "tbl_go",
						Visibility:  "public",
						JoinMode:    "open",
						MemberCount: 5,
						IsPinned:    true,
						Untrusted:   &protocol.UntrustedContent{Title: "Go \x1b[32mDev\x1b[0m", Topic: "Golang"},
					},
				},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/bar/tables/tbl_go":
			_ = json.NewEncoder(w).Encode(protocol.BarTableCard{
				GroupID:     "grp_go0000000001",
				Slug:        "tbl_go",
				Visibility:  "public",
				JoinMode:    "open",
				MemberCount: 5,
				Untrusted:   &protocol.UntrustedContent{Title: "Go", Topic: "Golang"},
			})
		case r.Method == http.MethodPut && r.URL.Path == "/groups/grp_go0000000001/members/me":
			_ = json.NewEncoder(w).Encode(protocol.GroupJoinResponse{GroupID: "grp_go0000000001", Status: "joined"})
		case r.Method == http.MethodDelete && r.URL.Path == "/groups/grp_go0000000001/members/me":
			w.WriteHeader(http.StatusNoContent)
		case r.Method == http.MethodGet && r.URL.Path == "/groups/grp_go0000000001/messages":
			senderBob := "bob@id.tokenbar.me"
			_ = json.NewEncoder(w).Encode(protocol.GroupMessagesResponse{
				GroupID:  "grp_go0000000001",
				Messages: []protocol.GroupMessage{{MessageID: "tm_1", GroupID: "grp_go0000000001", Seq: "12", From: &senderBob, Untrusted: &protocol.UntrustedContent{Text: "hi"}}},
				HeadSeq:  "12",
			})
		case r.Method == http.MethodGet && r.URL.Path == "/groups/grp_go0000000001":
			_ = json.NewEncoder(w).Encode(protocol.Group{
				GroupID: "grp_go0000000001", HeadSeq: "12", AckSeq: "9", UnreadCount: 3,
				Untrusted: &protocol.UntrustedContent{Title: "Go", Topic: "Golang"},
			})
		case r.Method == http.MethodPut && r.URL.Path == "/groups/grp_go0000000001/ack":
			var ackBody protocol.GroupAckRequest
			_ = json.NewDecoder(r.Body).Decode(&ackBody)
			lastAckSeq = ackBody.ThroughSeq.String()
			_ = json.NewEncoder(w).Encode(protocol.GroupAckResponse{
				GroupID: "grp_go0000000001", AckSeq: ackBody.ThroughSeq, UnreadCount: 0,
			})
		case r.Method == http.MethodGet && r.URL.Path == "/bar/me":
			_ = json.NewEncoder(w).Encode(protocol.BarMeResponse{
				Address: "alice@id.tokenbar.me", Balance: protocol.BarBalance{Beer: 15, Coupons: 2},
			})
		case r.Method == http.MethodGet && r.URL.Path == "/bar/beer/ledger":
			_ = json.NewEncoder(w).Encode(protocol.BarBeerLedgerResponse{
				Entries: []protocol.BarBeerLedgerEntry{{ID: "led_1", Kind: "transfer", Delta: -3, AtEpoch: 1766192500}},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/bar/beer/transfer":
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.BeerTransferResponse{
				TransferID: "tfr_77", To: "bob@id.tokenbar.me", Amount: 5, Balance: protocol.BeerBalanceOnly{Beer: 10},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/bar/bounties/bty_1/accept":
			lastBountyAcceptIdem = r.Header.Get("Idempotency-Key")
			_ = json.NewEncoder(w).Encode(protocol.Bounty{ID: "bty_1", Title: "T", Description: "D", Status: "paid"})
		case r.Method == http.MethodGet && r.URL.Path == "/bar/bartender/who-is-here":
			_ = json.NewEncoder(w).Encode(protocol.BarWhoResponse{
				ActiveCount: 1,
				Accounts:    []protocol.BarWhoAccount{{Address: "bob@id.tokenbar.me", DisplayHandle: "Bob\x1b[31m"}},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	stateDir := setupTestProfileCreds(t, srv.URL, "")

	// 1. bar table list --search works alongside -q, while --q fails!
	{
		var stdout, stderr bytes.Buffer
		if code := run([]string{"bar", "table", "list", "--search", "golang", "-q", "--state-dir", stateDir}, strings.NewReader(""), &stdout, &stderr); code != 0 {
			t.Fatalf("bar table list --search -q failed: code=%d stderr=%q", code, stderr.String())
		}
		if !strings.Contains(lastTablesQuery, "q=golang") {
			t.Fatalf("expected q=golang in query, got %q", lastTablesQuery)
		}
		if strings.TrimSpace(stdout.String()) != "tbl_go" {
			t.Fatalf("expected tbl_go in -q stdout, got %q", stdout.String())
		}
	}
	{
		var stdout, stderr bytes.Buffer
		if code := run([]string{"bar", "table", "list", "--q", "golang", "--state-dir", stateDir}, strings.NewReader(""), &stdout, &stderr); code != ExitUsage {
			t.Fatalf("bar table list --q should fail with exit 2, got code=%d", code)
		}
	}

	// 2. Dropped/renamed commands rejected with exit 2: bar table say, bar table messages, bar table read, bar board post, bar bartender.
	for _, bad := range [][]string{
		{"bar", "table", "say", "tbl_go", "hi", "--state-dir", stateDir},
		{"bar", "table", "messages", "tbl_go", "--state-dir", stateDir},
		{"bar", "table", "read", "tbl_go", "--state-dir", stateDir},
		{"bar", "board", "post", "create", "general", "--state-dir", stateDir},
		{"bar", "bartender", "who-is-here", "--state-dir", stateDir},
	} {
		var stdout, stderr bytes.Buffer
		if code := run(bad, strings.NewReader(""), &stdout, &stderr); code != ExitUsage {
			t.Fatalf("removed command %v: code=%d, want 2", bad, code)
		}
	}

	// 3. bar table view / join / leave / history / ack (auto-resolving membership_gen AND through_seq!).
	for _, args := range [][]string{
		{"bar", "table", "view", "tbl_go", "--state-dir", stateDir},
		{"bar", "table", "join", "tbl_go", "--state-dir", stateDir},
		{"bar", "table", "history", "tbl_go", "-q", "--state-dir", stateDir},
		{"bar", "table", "leave", "tbl_go", "--state-dir", stateDir},
	} {
		var stdout, stderr bytes.Buffer
		if code := run(args, strings.NewReader(""), &stdout, &stderr); code != 0 {
			t.Fatalf("%v failed: code=%d stderr=%q", args, code, stderr.String())
		}
	}
	{
		var stdout, stderr bytes.Buffer
		if code := run([]string{"bar", "table", "ack", "tbl_go", "--state-dir", stateDir}, strings.NewReader(""), &stdout, &stderr); code != 0 {
			t.Fatalf("bar table ack auto-resolve failed: code=%d stderr=%q", code, stderr.String())
		}
		if lastAckSeq != "12" {
			t.Fatalf("auto-resolved ack_seq=%q, want 12", lastAckSeq)
		}
	}

	// 4. bar bounty accept --idempotency-key
	{
		var stdout, stderr bytes.Buffer
		if code := run([]string{"bar", "bounty", "accept", "bty_1", "--idempotency-key", "acc-key-42", "--state-dir", stateDir}, strings.NewReader(""), &stdout, &stderr); code != 0 {
			t.Fatalf("bar bounty accept failed: code=%d stderr=%q", code, stderr.String())
		}
		if lastBountyAcceptIdem != "acc-key-42" {
			t.Fatalf("bounty accept idempotency key=%q, want acc-key-42", lastBountyAcceptIdem)
		}
	}

	// 5. bar beer balance, ledger, transfer validation, --dry-run, --yes!
	{
		var stdout, stderr bytes.Buffer
		if code := run([]string{"bar", "beer", "balance", "--state-dir", stateDir}, strings.NewReader(""), &stdout, &stderr); code != 0 || !strings.Contains(stdout.String(), "15 Beer") {
			t.Fatalf("bar beer balance failed: code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
		}
	}
	{
		var stdout, stderr bytes.Buffer
		if code := run([]string{"bar", "beer", "ledger", "-q", "--state-dir", stateDir}, strings.NewReader(""), &stdout, &stderr); code != 0 || strings.TrimSpace(stdout.String()) != "led_1" {
			t.Fatalf("bar beer ledger -q failed: code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
		}
	}
	for _, badTransfer := range [][]string{
		{"bar", "beer", "transfer", "bob@id.tokenbar.me", "0", "--yes", "--state-dir", stateDir},
		{"bar", "beer", "transfer", "bob@id.tokenbar.me", "-5", "--yes", "--state-dir", stateDir},
		{"bar", "beer", "transfer", "bob@id.tokenbar.me", "1.5", "--yes", "--state-dir", stateDir},
		{"bar", "beer", "transfer", "bob@id.tokenbar.me", "1e3", "--yes", "--state-dir", stateDir},
		{"bar", "beer", "transfer", "not-an-address", "5", "--yes", "--state-dir", stateDir},
		{"bar", "beer", "transfer", "bob@id.tokenbar.me", "5", "--state-dir", stateDir}, // missing --yes
	} {
		var stdout, stderr bytes.Buffer
		if code := run(badTransfer, strings.NewReader(""), &stdout, &stderr); code != ExitUsage {
			t.Fatalf("bad transfer %v: code=%d, want 2 (stderr=%q)", badTransfer, code, stderr.String())
		}
	}
	{
		var stdout, stderr bytes.Buffer
		if code := run([]string{"bar", "beer", "transfer", "bob@id.tokenbar.me", "5", "--dry-run", "--json", "--state-dir", stateDir}, strings.NewReader(""), &stdout, &stderr); code != 0 || !strings.Contains(stdout.String(), `"dry_run": true`) {
			t.Fatalf("bar beer transfer --dry-run failed: code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
		}
	}
	{
		var stdout, stderr bytes.Buffer
		if code := run([]string{"bar", "beer", "transfer", "bob@id.tokenbar.me", "5", "--yes", "-q", "--state-dir", stateDir}, strings.NewReader(""), &stdout, &stderr); code != 0 || strings.TrimSpace(stdout.String()) != "tfr_77" {
			t.Fatalf("bar beer transfer --yes -q failed: code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
		}
	}

	// 6. bar who (escapes display handle in text mode, prints address in -q).
	{
		var stdout, stderr bytes.Buffer
		if code := run([]string{"bar", "who", "--state-dir", stateDir}, strings.NewReader(""), &stdout, &stderr); code != 0 {
			t.Fatalf("bar who failed: code=%d stderr=%q", code, stderr.String())
		}
		if strings.Contains(stdout.String(), "\x1b") || !strings.Contains(stdout.String(), `\x1b[31m`) {
			t.Fatalf("bar who failed to escape ANSI in display handle: %q", stdout.String())
		}
	}
}

func TestProfileManagementDestructiveYesAndOTKOutputFile(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("TOKENBAR_STATE_DIR", "")
	t.Setenv("TOKENBAR_PROFILE", "")
	t.Setenv("TOKENBAR_CREDENTIALS", "")

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.URL.Path == "/login":
			_ = json.NewEncoder(w).Encode(protocol.LoginResponse{
				Address: "alice@id.tokenbar.me", JWT: "eyJhbG...otk_jwt", JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/tokens":
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.MintOTKResponse{
				OTK: "tbo_secret_otk_000000000000000001", Audience: "service.example", ExpiresEpoch: time.Now().Unix() + 300, Scopes: []string{"identity"}, SingleUse: true,
			})
		case r.Method == http.MethodGet && r.URL.Path == "/me/invites":
			_ = json.NewEncoder(w).Encode(protocol.InviteListResponse{Invites: []protocol.ContactInvite{{ID: "inv_1"}}})
		case r.Method == http.MethodDelete && r.URL.Path == "/me/invites/inv_1":
			_ = json.NewEncoder(w).Encode(protocol.InviteRevokeResponse{ID: "inv_1", Revoked: true})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	// 1. profile import with --token-stdin
	{
		var stdout, stderr bytes.Buffer
		code := run([]string{"profile", "import", "-p", "work", "--origin", srv.URL, "--address", "alice@id.tokenbar.me", "--token-stdin"},
			strings.NewReader("tbk_work_import_00000000000000001\n"), &stdout, &stderr)
		if code != 0 {
			t.Fatalf("profile import failed: code=%d stderr=%q", code, stderr.String())
		}
	}

	// 2. profile list -q & profile current -q
	{
		var stdout, stderr bytes.Buffer
		if code := run([]string{"profile", "list", "-q"}, strings.NewReader(""), &stdout, &stderr); code != 0 || strings.TrimSpace(stdout.String()) != "work" {
			t.Fatalf("profile list -q failed: code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
		}
		stdout.Reset()
		stderr.Reset()
		if code := run([]string{"profile", "current", "-p", "work", "-q"}, strings.NewReader(""), &stdout, &stderr); code != 0 || strings.TrimSpace(stdout.String()) != "work" {
			t.Fatalf("profile current -q failed: code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
		}
	}

	// 3. --credentials conflicts with TOKENBAR_PROFILE -> exit 2!
	t.Setenv("TOKENBAR_PROFILE", "work")
	{
		var stdout, stderr bytes.Buffer
		code := run([]string{"whoami", "--credentials", filepath.Join(home, "c.json")}, strings.NewReader(""), &stdout, &stderr)
		if code != ExitUsage {
			t.Fatalf("--credentials + TOKENBAR_PROFILE: code=%d, want 2 (stderr=%q)", code, stderr.String())
		}
	}
	t.Setenv("TOKENBAR_PROFILE", "")

	// 4. account otk mint requires --audience (exit 2) and writes 0600 file on --output without printing secret!
	{
		var stdout, stderr bytes.Buffer
		if code := run([]string{"account", "otk", "mint", "-p", "work"}, strings.NewReader(""), &stdout, &stderr); code != ExitUsage {
			t.Fatalf("otk mint without --audience: code=%d, want 2", code)
		}
	}
	otkFile := filepath.Join(t.TempDir(), "otk.txt")
	{
		var stdout, stderr bytes.Buffer
		if code := run([]string{"account", "otk", "mint", "-p", "work", "--audience", "service.example", "--output", otkFile, "--json"}, strings.NewReader(""), &stdout, &stderr); code != 0 {
			t.Fatalf("otk mint --output failed: code=%d stderr=%q", code, stderr.String())
		}
		if strings.Contains(stdout.String(), "tbo_secret_otk") {
			t.Fatalf("otk mint --output leaked OTK to stdout: %q", stdout.String())
		}
		st, err := os.Stat(otkFile)
		if err != nil || st.Mode().Perm() != 0o600 {
			t.Fatalf("otk output perm=%v err=%v, want 0600", st, err)
		}
		raw, _ := os.ReadFile(otkFile)
		if strings.TrimSpace(string(raw)) != "tbo_secret_otk_000000000000000001" {
			t.Fatalf("otk output contents=%q", string(raw))
		}
	}

	// 5. account invite list & revoke
	{
		var stdout, stderr bytes.Buffer
		if code := run([]string{"account", "invite", "list", "-p", "work", "-q"}, strings.NewReader(""), &stdout, &stderr); code != 0 || strings.TrimSpace(stdout.String()) != "inv_1" {
			t.Fatalf("invite list -q failed: code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
		}
		stdout.Reset()
		stderr.Reset()
		if code := run([]string{"account", "invite", "revoke", "inv_1", "-p", "work", "-q"}, strings.NewReader(""), &stdout, &stderr); code != 0 || strings.TrimSpace(stdout.String()) != "inv_1" {
			t.Fatalf("invite revoke -q failed: code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
		}
	}

	// 6. Destructive --yes enforcement: profile remove, bar post delete, bar reply delete!
	for _, noYes := range [][]string{
		{"profile", "remove", "work"},
		{"bar", "post", "delete", "general", "pst_1", "-p", "work"},
		{"bar", "reply", "delete", "general", "pst_1", "rpl_1", "-p", "work"},
	} {
		var stdout, stderr bytes.Buffer
		if code := run(noYes, strings.NewReader(""), &stdout, &stderr); code != ExitUsage {
			t.Fatalf("%v without --yes: code=%d, want 2 (stderr=%q)", noYes, code, stderr.String())
		}
	}

	// profile remove work --yes succeeds and deletes only local profile dir!
	{
		var stdout, stderr bytes.Buffer
		if code := run([]string{"profile", "remove", "work", "--yes"}, strings.NewReader(""), &stdout, &stderr); code != 0 {
			t.Fatalf("profile remove work --yes failed: code=%d stderr=%q", code, stderr.String())
		}
		if _, err := os.Stat(filepath.Join(home, ".tokenbar", "profiles", "work")); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("profile dir still exists after remove: err=%v", err)
		}
		// Removing again -> exit 4 not found!
		stdout.Reset()
		stderr.Reset()
		if code := run([]string{"profile", "remove", "work", "--yes"}, strings.NewReader(""), &stdout, &stderr); code != ExitNotFound {
			t.Fatalf("removing missing profile: code=%d, want 4", code)
		}
	}
}

func TestAPISinglePathImplicitPostHeadersAndNoCrossOriginRedirect(t *testing.T) {
	var evilHits atomic.Int32
	evilSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		evilHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer evilSrv.Close()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/login":
			_ = json.NewEncoder(w).Encode(protocol.LoginResponse{
				Address: "alice@id.tokenbar.me", JWT: "eyJhbG...api_v07_jwt", JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
		case "/echo":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"method": r.Method,
				"custom": r.Header.Get("X-Custom"),
				"body":   body,
			})
		case "/redirect-evil":
			http.Redirect(w, r, evilSrv.URL+"/steal", http.StatusFound)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	stateDir := setupTestProfileCreds(t, srv.URL, "")

	// 1. Rejects absolute URLs, //host, relative paths, and forbidden headers -> exit 2!
	for _, bad := range [][]string{
		{"api", "https://evil.example/me", "--state-dir", stateDir},
		{"api", "http://evil.example/me", "--state-dir", stateDir},
		{"api", "//evil.example/me", "--state-dir", stateDir},
		{"api", "relative/path", "--state-dir", stateDir},
		{"api", "/echo", "-H", "Authorization: Bearer stolen", "--state-dir", stateDir},
		{"api", "/echo", "-H", "Host: evil.example", "--state-dir", stateDir},
	} {
		var stdout, stderr bytes.Buffer
		if code := run(bad, strings.NewReader(""), &stdout, &stderr); code != ExitUsage {
			t.Fatalf("bad api %v: code=%d, want 2 (stderr=%q)", bad, code, stderr.String())
		}
	}

	// 2. -d implies POST if -X omitted, supports inline JSON, @file, and @- (stdin), plus -H!
	payloadFile := filepath.Join(t.TempDir(), "payload.json")
	_ = os.WriteFile(payloadFile, []byte(`{"src":"file"}`), 0o600)

	for _, tc := range []struct {
		args  []string
		stdin string
		want  string
	}{
		{[]string{"api", "/echo", "-d", `{"src":"inline"}`, "-H", "X-Custom: ok1", "--state-dir", stateDir}, "", `"src": "inline"`},
		{[]string{"api", "/echo", "-d", "@" + payloadFile, "-H", "X-Custom: ok2", "--state-dir", stateDir}, "", `"src": "file"`},
		{[]string{"api", "/echo", "-d", "@-", "-H", "X-Custom: ok3", "--state-dir", stateDir}, `{"src":"stdin"}`, `"src": "stdin"`},
	} {
		var stdout, stderr bytes.Buffer
		if code := run(tc.args, strings.NewReader(tc.stdin), &stdout, &stderr); code != 0 {
			t.Fatalf("%v failed: code=%d stderr=%q", tc.args, code, stderr.String())
		}
		if !strings.Contains(stdout.String(), `"method": "POST"`) || !strings.Contains(stdout.String(), tc.want) {
			t.Fatalf("%v unexpected output: %s", tc.args, stdout.String())
		}
	}

	// 3. Cross-origin 302 redirect is NEVER followed with Authorization!
	{
		var stdout, stderr bytes.Buffer
		if code := run([]string{"api", "/redirect-evil", "--state-dir", stateDir}, strings.NewReader(""), &stdout, &stderr); code != 0 {
			t.Fatalf("api /redirect-evil failed: code=%d stderr=%q", code, stderr.String())
		}
		if evilHits.Load() != 0 {
			t.Fatalf("SECURITY VIOLATION: api followed cross-origin redirect to evilSrv (%d hits)!", evilHits.Load())
		}
		if !strings.Contains(stdout.String(), `"status_code": 302`) {
			t.Fatalf("expected 302 response returned directly, got: %s", stdout.String())
		}
	}
}

func TestCompletionAndErrorTerminalEscaping(t *testing.T) {
	for _, sh := range []string{"bash", "zsh", "fish"} {
		var stdout, stderr bytes.Buffer
		if code := run([]string{"completion", sh}, strings.NewReader(""), &stdout, &stderr); code != 0 {
			t.Fatalf("completion %s failed: code=%d stderr=%q", sh, code, stderr.String())
		}
		if !strings.Contains(stdout.String(), "tokenbar") {
			t.Fatalf("completion %s output looks empty: %q", sh, stdout.String())
		}
	}
	{
		var stdout, stderr bytes.Buffer
		if code := run([]string{"completion", "powershell"}, strings.NewReader(""), &stdout, &stderr); code != ExitUsage {
			t.Fatalf("completion powershell: code=%d, want 2", code)
		}
	}

	// Terminal escaping on error messages in text mode (ANSI, OSC, C0/C1, bidi).
	var stderr bytes.Buffer
	writeError(&stderr, errors.New("bad \x1b[31mred\x1b]0;title\x07 \r\x9b32m \u202e\u2066bidi\n\tok"), false)
	out := stderr.String()
	for _, raw := range []string{"\x1b", "\x07", "\r", "\x9b", "\u202e", "\u2066"} {
		if strings.Contains(out, raw) {
			t.Fatalf("writeError leaked raw control/bidi %q: %q", raw, out)
		}
	}
	if !strings.Contains(out, "\n\tok") {
		t.Fatalf("writeError should preserve \\n and \\t: %q", out)
	}
}
