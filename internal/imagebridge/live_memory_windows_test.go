package imagebridge

import (
	"context"
	"errors"
	"fmt"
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
	liveProcessVMRead                                = 0x0010
	liveProcessQueryLimitedInformation               = 0x1000
	liveObserverAccess                               = syscall.SYNCHRONIZE | liveProcessQueryLimitedInformation
	liveErrorInvalidParameter          syscall.Errno = 87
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
	api     liveObserverAPI
	log     func(map[string]any)
}

type liveProcessLifetime struct {
	created, exited uint64
}

// Operations belong to one observer so deterministic tests cannot affect another run.
type liveObserverAPI struct {
	snapshot  func() ([]syscall.ProcessEntry32, error)
	open      func(uint32, uint32) (syscall.Handle, error)
	close     func(syscall.Handle) error
	wait      func(syscall.Handle, uint32) (uint32, error)
	lifetime  func(syscall.Handle) (liveProcessLifetime, error)
	metrics   func(syscall.Handle) (liveProcessMetrics, error)
	terminate func(syscall.Handle, uint32) error
}

type liveProcessMetrics struct {
	workingSet, peakWorkingSet, privateCommit uintptr
	handleCount                               uint32
}

func liveWindowsObserverAPI() liveObserverAPI {
	return liveObserverAPI{
		snapshot: liveProcessSnapshot,
		open: func(access, pid uint32) (syscall.Handle, error) {
			return syscall.OpenProcess(access, false, pid)
		},
		close:     syscall.CloseHandle,
		wait:      syscall.WaitForSingleObject,
		metrics:   liveWindowsProcessMetrics,
		terminate: syscall.TerminateProcess,
		lifetime: func(handle syscall.Handle) (liveProcessLifetime, error) {
			var created, exited, kernel, user syscall.Filetime
			if err := syscall.GetProcessTimes(handle, &created, &exited, &kernel, &user); err != nil {
				return liveProcessLifetime{}, err
			}
			return liveProcessLifetime{
				created: uint64(created.HighDateTime)<<32 | uint64(created.LowDateTime),
				exited:  uint64(exited.HighDateTime)<<32 | uint64(exited.LowDateTime),
			}, nil
		},
	}
}

func newLiveWorkerObserver(t *testing.T, cmd *exec.Cmd) *liveWorkerObserver {
	t.Helper()
	o := &liveWorkerObserver{
		root: uint32(cmd.Process.Pid), handles: make(map[uint32]syscall.Handle),
		names: map[uint32]string{uint32(cmd.Process.Pid): filepath.Base(cmd.Path)},
		api:   liveWindowsObserverAPI(),
		log:   func(row map[string]any) { liveWorkerLog(t, row) },
	}
	if err := o.pinRoot(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		for pid, handle := range o.handles {
			if state, err := o.api.wait(handle, 0); err != nil {
				t.Errorf("query observed real worker process %d during cleanup: %v", pid, err)
			} else if state == uint32(syscall.WAIT_TIMEOUT) {
				// A failing lifecycle assertion must not leave the test's own
				// observed OCR child running after its Job Object was closed.
				t.Errorf("observed real worker process %d needed emergency cleanup", pid)
				if err := o.terminateProcess(pid); err != nil {
					t.Errorf("terminate observed real process %d: %v", pid, err)
				} else if state, err := o.api.wait(handle, uint32(liveWorkerStopBudget/time.Millisecond)); err != nil || state != syscall.WAIT_OBJECT_0 {
					t.Errorf("wait for emergency cleanup of process %d: state=%d err=%v", pid, state, err)
				}
			} else if state != syscall.WAIT_OBJECT_0 {
				t.Errorf("unexpected process %d cleanup wait state=%d", pid, state)
			}
			if err := o.api.close(handle); err != nil {
				t.Errorf("close observed process %d handle: %v", pid, err)
			}
		}
	})
	return o
}

func (o *liveWorkerObserver) pinRoot() error {
	h, err := o.api.open(liveObserverAccess, o.root)
	if err != nil {
		return fmt.Errorf("open real worker root=%d access=%#x for observation: %w", o.root, liveObserverAccess, err)
	}
	o.handles[o.root] = h
	return nil
}

func liveProcessSnapshot() (entries []syscall.ProcessEntry32, err error) {
	snapshot, err := syscall.CreateToolhelp32Snapshot(syscall.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return nil, fmt.Errorf("snapshot real worker process tree: %w", err)
	}
	defer func() {
		err = errors.Join(err, syscall.CloseHandle(snapshot))
	}()
	entry := syscall.ProcessEntry32{Size: uint32(unsafe.Sizeof(syscall.ProcessEntry32{}))}
	for err = syscall.Process32First(snapshot, &entry); err == nil; err = syscall.Process32Next(snapshot, &entry) {
		entries = append(entries, entry)
	}
	if !errors.Is(err, syscall.ERROR_NO_MORE_FILES) {
		return nil, fmt.Errorf("enumerate real worker process tree: %w", err)
	}
	return entries, nil
}

func (o *liveWorkerObserver) capture(t *testing.T, phase string) int {
	t.Helper()
	count, err := o.captureProcesses(phase)
	if err != nil {
		t.Fatalf("observe real worker phase=%s root=%d: %v", phase, o.root, err)
	}
	return count
}

func (o *liveWorkerObserver) captureProcesses(phase string) (int, error) {
	entries, err := o.api.snapshot()
	if err != nil {
		return 0, err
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
				pinned, err := o.pinDescendant(process, entries, phase)
				if err != nil {
					return 0, err
				}
				added = added || pinned
			}
		}
		if !added {
			break
		}
	}
	activeChildren := 0
	for pid, handle := range o.handles {
		state, err := o.api.wait(handle, 0)
		if err != nil {
			return 0, fmt.Errorf("query observed real process pid=%d: %w", pid, err)
		}
		if state == uint32(syscall.WAIT_TIMEOUT) && pid != o.root {
			activeChildren++
		} else if state != syscall.WAIT_OBJECT_0 && state != uint32(syscall.WAIT_TIMEOUT) {
			return 0, fmt.Errorf("unexpected observed process pid=%d wait state=%d", pid, state)
		}
	}
	return activeChildren, nil
}

func (o *liveWorkerObserver) pinDescendant(process syscall.ProcessEntry32, initial []syscall.ProcessEntry32, phase string) (pinned bool, err error) {
	pid, parent := process.ProcessID, process.ParentProcessID
	name := syscall.UTF16ToString(process.ExeFile[:])
	row := map[string]any{
		"event": "live_csharp_descendant_identity", "phase": phase, "root_pid": o.root,
		"pid": pid, "parent_pid": parent, "executable": name, "access": liveObserverAccess,
	}
	defer func() {
		if o.log != nil {
			row["pinned"] = pinned
			if err != nil {
				row["error"] = err.Error()
			}
			o.log(row)
		}
	}()
	// Retain only SYNCHRONIZE and limited query rights. Memory sampling and
	// emergency termination each acquire their own identity-checked handle.
	handle, err := o.api.open(liveObserverAccess, pid)
	if errors.Is(err, liveErrorInvalidParameter) {
		// A normal OCR child can exit between the snapshot and OpenProcess.
		row["rejected"] = "exited before open"
		return false, nil
	}
	if err != nil {
		return false, fmt.Errorf("open descendant root=%d pid=%d parent=%d executable=%q access=%#x: %w", o.root, pid, parent, name, liveObserverAccess, err)
	}
	defer func() {
		if !pinned {
			err = errors.Join(err, o.api.close(handle))
		}
	}()
	childTime, err := o.api.lifetime(handle)
	if err != nil {
		return false, fmt.Errorf("query descendant lifetime pid=%d parent=%d: %w", pid, parent, err)
	}
	parentTime, err := o.api.lifetime(o.handles[parent])
	if err != nil {
		return false, fmt.Errorf("query parent lifetime pid=%d parent=%d: %w", pid, parent, err)
	}
	if childTime.created == 0 || parentTime.created == 0 {
		return false, fmt.Errorf("invalid creation time pid=%d created=%d parent=%d parent_created=%d", pid, childTime.created, parent, parentTime.created)
	}
	row["created"] = childTime.created
	row["parent_created"] = parentTime.created
	row["parent_exited"] = parentTime.exited
	// A parent PID in a Toolhelp snapshot can refer to an earlier or later
	// process. A genuine child was created during the pinned parent's lifetime.
	if childTime.created < parentTime.created || (parentTime.exited != 0 && childTime.created > parentTime.exited) {
		row["rejected"] = "outside parent lifetime"
		return false, nil
	}
	// The candidate PID may have been reused between the first snapshot and
	// OpenProcess. Recheck ancestry with its handle held, preventing further reuse.
	entries, err := o.api.snapshot()
	if err != nil {
		return false, fmt.Errorf("confirm descendant pid=%d parent=%d: %w", pid, parent, err)
	}
	found := false
	for _, current := range entries {
		if current.ProcessID == pid {
			if current.ParentProcessID != parent {
				row["rejected"] = "parent changed after snapshot"
				row["current_parent_pid"] = current.ParentProcessID
				return false, nil
			}
			found = true
			break
		}
	}
	if !found {
		state, waitErr := o.api.wait(handle, 0)
		if waitErr != nil {
			return false, fmt.Errorf("confirm missing descendant pid=%d parent=%d wait: %w", pid, parent, waitErr)
		}
		if state != syscall.WAIT_OBJECT_0 {
			return false, fmt.Errorf("descendant identity unconfirmed pid=%d parent=%d missing from snapshot state=%d", pid, parent, state)
		}
		// Dropping an unconfirmed intermediary could hide surviving descendants.
		// A signaled handle is sufficient only when neither snapshot has children.
		for _, snapshot := range [...]struct {
			name    string
			entries []syscall.ProcessEntry32
		}{
			{"initial", initial},
			{"confirmation", entries},
		} {
			for _, child := range snapshot.entries {
				if child.ParentProcessID == pid {
					row["rejected"] = "unconfirmed intermediary has possible children"
					row["possible_child_pid"] = child.ProcessID
					row["child_snapshot"] = snapshot.name
					return false, fmt.Errorf("ambiguous descendant ancestry root=%d pid=%d parent=%d possible_child_pid=%d snapshot=%s", o.root, pid, parent, child.ProcessID, snapshot.name)
				}
			}
		}
		row["rejected"] = "exited before identity confirmation"
		return false, nil
	}
	if len(o.handles) >= liveWorkerProcessLimit {
		return false, fmt.Errorf("real worker exceeded %d observed processes", liveWorkerProcessLimit)
	}
	o.handles[pid] = handle
	o.names[pid] = name
	return true, nil
}

func (o *liveWorkerObserver) sample(t *testing.T, phase string) {
	t.Helper()
	o.capture(t, phase)
	pids := make([]uint32, 0, len(o.handles))
	for pid := range o.handles {
		pids = append(pids, pid)
	}
	sort.Slice(pids, func(i, j int) bool { return pids[i] < pids[j] })
	for _, pid := range pids {
		handle := o.handles[pid]
		state, err := o.api.wait(handle, 0)
		if err != nil {
			t.Fatalf("sample phase=%s pid=%d wait: %v", phase, pid, err)
		}
		lifetime, err := o.api.lifetime(handle)
		if err != nil {
			t.Fatalf("sample phase=%s pid=%d lifetime: %v", phase, pid, err)
		}
		row := map[string]any{
			"event": "live_csharp_process", "phase": phase, "pid": pid, "root_pid": o.root,
			"executable": o.names[pid], "exited": state == syscall.WAIT_OBJECT_0,
			"created": lifetime.created, "exit_time": lifetime.exited, "observation_access": liveObserverAccess,
		}
		if state == uint32(syscall.WAIT_TIMEOUT) {
			metrics, exited, err := o.processMetrics(pid)
			if err != nil {
				t.Fatalf("sample phase=%s root=%d pid=%d: %v", phase, o.root, pid, err)
			}
			row["exited"] = exited
			if !exited {
				row["working_set_bytes"] = metrics.workingSet
				row["peak_working_set_bytes"] = metrics.peakWorkingSet
				row["private_commit_bytes"] = metrics.privateCommit
				row["handle_count"] = metrics.handleCount
			}
		}
		liveWorkerLog(t, row)
	}
}

func liveWindowsProcessMetrics(handle syscall.Handle) (liveProcessMetrics, error) {
	// PROCESS_MEMORY_COUNTERS_EX: WorkingSet includes shared resident pages;
	// PrivateUsage is private commit. No cross-cycle memory threshold is asserted.
	var memory struct {
		Size, PageFaults                                                     uint32
		PeakWorkingSet, WorkingSet, PeakPaged, Paged, PeakNonpaged, Nonpaged uintptr
		PageFile, PeakPageFile, PrivateUsage                                 uintptr
	}
	memory.Size = uint32(unsafe.Sizeof(memory))
	if ok, _, err := liveGetProcessMemoryInfo.Call(uintptr(handle), uintptr(unsafe.Pointer(&memory)), uintptr(memory.Size)); ok == 0 {
		return liveProcessMetrics{}, fmt.Errorf("K32GetProcessMemoryInfo: %w", err)
	}
	var handles uint32
	if ok, _, err := liveGetProcessHandleCount.Call(uintptr(handle), uintptr(unsafe.Pointer(&handles))); ok == 0 {
		return liveProcessMetrics{}, fmt.Errorf("GetProcessHandleCount: %w", err)
	}
	return liveProcessMetrics{
		workingSet: memory.WorkingSet, peakWorkingSet: memory.PeakWorkingSet,
		privateCommit: memory.PrivateUsage, handleCount: handles,
	}, nil
}

func (o *liveWorkerObserver) processMetrics(pid uint32) (metrics liveProcessMetrics, exited bool, err error) {
	exited, err = o.accessProcess(pid, liveProcessQueryLimitedInformation|liveProcessVMRead, func(handle syscall.Handle) error {
		var err error
		metrics, err = o.api.metrics(handle)
		return err
	})
	return metrics, exited, err
}

// A short-lived handle cannot change the identity pinned for lifecycle checks.
// An access failure is tolerated only after that original handle is signaled.
func (o *liveWorkerObserver) accessProcess(pid, access uint32, action func(syscall.Handle) error) (exited bool, err error) {
	original := o.handles[pid]
	handle, err := o.api.open(access, pid)
	if err != nil {
		state, waitErr := o.api.wait(original, 0)
		if waitErr == nil && state == syscall.WAIT_OBJECT_0 {
			return true, nil
		}
		return false, fmt.Errorf("open process pid=%d access=%#x original_state=%d: %w", pid, access, state, errors.Join(err, waitErr))
	}
	defer func() {
		if closeErr := o.api.close(handle); closeErr != nil {
			err = errors.Join(err, fmt.Errorf("close process pid=%d access=%#x: %w", pid, access, closeErr))
		}
	}()
	before, err := o.api.lifetime(original)
	if err != nil {
		return false, fmt.Errorf("query pinned process pid=%d lifetime: %w", pid, err)
	}
	current, err := o.api.lifetime(handle)
	if err != nil {
		return false, fmt.Errorf("query reopened process pid=%d access=%#x lifetime: %w", pid, access, err)
	}
	if before.created == 0 || current.created != before.created {
		return false, fmt.Errorf("process identity changed pid=%d access=%#x pinned_created=%d reopened_created=%d", pid, access, before.created, current.created)
	}
	if err := action(handle); err != nil {
		state, waitErr := o.api.wait(original, 0)
		if waitErr == nil && state == syscall.WAIT_OBJECT_0 {
			return true, nil
		}
		return false, fmt.Errorf("query process pid=%d access=%#x original_state=%d: %w", pid, access, state, errors.Join(err, waitErr))
	}
	return false, nil
}

func (o *liveWorkerObserver) terminateProcess(pid uint32) error {
	_, err := o.accessProcess(pid, liveProcessQueryLimitedInformation|syscall.PROCESS_TERMINATE, func(handle syscall.Handle) error {
		return o.api.terminate(handle, 1)
	})
	return err
}

func (o *liveWorkerObserver) waitForDescendant(t *testing.T, parent context.Context) {
	t.Helper()
	ctx, cancel := context.WithTimeout(parent, liveWorkerChildBudget)
	defer cancel()
	ticker := time.NewTicker(5 * time.Millisecond)
	defer ticker.Stop()
	for {
		if o.capture(t, "wait-for-descendant") > 0 {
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
	o.capture(t, "assert-stopped")
	deadline := time.Now().Add(liveWorkerStopBudget)
	for pid, handle := range o.handles {
		remaining := time.Until(deadline)
		if remaining < 0 {
			remaining = 0
		}
		state, err := o.api.wait(handle, uint32(remaining/time.Millisecond))
		if err != nil || state != syscall.WAIT_OBJECT_0 {
			t.Errorf("real worker process %d survived teardown: state=%d err=%v", pid, state, err)
		}
	}
	o.sample(t, "after-stop")
	// The final snapshot can discover a surviving descendant that started
	// during termination. Include every newly pinned process in the invariant.
	for pid, handle := range o.handles {
		if state, err := o.api.wait(handle, 0); err != nil || state != syscall.WAIT_OBJECT_0 {
			t.Errorf("observed process %d remains after the final teardown snapshot: state=%d err=%v", pid, state, err)
		}
	}
	o.checked = true
}
