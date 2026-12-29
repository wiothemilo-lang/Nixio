//go:build !windows

package imagebridge

import (
	"os/exec"
	"syscall"
)

func configureProcessGroup(cmd *exec.Cmd, isolated bool) {
	if isolated {
		cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	}
}

func processTerminator(cmd *exec.Cmd, isolated bool) (func(), error) {
	return func() {
		if isolated {
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		}
		_ = cmd.Process.Kill()
	}, nil
}
