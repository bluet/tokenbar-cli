//go:build darwin || freebsd || netbsd || openbsd

package main

import (
	"io"
	"os"

	"golang.org/x/sys/unix"
)

func disableTerminalEcho(r io.Reader) (func(), bool) {
	f, ok := r.(*os.File)
	if !ok {
		return func() {}, false
	}
	fd := int(f.Fd())
	oldState, err := unix.IoctlGetTermios(fd, unix.TIOCGETA)
	if err != nil {
		return func() {}, false
	}
	noEcho := *oldState
	noEcho.Lflag &^= unix.ECHO
	if err := unix.IoctlSetTermios(fd, unix.TIOCSETA, &noEcho); err != nil {
		return func() {}, false
	}
	return func() {
		_ = unix.IoctlSetTermios(fd, unix.TIOCSETA, oldState)
	}, true
}
