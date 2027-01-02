//go:build !windows

package imagebridge

import (
	"context"
	"errors"
	"os/exec"
	"syscall"
	"testing"
)

type liveWorkerObserver struct {
	cmd     *exec.Cmd
	checked bool
}

func newLiveWorkerObserver(_ *testing.T, cmd *exec.Cmd) *liveWorkerObserver {
	return &liveWorkerObserver{cmd: cmd}
}

func (o *liveWorkerObserver) sample(t *testing.T, phase string) {
	t.Helper()
	liveWorkerLog(t, map[string]any{
		"event": "live_csharp_process", "phase": phase, "pid": o.cmd.Process.Pid,
		"working_set_bytes": nil, "private_commit_bytes": nil, "handle_count": nil,
		"descendant_observation": "unavailable on this platform",
	})
}

func (o *liveWorkerObserver) waitForDescendant(t *testing.T, _ context.Context) {
	t.Helper()
	t.Log("Real OCR progress observed; descendant enumeration is only implemented on Windows")
}

func (o *liveWorkerObserver) assertStopped(t *testing.T) {
	t.Helper()
	if o.checked {
		return
	}
	if err := syscall.Kill(o.cmd.Process.Pid, 0); !errors.Is(err, syscall.ESRCH) || o.cmd.ProcessState == nil {
		t.Errorf("real worker was not reaped or is still present: err=%v", err)
	}
	o.checked = true
}
