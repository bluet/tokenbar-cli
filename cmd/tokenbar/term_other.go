//go:build !darwin && !freebsd && !netbsd && !openbsd && !linux

package main

import "io"

func disableTerminalEcho(io.Reader) (func(), bool) {
	return func() {}, false
}
