//go:build !unix

package daemon

import "os/exec"

func detachCmd(_ *exec.Cmd) {}
