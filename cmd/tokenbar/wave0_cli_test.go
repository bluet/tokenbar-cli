package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/bluet/tokenbar-cli/internal/client"
	"github.com/bluet/tokenbar-cli/internal/ipc"
	"github.com/bluet/tokenbar-cli/internal/protocol"
	"github.com/bluet/tokenbar-cli/internal/store"
)

func TestCLIMultiProfileAndDefaultBaseDir(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("TOKENBAR_STATE_DIR", "")
	t.Setenv("TOKENBAR_PROFILE", "")
	t.Setenv("TOKENBAR_CREDENTIALS", "")

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/login":
			var req protocol.LoginRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			_ = json.NewEncoder(w).Encode(protocol.LoginResponse{
				Address:         req.Address,
				JWT:             "eyJhbGciOiJFZERTQSJ9." + strings.ReplaceAll(req.Address, "@", "_") + ".sig",
				JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
		case "/me":
			auth := r.Header.Get("Authorization")
			addr := "unknown@id.tokenbar.me"
			if strings.Contains(auth, "default-bot") {
				addr = "default-bot@id.tokenbar.me"
			} else if strings.Contains(auth, "work-bot") {
				addr = "work-bot@id.tokenbar.me"
			}
			_ = json.NewEncoder(w).Encode(protocol.AccountSummary{Address: addr, Type: "agent"})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	// 1. Import into default profile (no --profile) and work profile (--profile work).
	var stdout, stderr bytes.Buffer
	code := run([]string{"auth", "import", "--origin", srv.URL, "--address", "default-bot@id.tokenbar.me", "--master-token-stdin"},
		strings.NewReader("tbk_default_secret_00000000000001\n"), &stdout, &stderr)
	if code != 0 {
		t.Fatalf("auth import default failed: code=%d stderr=%s", code, stderr.String())
	}
	if strings.Contains(stdout.String(), "tbk_default_secret") {
		t.Fatalf("auth import leaked token to stdout: %s", stdout.String())
	}

	stdout.Reset()
	stderr.Reset()
	code = run([]string{"--profile", "work", "auth", "import", "--origin", srv.URL, "--address", "work-bot@id.tokenbar.me", "--master-token-stdin"},
		strings.NewReader("tbk_work_secret_0000000000000002\n"), &stdout, &stderr)
	if code != 0 {
		t.Fatalf("auth import work failed: code=%d stderr=%s", code, stderr.String())
	}

	// Verify ~/.tokenbar/profiles/{default,work}/credentials.json layout & permissions.
	for _, p := range []string{"default", "work"} {
		dir := filepath.Join(home, ".tokenbar", "profiles", p)
		creds := filepath.Join(dir, "credentials.json")
		if st, err := os.Stat(dir); err != nil || (runtime.GOOS != "windows" && st.Mode().Perm() != 0o700) {
			t.Fatalf("profile %s dir perm=%o err=%v, want 0700", p, st.Mode().Perm(), err)
		}
		if st, err := os.Stat(creds); err != nil || (runtime.GOOS != "windows" && st.Mode().Perm() != 0o600) {
			t.Fatalf("profile %s creds perm=%o err=%v, want 0600", p, st.Mode().Perm(), err)
		}
	}

	// 2. Verify precedence: --profile > TOKENBAR_PROFILE > default.
	t.Setenv("TOKENBAR_PROFILE", "work")
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"whoami"}, strings.NewReader(""), &stdout, &stderr); code != 0 || !strings.Contains(stdout.String(), "work-bot@id.tokenbar.me") {
		t.Fatalf("TOKENBAR_PROFILE=work whoami failed: code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
	}

	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"whoami", "--profile", "default"}, strings.NewReader(""), &stdout, &stderr); code != 0 || !strings.Contains(stdout.String(), "default-bot@id.tokenbar.me") {
		t.Fatalf("--profile default override failed: code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
	}

	// 3. Reject traversal / invalid profile names.
	for _, bad := range []string{"../evil", "a/b", "Upper", "-bad", strings.Repeat("x", 33)} {
		stdout.Reset()
		stderr.Reset()
		if code := run([]string{"whoami", "--profile", bad}, strings.NewReader(""), &stdout, &stderr); code == 0 {
			t.Fatalf("expected invalid profile %q to fail, got stdout=%q", bad, stdout.String())
		}
	}
}

func TestCLIRegisterOverwriteGuardForceBackupAndDaemonReload(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix domain socket daemon reload is Unix-only")
	}
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("TOKENBAR_STATE_DIR", "")
	t.Setenv("TOKENBAR_PROFILE", "")
	t.Setenv("TOKENBAR_CREDENTIALS", "")

	var regCalls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/register":
			n := regCalls.Add(1)
			addr := "tb-first@id.tokenbar.me"
			tok := "tbk_first_master_0000000000000001"
			if n > 1 {
				addr = "tb-second@id.tokenbar.me"
				tok = "tbk_second_master_000000000000002"
			}
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.RegisterResponse{
				Account:         protocol.AccountSummary{Address: addr, Type: "agent"},
				Preset:          "standard",
				MasterToken:     tok,
				JWT:             "eyJhbGciOiJFZERTQSJ9.reg_jwt.sig",
				JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
		case "/login":
			var req protocol.LoginRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			_ = json.NewEncoder(w).Encode(protocol.LoginResponse{
				Address:         req.Address,
				JWT:             "eyJhbGciOiJFZERTQSJ9." + req.Address + ".sig",
				JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
		case "/me":
			auth := r.Header.Get("Authorization")
			addr := "tb-first@id.tokenbar.me"
			if strings.Contains(auth, "tb-second") {
				addr = "tb-second@id.tokenbar.me"
			} else if strings.Contains(auth, "tb-imported") {
				addr = "tb-imported@id.tokenbar.me"
			}
			_ = json.NewEncoder(w).Encode(protocol.AccountSummary{Address: addr, Type: "agent"})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	profileDir := filepath.Join(home, ".tokenbar", "profiles", "default")
	credsPath := filepath.Join(profileDir, "credentials.json")

	// Start a live daemon IPC server for the default profile (initially unregistered!).
	st, err := store.OpenSQLiteStore(profileDir)
	if err != nil {
		t.Fatalf("OpenSQLiteStore: %v", err)
	}
	defer st.Close()
	daemonCli, err := client.New(client.Config{APIOrigin: srv.URL})
	if err != nil {
		t.Fatalf("client.New: %v", err)
	}
	sockPath, err := store.ProfileSocketPath(profileDir)
	if err != nil {
		t.Fatalf("ProfileSocketPath: %v", err)
	}
	tokenPath := filepath.Join(profileDir, "daemon.token")
	var reloadHookCount atomic.Int32
	ipcSrv, err := ipc.NewServer(ipc.ServerConfig{
		SocketPath:      sockPath,
		TokenPath:       tokenPath,
		CredentialsPath: credsPath,
		Client:          daemonCli,
		Store:           st,
		OnReload: func(_ context.Context, _ *store.Credentials) error {
			reloadHookCount.Add(1)
			return nil
		},
	})
	if err != nil {
		t.Fatalf("ipc.NewServer: %v", err)
	}
	defer ipcSrv.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _ = ipcSrv.Serve(ctx) }()

	// 1. First `tokenbar register` succeeds and auto-notifies the running daemon via daemon.reload!
	var stdout, stderr bytes.Buffer
	if code := run([]string{"register", "--origin", srv.URL, "--json"}, strings.NewReader(""), &stdout, &stderr); code != 0 {
		t.Fatalf("first register failed: code=%d stderr=%s", code, stderr.String())
	}
	if !strings.Contains(stdout.String(), `"daemon_reloaded": true`) {
		t.Fatalf("expected daemon_reloaded=true after register, got: %s", stdout.String())
	}
	if daemonCli.Address() != "tb-first@id.tokenbar.me" || reloadHookCount.Load() != 1 {
		t.Fatalf("daemon did not reload after register: addr=%q hooks=%d", daemonCli.Address(), reloadHookCount.Load())
	}

	// 2. Second `tokenbar register` WITHOUT --force MUST fail fast (exit 5 conflict/overwrite guard) printing existing address!
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"register", "--origin", srv.URL}, strings.NewReader(""), &stdout, &stderr); code != ExitConflict {
		t.Fatalf("expected exit 5 on overwrite without --force, got code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
	}
	if !strings.Contains(stderr.String(), "tb-first@id.tokenbar.me") {
		t.Fatalf("expected overwrite error to print existing address, got: %s", stderr.String())
	}
	if regCalls.Load() != 1 {
		t.Fatalf("register without --force still contacted upstream! calls=%d", regCalls.Load())
	}

	// 3. `tokenbar register --force` backs up old creds to 0600 .bak.<ts>, saves new creds, and reloads daemon!
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"register", "--origin", srv.URL, "--force", "--json"}, strings.NewReader(""), &stdout, &stderr); code != 0 {
		t.Fatalf("register --force failed: code=%d stderr=%s", code, stderr.String())
	}
	if daemonCli.Address() != "tb-second@id.tokenbar.me" || reloadHookCount.Load() != 2 {
		t.Fatalf("daemon did not reload after register --force: addr=%q hooks=%d", daemonCli.Address(), reloadHookCount.Load())
	}
	baks, _ := filepath.Glob(credsPath + ".bak.*")
	if len(baks) != 1 {
		t.Fatalf("expected 1 backup file, got %v", baks)
	}
	if info, err := os.Stat(baks[0]); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("backup perm = %o (err=%v), want 0600", info.Mode().Perm(), err)
	}
	oldCreds, err := store.LoadCredentials(baks[0])
	if err != nil || oldCreds == nil || oldCreds.Address != "tb-first@id.tokenbar.me" {
		t.Fatalf("backup creds mismatch: (%+v, %v)", oldCreds, err)
	}

	// 4. `tokenbar auth import --force` updates credentials and triggers daemon.reload -> IPC account.whoami sees new identity!
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"auth", "import", "--origin", srv.URL, "--address", "tb-imported@id.tokenbar.me", "--master-token-stdin", "--force", "--json"},
		strings.NewReader("tbk_imported_secret_00000000000003\n"), &stdout, &stderr); code != 0 {
		t.Fatalf("auth import --force failed: code=%d stderr=%s", code, stderr.String())
	}
	if !strings.Contains(stdout.String(), `"daemon_reloaded": true`) {
		t.Fatalf("expected daemon_reloaded=true after auth import, got: %s", stdout.String())
	}
	if daemonCli.Address() != "tb-imported@id.tokenbar.me" || reloadHookCount.Load() != 3 {
		t.Fatalf("daemon did not reload after auth import: addr=%q hooks=%d", daemonCli.Address(), reloadHookCount.Load())
	}

	// Verify live IPC whoami returns the newly reloaded identity!
	ipcCli, err := ipc.Dial(ctx, sockPath, ipcSrv.CapabilityToken(), "test-verify")
	if err != nil {
		t.Fatalf("ipc.Dial: %v", err)
	}
	defer ipcCli.Close()
	var who protocol.AccountSummary
	if err := ipcCli.Call(ctx, "account.whoami", map[string]any{"bar": false}, &who); err != nil {
		t.Fatalf("ipc account.whoami: %v", err)
	}
	if who.Address != "tb-imported@id.tokenbar.me" {
		t.Fatalf("ipc account.whoami returned %q, want tb-imported@id.tokenbar.me", who.Address)
	}
}

func TestCLIAuthImportRefusesArgvSecrets(t *testing.T) {
	dir := t.TempDir()
	badInvocations := [][]string{
		{"auth", "import", "--state-dir", dir, "--address", "a@id.tokenbar.me", "--master-token", "tbk_argv_leak_0000000001"},
		{"auth", "import", "--state-dir", dir, "--address", "a@id.tokenbar.me", "--master-token=tbk_argv_leak_0000000001"},
		{"auth", "import", "--state-dir", dir, "--address", "a@id.tokenbar.me", "--token", "tbk_argv_leak_0000000001"},
		{"auth", "import", "--state-dir", dir, "--address", "a@id.tokenbar.me", "--master-token-stdin", "tbk_positional_leak_0001"},
		{"auth", "import", "--state-dir", dir, "--address", "a@id.tokenbar.me"}, // missing --master-token-stdin
	}
	for _, args := range badInvocations {
		var stdout, stderr bytes.Buffer
		if code := run(args, strings.NewReader("tbk_stdin_0000000000000001\n"), &stdout, &stderr); code == 0 {
			t.Fatalf("expected refusal for %v, got stdout=%q", args, stdout.String())
		}
		if _, err := os.Stat(filepath.Join(dir, "credentials.json")); err == nil {
			t.Fatalf("credentials.json should not be written for refused invocation %v", args)
		}
	}
}

func TestCLINoBarOptOut(t *testing.T) {
	dir := t.TempDir()
	_ = store.SaveCredentials(filepath.Join(dir, "credentials.json"), store.Credentials{
		Origin:      "https://tokenbar.me",
		Address:     "alice@id.tokenbar.me",
		MasterToken: "tbk_nobar_cli_000000000000000001",
	})

	blocked := [][]string{
		{"bar", "enter", "--state-dir", dir, "--no-bar"},
		{"--no-bar", "bar", "table", "list", "--state-dir", dir},
		{"whoami", "--bar", "--no-bar", "--state-dir", dir},
		{"api", "--host", "bar", "--no-bar", "--state-dir", dir, "/boards"},
		{"api", "--no-bar", "--state-dir", dir, "/bar/boards"},
		{"group", "promote", "grp_1", "--no-bar", "--state-dir", dir},
		{"group", "demote", "grp_1", "--no-bar", "--state-dir", dir},
	}
	for _, args := range blocked {
		var stdout, stderr bytes.Buffer
		code := run(args, strings.NewReader(""), &stdout, &stderr)
		if code == 0 || !strings.Contains(stderr.String(), "--no-bar") {
			t.Fatalf("expected --no-bar refusal for %v, got code=%d stderr=%q", args, code, stderr.String())
		}
	}
}

func TestCLIAutoMigrationConflictRefusesStartup(t *testing.T) {
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("TOKENBAR_STATE_DIR", "")
	t.Setenv("TOKENBAR_PROFILE", "")
	t.Setenv("TOKENBAR_CREDENTIALS", "")

	_ = store.SaveCredentials(filepath.Join(home, ".tokenbar-core", "credentials.json"), store.Credentials{
		Origin:      "https://tokenbar.me",
		Address:     "one@id.tokenbar.me",
		MasterToken: "tbk_one_000000000000000000000001",
	})
	_ = store.SaveCredentials(filepath.Join(home, ".tokenbar", "credentials.json"), store.Credentials{
		Origin:      "https://tokenbar.me",
		Address:     "two@id.tokenbar.me",
		MasterToken: "tbk_two_000000000000000000000002",
	})

	var stdout, stderr bytes.Buffer
	code := run([]string{"whoami"}, strings.NewReader(""), &stdout, &stderr)
	if code == 0 {
		t.Fatalf("expected startup refusal on migration conflict, got stdout=%q", stdout.String())
	}
	for _, want := range []string{"one@id.tokenbar.me", "two@id.tokenbar.me", "--profile"} {
		if !strings.Contains(stderr.String(), want) {
			t.Errorf("CLI conflict stderr missing %q:\n%s", want, stderr.String())
		}
	}

	// Recovery commands MUST NOT deadlock on MigrationConflictError!
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/register":
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.RegisterResponse{
				Account:         protocol.AccountSummary{Address: "three@id.tokenbar.me", Type: "agent"},
				Preset:          "standard",
				MasterToken:     "tbk_three_0000000000000000000003",
				JWT:             "eyJhbG...three.sig",
				JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
		case "/login":
			var req protocol.LoginRequest
			_ = json.NewDecoder(r.Body).Decode(&req)
			_ = json.NewEncoder(w).Encode(protocol.LoginResponse{
				Address: req.Address, JWT: "eyJhbG...rec." + req.Address, JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
		case "/me":
			auth := r.Header.Get("Authorization")
			addr := "one@id.tokenbar.me"
			if strings.Contains(auth, "two@") {
				addr = "two@id.tokenbar.me"
			}
			_ = json.NewEncoder(w).Encode(protocol.AccountSummary{Address: addr, Type: "agent"})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	// 1. Recovery import into secondary profile succeeds while default conflict still exists.
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"auth", "import", "--profile", "secondary", "--origin", srv.URL, "--address", "two@id.tokenbar.me", "--master-token-stdin"},
		strings.NewReader("tbk_two_000000000000000000000002\n"), &stdout, &stderr); code != 0 {
		t.Fatalf("recovery auth import --profile secondary deadlocked: code=%d stderr=%s", code, stderr.String())
	}

	// 2. Non-default profile read command (`whoami --profile secondary`) skips AutoMigrate and succeeds!
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"whoami", "--profile", "secondary"}, strings.NewReader(""), &stdout, &stderr); code != 0 || !strings.Contains(stdout.String(), "two@id.tokenbar.me") {
		t.Fatalf("whoami --profile secondary failed during default conflict: code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
	}

	// 3. `register` on another profile also skips AutoMigrate and succeeds!
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"register", "--profile", "tertiary", "--origin", srv.URL}, strings.NewReader(""), &stdout, &stderr); code != 0 {
		t.Fatalf("register --profile tertiary deadlocked during conflict: code=%d stderr=%s", code, stderr.String())
	}

	// 4. Recovery import into `default` profile succeeds and resolves the conflict for future default commands!
	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"auth", "import", "--profile", "default", "--origin", srv.URL, "--address", "one@id.tokenbar.me", "--master-token-stdin"},
		strings.NewReader("tbk_one_000000000000000000000001\n"), &stdout, &stderr); code != 0 {
		t.Fatalf("recovery auth import --profile default deadlocked: code=%d stderr=%s", code, stderr.String())
	}

	stdout.Reset()
	stderr.Reset()
	if code := run([]string{"whoami"}, strings.NewReader(""), &stdout, &stderr); code != 0 || !strings.Contains(stdout.String(), "one@id.tokenbar.me") {
		t.Fatalf("post-recovery default whoami failed: code=%d stdout=%q stderr=%q", code, stdout.String(), stderr.String())
	}
}

func TestCLIRegisterFlockSerializationBackupBeforeRegisterAndRecoveryFile(t *testing.T) {
	// 1. Concurrent `register` without --force MUST serialize via per-profile credentials.lock:
	// exactly 1 succeeds, 1 refuses overwrite, and POST /register is called ONLY ONCE!
	t.Run("concurrent_register_serialized_no_clobber", func(t *testing.T) {
		stateDir := t.TempDir()
		var regCalls atomic.Int32
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/register" {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			regCalls.Add(1)
			time.Sleep(80 * time.Millisecond)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.RegisterResponse{
				Account:         protocol.AccountSummary{Address: "tb-winner@id.tokenbar.me", Type: "agent"},
				Preset:          "standard",
				MasterToken:     "tbk_winner_0000000000000000000001",
				JWT:             "eyJhbG...win.sig",
				JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
		}))
		defer srv.Close()

		var wg sync.WaitGroup
		codes := make([]int, 2)
		stderrs := make([]string, 2)
		for i := 0; i < 2; i++ {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				var out, errBuf bytes.Buffer
				codes[idx] = run([]string{"register", "--state-dir", stateDir, "--origin", srv.URL}, strings.NewReader(""), &out, &errBuf)
				stderrs[idx] = errBuf.String()
			}(i)
		}
		wg.Wait()

		successes := 0
		failures := 0
		for i := 0; i < 2; i++ {
			if codes[i] == 0 {
				successes++
			} else {
				failures++
				if !strings.Contains(stderrs[i], "already registered") {
					t.Errorf("loser[%d] stderr missing overwrite refusal: %s", i, stderrs[i])
				}
			}
		}
		if successes != 1 || failures != 1 {
			t.Fatalf("expected 1 success & 1 refusal, got codes=%v stderrs=%v", codes, stderrs)
		}
		if regCalls.Load() != 1 {
			t.Fatalf("expected exactly 1 upstream POST /register call under flock, got %d", regCalls.Load())
		}
	})

	// 2. `register --force` creates 0600 backup BEFORE hitting remote POST /register.
	t.Run("backup_created_before_remote_register", func(t *testing.T) {
		stateDir := t.TempDir()
		credsPath := filepath.Join(stateDir, "credentials.json")
		if err := store.SaveCredentials(credsPath, store.Credentials{
			Origin:      "https://tokenbar.me",
			Address:     "tb-old@id.tokenbar.me",
			MasterToken: "tbk_old_before_reg_000000000000001",
		}); err != nil {
			t.Fatalf("SaveCredentials: %v", err)
		}

		var sawBackupDuringRegister atomic.Bool
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/register" {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			baks, _ := filepath.Glob(credsPath + ".bak.*")
			if len(baks) == 1 {
				sawBackupDuringRegister.Store(true)
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.RegisterResponse{
				Account:         protocol.AccountSummary{Address: "tb-new@id.tokenbar.me", Type: "agent"},
				Preset:          "standard",
				MasterToken:     "tbk_new_after_reg_000000000000002",
				JWT:             "eyJhbG...new.sig",
				JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
		}))
		defer srv.Close()

		var stdout, stderr bytes.Buffer
		if code := run([]string{"register", "--state-dir", stateDir, "--origin", srv.URL, "--force"}, strings.NewReader(""), &stdout, &stderr); code != 0 {
			t.Fatalf("register --force failed: code=%d stderr=%s", code, stderr.String())
		}
		if !sawBackupDuringRegister.Load() {
			t.Fatal("backup file was NOT created before remote POST /register!")
		}
	})

	// 3. If SaveCredentials fails after remote POST /register succeeds, writes 0600 credentials.pending.<ts>.json
	// and reports its path without ever printing master_token!
	t.Run("save_failure_writes_0600_recovery_file_without_leaking_token", func(t *testing.T) {
		stateDir := t.TempDir()
		credsPath := filepath.Join(stateDir, "credentials.json")
		const secretMaster = "tbk_recovery_secret_must_not_print_01"

		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path != "/register" {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			// Sabotage credsPath mid-flight (after pre-register writability check passed) so SaveCredentials fails.
			_ = os.Mkdir(credsPath, 0o700)
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.RegisterResponse{
				Account:         protocol.AccountSummary{Address: "tb-recovered@id.tokenbar.me", Type: "agent"},
				Preset:          "standard",
				MasterToken:     secretMaster,
				JWT:             "eyJhbG...rec.sig",
				JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
		}))
		defer srv.Close()

		var stdout, stderr bytes.Buffer
		code := run([]string{"register", "--state-dir", stateDir, "--origin", srv.URL}, strings.NewReader(""), &stdout, &stderr)
		if code == 0 {
			t.Fatalf("expected non-zero exit on SaveCredentials failure, got stdout=%q", stdout.String())
		}
		if strings.Contains(stderr.String(), secretMaster) || strings.Contains(stdout.String(), secretMaster) {
			t.Fatalf("recovery error leaked master_token! stdout=%q stderr=%q", stdout.String(), stderr.String())
		}
		if !strings.Contains(stderr.String(), "credentials.pending.") {
			t.Fatalf("expected stderr to report recovery file path, got: %s", stderr.String())
		}
		pendingFiles, _ := filepath.Glob(filepath.Join(stateDir, "credentials.pending.*.json"))
		if len(pendingFiles) != 1 {
			t.Fatalf("expected 1 credentials.pending.*.json recovery file, got %v", pendingFiles)
		}
		if info, err := os.Stat(pendingFiles[0]); err != nil || (runtime.GOOS != "windows" && info.Mode().Perm() != 0o600) {
			t.Fatalf("recovery file perm = %o (err=%v), want 0600", info.Mode().Perm(), err)
		}
		recCreds, err := store.LoadCredentials(pendingFiles[0])
		if err != nil || recCreds == nil || recCreds.Address != "tb-recovered@id.tokenbar.me" || recCreds.MasterToken != secretMaster {
			t.Fatalf("recovery file contents mismatch: (%+v, %v)", recCreds, err)
		}
	})
}

func TestPeelLeadingGlobalFlagsPrecedenceTerminatorAndEnvConflicts(t *testing.T) {
	// 1. Trailing explicit flags win over leading global flags, and "--" terminator is never broken.
	cases := []struct {
		in       []string
		wantCmd  string
		wantRest []string
	}{
		{
			in:       []string{"--profile", "work", "whoami", "--profile", "personal"},
			wantCmd:  "whoami",
			wantRest: []string{"--profile", "work", "--profile", "personal"},
		},
		{
			in:       []string{"--json", "api", "--host", "api", "--", "/me"},
			wantCmd:  "api",
			wantRest: []string{"--json", "--host", "api", "--", "/me"},
		},
		{
			in:       []string{"--profile", "work", "profile", "import", "--profile", "personal", "--address", "a@id.tokenbar.me"},
			wantCmd:  "profile",
			wantRest: []string{"import", "--profile", "work", "--profile", "personal", "--address", "a@id.tokenbar.me"},
		},
		{
			in:       []string{"--profile", "work", "bar", "post", "view", "--profile", "personal", "general", "pst_1"},
			wantCmd:  "bar",
			wantRest: []string{"post", "view", "--profile", "work", "--profile", "personal", "general", "pst_1"},
		},
		{
			in:       []string{"--profile", "work", "bar", "say", "--", "-literal-table"},
			wantCmd:  "bar",
			wantRest: []string{"say", "--profile", "work", "--", "-literal-table"},
		},
	}
	for _, tc := range cases {
		cmd, rest, ok := peelLeadingGlobalFlags(tc.in)
		if !ok || cmd != tc.wantCmd || !reflect.DeepEqual(rest, tc.wantRest) {
			t.Errorf("peelLeadingGlobalFlags(%v) = (%q, %v, %v), want (%q, %v, true)",
				tc.in, cmd, rest, ok, tc.wantCmd, tc.wantRest)
		}
	}

	// 2. Non-empty TOKENBAR_PROFILE is treated as explicit even when --state-dir is passed!
	baseDir := t.TempDir()
	t.Setenv("TOKENBAR_PROFILE", "work")
	t.Setenv("TOKENBAR_CREDENTIALS", "")
	t.Setenv("TOKENBAR_STATE_DIR", "")
	var stdout, stderr bytes.Buffer
	if code := run([]string{"auth", "import", "--state-dir", baseDir, "--address", "work@id.tokenbar.me", "--master-token-stdin"},
		strings.NewReader("tbk_env_profile_state_dir_00000001\n"), &stdout, &stderr); code != 0 {
		t.Fatalf("auth import with TOKENBAR_PROFILE + --state-dir failed: code=%d stderr=%s", code, stderr.String())
	}
	wantCreds := filepath.Join(baseDir, "profiles", "work", "credentials.json")
	if _, err := os.Stat(wantCreds); err != nil {
		t.Fatalf("expected credentials under %s when TOKENBAR_PROFILE=work + --state-dir, err=%v", wantCreds, err)
	}

	// 3. Combining --profile with TOKENBAR_CREDENTIALS MUST fail with a clear error.
	t.Setenv("TOKENBAR_PROFILE", "")
	t.Setenv("TOKENBAR_CREDENTIALS", filepath.Join(baseDir, "other.json"))
	stdout.Reset()
	stderr.Reset()
	code := run([]string{"whoami", "--profile", "work"}, strings.NewReader(""), &stdout, &stderr)
	if code == 0 || !strings.Contains(stderr.String(), "TOKENBAR_CREDENTIALS") || !strings.Contains(stderr.String(), "--profile") {
		t.Fatalf("expected clear conflict error for --profile + TOKENBAR_CREDENTIALS, got code=%d stderr=%q", code, stderr.String())
	}

	// 4. resolvePinnedBarOrigin allows upgrading legacy stored DefaultBarOrigin -> DefaultAPIOrigin on DefaultAPIOrigin.
	gotBar, err := resolvePinnedBarOrigin(protocol.DefaultAPIOrigin, protocol.DefaultBarOrigin, protocol.DefaultAPIOrigin, true, false)
	if err != nil || gotBar != protocol.DefaultAPIOrigin {
		t.Fatalf("resolvePinnedBarOrigin upgrade DefaultBarOrigin -> DefaultAPIOrigin failed: got=(%q, %v)", gotBar, err)
	}
	// Still refuses divergent non-default bar origin without override.
	if _, err := resolvePinnedBarOrigin(protocol.DefaultAPIOrigin, protocol.DefaultBarOrigin, "https://evil.example", true, false); err == nil {
		t.Fatal("resolvePinnedBarOrigin allowed divergent non-default bar origin")
	}
}

func TestNotifyDaemonReloadUsesPersistedSockpathAndWarnsOnFailure(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Unix domain socket daemon reload is Unix-only")
	}
	profileDir := t.TempDir()
	// Start a live IPC server on a custom short socket path persisted in profileDir/daemon.sockpath.
	sockDir, err := os.MkdirTemp("/tmp", "tbreload-*")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(sockDir) })
	sockPath := filepath.Join(sockDir, "custom123456.sock")
	tokenPath := filepath.Join(profileDir, "daemon.token")
	credsPath := filepath.Join(profileDir, "credentials.json")
	_ = store.SaveCredentials(credsPath, store.Credentials{
		Origin: "https://tokenbar.me", Address: "reload@id.tokenbar.me", MasterToken: "tbk_reload_0000000000000000000001",
	})

	st, err := store.OpenSQLiteStore(profileDir)
	if err != nil {
		t.Fatalf("OpenSQLiteStore: %v", err)
	}
	defer st.Close()
	cli, _ := client.New(client.Config{APIOrigin: "https://tokenbar.me"})
	var failReload atomic.Bool
	srv, err := ipc.NewServer(ipc.ServerConfig{
		SocketPath:      sockPath,
		TokenPath:       tokenPath,
		CredentialsPath: credsPath,
		Client:          cli,
		Store:           st,
		OnReload: func(_ context.Context, _ *store.Credentials) error {
			if failReload.Load() {
				return context.DeadlineExceeded
			}
			return nil
		},
	})
	if err != nil {
		t.Fatalf("ipc.NewServer: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() { _ = srv.Serve(ctx) }()
	defer srv.Close()

	// Persist actual socket path in daemon.sockpath and change XDG_RUNTIME_DIR to prove it uses daemon.sockpath.
	if err := store.WritePrivateFileAtomic(filepath.Join(profileDir, daemonSockPathFilename), []byte(sockPath+"\n")); err != nil {
		t.Fatalf("write daemon.sockpath: %v", err)
	}
	t.Setenv("XDG_RUNTIME_DIR", "/tmp/some-other-xdg")

	var stderr bytes.Buffer
	if !notifyDaemonReload(ctx, profileDir, &stderr) {
		t.Fatalf("expected notifyDaemonReload to succeed via daemon.sockpath, stderr=%q", stderr.String())
	}
	if stderr.Len() != 0 {
		t.Fatalf("unexpected stderr warning on successful reload: %q", stderr.String())
	}

	// When reload fails on a running daemon, notifyDaemonReload MUST emit a stderr warning!
	failReload.Store(true)
	stderr.Reset()
	if notifyDaemonReload(ctx, profileDir, &stderr) {
		t.Fatal("expected notifyDaemonReload to return false when daemon.reload errors")
	}
	if !strings.Contains(stderr.String(), "warning:") || !strings.Contains(stderr.String(), "reload") {
		t.Fatalf("expected stderr warning on failed daemon reload, got %q", stderr.String())
	}
}
