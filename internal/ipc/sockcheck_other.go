//go:build !unix

package ipc

import (
	"fmt"
	"os"
	"path/filepath"
)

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
	return nil
}
