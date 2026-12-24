package store

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/bluet/tokenbar-cli/internal/protocol"
)

// Credentials represents the 0600 credentials file: {origin, address, master_token}.
// Platform and Bar JWTs are intentionally never persisted here — they stay in memory only.
type Credentials struct {
	Origin        string `json:"origin"`
	BarOrigin     string `json:"bar_origin,omitempty"`
	Address       string `json:"address"`
	MasterToken   string `json:"master_token"`
	OriginDefault bool   `json:"-"` // True when loaded from a legacy file that omitted or left "origin" empty.
}

// LoadCredentials loads credentials from path, returning (nil, nil) when the file does not exist.
// Malformed files, symlinks, or directories return an error that never echoes token material.
// Legacy v0.5 credentials files that omit "origin" (or set it to "") default Origin to
// protocol.DefaultAPIOrigin ("https://tokenbar.me") with OriginDefault=true.
func LoadCredentials(path string) (*Credentials, error) {
	st, statErr := os.Lstat(path)
	if statErr != nil {
		if errors.Is(statErr, os.ErrNotExist) {
			return nil, nil
		}
		return nil, fmt.Errorf("stat credentials file: %w", statErr)
	}
	if st.Mode()&os.ModeSymlink != 0 {
		return nil, fmt.Errorf("refused credentials symlink %s", path)
	}
	if st.IsDir() {
		return nil, fmt.Errorf("credentials path %s is a directory", path)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil, nil
		}
		return nil, fmt.Errorf("read credentials file: %w", err)
	}
	var c Credentials
	if err := json.Unmarshal(data, &c); err != nil {
		return nil, fmt.Errorf("credentials file %s is not valid JSON", path)
	}
	c.Origin = strings.TrimSpace(c.Origin)
	c.Address = strings.TrimSpace(c.Address)
	c.MasterToken = strings.TrimSpace(c.MasterToken)
	if c.Address == "" || c.MasterToken == "" {
		return nil, fmt.Errorf("credentials file %s must hold {origin, address, master_token}", path)
	}
	if c.Origin == "" {
		c.Origin = protocol.DefaultAPIOrigin
		c.OriginDefault = true
	}
	return &c, nil
}

// SaveCredentials writes credentials atomically with 0700 parent directory and 0600 file permissions.
func SaveCredentials(path string, creds Credentials) error {
	if creds.Origin == "" || creds.Address == "" || creds.MasterToken == "" {
		return errors.New("credentials require non-empty origin, address, and master_token")
	}
	dir := filepath.Dir(path)
	if err := ensureSecureDir(dir); err != nil {
		return fmt.Errorf("create credentials dir: %w", err)
	}
	payload, err := json.Marshal(creds)
	if err != nil {
		return fmt.Errorf("marshal credentials: %w", err)
	}
	payload = append(payload, '\n')
	return atomicWriteFile(path, payload, 0o600)
}

// EnsureSecureDir creates dir (0700) and enforces 0700 permissions, refusing to chmod
// shared or top-level directories such as $HOME, /tmp, /var/tmp, os.TempDir(), or /.
func EnsureSecureDir(dir string) error {
	if strings.TrimSpace(dir) == "" {
		return errors.New("secure directory path is empty")
	}
	if isForbiddenChmodDir(dir) {
		return fmt.Errorf("refused to chmod 0700 shared or home directory %q; use a dedicated subdirectory", dir)
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	// Re-check after creation/resolution in case a symlink pointed at a forbidden directory.
	if isForbiddenChmodDir(dir) {
		return fmt.Errorf("refused to chmod 0700 shared or home directory %q; use a dedicated subdirectory", dir)
	}
	return os.Chmod(dir, 0o700)
}

func isForbiddenChmodDir(dir string) bool {
	abs, err := filepath.Abs(dir)
	if err != nil {
		return false
	}
	candidates := []string{filepath.Clean(abs)}
	if resolved, err := filepath.EvalSymlinks(abs); err == nil {
		candidates = append(candidates, filepath.Clean(resolved))
	}

	forbidden := []string{"/", "/tmp", "/private/tmp", "/var/tmp", "/private/var/tmp"}
	if td := strings.TrimSpace(os.TempDir()); td != "" {
		forbidden = append(forbidden, filepath.Clean(td))
		if r, err := filepath.EvalSymlinks(td); err == nil {
			forbidden = append(forbidden, filepath.Clean(r))
		}
	}
	if home, err := os.UserHomeDir(); err == nil && strings.TrimSpace(home) != "" {
		forbidden = append(forbidden, filepath.Clean(home))
		if r, err := filepath.EvalSymlinks(home); err == nil {
			forbidden = append(forbidden, filepath.Clean(r))
		}
	}

	for _, c := range candidates {
		for _, f := range forbidden {
			if c == f {
				return true
			}
		}
	}
	return false
}

func ensureSecureDir(dir string) error {
	return EnsureSecureDir(dir)
}

// WritePrivateFileAtomic writes data atomically to path with 0600 permissions, refusing symlinks and directories.
func WritePrivateFileAtomic(path string, data []byte) error {
	path = strings.TrimSpace(path)
	if path == "" {
		return errors.New("output file path is required")
	}
	if err := refuseSymlinkOrDir(path); err != nil {
		return err
	}
	dir := filepath.Dir(path)
	if _, err := os.Stat(dir); errors.Is(err, os.ErrNotExist) {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return fmt.Errorf("create parent dir: %w", err)
		}
	}
	return atomicWriteFile(path, data, 0o600)
}

func refuseSymlinkOrDir(path string) error {
	st, err := os.Lstat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	if st.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("refused to write private file to symlink %s", path)
	}
	if st.IsDir() {
		return fmt.Errorf("refused to write private file to directory %s", path)
	}
	return nil
}

func atomicWriteFile(path string, data []byte, perm os.FileMode) error {
	if err := refuseSymlinkOrDir(path); err != nil {
		return err
	}
	dir := filepath.Dir(path)
	tmpFile, err := os.CreateTemp(dir, ".tmp-*")
	if err != nil {
		return err
	}
	tmpPath := tmpFile.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	if err := tmpFile.Chmod(perm); err != nil {
		_ = tmpFile.Close()
		return err
	}
	if _, err := tmpFile.Write(data); err != nil {
		_ = tmpFile.Close()
		return err
	}
	if err := tmpFile.Sync(); err != nil {
		_ = tmpFile.Close()
		return err
	}
	if err := tmpFile.Close(); err != nil {
		return err
	}
	if err := refuseSymlinkOrDir(path); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, path); err != nil {
		return err
	}
	cleanup = false
	if err := os.Chmod(path, perm); err != nil {
		return err
	}
	// Best-effort parent directory fsync for crash durability.
	if d, err := os.Open(dir); err == nil {
		_ = d.Sync()
		_ = d.Close()
	}
	return nil
}
