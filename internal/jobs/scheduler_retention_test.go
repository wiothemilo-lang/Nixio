package jobs

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"sync"
	"testing"
	"time"
)

func TestCancelQueuedJobReleasesBackingSlotAndPreservesFIFO(t *testing.T) {
	for _, priority := range []Priority{PriorityInteractive, PriorityBatch} {
		for _, index := range []int{0, 1, 2} {
			t.Run(fmt.Sprintf("priority=%d/index=%d", priority, index), func(t *testing.T) {
				var order []string
				terminal := make(map[string]int)
				s := NewScheduler(1, 3, func(u ProgressUpdate) {
					if u.State == StateDone || u.State == StateCancelled || u.State == StateError {
						terminal[u.ID]++
					}
				})
				t.Cleanup(s.Shutdown)
				s.Pause()
				ids := []string{"first", "middle", "last"}
				var results []<-chan error
				for _, id := range ids {
					image := make([]byte, 4096)
					image[0] = byte(len(id))
					ch, err := s.Submit(context.Background(), Request{ID: id, Priority: priority, Work: func(context.Context, func(int, string)) error {
						if int(image[0]) != len(id) {
							return errors.New("work lost its captured image")
						}
						order = append(order, id)
						return nil
					}})
					if err != nil {
						t.Fatal(err)
					}
					results = append(results, ch)
				}
				if _, err := s.Submit(context.Background(), Request{ID: "overflow", Work: func(context.Context, func(int, string)) error { return nil }}); !errors.Is(err, ErrQueueFull) {
					t.Fatalf("full queue returned %v", err)
				}
				s.mu.Lock()
				backing := s.batchQ
				if priority == PriorityInteractive {
					backing = s.interQ
				}
				s.mu.Unlock()
				if !s.Cancel(ids[index]) || s.Cancel(ids[index]) {
					t.Fatal("queued job did not cancel exactly once")
				}
				if backing[len(backing)-1] != nil {
					t.Error("shortened queue retains a job beyond its length")
				}
				checkJobResult(t, results[index], context.Canceled)
				if s.ActiveCount() != len(ids)-1 {
					t.Fatal("cancel did not release capacity")
				}
				s.Resume()
				var want []string
				for i, id := range ids {
					if i != index {
						want = append(want, id)
						checkJobResult(t, results[i], nil)
					}
				}
				if s.ActiveCount() != 0 {
					t.Error("completed jobs remain active")
				}
				s.Shutdown()
				if !slices.Equal(order, want) {
					t.Errorf("ran %v, want %v", order, want)
				}
				for _, id := range ids {
					if terminal[id] != 1 {
						t.Errorf("job %s emitted %d terminal events", id, terminal[id])
					}
				}
			})
		}
	}
}

func TestPopClearsBackingSlotsInPriorityFIFOOrder(t *testing.T) {
	batch := []*queuedJob{{req: Request{ID: "b1"}}, {req: Request{ID: "b2"}}}
	interactive := []*queuedJob{{req: Request{ID: "i1"}}, {req: Request{ID: "i2"}}}
	s := Scheduler{interQ: interactive, batchQ: batch}
	for _, check := range []struct {
		backing []*queuedJob
		index   int
		id      string
	}{
		{interactive, 0, "i1"}, {interactive, 1, "i2"},
		{batch, 0, "b1"}, {batch, 1, "b2"},
	} {
		if j := s.popNextLocked(); j == nil || j.req.ID != check.id {
			t.Fatalf("unexpected dequeue for %s: %v", check.id, j)
		}
		if check.backing[check.index] != nil {
			t.Errorf("dequeued slot still retains %s", check.id)
		}
	}
	if s.interQ != nil || s.batchQ != nil || s.popNextLocked() != nil {
		t.Fatal("drained queue retained its backing array")
	}
}

func TestQueuedJobWithCanceledParentDoesNotRunWork(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	s := NewScheduler(1, 1, nil)
	t.Cleanup(s.Shutdown)
	s.Pause()
	ch, err := s.Submit(ctx, Request{ID: "parent-canceled", Work: func(context.Context, func(int, string)) error {
		t.Error("canceled work ran after waiting in the queue")
		return nil
	}})
	if err != nil {
		t.Fatal(err)
	}
	cancel()
	s.Resume()
	checkJobResult(t, ch, context.Canceled)
	if s.ActiveCount() != 0 {
		t.Fatal("canceled job remains active")
	}
}

func checkJobResult(t *testing.T, ch <-chan error, want error) {
	t.Helper()
	select {
	case got, ok := <-ch:
		if !ok || !errors.Is(got, want) {
			t.Errorf("terminal result = %v (received=%t), want %v", got, ok, want)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("missing terminal result")
	}
	select {
	case _, ok := <-ch:
		if ok {
			t.Error("job delivered more than one terminal result")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("job did not close its channel")
	}
}

func TestPausedParentCancellationReleasesCapacityAndProtectsReusedID(t *testing.T) {
	terminal := make(chan State, 2)
	var s *Scheduler
	s = NewScheduler(1, 1, func(u ProgressUpdate) {
		if u.State == StateCancelled || u.State == StateDone || u.State == StateError {
			// Callbacks must be free to reenter the scheduler.
			if s.ActiveCount() != 0 {
				t.Error("callback ran before releasing capacity")
			}
			terminal <- u.State
		}
	})
	t.Cleanup(s.Shutdown)
	s.Pause()
	var old *queuedJob
	for i := range 100 {
		ctx, cancel := context.WithCancel(context.Background())
		ch, err := s.Submit(ctx, Request{ID: "ticket", Priority: Priority(i % 2), Work: func(context.Context, func(int, string)) error {
			t.Error("canceled ticket ran")
			return nil
		}})
		if err != nil {
			cancel()
			t.Fatal(err)
		}
		s.mu.Lock()
		old = s.jobs["ticket"]
		s.mu.Unlock()
		cancel()
		checkJobResult(t, ch, context.Canceled)
		select {
		case state := <-terminal:
			if state != StateCancelled {
				t.Fatalf("wrong cancellation state: %s", state)
			}
		case <-time.After(5 * time.Second):
			t.Fatal("paused job did not emit cancellation")
		}
		s.mu.Lock()
		empty := s.interQ == nil && s.batchQ == nil
		s.mu.Unlock()
		if !empty {
			t.Fatal("empty queue retained storage")
		}
		if old.req.Work != nil {
			t.Fatal("canceled job retained work closure")
		}
	}
	reused, err := s.Submit(context.Background(), Request{ID: "ticket", Work: func(context.Context, func(int, string)) error { return nil }})
	if err != nil {
		t.Fatal(err)
	}
	if s.cancelQueuedOrRunning("ticket", old) {
		t.Fatal("stale cancellation removed new ticket")
	}
	s.Resume()
	checkJobResult(t, reused, nil)
	s.Shutdown()
	if len(terminal) != 1 || <-terminal != StateDone {
		t.Fatal("expected exactly one completion for the reused ticket")
	}
}

func TestCompletedJobReleasesWorkAndIgnoresLateProgress(t *testing.T) {
	var updates []State
	s := NewScheduler(1, 1, func(u ProgressUpdate) { updates = append(updates, u.State) })
	t.Cleanup(s.Shutdown)
	s.Pause()
	var late func(int, string)
	ch, err := s.Submit(context.Background(), Request{ID: "completed", Work: func(_ context.Context, report func(int, string)) error {
		late = report
		return nil
	}})
	if err != nil {
		t.Fatal(err)
	}
	s.mu.Lock()
	j := s.jobs["completed"]
	s.mu.Unlock()
	s.Resume()
	checkJobResult(t, ch, nil)
	s.Shutdown()
	late(90, "late")
	if j.req.Work != nil || !slices.Equal(updates, []State{StateQueued, StateRunning, StateDone}) {
		t.Fatalf("completed work retained or late progress emitted: %v", updates)
	}
}

func TestPanicThenShutdownWithQueuedAndRunningWork(t *testing.T) {
	var mu sync.Mutex
	terminal := map[string][]State{}
	s := NewScheduler(1, 2, func(u ProgressUpdate) {
		if u.State != StateQueued && u.State != StateRunning {
			mu.Lock()
			terminal[u.ID] = append(terminal[u.ID], u.State)
			mu.Unlock()
		}
	})
	t.Cleanup(s.Shutdown)
	submit := func(id string, work WorkFunc) <-chan error {
		t.Helper()
		ch, err := s.Submit(context.Background(), Request{ID: id, Work: work})
		if err != nil {
			t.Fatal(err)
		}
		return ch
	}
	failed := submit("panic", func(context.Context, func(int, string)) error { panic("fixture") })
	if err := <-failed; err == nil || errors.Is(err, context.Canceled) {
		t.Fatalf("panic was not reported as a failure: %v", err)
	}
	if _, ok := <-failed; ok {
		t.Fatal("panic produced duplicate results")
	}
	started := make(chan struct{})
	running := submit("running", func(ctx context.Context, _ func(int, string)) error {
		close(started)
		<-ctx.Done()
		return ctx.Err()
	})
	select {
	case <-started:
	case <-time.After(5 * time.Second):
		t.Fatal("worker did not survive panic")
	}
	queued := submit("queued", func(context.Context, func(int, string)) error {
		t.Error("queued job ran during shutdown")
		return nil
	})
	s.Shutdown()
	checkJobResult(t, running, context.Canceled)
	checkJobResult(t, queued, context.Canceled)
	if s.ActiveCount() != 0 || s.running != 0 || s.interQ != nil || s.batchQ != nil {
		t.Fatal("shutdown retained jobs")
	}
	for id, state := range map[string]State{"panic": StateError, "queued": StateCancelled, "running": StateCancelled} {
		if !slices.Equal(terminal[id], []State{state}) {
			t.Errorf("%s terminal events: %v", id, terminal[id])
		}
	}
}
