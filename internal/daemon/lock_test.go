package daemon_test

import (
	"errors"
	"os"
	"path/filepath"
	"testing"

	"github.com/bluet/tokenbar-cli/internal/daemon"
)

func TestInstanceLockExclusiveNonBlockingCrossPlatform(t *testing.T) {
	runDir := filepath.Join(t.TempDir(), "run")
	sockPath := filepath.Join(runDir, "inst.sock")
	lockPath := filepath.Join(runDir, "inst.lock")
	pidPath := filepath.Join(runDir, "inst.pid")

	inst1, err := daemon.AcquireInstance(sockPath, lockPath, pidPath)
	if err != nil {
		t.Fatalf("first AcquireInstance: %v", err)
	}
	defer func() { _ = inst1.Release() }()

	if !daemon.IsLockHeld(lockPath) {
		t.Fatal("expected IsLockHeld == true while lock is held")
	}
	if got := daemon.ReadPID(pidPath); got != os.Getpid() {
		t.Fatalf("ReadPID = %d, want %d", got, os.Getpid())
	}

	// Second AcquireInstance must fail immediately with ErrAlreadyRunning on Unix and Windows.
	if _, err := daemon.AcquireInstance(sockPath, lockPath, pidPath); !errors.Is(err, daemon.ErrAlreadyRunning) {
		t.Fatalf("second AcquireInstance err = %v, want ErrAlreadyRunning", err)
	}

	if err := inst1.Release(); err != nil {
		t.Fatalf("Release: %v", err)
	}
	if err := inst1.Release(); err != nil {
		t.Fatalf("second Release: %v", err)
	}
	if daemon.IsLockHeld(lockPath) {
		t.Fatal("expected IsLockHeld == false after Release")
	}

	// Re-acquisition after release succeeds cleanly.
	inst2, err := daemon.AcquireInstance(sockPath, lockPath, pidPath)
	if err != nil {
		t.Fatalf("AcquireInstance after Release: %v", err)
	}
	if err := inst2.Release(); err != nil {
		t.Fatalf("Release inst2: %v", err)
	}
}
