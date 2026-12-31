package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/bluet/tokenbar-cli/internal/client"
	"github.com/bluet/tokenbar-cli/internal/protocol"
	"github.com/bluet/tokenbar-cli/internal/store"
)

func TestCLIRawAPIAndSecurityHardening(t *testing.T) {
	const (
		platJWT = "eyJhbGciOiJub25lIn0.eyJhdWQiOiJhcGkifQ.cliPlatSig"
		barJWT  = "eyJhbGciOiJub25lIn0.eyJhdWQiOiJiYXIifQ.cliBarSig"
	)

	apiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.Header.Get("Authorization"), barJWT) {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		switch r.URL.Path {
		case "/login":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jwt":               platJWT,
				"jwt_expires_epoch": time.Now().Unix() + 3600,
			})
		case "/tokens":
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.MintOTKResponse{
				OTK:          "tbo_cli_raw_otk_000000000",
				Audience:     "bar.local",
				ExpiresEpoch: time.Now().Unix() + 300,
			})
		case "/custom/echo":
			var body map[string]any
			_ = json.NewDecoder(r.Body).Decode(&body)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"method": r.Method,
				"idem":   r.Header.Get("Idempotency-Key"),
				"echo":   body,
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer apiSrv.Close()

	barSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.Contains(r.Header.Get("Authorization"), platJWT) {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		switch r.URL.Path {
		case "/login":
			_ = json.NewEncoder(w).Encode(protocol.BarLoginResponse{
				BarJWT:       barJWT,
				ExpiresEpoch: time.Now().Unix() + 3600,
				Address:      "alice@id.tokenbar.me",
			})
		case "/custom/bar":
			_ = json.NewEncoder(w).Encode(map[string]any{"venue": "bar"})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer barSrv.Close()

	stateDir := t.TempDir()
	credsPath := filepath.Join(stateDir, "credentials.json")
	if err := store.SaveCredentials(credsPath, store.Credentials{
		Origin:      apiSrv.URL,
		BarOrigin:   barSrv.URL,
		Address:     "alice@id.tokenbar.me",
		MasterToken: "tbk_cli_test_master_000000000000000",
	}); err != nil {
		t.Fatalf("SaveCredentials: %v", err)
	}

	// 1. `tokenbar api --host api -X POST -d ... --idempotency-key ... /custom/echo`
	var stdout, stderr bytes.Buffer
	code := run([]string{
		"api", "--state-dir", stateDir, "--host", "api", "-X", "POST",
		"-d", `{"hello":"world"}`, "--idempotency-key", "cli-idem-1", "/custom/echo",
	}, strings.NewReader(""), &stdout, &stderr)
	if code != 0 {
		t.Fatalf("tokenbar api(api) failed (code=%d): stderr=%s", code, stderr.String())
	}
	if !strings.Contains(stdout.String(), `"status_code": 200`) || !strings.Contains(stdout.String(), `"idem": "cli-idem-1"`) {
		t.Fatalf("unexpected tokenbar api(api) stdout: %s", stdout.String())
	}

	// 2. `tokenbar api --host bar /custom/bar` (I2 isolated Bar JWT only).
	stdout.Reset()
	stderr.Reset()
	code = run([]string{"api", "--state-dir", stateDir, "--host", "bar", "/custom/bar"}, strings.NewReader(""), &stdout, &stderr)
	if code != 0 || !strings.Contains(stdout.String(), `"venue": "bar"`) {
		t.Fatalf("tokenbar api(bar) failed: code=%d stdout=%s stderr=%s", code, stdout.String(), stderr.String())
	}

	// 3. Negative tests: path traversal, invalid host, removed `export` command.
	for _, badArgs := range [][]string{
		{"api", "--state-dir", stateDir, "--host", "api", "/boards/../me"},
		{"api", "--state-dir", stateDir, "--host", "evil", "/me"},
		{"api", "--state-dir", stateDir, "--host", "api", "https://evil.example/me"},
		{"export", "--state-dir", stateDir},
	} {
		stdout.Reset()
		stderr.Reset()
		if c := run(badArgs, strings.NewReader(""), &stdout, &stderr); c == 0 {
			t.Fatalf("expected non-zero exit for %v, got stdout=%s", badArgs, stdout.String())
		}
	}

	// 4. Atomic 0600 private file writer + symlink refusal (store.WritePrivateFileAtomic).
	privPath := filepath.Join(stateDir, "private.json")
	if err := store.WritePrivateFileAtomic(privPath, []byte(`{"ok":true}`+"\n")); err != nil {
		t.Fatalf("WritePrivateFileAtomic: %v", err)
	}
	if st, err := os.Stat(privPath); err != nil || (runtime.GOOS != "windows" && st.Mode().Perm() != 0o600) {
		t.Fatalf("private file perm=%v err=%v, want 0600", st, err)
	}
	victim := filepath.Join(stateDir, "victim.txt")
	if err := os.WriteFile(victim, []byte("untouched"), 0o600); err != nil {
		t.Fatalf("write victim: %v", err)
	}
	sym := filepath.Join(stateDir, "link.json")
	if err := os.Symlink(victim, sym); err != nil {
		if runtime.GOOS != "windows" {
			t.Fatalf("Symlink: %v", err)
		}
		t.Logf("skipping symlink check on Windows without symlink privilege: %v", err)
	} else {
		if err := store.WritePrivateFileAtomic(sym, []byte("pwned")); err == nil || !strings.Contains(strings.ToLower(err.Error()), "symlink") {
			t.Fatalf("WritePrivateFileAtomic symlink expected refusal, got: %v", err)
		}
		if got, _ := os.ReadFile(victim); string(got) != "untouched" {
			t.Fatalf("symlink target was overwritten: %q", string(got))
		}
	}

	// 5. Divergent --origin refuses credential load unless --allow-origin-override is set.
	stdout.Reset()
	stderr.Reset()
	code = run([]string{"whoami", "--state-dir", stateDir, "--origin", "http://127.0.0.1:19999"}, strings.NewReader(""), &stdout, &stderr)
	if code == 0 || !strings.Contains(stderr.String(), "divergent --origin") {
		t.Fatalf("expected divergent --origin refusal, code=%d stderr=%s", code, stderr.String())
	}

	// 6. Version metadata aligned to single-SSOT client.Version (valid semver) / tokenbar-v0.8.0.
	semverRe := regexp.MustCompile(`^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z.-]+)?$`)
	stdout.Reset()
	stderr.Reset()
	code = run([]string{"version", "--json"}, strings.NewReader(""), &stdout, &stderr)
	if code != 0 {
		t.Fatalf("version --json failed: %s", stderr.String())
	}
	var ver map[string]string
	if err := json.Unmarshal(stdout.Bytes(), &ver); err != nil {
		t.Fatalf("decode version json: %v", err)
	}
	if !semverRe.MatchString(ver["version"]) || ver["version"] != client.Version || ver["wire"] != "tokenbar-v0.8.0" {
		t.Fatalf("unexpected version metadata (want client.Version=%q): %+v", client.Version, ver)
	}
	stdout.Reset()
	stderr.Reset()
	code = run([]string{"version"}, strings.NewReader(""), &stdout, &stderr)
	if code != 0 {
		t.Fatalf("version failed: %s", stderr.String())
	}
	wantHuman := fmt.Sprintf("tokenbar %s (wire=tokenbar-v0.8.0)", client.Version)
	if !strings.Contains(stdout.String(), wantHuman) {
		t.Fatalf("unexpected version human output: %q (want substring %q)", stdout.String(), wantHuman)
	}
}
