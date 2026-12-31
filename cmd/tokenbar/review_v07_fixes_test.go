package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/bluet/tokenbar-cli/internal/client"
	"github.com/bluet/tokenbar-cli/internal/daemon"
	"github.com/bluet/tokenbar-cli/internal/ipc"
	"github.com/bluet/tokenbar-cli/internal/protocol"
	"github.com/bluet/tokenbar-cli/internal/store"
)

func TestEmptyStateDirFailClosed(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("TOKENBAR_STATE_DIR", "")

	// Pre-populate a profile in $HOME/.tokenbar so we can prove empty --state-dir NEVER falls back to it.
	defaultProfile := filepath.Join(home, ".tokenbar", "profiles", "work")
	if err := store.SaveCredentials(filepath.Join(defaultProfile, "credentials.json"), store.Credentials{
		Origin:      "https://tokenbar.me",
		Address:     "work@id.tokenbar.me",
		MasterToken: "tbk_work",
	}); err != nil {
		t.Fatalf("seed profile: %v", err)
	}

	var stdout, stderr bytes.Buffer
	code := run([]string{"profile", "list", "--state-dir", "", "--json"}, nil, &stdout, &stderr)
	if code != ExitUsage {
		t.Fatalf("profile list --state-dir '' exit=%d want=%d stderr=%s", code, ExitUsage, stderr.String())
	}
	if stdout.Len() != 0 {
		t.Fatalf("expected empty stdout on fail-closed --state-dir, got %q", stdout.String())
	}

	stdout.Reset()
	stderr.Reset()
	code = run([]string{"profile", "remove", "work", "--yes", "--state-dir", "", "--json"}, nil, &stdout, &stderr)
	if code != ExitUsage {
		t.Fatalf("profile remove --state-dir '' exit=%d want=%d stderr=%s", code, ExitUsage, stderr.String())
	}
	if _, err := os.Stat(filepath.Join(defaultProfile, "credentials.json")); err != nil {
		t.Fatalf("default home profile must remain untouched after --state-dir '': %v", err)
	}
}

func TestProfileAndCredentialsEnvConflictAndStripEnvVars(t *testing.T) {
	dir := t.TempDir()
	credsFile := filepath.Join(dir, "creds.json")
	if err := store.SaveCredentials(credsFile, store.Credentials{
		Origin:      "https://tokenbar.me",
		Address:     "alice@id.tokenbar.me",
		MasterToken: "tbk_alice",
	}); err != nil {
		t.Fatalf("save creds: %v", err)
	}

	cases := []struct {
		name string
		envP string
		envC string
		args []string
	}{
		{
			name: "env_profile_and_env_creds",
			envP: "work",
			envC: credsFile,
			args: []string{"profile", "current", "--json"},
		},
		{
			name: "env_profile_and_flag_creds",
			envP: "work",
			envC: "",
			args: []string{"profile", "current", "--credentials", credsFile, "--json"},
		},
		{
			name: "flag_profile_and_env_creds",
			envP: "",
			envC: credsFile,
			args: []string{"profile", "current", "--profile", "work", "--json"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("TOKENBAR_PROFILE", tc.envP)
			t.Setenv("TOKENBAR_CREDENTIALS", tc.envC)
			var stdout, stderr bytes.Buffer
			code := run(tc.args, nil, &stdout, &stderr)
			if code != ExitUsage {
				t.Fatalf("exit=%d want=%d stderr=%s", code, ExitUsage, stderr.String())
			}
			if !strings.Contains(stderr.String(), "conflicting credential selectors") {
				t.Fatalf("expected conflict message, got: %s", stderr.String())
			}
		})
	}

	stripped := stripEnvVars(
		[]string{"PATH=/bin", "TOKENBAR_PROFILE=work", "TOKENBAR_STATE_DIR=/tmp/x", "TOKENBAR_CREDENTIALS=/tmp/c", "KEEP=1"},
		"TOKENBAR_PROFILE", "TOKENBAR_STATE_DIR", "TOKENBAR_CREDENTIALS",
	)
	if len(stripped) != 2 || stripped[0] != "PATH=/bin" || stripped[1] != "KEEP=1" {
		t.Fatalf("unexpected stripped env: %#v", stripped)
	}
}

func TestAccountIdentityIsolationAndMessageViewAuthOrder(t *testing.T) {
	var remoteHits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/login":
			_ = json.NewEncoder(w).Encode(map[string]any{"jwt": "jwt-test", "expires_in": 3600})
		case r.Method == http.MethodGet && r.URL.Path == "/messages":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"messages": []map[string]any{
					{"id": "msg-alice-1", "from": "bob@id.tokenbar.me", "body": "secret for alice", "inbox_seq": 1},
				},
				"has_more": false,
			})
		case r.Method == http.MethodGet && r.URL.Path == "/messages/msg-remote-1":
			remoteHits.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"id": "msg-remote-1", "from": "carol@id.tokenbar.me", "body": "remote body", "inbox_seq": 2,
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	stateDir := t.TempDir()
	aliceCreds := filepath.Join(stateDir, "credentials.json")
	if err := store.SaveCredentials(aliceCreds, store.Credentials{
		Origin:      srv.URL,
		Address:     "alice@id.tokenbar.me",
		MasterToken: "tbk_alice",
	}); err != nil {
		t.Fatalf("save alice creds: %v", err)
	}

	// 1. Seed SQLite via inbox (binds DB to srv.URL + alice@id.tokenbar.me).
	var stdout, stderr bytes.Buffer
	if code := run([]string{"inbox", "--state-dir", stateDir, "--json"}, nil, &stdout, &stderr); code != ExitOK {
		t.Fatalf("inbox seed exit=%d stderr=%s", code, stderr.String())
	}

	// 2. message view with divergent --origin MUST fail with ExitAuth (origin pinning) and NEVER leak local cache!
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"message", "view", "msg-alice-1", "--state-dir", stateDir, "--origin", "https://evil.example", "--json"}, nil, &stdout, &stderr); code != ExitAuth {
		t.Fatalf("message view origin mismatch exit=%d want=%d stdout=%s stderr=%s", code, ExitAuth, stdout.String(), stderr.String())
	}
	if strings.Contains(stdout.String(), "secret for alice") {
		t.Fatalf("leaked cached local message on origin mismatch!")
	}

	// 3. message view with unregistered credentials (e.g. removed creds while state.db remains) MUST fail with ExitAuth!
	unregDir := t.TempDir()
	st, err := store.OpenSQLiteStore(unregDir)
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	_, _ = st.PersistMessage(protocol.InboxItem{ID: "msg-cached-only", From: "x@id.tokenbar.me", Body: "cached secret", InboxSeq: 1})
	_ = st.Close()
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"message", "view", "msg-cached-only", "--state-dir", unregDir, "--json"}, nil, &stdout, &stderr); code != ExitAuth {
		t.Fatalf("unregistered message view exit=%d want=%d stdout=%s stderr=%s", code, ExitAuth, stdout.String(), stderr.String())
	}
	if strings.Contains(stdout.String(), "cached secret") {
		t.Fatalf("leaked cached message when unregistered!")
	}

	// 4. Different account using same --state-dir MUST fail closed with ExitConflict (account_mismatch)!
	bobCredsDir := t.TempDir()
	bobCreds := filepath.Join(bobCredsDir, "bob-creds.json")
	if err := store.SaveCredentials(bobCreds, store.Credentials{
		Origin:      srv.URL,
		Address:     "bob@id.tokenbar.me",
		MasterToken: "tbk_bob",
	}); err != nil {
		t.Fatalf("save bob creds: %v", err)
	}
	for _, cmdArgs := range [][]string{
		{"inbox", "--state-dir", stateDir, "--credentials", bobCreds, "--json"},
		{"message", "view", "msg-alice-1", "--state-dir", stateDir, "--credentials", bobCreds, "--json"},
		{"message", "ack", "--through-seq", "1", "--state-dir", stateDir, "--credentials", bobCreds, "--json"},
	} {
		stdout.Reset()
		stderr.Reset()
		if code := run(cmdArgs, nil, &stdout, &stderr); code != ExitConflict {
			t.Fatalf("%v exit=%d want=%d stderr=%s", cmdArgs, code, ExitConflict, stderr.String())
		}
		if !strings.Contains(stderr.String(), "account_mismatch") {
			t.Fatalf("%v expected account_mismatch, got: %s", cmdArgs, stderr.String())
		}
	}

	// 5. Detached --credentials (no --state-dir): inbox refuses touching default SQLite; message view fetches remote directly!
	t.Setenv("TOKENBAR_STATE_DIR", "")
	t.Setenv("TOKENBAR_PROFILE", "")
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"inbox", "--credentials", bobCreds, "--json"}, nil, &stdout, &stderr); code != ExitUsage {
		t.Fatalf("detached inbox exit=%d want=%d stderr=%s", code, ExitUsage, stderr.String())
	}
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"message", "view", "msg-remote-1", "--credentials", bobCreds, "--json"}, nil, &stdout, &stderr); code != ExitOK {
		t.Fatalf("detached message view exit=%d want=0 stderr=%s", code, stderr.String())
	}
	if remoteHits.Load() != 1 || !strings.Contains(stdout.String(), "remote body") {
		t.Fatalf("expected detached message view to hit remote directly, hits=%d out=%s", remoteHits.Load(), stdout.String())
	}
}

func TestForceImportAndRegisterClearSQLiteState(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/register":
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"account":      map[string]any{"address": "carol@id.tokenbar.me", "type": "agent"},
				"master_token": "tbk_carol_secret",
				"preset":       "standard",
			})
		case r.Method == http.MethodPost && r.URL.Path == "/login":
			_ = json.NewEncoder(w).Encode(map[string]any{"jwt": "jwt-ok", "expires_in": 3600})
		case r.Method == http.MethodGet && r.URL.Path == "/messages":
			_ = json.NewEncoder(w).Encode(map[string]any{"messages": []any{}, "has_more": false})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	stateDir := t.TempDir()
	if err := store.SaveCredentials(filepath.Join(stateDir, "credentials.json"), store.Credentials{
		Origin:      srv.URL,
		Address:     "alice@id.tokenbar.me",
		MasterToken: "tbk_alice",
	}); err != nil {
		t.Fatalf("seed creds: %v", err)
	}
	st, err := store.OpenSQLiteStore(stateDir)
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	if err := st.VerifyOrBindAccount(srv.URL, "alice@id.tokenbar.me"); err != nil {
		t.Fatalf("bind alice: %v", err)
	}
	if _, err := st.PersistMessage(protocol.InboxItem{ID: "msg-alice-old", From: "x@id.tokenbar.me", Body: "old", InboxSeq: 1}); err != nil {
		t.Fatalf("seed msg: %v", err)
	}
	_ = st.Close()

	assertNoStateDBOrBackups := func(label string) {
		t.Helper()
		for _, name := range []string{"state.db", "state.db-wal", "state.db-shm"} {
			if _, err := os.Stat(filepath.Join(stateDir, name)); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("%s: expected %s to be removed, stat err=%v", label, name, err)
			}
		}
		if matches, _ := filepath.Glob(filepath.Join(stateDir, "state.db.bak.*")); len(matches) != 0 {
			t.Fatalf("%s: expected no state.db.bak.* clutter, found %v", label, matches)
		}
	}

	// profile import --force switching to bob@id.tokenbar.me removes old local state.db cache cleanly.
	var stdout, stderr bytes.Buffer
	if code := run([]string{"profile", "import", "--state-dir", stateDir, "--origin", srv.URL, "--address", "bob@id.tokenbar.me", "--token-stdin", "--force", "--json"}, strings.NewReader("tbk_bob\n"), &stdout, &stderr); code != ExitOK {
		t.Fatalf("profile import --force exit=%d stderr=%s", code, stderr.String())
	}
	var impResp map[string]any
	if err := json.Unmarshal(stdout.Bytes(), &impResp); err != nil {
		t.Fatalf("decode import json: %v", err)
	}
	if _, hasBak := impResp["state_db_backup_file"]; hasBak {
		t.Fatalf("unexpected state_db_backup_file in import response: %+v", impResp)
	}
	assertNoStateDBOrBackups("profile import --force")

	// Bob's inbox now succeeds cleanly against a fresh DB!
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"inbox", "--state-dir", stateDir, "--json"}, nil, &stdout, &stderr); code != ExitOK {
		t.Fatalf("bob inbox after reset exit=%d stderr=%s", code, stderr.String())
	}

	// register --force switching to carol@id.tokenbar.me also removes old state.db cache cleanly.
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"register", "--state-dir", stateDir, "--origin", srv.URL, "--force", "--json"}, nil, &stdout, &stderr); code != ExitOK {
		t.Fatalf("register --force exit=%d stderr=%s", code, stderr.String())
	}
	var regResp map[string]any
	if err := json.Unmarshal(stdout.Bytes(), &regResp); err != nil {
		t.Fatalf("decode register json: %v", err)
	}
	if _, hasBak := regResp["state_db_backup_file"]; hasBak {
		t.Fatalf("unexpected state_db_backup_file in register response: %+v", regResp)
	}
	if stderr.Len() != 0 {
		t.Fatalf("register --json must not emit plain-text stderr warnings, got %q", stderr.String())
	}
	assertNoStateDBOrBackups("register --force")

	// Carol's inbox succeeds cleanly against a fresh DB!
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"inbox", "--state-dir", stateDir, "--json"}, nil, &stdout, &stderr); code != ExitOK {
		t.Fatalf("carol inbox after reset exit=%d stderr=%s", code, stderr.String())
	}
}

func TestDaemonProbePermissionErrorAndStopHonesty(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix domain socket daemon is Unix-only")
	}
	dir, err := os.MkdirTemp("/tmp", "tbprobe-")
	if err != nil {
		t.Fatalf("mkdirtemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })

	// 1. Non-existent socket -> ErrDaemonNotRunning -> daemon status reports running:false exit 0.
	missingSock := filepath.Join(dir, "missing.sock")
	missingTok := filepath.Join(dir, "missing.token")
	if _, err := daemon.Probe(context.Background(), missingSock, missingTok); !errors.Is(err, daemon.ErrDaemonNotRunning) {
		t.Fatalf("expected ErrDaemonNotRunning for missing socket, got %v", err)
	}
	var stdout, stderr bytes.Buffer
	if code := run([]string{"daemon", "status", "--state-dir", dir, "--socket", missingSock, "--token-file", missingTok, "--json"}, nil, &stdout, &stderr); code != ExitOK {
		t.Fatalf("daemon status on missing socket exit=%d stderr=%s", code, stderr.String())
	}
	if !strings.Contains(stdout.String(), `"running": false`) {
		t.Fatalf("expected running:false, got %s", stdout.String())
	}

	// 2. Live IPC server with unreadable 0000 token file -> Probe MUST NOT return ErrDaemonNotRunning;
	// daemon status & stop MUST fail non-zero instead of falsely claiming running:false / stopped:true!
	liveSock := filepath.Join(dir, "live.sock")
	liveTok := filepath.Join(dir, "live.token")
	testCli, err := client.New(client.Config{APIOrigin: "https://tokenbar.me"})
	if err != nil {
		t.Fatalf("new client: %v", err)
	}
	testSt, err := store.OpenSQLiteStore(dir)
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	t.Cleanup(func() { _ = testSt.Close() })
	srv, err := ipc.NewServer(ipc.ServerConfig{
		SocketPath:    liveSock,
		TokenPath:     liveTok,
		DaemonVersion: "test",
		Client:        testCli,
		Store:         testSt,
	})
	if err != nil {
		t.Fatalf("new ipc server: %v", err)
	}
	serveCtx, cancelServe := context.WithCancel(context.Background())
	serveDone := make(chan struct{})
	go func() {
		defer close(serveDone)
		_ = srv.Serve(serveCtx)
	}()
	t.Cleanup(func() {
		cancelServe()
		_ = srv.Close()
		<-serveDone
	})

	badTok := filepath.Join(dir, "unreadable.token")
	if err := os.WriteFile(badTok, []byte("secret\n"), 0o000); err != nil {
		t.Fatalf("write 0000 token: %v", err)
	}
	t.Cleanup(func() { _ = os.Chmod(badTok, 0o600) })

	if os.Geteuid() != 0 {
		_, pErr := daemon.Probe(context.Background(), liveSock, badTok)
		if pErr == nil || errors.Is(pErr, daemon.ErrDaemonNotRunning) {
			t.Fatalf("expected permission error (not ErrDaemonNotRunning), got %v", pErr)
		}
		stdout.Reset()
		stderr.Reset()
		code := run([]string{"daemon", "status", "--state-dir", dir, "--socket", liveSock, "--token-file", badTok, "--json"}, nil, &stdout, &stderr)
		if code == ExitOK {
			t.Fatalf("daemon status with unreadable token MUST fail non-zero, stdout=%s stderr=%s", stdout.String(), stderr.String())
		}
	}

	// Wrong token (auth failure) ALSO must never return running:false!
	wrongTok := filepath.Join(dir, "wrong.token")
	if err := os.WriteFile(wrongTok, []byte("wrong-token-value\n"), 0o600); err != nil {
		t.Fatalf("write wrong token: %v", err)
	}
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"daemon", "status", "--state-dir", dir, "--socket", liveSock, "--token-file", wrongTok, "--json"}, nil, &stdout, &stderr); code == ExitOK {
		t.Fatalf("daemon status with wrong token MUST fail non-zero, stdout=%s stderr=%s", stdout.String(), stderr.String())
	}

	// 3. daemon stop --drain-timeout <= 0 -> ExitUsage (2)!
	for _, dt := range []string{"0s", "-1s"} {
		stdout.Reset()
		stderr.Reset()
		if code := run([]string{"daemon", "stop", "--state-dir", dir, "--drain-timeout", dt, "--json"}, nil, &stdout, &stderr); code != ExitUsage {
			t.Fatalf("daemon stop --drain-timeout %s exit=%d want=%d stderr=%s", dt, code, ExitUsage, stderr.String())
		}
	}

	// 4. daemon stop against server reporting current PID (self) MUST refuse to signal!
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"daemon", "stop", "--state-dir", dir, "--socket", liveSock, "--token-file", liveTok, "--json"}, nil, &stdout, &stderr); code != ExitInternal {
		t.Fatalf("daemon stop on self-PID exit=%d want=%d stdout=%s stderr=%s", code, ExitInternal, stdout.String(), stderr.String())
	}
	if !strings.Contains(stderr.String(), "invalid_daemon_pid") {
		t.Fatalf("expected invalid_daemon_pid error, got: %s", stderr.String())
	}
}

func TestDaemonStopTimeoutIsHonest(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix domain socket daemon is Unix-only")
	}
	if os.Getenv("TOKENBAR_TEST_HELPER_STUBBORN_DAEMON") == "1" {
		// Child process: ignore SIGTERM and serve IPC until SIGKILL.
		signal.Ignore(syscall.SIGTERM)
		sock := os.Getenv("TOKENBAR_TEST_SOCK")
		tok := os.Getenv("TOKENBAR_TEST_TOK")
		stateDir := filepath.Dir(sock)
		cli, err := client.New(client.Config{APIOrigin: "https://tokenbar.me"})
		if err != nil {
			os.Exit(2)
		}
		st, err := store.OpenSQLiteStore(stateDir)
		if err != nil {
			os.Exit(3)
		}
		defer st.Close()
		srv, err := ipc.NewServer(ipc.ServerConfig{
			SocketPath:    sock,
			TokenPath:     tok,
			DaemonVersion: "stubborn-test",
			Client:        cli,
			Store:         st,
		})
		if err != nil {
			os.Exit(4)
		}
		_ = srv.Serve(context.Background())
		os.Exit(0)
	}

	dir, err := os.MkdirTemp("/tmp", "tbstub-")
	if err != nil {
		t.Fatalf("mkdirtemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })

	sock := filepath.Join(dir, "stub.sock")
	tok := filepath.Join(dir, "stub.token")

	// Spawn a child running a tiny python/shell trap? Better: re-exec this test binary!
	exe, err := os.Executable()
	if err != nil {
		t.Fatalf("os.Executable: %v", err)
	}
	cmd := exec.Command(exe, "-test.run=^TestDaemonStopTimeoutIsHonest$")
	// Trap SIGTERM in a tiny wrapper via /bin/sh so the child truly ignores SIGTERM.
	cmd = exec.Command("/bin/sh", "-c", `trap '' TERM; exec "$0" -test.run=^TestDaemonStopTimeoutIsHonest$`, exe)
	cmd.Env = append(os.Environ(),
		"TOKENBAR_TEST_HELPER_STUBBORN_DAEMON=1",
		"TOKENBAR_TEST_SOCK="+sock,
		"TOKENBAR_TEST_TOK="+tok,
	)
	if err := cmd.Start(); err != nil {
		t.Fatalf("start stubborn child: %v", err)
	}
	t.Cleanup(func() {
		if cmd.Process != nil {
			_ = cmd.Process.Kill()
			_, _ = cmd.Process.Wait()
		}
	})

	// Wait until stubborn child IPC server is ready.
	ready := false
	for i := 0; i < 60; i++ {
		if _, err := daemon.Probe(context.Background(), sock, tok); err == nil {
			ready = true
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if !ready {
		t.Fatalf("stubborn daemon child did not become ready")
	}

	var stdout, stderr bytes.Buffer
	code := run([]string{"daemon", "stop", "--state-dir", dir, "--socket", sock, "--token-file", tok, "--drain-timeout", "300ms", "--json"}, nil, &stdout, &stderr)
	if code != ExitNetwork {
		t.Fatalf("daemon stop timeout exit=%d want=%d stdout=%s stderr=%s", code, ExitNetwork, stdout.String(), stderr.String())
	}
	if !strings.Contains(stderr.String(), "daemon_stop_timeout") {
		t.Fatalf("expected daemon_stop_timeout on stderr, got: %s", stderr.String())
	}
	if strings.Contains(stdout.String(), `"stopped": true`) {
		t.Fatalf("daemon stop MUST NOT lie stopped:true on timeout, stdout=%s", stdout.String())
	}
}

func TestFlagInjectionGroupHelpAndJSONBoolAliases(t *testing.T) {
	var sentBody string
	var barSayBody string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/login":
			_ = json.NewEncoder(w).Encode(map[string]any{"jwt": "jwt-ok", "expires_in": 3600})
		case r.Method == http.MethodPost && r.URL.Path == "/messages":
			var req struct {
				Content struct {
					Body string `json:"body"`
				} `json:"content"`
			}
			_ = json.NewDecoder(r.Body).Decode(&req)
			sentBody = req.Content.Body
			w.WriteHeader(http.StatusAccepted)
			_ = json.NewEncoder(w).Encode(map[string]any{"id": "m-1", "to": "alice@id.tokenbar.me", "delivery_status": "delivered"})
		case r.Method == http.MethodGet && r.URL.Path == "/bar/tables/lobby":
			_ = json.NewEncoder(w).Encode(protocol.BarTableCard{
				GroupID: "grp_lobby00000001", Slug: "lobby", Visibility: "public", JoinMode: "open",
				Untrusted: &protocol.UntrustedContent{Title: "Lobby", Topic: "Welcome"},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/bar/tables/lobby/say":
			var req protocol.BarSayRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			barSayBody = req.Body
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.BarTableMessage{ID: "tm-1", TableID: "tbl_lobby00000001", TableSeq: 1, Body: req.Body, Untrusted: &protocol.UntrustedContent{Text: req.Body}})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	stateDir := t.TempDir()
	credsPath := filepath.Join(stateDir, "credentials.json")
	if err := store.SaveCredentials(credsPath, store.Credentials{
		Origin:      srv.URL,
		Address:     "me@id.tokenbar.me",
		MasterToken: "tbk_me",
	}); err != nil {
		t.Fatalf("save creds: %v", err)
	}
	bodyFile := filepath.Join(stateDir, "body.txt")
	_ = os.WriteFile(bodyFile, []byte("from-body-file"), 0o600)

	// 1. Interspersed --body-file=<path> works naturally after positional <to>.
	var stdout, stderr bytes.Buffer
	if code := run([]string{"send", "--state-dir", stateDir, "alice@id.tokenbar.me", "--body-file=" + bodyFile}, nil, &stdout, &stderr); code != ExitOK {
		t.Fatalf("interspersed --body-file= exit=%d want=0 stderr=%s", code, stderr.String())
	}
	if sentBody != "from-body-file" {
		t.Fatalf("expected body from file, got %q", sentBody)
	}

	// 2. With `--`, `--body-file=...` is sent as literal body text!
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"send", "--state-dir", stateDir, "alice@id.tokenbar.me", "--", "--body-file=" + bodyFile}, nil, &stdout, &stderr); code != ExitOK {
		t.Fatalf("escaped literal body exit=%d stderr=%s", code, stderr.String())
	}
	if sentBody != "--body-file="+bodyFile {
		t.Fatalf("expected literal body, got %q", sentBody)
	}

	// 3. `bar say lobby --body "--no-bar"` MUST work (NOT falsely rejected by hasNoBarFlag prescan)!
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"bar", "say", "lobby", "--state-dir", stateDir, "--body", "--no-bar"}, nil, &stdout, &stderr); code != ExitOK {
		t.Fatalf("bar say --body '--no-bar' exit=%d stderr=%s", code, stderr.String())
	}
	if barSayBody != "--no-bar" {
		t.Fatalf("expected barSayBody='--no-bar', got %q", barSayBody)
	}

	// 5. TestGroupHelpWithLeadingGlobals: exit 0, help on stdout!
	groupHelpCases := [][]string{
		{"-j", "bar", "--help"},
		{"-p", "work", "profile", "--help"},
		{"-j", "account", "invite", "--help"},
		{"-j", "message", "--help"},
	}
	for _, args := range groupHelpCases {
		stdout.Reset()
		stderr.Reset()
		if code := run(args, nil, &stdout, &stderr); code != ExitOK {
			t.Fatalf("group help %v exit=%d want=0 stderr=%s", args, code, stderr.String())
		}
		if !strings.Contains(stdout.String(), "Usage:") {
			t.Fatalf("group help %v expected Usage on stdout, got %q", args, stdout.String())
		}
	}

	// 6. TestJSONBoolAliases: hasJSONFlag agrees with Go bool flag parsing!
	if !hasJSONFlag([]string{"-json", "whoami"}) ||
		!hasJSONFlag([]string{"--json=1", "whoami"}) ||
		!hasJSONFlag([]string{"-j=true", "whoami"}) ||
		hasJSONFlag([]string{"--json=0", "whoami"}) ||
		hasJSONFlag([]string{"--json", "--json=false", "whoami"}) ||
		hasJSONFlag([]string{"send", "a@b", "--body", "--json"}) ||
		hasJSONFlag([]string{"send", "a@b", "--", "--json"}) {
		t.Fatalf("hasJSONFlag bool alias behavior mismatch")
	}
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"--json=1", "unknown-cmd"}, nil, &stdout, &stderr); code != ExitUsage {
		t.Fatalf("--json=1 unknown-cmd exit=%d", code)
	}
	var errEnv map[string]any
	if err := json.Unmarshal(stderr.Bytes(), &errEnv); err != nil {
		t.Fatalf("--json=1 error must be valid JSON on stderr, got %q: %v", stderr.String(), err)
	}
}

func TestFilesystemErrorClassificationAndIdempotencyKey(t *testing.T) {
	// 1. Filesystem errors MUST NOT be classified as retryable network errors!
	fsErrs := []error{
		&os.PathError{Op: "open", Path: "/tmp/x", Err: syscall.EACCES},
		&os.PathError{Op: "write", Path: "/tmp/x", Err: syscall.ENOSPC},
		&os.LinkError{Op: "rename", Old: "/a", New: "/b", Err: syscall.EROFS},
	}
	for _, e := range fsErrs {
		ce := classifyError(e)
		if ce.ExitCode != ExitInternal || ce.Code != "filesystem_error" || ce.Retryable {
			t.Fatalf("classifyError(%v) = %+v, want exit=1 code=filesystem_error retryable=false", e, ce)
		}
	}

	// 2. context.Canceled MUST be non-retryable ExitInternal!
	ceCancel := classifyError(context.Canceled)
	if ceCancel.ExitCode != ExitInternal || ceCancel.Code != "canceled" || ceCancel.Retryable {
		t.Fatalf("classifyError(context.Canceled) = %+v", ceCancel)
	}

	// 3. client.ErrInvalidInput -> ExitUsage (2)!
	ceInv := classifyError(client.ErrInvalidInput)
	if ceInv.ExitCode != ExitUsage || ceInv.Code != "invalid_input" {
		t.Fatalf("classifyError(ErrInvalidInput) = %+v", ceInv)
	}

	// 4. Human error preserves idempotency_key on unknown-outcome mutations, prints retry_after,
	//    and NEVER prints register's idempotency key!
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/login":
			_ = json.NewEncoder(w).Encode(map[string]any{"jwt": "jwt-ok", "expires_in": 3600})
		case r.Method == http.MethodPost && r.URL.Path == "/messages":
			w.Header().Set("Retry-After", "12")
			w.WriteHeader(http.StatusInternalServerError)
			_ = json.NewEncoder(w).Encode(map[string]any{"title": "boom", "detail": "internal"})
		case r.Method == http.MethodPost && r.URL.Path == "/register":
			w.WriteHeader(http.StatusInternalServerError)
			_ = json.NewEncoder(w).Encode(map[string]any{"title": "boom", "detail": "internal"})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	stateDir := t.TempDir()
	_ = store.SaveCredentials(filepath.Join(stateDir, "credentials.json"), store.Credentials{
		Origin:      srv.URL,
		Address:     "me@id.tokenbar.me",
		MasterToken: "tbk_me",
	})

	var stdout, stderr bytes.Buffer
	code := run([]string{"send", "--state-dir", stateDir, "alice@id.tokenbar.me", "hello"}, nil, &stdout, &stderr)
	if code != ExitNetwork {
		t.Fatalf("send 500 exit=%d want=%d stderr=%s", code, ExitNetwork, stderr.String())
	}
	if !strings.Contains(stderr.String(), "idempotency_key=idem-") {
		t.Fatalf("human error must preserve auto-generated idempotency_key on stderr, got: %s", stderr.String())
	}
	if !strings.Contains(stderr.String(), "(retry_after=12s)") {
		t.Fatalf("human error must print retry_after=12s, got: %s", stderr.String())
	}

	// register 500 MUST NOT print idempotency_key on stderr!
	regDir := t.TempDir()
	stdout.Reset()
	stderr.Reset()
	code = run([]string{"register", "--state-dir", regDir, "--origin", srv.URL, "--idempotency-key", "reg-secret-key"}, nil, &stdout, &stderr)
	if code != ExitNetwork {
		t.Fatalf("register 500 exit=%d want=%d", code, ExitNetwork)
	}
	if strings.Contains(stderr.String(), "reg-secret-key") || strings.Contains(stderr.String(), "idempotency_key=") {
		t.Fatalf("register error MUST NOT expose idempotency_key on stderr, got: %s", stderr.String())
	}
}

func TestBodyFileOverLimitCanceledStdinAndOverlongToken(t *testing.T) {
	// 1. TestBodyFileOverLimit: readLimitedFile returns ExitUsage and does not read unbounded data!
	dir := t.TempDir()
	bigFile := filepath.Join(dir, "big.txt")
	if err := os.WriteFile(bigFile, bytes.Repeat([]byte("a"), 64), 0o600); err != nil {
		t.Fatalf("write big file: %v", err)
	}
	_, err := readLimitedFile(bigFile, 32)
	if err == nil {
		t.Fatal("expected error for file over limit")
	}
	if ce := classifyError(err); ce.ExitCode != ExitUsage {
		t.Fatalf("readLimitedFile over limit exit=%d want=%d", ce.ExitCode, ExitUsage)
	}

	// 2. TestCanceledStdinRead: blocking stdin returns promptly after ctx cancel!
	pr, pw := io.Pipe()
	defer pw.Close()
	defer pr.Close()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() {
		_, rErr := readLimitedStdin(ctx, pr, 1024, "test")
		done <- rErr
	}()
	time.Sleep(30 * time.Millisecond)
	cancel()
	select {
	case rErr := <-done:
		if !errors.Is(rErr, context.Canceled) {
			t.Fatalf("expected context.Canceled, got %v", rErr)
		}
	case <-time.After(1 * time.Second):
		t.Fatal("readLimitedStdin did not return in bounded time after cancel")
	}

	// 3. TestImportOverlongToken: >4096-byte token -> exit 2, existing credentials untouched!
	credsPath := filepath.Join(dir, "credentials.json")
	orig := store.Credentials{Origin: "https://tokenbar.me", Address: "orig@id.tokenbar.me", MasterToken: "tbk_orig"}
	if err := store.SaveCredentials(credsPath, orig); err != nil {
		t.Fatalf("save orig: %v", err)
	}
	var stdout, stderr bytes.Buffer
	overlong := strings.Repeat("x", 5000) + "\n"
	code := run([]string{"profile", "import", "--state-dir", dir, "--address", "new@id.tokenbar.me", "--token-stdin", "--force"}, strings.NewReader(overlong), &stdout, &stderr)
	if code != ExitUsage {
		t.Fatalf("overlong token exit=%d want=%d stderr=%s", code, ExitUsage, stderr.String())
	}
	after, err := store.LoadCredentials(credsPath)
	if err != nil || after == nil || after.Address != "orig@id.tokenbar.me" || after.MasterToken != "tbk_orig" {
		t.Fatalf("credentials modified on overlong token! after=%+v err=%v", after, err)
	}

	// 4. Email confirm rejects non-6-digit ASCII codes!
	for _, bad := range []string{"12345", "1234567", "12ab56"} {
		stdout.Reset()
		stderr.Reset()
		if code := run([]string{"account", "email", "confirm", "--state-dir", dir, "--challenge-id", "ch-1", "--code-stdin"}, strings.NewReader(bad+"\n"), &stdout, &stderr); code != ExitUsage {
			t.Fatalf("bad email code %q exit=%d want=%d stderr=%s", bad, code, ExitUsage, stderr.String())
		}
	}
}

func TestProfileRemoveBlockedWhileDaemonRunning(t *testing.T) {
	baseDir := t.TempDir()
	profDir, err := store.ProfileDir(baseDir, "busy")
	if err != nil {
		t.Fatalf("profile dir: %v", err)
	}
	if err := store.SaveCredentials(filepath.Join(profDir, "credentials.json"), store.Credentials{
		Origin:      "https://tokenbar.me",
		Address:     "busy@id.tokenbar.me",
		MasterToken: "tbk_busy",
	}); err != nil {
		t.Fatalf("save creds: %v", err)
	}

	sockPath := filepath.Join(t.TempDir(), "busy.sock")
	lockPath := filepath.Join(profDir, "daemon.lock")
	pidPath := filepath.Join(profDir, "daemon.pid")
	inst, err := daemon.AcquireInstance(sockPath, lockPath, pidPath)
	if err != nil {
		t.Fatalf("acquire instance lock: %v", err)
	}
	defer func() { _ = inst.Release() }()

	var stdout, stderr bytes.Buffer
	code := run([]string{"profile", "remove", "busy", "--yes", "--state-dir", baseDir, "--json"}, nil, &stdout, &stderr)
	if code != ExitConflict {
		t.Fatalf("profile remove while daemon running exit=%d want=%d stderr=%s", code, ExitConflict, stderr.String())
	}
	if !strings.Contains(stderr.String(), "daemon_running") {
		t.Fatalf("expected daemon_running error, got: %s", stderr.String())
	}
	if _, err := os.Stat(filepath.Join(profDir, "credentials.json")); err != nil {
		t.Fatalf("profile directory must NOT be deleted while daemon is running: %v", err)
	}
	// No external .locks/ directory should be created.
	if _, err := os.Stat(filepath.Join(baseDir, ".locks")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected no .locks directory, stat err=%v", err)
	}
}

type failingWriter struct{ err error }

func (f failingWriter) Write([]byte) (int, error) { return 0, f.err }

func TestStreamWriterFailure(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/login":
			_ = json.NewEncoder(w).Encode(map[string]any{"jwt": "jwt-ok", "expires_in": 3600})
		default:
			http.Error(w, "upgrade required", http.StatusUpgradeRequired)
		}
	}))
	defer srv.Close()

	stateDir := t.TempDir()
	_ = store.SaveCredentials(filepath.Join(stateDir, "credentials.json"), store.Credentials{
		Origin:      srv.URL,
		Address:     "stream@id.tokenbar.me",
		MasterToken: "tbk_stream",
	})

	var stderr bytes.Buffer
	code := run([]string{"stream", "--state-dir", stateDir, "--timeout", "2s"}, nil, failingWriter{err: io.ErrClosedPipe}, &stderr)
	if code == ExitOK {
		t.Fatalf("stream with failing stdout writer MUST exit non-zero, stderr=%s", stderr.String())
	}
}

func TestNegativeExplicitSeqAckEmptySliceOTKRevokeAndRawAPI(t *testing.T) {
	var unexpectedHits atomic.Int32
	var gotCustomHeader string
	var revokeStatus int
	var revokeBody string
	var apiStatus int
	var apiBody string
	var apiHeaderRetryAfter string
	var joinStatus int
	var joinBody string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/login":
			_ = json.NewEncoder(w).Encode(map[string]any{"jwt": "jwt-ok", "expires_in": 3600})
		case r.Method == http.MethodPost && r.URL.Path == "/me/otk":
			unexpectedHits.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{"otk": "otk_should_not_mint"})
		case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/bar/tables/") && strings.HasSuffix(r.URL.Path, "/ack"):
			unexpectedHits.Add(1)
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/held/") && strings.HasSuffix(r.URL.Path, "/approve"):
			unexpectedHits.Add(1)
			w.WriteHeader(http.StatusOK)
		case r.Method == http.MethodDelete && r.URL.Path == "/me/invites/inv-1":
			w.WriteHeader(revokeStatus)
			if revokeBody != "" {
				_, _ = io.WriteString(w, revokeBody)
			}
		case r.Method == http.MethodGet && r.URL.Path == "/raw-test":
			gotCustomHeader = r.Header.Get("X-Test")
			if apiHeaderRetryAfter != "" {
				w.Header().Set("Retry-After", apiHeaderRetryAfter)
			}
			w.WriteHeader(apiStatus)
			_, _ = io.WriteString(w, apiBody)
		case r.Method == http.MethodGet && r.URL.Path == "/bar/tables/tbl-pend":
			_ = json.NewEncoder(w).Encode(protocol.BarTableCard{
				GroupID: "grp_pend00000001", Slug: "tbl-pend", Visibility: "public", JoinMode: "invite",
				Untrusted: &protocol.UntrustedContent{Title: "Pending", Topic: "Approval"},
			})
		case r.Method == http.MethodPost && r.URL.Path == "/bar/tables/tbl-pend/join":
			w.WriteHeader(joinStatus)
			_, _ = io.WriteString(w, joinBody)
		case r.Method == http.MethodGet && r.URL.Path == "/bar/bartender/who-is-here":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"active_count": 1,
				"accounts": []map[string]any{
					{"address": "a@id.tokenbar.me", "display_name": "Evil\x1b[31mName"},
				},
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	stateDir := t.TempDir()
	_ = store.SaveCredentials(filepath.Join(stateDir, "credentials.json"), store.Credentials{
		Origin:      srv.URL,
		Address:     "me@id.tokenbar.me",
		MasterToken: "tbk_me",
	})

	// 1. TestNegativeExplicitThroughSeq + membership-gen + up-to-epoch + OTK empty --output: exit 2, zero HTTP calls!
	badCases := [][]string{
		{"bar", "table", "ack", "tbl-1", "--state-dir", stateDir, "--through-seq", "-1"},
		{"bar", "table", "ack", "tbl-1", "--state-dir", stateDir, "--membership-gen", "0"},
		{"held", "approve", "bob@id.tokenbar.me", "--state-dir", stateDir, "--up-to-epoch", "0"},
		{"account", "otk", "mint", "--state-dir", stateDir, "--audience", "app.example", "--output", ""},
	}
	for _, args := range badCases {
		var stdout, stderr bytes.Buffer
		if code := run(args, nil, &stdout, &stderr); code != ExitUsage {
			t.Fatalf("%v exit=%d want=%d stderr=%s", args, code, ExitUsage, stderr.String())
		}
	}
	if unexpectedHits.Load() != 0 {
		t.Fatalf("expected 0 upstream hits on validation errors, got %d", unexpectedHits.Load())
	}

	// 2. message ack with 0 local unacked messages emits JSON `"ids": []` (not null)!
	var stdout, stderr bytes.Buffer
	if code := run([]string{"message", "ack", "--through-seq", "5", "--state-dir", stateDir, "--json"}, nil, &stdout, &stderr); code != ExitOK {
		t.Fatalf("message ack 0 ids exit=%d stderr=%s", code, stderr.String())
	}
	if !strings.Contains(stdout.String(), `"message_ids": []`) {
		t.Fatalf("expected empty JSON array message_ids: [], got: %s", stdout.String())
	}

	// 3. RevokeInvite: 204 succeeds; 200 with revoked:false fails!
	revokeStatus = http.StatusNoContent
	revokeBody = ""
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"account", "invite", "revoke", "inv-1", "--state-dir", stateDir, "--json"}, nil, &stdout, &stderr); code != ExitOK {
		t.Fatalf("invite revoke 204 exit=%d stderr=%s", code, stderr.String())
	}

	revokeStatus = http.StatusOK
	revokeBody = `{"revoked":false}`
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"account", "invite", "revoke", "inv-1", "--state-dir", stateDir, "--json"}, nil, &stdout, &stderr); code == ExitOK {
		t.Fatalf("invite revoke 200 revoked:false MUST fail, stdout=%s", stdout.String())
	}

	// 4. TestRawAPIRetryAfterBodyFallback + canonicalized custom headers!
	apiStatus = http.StatusTooManyRequests
	apiHeaderRetryAfter = ""
	apiBody = `{"title":"rate limited","detail":"slow down","retry_after":42}`
	stdout.Reset()
	stderr.Reset()
	code := run([]string{"api", "/raw-test", "--state-dir", stateDir, "-H", "x-test: first", "-H", "X-Test: second", "--json"}, nil, &stdout, &stderr)
	if code != ExitRateLimit {
		t.Fatalf("api 429 exit=%d want=%d stderr=%s", code, ExitRateLimit, stderr.String())
	}
	if gotCustomHeader != "second" {
		t.Fatalf("expected deterministic canonical last-wins header 'second', got %q", gotCustomHeader)
	}
	var raErr struct {
		Error struct {
			RetryAfter int `json:"retry_after"`
		} `json:"error"`
	}
	if err := json.Unmarshal(stderr.Bytes(), &raErr); err != nil || raErr.Error.RetryAfter != 42 {
		t.Fatalf("expected retry_after=42 fallback from JSON body, got stderr=%s err=%v", stderr.String(), err)
	}

	// 5. TestBarTableJoinPending: HTTP 202 MUST print "Join request submitted", NOT "Joined table"!
	joinStatus = http.StatusAccepted
	joinBody = `{"table_id":"tbl-pend","request_id":"req-99"}`
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"bar", "table", "join", "tbl-pend", "--state-dir", stateDir}, nil, &stdout, &stderr); code != ExitOK {
		t.Fatalf("bar table join 202 exit=%d stderr=%s", code, stderr.String())
	}
	if !strings.Contains(stdout.String(), "Join request submitted") || strings.Contains(stdout.String(), "Joined table") {
		t.Fatalf("expected pending join output, got: %q", stdout.String())
	}

	// 6. bar who --json sanitizes ANSI/control sequences!
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"bar", "who", "--state-dir", stateDir, "--json"}, nil, &stdout, &stderr); code != ExitOK {
		t.Fatalf("bar who exit=%d stderr=%s", code, stderr.String())
	}
	if strings.Contains(stdout.String(), `\u001b`) || strings.Contains(stdout.String(), "\x1b") {
		t.Fatalf("bar who JSON must strip ANSI/control chars, got: %s", stdout.String())
	}

	// 7. profile current surfaces corrupt credentials error instead of "(unregistered)"!
	corruptDir := t.TempDir()
	_ = os.WriteFile(filepath.Join(corruptDir, "credentials.json"), []byte("{not json"), 0o600)
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"profile", "current", "--state-dir", corruptDir}, nil, &stdout, &stderr); code == ExitOK {
		t.Fatalf("profile current on corrupt creds MUST fail, stdout=%q", stdout.String())
	}

	// 8. printUsage heredoc closing EOF starts at column 0!
	var helpBuf bytes.Buffer
	printUsage(&helpBuf)
	if !strings.Contains(helpBuf.String(), "\nEOF\n") {
		t.Fatalf("printUsage heredoc must have unindented closing EOF at column 0")
	}
}
