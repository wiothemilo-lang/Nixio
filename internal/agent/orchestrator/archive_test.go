package orchestrator

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/wiothemilo-lang/Nixio/internal/agent/session"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

func TestArchiveEvictsByCountBytesAndTTLWithoutDroppingReview(t *testing.T) {
	s := NewSupervisor(SupervisorOptions{LocalHandler: lifecycleTask})
	t.Cleanup(s.Shutdown)
	now := time.Unix(123, 0)
	s.archive.now = func() time.Time { return now }
	s.archive.limit = 2
	p := makeMultiPageProject(1)
	const generation = 58
	run := func(task string) string {
		t.Helper()
		id, err := s.BeginRun(t.Context(), p, RunConfig{ProjectGeneration: generation}, []TaskSpec{{TaskID: task, LocalOnly: true, PageIDs: []string{p.Pages[0].ID}}})
		if err != nil {
			t.Fatal(err)
		}
		snap, err := s.WaitRun(t.Context(), id)
		if err != nil || snap.TaskResults[task].State != TaskReturned || len(snap.TaskResults[task].Evidence) != 0 || len(snap.TaskResults[task].PatchSet.Ops) != 0 {
			t.Fatalf("child payload retained after drain: %s, %v", task, err)
		}
		return id
	}
	pending, first, second, third := run("proposal"), run("done"), run("done"), run("done")
	assertExpired := func(id string) {
		t.Helper()
		if _, ok := s.Snapshot(id); ok {
			t.Fatal("expired run still inspectable")
		}
		if _, err := s.WaitRun(t.Context(), id); !errors.Is(err, ErrRunExpired) {
			t.Fatalf("expired ID: %v", err)
		}
	}
	assertExpired(first)
	u := s.Usage()
	if u.Active != 0 || u.Completed != 2 || u.CompletedBytes <= 0 || u.Pending != 1 || u.PendingBytes == 0 || u.Evictions != 1 {
		t.Fatalf("bad count accounting: %+v", u)
	}
	s.archive.byteLimit = u.CompletedBytes - 1
	assertExpired(second)
	if u := s.Usage(); u.Completed != 1 || u.CompletedBytes > u.ByteLimit || u.Evictions != 2 {
		t.Fatalf("bad byte accounting: %+v", u)
	}
	now = now.Add(s.archive.ttl)
	assertExpired(third)
	if len(s.ArchivedRuns(p.ProjectID, generation+1)) != 0 || len(s.ArchivedRuns("foreign", generation)) != 0 {
		t.Fatal("archive leaked across chapter instances")
	}
	list := s.ArchivedRuns(p.ProjectID, generation)
	if len(list) != 1 || list[0].RunID != pending || len(list[0].AggregatedPatch.Ops) != 0 {
		t.Fatal("expected only metadata for pinned review")
	}
	list[0].Agents[0].PageIDs[0] = "tampered"
	list[0].TaskOrder[0] = "tampered"
	delete(list[0].TaskStates, "proposal")
	if err := s.ResolveReview(pending, p.ProjectID, generation+1, ReviewDiscarded); !errors.Is(err, ErrForeignRun) {
		t.Fatalf("foreign resolution: %v", err)
	}
	got, err := s.WaitRun(t.Context(), pending)
	if err != nil || got.TaskOrder[0] != "proposal" || got.TaskStates["proposal"] != TaskReturned || got.Agents[0].PageIDs[0] != p.Pages[0].ID || len(got.AggregatedPatch.Ops) != 1 {
		t.Fatalf("pinned review changed after pruning or inspection: %v", err)
	}
	if err := s.ResolveReview(pending, p.ProjectID, generation, ReviewApplied); err != nil {
		t.Fatal(err)
	}
	if u := s.Usage(); u.Pending != 0 || u.PendingBytes != 0 || u.Completed != 1 || u.CompletedBytes > u.ByteLimit {
		t.Fatalf("bad resolved accounting: %+v", u)
	}
	after, err := s.WaitRun(t.Context(), pending)
	if err != nil || after.State != RunCompleted || len(after.AggregatedPatch.Ops) != 0 || after.StopReason != string(ReviewApplied) || len(got.AggregatedPatch.Ops) != 1 {
		t.Fatalf("incorrect review resolution: %v", err)
	}
}

func TestReviewCapacityRejectsNewWorkBeforeDisplacingPendingChoices(t *testing.T) {
	s := NewSupervisor(SupervisorOptions{LocalHandler: lifecycleTask})
	t.Cleanup(s.Shutdown)
	p := makeMultiPageProject(1)
	tasks := []TaskSpec{{TaskID: "proposal", LocalOnly: true}}
	var id string
	for range maxUnresolvedRuns {
		var err error
		id, err = s.BeginRun(t.Context(), p, RunConfig{}, tasks)
		if err != nil {
			t.Fatal(err)
		}
		if snap, err := s.WaitRun(t.Context(), id); err != nil || snap.State != RunAwaitingReview {
			t.Fatalf("pending run: %s %v", snap.State, err)
		}
	}
	if _, err := s.BeginRun(t.Context(), p, RunConfig{}, tasks); !errors.Is(err, ErrRunLimit) {
		t.Fatalf("admission at capacity: %v", err)
	}
	if u := s.Usage(); u.Pending != maxUnresolvedRuns || u.Active != 0 || u.Evictions != 0 {
		t.Fatalf("user review displaced: %+v", u)
	}
	if err := s.ResolveReview(id, p.ProjectID, 0, ReviewDiscarded); err != nil {
		t.Fatal(err)
	}
	if _, err := s.BeginRun(t.Context(), p, RunConfig{}, tasks); err != nil {
		t.Fatal(err)
	}
}

func TestHugeAnswerProducesBoundedUTF8SummaryAndHonestCheckpointFailure(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "agent-runs"), []byte("blocked"), 0600); err != nil {
		t.Fatal(err)
	}
	s := NewSupervisor(SupervisorOptions{Journal: session.NewJournalStore(dir), LocalHandler: func(context.Context, *domain.Project, TaskSpec) (TaskResult, error) {
		return TaskResult{Answer: strings.Repeat("漢", maxSummaryBytes), Evidence: []string{strings.Repeat("x", maxSummaryBytes)}}, nil
	}})
	t.Cleanup(s.Shutdown)
	id, err := s.BeginRun(t.Context(), makeMultiPageProject(1), RunConfig{}, []TaskSpec{{TaskID: "big", LocalOnly: true}})
	if err != nil {
		t.Fatal(err)
	}
	got, err := s.WaitRun(t.Context(), id)
	if err != nil || got.State != RunCompleted || !got.CheckpointFailed || !got.SummaryTruncated || !utf8.ValidString(got.Summary) || len(got.Summary) > maxSummaryBytes || !strings.Contains(got.Summary, "漢") {
		t.Fatalf("incorrect bounded summary or journal status: %d bytes, %v", len(got.Summary), err)
	}
	if tr := got.TaskResults["big"]; len(tr.Answer) > maxAnswerPreview || !utf8.ValidString(tr.Answer) || len(tr.Evidence) != 0 {
		t.Fatal("archived an unbounded child response")
	}
}

func TestShutdownRacingBeginStopWaitAndControlPublishesEachTerminalOnce(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
	defer cancel()
	s := NewSupervisor(SupervisorOptions{LocalHandler: func(ctx context.Context, _ *domain.Project, _ TaskSpec) (TaskResult, error) {
		<-ctx.Done()
		return TaskResult{}, ctx.Err()
	}})
	t.Cleanup(s.Shutdown)
	var started, terminals atomic.Int32
	p := makeMultiPageProject(1)
	begin := func(i int) string {
		id, err := s.BeginRun(ctx, p, RunConfig{RunID: fmt.Sprintf("r-%02d", i), OnEvent: func(ev RunEvent) {
			if ev.Kind == "run_state" && RunState(ev.State).IsTerminal() {
				terminals.Add(1)
				_ = s.Usage()
			}
		}}, []TaskSpec{{TaskID: "slow", LocalOnly: true}})
		if err == nil {
			started.Add(1)
		} else if !errors.Is(err, ErrRunCanceled) {
			t.Errorf("admission: %v", err)
		}
		return id
	}
	first := begin(0)
	gate := make(chan struct{})
	var wg sync.WaitGroup
	for i := range 12 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-gate
			switch i % 4 {
			case 0:
				s.Shutdown()
			case 1:
				if id := begin(i); id != "" {
					if snap, err := s.WaitRun(ctx, id); err != nil || snap.State != RunCanceled {
						t.Errorf("missed late admission: %s %v", snap.State, err)
					}
				}
			case 2:
				_ = s.PauseRun(first)
				_, _ = s.SteerRun(first, "coordinator", "note")
				_ = s.ResumeRun(first)
			case 3:
				if err := s.StopRun(first, "stop"); err != nil {
					t.Error(err)
				}
			}
		}()
	}
	close(gate)
	wg.Wait()
	if ctx.Err() != nil || terminals.Load() != started.Load() || started.Load() < 1 || len(s.ActiveRunIDs()) != 0 {
		t.Fatalf("started=%d terminal=%d active=%v: %v", started.Load(), terminals.Load(), s.ActiveRunIDs(), ctx.Err())
	}
}

func TestPauseCannotHoldAnAlreadyDispatchedFinalChildOpen(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	started, release := make(chan struct{}), make(chan struct{})
	s := NewSupervisor(SupervisorOptions{LocalHandler: func(ctx context.Context, _ *domain.Project, _ TaskSpec) (TaskResult, error) {
		close(started)
		select {
		case <-ctx.Done():
			return TaskResult{}, ctx.Err()
		case <-release:
			return TaskResult{Answer: "finished"}, nil
		}
	}})
	t.Cleanup(s.Shutdown)
	id, err := s.BeginRun(ctx, makeMultiPageProject(1), RunConfig{OnEvent: func(ev RunEvent) {
		if ev.Kind == "agent_state" {
			if err := s.PauseRun(ev.RunID); err != nil {
				t.Error(err)
			}
		}
	}}, []TaskSpec{{TaskID: "last", LocalOnly: true}})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal("dispatched task never started")
	}
	close(release)
	if snap, err := s.WaitRun(ctx, id); err != nil || snap.State != RunCompleted || snap.Paused {
		t.Fatalf("pause stalled a completed graph: %s, %v", snap.State, err)
	}
}
