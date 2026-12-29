package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/bluet/tokenbar-cli/internal/protocol"
)

func testSHA256Hex(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

type mockArtifactEnv struct {
	apiSrv *httptest.Server
	r2Srv  *httptest.Server

	mu                 sync.Mutex
	r2SawAuth          []string
	r2PutHeaders       []http.Header
	r2Objects          map[string][]byte
	sentArtifactIDs    []string
	barSayArtifactIDs  []string
	committedIDs       []string
	dmDownloadCalls    atomic.Int32
	barDownloadCalls   atomic.Int32
	ackCalls           atomic.Int32
	createCalls        atomic.Int32
	r2PutCalls         atomic.Int32
	r2GetCalls         atomic.Int32
	corruptDownloadFor map[string]bool
	downloadFilename   string
}

func newMockArtifactEnv(t *testing.T) *mockArtifactEnv {
	t.Helper()
	const platJWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhbGljZSJ9.sig_cli_artifact"

	env := &mockArtifactEnv{
		r2Objects:          make(map[string][]byte),
		corruptDownloadFor: make(map[string]bool),
		downloadFilename:   "report.pdf",
	}

	env.r2Srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if auth := r.Header.Get("Authorization"); auth != "" {
			env.mu.Lock()
			env.r2SawAuth = append(env.r2SawAuth, r.Method+" "+r.URL.Path+": "+auth)
			env.mu.Unlock()
		}
		key := strings.TrimPrefix(r.URL.Path, "/")
		switch r.Method {
		case http.MethodPut:
			env.r2PutCalls.Add(1)
			body, _ := io.ReadAll(r.Body)
			env.mu.Lock()
			env.r2PutHeaders = append(env.r2PutHeaders, r.Header.Clone())
			env.r2Objects[key] = body
			env.mu.Unlock()
			w.WriteHeader(http.StatusOK)
		case http.MethodGet:
			env.r2GetCalls.Add(1)
			env.mu.Lock()
			data, ok := env.r2Objects[key]
			corrupt := env.corruptDownloadFor[key]
			env.mu.Unlock()
			if !ok {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.WriteHeader(http.StatusOK)
			if corrupt {
				_, _ = w.Write([]byte("CORRUPTED-TAMPERED-BYTES"))
				return
			}
			_, _ = w.Write(data)
		default:
			w.WriteHeader(http.StatusMethodNotAllowed)
		}
	}))
	t.Cleanup(env.r2Srv.Close)

	var nextID atomic.Int32
	metaByID := make(map[string]protocol.Artifact)

	env.apiSrv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.Method == http.MethodPost && r.URL.Path == "/login" {
			_ = json.NewEncoder(w).Encode(protocol.LoginResponse{
				Address:         "alice@id.tokenbar.me",
				JWT:             platJWT,
				JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
			return
		}
		if r.Header.Get("Authorization") != "Bearer "+platJWT {
			w.WriteHeader(http.StatusUnauthorized)
			_ = json.NewEncoder(w).Encode(protocol.ProblemDetails{Status: 401, Reason: "unauthorized"})
			return
		}

		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/artifacts":
			env.createCalls.Add(1)
			var req protocol.CreateArtifactRequest
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			id := "art_" + strconv.Itoa(int(nextID.Add(1)))
			env.mu.Lock()
			metaByID[id] = protocol.Artifact{
				ID:          id,
				Filename:    req.Filename,
				ContentType: req.ContentType,
				SizeBytes:   req.SizeBytes,
				SHA256:      req.SHA256,
				Status:      "pending",
			}
			env.mu.Unlock()
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.CreateArtifactResponse{
				ID:           id,
				UploadURL:    env.r2Srv.URL + "/" + id + "?X-Amz-Signature=sig",
				UploadMethod: "PUT",
				UploadHeaders: map[string]string{
					"Content-Type":   req.ContentType,
					"Content-Length": strconv.FormatInt(req.SizeBytes, 10),
					"If-None-Match":  "*",
				},
				MaxBytes:  protocol.MaxArtifactBytes,
				ExpiresAt: "2026-12-24T00:00:00Z",
			})

		case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/artifacts/") && strings.HasSuffix(r.URL.Path, "/commit"):
			id := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/artifacts/"), "/commit")
			env.mu.Lock()
			a, ok := metaByID[id]
			if ok {
				a.Status = "ready"
				metaByID[id] = a
				env.committedIDs = append(env.committedIDs, id)
			}
			env.mu.Unlock()
			if !ok {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			_ = json.NewEncoder(w).Encode(a)

		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/artifacts/") && !strings.Contains(strings.TrimPrefix(r.URL.Path, "/artifacts/"), "/"):
			id := strings.TrimPrefix(r.URL.Path, "/artifacts/")
			if strings.HasPrefix(id, "art_bar_") {
				env.barDownloadCalls.Add(1)
			} else {
				env.dmDownloadCalls.Add(1)
			}
			env.mu.Lock()
			data, ok := env.r2Objects[id]
			fname := env.downloadFilename
			env.mu.Unlock()
			if !ok {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			scope := "dm"
			ct := "application/octet-stream"
			if strings.HasPrefix(id, "art_bar_") {
				scope = "group"
				ct = "application/pdf"
			}
			_ = json.NewEncoder(w).Encode(protocol.ArtifactDownloadResponse{
				ID:                    id,
				DownloadURL:           env.r2Srv.URL + "/" + id + "?X-Amz-Signature=dl",
				Filename:              fname,
				ContentType:           ct,
				SizeBytes:             int64(len(data)),
				SHA256:                testSHA256Hex(data),
				Scope:                 scope,
				LeaseExpiresAt:        "2026-12-24T00:02:00Z",
				LeaseSecondsRemaining: 120,
			})

		case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/artifacts/") && strings.HasSuffix(r.URL.Path, "/ack"):
			env.ackCalls.Add(1)
			id := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/artifacts/"), "/ack")
			_ = json.NewEncoder(w).Encode(protocol.ArtifactAckResponse{
				ID:     id,
				Purged: true,
			})

		case r.Method == http.MethodPost && r.URL.Path == "/messages":
			var req protocol.SendMessageRequest
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			env.mu.Lock()
			env.sentArtifactIDs = append([]string(nil), req.ArtifactIDs...)
			env.mu.Unlock()
			w.WriteHeader(http.StatusAccepted)
			_ = json.NewEncoder(w).Encode(protocol.SendMessageResponse{
				Accepted:  true,
				To:        req.To,
				MessageID: "msg_art_001",
				ReceiptID: "rcpt_art_001",
			})

		case r.Method == http.MethodGet && r.URL.Path == "/bar/tables/lobby":
			_ = json.NewEncoder(w).Encode(protocol.BarTableCard{
				GroupID:     "grp_lobby00000001",
				Slug:        "lobby",
				Visibility:  "public",
				JoinMode:    "open",
				MemberCount: 10,
				IsPinned:    true,
				Untrusted:   &protocol.UntrustedContent{Title: "Lobby", Topic: "Welcome"},
			})

		case r.Method == http.MethodPost && r.URL.Path == "/groups/grp_lobby00000001/messages":
			var req protocol.SendGroupMessageRequest
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
			env.mu.Lock()
			env.barSayArtifactIDs = append([]string(nil), req.ArtifactIDs...)
			env.mu.Unlock()
			senderAlice := "alice@id.tokenbar.me"
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.GroupMessage{
				MessageID: "tmsg_art_001",
				GroupID:   "grp_lobby00000001",
				Seq:       "7",
				From:      &senderAlice,
				Untrusted: &protocol.UntrustedContent{Text: req.Text},
			})

		case r.Method == http.MethodGet && r.URL.Path == "/messages":
			_ = json.NewEncoder(w).Encode(protocol.InboxPageResponse{
				Messages: []protocol.InboxItem{
					{
						ID:          "msg_with_att",
						InboxSeq:    1,
						From:        "bob@id.tokenbar.me",
						Body:        "Here is the file",
						PostedEpoch: 1766500000,
						Attachments: []protocol.ArtifactAttachment{
							{
								ID:          "art_dm_99",
								Filename:    "evil\x1b[31m\u202ereport.pdf",
								ContentType: "application/pdf",
								SizeBytes:   2048,
							},
						},
					},
				},
				NextSeq: 1,
			})

		case r.Method == http.MethodGet && r.URL.Path == "/groups/grp_lobby00000001/messages":
			senderBob := "bob@id.tokenbar.me"
			_ = json.NewEncoder(w).Encode(protocol.GroupMessagesResponse{
				GroupID: "grp_lobby00000001",
				Messages: []protocol.GroupMessage{
					{
						MessageID: "tmsg_with_att",
						GroupID:   "grp_lobby00000001",
						Seq:       "9",
						From:      &senderBob,
						Untrusted: &protocol.UntrustedContent{Text: "Check this diagram"},
						SentAt:    "2026-12-25T00:00:10Z",
						Attachments: []protocol.ArtifactAttachment{
							{
								ID:          "art_bar_77",
								Filename:    "diagram.png",
								ContentType: "image/png",
								SizeBytes:   4096,
							},
						},
					},
				},
				HeadSeq: "9",
			})

		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(env.apiSrv.Close)

	return env
}

func TestCLISendAndBarSayWithAttach(t *testing.T) {
	env := newMockArtifactEnv(t)
	stateDir := setupTestProfileCreds(t, env.apiSrv.URL, "")
	workDir := t.TempDir()

	f1 := filepath.Join(workDir, "one.txt")
	f2 := filepath.Join(workDir, "two.json")
	if err := os.WriteFile(f1, []byte("first attachment"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(f2, []byte(`{"ok":true}`), 0o600); err != nil {
		t.Fatal(err)
	}

	// 1. `tokenbar send --attach` uploads, commits, and forwards artifact_ids (with zero Authorization sent to R2).
	var stdout, stderr bytes.Buffer
	code := run([]string{
		"send", "bob@id.tokenbar.me", "two files attached",
		"--attach", f1, "--attach", f2,
		"--state-dir", stateDir, "--json",
	}, strings.NewReader(""), &stdout, &stderr)
	if code != ExitOK {
		t.Fatalf("send --attach failed: code=%d stderr=%s", code, stderr.String())
	}
	var sendOut map[string]any
	if err := json.Unmarshal(stdout.Bytes(), &sendOut); err != nil {
		t.Fatalf("decode send stdout JSON: %v (raw=%q)", err, stdout.String())
	}
	env.mu.Lock()
	gotDMIDs := append([]string(nil), env.sentArtifactIDs...)
	r2Auth := append([]string(nil), env.r2SawAuth...)
	putHdrs := append([]http.Header(nil), env.r2PutHeaders...)
	env.mu.Unlock()

	if len(gotDMIDs) != 2 || gotDMIDs[0] != "art_1" || gotDMIDs[1] != "art_2" {
		t.Fatalf("POST /messages artifact_ids = %v, want [art_1 art_2]", gotDMIDs)
	}
	if len(r2Auth) != 0 {
		t.Fatalf("Authorization header leaked to R2: %v", r2Auth)
	}
	if len(putHdrs) != 2 {
		t.Fatalf("expected 2 R2 PUT calls, got %d", len(putHdrs))
	}
	for i, h := range putHdrs {
		if h.Get("If-None-Match") != "*" || h.Get("Content-Type") == "" || h.Get("Content-Length") == "" {
			t.Fatalf("R2 PUT[%d] missing expected upload_headers: %v", i, h)
		}
	}

	// 2. `tokenbar bar say --attach` uploads, commits, and forwards artifact_ids.
	stdout.Reset()
	stderr.Reset()
	code = run([]string{
		"bar", "say", "lobby", "table file",
		"--attach", f1,
		"--state-dir", stateDir, "--json",
	}, strings.NewReader(""), &stdout, &stderr)
	if code != ExitOK {
		t.Fatalf("bar say --attach failed: code=%d stderr=%s", code, stderr.String())
	}
	env.mu.Lock()
	gotBarIDs := append([]string(nil), env.barSayArtifactIDs...)
	env.mu.Unlock()
	if len(gotBarIDs) != 1 || gotBarIDs[0] != "art_3" {
		t.Fatalf("POST /bar/tables/lobby/say artifact_ids = %v, want [art_3]", gotBarIDs)
	}

	// 3. More than 4 --attach flags fail locally with exit 2 and 0 extra network calls.
	beforeCreate := env.createCalls.Load()
	stdout.Reset()
	stderr.Reset()
	code = run([]string{
		"send", "bob@id.tokenbar.me", "too many",
		"--attach", f1, "--attach", f1, "--attach", f1, "--attach", f1, "--attach", f1,
		"--state-dir", stateDir, "--json",
	}, strings.NewReader(""), &stdout, &stderr)
	if code != ExitUsage {
		t.Fatalf("5 --attach files: code=%d, want %d (stderr=%s)", code, ExitUsage, stderr.String())
	}
	if env.createCalls.Load() != beforeCreate {
		t.Fatalf("5 --attach files should make 0 network calls")
	}
}

func TestCLIArtifactDownload_AutoAckNoAckMismatchBarAndOverwrite(t *testing.T) {
	env := newMockArtifactEnv(t)
	stateDir := setupTestProfileCreds(t, env.apiSrv.URL, "")
	outDir := t.TempDir()

	dmData := []byte("secret DM artifact bytes")
	barData := []byte("shared Bar artifact bytes")
	env.mu.Lock()
	env.r2Objects["art_dm_1"] = dmData
	env.r2Objects["art_dm_bad"] = dmData
	env.corruptDownloadFor["art_dm_bad"] = true
	env.r2Objects["art_bar_1"] = barData
	env.mu.Unlock()

	// 1. Default DM download: verifies SHA-256, writes atomically, auto-acks, no Auth to R2.
	out1 := filepath.Join(outDir, "dm1.bin")
	var stdout, stderr bytes.Buffer
	code := run([]string{
		"artifact", "download", "art_dm_1", "--out", out1,
		"--state-dir", stateDir, "--json",
	}, strings.NewReader(""), &stdout, &stderr)
	if code != ExitOK {
		t.Fatalf("artifact download default failed: code=%d stderr=%s", code, stderr.String())
	}
	var dlOut map[string]any
	if err := json.Unmarshal(stdout.Bytes(), &dlOut); err != nil {
		t.Fatalf("decode download JSON: %v (raw=%q)", err, stdout.String())
	}
	if dlOut["acked"] != true || dlOut["purged"] != true || dlOut["verified"] != true {
		t.Fatalf("unexpected download JSON: %+v", dlOut)
	}
	if env.ackCalls.Load() != 1 {
		t.Fatalf("ackCalls = %d, want 1", env.ackCalls.Load())
	}
	got, err := os.ReadFile(out1)
	if err != nil || !bytes.Equal(got, dmData) {
		t.Fatalf("downloaded file mismatch: err=%v got=%q", err, string(got))
	}

	// 2. Overwrite guard: refuses overwriting existing --out without --force (exit 5, 0 network calls).
	beforeDMCalls := env.dmDownloadCalls.Load()
	stdout.Reset()
	stderr.Reset()
	code = run([]string{
		"artifact", "download", "art_dm_1", "--out", out1,
		"--state-dir", stateDir, "--json",
	}, strings.NewReader(""), &stdout, &stderr)
	if code != ExitConflict {
		t.Fatalf("overwrite without --force: code=%d, want %d (stderr=%s)", code, ExitConflict, stderr.String())
	}
	if stdout.Len() != 0 {
		t.Fatalf("expected empty stdout on error, got %q", stdout.String())
	}
	var errEnv jsonErrorEnvelope
	if err := json.Unmarshal(stderr.Bytes(), &errEnv); err != nil || errEnv.Error.Code != "file_exists" {
		t.Fatalf("expected JSON error file_exists on stderr, got %q (err=%v)", stderr.String(), err)
	}
	if env.dmDownloadCalls.Load() != beforeDMCalls {
		t.Fatalf("overwrite refusal should not call server")
	}

	// 3. --no-ack + --force: overwrites cleanly and does NOT call /ack.
	beforeAcks := env.ackCalls.Load()
	stdout.Reset()
	stderr.Reset()
	code = run([]string{
		"artifact", "download", "art_dm_1", "--out", out1, "--no-ack", "--force",
		"--state-dir", stateDir, "--json",
	}, strings.NewReader(""), &stdout, &stderr)
	if code != ExitOK {
		t.Fatalf("artifact download --no-ack --force failed: code=%d stderr=%s", code, stderr.String())
	}
	if env.ackCalls.Load() != beforeAcks {
		t.Fatalf("--no-ack called /ack! ackCalls=%d want=%d", env.ackCalls.Load(), beforeAcks)
	}

	// 4. Explicit `tokenbar artifact ack <id>`.
	stdout.Reset()
	stderr.Reset()
	code = run([]string{
		"artifact", "ack", "art_dm_1",
		"--state-dir", stateDir, "--json",
	}, strings.NewReader(""), &stdout, &stderr)
	if code != ExitOK {
		t.Fatalf("artifact ack failed: code=%d stderr=%s", code, stderr.String())
	}
	if env.ackCalls.Load() != beforeAcks+1 {
		t.Fatalf("explicit ack did not call /ack: got %d want %d", env.ackCalls.Load(), beforeAcks+1)
	}

	// 5. SHA-256 mismatch: fails cleanly, writes NO file, and NEVER calls /ack!
	beforeAcks = env.ackCalls.Load()
	outBad := filepath.Join(outDir, "tampered.bin")
	stdout.Reset()
	stderr.Reset()
	code = run([]string{
		"artifact", "download", "art_dm_bad", "--out", outBad,
		"--state-dir", stateDir, "--json",
	}, strings.NewReader(""), &stdout, &stderr)
	if code == ExitOK {
		t.Fatalf("expected failure on SHA-256 mismatch")
	}
	if env.ackCalls.Load() != beforeAcks {
		t.Fatalf("SECURITY VIOLATION: /ack was called despite SHA-256 mismatch!")
	}
	if _, err := os.Lstat(outBad); !os.IsNotExist(err) {
		t.Fatalf("tampered file should not exist on disk")
	}
	if !strings.Contains(stderr.String(), "sha256 mismatch") {
		t.Fatalf("expected sha256 mismatch error on stderr, got %q", stderr.String())
	}

	// 6. Bar download: calls POST /bar/artifacts/:id/download-url and NEVER calls /ack.
	beforeAcks = env.ackCalls.Load()
	outBar := filepath.Join(outDir, "bar.pdf")
	stdout.Reset()
	stderr.Reset()
	code = run([]string{
		"artifact", "download", "art_bar_1", "--bar", "--out", outBar,
		"--state-dir", stateDir, "--json",
	}, strings.NewReader(""), &stdout, &stderr)
	if code != ExitOK {
		t.Fatalf("artifact download --bar failed: code=%d stderr=%s", code, stderr.String())
	}
	if env.barDownloadCalls.Load() != 1 {
		t.Fatalf("barDownloadCalls = %d, want 1", env.barDownloadCalls.Load())
	}
	if env.ackCalls.Load() != beforeAcks {
		t.Fatalf("--bar download unexpectedly called /ack!")
	}
	gotBar, err := os.ReadFile(outBar)
	if err != nil || !bytes.Equal(gotBar, barData) {
		t.Fatalf("bar downloaded bytes mismatch: err=%v got=%q", err, string(gotBar))
	}

	// 7. Omitted --out sanitizes malicious server filename to safe basename in CWD.
	env.mu.Lock()
	env.downloadFilename = "../../etc/\x1b[31m\u202eevil-report.pdf"
	env.mu.Unlock()
	cwdDir := t.TempDir()
	t.Chdir(cwdDir)
	stdout.Reset()
	stderr.Reset()
	code = run([]string{
		"artifact", "download", "art_bar_1", "--bar",
		"--state-dir", stateDir,
	}, strings.NewReader(""), &stdout, &stderr)
	if code != ExitOK {
		t.Fatalf("artifact download default filename failed: code=%d stderr=%s", code, stderr.String())
	}
	safeDest := filepath.Join(cwdDir, "[31mevil-report.pdf")
	if _, err := os.Stat(safeDest); err != nil {
		t.Fatalf("expected sanitized file %q in CWD, err=%v (stdout=%q)", safeDest, err, stdout.String())
	}

	// 8. Verify mock R2 NEVER saw an Authorization header across all PUTs and GETs.
	env.mu.Lock()
	leaks := append([]string(nil), env.r2SawAuth...)
	env.mu.Unlock()
	if len(leaks) != 0 {
		t.Fatalf("SECURITY VIOLATION: R2 received Authorization header(s): %v", leaks)
	}
}

func TestCLIArtifactUpload_OversizedAndContentType(t *testing.T) {
	env := newMockArtifactEnv(t)
	stateDir := setupTestProfileCreds(t, env.apiSrv.URL, "")
	dir := t.TempDir()

	// 1. > 5 MiB fails locally with exit 2 and ZERO network calls.
	bigFile := filepath.Join(dir, "huge.bin")
	if err := os.WriteFile(bigFile, make([]byte, protocol.MaxArtifactBytes+1), 0o600); err != nil {
		t.Fatal(err)
	}
	var stdout, stderr bytes.Buffer
	code := run([]string{
		"artifact", "upload", bigFile, "--state-dir", stateDir, "--json",
	}, strings.NewReader(""), &stdout, &stderr)
	if code != ExitUsage {
		t.Fatalf("oversized upload: code=%d, want %d (stderr=%s)", code, ExitUsage, stderr.String())
	}
	if env.createCalls.Load() != 0 || env.r2PutCalls.Load() != 0 {
		t.Fatalf("oversized upload hit network: create=%d r2Put=%d", env.createCalls.Load(), env.r2PutCalls.Load())
	}
	var errEnv jsonErrorEnvelope
	if err := json.Unmarshal(stderr.Bytes(), &errEnv); err != nil {
		t.Fatalf("expected valid JSON error on stderr, got %q", stderr.String())
	}

	// 2. Explicit --content-type override works.
	smallFile := filepath.Join(dir, "data.blob")
	if err := os.WriteFile(smallFile, []byte("custom payload"), 0o600); err != nil {
		t.Fatal(err)
	}
	stdout.Reset()
	stderr.Reset()
	code = run([]string{
		"artifact", "upload", smallFile, "--content-type", "application/x-custom",
		"--state-dir", stateDir, "--json",
	}, strings.NewReader(""), &stdout, &stderr)
	if code != ExitOK {
		t.Fatalf("artifact upload --content-type failed: code=%d stderr=%s", code, stderr.String())
	}
	var art protocol.Artifact
	if err := json.Unmarshal(stdout.Bytes(), &art); err != nil {
		t.Fatalf("decode upload JSON: %v (raw=%q)", err, stdout.String())
	}
	if art.ContentType != "application/x-custom" || art.Status != "ready" {
		t.Fatalf("unexpected uploaded artifact: %+v", art)
	}
}

func TestCLIInboxAndBarHistoryRenderAttachmentsSanitized(t *testing.T) {
	env := newMockArtifactEnv(t)
	stateDir := setupTestProfileCreds(t, env.apiSrv.URL, "")

	// 1. inbox renders attachments cleanly and escapes ANSI/bidi control chars in filename.
	var stdout, stderr bytes.Buffer
	code := run([]string{"inbox", "--state-dir", stateDir}, strings.NewReader(""), &stdout, &stderr)
	if code != ExitOK {
		t.Fatalf("inbox failed: code=%d stderr=%s", code, stderr.String())
	}
	out := stdout.String()
	if !strings.Contains(out, "attachments:") || !strings.Contains(out, "art_dm_99") || !strings.Contains(out, "2048 bytes") {
		t.Fatalf("inbox output missing attachment summary:\n%s", out)
	}
	if strings.Contains(out, "\x1b") || strings.Contains(out, "\u202e") {
		t.Fatalf("inbox output leaked raw ANSI/bidi control characters:\n%q", out)
	}

	// 2. bar table history renders attachments cleanly.
	stdout.Reset()
	stderr.Reset()
	code = run([]string{"bar", "table", "history", "lobby", "--state-dir", stateDir}, strings.NewReader(""), &stdout, &stderr)
	if code != ExitOK {
		t.Fatalf("bar table history failed: code=%d stderr=%s", code, stderr.String())
	}
	out = stdout.String()
	if !strings.Contains(out, "attachments:") || !strings.Contains(out, "art_bar_77") || !strings.Contains(out, "diagram.png") {
		t.Fatalf("bar table history missing attachment summary:\n%s", out)
	}
}
