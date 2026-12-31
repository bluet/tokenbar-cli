//go:build windows

package store

import (
	"errors"
	"fmt"
	"os"
	"runtime"

	"golang.org/x/sys/windows"
)

func flockExclusiveBlocking(f *os.File) error {
	if f == nil {
		return errors.New("lock file is nil")
	}
	var ol windows.Overlapped
	err := windows.LockFileEx(
		windows.Handle(f.Fd()),
		windows.LOCKFILE_EXCLUSIVE_LOCK,
		0,
		0xFFFFFFFF,
		0xFFFFFFFF,
		&ol,
	)
	runtime.KeepAlive(f)
	return err
}

func flockUnlock(f *os.File) {
	if f == nil {
		return
	}
	var ol windows.Overlapped
	_ = windows.UnlockFileEx(windows.Handle(f.Fd()), 0, 0xFFFFFFFF, 0xFFFFFFFF, &ol)
	runtime.KeepAlive(f)
}

func verifyOwnedDir(dir string) error {
	st, err := os.Lstat(dir)
	if err != nil {
		return err
	}
	if st.Mode()&os.ModeSymlink != 0 {
		return fmt.Errorf("refused symlink at secure directory %q", dir)
	}
	p, err := windows.UTF16PtrFromString(dir)
	if err != nil {
		return fmt.Errorf("encode directory path %q: %w", dir, err)
	}
	attrs, err := windows.GetFileAttributes(p)
	if err != nil {
		return fmt.Errorf("get attributes for directory %q: %w", dir, err)
	}
	if attrs&windows.FILE_ATTRIBUTE_REPARSE_POINT != 0 {
		return fmt.Errorf("refused reparse point at secure directory %q", dir)
	}
	if attrs&windows.FILE_ATTRIBUTE_DIRECTORY == 0 || !st.IsDir() {
		return fmt.Errorf("expected directory at %q", dir)
	}
	return nil
}
