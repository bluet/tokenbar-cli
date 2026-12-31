package client

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/bluet/tokenbar-cli/internal/protocol"
	"github.com/bluet/tokenbar-cli/internal/store"
)

func sha256Hex(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}

func newArtifactTestClient(t *testing.T, apiOrigin string) *Client {
	t.Helper()
	c, err := New(Config{
		APIOrigin: apiOrigin,
		Credentials: &store.Credentials{
			Origin:      apiOrigin,
			Address:     "alice@id.tokenbar.me",
			MasterToken: "tbk_artifact_test_master_00000001",
		},
	})
	if err != nil {
		t.Fatalf("New client: %v", err)
	}
	return c
}

func TestArtifactUploadCommit_NoAuthToR2AndExactHeaders(t *testing.T) {
	const platJWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhbGljZSJ9.sig_artifact_test"
	payload := []byte("hello v0.7b T0 artifact bytes\n")
	wantSHA := sha256Hex(payload)

	var (
		r2Calls       atomic.Int32
		r2AuthHeader  string
		r2ContentType string
		r2ContentLen  string
		r2IfNoneMatch string
		r2CustomHdr   string
		r2Body        []byte
	)
	r2Srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		r2Calls.Add(1)
		if r.Method != http.MethodPut {
			t.Errorf("R2 method = %s, want PUT", r.Method)
		}
		r2AuthHeader = r.Header.Get("Authorization")
		r2ContentType = r.Header.Get("Content-Type")
		r2ContentLen = r.Header.Get("Content-Length")
		r2IfNoneMatch = r.Header.Get("If-None-Match")
		r2CustomHdr = r.Header.Get("X-Amz-Checksum-Sha256")
		var err error
		r2Body, err = io.ReadAll(r.Body)
		if err != nil {
			t.Errorf("read R2 body: %v", err)
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer r2Srv.Close()

	var (
		createCalls atomic.Int32
		commitCalls atomic.Int32
		gotCreate   protocol.CreateArtifactRequest
	)
	apiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && r.URL.Path == "/login":
			_ = json.NewEncoder(w).Encode(protocol.LoginResponse{
				Address:         "alice@id.tokenbar.me",
				JWT:             platJWT,
				JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
		case r.Method == http.MethodPost && r.URL.Path == "/artifacts":
			if r.Header.Get("Authorization") != "Bearer "+platJWT {
				t.Errorf("POST /artifacts missing Bearer JWT, got %q", r.Header.Get("Authorization"))
			}
			createCalls.Add(1)
			if err := json.NewDecoder(r.Body).Decode(&gotCreate); err != nil {
				t.Errorf("decode create req: %v", err)
			}
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.CreateArtifactResponse{
				ID:           "art_01test",
				UploadURL:    r2Srv.URL + "/pending/art_01test?X-Amz-Signature=deadbeef",
				UploadMethod: "PUT",
				UploadHeaders: map[string]string{
					"Content-Type":          gotCreate.ContentType,
					"Content-Length":        strconv.FormatInt(gotCreate.SizeBytes, 10),
					"If-None-Match":         "*",
					"X-Amz-Checksum-Sha256": "base64digest==",
				},
				MaxBytes:  protocol.MaxArtifactBytes,
				ExpiresAt: "2026-12-24T00:00:00Z",
			})
		case r.Method == http.MethodPost && r.URL.Path == "/artifacts/art_01test/commit":
			if r.Header.Get("Authorization") != "Bearer "+platJWT {
				t.Errorf("POST /artifacts/commit missing Bearer JWT, got %q", r.Header.Get("Authorization"))
			}
			commitCalls.Add(1)
			_ = json.NewEncoder(w).Encode(protocol.Artifact{
				ID:          "art_01test",
				Filename:    gotCreate.Filename,
				ContentType: gotCreate.ContentType,
				SizeBytes:   gotCreate.SizeBytes,
				SHA256:      gotCreate.SHA256,
				Status:      "ready",
			})
		default:
			t.Errorf("unexpected API request: %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer apiSrv.Close()

	dir := t.TempDir()
	filePath := filepath.Join(dir, "notes.txt")
	if err := os.WriteFile(filePath, payload, 0o600); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}

	c := newArtifactTestClient(t, apiSrv.URL)
	art, err := c.UploadArtifact(context.Background(), filePath)
	if err != nil {
		t.Fatalf("UploadArtifact: %v", err)
	}

	if art.ID != "art_01test" || art.Status != "ready" || art.SHA256 != wantSHA {
		t.Fatalf("unexpected committed artifact: %+v", art)
	}
	if createCalls.Load() != 1 || r2Calls.Load() != 1 || commitCalls.Load() != 1 {
		t.Fatalf("call counts: create=%d r2=%d commit=%d, want 1/1/1", createCalls.Load(), r2Calls.Load(), commitCalls.Load())
	}
	if gotCreate.Filename != "notes.txt" || gotCreate.ContentType != "text/plain" || gotCreate.SizeBytes != int64(len(payload)) || gotCreate.SHA256 != wantSHA {
		t.Fatalf("unexpected POST /artifacts body: %+v", gotCreate)
	}
	if r2AuthHeader != "" {
		t.Fatalf("SECURITY VIOLATION: Authorization header leaked to R2 upload_url: %q", r2AuthHeader)
	}
	if r2ContentType != "text/plain" {
		t.Fatalf("R2 Content-Type = %q, want text/plain", r2ContentType)
	}
	if r2ContentLen != strconv.Itoa(len(payload)) {
		t.Fatalf("R2 Content-Length = %q, want %d", r2ContentLen, len(payload))
	}
	if r2IfNoneMatch != "*" {
		t.Fatalf("R2 If-None-Match = %q, want *", r2IfNoneMatch)
	}
	if r2CustomHdr != "base64digest==" {
		t.Fatalf("R2 X-Amz-Checksum-Sha256 = %q, want base64digest==", r2CustomHdr)
	}
	if !bytes.Equal(r2Body, payload) {
		t.Fatalf("R2 body mismatch: got %q want %q", string(r2Body), string(payload))
	}
}

func TestArtifactUpload_OversizedAndUnsafeFilesFailLocallyZeroNetworkCalls(t *testing.T) {
	var apiCalls atomic.Int32
	apiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		apiCalls.Add(1)
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer apiSrv.Close()

	c := newArtifactTestClient(t, apiSrv.URL)
	dir := t.TempDir()

	// 1. File > 5 MiB (5 MiB + 1 byte) fails locally with 0 network calls.
	bigPath := filepath.Join(dir, "too-big.bin")
	big := make([]byte, protocol.MaxArtifactBytes+1)
	if err := os.WriteFile(bigPath, big, 0o600); err != nil {
		t.Fatalf("WriteFile big: %v", err)
	}
	if _, err := c.UploadArtifact(context.Background(), bigPath); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("oversized file: err=%v, want ErrInvalidInput", err)
	}

	// 2. Symlink fails locally with 0 network calls.
	realPath := filepath.Join(dir, "real.txt")
	if err := os.WriteFile(realPath, []byte("ok"), 0o600); err != nil {
		t.Fatalf("WriteFile real: %v", err)
	}
	linkPath := filepath.Join(dir, "link.txt")
	if err := os.Symlink(realPath, linkPath); err != nil {
		if runtime.GOOS != "windows" {
			t.Fatalf("Symlink: %v", err)
		}
		t.Logf("skipping symlink upload check on Windows without symlink privilege: %v", err)
	} else {
		if _, err := c.UploadArtifact(context.Background(), linkPath); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("symlink file: err=%v, want ErrInvalidInput", err)
		}
	}

	// 3. Directory (non-regular) fails locally with 0 network calls.
	if _, err := c.UploadArtifact(context.Background(), dir); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("directory: err=%v, want ErrInvalidInput", err)
	}

	// 4. Path traversal '..' fails locally with 0 network calls.
	if _, err := c.UploadArtifact(context.Background(), filepath.Join(dir, "..", "escape.txt")); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("path traversal: err=%v, want ErrInvalidInput", err)
	}

	if apiCalls.Load() != 0 {
		t.Fatalf("expected 0 network calls for local validation failures, got %d", apiCalls.Load())
	}
}

func TestArtifactPresigned_RefusesCrossHostRedirect(t *testing.T) {
	const platJWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhbGljZSJ9.sig_redirect"

	var redirectTargetCalls atomic.Int32
	evilSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		redirectTargetCalls.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer evilSrv.Close()

	r2Srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, evilSrv.URL+"/stolen", http.StatusFound)
	}))
	defer r2Srv.Close()

	apiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/login":
			_ = json.NewEncoder(w).Encode(protocol.LoginResponse{
				Address: "alice@id.tokenbar.me", JWT: platJWT, JWTExpiresEpoch: time.Now().Unix() + 3600,
			})
		case "/artifacts":
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(protocol.CreateArtifactResponse{
				ID:            "art_redir",
				UploadURL:     r2Srv.URL + "/upload",
				UploadMethod:  "PUT",
				UploadHeaders: map[string]string{"Content-Type": "text/plain"},
			})
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer apiSrv.Close()

	dir := t.TempDir()
	src := filepath.Join(dir, "a.txt")
	if err := os.WriteFile(src, []byte("hello"), 0o600); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}
	c := newArtifactTestClient(t, apiSrv.URL)

	if _, err := c.UploadArtifact(context.Background(), src); err == nil {
		t.Fatalf("expected UploadArtifact to fail closed on 302 redirect")
	}
	outPath := filepath.Join(dir, "out.txt")
	if _, err := c.FetchPresignedToFile(context.Background(), r2Srv.URL+"/download", outPath, "", protocol.MaxArtifactBytes); err == nil {
		t.Fatalf("expected FetchPresignedToFile to fail closed on 302 redirect")
	}
	if redirectTargetCalls.Load() != 0 {
		t.Fatalf("redirect target was contacted %d times, want 0", redirectTargetCalls.Load())
	}
}

func TestFetchPresignedToFile_NoAuthSHA256VerifyBoundedAndAtomic(t *testing.T) {
	payload := []byte("verified artifact contents 1234567890")
	wantSHA := sha256Hex(payload)

	var gotAuth string
	r2Srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		switch r.URL.Path {
		case "/good":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(payload)
		case "/oversized":
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(make([]byte, 1024))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer r2Srv.Close()

	c := newArtifactTestClient(t, "https://tokenbar.me")
	dir := t.TempDir()

	// 1. Valid download + SHA-256 verification + 0600 permissions + no Authorization header.
	outGood := filepath.Join(dir, "good.bin")
	res, err := c.FetchPresignedToFile(context.Background(), r2Srv.URL+"/good", outGood, wantSHA, protocol.MaxArtifactBytes)
	if err != nil {
		t.Fatalf("FetchPresignedToFile good: %v", err)
	}
	if gotAuth != "" {
		t.Fatalf("SECURITY VIOLATION: Authorization header sent to R2 download_url: %q", gotAuth)
	}
	if res.SizeBytes != int64(len(payload)) || res.SHA256 != wantSHA {
		t.Fatalf("unexpected FetchResult: %+v", res)
	}
	gotBytes, err := os.ReadFile(outGood)
	if err != nil || !bytes.Equal(gotBytes, payload) {
		t.Fatalf("downloaded file mismatch: err=%v got=%q", err, string(gotBytes))
	}
	st, err := os.Stat(outGood)
	if err != nil {
		t.Fatalf("Stat outGood: %v", err)
	}
	if runtime.GOOS != "windows" && st.Mode().Perm() != 0o600 {
		t.Fatalf("file perm = %o, want 0600", st.Mode().Perm())
	}

	// 2. SHA-256 mismatch leaves no destination file and no temp files behind.
	outBad := filepath.Join(dir, "bad.bin")
	if _, err := c.FetchPresignedToFile(context.Background(), r2Srv.URL+"/good", outBad, strings.Repeat("0", 64), protocol.MaxArtifactBytes); err == nil {
		t.Fatalf("expected SHA-256 mismatch error")
	}
	if _, err := os.Lstat(outBad); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("outBad should not exist after SHA-256 mismatch, err=%v", err)
	}

	// 3. Oversized body (> maxBytes) fails cleanly without leaving files.
	outBig := filepath.Join(dir, "big.bin")
	if _, err := c.FetchPresignedToFile(context.Background(), r2Srv.URL+"/oversized", outBig, "", 512); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("oversized download: err=%v, want ErrInvalidInput", err)
	}
	if _, err := os.Lstat(outBig); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("outBig should not exist after oversized download, err=%v", err)
	}

	// 4. Symlink target is refused.
	symlinkOut := filepath.Join(dir, "sym.bin")
	if err := os.Symlink(outGood, symlinkOut); err != nil {
		if runtime.GOOS != "windows" {
			t.Fatalf("Symlink: %v", err)
		}
		t.Logf("skipping symlink download check on Windows without symlink privilege: %v", err)
	} else {
		if _, err := c.FetchPresignedToFile(context.Background(), r2Srv.URL+"/good", symlinkOut, wantSHA, protocol.MaxArtifactBytes); !errors.Is(err, ErrInvalidInput) {
			t.Fatalf("symlink output: err=%v, want ErrInvalidInput", err)
		}
	}

	// Verify no leftover .tokenbar-artifact-*.tmp files remain in dir.
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("ReadDir: %v", err)
	}
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".tokenbar-artifact-") {
			t.Fatalf("leftover temp file found: %s", e.Name())
		}
	}
}

func TestSanitizeArtifactFilename(t *testing.T) {
	cases := []struct {
		raw      string
		fallback string
		want     string
	}{
		{"report.pdf", "art_1", "report.pdf"},
		{"../../etc/passwd", "art_1", "passwd"},
		{`C:\Users\alice\..\..\evil.exe`, "art_1", "evil.exe"},
		{"../../.bashrc", "art_1", "bashrc"},
		{"..", "art_42", "art_42.bin"},
		{"", "art_42", "art_42.bin"},
		{"bad\x1b[31m\n\x00\u202ename.txt", "art_1", "bad[31mname.txt"},
		{"a:b/c\\d:e.txt", "art_1", "d_e.txt"},
	}
	for _, tc := range cases {
		if got := SanitizeArtifactFilename(tc.raw, tc.fallback); got != tc.want {
			t.Errorf("SanitizeArtifactFilename(%q, %q) = %q, want %q", tc.raw, tc.fallback, got, tc.want)
		}
	}
}
