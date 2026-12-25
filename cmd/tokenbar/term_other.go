//go:build !darwin && !freebsd && !netbsd && !openbsd && !linux

package main

import (
	"io"
	"os"
)

func isFileTTY(f *os.File) bool {
	if f == nil {
		return false
	}
	st, err := f.Stat()
	if err != nil {
		return false
	}
	return (st.Mode() & os.ModeCharDevice) != 0
}

func disableTerminalEcho(io.Reader) (func(), bool) {
	return func() {}, false
}
