package imagebridge

import (
	"context"
	"errors"
	"os/exec"
	"path/filepath"
	"sort"
	"syscall"
	"testing"
	"time"
	"unsafe"
)

// Win32 definitions absent from the standard library's syscall package.
const (
	liveProcessVMRead                       = 0x0010
	liveErrorInvalidParameter syscall.Errno = 87
)

// Reuse the production loader; Go registers kernel32.dll as System32-only.
var (
	liveGetProcessMemoryInfo  = kernel32.NewProc("K32GetProcessMemoryInfo")
	liveGetProcessHandleCount = kernel32.NewProc("GetProcessHandleCount")
)

type liveWorkerObserver struct {
	root    uint32
	handles map[uint32]syscall.Handle
	names   map[uint32]string
	checked bool
}

func newLiveWorkerObserver(t *testing.T, cmd *exec.Cmd) *liveWorkerObserver {
	t.Helper()
	o := &liveWorkerObserver{
		root: uint32(cmd.Process.Pid), handles: make(map[uint32]syscall.Handle),
		names: map[uint32]string{uint32(cmd.Process.Pid): filepath.Base(cmd.Path)},
	}
	o.pin(t, o.root, true)
	t.Cleanup(func() {
		for pid, handle := range o.handles {
			if state, err := syscall.WaitForSingleObject(handle, 0); err == nil && state == uint32(syscall.WAIT_TIMEOUT) {
				// A failing lifecycle assertion must not leave the test's own
				// observed OCR child running after its Job Object was closed.
				t.Errorf("observed real worker process %d needed emergency cleanup", pid)
				if err := syscall.TerminateProcess(handle, 1); err != nil {
					t.Errorf("terminate observed real process %d: %v", pid, err)
				} else if state, err := syscall.WaitForSingleObject(handle, uint32(liveWorkerStopBudget/time.Millisecond)); err != nil || state != syscall.WAIT_OBJECT_0 {
					t.Errorf("wait for emergency cleanup of process %d: state=%d err=%v", pid, state, err)
				}
			}
			if err := syscall.CloseHandle(handle); err != nil {
				t.Errorf("close observed process %d handle: %v", pid, err)
			}
		}
	})
	return o
}

func (o *liveWorkerObserver) pin(t *testing.T, pid uint32, root bool) {
	t.Helper()
	if _, ok := o.handles[pid]; ok {
		return
	}
	if len(o.handles) >= liveWorkerProcessLimit {
		t.Fatalf("real worker exceeded %d observed processes", liveWorkerProcessLimit)
	}
	h, err := syscall.OpenProcess(syscall.SYNCHRONIZE|syscall.PROCESS_QUERY_INFORMATION|liveProcessVMRead|syscall.PROCESS_TERMINATE, false, pid)
	if !root && errors.Is(err, liveErrorInvalidParameter) {
		// A normal OCR child can exit between the snapshot and OpenProcess.
		return
	}
	if err != nil {
		t.Fatalf("open real worker process %d for observation: %v", pid, err)
	}
	o.handles[pid] = h
}

func (o *liveWorkerObserver) capture(t *testing.T) int {
	t.Helper()
	snapshot, err := syscall.CreateToolhelp32Snapshot(syscall.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		t.Fatal("snapshot real worker process tree:", err)
	}
	defer func() {
		if err := syscall.CloseHandle(snapshot); err != nil {
			t.Error("close process snapshot:", err)
		}
	}()
	entry := syscall.ProcessEntry32{Size: uint32(unsafe.Sizeof(syscall.ProcessEntry32{}))}
	var entries []syscall.ProcessEntry32
	for err = syscall.Process32First(snapshot, &entry); err == nil; err = syscall.Process32Next(snapshot, &entry) {
		entries = append(entries, entry)
	}
	if !errors.Is(err, syscall.ERROR_NO_MORE_FILES) {
		t.Fatal("enumerate real worker process tree:", err)
	}
	// Keep original process handles until teardown. They distinguish an exited
	// process from an unrelated process that later receives the same numeric ID.
	for pass := 0; pass < liveWorkerProcessLimit; pass++ {
		added := false
		for _, process := range entries {
			if _, known := o.handles[process.ProcessID]; known {
				continue
			}
			if _, parent := o.handles[process.ParentProcessID]; parent {
				before := len(o.handles)
				o.pin(t, process.ProcessID, false)
				if _, pinned := o.handles[process.ProcessID]; pinned {
					o.names[process.ProcessID] = syscall.UTF16ToString(process.ExeFile[:])
				}
				added = added || len(o.handles) != before
			}
		}
		if !added {
			break
		}
	}
	activeChildren := 0
	for pid, handle := range o.handles {
		state, err := syscall.WaitForSingleObject(handle, 0)
		if err != nil {
			t.Fatal("query observed real process:", err)
		}
		if state == uint32(syscall.WAIT_TIMEOUT) && pid != o.root {
			activeChildren++
		} else if state != syscall.WAIT_OBJECT_0 && state != uint32(syscall.WAIT_TIMEOUT) {
			t.Fatalf("unexpected observed process wait state %d", state)
		}
	}
	return activeChildren
}

func (o *liveWorkerObserver) sample(t *testing.T, phase string) {
	t.Helper()
	o.capture(t)
	pids := make([]uint32, 0, len(o.handles))
	for pid := range o.handles {
		pids = append(pids, pid)
	}
	sort.Slice(pids, func(i, j int) bool { return pids[i] < pids[j] })
	for _, pid := range pids {
		handle := o.handles[pid]
		state, err := syscall.WaitForSingleObject(handle, 0)
		if err != nil {
			t.Fatal(err)
		}
		row := map[string]any{
			"event": "live_csharp_process", "phase": phase, "pid": pid, "root_pid": o.root,
			"executable": o.names[pid], "exited": state == syscall.WAIT_OBJECT_0,
		}
		if state == uint32(syscall.WAIT_TIMEOUT) {
			// PROCESS_MEMORY_COUNTERS_EX: WorkingSet includes shared resident
			// pages; PrivateUsage is private commit, not private working set or
			// managed heap. No cross-cycle memory threshold is asserted here.
			var memory struct {
				Size, PageFaults                                                     uint32
				PeakWorkingSet, WorkingSet, PeakPaged, Paged, PeakNonpaged, Nonpaged uintptr
				PageFile, PeakPageFile, PrivateUsage                                 uintptr
			}
			memory.Size = uint32(unsafe.Sizeof(memory))
			if ok, _, err := liveGetProcessMemoryInfo.Call(uintptr(handle), uintptr(unsafe.Pointer(&memory)), uintptr(memory.Size)); ok == 0 {
				if state, waitErr := syscall.WaitForSingleObject(handle, 0); waitErr == nil && state == syscall.WAIT_OBJECT_0 {
					row["exited"] = true
					liveWorkerLog(t, row)
					continue
				}
				t.Fatalf("sample real worker memory: %v", err)
			}
			var handles uint32
			if ok, _, err := liveGetProcessHandleCount.Call(uintptr(handle), uintptr(unsafe.Pointer(&handles))); ok == 0 {
				if state, waitErr := syscall.WaitForSingleObject(handle, 0); waitErr == nil && state == syscall.WAIT_OBJECT_0 {
					row["exited"] = true
					liveWorkerLog(t, row)
					continue
				}
				t.Fatalf("sample real worker handles: %v", err)
			}
			row["working_set_bytes"] = memory.WorkingSet
			row["peak_working_set_bytes"] = memory.PeakWorkingSet
			row["private_commit_bytes"] = memory.PrivateUsage
			row["handle_count"] = handles
		}
		liveWorkerLog(t, row)
	}
}

func (o *liveWorkerObserver) waitForDescendant(t *testing.T, parent context.Context) {
	t.Helper()
	ctx, cancel := context.WithTimeout(parent, liveWorkerChildBudget)
	defer cancel()
	ticker := time.NewTicker(5 * time.Millisecond)
	defer ticker.Stop()
	for {
		if o.capture(t) > 0 {
			return
		}
		select {
		case <-ctx.Done():
			t.Error("no running real OCR descendant was observed after OCR progress")
			return
		case <-ticker.C:
		}
	}
}

func (o *liveWorkerObserver) assertStopped(t *testing.T) {
	t.Helper()
	if o.checked {
		return
	}
	o.capture(t)
	deadline := time.Now().Add(liveWorkerStopBudget)
	for pid, handle := range o.handles {
		remaining := time.Until(deadline)
		if remaining < 0 {
			remaining = 0
		}
		state, err := syscall.WaitForSingleObject(handle, uint32(remaining/time.Millisecond))
		if err != nil || state != syscall.WAIT_OBJECT_0 {
			t.Errorf("real worker process %d survived teardown: state=%d err=%v", pid, state, err)
		}
	}
	o.sample(t, "after-stop")
	// The final snapshot can discover a surviving descendant that started
	// during termination. Include every newly pinned process in the invariant.
	for pid, handle := range o.handles {
		if state, err := syscall.WaitForSingleObject(handle, 0); err != nil || state != syscall.WAIT_OBJECT_0 {
			t.Errorf("observed process %d remains after the final teardown snapshot: state=%d err=%v", pid, state, err)
		}
	}
	o.checked = true
}
