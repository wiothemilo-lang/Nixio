package appcore

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os/exec"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"runtime/metrics"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/jobs"
	"github.com/wiothemilo-lang/Nixio/internal/storage"
)

const journeySmallCycles = 100

type journeyMemory struct {
	Live       uint64 `json:"heap_live_bytes"`
	Objects    uint64 `json:"heap_objects"`
	InUse      uint64 `json:"heap_inuse_bytes"`
	Goroutines int    `json:"goroutines"`
}

// Only measurement boundaries force a collection. The regular regression test
// uses ownership assertions and never depends on timing, GC or a finalizer.
func journeyQuiescentMemory() journeyMemory {
	runtime.GC()
	var stats runtime.MemStats
	runtime.ReadMemStats(&stats)
	samples := []metrics.Sample{{Name: "/gc/heap/live:bytes"}}
	metrics.Read(samples)
	return journeyMemory{Live: samples[0].Value.Uint64(), Objects: stats.HeapObjects, InUse: stats.HeapInuse, Goroutines: runtime.NumGoroutine()}
}

type journeySample struct {
	Scenario  string `json:"scenario"`
	Iteration int    `json:"iteration"`
	Cycle     int    `json:"cycle"`
	journeyDimensions
	OpenNS         int64         `json:"open_ns"`
	SaveNS         *int64        `json:"save_ns"`
	EditUndoRedoNS *int64        `json:"edit_undo_redo_ns"`
	CancelNS       *int64        `json:"cancel_ns"`
	CloseNS        int64         `json:"close_ns"`
	OpenHeapAlloc  uint64        `json:"open_heap_alloc_bytes"`
	AfterClose     journeyMemory `json:"post_close_gc"`
	ActiveJobs     int           `json:"active_jobs"`
	History        int           `json:"history_entries"`
	Dirty          bool          `json:"dirty"`
}

// A short operation can measure zero on coarse clocks; null means unmeasured.
func journeyElapsed(start time.Time) *int64 {
	ns := time.Since(start).Nanoseconds()
	return &ns
}

func journeyJSON(tb testing.TB, value any) {
	tb.Helper()
	data, err := json.Marshal(value)
	if err != nil {
		tb.Fatal(err)
	}
	// Keep each JSON record on its own line even if the benchmark runner has
	// already printed the benchmark name. Do not retain logs in testing.B.
	fmt.Printf("\n%s\n", data)
}

func journeyEnvironment() map[string]any {
	env := map[string]any{
		"go": runtime.Version(), "os": runtime.GOOS, "arch": runtime.GOARCH,
		"logical_cpus": runtime.NumCPU(), "gomaxprocs": runtime.GOMAXPROCS(0),
		"gpu_measured": false, "physical_ram_bytes": nil, "revision": nil,
	}
	if info, ok := debug.ReadBuildInfo(); ok {
		for _, s := range info.Settings {
			switch s.Key {
			case "CGO_ENABLED", "-race", "-trimpath", "GOAMD64", "GOARM64":
				env[s.Key] = s.Value
			}
		}
	}
	if out, err := exec.Command("git", "rev-parse", "--verify", "HEAD").Output(); err == nil {
		env["revision"] = strings.TrimSpace(string(out))
	}
	return env
}

type journeyJobs struct {
	queued, canceled, unexpected, ran atomic.Int64
}

func (j *journeyJobs) event(u jobs.ProgressUpdate) {
	switch u.State {
	case jobs.StateQueued:
		j.queued.Add(1)
	case jobs.StateCancelled:
		j.canceled.Add(1)
	default:
		j.unexpected.Add(1)
	}
}

func (j *journeyJobs) cancel(tb testing.TB, c *Controller, cycle int, page domain.Page) {
	tb.Helper()
	id := fmt.Sprintf("journey-%d", cycle)
	priority := jobs.PriorityBatch
	if cycle%2 == 0 {
		priority = jobs.PriorityInteractive
	}
	done, err := c.Scheduler.Submit(tb.Context(), jobs.Request{ID: id, Operation: "journey", Priority: priority, Work: func(context.Context, func(int, string)) error {
		j.ran.Add(1)
		// A real request owns a captured page for its lifetime.
		runtime.KeepAlive(page)
		return nil
	}})
	if err != nil || c.Scheduler.ActiveCount() != 1 || !c.Scheduler.Cancel(id) || c.Scheduler.Cancel(id) {
		tb.Fatalf("cycle %d: job submit/cancel invariant failed: %v", cycle, err)
	}
	select {
	case result, ok := <-done:
		if !ok || !errors.Is(result, context.Canceled) {
			tb.Fatalf("cycle %d: wrong terminal result %v", cycle, result)
		}
	default:
		tb.Fatal("queued cancellation did not deliver a result")
	}
	select {
	case _, ok := <-done:
		if ok {
			tb.Fatal("duplicate terminal result")
		}
	default:
		tb.Fatal("queued cancellation did not close the completion channel")
	}
	if j.queued.Load() != int64(cycle) || j.canceled.Load() != int64(cycle) || j.unexpected.Load() != 0 || j.ran.Load() != 0 || c.Scheduler.ActiveCount() != 0 {
		tb.Fatalf("cycle %d: queued work ran, remained active or emitted extra events", cycle)
	}
}

func journeyEdit(tb testing.TB, c *Controller, opened document.Snapshot, cycle int) {
	tb.Helper()
	i := (cycle - 1) % len(opened.Project.Pages)
	box := opened.Project.Pages[i].Boxes[0]
	cmd := document.UpdateBoxTextCommand{PageIndex: i, BoxID: document.BoxKey(box), Text: fmt.Sprintf("Đã sửa %d", cycle)}
	_, edited, err := c.Engine.ApplyAt(opened.State, cmd)
	if err != nil || !edited.State.Dirty || !edited.CanUndo || edited.CanRedo || edited.Project.Pages[i].Boxes[0].Text != cmd.Text || len(c.Engine.HistoryEntries("")) != 1 {
		tb.Fatalf("cycle %d: edit did not create one undo entry: %v", cycle, err)
	}
	undone, ok := c.Engine.Undo()
	if !ok || undone.State.Dirty || undone.CanUndo || !undone.CanRedo || undone.Project.Pages[i].Boxes[0].Text != box.Text {
		tb.Fatalf("cycle %d: undo lost the saved boundary", cycle)
	}
	redone, ok := c.Engine.Redo()
	if !ok || !redone.State.Dirty || !redone.CanUndo || redone.CanRedo || redone.Project.Pages[i].Boxes[0].Text != cmd.Text {
		tb.Fatalf("cycle %d: redo did not restore the edit", cycle)
	}
}

// No Snapshot escapes this function: the caller measures only after the
// controller, scheduler and history have relinquished the open chapter.
func journeyVisit(tb testing.TB, c *Controller, f journeyFixture, j *journeyJobs, s *journeySample, measure bool) {
	tb.Helper()
	start := time.Now()
	opened, err := c.OpenFile(f.path, false)
	s.OpenNS = time.Since(start).Nanoseconds()
	if err != nil {
		tb.Fatalf("cycle %d: open failed (%T)", s.Cycle, err)
	}
	if measure {
		var m runtime.MemStats
		runtime.ReadMemStats(&m)
		s.OpenHeapAlloc = m.HeapAlloc
	}
	f.verify(tb, opened)
	if c.ActivePath() != f.path || c.DocKind() != DocFile || len(c.Engine.HistoryEntries("")) != 0 {
		tb.Fatal("opened wrong source or inherited history")
	}
	if j != nil {
		start = time.Now()
		journeyEdit(tb, c, opened, s.Cycle)
		s.EditUndoRedoNS = journeyElapsed(start)
		start = time.Now()
		j.cancel(tb, c, s.Cycle, opened.Project.Pages[0])
		s.CancelNS = journeyElapsed(start)
	} else {
		start = time.Now()
		result, err := c.SaveProject("")
		s.SaveNS = journeyElapsed(start)
		if err != nil || result.Backup != storage.BackupWritten || result.Bytes != f.FileBytes || c.Engine.Snapshot().State.Dirty {
			tb.Fatalf("cycle %d: save failed or produced an unexpected backup (%T)", s.Cycle, err)
		}
		if journeyFileHash(tb, f.path+".bak") != f.SHA256 {
			tb.Fatal("backup did not preserve prior chapter bytes")
		}
	}
	start = time.Now()
	closed, err := c.CloseDocument(false)
	if j != nil {
		if !errors.Is(err, ErrNeedsConfirmation) || c.PendingTransition() == nil || !c.Engine.Snapshot().State.Dirty {
			tb.Fatal("dirty close bypassed confirmation")
		}
		closed, err = c.ResolveTransition(false, "")
	}
	s.CloseNS = time.Since(start).Nanoseconds()
	if err != nil || closed.Project == nil || len(closed.Project.Pages) != 0 ||
		closed.State.Generation <= opened.State.Generation || closed.State.ProjectID == opened.State.ProjectID ||
		closed.CanUndo || closed.CanRedo || c.ActivePath() != "" || c.DocKind() != DocNone || c.PendingTransition() != nil {
		tb.Fatalf("cycle %d: close left stale document state (%T)", s.Cycle, err)
	}
	if _, ok := c.Engine.Undo(); ok {
		tb.Fatal("undo reached a closed chapter")
	}
	if _, ok := c.Engine.Redo(); ok {
		tb.Fatal("redo reached a closed chapter")
	}
	if c.Engine.MarkSaved(opened.State.ProjectID, opened.State.Generation, opened.State.Revision) {
		tb.Fatal("stale save marked another generation clean")
	}
	if _, _, err := c.Engine.ApplyAt(opened.State, document.UpdateBoxTextCommand{PageIndex: 0, BoxID: document.BoxKey(opened.Project.Pages[0].Boxes[0]), Text: "stale"}); !errors.Is(err, domain.ErrStaleRevision) {
		tb.Fatalf("late edit from closed chapter returned %v", err)
	}
	s.ActiveJobs = c.Scheduler.ActiveCount()
	s.History = len(c.Engine.HistoryEntries(""))
	s.Dirty = c.Engine.Snapshot().State.Dirty
	if s.ActiveJobs != 0 || s.History != 0 || s.Dirty || journeyFileHash(tb, f.path) != f.SHA256 {
		tb.Fatalf("cycle %d: stale ownership, dirty state or source mutation", s.Cycle)
	}
}

type journeyPlan struct {
	name                                   string
	chapters, pages, width, height, cycles int
	edit                                   bool
}

func runJourney(tb testing.TB, plan journeyPlan, b *testing.B) {
	tb.Helper()
	dir := tb.TempDir()
	fixtures := make([]journeyFixture, plan.chapters)
	seen := make(map[string]bool)
	for i := range fixtures {
		fixtures[i] = makeJourneyFixture(tb, dir, i+1, plan.pages, plan.width, plan.height, seen)
	}
	if len(seen) != plan.chapters*plan.pages {
		tb.Fatal("unexpected fixture cardinality")
	}
	iterations := 1
	if b != nil {
		iterations = b.N
		journeyJSON(tb, map[string]any{"scenario": plan.name, "environment": journeyEnvironment(), "fixtures": fixtures, "cycles": plan.cycles})
		b.ResetTimer()
	}
	for iteration := 1; iteration <= iterations; iteration++ {
		runJourneyCycles(tb, plan, fixtures, filepath.Join(dir, fmt.Sprintf("data-%d", iteration)), iteration, b)
	}
}

func runJourneyCycles(tb testing.TB, plan journeyPlan, fixtures []journeyFixture, dataDir string, iteration int, b *testing.B) {
	tb.Helper()
	var j *journeyJobs
	opts := Options{DisableAI: true, UserDataDir: dataDir}
	if plan.edit {
		j = &journeyJobs{}
		opts.OnJobUpdate = j.event
	}
	c := NewController(opts)
	defer c.Shutdown()
	if j != nil {
		c.Scheduler.Pause()
	}
	if b != nil {
		b.StopTimer()
		journeyJSON(tb, map[string]any{"scenario": plan.name, "iteration": iteration, "baseline_post_gc": journeyQuiescentMemory()})
		b.StartTimer()
	}
	for cycle := 1; cycle <= plan.cycles; cycle++ {
		for _, f := range fixtures {
			s := journeySample{Scenario: plan.name, Iteration: iteration, Cycle: cycle, journeyDimensions: f.journeyDimensions}
			journeyVisit(tb, c, f, j, &s, b != nil)
			if b != nil {
				b.StopTimer()
				s.AfterClose = journeyQuiescentMemory()
				journeyJSON(tb, s)
				b.StartTimer()
			}
		}
	}
	if j != nil {
		c.Scheduler.Resume()
		c.Shutdown()
		if j.ran.Load() != 0 || j.unexpected.Load() != 0 || j.canceled.Load() != int64(plan.cycles) || c.Scheduler.ActiveCount() != 0 {
			tb.Fatal("canceled work survived resume/shutdown")
		}
	}
}

func journeySmallPlan() journeyPlan {
	return journeyPlan{name: "B00", chapters: 1, pages: 3, width: 160, height: 224, cycles: journeySmallCycles, edit: true}
}

func TestJourneyB00(t *testing.T) { runJourney(t, journeySmallPlan(), nil) }

// Exercise the large benchmark's two-chapter save path with bounded test data.
func TestJourneySaveReopenSmall(t *testing.T) {
	runJourney(t, journeyPlan{name: "save-smoke", chapters: 2, pages: 3, width: 96, height: 128, cycles: 2}, nil)
}

func BenchmarkJourneyB00(b *testing.B) { runJourney(b, journeySmallPlan(), b) }

func BenchmarkJourneyB01(b *testing.B) {
	if flag.Lookup("test.benchtime").Value.String() != "1x" {
		b.Fatal("use -bench '^BenchmarkJourneyB01$' -benchtime=1x for the 4K fixture")
	}
	runJourney(b, journeyPlan{name: "B01", chapters: 2, pages: 50, width: 3840, height: 2160, cycles: 10}, b)
}
