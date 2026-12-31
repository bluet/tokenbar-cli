//go:build unix || windows

package store

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
	"time"
)

func TestAcquireCredentialsLockExclusiveBlocking(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "profile")
	credsPath := filepath.Join(dir, "credentials.json")

	lock1, err := AcquireCredentialsLock(credsPath)
	if err != nil {
		t.Fatalf("first AcquireCredentialsLock: %v", err)
	}

	acquired2 := make(chan *CredentialsLock, 1)
	errCh := make(chan error, 1)
	go func() {
		l2, err := AcquireCredentialsLock(credsPath)
		if err != nil {
			errCh <- err
			return
		}
		acquired2 <- l2
	}()

	// While lock1 is held, lock2 MUST block (proves real OS-level exclusive locking on Unix and Windows).
	select {
	case l2 := <-acquired2:
		_ = l2.Release()
		_ = lock1.Release()
		t.Fatal("second AcquireCredentialsLock succeeded while first lock was still held")
	case err := <-errCh:
		_ = lock1.Release()
		t.Fatalf("second AcquireCredentialsLock failed: %v", err)
	case <-time.After(120 * time.Millisecond):
	}

	// Releasing lock1 must unblock lock2 promptly.
	if err := lock1.Release(); err != nil {
		t.Fatalf("release lock1: %v", err)
	}
	// Idempotent second release must be safe.
	if err := lock1.Release(); err != nil {
		t.Fatalf("second release lock1: %v", err)
	}

	select {
	case l2 := <-acquired2:
		if err := l2.Release(); err != nil {
			t.Fatalf("release lock2: %v", err)
		}
	case err := <-errCh:
		t.Fatalf("second AcquireCredentialsLock failed after release: %v", err)
	case <-time.After(3 * time.Second):
		t.Fatal("second AcquireCredentialsLock did not unblock after lock1.Release()")
	}
}

func TestVerifyOwnedDirRejectsNonDirAndSymlink(t *testing.T) {
	root := t.TempDir()
	realDir := filepath.Join(root, "real")
	if err := os.MkdirAll(realDir, 0o700); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	if err := verifyOwnedDir(realDir); err != nil {
		t.Fatalf("verifyOwnedDir(realDir): %v", err)
	}

	filePath := filepath.Join(root, "not-a-dir.txt")
	if err := os.WriteFile(filePath, []byte("x"), 0o600); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}
	if err := verifyOwnedDir(filePath); err == nil {
		t.Fatal("expected verifyOwnedDir to reject regular file")
	}

	symDir := filepath.Join(root, "sym-dir")
	if err := os.Symlink(realDir, symDir); err != nil {
		if runtime.GOOS == "windows" {
			t.Logf("skipping symlink check on Windows without symlink privilege: %v", err)
			return
		}
		t.Fatalf("Symlink: %v", err)
	}
	if err := verifyOwnedDir(symDir); err == nil {
		t.Fatal("expected verifyOwnedDir to reject symlinked directory")
	}
}
