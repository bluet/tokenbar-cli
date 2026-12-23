//go:build !darwin && !linux

package ipc

import (
	"errors"
	"net"
)

// PeerUID is unsupported on this operating system.
func PeerUID(_ net.Conn) (int, error) {
	return -1, errors.New("unix peer credential verification is unsupported on this OS")
}
