//go:build unix

package ipc

import (
	"fmt"
	"os"
	"path/filepath"
	"syscall"
)

// verifySocketAndParentDir checks that socketPath is a user-owned non-symlink Unix socket
// inside a non-symlink, user-owned 0700 directory BEFORE dialing or transmitting capability tokens.
func verifySocketAndParentDir(socketPath string) error {
	sockDir := filepath.Dir(socketPath)
	dirInfo, err := os.Lstat(sockDir)
	if err != nil {
		return fmt.Errorf("stat daemon socket directory %s: %w", sockDir, err)
	}
	if dirInfo.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("refused symlinked daemon socket directory %s", sockDir)
	}
	if !dirInfo.IsDir() {
		return fmt.Errorf("daemon socket parent %s is not a directory", sockDir)
	}
	if perm := dirInfo.Mode().Perm(); perm != 0o700 {
		return fmt.Errorf("refused daemon socket directory %s with insecure mode %04o (expected 0700)", sockDir, perm)
	}
	euid := os.Geteuid()
	if sys, ok := dirInfo.Sys().(*syscall.Stat_t); ok {
		if int(sys.Uid) != euid {
			return fmt.Errorf("refused daemon socket directory %s owned by uid %d (expected %d)", sockDir, sys.Uid, euid)
		}
	}

	sockInfo, err := os.Lstat(socketPath)
	if err != nil {
		return fmt.Errorf("stat daemon socket %s: %w", socketPath, err)
	}
	if sockInfo.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("refused symlinked daemon socket %s", socketPath)
	}
	if sockInfo.Mode()&os.ModeSocket == 0 {
		return fmt.Errorf("daemon socket path %s is not a Unix socket", socketPath)
	}
	if sys, ok := sockInfo.Sys().(*syscall.Stat_t); ok {
		if int(sys.Uid) != euid {
			return fmt.Errorf("refused daemon socket %s owned by uid %d (expected %d)", socketPath, sys.Uid, euid)
		}
	}
	return nil
}
