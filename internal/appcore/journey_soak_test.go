package appcore

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"runtime"
	"runtime/debug"
	"runtime/metrics"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/wiothemilo-lang/Nixio/internal/agent/orchestrator"
	"github.com/wiothemilo-lang/Nixio/internal/agent/review"
	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/imagebridge"
	"github.com/wiothemilo-lang/Nixio/internal/jobs"
)

const (
	journeySoakMinimum       = 5 * time.Minute
	journeySoakMaximum       = 60 * time.Minute
	journeySoakWarmBudget    = 2 * time.Minute
	journeySoakCycleBudget   = 10 * time.Second
	journeySoakSamplePeriod  = 10 * time.Second
	journeySoakWarmCycles    = journeySmallCycles
	journeySoakMinimumCycles = 10
	journeySoakGrowthFloor   = uint64(16 << 20)
	journeySoakJobLogLimit   = 50 // Controller's bounded diagnostic log contract.
	journeySoakLateText      = "SOAK_LATE_RESULT_MUST_NOT_APPEAR"
)

var (
	journeySoakDuration    = flag.Duration("nixio-soak-duration", journeySoakMinimum, "B03 duration, from 5m through 60m; requires -bench=^BenchmarkJourneyB03$ -benchtime=1x")
	journeySoakWorkerError = errors.New("SOAK_MOCK_WORKER_FAILURE")
	journeySoakLocalError  = errors.New("SOAK_LOCAL_TASK_FAILURE")
)

func journeySoakDurationError(duration time.Duration) error {
	if duration < journeySoakMinimum || duration > journeySoakMaximum {
		return fmt.Errorf("soak duration %s is outside [%s, %s]", duration, journeySoakMinimum, journeySoakMaximum)
	}
	return nil
}

func journeySoakGrowthError(warm, current uint64) error {
	if warm == 0 || current == 0 {
		return errors.New("missing live-heap observation")
	}
	limit := max(journeySoakGrowthFloor, warm/10)
	if current > warm && current-warm > limit {
		return fmt.Errorf("live heap grew by %d bytes; allowance is %d bytes", current-warm, limit)
	}
	return nil
}

type journeySoakCounts struct {
	Queued, Running, Canceled, Failed, Done int64
	WorkerCalls, LocalCalls, Overflow       int64
}

type journeySoakOwners struct {
	Resources                               ResourceReport `json:"resources"`
	Kind                                    DocumentKind   `json:"document_kind"`
	HasPath, PendingTransition              bool
	CanUndo, CanRedo, Preview               bool
	OCRRows, Reviews, LegacyReviews         int
	Recoverable, Views, Recent, JobLog      int
	LiveTickets, ActiveWorkers, ActiveLocal int64
	ActiveRun, LastAnswer, LastError        bool
	BufferedEvents                          int
	Counts                                  journeySoakCounts `json:"counts"`
}

// These are the same gates used by the benchmark and the adversarial tests.
// Accounting counters describe owners; they are separate from measured heap.
func journeySoakTerminalError(o journeySoakOwners, cycles int) error {
	if cycles < 0 {
		return errors.New("negative completed cycle count")
	}
	d, h, r := o.Resources.Document, o.Resources.Document.History, o.Resources.Runs
	if d.Pages != 0 || d.SourceImages != 0 || d.SourceBytes != 0 || d.State.Dirty ||
		h.Entries != 0 || h.Bytes != 0 || h.AssetCount != 0 || h.AssetBytes != 0 || h.MetadataBytes != 0 ||
		h.EntryLimit <= 0 || h.ByteLimit <= 0 || o.CanUndo || o.CanRedo {
		return errors.New("closed chapter retained document or history ownership")
	}
	if o.Resources.Jobs != 0 || r.Active != 0 || r.Pending != 0 || r.PendingBytes != 0 ||
		r.CompletedLimit <= 0 || r.ByteLimit <= 0 || r.Completed < 0 || r.CompletedBytes < 0 ||
		r.Completed > r.CompletedLimit || uint64(r.Completed)+r.Evictions != 2*uint64(cycles) || r.CompletedBytes > r.ByteLimit ||
		(r.Completed > 0 && r.CompletedBytes == 0) || (r.Completed == 0 && r.CompletedBytes != 0) {
		return errors.New("jobs or run archive violated terminal ownership budgets")
	}
	if o.Kind != DocNone || o.HasPath || o.PendingTransition || o.Preview || o.OCRRows != 0 ||
		o.Reviews != 0 || o.LegacyReviews != 0 || o.Recoverable != 0 || o.Views != 0 || o.Recent > 1 ||
		o.JobLog > journeySoakJobLogLimit || o.LiveTickets != 0 || o.ActiveWorkers != 0 || o.ActiveLocal != 0 ||
		o.ActiveRun || o.LastAnswer || o.LastError || o.BufferedEvents != 0 {
		return errors.New("controller retained transient chapter ownership")
	}
	n := int64(cycles)
	want := journeySoakCounts{Queued: 4 * n, Running: 3 * n, Canceled: 2 * n, Failed: 2 * n, WorkerCalls: 4 * n, LocalCalls: 2 * n}
	if o.Counts != want {
		return fmt.Errorf("fault schedule did not finish exactly once: got %+v want %+v", o.Counts, want)
	}
	return nil
}

type journeySoakHarness struct {
	c       *Controller
	fixture journeyFixture
	corrupt string
	events  chan jobs.ProgressUpdate
	started chan string
	stop    func()
	stopped chan struct{}

	queued, running, canceled, failed, done atomic.Int64
	workerCalls, localCalls, overflow       atomic.Int64
	activeWorkers, activeLocal              atomic.Int64
}

func newJourneySoak(tb testing.TB) *journeySoakHarness {
	tb.Helper()
	dir := tb.TempDir()
	plan := journeySmallPlan()
	h := &journeySoakHarness{
		fixture: makeJourneyFixture(tb, dir, 1, plan.pages, plan.width, plan.height, make(map[string]bool)),
		corrupt: filepath.Join(dir, "corrupt.khungthoai"),
		events:  make(chan jobs.ProgressUpdate, 1), started: make(chan string, 1), stopped: make(chan struct{}),
	}
	if err := os.WriteFile(h.corrupt, []byte("KHUNGTHOAI\n\xff\xff\xff\xff{}"), 0600); err != nil {
		tb.Fatal(err)
	}
	// Keep B00's controller and scheduler composition. Only local tasks and
	// the existing pageWorker seam are substituted; no vault, HTTP or journal.
	h.c = NewController(Options{DisableAI: true, UserDataDir: filepath.Join(dir, "data"), OnJobUpdate: h.jobEvent})
	h.c.Supervisor = orchestrator.NewSupervisor(orchestrator.SupervisorOptions{LocalHandler: h.localTask})
	h.c.Reviews = review.NewReviewQueue()
	h.stop = sync.OnceFunc(func() {
		go func() { h.c.Shutdown(); close(h.stopped) }()
	})
	tb.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), journeySoakCycleBudget)
		defer cancel()
		if err := h.shutdown(ctx); err != nil {
			tb.Error(err)
		}
	})
	return h
}

func (h *journeySoakHarness) shutdown(parent context.Context) error {
	ctx, cancel := context.WithTimeout(parent, journeySoakCycleBudget)
	defer cancel()
	h.stop()
	select {
	case <-h.stopped:
		return nil
	case <-ctx.Done():
		return fmt.Errorf("bounded controller shutdown: %w", ctx.Err())
	}
}

func (h *journeySoakHarness) jobEvent(u jobs.ProgressUpdate) {
	switch u.State {
	case jobs.StateQueued:
		h.queued.Add(1)
		return
	case jobs.StateRunning:
		h.running.Add(1)
		return
	case jobs.StateCancelled:
		h.canceled.Add(1)
	case jobs.StateError:
		h.failed.Add(1)
	case jobs.StateDone:
		h.done.Add(1)
	default:
		h.overflow.Add(1)
		return
	}
	select {
	case h.events <- u:
	default:
		h.overflow.Add(1)
	}
}

func (h *journeySoakHarness) localTask(ctx context.Context, base *domain.Project, task orchestrator.TaskSpec) (orchestrator.TaskResult, error) {
	h.localCalls.Add(1)
	h.activeLocal.Add(1)
	defer h.activeLocal.Add(-1)
	select {
	case h.started <- task.TaskID:
	case <-ctx.Done():
		return orchestrator.TaskResult{}, ctx.Err()
	}
	switch task.TaskID {
	case "canceled":
		<-ctx.Done()
		// Deliberately return a valid proposal after cancellation. A successful
		// local return cannot regain authority to stage a review or change text.
		draft := document.CloneProjectEditable(base)
		draft.Pages[0].Boxes[0].Text = journeySoakLateText
		return orchestrator.TaskResult{Answer: journeySoakLateText, PatchSet: review.BuildPatchSet(base, draft, 0, review.Provenance{})}, nil
	case "failed":
		return orchestrator.TaskResult{ErrorCode: "SOAK_LOCAL_FAILURE"}, journeySoakLocalError
	case "completed":
		return orchestrator.TaskResult{Answer: base.ProjectID}, nil
	default:
		return orchestrator.TaskResult{}, errors.New("unexpected soak task")
	}
}

// This mock exercises the appcore result fence. It does not speak KTR1 or
// represent an OS worker process, a provider, or a broken pipe.
type journeySoakWorker struct {
	h       *journeySoakHarness
	mode    string
	started chan struct{}
	release chan struct{}
}

func (*journeySoakWorker) Available() bool { return true }

func (w *journeySoakWorker) Call(ctx context.Context, operation string, _ map[string]any, _ []byte, _ imagebridge.ProgressCallback) (imagebridge.Reply, error) {
	if err := ctx.Err(); err != nil {
		return imagebridge.Reply{}, err
	}
	if operation != "ocr" {
		return imagebridge.Reply{}, errors.New("unexpected soak worker operation")
	}
	w.h.workerCalls.Add(1)
	w.h.activeWorkers.Add(1)
	defer w.h.activeWorkers.Add(-1)
	close(w.started)
	switch w.mode {
	case "blocked":
		<-ctx.Done()
		// The facade must also suppress success returned by a canceled mock.
	case "failed":
		return imagebridge.Reply{}, journeySoakWorkerError
	case "late":
		select {
		case <-w.release:
		case <-ctx.Done():
			return imagebridge.Reply{}, ctx.Err()
		}
	case "completed":
	default:
		return imagebridge.Reply{}, errors.New("unexpected soak worker mode")
	}
	return imagebridge.Reply{Meta: map[string]any{"lines": []any{map[string]any{
		"id": "soak-line", "text": journeySoakLateText, "confidence": float64(95),
		"box": []any{float64(10), float64(20), float64(300), float64(200)},
	}}}}, nil
}

func journeySoakCheckContext(tb testing.TB, ctx context.Context) {
	tb.Helper()
	if err := ctx.Err(); err != nil {
		tb.Fatal("soak operation exceeded its context:", err)
	}
}

func journeySoakAwait[T any](tb testing.TB, ctx context.Context, ch <-chan T) T {
	tb.Helper()
	select {
	case value, ok := <-ch:
		if !ok {
			tb.Fatal("soak completion channel closed before its result")
		}
		return value
	case <-ctx.Done():
		tb.Fatal("soak completion exceeded its context:", ctx.Err())
		var zero T
		return zero
	}
}

func (h *journeySoakHarness) awaitJob(tb testing.TB, ctx context.Context, id string, done <-chan error, want error, state jobs.State) {
	tb.Helper()
	got := journeySoakAwait(tb, ctx, done)
	u := journeySoakAwait(tb, ctx, h.events)
	if !errors.Is(got, want) || u.ID != id || u.State != state {
		tb.Fatalf("job %s returned %v / %s / %s; want %v / %s", id, got, u.ID, u.State, want, state)
	}
	// The terminal callback follows closure of done; this check cannot race
	// the producer's send-then-close sequence.
	select {
	case _, ok := <-done:
		if ok {
			tb.Fatal("duplicate job terminal result")
		}
	default:
		tb.Fatal("terminal job retained an open completion channel")
	}
	if h.c.Scheduler.ActiveCount() != 0 {
		tb.Fatal("terminal job still registered")
	}
}

func (h *journeySoakHarness) queuedCancel(tb testing.TB, ctx context.Context, cycle int, page domain.Page) {
	tb.Helper()
	h.c.Scheduler.Pause()
	id := fmt.Sprintf("soak-queued-%d", cycle)
	priority := jobs.PriorityBatch
	if cycle%2 == 0 {
		priority = jobs.PriorityInteractive
	}
	done, err := h.c.Scheduler.Submit(ctx, jobs.Request{ID: id, Operation: "soak-queued", Priority: priority, Work: func(context.Context, func(int, string)) error {
		runtime.KeepAlive(page)
		return errors.New("canceled queued work executed")
	}})
	if err != nil || h.c.Scheduler.ActiveCount() != 1 || !h.c.Scheduler.Cancel(id) || h.c.Scheduler.Cancel(id) {
		tb.Fatalf("queued cancellation did not have exactly one owner: %v", err)
	}
	h.awaitJob(tb, ctx, id, done, context.Canceled, jobs.StateCancelled)
	h.c.Scheduler.Resume()
}

func (h *journeySoakHarness) startOCR(tb testing.TB, ctx context.Context, cycle int, mode string) (*journeySoakWorker, string, <-chan error) {
	tb.Helper()
	w := &journeySoakWorker{h: h, mode: mode, started: make(chan struct{}), release: make(chan struct{})}
	h.c.previewWorker = w
	ticket, err := h.c.BeginPageWork(h.c.Snapshot(), (cycle-1)%h.fixture.Pages, true)
	if err != nil {
		tb.Fatal(err)
	}
	id := fmt.Sprintf("soak-%s-%d", mode, cycle)
	done, err := h.c.Scheduler.Submit(ctx, jobs.Request{ID: id, Operation: "soak-mock-ocr", Priority: jobs.PriorityInteractive, Work: func(ctx context.Context, _ func(int, string)) error {
		rows, err := h.c.RunPageOCRWork(ctx, ticket, "eng", 6, nil)
		if err == nil && (len(rows) != 1 || rows[0].Text != journeySoakLateText) {
			return errors.New("mock OCR did not produce its valid control row")
		}
		return err
	}})
	if err != nil {
		tb.Fatal(err)
	}
	select {
	case <-w.started:
	case <-ctx.Done():
		tb.Fatal("mock OCR did not enter its operation:", ctx.Err())
	}
	return w, id, done
}

func (h *journeySoakHarness) assertPreserved(tb testing.TB, before document.Snapshot) {
	tb.Helper()
	if !reflect.DeepEqual(before, h.c.Snapshot()) || h.c.ActivePath() != h.fixture.path || h.c.DocKind() != DocFile || h.c.PendingTransition() != nil {
		tb.Fatal("failed or canceled operation changed the open chapter")
	}
}

func (h *journeySoakHarness) failedReads(tb testing.TB, ctx context.Context, before document.Snapshot, cycle int) {
	tb.Helper()
	if _, err := h.c.transition(ctx, &TransitionAction{base: before.State, Kind: "open_file", Path: h.corrupt}, false, false); err == nil {
		tb.Fatal("corrupt chapter was accepted")
	}
	h.assertPreserved(tb, before)
	fault := error(io.ErrUnexpectedEOF)
	if cycle%2 == 0 {
		fault = fs.ErrPermission
	}
	var called bool
	pt := &TransitionAction{base: before.State, Kind: "open_file", Path: h.fixture.path, readVerified: func(ctx context.Context) (domain.Project, error) {
		called = true
		if err := ctx.Err(); err != nil {
			return domain.Project{}, err
		}
		return domain.Project{}, fault
	}}
	if _, err := h.c.transition(ctx, pt, false, false); !called || !errors.Is(err, fault) {
		tb.Fatalf("verified-reader fault was bypassed: called=%t err=%v", called, err)
	}
	h.assertPreserved(tb, before)
	canceled, cancel := context.WithCancel(ctx)
	cancel()
	if _, err := h.c.transition(canceled, &TransitionAction{base: before.State, Kind: "open_file", Path: h.fixture.path}, false, false); !errors.Is(err, context.Canceled) {
		tb.Fatalf("canceled open returned %v", err)
	}
	h.assertPreserved(tb, before)
}

func (h *journeySoakHarness) run(tb testing.TB, ctx context.Context, task string) {
	tb.Helper()
	before := h.c.Snapshot()
	id, err := h.c.beginSupervisedRun(ctx, before, h.c.AIConfig(), "B03 local fault schedule", []orchestrator.TaskSpec{{TaskID: task, LocalOnly: true}})
	if err != nil {
		tb.Fatal(err)
	}
	if got := journeySoakAwait(tb, ctx, h.started); got != task {
		tb.Fatalf("local handler started %s, want %s", got, task)
	}
	want := orchestrator.RunCompleted
	if task == "canceled" {
		want = orchestrator.RunCanceled
		if err := h.c.StopActiveRun(); err != nil {
			tb.Fatal(err)
		}
	} else if task == "failed" {
		want = orchestrator.RunFailed
	}
	result, err := h.c.Supervisor.WaitRun(ctx, id)
	if err != nil || result.State != want || len(result.AggregatedPatch.Ops) != 0 {
		tb.Fatalf("local run %s: state=%s err=%v", task, result.State, err)
	}
	if task == "canceled" {
		tr := result.TaskResults[task]
		if tr.State != orchestrator.TaskCanceled || tr.Answer != "" || len(tr.PatchSet.Ops) != 0 {
			tb.Fatal("late canceled local proposal retained authority")
		}
	}
	watchers := make(chan struct{})
	go func() { h.c.runWatchWG.Wait(); close(watchers) }()
	select {
	case <-watchers:
	case <-ctx.Done():
		tb.Fatal("controller run watcher did not quiesce:", ctx.Err())
	}
	if len(h.c.PendingReviewBatches()) != 0 {
		tb.Fatal("local fault schedule staged an unexpected review")
	}
	h.assertPreserved(tb, before)
}

// All page snapshots and job closures remain in this frame. Measurements happen
// only after it returns and after every completion channel and watcher joins.
// Engine edits and the small local fixture-file helpers have synchronous APIs;
// context checks surround them. Transitions, jobs, mocks and runs receive ctx.
func (h *journeySoakHarness) cycle(tb testing.TB, parent context.Context, cycle int) {
	tb.Helper()
	ctx, cancel := context.WithTimeout(parent, journeySoakCycleBudget)
	defer cancel()
	opened, err := h.c.transition(ctx, &TransitionAction{base: h.c.DocumentState(), Kind: "open_file", Path: h.fixture.path}, false, false)
	if err != nil {
		tb.Fatalf("cycle %d open: %v", cycle, err)
	}
	h.fixture.verify(tb, opened)
	h.failedReads(tb, ctx, opened, cycle)
	journeySoakCheckContext(tb, ctx)
	journeyEdit(tb, h.c, opened, cycle)
	beforeClose := h.c.Snapshot()
	h.queuedCancel(tb, ctx, cycle, opened.Project.Pages[0])

	// First establish that the mock row is valid and can reach the inbox.
	h.c.previewWorker = &journeySoakWorker{h: h, mode: "completed", started: make(chan struct{})}
	rows, err := h.c.RunPageOCR(ctx, 0, "eng", 6, nil)
	if err != nil || len(rows) != 1 || len(h.c.OCRInbox()) != 1 {
		tb.Fatalf("positive OCR control: rows=%d err=%v", len(rows), err)
	}
	_, id, done := h.startOCR(tb, ctx, cycle, "blocked")
	if !h.c.Scheduler.Cancel(id) {
		tb.Fatal("active mock OCR was not registered for cancellation")
	}
	h.awaitJob(tb, ctx, id, done, context.Canceled, jobs.StateCancelled)
	if len(h.c.OCRInbox()) != 0 {
		tb.Fatal("canceled OCR success reached the inbox")
	}
	h.assertPreserved(tb, beforeClose)
	_, id, done = h.startOCR(tb, ctx, cycle, "failed")
	h.awaitJob(tb, ctx, id, done, journeySoakWorkerError, jobs.StateError)
	if len(h.c.OCRInbox()) != 0 {
		tb.Fatal("failed OCR populated the inbox")
	}
	h.assertPreserved(tb, beforeClose)
	h.run(tb, ctx, "canceled")
	task := "completed"
	if cycle%2 == 0 {
		task = "failed"
	}
	h.run(tb, ctx, task)

	late, id, done := h.startOCR(tb, ctx, cycle, "late")
	if _, err := h.c.transition(ctx, &TransitionAction{base: beforeClose.State, Kind: "close"}, false, false); !errors.Is(err, ErrNeedsConfirmation) || h.c.PendingTransition() == nil {
		tb.Fatalf("dirty close bypassed confirmation: %v", err)
	}
	if !reflect.DeepEqual(beforeClose, h.c.Snapshot()) || h.c.ActivePath() != h.fixture.path {
		tb.Fatal("close prompt changed unsaved content before confirmation")
	}
	closed, err := h.c.ResolveTransitionContext(ctx, false, "")
	if err != nil || closed.State.Generation <= opened.State.Generation || closed.State.ProjectID == opened.State.ProjectID {
		tb.Fatalf("close did not replace the open instance: %v", err)
	}
	close(late.release)
	h.awaitJob(tb, ctx, id, done, domain.ErrStaleRevision, jobs.StateError)
	if !reflect.DeepEqual(closed, h.c.Snapshot()) || len(h.c.OCRInbox()) != 0 {
		tb.Fatal("late worker result changed a closed chapter")
	}
	journeySoakCheckContext(tb, ctx)
	if _, ok := h.c.Engine.Undo(); ok {
		tb.Fatal("Undo reached a closed chapter")
	}
	if _, ok := h.c.Engine.Redo(); ok {
		tb.Fatal("Redo reached a closed chapter")
	}
	if h.c.Engine.MarkSaved(beforeClose.State.ProjectID, beforeClose.State.Generation, beforeClose.State.Revision) {
		tb.Fatal("stale save marked a closed chapter clean")
	}
	if _, _, err := h.c.Engine.ApplyAt(beforeClose.State, document.UpdateBoxTextCommand{PageIndex: 0, BoxID: document.BoxKey(beforeClose.Project.Pages[0].Boxes[0]), Text: journeySoakLateText}); !errors.Is(err, domain.ErrStaleRevision) {
		tb.Fatalf("stale edit returned %v", err)
	}
	if !reflect.DeepEqual(closed, h.c.Snapshot()) || journeyFileHash(tb, h.fixture.path) != h.fixture.SHA256 {
		tb.Fatal("fault schedule changed the closed document or source file")
	}
	h.c.previewWorker = nil
	journeySoakCheckContext(tb, ctx)
}

func (h *journeySoakHarness) owners() journeySoakOwners {
	s := h.c.Snapshot()
	o := journeySoakOwners{
		Resources: h.c.Resources(), CanUndo: s.CanUndo, CanRedo: s.CanRedo,
		ActiveWorkers: h.activeWorkers.Load(), ActiveLocal: h.activeLocal.Load(), BufferedEvents: len(h.events),
		Counts: journeySoakCounts{Queued: h.queued.Load(), Running: h.running.Load(), Canceled: h.canceled.Load(), Failed: h.failed.Load(), Done: h.done.Load(), WorkerCalls: h.workerCalls.Load(), LocalCalls: h.localCalls.Load(), Overflow: h.overflow.Load()},
	}
	h.c.mu.RLock()
	defer h.c.mu.RUnlock()
	o.Kind, o.HasPath, o.PendingTransition = h.c.docKind, h.c.activePath != "", h.c.pendingTransition != nil
	o.Preview, o.OCRRows, o.LegacyReviews = h.c.redrawPreview != nil, len(h.c.ocrInbox), len(h.c.pendingReview)
	o.Recoverable, o.Views, o.Recent, o.JobLog = len(h.c.recoverableRuns), len(h.c.viewByProject), len(h.c.recentPaths), len(h.c.jobLog)
	o.ActiveRun, o.LastAnswer, o.LastError = h.c.activeRunID != "", h.c.lastRunAnswer != "", h.c.lastRunError != ""
	o.Reviews = len(h.c.Reviews.Pending())
	for _, ticket := range []PageWork{h.c.ocrWork, h.c.redrawWork} {
		if ticket.invalid != nil && !ticket.invalid.Load() {
			o.LiveTickets++
		}
	}
	return o
}

func (h *journeySoakHarness) terminal(tb testing.TB, cycles int) journeySoakOwners {
	tb.Helper()
	o := h.owners()
	if err := journeySoakTerminalError(o, cycles); err != nil {
		journeyJSON(tb, map[string]any{
			"scenario": "B03", "event": "terminal_failure", "at_utc": time.Now().UTC().Format(time.RFC3339Nano),
			"cycle": cycles, "owners": o, "error": err.Error(),
		})
		tb.Fatalf("cycle %d: %v", cycles, err)
	}
	return o
}

func journeySoakMetrics(tb testing.TB) map[string]any {
	tb.Helper()
	samples := []metrics.Sample{
		{Name: "/gc/heap/live:bytes"}, {Name: "/gc/heap/allocs:bytes"}, {Name: "/gc/heap/frees:bytes"},
		{Name: "/gc/heap/objects:objects"}, {Name: "/memory/classes/heap/objects:bytes"},
		{Name: "/memory/classes/heap/released:bytes"}, {Name: "/memory/classes/heap/unused:bytes"},
		{Name: "/sched/goroutines:goroutines"}, {Name: "/gc/cycles/total:gc-cycles"},
		{Name: "/cpu/classes/gc/total:cpu-seconds"},
	}
	metrics.Read(samples)
	out := make(map[string]any, len(samples))
	for _, s := range samples {
		switch s.Value.Kind() {
		case metrics.KindUint64:
			out[s.Name] = s.Value.Uint64()
		case metrics.KindFloat64:
			out[s.Name] = s.Value.Float64()
		default:
			tb.Fatalf("required runtime metric %s is unavailable", s.Name)
		}
	}
	return out
}

func journeySoakEnvironment(parent context.Context) map[string]any {
	out := map[string]any{
		"go": runtime.Version(), "os": runtime.GOOS, "arch": runtime.GOARCH,
		"logical_cpus": runtime.NumCPU(), "gomaxprocs": runtime.GOMAXPROCS(0),
		"physical_ram_bytes": nil, "cpu_model": nil, "rss_bytes": nil, "gpu_bytes": nil,
		"revision": nil, "dirty": nil, "source_tree_digest": nil,
		"identity_scope": "HEAD and dirty status; current source tree has no digest",
	}
	if info, ok := debug.ReadBuildInfo(); ok {
		out["build_settings"] = info.Settings
	}
	for _, query := range []struct {
		key  string
		args []string
	}{{"revision", []string{"rev-parse", "--verify", "HEAD"}}, {"dirty", []string{"status", "--porcelain", "--untracked-files=normal"}}} {
		ctx, cancel := context.WithTimeout(parent, journeySoakCycleBudget)
		cmd := exec.CommandContext(ctx, "git", query.args...)
		cmd.Env = append(os.Environ(), "GIT_OPTIONAL_LOCKS=0")
		cmd.WaitDelay = journeySoakCycleBudget
		data, err := cmd.Output()
		cancel()
		if err != nil {
			out[query.key+"_error"] = err.Error()
		} else if query.key == "dirty" {
			out[query.key] = len(strings.TrimSpace(string(data))) != 0
		} else {
			out[query.key] = strings.TrimSpace(string(data))
		}
	}
	return out
}

// Explicit invocation prevents benchmark calibration or a broad -bench=. from
// accidentally starting a multi-minute run. No short-duration bypass or Skip.
func BenchmarkJourneyB03(b *testing.B) {
	if flag.Lookup("test.bench").Value.String() != "^BenchmarkJourneyB03$" || flag.Lookup("test.benchtime").Value.String() != "1x" || b.N != 1 {
		b.Fatal("use -run=^$ -bench=^BenchmarkJourneyB03$ -benchtime=1x -timeout=70m")
	}
	if err := journeySoakDurationError(*journeySoakDuration); err != nil {
		b.Fatal(err)
	}
	parent, cancel := context.WithTimeout(b.Context(), *journeySoakDuration+journeySoakWarmBudget+2*journeySoakCycleBudget)
	defer cancel()
	h := newJourneySoak(b)
	unsupported := []string{
		"provider transport errors and retries", "IPC truncated, out-of-order and stale frames",
		"real worker hangs, process trees and handles", "storage write quota, disk full and atomic-write failures",
		"OS permission changes", "durable run journals", "GUI/GPU and process-tree RSS",
	}
	journeyJSON(b, map[string]any{
		"scenario": "B03", "event": "configuration", "at_utc": time.Now().UTC().Format(time.RFC3339Nano),
		"environment": journeySoakEnvironment(parent), "fixture": h.fixture, "duration_ns": int64(*journeySoakDuration),
		"warm_cycles": journeySoakWarmCycles, "cycle_timeout_ns": int64(journeySoakCycleBudget),
		"sample_period_ns": int64(journeySoakSamplePeriod), "minimum_post_warm_cycles": journeySoakMinimumCycles,
		"schedule":           []string{"open", "corrupt-open", "reader-EOF-or-permission-hook", "pre-canceled-open", "edit-undo-redo", "queued-cancel", "mock-OCR-positive-control", "active-mock-OCR-cancel-with-late-success", "mock-OCR-failure", "active-local-run-cancel-with-late-proposal", "local-run-complete-or-fail", "dirty-close-discard", "late-mock-OCR", "stale-save-edit-undo-redo"},
		"unsupported_faults": unsupported, "memory_gate": "post-GC live growth <= max(16 MiB, 10% warm live)",
	})
	warmCtx, stopWarm := context.WithTimeout(parent, journeySoakWarmBudget)
	defer stopWarm()
	for cycle := 1; cycle <= journeySoakWarmCycles; cycle++ {
		h.cycle(b, warmCtx, cycle)
		h.terminal(b, cycle)
	}
	stopWarm()
	// The controller, scheduler and bounded archive remain reachable for every
	// sample. Only measurement boundaries collect; cycles never force a GC.
	warm := journeyQuiescentMemory()
	journeyJSON(b, map[string]any{"scenario": "B03", "event": "warm", "at_utc": time.Now().UTC().Format(time.RFC3339Nano), "cycle": journeySoakWarmCycles, "post_gc": warm, "runtime_metrics": journeySoakMetrics(b), "owners": h.owners()})
	start := time.Now()
	until, lastSample := start.Add(*journeySoakDuration), start
	cycles, lastSampleCycle := journeySoakWarmCycles, journeySoakWarmCycles
	var slowest time.Duration
	maxLive := warm.Live
	measure := func(event string) {
		b.StopTimer()
		o := h.terminal(b, cycles)
		m := journeyQuiescentMemory()
		maxLive = max(maxLive, m.Live)
		gateErr := journeySoakGrowthError(warm.Live, m.Live)
		var failure any
		if gateErr != nil {
			failure = gateErr.Error()
		}
		journeyJSON(b, map[string]any{
			"scenario": "B03", "event": event, "at_utc": time.Now().UTC().Format(time.RFC3339Nano),
			"cycle": cycles, "post_warm_cycles": cycles - journeySoakWarmCycles, "elapsed_ns": time.Since(start).Nanoseconds(),
			"slowest_cycle_ns": int64(slowest), "post_gc": m, "runtime_metrics": journeySoakMetrics(b), "owners": o,
			"warm_live_bytes": warm.Live, "live_growth_bytes": int64(m.Live) - int64(warm.Live),
			"growth_allowance_bytes": max(journeySoakGrowthFloor, warm.Live/10), "error": failure,
		})
		if gateErr != nil {
			b.Fatal(gateErr)
		}
		lastSample, lastSampleCycle = time.Now(), cycles
		b.StartTimer()
	}
	b.ResetTimer()
	for time.Now().Before(until) {
		cycleStart := time.Now()
		cycles++
		h.cycle(b, parent, cycles)
		slowest = max(slowest, time.Since(cycleStart))
		h.terminal(b, cycles)
		if cycles-lastSampleCycle >= journeySoakMinimumCycles && time.Since(lastSample) >= journeySoakSamplePeriod {
			measure("sample")
		}
	}
	if cycles-journeySoakWarmCycles < journeySoakMinimumCycles {
		b.Fatal("duration elapsed without ten completed post-warm cycles")
	}
	measure("final")
	b.StopTimer()
	if err := h.shutdown(parent); err != nil {
		b.Fatal(err)
	}
	h.terminal(b, cycles)
	journeyJSON(b, map[string]any{"scenario": "B03", "event": "shutdown", "cycles": cycles, "post_warm_cycles": cycles - journeySoakWarmCycles, "owners": h.owners(), "unsupported_faults": unsupported})
	b.ReportMetric(float64(cycles-journeySoakWarmCycles)/time.Since(start).Seconds(), "cycles/s")
	b.ReportMetric(float64(maxLive-warm.Live), "max-live-growth-B")
}

func TestJourneyB03CycleAndFaultSchedule(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 3*journeySoakCycleBudget)
	defer cancel()
	h := newJourneySoak(t)
	for cycle := 1; cycle <= 2; cycle++ {
		h.cycle(t, ctx, cycle)
		h.terminal(t, cycle)
	}
	if err := h.shutdown(ctx); err != nil {
		t.Fatal(err)
	}
	h.terminal(t, 2)
}

func TestJourneyB03RejectsInvalidDurationsAndHeapObservations(t *testing.T) {
	for _, duration := range []time.Duration{0, -time.Second, journeySoakMinimum - time.Nanosecond, journeySoakMaximum + time.Nanosecond} {
		if journeySoakDurationError(duration) == nil {
			t.Fatalf("accepted invalid duration %s", duration)
		}
	}
	for _, duration := range []time.Duration{journeySoakMinimum, 10 * time.Minute, journeySoakMaximum} {
		if err := journeySoakDurationError(duration); err != nil {
			t.Fatal(err)
		}
	}
	for _, warm := range []uint64{1 << 20, 1 << 30} {
		limit := max(journeySoakGrowthFloor, warm/10)
		for _, current := range []uint64{warm - 1, warm, warm + limit} {
			if err := journeySoakGrowthError(warm, current); err != nil {
				t.Fatal(err)
			}
		}
		if journeySoakGrowthError(warm, warm+limit+1) == nil {
			t.Fatal("accepted live growth one byte beyond the allowance")
		}
	}
	for _, pair := range [][2]uint64{{0, 1}, {1, 0}, {0, 0}} {
		if journeySoakGrowthError(pair[0], pair[1]) == nil {
			t.Fatal("accepted missing heap evidence")
		}
	}
}

func TestJourneyB03TerminalGateRejectsAdversarialOwnership(t *testing.T) {
	valid := journeySoakOwners{Kind: DocNone}
	valid.Resources.Document.History = document.HistoryUsage{EntryLimit: 1, ByteLimit: 1}
	valid.Resources.Runs = orchestrator.RunUsage{CompletedLimit: 1, ByteLimit: 1}
	if err := journeySoakTerminalError(valid, 0); err != nil {
		t.Fatal("valid control rejected:", err)
	}
	completed := valid
	completed.Resources.Runs.Completed = 1
	completed.Resources.Runs.CompletedBytes = 1
	completed.Resources.Runs.Evictions = 1
	completed.Counts = journeySoakCounts{Queued: 4, Running: 3, Canceled: 2, Failed: 2, WorkerCalls: 4, LocalCalls: 2}
	if err := journeySoakTerminalError(completed, 1); err != nil {
		t.Fatal("bounded archive with an evicted run was rejected:", err)
	}
	lost := completed
	lost.Resources.Runs.Evictions = 0
	if journeySoakTerminalError(lost, 1) == nil {
		t.Fatal("accepted a lost completed run without an eviction")
	}
	unaccounted := completed
	unaccounted.Resources.Runs.CompletedBytes = 0
	if journeySoakTerminalError(unaccounted, 1) == nil {
		t.Fatal("accepted a completed run with no accounted bytes")
	}
	for name, mutate := range map[string]func(*journeySoakOwners){
		"source bytes":           func(o *journeySoakOwners) { o.Resources.Document.SourceBytes = 1 },
		"source count":           func(o *journeySoakOwners) { o.Resources.Document.SourceImages = 1 },
		"page":                   func(o *journeySoakOwners) { o.Resources.Document.Pages = 1 },
		"dirty":                  func(o *journeySoakOwners) { o.Resources.Document.State.Dirty = true },
		"history bytes":          func(o *journeySoakOwners) { o.Resources.Document.History.Bytes = 1 },
		"history metadata":       func(o *journeySoakOwners) { o.Resources.Document.History.MetadataBytes = 1 },
		"history asset":          func(o *journeySoakOwners) { o.Resources.Document.History.AssetCount = 1 },
		"history entries":        func(o *journeySoakOwners) { o.Resources.Document.History.Entries = 1 },
		"active job":             func(o *journeySoakOwners) { o.Resources.Jobs = 1 },
		"active run":             func(o *journeySoakOwners) { o.Resources.Runs.Active = 1 },
		"pending proposal":       func(o *journeySoakOwners) { o.Resources.Runs.Pending = 1 },
		"pending bytes":          func(o *journeySoakOwners) { o.Resources.Runs.PendingBytes = 1 },
		"archive bytes":          func(o *journeySoakOwners) { o.Resources.Runs.CompletedBytes = 2 },
		"archive count":          func(o *journeySoakOwners) { o.Resources.Runs.Completed = 2 },
		"missing archive budget": func(o *journeySoakOwners) { o.Resources.Runs.ByteLimit = 0 },
		"review":                 func(o *journeySoakOwners) { o.Reviews = 1 },
		"OCR":                    func(o *journeySoakOwners) { o.OCRRows = 1 },
		"preview":                func(o *journeySoakOwners) { o.Preview = true },
		"ticket":                 func(o *journeySoakOwners) { o.LiveTickets = 1 },
		"worker":                 func(o *journeySoakOwners) { o.ActiveWorkers = 1 },
		"local task":             func(o *journeySoakOwners) { o.ActiveLocal = 1 },
		"late answer":            func(o *journeySoakOwners) { o.LastAnswer = true },
		"transition":             func(o *journeySoakOwners) { o.PendingTransition = true },
		"event":                  func(o *journeySoakOwners) { o.BufferedEvents = 1 },
		"missing schedule":       func(o *journeySoakOwners) { o.Counts.WorkerCalls = 1 },
		"unexpected success":     func(o *journeySoakOwners) { o.Counts.Done = 1 },
		"event overflow":         func(o *journeySoakOwners) { o.Counts.Overflow = 1 },
	} {
		t.Run(name, func(t *testing.T) {
			broken := valid
			mutate(&broken)
			if journeySoakTerminalError(broken, 0) == nil {
				t.Fatal("terminal gate accepted a deliberately broken owner observation")
			}
		})
	}
}
