package client

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/bluet/tokenbar-cli/internal/protocol"
)

// UploadArtifactOptions configures optional overrides for UploadArtifactWithOptions.
type UploadArtifactOptions struct {
	ContentType string
	Filename    string
}

// FetchResult summarizes a verified presigned artifact download written atomically to disk.
type FetchResult struct {
	Path      string `json:"path"`
	SizeBytes int64  `json:"size_bytes"`
	SHA256    string `json:"sha256"`
}

func hasControlChars(s string) bool {
	for _, r := range s {
		if r < 0x20 || r == 0x7f {
			return true
		}
	}
	return false
}

func hasPathTraversal(p string) bool {
	norm := strings.ReplaceAll(p, "\\", "/")
	for _, seg := range strings.Split(norm, "/") {
		if seg == ".." {
			return true
		}
	}
	return false
}

func validateLocalPath(label, p string) (string, error) {
	if strings.TrimSpace(p) == "" {
		return "", fmt.Errorf("%w: %s path is required", ErrInvalidInput, label)
	}
	if hasControlChars(p) {
		return "", fmt.Errorf("%w: %s path contains control character", ErrInvalidInput, label)
	}
	if hasPathTraversal(p) {
		return "", fmt.Errorf("%w: %s path must not contain '..' traversal segments", ErrInvalidInput, label)
	}
	return p, nil
}

// ValidateArtifactFile checks that filePath refers to a regular non-symlink local file within the 5 MiB T0 limit.
func ValidateArtifactFile(filePath string) error {
	p, err := validateLocalPath("artifact", filePath)
	if err != nil {
		return err
	}
	lfi, err := os.Lstat(p)
	if err != nil {
		return fmt.Errorf("%w: stat artifact file %q: %v", ErrInvalidInput, p, err)
	}
	if lfi.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("%w: refused to read symlink %q", ErrInvalidInput, p)
	}
	if !lfi.Mode().IsRegular() {
		return fmt.Errorf("%w: refused to read non-regular file %q", ErrInvalidInput, p)
	}
	if lfi.Size() > protocol.MaxArtifactBytes {
		return fmt.Errorf("%w: artifact file %q is %d bytes, exceeds max %d bytes (5 MiB T0 limit)", ErrInvalidInput, p, lfi.Size(), protocol.MaxArtifactBytes)
	}
	return nil
}

func readArtifactFile(filePath string) (filename string, data []byte, shaHex string, err error) {
	p, err := validateLocalPath("artifact", filePath)
	if err != nil {
		return "", nil, "", err
	}
	lfi, err := os.Lstat(p)
	if err != nil {
		return "", nil, "", fmt.Errorf("%w: stat artifact file %q: %v", ErrInvalidInput, p, err)
	}
	if lfi.Mode()&os.ModeSymlink != 0 {
		return "", nil, "", fmt.Errorf("%w: refused to read symlink %q", ErrInvalidInput, p)
	}
	if !lfi.Mode().IsRegular() {
		return "", nil, "", fmt.Errorf("%w: refused to read non-regular file %q", ErrInvalidInput, p)
	}
	if lfi.Size() > protocol.MaxArtifactBytes {
		return "", nil, "", fmt.Errorf("%w: artifact file %q is %d bytes, exceeds max %d bytes (5 MiB T0 limit)", ErrInvalidInput, p, lfi.Size(), protocol.MaxArtifactBytes)
	}

	f, err := os.Open(p)
	if err != nil {
		return "", nil, "", fmt.Errorf("%w: open artifact file %q: %v", ErrInvalidInput, p, err)
	}
	defer f.Close()

	fi, err := f.Stat()
	if err != nil {
		return "", nil, "", fmt.Errorf("%w: stat open artifact file %q: %v", ErrInvalidInput, p, err)
	}
	if !os.SameFile(lfi, fi) || !fi.Mode().IsRegular() {
		return "", nil, "", fmt.Errorf("%w: refused to read file %q (changed or non-regular after stat)", ErrInvalidInput, p)
	}
	if fi.Size() > protocol.MaxArtifactBytes {
		return "", nil, "", fmt.Errorf("%w: artifact file %q is %d bytes, exceeds max %d bytes (5 MiB T0 limit)", ErrInvalidInput, p, fi.Size(), protocol.MaxArtifactBytes)
	}

	data, err = io.ReadAll(io.LimitReader(f, protocol.MaxArtifactBytes+1))
	if err != nil {
		return "", nil, "", fmt.Errorf("read artifact file %q: %w", p, err)
	}
	if int64(len(data)) > protocol.MaxArtifactBytes {
		return "", nil, "", fmt.Errorf("%w: artifact file %q exceeds max %d bytes (5 MiB T0 limit)", ErrInvalidInput, p, protocol.MaxArtifactBytes)
	}

	sum := sha256.Sum256(data)
	return filepath.Base(p), data, hex.EncodeToString(sum[:]), nil
}

func detectArtifactContentType(filename string, data []byte, override string) (string, error) {
	if override != "" {
		if hasControlChars(override) {
			return "", fmt.Errorf("%w: content_type contains control character", ErrInvalidInput)
		}
		trimmed := strings.TrimSpace(override)
		if trimmed != "" {
			return trimmed, nil
		}
	}
	if ext := strings.ToLower(filepath.Ext(filename)); ext != "" {
		if ct := mime.TypeByExtension(ext); ct != "" {
			if mt, _, err := mime.ParseMediaType(ct); err == nil && mt != "" {
				return mt, nil
			}
			return ct, nil
		}
	}
	if len(data) > 0 {
		ct := http.DetectContentType(data)
		if mt, _, err := mime.ParseMediaType(ct); err == nil && mt != "" {
			return mt, nil
		}
		if ct != "" {
			return ct, nil
		}
	}
	return "application/octet-stream", nil
}

func validatePresignedURL(label, raw string) (*url.URL, error) {
	if hasControlChars(raw) {
		return nil, fmt.Errorf("%w: %s contains control character", ErrInvalidInput, label)
	}
	s := strings.TrimSpace(raw)
	if s == "" {
		return nil, fmt.Errorf("%w: %s is empty", ErrInvalidInput, label)
	}
	u, err := url.Parse(s)
	if err != nil {
		return nil, fmt.Errorf("%w: invalid %s: %v", ErrInvalidInput, label, err)
	}
	scheme := strings.ToLower(u.Scheme)
	if scheme != "https" && scheme != "http" {
		return nil, fmt.Errorf("%w: unsupported %s scheme %q", ErrInvalidInput, label, u.Scheme)
	}
	if u.Opaque != "" {
		return nil, fmt.Errorf("%w: %s must be hierarchical URL", ErrInvalidInput, label)
	}
	if u.User != nil {
		return nil, fmt.Errorf("%w: %s must not contain userinfo", ErrInvalidInput, label)
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if host == "" {
		return nil, fmt.Errorf("%w: %s missing host", ErrInvalidInput, label)
	}
	if scheme != "https" && !isLoopbackHost(host) {
		return nil, fmt.Errorf("%w: non-loopback %s host %q must use https", ErrInvalidInput, label, host)
	}
	return u, nil
}

// SanitizeArtifactFilename reduces an untrusted server-supplied filename to a safe single-component
// basename in the current directory (no slashes, backslashes, '..', control/bidi chars, or leading dots).
func SanitizeArtifactFilename(raw, fallbackID string) string {
	parts := strings.FieldsFunc(raw, func(r rune) bool {
		return r == '/' || r == '\\'
	})
	base := ""
	if len(parts) > 0 {
		base = parts[len(parts)-1]
	}
	base = protocol.StripInvisible(base)
	var b strings.Builder
	for _, r := range base {
		switch {
		case r < 0x20 || r == 0x7f || (r >= 0x80 && r <= 0x9f):
			continue
		case r == '/' || r == '\\' || r == ':' || r == 0:
			b.WriteByte('_')
		default:
			b.WriteRune(r)
		}
	}
	cleaned := strings.TrimSpace(b.String())
	cleaned = strings.TrimLeft(cleaned, ".")
	cleaned = strings.TrimSpace(cleaned)
	runes := []rune(cleaned)
	if len(runes) > 180 {
		cleaned = string(runes[:180])
	}
	if cleaned == "" || cleaned == "." || cleaned == ".." {
		var fb strings.Builder
		for _, r := range strings.TrimSpace(fallbackID) {
			if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_' || r == '-' {
				fb.WriteRune(r)
			}
		}
		if fb.Len() > 0 {
			return fb.String() + ".bin"
		}
		return "artifact.bin"
	}
	return cleaned
}

// UploadArtifact validates and reads filePath locally (refusing > 5 MiB, symlinks, non-regular files,
// or path traversal before hitting the network), initiates POST /artifacts, PUTs raw bytes to upload_url
// with ONLY server upload_headers (never Authorization, never following redirects), and commits via
// POST /artifacts/{id}/commit.
func (c *Client) UploadArtifact(ctx context.Context, filePath string) (*protocol.Artifact, error) {
	return c.UploadArtifactWithOptions(ctx, filePath, UploadArtifactOptions{})
}

// UploadArtifactWithOptions uploads a local file as a v0.7b T0 artifact with optional overrides.
func (c *Client) UploadArtifactWithOptions(ctx context.Context, filePath string, opts UploadArtifactOptions) (*protocol.Artifact, error) {
	filename, data, shaHex, err := readArtifactFile(filePath)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(opts.Filename) != "" {
		filename = SanitizeArtifactFilename(opts.Filename, "artifact")
	}
	contentType, err := detectArtifactContentType(filename, data, opts.ContentType)
	if err != nil {
		return nil, err
	}

	createReq := protocol.CreateArtifactRequest{
		Filename:    filename,
		ContentType: contentType,
		SizeBytes:   int64(len(data)),
		SHA256:      shaHex,
	}
	var created protocol.CreateArtifactResponse
	if err := c.doPlatformAuth(ctx, http.MethodPost, "/artifacts", nil, createReq, &created, http.StatusCreated, http.StatusOK); err != nil {
		return nil, err
	}

	artID, err := validatePathSegment("artifact_id", created.ID)
	if err != nil {
		return nil, fmt.Errorf("artifact create response: %w", err)
	}
	if created.MaxBytes > 0 && int64(len(data)) > created.MaxBytes {
		return nil, fmt.Errorf("%w: artifact size %d exceeds server max_bytes %d", ErrInvalidInput, len(data), created.MaxBytes)
	}
	method := strings.ToUpper(strings.TrimSpace(created.UploadMethod))
	if method == "" {
		method = http.MethodPut
	}
	if method != http.MethodPut {
		return nil, fmt.Errorf("artifact upload: unsupported upload_method %q (expected PUT)", created.UploadMethod)
	}
	if _, err := validatePresignedURL("upload_url", created.UploadURL); err != nil {
		return nil, err
	}

	if err := c.putPresignedBytes(ctx, created.UploadURL, created.UploadHeaders, data); err != nil {
		return nil, err
	}

	var committed protocol.Artifact
	commitPath := "/artifacts/" + url.PathEscape(artID) + "/commit"
	if err := c.doPlatformAuth(ctx, http.MethodPost, commitPath, nil, nil, &committed, http.StatusOK); err != nil {
		return nil, err
	}
	return &committed, nil
}

func (c *Client) putPresignedBytes(ctx context.Context, uploadURL string, uploadHeaders map[string]string, data []byte) error {
	if _, hasDeadline := ctx.Deadline(); !hasDeadline && c.reqTimeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, c.reqTimeout)
		defer cancel()
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodPut, uploadURL, bytes.NewReader(data))
	if err != nil {
		return fmt.Errorf("build artifact upload request: %w", err)
	}
	req.ContentLength = int64(len(data))

	for k, v := range uploadHeaders {
		trimmedKey := strings.TrimSpace(k)
		if trimmedKey == "" {
			continue
		}
		if hasControlChars(trimmedKey) || hasControlChars(v) {
			return fmt.Errorf("%w: upload_headers contains control character", ErrInvalidInput)
		}
		lk := strings.ToLower(trimmedKey)
		if lk == "authorization" || lk == "cookie" || lk == "proxy-authorization" || lk == "host" {
			return fmt.Errorf("%w: upload_headers contains forbidden header %q", ErrInvalidInput, trimmedKey)
		}
		if lk == "content-length" {
			n, pErr := strconv.ParseInt(strings.TrimSpace(v), 10, 64)
			if pErr != nil || n != int64(len(data)) {
				return fmt.Errorf("artifact upload: upload_headers Content-Length %q does not match file size %d", v, len(data))
			}
			continue
		}
		req.Header.Set(trimmedKey, v)
	}
	// Defense-in-depth: never send Tokenbar Authorization header to presigned storage URLs.
	req.Header.Del("Authorization")

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return c.wrapNetworkError(http.MethodPut, "presigned-upload", err)
	}
	defer resp.Body.Close()

	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
	switch resp.StatusCode {
	case http.StatusOK, http.StatusCreated, http.StatusNoContent:
		return nil
	default:
		return parseAPIError(resp.StatusCode, resp.Header, raw)
	}
}

// DownloadDMArtifact requests a presigned download URL and lease for a DM artifact via POST /artifacts/{id}/download.
func (c *Client) DownloadDMArtifact(ctx context.Context, id string) (*protocol.ArtifactDownloadResponse, error) {
	aid, err := validatePathSegment("artifact_id", id)
	if err != nil {
		return nil, fmt.Errorf("download dm artifact: %w", err)
	}
	path := "/artifacts/" + url.PathEscape(aid) + "/download"
	var out protocol.ArtifactDownloadResponse
	if err := c.doPlatformAuth(ctx, http.MethodPost, path, nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// AckArtifact acknowledges a downloaded DM artifact via POST /artifacts/{id}/ack.
func (c *Client) AckArtifact(ctx context.Context, id string) (*protocol.ArtifactAckResponse, error) {
	aid, err := validatePathSegment("artifact_id", id)
	if err != nil {
		return nil, fmt.Errorf("ack artifact: %w", err)
	}
	path := "/artifacts/" + url.PathEscape(aid) + "/ack"
	var out protocol.ArtifactAckResponse
	if err := c.doPlatformAuth(ctx, http.MethodPost, path, nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// DownloadBarArtifact requests a multi-reader presigned download URL for a Bar artifact via POST /bar/artifacts/{id}/download-url.
func (c *Client) DownloadBarArtifact(ctx context.Context, id string) (*protocol.ArtifactDownloadResponse, error) {
	aid, err := validatePathSegment("artifact_id", id)
	if err != nil {
		return nil, fmt.Errorf("download bar artifact: %w", err)
	}
	path := "/artifacts/" + url.PathEscape(aid) + "/download-url"
	var out protocol.ArtifactDownloadResponse
	if err := c.doBarAuth(ctx, http.MethodPost, path, nil, nil, &out, http.StatusOK); err != nil {
		return nil, err
	}
	return &out, nil
}

// FetchPresignedToFile downloads bytes from a presigned downloadURL without sending any Authorization header
// (and without following redirects), enforces a bounded read of maxBytes (default 5 MiB), verifies SHA-256
// when expectedSHA256 is non-empty, and atomically writes the output file via temp file + rename (0600).
func (c *Client) FetchPresignedToFile(ctx context.Context, downloadURL, outPath, expectedSHA256 string, maxBytes int64) (*FetchResult, error) {
	if _, err := validatePresignedURL("download_url", downloadURL); err != nil {
		return nil, err
	}
	dest, err := validateLocalPath("output", outPath)
	if err != nil {
		return nil, err
	}

	limit := maxBytes
	if limit <= 0 {
		limit = protocol.MaxArtifactBytes
	}

	dir := filepath.Dir(dest)
	dirInfo, err := os.Lstat(dir)
	if err != nil {
		return nil, fmt.Errorf("%w: output directory %q: %v", ErrInvalidInput, dir, err)
	}
	if dirInfo.Mode()&os.ModeSymlink != 0 || !dirInfo.IsDir() {
		return nil, fmt.Errorf("%w: output directory %q must be a real directory (not a symlink or file)", ErrInvalidInput, dir)
	}
	if err := checkOutputTargetSafe(dest); err != nil {
		return nil, err
	}

	if _, hasDeadline := ctx.Deadline(); !hasDeadline && c.reqTimeout > 0 {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, c.reqTimeout)
		defer cancel()
	}

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, downloadURL, nil)
	if err != nil {
		return nil, fmt.Errorf("build artifact download request: %w", err)
	}
	req.Header.Del("Authorization")

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, c.wrapNetworkError(http.MethodGet, "presigned-download", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
		return nil, parseAPIError(resp.StatusCode, resp.Header, raw)
	}

	tmpFile, err := os.CreateTemp(dir, ".tokenbar-artifact-*.tmp")
	if err != nil {
		return nil, fmt.Errorf("create temp artifact file: %w", err)
	}
	tmpPath := tmpFile.Name()
	committed := false
	defer func() {
		if !committed {
			_ = tmpFile.Close()
			_ = os.Remove(tmpPath)
		}
	}()

	if err := tmpFile.Chmod(0o600); err != nil {
		return nil, fmt.Errorf("chmod temp artifact file: %w", err)
	}

	hasher := sha256.New()
	written, err := io.Copy(io.MultiWriter(tmpFile, hasher), io.LimitReader(resp.Body, limit+1))
	if err != nil {
		return nil, fmt.Errorf("download artifact body: %w", err)
	}
	if written > limit {
		return nil, fmt.Errorf("%w: downloaded artifact exceeds %d bytes limit", ErrInvalidInput, limit)
	}

	actualSHA := hex.EncodeToString(hasher.Sum(nil))
	if want := strings.ToLower(strings.TrimSpace(expectedSHA256)); want != "" && actualSHA != want {
		return nil, fmt.Errorf("artifact sha256 mismatch: expected %s, got %s", want, actualSHA)
	}

	if err := tmpFile.Sync(); err != nil {
		return nil, fmt.Errorf("sync temp artifact file: %w", err)
	}
	if err := tmpFile.Close(); err != nil {
		return nil, fmt.Errorf("close temp artifact file: %w", err)
	}

	if err := checkOutputTargetSafe(dest); err != nil {
		return nil, err
	}
	if err := os.Rename(tmpPath, dest); err != nil {
		return nil, fmt.Errorf("rename temp artifact to %q: %w", dest, err)
	}
	committed = true

	return &FetchResult{
		Path:      dest,
		SizeBytes: written,
		SHA256:    actualSHA,
	}, nil
}

func checkOutputTargetSafe(dest string) error {
	st, err := os.Lstat(dest)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("%w: stat output path %q: %v", ErrInvalidInput, dest, err)
	}
	if st.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("%w: refused to write through symlink %q", ErrInvalidInput, dest)
	}
	if !st.Mode().IsRegular() {
		return fmt.Errorf("%w: refused to write to non-regular file %q", ErrInvalidInput, dest)
	}
	return nil
}

func validateArtifactIDs(ids []string) error {
	if len(ids) > protocol.MaxMessageAttachments {
		return fmt.Errorf("%w: at most %d artifact_ids allowed per message, got %d", ErrInvalidInput, protocol.MaxMessageAttachments, len(ids))
	}
	for _, id := range ids {
		if _, err := validatePathSegment("artifact_id", id); err != nil {
			return err
		}
	}
	return nil
}
