//go:build darwin

package ipc

import (
	"errors"
	"fmt"
	"net"

	"golang.org/x/sys/unix"
)

// PeerUID returns the effective UID of the peer connected over a Unix domain socket via LOCAL_PEERCRED.
func PeerUID(conn net.Conn) (int, error) {
	uc, ok := conn.(*net.UnixConn)
	if !ok {
		return -1, errors.New("connection is not a Unix domain socket")
	}
	rawConn, err := uc.SyscallConn()
	if err != nil {
		return -1, fmt.Errorf("syscall conn: %w", err)
	}
	var (
		uid   int
		opErr error
	)
	if err := rawConn.Control(func(fd uintptr) {
		cred, err := unix.GetsockoptXucred(int(fd), unix.SOL_LOCAL, unix.LOCAL_PEERCRED)
		if err != nil {
			opErr = err
			return
		}
		uid = int(cred.Uid)
	}); err != nil {
		return -1, fmt.Errorf("control fd: %w", err)
	}
	if opErr != nil {
		return -1, fmt.Errorf("LOCAL_PEERCRED: %w", opErr)
	}
	return uid, nil
}
