//go:build windows

package imagebridge

import (
	"fmt"
	"os/exec"
	"syscall"
)

func configureProcessGroup(_ *exec.Cmd, _ bool) {}

var (
	kernel32     = syscall.NewLazyDLL("kernel32.dll")
	createJob    = kernel32.NewProc("CreateJobObjectW")
	assignJob    = kernel32.NewProc("AssignProcessToJobObject")
	terminateJob = kernel32.NewProc("TerminateJobObject")
)

// Attach before the first RPC, while the worker is waiting for input. Children
// started for OCR inherit this unnamed job, even if their parent exits first.
func processTerminator(cmd *exec.Cmd, isolated bool) (func(), error) {
	if !isolated {
		return func() { _ = cmd.Process.Kill() }, nil
	}
	const processSetQuota = 0x0100
	process, err := syscall.OpenProcess(processSetQuota|syscall.PROCESS_TERMINATE, false, uint32(cmd.Process.Pid))
	if err != nil {
		return nil, fmt.Errorf("open isolated worker: %w", err)
	}
	defer syscall.CloseHandle(process)
	job, _, err := createJob.Call(0, 0)
	if job == 0 {
		return nil, fmt.Errorf("create worker job: %w", err)
	}
	if ok, _, err := assignJob.Call(job, uintptr(process)); ok == 0 {
		_ = syscall.CloseHandle(syscall.Handle(job))
		return nil, fmt.Errorf("assign worker job: %w", err)
	}
	return func() {
		if ok, _, _ := terminateJob.Call(job, 1); ok == 0 {
			_ = cmd.Process.Kill()
		}
		_ = syscall.CloseHandle(syscall.Handle(job))
	}, nil
}
