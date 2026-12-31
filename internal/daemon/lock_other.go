//go:build !unix && !windows

package daemon

import "os"

func flockExclusiveNonBlocking(_ *os.File) error { return nil }
func flockUnlock(_ *os.File)                     {}
