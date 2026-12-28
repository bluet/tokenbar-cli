package main

import (
	"bytes"
	"encoding/json"
	"go/ast"
	"go/parser"
	"go/token"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"testing"

	"github.com/bluet/tokenbar-cli/internal/store"
)

// TestSendContactCodeFlagWired proves `tokenbar send ... --contact-code <tbc_*>` works on both
// single-recipient POST /messages and --batch POST /messages/batch, sending `contact_code` on the wire.
// (Regression guard: v0.8.0 allowlisted "contact-code" in flags.go but omitted fs.String in cmdSend.)
func TestSendContactCodeFlagWired(t *testing.T) {
	var singleBody map[string]any
	var batchBody map[string]any

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/login":
			w.WriteHeader(http.StatusOK)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"jwt":        "eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJib2IiLCJleHAiOjQxMDI0NDQ4MDB9.sig",
				"expires_in": 3600,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/messages":
			_ = json.NewDecoder(r.Body).Decode(&singleBody)
			w.WriteHeader(http.StatusAccepted)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"accepted":   true,
				"to":         "alice@id.tokenbar.me",
				"message_id": "msg_cc_1",
				"receipt_id": "rcpt_cc_1",
			})
		case r.Method == http.MethodPost && r.URL.Path == "/messages/batch":
			_ = json.NewDecoder(r.Body).Decode(&batchBody)
			w.WriteHeader(http.StatusOK)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"delivered_count": 1,
				"held_count":      0,
				"failed_count":    0,
				"results": []map[string]any{
					{"to": "alice@id.tokenbar.me", "status": "delivered", "message_id": "msg_cc_2"},
				},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	dir := t.TempDir()
	if err := store.SaveCredentials(filepath.Join(dir, "credentials.json"), store.Credentials{
		Address:     "bob@id.tokenbar.me",
		MasterToken: "tbk_test_master",
		Origin:      srv.URL,
	}); err != nil {
		t.Fatalf("SaveCredentials: %v", err)
	}

	runCmd := func(args ...string) {
		t.Helper()
		var out, errBuf bytes.Buffer
		full := append(args, "--state-dir", dir, "--origin", srv.URL)
		code := run(full, strings.NewReader(""), &out, &errBuf)
		if code != ExitOK {
			t.Fatalf("command %v failed (exit %d)\nstdout: %s\nstderr: %s", args, code, out.String(), errBuf.String())
		}
	}

	const secret = "tbc_mJlbMsirprsLRC6X2gm7TvTTvkYfX3iX"
	runCmd("send", "alice@id.tokenbar.me", "Hello!", "--contact-code", secret)
	if singleBody["contact_code"] != secret {
		t.Fatalf("POST /messages missing contact_code: got %#v", singleBody["contact_code"])
	}

	runCmd("send", "--batch", "alice@id.tokenbar.me", "Hello batch!", "--contact-code", secret)
	if batchBody["contact_code"] != secret {
		t.Fatalf("POST /messages/batch missing contact_code: got %#v", batchBody["contact_code"])
	}
}

// TestNoOrphanKnownValueFlags statically verifies that every flag name listed in flags.go's
// interspersed-flag allowlist actually appears as a real flag registration in cmd/tokenbar/*.go.
// Prevents dead flags from ever passing flags.go parsing only to fail with `flag provided but not defined`.
func TestNoOrphanKnownValueFlags(t *testing.T) {
	_, thisFile, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("runtime.Caller failed")
	}
	cmdDir := filepath.Dir(thisFile)
	entries, err := os.ReadDir(cmdDir)
	if err != nil {
		t.Fatalf("readdir %s: %v", cmdDir, err)
	}

	var allNonTestSrc strings.Builder
	for _, e := range entries {
		name := e.Name()
		if !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") || name == "flags.go" {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(cmdDir, name))
		if err != nil {
			t.Fatalf("read %s: %v", name, err)
		}
		allNonTestSrc.Write(raw)
		allNonTestSrc.WriteByte('\n')
	}
	src := allNonTestSrc.String()

	// Collect flags registered in flags.go itself (global flags like --state-dir, --origin, --profile, etc.).
	flagsRaw, err := os.ReadFile(filepath.Join(cmdDir, "flags.go"))
	if err != nil {
		t.Fatalf("read flags.go: %v", err)
	}
	flagsSrc := string(flagsRaw)

	// Extract every `"<name>": true` inside knownValueFlags map in flags.go.
	mapStart := strings.Index(flagsSrc, "var knownValueFlags")
	if mapStart < 0 {
		// Fallback to searching for `"contact-code": true` block if variable name differs.
		mapStart = strings.Index(flagsSrc, `"contact-code": true`)
		if mapStart < 0 {
			t.Fatal("could not find contact-code in flags.go")
		}
		mapStart = strings.LastIndex(flagsSrc[:mapStart], "map[string]bool{")
	}
	mapEnd := strings.Index(flagsSrc[mapStart:], "}")
	if mapStart < 0 || mapEnd < 0 {
		t.Fatal("could not locate value-flag allowlist block in flags.go")
	}
	block := flagsSrc[mapStart : mapStart+mapEnd]
	reKey := regexp.MustCompile(`"([a-z0-9-]+)"\s*:\s*true`)
	matches := reKey.FindAllStringSubmatch(block, -1)
	if len(matches) == 0 {
		t.Fatal("no flags extracted from allowlist block in flags.go")
	}

	// Parse ALL non-test Go files in cmd/tokenbar with go/ast to collect every flag name
	// actually registered on any FlagSet (fs.String/Int/Float64/Duration/Bool/Var/StringVar/IntVar).
	fset := token.NewFileSet()
	registered := make(map[string]bool)
	flagMethods := map[string]int{
		"String": 0, "Int": 0, "Int64": 0, "Uint": 0, "Uint64": 0, "Float64": 0, "Duration": 0, "Bool": 0,
		"StringVar": 1, "IntVar": 1, "Int64Var": 1, "UintVar": 1, "Uint64Var": 1, "Float64Var": 1, "DurationVar": 1, "BoolVar": 1, "Var": 1,
	}
	for _, e := range entries {
		name := e.Name()
		if !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			continue
		}
		f, err := parser.ParseFile(fset, filepath.Join(cmdDir, name), nil, 0)
		if err != nil {
			t.Fatalf("parse %s: %v", name, err)
		}
		ast.Inspect(f, func(n ast.Node) bool {
			call, ok := n.(*ast.CallExpr)
			if !ok {
				return true
			}
			sel, ok := call.Fun.(*ast.SelectorExpr)
			if !ok {
				return true
			}
			argIdx, ok := flagMethods[sel.Sel.Name]
			if !ok || len(call.Args) <= argIdx {
				return true
			}
			lit, ok := call.Args[argIdx].(*ast.BasicLit)
			if !ok || lit.Kind != token.STRING {
				return true
			}
			if unq, err := strconv.Unquote(lit.Value); err == nil {
				registered[unq] = true
			}
			return true
		})
	}
	_ = allNonTestSrc
	_ = src
	for _, m := range matches {
		flagName := m[1]
		if !registered[flagName] {
			t.Errorf("orphan allowlisted flag %q in flags.go: never registered on any FlagSet in cmd/tokenbar/*.go", flagName)
		}
	}
}
