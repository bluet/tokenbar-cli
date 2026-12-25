//go:build linux

package main

import (
	"io"
	"os"

	"golang.org/x/sys/unix"
)

func isFileTTY(f *os.File) bool {
	if f == nil {
		return false
	}
	_, err := unix.IoctlGetTermios(int(f.Fd()), unix.TCGETS)
	return err == nil
}

func disableTerminalEcho(r io.Reader) (func(), bool) {
	f, ok := r.(*os.File)
	if !ok {
		return func() {}, false
	}
	fd := int(f.Fd())
	oldState, err := unix.IoctlGetTermios(fd, unix.TCGETS)
	if err != nil {
		return func() {}, false
	}
	noEcho := *oldState
	noEcho.Lflag &^= unix.ECHO
	if err := unix.IoctlSetTermios(fd, unix.TCSETS, &noEcho); err != nil {
		return func() {}, false
	}
	return func() {
		_ = unix.IoctlSetTermios(fd, unix.TCSETS, oldState)
	}, true
}
