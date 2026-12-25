package jobs

import (
	"context"
	"errors"
	"fmt"
	"runtime"
	"sync"
	"testing"
	"time"
)

func TestSchedulerPriorityCancellationPauseAndCleanShutdown(t *testing.T) {
	baseGoroutines := runtime.NumGoroutine()
	var mu sync.Mutex
	var order []string
	var updates []ProgressUpdate

	sched := NewScheduler(1, 16, func(u ProgressUpdate) {
		mu.Lock()
		updates = append(updates, u)
		mu.Unlock()
	})

	sched.Pause()
	chBatch, err := sched.Submit(context.Background(), Request{
		ID: "batch-1", Operation: "export", Priority: PriorityBatch,
		Work: func(ctx context.Context, report func(int, string)) error {
			report(50, "half")
			mu.Lock()
			order = append(order, "batch-1")
			mu.Unlock()
			return nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	chInter, err := sched.Submit(context.Background(), Request{
		ID: "inter-1", Operation: "redraw", Priority: PriorityInteractive,
		Work: func(ctx context.Context, report func(int, string)) error {
			report(80, "fast")
			report(20, "monotonic-guard") // must not decrease progress
			mu.Lock()
			order = append(order, "inter-1")
			mu.Unlock()
			return nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	// Cancel a queued job before Resume
	chCancelQ, err := sched.Submit(context.Background(), Request{
		ID: "cancel-q", Operation: "ocr", Priority: PriorityBatch,
		Work: func(ctx context.Context, report func(int, string)) error { return nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	if !sched.Cancel("cancel-q") {
		t.Fatalf("expected Cancel on queued job to succeed")
	}
	if err := <-chCancelQ; !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled for queued cancel, got %v", err)
	}

	// Duplicate ID rejected
	if _, err := sched.Submit(context.Background(), Request{
		ID: "batch-1", Operation: "dup", Work: func(context.Context, func(int, string)) error { return nil },
	}); err != ErrDuplicate {
		t.Fatalf("expected ErrDuplicate, got %v", err)
	}

	sched.Resume()
	if err := <-chInter; err != nil {
		t.Fatalf("interactive job failed: %v", err)
	}
	if err := <-chBatch; err != nil {
		t.Fatalf("batch job failed: %v", err)
	}

	mu.Lock()
	if len(order) != 2 || order[0] != "inter-1" || order[1] != "batch-1" {
		t.Fatalf("expected interactive job to preempt batch, got %v", order)
	}
	mu.Unlock()

	// Cancel an actively running job via context propagation
	started := make(chan struct{})
	chRun, err := sched.Submit(context.Background(), Request{
		ID: "run-cancel", Operation: "ocr", Priority: PriorityBatch,
		Work: func(ctx context.Context, report func(int, string)) error {
			close(started)
			<-ctx.Done()
			return ctx.Err()
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	<-started
	sched.Cancel("run-cancel")
	if err := <-chRun; !errors.Is(err, context.Canceled) {
		t.Fatalf("expected context.Canceled for running cancel, got %v", err)
	}

	sched.Shutdown()
	// Stress check: submitting after Shutdown fails with ErrClosed
	if _, err := sched.Submit(context.Background(), Request{
		ID: "after-close", Operation: "x", Work: func(context.Context, func(int, string)) error { return nil },
	}); err != ErrClosed {
		t.Fatalf("expected ErrClosed, got %v", err)
	}
	time.Sleep(20 * time.Millisecond)
	if after := runtime.NumGoroutine(); after > baseGoroutines+2 {
		t.Fatalf("possible goroutine leak: before=%d after=%d", baseGoroutines, after)
	}
}

func TestSchedulerStressConcurrentSubmitCancel(t *testing.T) {
	sched := NewScheduler(4, 32, nil)
	var wg sync.WaitGroup
	for i := 0; i < 40; i++ {
		wg.Add(1)
		id := fmt.Sprintf("stress-%d", i)
		go func(jobID string, idx int) {
			defer wg.Done()
			ch, err := sched.Submit(context.Background(), Request{
				ID: jobID, Operation: "stress", Priority: Priority(idx % 2),
				Work: func(ctx context.Context, report func(int, string)) error {
					report(50, "working")
					select {
					case <-ctx.Done():
						return ctx.Err()
					case <-time.After(2 * time.Millisecond):
						return nil
					}
				},
			})
			if err != nil {
				return
			}
			if idx%5 == 0 {
				sched.Cancel(jobID)
			}
			<-ch
		}(id, i)
	}
	wg.Wait()
	sched.Shutdown()
}
