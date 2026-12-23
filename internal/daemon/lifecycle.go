package daemon

import (
	"context"
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/bluet/tokenbar-cli/internal/ipc"
	"github.com/bluet/tokenbar-cli/internal/protocol"
	"github.com/bluet/tokenbar-cli/internal/store"
)

var (
	errLockBusy = errors.New("lock held by another process")

	// ErrAlreadyRunning indicates another live tokenbar daemon instance already holds the lockfile.
	ErrAlreadyRunning = errors.New("tokenbar daemon is already running")

	// ErrDaemonNotRunning indicates no daemon is listening on the expected socket
	// (socket does not exist or connection was refused).
	ErrDaemonNotRunning = errors.New("tokenbar daemon is not running")
)

// AlreadyRunningError wraps ErrAlreadyRunning with the live PID (if available) and lock path.
type AlreadyRunningError struct {
	PID      int
	LockPath string
}

func (e *AlreadyRunningError) Error() string {
	if e.PID > 0 {
		return fmt.Sprintf("tokenbar daemon is already running (pid=%d, lock=%s)", e.PID, e.LockPath)
	}
	return fmt.Sprintf("tokenbar daemon is already running (lock=%s)", e.LockPath)
}

func (e *AlreadyRunningError) Unwrap() error { return ErrAlreadyRunning }

// InstanceLock represents an exclusive single-instance daemon lockfile + pidfile lease.
type InstanceLock struct {
	mu       sync.Mutex
	file     *os.File
	lockPath string
	pidPath  string
	released bool
}

// defaultSidecarBase returns a socket-scoped filename prefix derived from sockPath
// (e.g. "/tmp/tokenbar-501/abc123def456.sock" -> "abc123def456") so multiple profiles
// sharing a runtime socket directory never collide on default lock/pid/token/log files.
func defaultSidecarBase(sockPath string) string {
	base := filepath.Base(sockPath)
	ext := filepath.Ext(base)
	if ext != "" && len(base) > len(ext) {
		base = strings.TrimSuffix(base, ext)
	}
	base = strings.TrimSpace(base)
	if base == "" || base == "." || base == ".." {
		return "daemon"
	}
	return base
}

// IsLockHeld reports whether lockPath currently exists and is held by another process via flock.
func IsLockHeld(lockPath string) bool {
	if strings.TrimSpace(lockPath) == "" {
		return false
	}
	st, err := os.Lstat(lockPath)
	if err != nil || st.IsDir() || st.Mode()&os.ModeSymlink != 0 {
		return false
	}
	f, err := os.OpenFile(lockPath, os.O_RDWR, 0o600)
	if err != nil {
		return false
	}
	defer f.Close()
	if err := flockExclusiveNonBlocking(f); err != nil {
		return errors.Is(err, errLockBusy)
	}
	flockUnlock(f)
	return false
}

// AcquireInstance acquires an exclusive non-blocking flock on lockPath, recovers any stale socket at sockPath,
// and atomically writes the current PID to pidPath (all inside a 0700 directory with 0600 files).
func AcquireInstance(sockPath, lockPath, pidPath string) (*InstanceLock, error) {
	if sockPath == "" {
		return nil, errors.New("socket path is required")
	}
	sockDir := filepath.Dir(sockPath)
	sidecar := defaultSidecarBase(sockPath)
	if lockPath == "" {
		lockPath = filepath.Join(sockDir, sidecar+".lock")
	}
	if pidPath == "" {
		pidPath = filepath.Join(sockDir, sidecar+".pid")
	}

	if err := store.EnsureRuntimeSocketDir(sockPath); err != nil {
		return nil, fmt.Errorf("create daemon socket dir: %w", err)
	}
	if err := ensureSecureDir(filepath.Dir(lockPath)); err != nil {
		return nil, fmt.Errorf("create lock dir: %w", err)
	}
	if err := ensureSecureDir(filepath.Dir(pidPath)); err != nil {
		return nil, fmt.Errorf("create pid dir: %w", err)
	}

	lockFile, err := os.OpenFile(lockPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, fmt.Errorf("open daemon lockfile: %w", err)
	}
	_ = lockFile.Chmod(0o600)

	if err := flockExclusiveNonBlocking(lockFile); err != nil {
		_ = lockFile.Close()
		if errors.Is(err, errLockBusy) {
			return nil, &AlreadyRunningError{
				PID:      ReadPID(pidPath),
				LockPath: lockPath,
			}
		}
		return nil, fmt.Errorf("lock daemon lockfile: %w", err)
	}

	// Exclusive lock held: any pre-existing socket at sockPath is guaranteed stale -> recover safely.
	if err := removeStaleSocket(sockPath); err != nil {
		flockUnlock(lockFile)
		_ = lockFile.Close()
		return nil, err
	}

	if err := writePIDFile(pidPath, os.Getpid()); err != nil {
		flockUnlock(lockFile)
		_ = lockFile.Close()
		return nil, fmt.Errorf("write daemon pidfile: %w", err)
	}

	return &InstanceLock{
		file:     lockFile,
		lockPath: lockPath,
		pidPath:  pidPath,
	}, nil
}

// LockPath returns the active lockfile path.
func (l *InstanceLock) LockPath() string { return l.lockPath }

// PIDPath returns the active pidfile path.
func (l *InstanceLock) PIDPath() string { return l.pidPath }

// Release removes the pidfile, unlocks the advisory lock, and closes the lockfile (idempotent).
func (l *InstanceLock) Release() error {
	if l == nil {
		return nil
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.released {
		return nil
	}
	l.released = true
	_ = os.Remove(l.pidPath)
	flockUnlock(l.file)
	return l.file.Close()
}

// ReadPID reads an integer PID from pidPath, returning 0 if missing or unreadable.
func ReadPID(pidPath string) int {
	raw, err := os.ReadFile(pidPath)
	if err != nil {
		return 0
	}
	n, err := strconv.Atoi(strings.TrimSpace(string(raw)))
	if err != nil || n <= 0 {
		return 0
	}
	return n
}

// ProbeResult contains metadata from a live daemon's auth.hello handshake.
type ProbeResult struct {
	PID           int    `json:"pid"`
	UID           int    `json:"uid"`
	DaemonVersion string `json:"daemon_version"`
	Address       string `json:"address,omitempty"`
}

func isSocketNotRunningErr(err error) bool {
	if err == nil {
		return false
	}
	return errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ENOENT) || errors.Is(err, syscall.ECONNREFUSED)
}

// Probe connects to sockPath using the capability token at tokenPath and verifies auth.hello succeeds.
// Returns an error wrapping ErrDaemonNotRunning ONLY when the socket does not exist or refuses connections
// (stale/stopped daemon). Permission errors, auth failures, protocol errors, timeouts, and context
// cancellations are returned directly without wrapping ErrDaemonNotRunning.
func Probe(ctx context.Context, sockPath, tokenPath string) (*ProbeResult, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if _, statErr := os.Lstat(sockPath); statErr != nil {
		if errors.Is(statErr, os.ErrNotExist) || errors.Is(statErr, syscall.ENOENT) {
			return nil, fmt.Errorf("%w: %w", ErrDaemonNotRunning, statErr)
		}
		return nil, fmt.Errorf("stat daemon socket %s: %w", sockPath, statErr)
	}

	probeCtx, cancel := context.WithTimeout(ctx, 750*time.Millisecond)
	defer cancel()

	tok, tokErr := ipc.LoadCapabilityToken(tokenPath)
	if tokErr != nil {
		if errors.Is(tokErr, os.ErrNotExist) {
			var d net.Dialer
			conn, dialErr := d.DialContext(probeCtx, "unix", sockPath)
			if dialErr != nil && isSocketNotRunningErr(dialErr) {
				return nil, fmt.Errorf("%w: %w", ErrDaemonNotRunning, dialErr)
			}
			if conn != nil {
				_ = conn.Close()
			}
		}
		return nil, tokErr
	}

	cli, err := ipc.Dial(probeCtx, sockPath, tok, "tokenbar-ensure-probe")
	if err != nil {
		if isSocketNotRunningErr(err) {
			return nil, fmt.Errorf("%w: %w", ErrDaemonNotRunning, err)
		}
		return nil, err
	}
	hello := cli.Hello()
	_ = cli.Close()
	if !hello.Authenticated || hello.PID <= 0 {
		return nil, errors.New("daemon auth.hello returned unauthenticated response")
	}
	return &ProbeResult{
		PID:           hello.PID,
		UID:           hello.UID,
		DaemonVersion: hello.DaemonVersion,
		Address:       hello.Address,
	}, nil
}

// EnsureOptions configures single-instance idempotent daemon startup (`tokenbar daemon --ensure`).
type EnsureOptions struct {
	Executable   string
	DaemonArgs   []string
	Env          []string
	SocketPath   string
	TokenPath    string
	LockPath     string
	PIDPath      string
	LogPath      string
	ReadyTimeout time.Duration
}

// EnsureResult describes the running daemon after Ensure succeeds.
type EnsureResult struct {
	Status        string `json:"status"`
	Started       bool   `json:"started"`
	PID           int    `json:"pid"`
	UID           int    `json:"uid"`
	DaemonVersion string `json:"daemon_version"`
	Address       string `json:"address,omitempty"`
	SocketPath    string `json:"socket"`
	TokenPath     string `json:"token_file"`
	LockPath      string `json:"lock_file"`
	PIDPath       string `json:"pid_file"`
}

// Ensure verifies a single live daemon is serving sockPath, recovering stale sockets/pidfiles
// and spawning a detached daemon process if none is running.
func Ensure(ctx context.Context, opts EnsureOptions) (*EnsureResult, error) {
	if opts.SocketPath == "" {
		return nil, errors.New("socket path is required")
	}
	sockDir := filepath.Dir(opts.SocketPath)
	sidecar := defaultSidecarBase(opts.SocketPath)
	if opts.TokenPath == "" {
		opts.TokenPath = filepath.Join(sockDir, sidecar+".token")
	}
	if opts.LockPath == "" {
		opts.LockPath = filepath.Join(sockDir, sidecar+".lock")
	}
	if opts.PIDPath == "" {
		opts.PIDPath = filepath.Join(sockDir, sidecar+".pid")
	}
	if opts.LogPath == "" {
		opts.LogPath = filepath.Join(sockDir, sidecar+".log")
	}
	if opts.ReadyTimeout <= 0 {
		opts.ReadyTimeout = 10 * time.Second
	}

	// 1. Fast path: live healthy daemon already responding on socketPath.
	if probe, err := Probe(ctx, opts.SocketPath, opts.TokenPath); err == nil {
		return &EnsureResult{
			Status:        "running",
			Started:       false,
			PID:           probe.PID,
			UID:           probe.UID,
			DaemonVersion: probe.DaemonVersion,
			Address:       probe.Address,
			SocketPath:    opts.SocketPath,
			TokenPath:     opts.TokenPath,
			LockPath:      opts.LockPath,
			PIDPath:       opts.PIDPath,
		}, nil
	}

	if err := store.EnsureRuntimeSocketDir(opts.SocketPath); err != nil {
		return nil, fmt.Errorf("create daemon socket dir: %w", err)
	}
	if err := ensureSecureDir(filepath.Dir(opts.LockPath)); err != nil {
		return nil, fmt.Errorf("create lock dir: %w", err)
	}
	if err := ensureSecureDir(filepath.Dir(opts.LogPath)); err != nil {
		return nil, fmt.Errorf("create daemon log dir: %w", err)
	}

	// 1b. Serialize concurrent Ensure callers via a separate .ensure flock so stale cleanup,
	// spawn, and readiness probing cannot race (TOCTOU elimination).
	ensureLockPath := opts.LockPath + ".ensure"
	ensureFile, err := os.OpenFile(ensureLockPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, fmt.Errorf("open ensure lockfile: %w", err)
	}
	_ = ensureFile.Chmod(0o600)
	lockDeadline := time.Now().Add(opts.ReadyTimeout)
	for {
		err = flockExclusiveNonBlocking(ensureFile)
		if err == nil {
			break
		}
		if !errors.Is(err, errLockBusy) {
			_ = ensureFile.Close()
			return nil, fmt.Errorf("acquire ensure lockfile: %w", err)
		}
		if ctx.Err() != nil {
			_ = ensureFile.Close()
			return nil, ctx.Err()
		}
		if time.Now().After(lockDeadline) {
			_ = ensureFile.Close()
			return nil, fmt.Errorf("timed out after %s waiting for concurrent daemon ensure lock", opts.ReadyTimeout)
		}
		time.Sleep(25 * time.Millisecond)
	}
	defer func() {
		flockUnlock(ensureFile)
		_ = ensureFile.Close()
	}()

	// Re-probe after acquiring .ensure lock: a racing Ensure caller may have just brought the daemon up.
	if probe, err := Probe(ctx, opts.SocketPath, opts.TokenPath); err == nil {
		return &EnsureResult{
			Status:        "running",
			Started:       false,
			PID:           probe.PID,
			UID:           probe.UID,
			DaemonVersion: probe.DaemonVersion,
			Address:       probe.Address,
			SocketPath:    opts.SocketPath,
			TokenPath:     opts.TokenPath,
			LockPath:      opts.LockPath,
			PIDPath:       opts.PIDPath,
		}, nil
	}

	// 2. Check whether another daemon already holds the instance lockfile (e.g. starting externally).
	lockHeldByOther := false
	lf, err := os.OpenFile(opts.LockPath, os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, fmt.Errorf("open daemon lockfile: %w", err)
	}
	_ = lf.Chmod(0o600)
	if err := flockExclusiveNonBlocking(lf); err != nil {
		_ = lf.Close()
		if errors.Is(err, errLockBusy) {
			lockHeldByOther = true
		} else {
			return nil, fmt.Errorf("probe daemon lockfile: %w", err)
		}
	} else {
		// Lock is free -> any leftover socket, token, or pidfile is stale; clean up before spawning.
		if err := removeStaleSocket(opts.SocketPath); err != nil {
			flockUnlock(lf)
			_ = lf.Close()
			return nil, err
		}
		_ = os.Remove(opts.TokenPath)
		_ = os.Remove(opts.PIDPath)
		flockUnlock(lf)
		_ = lf.Close()
	}

	// 3. Spawn detached background daemon unless another instance is already starting up.
	var childExitCh chan error
	spawned := false
	if !lockHeldByOther {
		exe := opts.Executable
		if exe == "" {
			var err error
			exe, err = os.Executable()
			if err != nil {
				return nil, fmt.Errorf("resolve executable: %w", err)
			}
		}
		logFile, err := os.OpenFile(opts.LogPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
		if err != nil {
			return nil, fmt.Errorf("open daemon log: %w", err)
		}
		_ = logFile.Chmod(0o600)

		cmd := exec.Command(exe, opts.DaemonArgs...)
		if opts.Env != nil {
			cmd.Env = opts.Env
		}
		cmd.Stdin = nil
		cmd.Stdout = logFile
		cmd.Stderr = logFile
		detachCmd(cmd)

		if err := cmd.Start(); err != nil {
			_ = logFile.Close()
			return nil, fmt.Errorf("start background daemon: %w", err)
		}
		_ = logFile.Close()
		spawned = true

		childExitCh = make(chan error, 1)
		go func() {
			childExitCh <- cmd.Wait()
		}()
	}

	// 4. Wait for the live daemon to bind the socket, write the 0600 token, and pass auth.hello.
	deadline := time.Now().Add(opts.ReadyTimeout)
	var childErr error
	childExited := false

	for time.Now().Before(deadline) {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if probe, err := Probe(ctx, opts.SocketPath, opts.TokenPath); err == nil {
			status := "running"
			started := false
			if spawned && !childExited {
				status = "started"
				started = true
			}
			return &EnsureResult{
				Status:        status,
				Started:       started,
				PID:           probe.PID,
				UID:           probe.UID,
				DaemonVersion: probe.DaemonVersion,
				Address:       probe.Address,
				SocketPath:    opts.SocketPath,
				TokenPath:     opts.TokenPath,
				LockPath:      opts.LockPath,
				PIDPath:       opts.PIDPath,
			}, nil
		}

		if childExitCh != nil && !childExited {
			select {
			case childErr = <-childExitCh:
				childExited = true
				// Re-probe briefly in case a concurrent --ensure won the lock race.
				time.Sleep(100 * time.Millisecond)
				if probe, err := Probe(ctx, opts.SocketPath, opts.TokenPath); err == nil {
					return &EnsureResult{
						Status:        "running",
						Started:       false,
						PID:           probe.PID,
						UID:           probe.UID,
						DaemonVersion: probe.DaemonVersion,
						Address:       probe.Address,
						SocketPath:    opts.SocketPath,
						TokenPath:     opts.TokenPath,
						LockPath:      opts.LockPath,
						PIDPath:       opts.PIDPath,
					}, nil
				}
				return nil, fmt.Errorf("daemon exited prematurely (%v): %s", childErr, readRedactedLogTail(opts.LogPath, 512))
			default:
			}
		}

		time.Sleep(40 * time.Millisecond)
	}

	return nil, fmt.Errorf("timed out after %s waiting for daemon on %s", opts.ReadyTimeout, opts.SocketPath)
}

func removeStaleSocket(sockPath string) error {
	st, err := os.Lstat(sockPath)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return fmt.Errorf("stat socket path: %w", err)
	}
	if st.Mode()&os.ModeSocket == 0 {
		return fmt.Errorf("socket path %s exists and is not a Unix socket", sockPath)
	}
	if err := os.Remove(sockPath); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("remove stale socket %s: %w", sockPath, err)
	}
	return nil
}

func ensureSecureDir(dir string) error {
	return store.EnsureSecureDir(dir)
}

func writePIDFile(path string, pid int) error {
	return store.WritePrivateFileAtomic(path, []byte(strconv.Itoa(pid)+"\n"))
}

func readRedactedLogTail(path string, maxBytes int) string {
	raw, err := os.ReadFile(path)
	if err != nil || len(raw) == 0 {
		return "no daemon log output"
	}
	if len(raw) > maxBytes {
		raw = raw[len(raw)-maxBytes:]
	}
	return strings.TrimSpace(protocol.RedactSecrets(string(raw)))
}
