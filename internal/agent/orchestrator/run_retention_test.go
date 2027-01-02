package orchestrator

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"runtime"
	"runtime/metrics"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/wiothemilo-lang/Nixio/internal/agent"
	"github.com/wiothemilo-lang/Nixio/internal/agent/review"
	"github.com/wiothemilo-lang/Nixio/internal/agent/session"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

const lifecycleImageBytes = 1 << 20

func lifecycleProject(i int) *domain.Project {
	p := makeMultiPageProject(1)
	p.ProjectID = fmt.Sprintf("11111111-1111-4111-8111-%012d", i)
	p.Pages[0].ImageBytes = make([]byte, lifecycleImageBytes)
	for k := 0; k < lifecycleImageBytes; k += 4096 {
		p.Pages[0].ImageBytes[k] = byte(i + 1)
	}
	p.Pages[0].Size = lifecycleImageBytes
	return p
}

func lifecycleTask(_ context.Context, base *domain.Project, spec TaskSpec) (TaskResult, error) {
	switch spec.TaskID {
	case "failed":
		return TaskResult{ErrorCode: "LOCAL_FAILURE"}, errors.New("local task failed")
	case "proposal":
		return TaskResult{Answer: "proposed", PatchSet: review.PatchSet{Ops: []review.PatchOp{{
			Kind: review.OpUpdateBox, PageID: base.Pages[0].ID, EntityID: "b1", Field: "text",
			BeforeJSON: json.RawMessage(`"Raw line 1"`), AfterJSON: json.RawMessage(`"Đã dịch"`), Accepted: true,
		}}}}, nil
	default:
		return TaskResult{Answer: base.ProjectID, Evidence: []string{"private evidence"}}, nil
	}
}

func retainedRunImages(s *Supervisor) int {
	s.mu.RLock()
	defer s.mu.RUnlock()
	bytes := 0
	for _, run := range s.runs {
		if run.base != nil {
			for _, p := range run.base.Pages {
				bytes += cap(p.ImageBytes)
			}
		}
	}
	return bytes
}

func TestTerminalRunsReleaseProjectOwnership(t *testing.T) {
	s := NewSupervisor(SupervisorOptions{LocalHandler: lifecycleTask})
	t.Cleanup(s.Shutdown)
	ctx, cancel := context.WithTimeout(t.Context(), 15*time.Second)
	defer cancel()
	const cycles = 32
	var terminal atomic.Int32
	var pending string
	for i := range cycles {
		project := lifecycleProject(i)
		task, want := "done", RunCompleted
		cfg := RunConfig{OnEvent: func(e RunEvent) {
			if e.Kind == "run_state" && RunState(e.State).IsTerminal() {
				terminal.Add(1)
				if _, ok := s.Snapshot(e.RunID); !ok {
					t.Error("terminal callback lost access to the run")
				}
			}
		}}
		parent := ctx
		switch i {
		case 0:
			task, want = "proposal", RunAwaitingReview
		case 1:
			task, want = "failed", RunFailed
		case 2:
			cfg.IsStale, want = func() bool { return true }, RunStale
		case 3:
			canceled, stop := context.WithCancel(ctx)
			stop()
			parent, want = canceled, RunCanceled
		}
		id, err := s.BeginRun(parent, project, cfg, []TaskSpec{{TaskID: task, LocalOnly: true}})
		if err != nil {
			t.Fatal(err)
		}
		got, err := s.WaitRun(ctx, id)
		if err != nil || got.State != want || got.ProjectID != project.ProjectID {
			t.Fatalf("cycle %d: state=%s project=%s err=%v", i, got.State, got.ProjectID, err)
		}
		if i == 0 {
			pending = id
		}
	}
	if n := len(s.ActiveRunIDs()); n != 0 || retainedRunImages(s) != 0 {
		t.Errorf("after %d terminal runs: active=%d, registry owns %d image bytes", cycles, n, retainedRunImages(s))
	}
	if terminal.Load() != cycles {
		t.Errorf("got %d terminal callbacks, want %d", terminal.Load(), cycles)
	}
	if snap, ok := s.Snapshot(pending); !ok || len(snap.AggregatedPatch.Ops) != 1 {
		t.Fatal("lost a proposal awaiting explicit user review")
	}
}

func TestWaitRunDoesNotShareMutableReviewData(t *testing.T) {
	s := NewSupervisor(SupervisorOptions{LocalHandler: lifecycleTask})
	t.Cleanup(s.Shutdown)
	id, err := s.BeginRun(t.Context(), lifecycleProject(1), RunConfig{}, []TaskSpec{{TaskID: "proposal", LocalOnly: true}})
	if err != nil {
		t.Fatal(err)
	}
	snap, err := s.WaitRun(t.Context(), id)
	if err != nil || len(snap.AggregatedPatch.Ops) != 1 {
		t.Fatalf("no patch: %v", err)
	}
	op := &snap.AggregatedPatch.Ops[0]
	op.AfterJSON[1] = 'x'
	op.MergedFrom[0].TaskID = "other"
	op.Accepted = false
	delete(snap.TaskResults, "proposal")
	again, ok := s.Snapshot(id)
	if !ok || len(again.AggregatedPatch.Ops) != 1 || again.TaskResults["proposal"].State != TaskReturned {
		t.Fatal("caller mutated the published task results")
	}
	got := again.AggregatedPatch.Ops[0]
	if !got.Accepted || string(got.AfterJSON) != `"Đã dịch"` || got.MergedFrom[0].TaskID != "proposal" {
		t.Fatal("caller mutated nested data in the published proposal")
	}
}

func TestSupervisorRejectsDuplicateIDWithoutReplacingOwner(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	s := NewSupervisor(SupervisorOptions{LocalHandler: func(ctx context.Context, _ *domain.Project, _ TaskSpec) (TaskResult, error) {
		<-ctx.Done()
		return TaskResult{}, ctx.Err()
	}})
	t.Cleanup(s.Shutdown)
	defer cancel()
	cfg := RunConfig{RunID: "duplicate"}
	tasks := []TaskSpec{{TaskID: "check", LocalOnly: true}}
	first := lifecycleProject(1)
	if _, err := s.BeginRun(ctx, first, cfg, tasks); err != nil {
		t.Fatal(err)
	}
	if _, err := s.BeginRun(ctx, lifecycleProject(2), cfg, tasks); err == nil {
		t.Error("duplicate ID replaced an active project")
	}
	cancel()
	if got, err := s.WaitRun(t.Context(), cfg.RunID); err != nil || got.ProjectID != first.ProjectID {
		t.Errorf("lost first owner: %s, %v", got.ProjectID, err)
	}
	if _, err := s.BeginRun(ctx, lifecycleProject(3), cfg, tasks); err == nil {
		t.Error("duplicate ID replaced a published result")
	}
}

func TestCheckpointOmitsUntrustedOutputAndTaskTitle(t *testing.T) {
	const marker = "private-page-contents-do-not-persist"
	j := session.NewJournalStore(t.TempDir())
	s := NewSupervisor(SupervisorOptions{Journal: j, LocalHandler: func(context.Context, *domain.Project, TaskSpec) (TaskResult, error) {
		return TaskResult{Answer: marker, Evidence: []string{marker}}, nil
	}})
	t.Cleanup(s.Shutdown)
	id, err := s.BeginRun(t.Context(), lifecycleProject(1), RunConfig{}, []TaskSpec{{TaskID: "local", Title: marker, LocalOnly: true}})
	if err != nil {
		t.Fatal(err)
	}
	if snap, err := s.WaitRun(t.Context(), id); err != nil || !strings.Contains(snap.Summary, marker) {
		t.Fatalf("missing user answer: %v", err)
	}
	cp, err := j.LoadCheckpoint(id)
	if err != nil || cp.State != string(RunCompleted) || len(cp.Events) == 0 {
		t.Fatalf("missing terminal checkpoint: %v", err)
	}
	raw, err := json.Marshal(cp)
	if err != nil || strings.Contains(string(raw), marker) {
		t.Fatal("journal stored untrusted answer or title")
	}
}

func TestCancelingParentWakesPausedRun(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	s := NewSupervisor(SupervisorOptions{LocalHandler: lifecycleTask})
	t.Cleanup(s.Shutdown)
	started := make(chan struct{})
	cfg := RunConfig{OnEvent: func(ev RunEvent) {
		if ev.Kind == "run_state" && ev.State == string(RunRunning) {
			if err := s.PauseRun(ev.RunID); err != nil {
				t.Error(err)
			}
			close(started)
		}
	}}
	id, err := s.BeginRun(ctx, lifecycleProject(2), cfg, []TaskSpec{{TaskID: "done", LocalOnly: true}})
	if err != nil {
		t.Fatal(err)
	}
	<-started
	run, ok := s.getRun(id)
	if !ok {
		t.Fatal("paused run missing")
	}
	// Scheduling must observe cancellation on either side of the pause gate.
	cancel()
	watch, stop := context.WithTimeout(t.Context(), 3*time.Second)
	defer stop()
	got, err := s.WaitRun(watch, id)
	if err != nil || got.State != RunCanceled || got.Paused || got.Metrics.AgentsSpawned != 0 {
		t.Fatalf("canceled pause: err=%v state=%s paused=%t agents=%d", err, got.State, got.Paused, got.Metrics.AgentsSpawned)
	}
	select {
	case <-run.doneCh:
	default:
		t.Error("waiter returned before drain")
	}
}

func TestCanceledChildCannotPublishLateSuccess(t *testing.T) {
	started := make(chan struct{})
	s := NewSupervisor(SupervisorOptions{LocalHandler: func(ctx context.Context, p *domain.Project, spec TaskSpec) (TaskResult, error) {
		close(started)
		<-ctx.Done()
		return lifecycleTask(ctx, p, spec)
	}})
	t.Cleanup(s.Shutdown)
	id, err := s.BeginRun(t.Context(), lifecycleProject(1), RunConfig{}, []TaskSpec{{TaskID: "proposal", LocalOnly: true}})
	if err != nil {
		t.Fatal(err)
	}
	<-started
	snap, ok := s.Snapshot(id)
	if !ok || len(snap.Agents) != 1 {
		t.Fatal("missing active child")
	}
	if ok, err := s.CancelAgent(id, snap.Agents[0].AgentID, "user"); err != nil || !ok {
		t.Fatalf("cancel: %v, %v", ok, err)
	}
	got, err := s.WaitRun(t.Context(), id)
	if err != nil || got.State != RunCanceled || got.TaskResults["proposal"].State != TaskCanceled || len(got.AggregatedPatch.Ops) != 0 {
		t.Fatalf("canceled result: state=%s, task=%s, proposed=%d err=%v", got.State, got.TaskResults["proposal"].State, len(got.AggregatedPatch.Ops), err)
	}
}

func TestRunToolsRequireProjectAndRunScopeAndPreserveGraphAfterDrain(t *testing.T) {
	s := NewSupervisor(SupervisorOptions{LocalHandler: lifecycleTask})
	t.Cleanup(s.Shutdown)
	RegisterOrchestrationTools(s.Registry(), s)
	p := lifecycleProject(8)
	id, err := s.BeginRun(t.Context(), p, RunConfig{}, []TaskSpec{{TaskID: "first", LocalOnly: true}, {TaskID: "last", DependsOn: []string{"first"}, LocalOnly: true}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.WaitRun(t.Context(), id); err != nil {
		t.Fatal(err)
	}
	args := map[string]any{"runId": id}
	for _, name := range []string{"get_task_graph", "inspect_task_queue", "list_agents", "inspect_resource_budget"} {
		spec, ok := s.Registry().Lookup(name)
		if !ok {
			t.Fatalf("missing tool %s", name)
		}
		for _, sc := range []agent.RunScope{{}, {RunID: id, ProjectID: "foreign"}, {RunID: "wrong", ProjectID: p.ProjectID}} {
			if _, err := spec.Handler(agent.WithRunScope(t.Context(), sc), p, args); !errors.Is(err, ErrForeignRun) {
				t.Errorf("%s accepted foreign or missing scope: %v", name, err)
			}
		}
		ctx := agent.WithRunScope(t.Context(), agent.RunScope{ProjectID: p.ProjectID, RunID: id})
		data, err := spec.Handler(ctx, p, args)
		if err != nil || data["runId"] != id {
			t.Fatalf("lost %s after completion: %v", name, err)
		}
		if name == "get_task_graph" {
			order, _ := data["order"].([]string)
			states, _ := data["states"].(map[string]TaskState)
			if len(order) != 2 || order[0] != "first" || order[1] != "last" || states["last"] != TaskReturned {
				t.Fatalf("lost task graph: %v, %v", order, states)
			}
		}
	}
	if _, err := s.SteerRun(id, "coordinator", "too late"); err == nil {
		t.Error("reported steering a terminal run")
	}
}

func TestCheckpointToolCannotSucceedWithoutAJournal(t *testing.T) {
	started := make(chan struct{})
	s := NewSupervisor(SupervisorOptions{LocalHandler: func(ctx context.Context, _ *domain.Project, _ TaskSpec) (TaskResult, error) {
		close(started)
		<-ctx.Done()
		return TaskResult{}, ctx.Err()
	}})
	t.Cleanup(s.Shutdown)
	RegisterOrchestrationTools(s.Registry(), s)
	p := lifecycleProject(1)
	id, err := s.BeginRun(t.Context(), p, RunConfig{}, []TaskSpec{{TaskID: "check", LocalOnly: true}})
	if err != nil {
		t.Fatal(err)
	}
	<-started
	spec, ok := s.Registry().Lookup("checkpoint_run")
	if !ok {
		t.Fatal("missing checkpoint_run")
	}
	ctx := agent.WithRunScope(t.Context(), agent.RunScope{ProjectID: p.ProjectID, RunID: id})
	if data, err := spec.Handler(ctx, p, map[string]any{"runId": id}); err == nil || data["checkpointed"] == true {
		t.Fatal("reported a durable checkpoint without a journal")
	}
}

func TestShutdownCancelsEveryRunBeforeWaitingForOne(t *testing.T) {
	started := make(chan struct{}, 2)
	sawCancel := make(chan struct{}, 2)
	finish := make(chan struct{})
	s := NewSupervisor(SupervisorOptions{GlobalConcurrent: 2, LocalHandler: func(ctx context.Context, _ *domain.Project, _ TaskSpec) (TaskResult, error) {
		started <- struct{}{}
		<-ctx.Done()
		sawCancel <- struct{}{}
		<-finish
		return TaskResult{}, ctx.Err()
	}})
	t.Cleanup(s.Shutdown)
	defer close(finish)
	for i := range 2 {
		if _, err := s.BeginRun(t.Context(), lifecycleProject(i), RunConfig{}, []TaskSpec{{TaskID: "check", LocalOnly: true}}); err != nil {
			t.Fatal(err)
		}
		<-started
	}
	stopped := make(chan struct{})
	go func() { s.Shutdown(); close(stopped) }()
	deadline, stop := context.WithTimeout(t.Context(), 3*time.Second)
	defer stop()
	for range 2 {
		select {
		case <-sawCancel:
		case <-deadline.Done():
			t.Fatal("shutdown waited on one child before canceling its sibling run")
		}
	}
	select {
	case <-stopped:
		t.Fatal("shutdown returned with live work")
	default:
	}
	if _, err := s.BeginRun(t.Context(), lifecycleProject(2), RunConfig{}, []TaskSpec{{TaskID: "done", LocalOnly: true}}); !errors.Is(err, ErrRunCanceled) {
		t.Fatalf("new work admitted during shutdown: %v", err)
	}
}

// Windows provides a finer timer for individual requests in the companion test file.
var newRunClock = func() func() int64 {
	start := time.Now()
	return func() int64 { return time.Since(start).Nanoseconds() }
}

// Compare fixed workloads with -benchtime=1x. Only this measurement fixture
// requests collection, once per ten runs, outside the measured request path.
func BenchmarkSupervisedRunOwnership(b *testing.B) {
	const cycles = 100
	runClock := newRunClock()
	for b.Loop() {
		s := NewSupervisor(SupervisorOptions{LocalHandler: lifecycleTask})
		samples := []metrics.Sample{{Name: "/gc/heap/live:bytes"}, {Name: "/gc/heap/objects:objects"}, {Name: "/sched/goroutines:goroutines"}}
		var stats runtime.MemStats
		for i := 0; i <= cycles; i++ {
			if i%10 == 0 {
				runtime.GC()
				metrics.Read(samples)
				runtime.ReadMemStats(&stats)
				b.Logf(`{"runs":%d,"heapLive":%d,"heapInuse":%d,"heapObjects":%d,"goroutines":%d,"active":%d,"registryImageBytes":%d}`, i, samples[0].Value.Uint64(), stats.HeapInuse, samples[1].Value.Uint64(), samples[2].Value.Uint64(), len(s.ActiveRunIDs()), retainedRunImages(s))
			}
			if i == cycles {
				break
			}
			p := lifecycleProject(i)
			start := runClock()
			id, err := s.BeginRun(b.Context(), p, RunConfig{}, []TaskSpec{{TaskID: "done", LocalOnly: true}})
			if err != nil {
				b.Fatal(err)
			}
			got, err := s.WaitRun(b.Context(), id)
			elapsed := runClock() - start
			if err != nil || got.State != RunCompleted || got.ProjectID != p.ProjectID {
				b.Fatalf("cycle %d: %s, %v", i, got.State, err)
			}
			b.Logf(`{"cycle":%d,"runNs":%d}`, i+1, elapsed)
		}
		b.ReportMetric(float64(retainedRunImages(s)), "registry-image-B")
		s.Shutdown()
	}
}
