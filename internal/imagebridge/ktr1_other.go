//go:build windows

package imagebridge

import "os/exec"

func configureProcessGroup(_ *exec.Cmd, _ bool) {}

func killProcessTree(cmd *exec.Cmd, _ bool) {
	if cmd == nil || cmd.Process == nil {
		return
	}
	_ = cmd.Process.Kill()
}
