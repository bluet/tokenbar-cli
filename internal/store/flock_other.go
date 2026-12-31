//go:build !unix && !windows

package store

import (
	"fmt"
	"os"
)

func flockExclusiveBlocking(_ *os.File) error { return nil }
func flockUnlock(_ *os.File)                  {}

func verifyOwnedDir(dir string) error {
	st, err := os.Lstat(dir)
	if err != nil {
		return err
	}
	if st.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("refused symlink at secure directory %q", dir)
	}
	if !st.IsDir() {
		return fmt.Errorf("expected directory at %q", dir)
	}
	return nil
}
