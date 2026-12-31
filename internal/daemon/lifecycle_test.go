//go:build unix

package daemon_test

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/bluet/tokenbar-cli/internal/daemon"
)

func shortTempDir(t *testing.T) string {
	t.Helper()
	dir, err := os.MkdirTemp("/tmp", "tbdmn-*")
	if err != nil {
		t.Fatalf("MkdirTemp: %v", err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	return dir
}

func TestAcquireInstanceLockPidfileAndStaleSocketRecovery(t *testing.T) {
	dir := shortTempDir(t)
	runDir := filepath.Join(dir, "run")
	sockPath := filepath.Join(runDir, "daemon.sock")
	lockPath := filepath.Join(runDir, "daemon.lock")
	pidPath := filepath.Join(runDir, "daemon.pid")

	if err := os.MkdirAll(runDir, 0o700); err != nil {
		t.Fatalf("mkdir: %v", err)
	}

	// Create a real stale Unix socket file (bind then close listener while keeping socket path if needed,
	// or simulate orphaned socket by unlinking/re-binding with net.UnixListener.SetUnlinkOnClose(false)).
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatalf("create stale unix socket: %v", err)
	}
	if uln, ok := ln.(*net.UnixListener); ok {
		uln.SetUnlinkOnClose(false)
	}
	_ = ln.Close()
	if _, err := os.Lstat(sockPath); err != nil {
		t.Fatalf("expected stale socket to exist before recovery: %v", err)
	}

	// AcquireInstance must recover the stale socket, write 0600 pidfile, and hold exclusive lock.
	inst, err := daemon.AcquireInstance(sockPath, lockPath, pidPath)
	if err != nil {
		t.Fatalf("AcquireInstance: %v", err)
	}
	defer func() { _ = inst.Release() }()

	if _, err := os.Lstat(sockPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected stale socket to be removed during recovery, stat err=%v", err)
	}
	if gotPID := daemon.ReadPID(pidPath); gotPID != os.Getpid() {
		t.Fatalf("pidfile PID = %d, want %d", gotPID, os.Getpid())
	}
	if info, err := os.Stat(pidPath); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("pidfile perm = %o (err=%v), want 0600", info.Mode().Perm(), err)
	}
	if info, err := os.Stat(lockPath); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("lockfile perm = %o (err=%v), want 0600", info.Mode().Perm(), err)
	}

	// Second AcquireInstance while lock is held MUST fail with ErrAlreadyRunning!
	if _, err := daemon.AcquireInstance(sockPath, lockPath, pidPath); !errors.Is(err, daemon.ErrAlreadyRunning) {
		t.Fatalf("expected ErrAlreadyRunning for duplicate instance, got %v", err)
	}

	// Release removes pidfile and unlocks lockfile so a subsequent instance can acquire cleanly.
	if err := inst.Release(); err != nil {
		t.Fatalf("Release: %v", err)
	}
	if _, err := os.Stat(pidPath); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected pidfile removed on Release, err=%v", err)
	}

	// Non-socket regular file at sockPath must be refused.
	if err := os.WriteFile(sockPath, []byte("not-a-socket"), 0o600); err != nil {
		t.Fatalf("write fake file: %v", err)
	}
	if _, err := daemon.AcquireInstance(sockPath, lockPath, pidPath); err == nil {
		t.Fatal("expected AcquireInstance to refuse non-socket file at sockPath")
	}
}

func TestAcquireInstanceDefaultSidecarPathsIsolatedPerSocketHash(t *testing.T) {
	sharedSockDir := filepath.Join(shortTempDir(t), "shared-run")
	sockA := filepath.Join(sharedSockDir, "aaaa11112222.sock")
	sockB := filepath.Join(sharedSockDir, "bbbb33334444.sock")

	// Omitting explicit lockPath/pidPath MUST derive <hash>.lock and <hash>.pid so two profiles
	// sharing sockDir can acquire concurrently without colliding!
	instA, err := daemon.AcquireInstance(sockA, "", "")
	if err != nil {
		t.Fatalf("AcquireInstance A: %v", err)
	}
	defer func() { _ = instA.Release() }()

	instB, err := daemon.AcquireInstance(sockB, "", "")
	if err != nil {
		t.Fatalf("AcquireInstance B in same sockDir collided with A: %v", err)
	}
	defer func() { _ = instB.Release() }()

	if instA.LockPath() != filepath.Join(sharedSockDir, "aaaa11112222.lock") ||
		instA.PIDPath() != filepath.Join(sharedSockDir, "aaaa11112222.pid") {
		t.Fatalf("unexpected default sidecars for A: lock=%q pid=%q", instA.LockPath(), instA.PIDPath())
	}
	if instB.LockPath() != filepath.Join(sharedSockDir, "bbbb33334444.lock") ||
		instB.PIDPath() != filepath.Join(sharedSockDir, "bbbb33334444.pid") {
		t.Fatalf("unexpected default sidecars for B: lock=%q pid=%q", instB.LockPath(), instB.PIDPath())
	}
	if !daemon.IsLockHeld(instA.LockPath()) || !daemon.IsLockHeld(instB.LockPath()) {
		t.Fatal("expected IsLockHeld == true while instances hold locks")
	}
	_ = instA.Release()
	if daemon.IsLockHeld(instA.LockPath()) {
		t.Fatal("expected IsLockHeld == false after Release")
	}
}

func TestDaemonEnsureIdempotentStaleRecoveryAndCleanSIGTERMDrain(t *testing.T) {
	dir := shortTempDir(t)
	binPath := filepath.Join(dir, "tokenbar")

	// Compile the real CGO_ENABLED=0 tokenbar binary for true process-level lifecycle verification.
	buildCmd := exec.Command("go", "build", "-o", binPath, "../../cmd/tokenbar")
	buildCmd.Env = append(os.Environ(), "CGO_ENABLED=0")
	if out, err := buildCmd.CombinedOutput(); err != nil {
		t.Fatalf("go build tokenbar: %v\n%s", err, string(out))
	}

	stateDir := filepath.Join(dir, "state")
	sockPath := filepath.Join(dir, "d.sock")
	tokenPath := filepath.Join(dir, "d.token")
	lockPath := filepath.Join(dir, "d.lock")
	pidPath := filepath.Join(dir, "d.pid")

	// Pre-seed a stale socket + bogus pidfile to prove --ensure recovers cleanly!
	ln, err := net.Listen("unix", sockPath)
	if err != nil {
		t.Fatalf("create stale socket: %v", err)
	}
	if uln, ok := ln.(*net.UnixListener); ok {
		uln.SetUnlinkOnClose(false)
	}
	_ = ln.Close()
	_ = os.WriteFile(pidPath, []byte("999999\n"), 0o600)
	_ = os.WriteFile(tokenPath, []byte("stale-token\n"), 0o600)

	runEnsure := func() daemon.EnsureResult {
		t.Helper()
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, binPath,
			"daemon", "--ensure", "--json", "--no-stream",
			"--state-dir", stateDir,
			"--socket", sockPath,
			"--token-file", tokenPath,
			"--lock-file", lockPath,
			"--pid-file", pidPath,
		)
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("tokenbar daemon --ensure failed: %v\n%s", err, string(out))
		}
		var res daemon.EnsureResult
		if err := json.Unmarshal(out, &res); err != nil {
			t.Fatalf("decode ensure json %q: %v", string(out), err)
		}
		return res
	}

	// 1. First --ensure recovers stale socket and starts a single daemon.
	res1 := runEnsure()
	if !res1.Started || res1.Status != "started" || res1.PID <= 0 {
		t.Fatalf("first --ensure unexpected result: %+v", res1)
	}
	t.Cleanup(func() {
		if res1.PID > 0 {
			_ = syscall.Kill(res1.PID, syscall.SIGTERM)
		}
	})

	// 2. Second --ensure is idempotent and returns the EXACT same PID without spawning another daemon.
	res2 := runEnsure()
	if res2.Started || res2.Status != "running" || res2.PID != res1.PID {
		t.Fatalf("second --ensure not idempotent: first=%+v second=%+v", res1, res2)
	}

	// 3. Concurrent --ensure calls all observe the exact same single PID.
	var wg sync.WaitGroup
	pids := make([]int, 3)
	for i := range pids {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			pids[idx] = runEnsure().PID
		}(i)
	}
	wg.Wait()
	for i, p := range pids {
		if p != res1.PID {
			t.Fatalf("concurrent ensure[%d] saw pid=%d, want %d", i, p, res1.PID)
		}
	}

	// 4. Clean SIGTERM drain removes socket, token, and pidfile.
	if err := syscall.Kill(res1.PID, syscall.SIGTERM); err != nil {
		t.Fatalf("send SIGTERM to daemon pid %d: %v", res1.PID, err)
	}
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		_, sockErr := os.Lstat(sockPath)
		_, tokErr := os.Lstat(tokenPath)
		_, pidErr := os.Lstat(pidPath)
		if errors.Is(sockErr, os.ErrNotExist) && errors.Is(tokErr, os.ErrNotExist) && errors.Is(pidErr, os.ErrNotExist) {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatalf("daemon did not clean up socket/token/pidfile after SIGTERM")
}
