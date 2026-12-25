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

func killProcessTree(cmd *exec.Cmd, isolated bool) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	if isolated {
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
	}
	_ = cmd.Process.Kill()
}
