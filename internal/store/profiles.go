package store

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

const (
	// DefaultProfileName is the default Tokenbar CLI profile name.
	DefaultProfileName = "default"

	// MaxUnixSocketPathBytes leaves safe margin below macOS's 104-byte sockaddr_un.sun_path ceiling (including NUL).
	MaxUnixSocketPathBytes = 100
)

var (
	profileNameRE = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,31}$`)

	// ErrInvalidProfileName indicates a profile name violated the strict allow-list.
	ErrInvalidProfileName = errors.New("invalid profile name")

	// ErrCredentialsExist indicates credentials.json already exists for the target profile.
	ErrCredentialsExist = errors.New("profile credentials already exist")
)

// ValidateProfileName enforces the strict allow-list ^[a-z0-9][a-z0-9_-]{0,31}$ (rejecting traversal and separators).
func ValidateProfileName(name string) error {
	if !profileNameRE.MatchString(name) {
		return fmt.Errorf("%w %q: must match ^[a-z0-9][a-z0-9_-]{0,31}$", ErrInvalidProfileName, name)
	}
	return nil
}

// ResolveProfileName applies profile precedence: --profile flag > TOKENBAR_PROFILE env > "default".
func ResolveProfileName(flagVal string, flagSet bool, envVal string) (string, error) {
	selected := DefaultProfileName
	if flagSet {
		selected = flagVal
	} else if trimmed := strings.TrimSpace(envVal); trimmed != "" {
		selected = trimmed
	}
	if err := ValidateProfileName(selected); err != nil {
		return "", err
	}
	return selected, nil
}

// DefaultBaseDir returns ~/.tokenbar (falling back to .tokenbar if home cannot be determined).
func DefaultBaseDir() string {
	home, err := os.UserHomeDir()
	if err != nil || strings.TrimSpace(home) == "" {
		return ".tokenbar"
	}
	return filepath.Join(home, ".tokenbar")
}

// ProfileDir returns <baseDir>/profiles/<profile> after strict profile name and containment checks.
func ProfileDir(baseDir, profile string) (string, error) {
	if strings.TrimSpace(baseDir) == "" {
		return "", errors.New("base directory is empty")
	}
	if err := ValidateProfileName(profile); err != nil {
		return "", err
	}
	profilesRoot := filepath.Join(filepath.Clean(baseDir), "profiles")
	dir := filepath.Join(profilesRoot, profile)
	rel, err := filepath.Rel(profilesRoot, dir)
	if err != nil || rel != profile || strings.ContainsAny(rel, `/\`) {
		return "", fmt.Errorf("%w %q: path escapes profiles directory", ErrInvalidProfileName, profile)
	}
	return dir, nil
}

// ProfileSocketPath returns a short deterministic UDS path for profileDir that stays under macOS's 104-byte limit:
// $XDG_RUNTIME_DIR/tokenbar/<sha256(abs_profile_dir)[:12]>.sock, falling back to
// /tmp/tokenbar-<uid>/<sha256(abs_profile_dir)[:12]>.sock when XDG_RUNTIME_DIR is unset or too long.
func ProfileSocketPath(profileDir string) (string, error) {
	return ProfileSocketPathWithEnv(profileDir, os.Getenv("XDG_RUNTIME_DIR"), os.Geteuid())
}

// ProfileSocketPathWithEnv computes the short UDS path using explicit XDG_RUNTIME_DIR and UID (for deterministic testing).
func ProfileSocketPathWithEnv(profileDir, xdgRuntimeDir string, uid int) (string, error) {
	trimmed := strings.TrimSpace(profileDir)
	if trimmed == "" {
		return "", errors.New("profile directory is required for socket path")
	}
	normDir, err := normalizeProfileDirForHash(trimmed)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256([]byte(normDir))
	sockFile := hex.EncodeToString(sum[:])[:12] + ".sock"

	if xdg := strings.TrimSpace(xdgRuntimeDir); xdg != "" && filepath.IsAbs(xdg) {
		cand := filepath.Join(filepath.Clean(xdg), "tokenbar", sockFile)
		if len(cand) <= MaxUnixSocketPathBytes {
			return cand, nil
		}
	}
	return filepath.Join("/tmp", fmt.Sprintf("tokenbar-%d", uid), sockFile), nil
}

func normalizeProfileDirForHash(profileDir string) (string, error) {
	absDir, err := filepath.Abs(profileDir)
	if err != nil {
		return "", fmt.Errorf("resolve profile dir: %w", err)
	}
	absDir = filepath.Clean(absDir)
	if resolved, err := filepath.EvalSymlinks(absDir); err == nil {
		return filepath.Clean(resolved), nil
	}
	// Resolve the deepest existing ancestor so non-existent leaves under symlinked roots
	// (e.g. macOS /tmp vs /private/tmp) hash identically before and after directory creation.
	var tail []string
	cur := absDir
	for {
		parent := filepath.Dir(cur)
		if parent == cur {
			break
		}
		tail = append(tail, filepath.Base(cur))
		cur = parent
		if resolved, err := filepath.EvalSymlinks(cur); err == nil {
			parts := make([]string, 0, 1+len(tail))
			parts = append(parts, filepath.Clean(resolved))
			for i := len(tail) - 1; i >= 0; i-- {
				parts = append(parts, tail[i])
			}
			return filepath.Clean(filepath.Join(parts...)), nil
		}
	}
	return absDir, nil
}

// EnsureRuntimeSocketDir creates and secures the 0700 runtime socket directory, rejecting symlinks and wrong owners.
func EnsureRuntimeSocketDir(sockPath string) error {
	dir := filepath.Dir(sockPath)
	if err := EnsureSecureDir(dir); err != nil {
		return err
	}
	if err := verifyOwnedDir(dir); err != nil {
		return err
	}
	return os.Chmod(dir, 0o700)
}

// CheckCredentialsOverwrite fails fast if path already exists and force is false, returning the existing address.
func CheckCredentialsOverwrite(path string, force bool) (existingAddr string, exists bool, err error) {
	st, statErr := os.Lstat(path)
	if statErr != nil {
		if errors.Is(statErr, os.ErrNotExist) {
			return "", false, nil
		}
		return "", false, fmt.Errorf("stat credentials %s: %w", path, statErr)
	}
	if st.IsDir() {
		return "", true, fmt.Errorf("credentials path %s is a directory", path)
	}
	if st.Mode()&os.ModeSymlink != 0 {
		return "", true, fmt.Errorf("refused credentials symlink at %s", path)
	}

	creds, loadErr := LoadCredentials(path)
	if loadErr == nil && creds != nil && creds.Address != "" {
		existingAddr = creds.Address
	} else {
		existingAddr = "<unreadable>"
	}
	if !force {
		return existingAddr, true, fmt.Errorf(
			"%w: target profile is already registered as %s (%s); pass --force to overwrite (existing credentials will be backed up to .bak.<ts>) or choose another profile with --profile <name>",
			ErrCredentialsExist, existingAddr, path,
		)
	}
	return existingAddr, true, nil
}

// CredentialsLock holds a per-profile exclusive flock on credentials.lock to serialize
// register and auth import operations (overwrite check -> backup -> remote register -> atomic save).
type CredentialsLock struct {
	mu       sync.Mutex
	file     *os.File
	path     string
	released bool
}

// AcquireCredentialsLock acquires a blocking exclusive flock on <dir(credsPath)>/credentials.lock.
func AcquireCredentialsLock(credsPath string) (*CredentialsLock, error) {
	credsPath = strings.TrimSpace(credsPath)
	if credsPath == "" {
		return nil, errors.New("credentials path is required")
	}
	dir := filepath.Dir(credsPath)
	if err := EnsureSecureDir(dir); err != nil {
		return nil, fmt.Errorf("create credentials dir: %w", err)
	}
	lockPath := filepath.Join(dir, "credentials.lock")
	if err := refuseSymlinkOrDir(lockPath); err != nil {
		return nil, err
	}
	lockFile, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, fmt.Errorf("open credentials lock %s: %w", lockPath, err)
	}
	_ = lockFile.Chmod(0o600)
	if err := flockExclusiveBlocking(lockFile); err != nil {
		_ = lockFile.Close()
		return nil, fmt.Errorf("acquire credentials lock %s: %w", lockPath, err)
	}
	return &CredentialsLock{
		file: lockFile,
		path: lockPath,
	}, nil
}

// AcquireProfileLifecycleLock acquires a per-profile exclusive flock stored OUTSIDE profileDir
// (at <baseDir>/.locks/<name>.lock) so `register`, `profile import`, and `profile remove` never race
// and removing profileDir never unlinks the active coordination lockfile.
// If profileDir is not under a `profiles/<name>` layout (e.g. an isolated custom --state-dir),
// returns a no-op lock (nil, nil) and callers rely on AcquireCredentialsLock.
func AcquireProfileLifecycleLock(profileDir string) (*CredentialsLock, error) {
	cleanDir := filepath.Clean(strings.TrimSpace(profileDir))
	if cleanDir == "" || cleanDir == "." {
		return nil, nil
	}
	parent := filepath.Dir(cleanDir)
	if filepath.Base(parent) != "profiles" {
		return nil, nil
	}
	name := filepath.Base(cleanDir)
	if err := ValidateProfileName(name); err != nil {
		return nil, err
	}
	baseDir := filepath.Dir(parent)
	if strings.TrimSpace(baseDir) == "" || baseDir == "." {
		return nil, nil
	}
	locksDir := filepath.Join(baseDir, ".locks")
	if err := EnsureSecureDir(locksDir); err != nil {
		return nil, fmt.Errorf("create profile locks dir: %w", err)
	}
	lockPath := filepath.Join(locksDir, name+".lock")
	if err := refuseSymlinkOrDir(lockPath); err != nil {
		return nil, err
	}
	lockFile, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, fmt.Errorf("open profile lifecycle lock %s: %w", lockPath, err)
	}
	_ = lockFile.Chmod(0o600)
	if err := flockExclusiveBlocking(lockFile); err != nil {
		_ = lockFile.Close()
		return nil, fmt.Errorf("acquire profile lifecycle lock %s: %w", lockPath, err)
	}
	return &CredentialsLock{
		file: lockFile,
		path: lockPath,
	}, nil
}

// Release unlocks and closes the per-profile credentials lock (idempotent).
func (l *CredentialsLock) Release() error {
	if l == nil {
		return nil
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.released {
		return nil
	}
	l.released = true
	flockUnlock(l.file)
	return l.file.Close()
}

// VerifyCredentialsDirWritable confirms the credentials directory is secure and accepts atomic temp-file writes
// before performing an irreversible remote POST /register.
func VerifyCredentialsDirWritable(credsPath string) error {
	credsPath = strings.TrimSpace(credsPath)
	if credsPath == "" {
		return errors.New("credentials path is required")
	}
	if err := refuseSymlinkOrDir(credsPath); err != nil {
		return err
	}
	dir := filepath.Dir(credsPath)
	if err := EnsureSecureDir(dir); err != nil {
		return fmt.Errorf("prepare credentials dir: %w", err)
	}
	probe, err := os.CreateTemp(dir, ".write-probe-*")
	if err != nil {
		return fmt.Errorf("credentials directory %s is not writable: %w", dir, err)
	}
	probePath := probe.Name()
	_ = probe.Chmod(0o600)
	_ = probe.Close()
	_ = os.Remove(probePath)
	return nil
}

// SavePendingCredentialsRecovery persists newly registered credentials to a 0600 recovery file
// (`credentials.pending.<ts>.json`) when saving to credsPath fails after remote registration succeeded.
// Never logs or returns secret token material in error messages.
func SavePendingCredentialsRecovery(credsPath string, creds Credentials) (string, error) {
	if creds.Origin == "" || creds.Address == "" || creds.MasterToken == "" {
		return "", errors.New("credentials require non-empty origin, address, and master_token")
	}
	payload, err := json.Marshal(creds)
	if err != nil {
		return "", fmt.Errorf("marshal recovery credentials: %w", err)
	}
	payload = append(payload, '\n')

	ts := time.Now().Unix()
	tryDir := func(dir string) (string, error) {
		if err := EnsureSecureDir(dir); err != nil {
			return "", err
		}
		if err := verifyOwnedDir(dir); err != nil {
			return "", err
		}
		for i := 0; i < 100; i++ {
			name := fmt.Sprintf("credentials.pending.%d.json", ts)
			if i > 0 {
				name = fmt.Sprintf("credentials.pending.%d.%d.json", ts, i)
			}
			cand := filepath.Join(dir, name)
			if _, statErr := os.Lstat(cand); errors.Is(statErr, os.ErrNotExist) {
				if err := WritePrivateFileAtomic(cand, payload); err != nil {
					return "", err
				}
				return cand, nil
			}
		}
		return "", fmt.Errorf("failed to allocate unique recovery filename in %s", dir)
	}

	// First try the profile directory alongside credentials.json.
	if primaryDir := filepath.Dir(strings.TrimSpace(credsPath)); primaryDir != "" && primaryDir != "." {
		if recPath, err := tryDir(primaryDir); err == nil {
			return recPath, nil
		}
	}
	// Fallback to a dedicated 0700 user-owned recovery directory under os.TempDir().
	fallbackDir := filepath.Join(os.TempDir(), fmt.Sprintf("tokenbar-recovery-%d", os.Geteuid()))
	return tryDir(fallbackDir)
}

// BackupCredentials creates a 0600 backup copy at <path>.bak.<unix_ts> (avoiding collisions) before overwriting.
func BackupCredentials(path string) (string, error) {
	if err := refuseSymlinkOrDir(path); err != nil {
		return "", err
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return "", fmt.Errorf("read existing credentials for backup: %w", err)
	}
	ts := time.Now().Unix()
	for i := 0; i < 100; i++ {
		var cand string
		if i == 0 {
			cand = fmt.Sprintf("%s.bak.%d", path, ts)
		} else {
			cand = fmt.Sprintf("%s.bak.%d.%d", path, ts, i)
		}
		if _, err := os.Lstat(cand); errors.Is(err, os.ErrNotExist) {
			if err := WritePrivateFileAtomic(cand, data); err != nil {
				return "", fmt.Errorf("write credentials backup %s: %w", cand, err)
			}
			return cand, nil
		}
	}
	return "", fmt.Errorf("failed to allocate unique backup filename for %s", path)
}
