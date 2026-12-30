package imagebridge

import (
	"errors"
	"fmt"
	"strings"
	"syscall"
	"testing"
)

const observerTestRoot = uint32(100)
const observerTestChild = uint32(200)
const observerTestLimitedQuery = uint32(0x1000)

func observerTestEntry(pid, parent uint32) syscall.ProcessEntry32 {
	return syscall.ProcessEntry32{ProcessID: pid, ParentProcessID: parent}
}

func observerTestFixture() *liveWorkerObserver {
	return &liveWorkerObserver{
		root:    observerTestRoot,
		handles: map[uint32]syscall.Handle{observerTestRoot: syscall.Handle(observerTestRoot)},
		names:   map[uint32]string{observerTestRoot: "worker.exe"},
		api: liveObserverAPI{
			snapshot: func() ([]syscall.ProcessEntry32, error) {
				return []syscall.ProcessEntry32{observerTestEntry(observerTestChild, observerTestRoot)}, nil
			},
			open:  func(_ uint32, pid uint32) (syscall.Handle, error) { return syscall.Handle(pid), nil },
			close: func(syscall.Handle) error { return nil },
			wait:  func(syscall.Handle, uint32) (uint32, error) { return uint32(syscall.WAIT_TIMEOUT), nil },
			lifetime: func(h syscall.Handle) (liveProcessLifetime, error) {
				return liveProcessLifetime{created: uint64(h) * 10}, nil
			},
		},
	}
}

func TestWindowsObserverPinsWithMinimumQueryAndWaitRights(t *testing.T) {
	o := observerTestFixture()
	var accesses []uint32
	o.api.open = func(access, pid uint32) (syscall.Handle, error) {
		accesses = append(accesses, access)
		if access != syscall.SYNCHRONIZE|observerTestLimitedQuery {
			return 0, syscall.ERROR_ACCESS_DENIED
		}
		return syscall.Handle(pid), nil
	}
	active, err := o.captureProcesses("regression")
	if err != nil || active != 1 || len(o.handles) != 2 || len(accesses) != 1 {
		t.Fatalf("pin observation separately from VM_READ/TERMINATE: active=%d handles=%v access=%#x err=%v", active, o.handles, accesses, err)
	}
}

func TestWindowsObserverValidatesParentLifetimeBeforePinning(t *testing.T) {
	for _, tc := range []struct {
		name          string
		parent, child liveProcessLifetime
		wantActive    int
	}{
		{"older process retains reused parent PID", liveProcessLifetime{created: 1000}, liveProcessLifetime{created: 900}, 0},
		{"new process follows exited parent PID", liveProcessLifetime{created: 1000, exited: 1500}, liveProcessLifetime{created: 1600}, 0},
		{"child outlives original parent", liveProcessLifetime{created: 1000, exited: 2500}, liveProcessLifetime{created: 2000}, 1},
		{"live child and parent", liveProcessLifetime{created: 1000}, liveProcessLifetime{created: 2000}, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			o := observerTestFixture()
			closed := 0
			o.api.lifetime = func(h syscall.Handle) (liveProcessLifetime, error) {
				if h == syscall.Handle(observerTestRoot) {
					return tc.parent, nil
				}
				return tc.child, nil
			}
			o.api.close = func(h syscall.Handle) error {
				if h != syscall.Handle(observerTestChild) {
					t.Errorf("closed retained parent %d", h)
				}
				closed++
				return nil
			}
			o.api.wait = func(h syscall.Handle, _ uint32) (uint32, error) {
				if h == syscall.Handle(observerTestRoot) && tc.parent.exited != 0 {
					return syscall.WAIT_OBJECT_0, nil
				}
				return uint32(syscall.WAIT_TIMEOUT), nil
			}
			active, err := o.captureProcesses("regression")
			if err != nil || active != tc.wantActive || len(o.handles) != 1+tc.wantActive || closed != 1-tc.wantActive {
				t.Errorf("parent identity containment: active=%d handles=%v closed=%d err=%v", active, o.handles, closed, err)
			}
		})
	}
}

func TestWindowsObserverRejectsPIDRetargetedAfterSnapshot(t *testing.T) {
	o := observerTestFixture()
	snapshots, closed := 0, 0
	o.api.snapshot = func() ([]syscall.ProcessEntry32, error) {
		snapshots++
		parent := observerTestRoot
		if snapshots > 1 {
			parent = 999
		}
		return []syscall.ProcessEntry32{observerTestEntry(observerTestChild, parent)}, nil
	}
	o.api.close = func(syscall.Handle) error { closed++; return nil }
	active, err := o.captureProcesses("regression")
	if err != nil || active != 0 || len(o.handles) != 1 || closed != 1 || snapshots < 2 {
		t.Errorf("stale snapshot authorized unrelated identity: active=%d handles=%v closed=%d snapshots=%d err=%v", active, o.handles, closed, snapshots, err)
	}
}

func TestWindowsObserverLiveAccessDeniedFailsClosed(t *testing.T) {
	o := observerTestFixture()
	o.api.open = func(uint32, uint32) (syscall.Handle, error) { return 0, syscall.ERROR_ACCESS_DENIED }
	active, err := o.captureProcesses("regression")
	if !errors.Is(err, syscall.ERROR_ACCESS_DENIED) || active != 0 || len(o.handles) != 1 {
		t.Errorf("unobservable live candidate must fail: active=%d handles=%v err=%v", active, o.handles, err)
	}
}

func TestWindowsObserverExitedBeforeOpenDoesNotCountAsObserved(t *testing.T) {
	o := observerTestFixture()
	o.api.open = func(uint32, uint32) (syscall.Handle, error) { return 0, liveErrorInvalidParameter }
	active, err := o.captureProcesses("regression")
	if err != nil || active != 0 || len(o.handles) != 1 {
		t.Errorf("vanished child counted as observed: active=%d handles=%v err=%v", active, o.handles, err)
	}
}

func TestWindowsObserverRetainsExitedHandleWithoutReopeningPID(t *testing.T) {
	o := observerTestFixture()
	const original = syscall.Handle(300)
	o.handles[observerTestChild] = original
	opens := 0
	o.api.open = func(uint32, uint32) (syscall.Handle, error) { opens++; return 0, syscall.ERROR_ACCESS_DENIED }
	o.api.wait = func(h syscall.Handle, _ uint32) (uint32, error) {
		if h == original {
			return syscall.WAIT_OBJECT_0, nil
		}
		return uint32(syscall.WAIT_TIMEOUT), nil
	}
	active, err := o.captureProcesses("regression")
	if err != nil || active != 0 || opens != 0 || o.handles[observerTestChild] != original {
		t.Errorf("reopened an observed identity: active=%d opens=%d handles=%v err=%v", active, opens, o.handles, err)
	}
}

func TestWindowsObserverConfirmsAncestryBeforeAuthorizingGrandchildren(t *testing.T) {
	for _, valid := range []bool{false, true} {
		name := "reject reused parent"
		if valid {
			name = "retain multilevel descendants"
		}
		t.Run(name, func(t *testing.T) {
			o := observerTestFixture()
			const grandchild = observerTestChild + 1
			o.api.snapshot = func() ([]syscall.ProcessEntry32, error) {
				return []syscall.ProcessEntry32{
					observerTestEntry(grandchild, observerTestChild),
					observerTestEntry(observerTestChild, observerTestRoot),
				}, nil
			}
			var openedGrandchild bool
			o.api.open = func(_ uint32, pid uint32) (syscall.Handle, error) {
				openedGrandchild = openedGrandchild || pid == grandchild
				return syscall.Handle(pid), nil
			}
			o.api.lifetime = func(h syscall.Handle) (liveProcessLifetime, error) {
				created := uint64(h) * 10
				if !valid && h == syscall.Handle(observerTestChild) {
					created = 1
				}
				return liveProcessLifetime{created: created}, nil
			}
			want := 0
			if valid {
				want = 2
			}
			active, err := o.captureProcesses("regression")
			if err != nil || active != want || openedGrandchild != valid || len(o.handles) != 1+want {
				t.Errorf("transitive ancestry: active=%d handles=%v grandchild_opened=%t err=%v", active, o.handles, openedGrandchild, err)
			}
		})
	}
}

func TestWindowsObserverMissingCandidateRequiresSignaledHandle(t *testing.T) {
	for _, tc := range []struct {
		name    string
		state   uint32
		waitErr error
		wantErr bool
	}{
		{"exited after open", syscall.WAIT_OBJECT_0, nil, false},
		{"live identity missing", uint32(syscall.WAIT_TIMEOUT), nil, true},
		{"wait failed", syscall.WAIT_FAILED, syscall.ERROR_ACCESS_DENIED, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			o := observerTestFixture()
			snapshots, closed := 0, 0
			o.api.snapshot = func() ([]syscall.ProcessEntry32, error) {
				snapshots++
				if snapshots > 1 {
					return nil, nil
				}
				return []syscall.ProcessEntry32{observerTestEntry(observerTestChild, observerTestRoot)}, nil
			}
			o.api.wait = func(h syscall.Handle, _ uint32) (uint32, error) {
				if h == syscall.Handle(observerTestChild) {
					return tc.state, tc.waitErr
				}
				return uint32(syscall.WAIT_TIMEOUT), nil
			}
			o.api.close = func(syscall.Handle) error { closed++; return nil }
			active, err := o.captureProcesses("regression")
			if (err != nil) != tc.wantErr || active != 0 || len(o.handles) != 1 || closed != 1 {
				t.Errorf("missing candidate: active=%d handles=%v closed=%d err=%v", active, o.handles, closed, err)
			}
		})
	}
}

func TestWindowsObserverMissingIntermediaryFailsClosed(t *testing.T) {
	for _, tc := range []struct {
		name                                            string
		initialChild, confirmedChild, nested, unrelated bool
		closeFailure, wantAmbiguity                     bool
	}{
		{name: "possible child in initial snapshot", initialChild: true, wantAmbiguity: true},
		{name: "possible child in confirmation snapshot", confirmedChild: true, wantAmbiguity: true},
		{name: "possible child in both snapshots", initialChild: true, confirmedChild: true, wantAmbiguity: true},
		{name: "missing intermediary below confirmed ancestor", initialChild: true, confirmedChild: true, nested: true, wantAmbiguity: true},
		{name: "ambiguity preserves close failure", confirmedChild: true, closeFailure: true, wantAmbiguity: true},
		{name: "vanished leaf is not live"},
		{name: "unrelated confirmation entry is not a child", unrelated: true},
		{name: "vanished leaf preserves close failure", closeFailure: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			o := observerTestFixture()
			const ancestor = observerTestRoot + 1
			const grandchild = observerTestChild + 1
			parent := observerTestRoot
			if tc.nested {
				parent = ancestor
			}
			var initial, confirmation []syscall.ProcessEntry32
			if tc.initialChild {
				initial = append(initial, observerTestEntry(grandchild, observerTestChild))
			}
			// Reverse ancestry order also exercises discovery over multiple passes.
			initial = append(initial, observerTestEntry(observerTestChild, parent))
			if tc.nested {
				initial = append(initial, observerTestEntry(ancestor, observerTestRoot))
				confirmation = append(confirmation, observerTestEntry(ancestor, observerTestRoot))
			}
			if tc.confirmedChild {
				confirmation = append(confirmation, observerTestEntry(grandchild, observerTestChild))
			}
			if tc.unrelated {
				confirmation = append(confirmation, observerTestEntry(grandchild, grandchild+1))
			}
			snapshots, closed, candidateOpens := 0, 0, 0
			missingConfirmed := false
			o.api.snapshot = func() ([]syscall.ProcessEntry32, error) {
				snapshots++
				if snapshots == 1 || (tc.nested && snapshots == 2) {
					return initial, nil
				}
				missingConfirmed = true
				return confirmation, nil
			}
			o.api.open = func(access, pid uint32) (syscall.Handle, error) {
				if access != syscall.SYNCHRONIZE|observerTestLimitedQuery {
					t.Errorf("unexpected observation access=%#x", access)
				}
				if pid == observerTestChild {
					candidateOpens++
				} else if pid != ancestor || !tc.nested {
					t.Errorf("opened an unconfirmed descendant pid=%d", pid)
				}
				return syscall.Handle(pid), nil
			}
			o.api.lifetime = func(h syscall.Handle) (liveProcessLifetime, error) {
				lifetime := liveProcessLifetime{created: uint64(h) * 10}
				if h == syscall.Handle(observerTestRoot) || h == syscall.Handle(ancestor) {
					lifetime.exited = uint64(grandchild+1) * 10
				}
				return lifetime, nil
			}
			o.api.wait = func(h syscall.Handle, _ uint32) (uint32, error) {
				if h == syscall.Handle(grandchild) {
					return uint32(syscall.WAIT_TIMEOUT), nil
				}
				if h == syscall.Handle(observerTestChild) && !missingConfirmed {
					t.Error("candidate exit was queried before confirmation")
				}
				return syscall.WAIT_OBJECT_0, nil
			}
			closeErr := errors.New("injected missing candidate CloseHandle failure")
			o.api.close = func(h syscall.Handle) error {
				if h != syscall.Handle(observerTestChild) {
					t.Errorf("closed retained process handle=%d", h)
				}
				closed++
				if tc.closeFailure {
					return closeErr
				}
				return nil
			}
			active, err := o.captureProcesses("assert-stopped-regression")
			ambiguous := err != nil && strings.Contains(err.Error(), "ambiguous descendant ancestry")
			if ambiguous != tc.wantAmbiguity {
				t.Errorf("missing intermediary ambiguity=%t want=%t active=%d err=%v", ambiguous, tc.wantAmbiguity, active, err)
			}
			if tc.wantAmbiguity && err != nil {
				if !strings.Contains(err.Error(), fmt.Sprintf("pid=%d", observerTestChild)) || !strings.Contains(err.Error(), fmt.Sprintf("possible_child_pid=%d", grandchild)) {
					t.Errorf("ambiguity must identify the intermediary and possible child: %v", err)
				}
			}
			if errors.Is(err, closeErr) != tc.closeFailure {
				t.Errorf("close failure preserved=%t want=%t err=%v", errors.Is(err, closeErr), tc.closeFailure, err)
			}
			if !tc.wantAmbiguity && !tc.closeFailure && err != nil {
				t.Errorf("vanished leaf failed: %v", err)
			}
			wantHandles := 1
			if tc.nested {
				wantHandles++
				if o.handles[ancestor] != syscall.Handle(ancestor) {
					t.Errorf("lost confirmed ancestor: %v", o.handles)
				}
			}
			if active != 0 || len(o.handles) != wantHandles || o.handles[observerTestRoot] != syscall.Handle(observerTestRoot) || closed != 1 || candidateOpens != 1 || !missingConfirmed {
				t.Errorf("discarded candidate state: active=%d handles=%v closed=%d opens=%d confirmed=%t err=%v", active, o.handles, closed, candidateOpens, missingConfirmed, err)
			}
		})
	}
}

func TestWindowsObserverSamplingAccessDenialRequiresOriginalExit(t *testing.T) {
	for _, stage := range []string{"open", "metrics"} {
		for _, exited := range []bool{false, true} {
			name := stage + "/live"
			if exited {
				name = stage + "/exited"
			}
			t.Run(name, func(t *testing.T) {
				o := observerTestFixture()
				closed, sampled := 0, 0
				o.api.open = func(access, pid uint32) (syscall.Handle, error) {
					if access != observerTestLimitedQuery|0x10 || pid != observerTestRoot {
						t.Errorf("sampling access=%#x pid=%d", access, pid)
					}
					if stage == "open" {
						return 0, syscall.ERROR_ACCESS_DENIED
					}
					return syscall.Handle(pid), nil
				}
				o.api.metrics = func(syscall.Handle) (liveProcessMetrics, error) {
					sampled++
					return liveProcessMetrics{}, syscall.ERROR_ACCESS_DENIED
				}
				o.api.wait = func(h syscall.Handle, timeout uint32) (uint32, error) {
					if h != syscall.Handle(observerTestRoot) || timeout != 0 {
						t.Errorf("wait handle=%d timeout=%d", h, timeout)
					}
					if exited {
						return syscall.WAIT_OBJECT_0, nil
					}
					return uint32(syscall.WAIT_TIMEOUT), nil
				}
				o.api.close = func(syscall.Handle) error { closed++; return nil }
				_, gotExited, err := o.processMetrics(observerTestRoot)
				wantCalls := 0
				if stage == "metrics" {
					wantCalls = 1
				}
				if gotExited != exited || errors.Is(err, syscall.ERROR_ACCESS_DENIED) != !exited || closed != wantCalls || sampled != wantCalls {
					t.Errorf("sampling exit race: exited=%t sampled=%d closed=%d err=%v", gotExited, sampled, closed, err)
				}
			})
		}
	}
}

func TestWindowsObserverReopenedHandlesRequireSameCreationTime(t *testing.T) {
	for _, mode := range []string{"metrics", "terminate"} {
		t.Run(mode, func(t *testing.T) {
			o := observerTestFixture()
			const reopened = syscall.Handle(999)
			o.api.open = func(uint32, uint32) (syscall.Handle, error) { return reopened, nil }
			closed, actions := 0, 0
			o.api.close = func(h syscall.Handle) error {
				if h != reopened {
					t.Errorf("closed original handle %d", h)
				}
				closed++
				return nil
			}
			o.api.metrics = func(syscall.Handle) (liveProcessMetrics, error) { actions++; return liveProcessMetrics{}, nil }
			o.api.terminate = func(syscall.Handle, uint32) error { actions++; return nil }
			var err error
			if mode == "metrics" {
				_, _, err = o.processMetrics(observerTestRoot)
			} else {
				err = o.terminateProcess(observerTestRoot)
			}
			if err == nil || !strings.Contains(err.Error(), "identity changed") || closed != 1 || actions != 0 {
				t.Errorf("reopened identity must match: actions=%d closed=%d err=%v", actions, closed, err)
			}
		})
	}
}

func TestWindowsObserverSeparatesSamplingAndEmergencyTerminationRights(t *testing.T) {
	o := observerTestFixture()
	const reopened = syscall.Handle(999)
	var accesses []uint32
	o.api.open = func(access, pid uint32) (syscall.Handle, error) {
		if pid != observerTestRoot {
			t.Errorf("open pid=%d", pid)
		}
		accesses = append(accesses, access)
		return reopened, nil
	}
	o.api.lifetime = func(syscall.Handle) (liveProcessLifetime, error) { return liveProcessLifetime{created: 1000}, nil }
	closed, sampled, terminated := 0, 0, 0
	o.api.close = func(h syscall.Handle) error {
		if h != reopened {
			t.Errorf("closed retained handle %d", h)
		}
		closed++
		return nil
	}
	want := liveProcessMetrics{workingSet: 1, peakWorkingSet: 2, privateCommit: 3, handleCount: 4}
	o.api.metrics = func(h syscall.Handle) (liveProcessMetrics, error) {
		if h != reopened {
			t.Errorf("sampled original handle %d", h)
		}
		sampled++
		return want, nil
	}
	o.api.terminate = func(h syscall.Handle, code uint32) error {
		if h != reopened || code != 1 {
			t.Errorf("termination handle=%d code=%d", h, code)
		}
		terminated++
		return nil
	}
	got, exited, err := o.processMetrics(observerTestRoot)
	if err != nil || exited || got != want {
		t.Errorf("metrics=%v exited=%t err=%v", got, exited, err)
	}
	if err := o.terminateProcess(observerTestRoot); err != nil {
		t.Error(err)
	}
	if len(accesses) != 2 || accesses[0] != observerTestLimitedQuery|0x10 || accesses[1] != observerTestLimitedQuery|syscall.PROCESS_TERMINATE || sampled != 1 || terminated != 1 || closed != 2 {
		t.Errorf("access=%#x sampled=%d terminated=%d closed=%d", accesses, sampled, terminated, closed)
	}
}

func TestWindowsObserverPreservesHandleCloseErrors(t *testing.T) {
	o := observerTestFixture()
	closeErr := errors.New("injected CloseHandle failure")
	o.api.metrics = func(syscall.Handle) (liveProcessMetrics, error) { return liveProcessMetrics{}, nil }
	o.api.close = func(syscall.Handle) error { return closeErr }
	_, _, err := o.processMetrics(observerTestRoot)
	if !errors.Is(err, closeErr) {
		t.Fatalf("sampling close error was lost: %v", err)
	}

	o = observerTestFixture()
	o.api.lifetime = func(syscall.Handle) (liveProcessLifetime, error) {
		return liveProcessLifetime{}, syscall.ERROR_ACCESS_DENIED
	}
	o.api.close = func(syscall.Handle) error { return closeErr }
	_, err = o.captureProcesses("regression")
	if !errors.Is(err, syscall.ERROR_ACCESS_DENIED) || !errors.Is(err, closeErr) {
		t.Fatalf("candidate error or close error was lost: %v", err)
	}
}
