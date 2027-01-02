package appcore

import (
	"context"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/wiothemilo-lang/Nixio/internal/agent/orchestrator"
	"github.com/wiothemilo-lang/Nixio/internal/agent/review"
	"github.com/wiothemilo-lang/Nixio/internal/agent/session"
	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

func startReviewFixture(t *testing.T, c *Controller) review.ReviewBatch {
	t.Helper()
	snap := c.Engine.Snapshot()
	id, err := c.beginSupervisedRun(t.Context(), snap, c.AIConfig(), "Review", []orchestrator.TaskSpec{{TaskID: "one", LocalOnly: true}})
	if err != nil {
		t.Fatal(err)
	}
	if got, err := c.Supervisor.WaitRun(t.Context(), id); err != nil || got.State != orchestrator.RunAwaitingReview {
		t.Fatalf("review not ready: %s, %v", got.State, err)
	}
	c.runWatchWG.Wait()
	for _, b := range c.PendingReviewBatches() {
		if b.RunID == id {
			return b
		}
	}
	t.Fatal("lost pending review")
	return review.ReviewBatch{}
}

func TestControllerReleasesOnlyDecidedReviewsAndPreservesUnresolvedRecovery(t *testing.T) {
	c := NewController(Options{UserDataDir: t.TempDir()})
	t.Cleanup(c.Shutdown)
	c.Supervisor.Shutdown()
	c.Supervisor = orchestrator.NewSupervisor(orchestrator.SupervisorOptions{Journal: c.Journal, LocalHandler: func(_ context.Context, p *domain.Project, _ orchestrator.TaskSpec) (orchestrator.TaskResult, error) {
		draft := document.CloneProjectEditable(p)
		draft.Pages[0].Boxes[0].Text += "!"
		return orchestrator.TaskResult{Answer: strings.Repeat("a", 6000), PatchSet: review.BuildPatchSet(p, draft, 0, review.Provenance{})}, nil
	}})
	p := makeTestChapter(t, "33333333-3333-4333-8333-333333333332", "first", "old")
	if _, err := c.OpenNewProject(p, true); err != nil {
		t.Fatal(err)
	}
	first, second := startReviewFixture(t, c), startReviewFixture(t, c)
	if len(c.ActiveRunSummary().LastAnswer) < 6000 {
		t.Error("a child preview replaced the complete run response")
	}
	if _, err := c.RestoreCheckpointToReview(first.RunID); !errors.Is(err, orchestrator.ErrInvalidTransition) || len(c.PendingReviewBatches()) != 2 {
		t.Fatalf("duplicate recovery was queued: %v", err)
	}
	if res, err := c.ApplyReviewBatch(first.BatchID); err != nil || res.Applied != 1 {
		t.Fatalf("apply: %+v %v", res, err)
	}
	if u := c.Supervisor.Usage(); u.Pending != 1 || u.Completed != 1 {
		t.Errorf("accepted proposal still pinned or wrong sibling discarded: %+v", u)
	}
	c.DiscardReviewBatch(second.BatchID)
	for _, b := range []review.ReviewBatch{first, second} {
		cp, err := c.Journal.LoadCheckpoint(b.RunID)
		if err != nil || cp.PendingPatchSet != nil || cp.State != string(orchestrator.RunCompleted) {
			t.Errorf("resolved proposal can be restored on restart: %s %v", cp.State, err)
		}
	}
	if u := c.Supervisor.Usage(); u.PendingBytes != 0 || u.Pending != 0 || u.Completed != 2 {
		t.Errorf("released reviews: %+v", u)
	}
	third := startReviewFixture(t, c)
	if _, err := c.OpenNewProject(p, true); err != nil {
		t.Fatal(err)
	}
	got, err := c.Supervisor.WaitRun(t.Context(), third.RunID)
	if err != nil || got.State != orchestrator.RunStale || len(got.AggregatedPatch.Ops) != 0 || c.Supervisor.Usage().Pending != 0 || len(c.PendingReviewBatches()) > 0 {
		t.Errorf("old generation still owns a live proposal: %s, %v", got.State, err)
	}
	if cp, err := c.Journal.LoadCheckpoint(third.RunID); err != nil || cp.PendingPatchSet == nil {
		t.Fatalf("session switch lost undecided recovery: %v", err)
	}
	if got := c.Engine.Snapshot(); got.Project.Pages[0].Boxes[0].Text != "old" || got.CanUndo {
		t.Fatal("old generation changed the reopened chapter")
	}
}

func TestRecoveredRunsCacheIsMetadataOnlyAndRejectsForeignPatch(t *testing.T) {
	c := NewController(Options{UserDataDir: t.TempDir()})
	t.Cleanup(c.Shutdown)
	p := makeTestChapter(t, "33333333-3333-4333-8333-333333333331", "A", "before")
	if _, err := c.OpenNewProject(p, true); err != nil {
		t.Fatal(err)
	}
	for _, state := range []string{"interrupted", "completed", "awaiting_review"} {
		cp := session.RunCheckpoint{RunID: state, State: state, ProjectID: p.ProjectID, Events: []session.EventRecord{{Seq: 1}}}
		if state != "completed" {
			cp.PendingPatchSet = &review.PatchSet{ProjectID: "foreign", Ops: []review.PatchOp{{OpID: "wrong"}}}
		}
		if err := c.Journal.SaveCheckpoint(cp); err != nil {
			t.Fatal(err)
		}
	}
	c.RefreshRecoverableRuns()
	if got := c.RecoverableRuns(); len(got) != 2 {
		t.Errorf("recovery included completed history: %d", len(got))
	}
	for _, cp := range c.recoverableRuns {
		if cp.PendingPatchSet != nil || len(cp.Events) != 0 {
			t.Error("cached a full checkpoint in the UI list")
		}
	}
	if _, err := c.RestoreCheckpointToReview("interrupted"); !errors.Is(err, review.ErrForeignProject) || len(c.PendingReviewBatches()) != 0 {
		t.Fatalf("foreign patch allowed through local wrapper: %v", err)
	}
}

func TestRejectedRestoredReviewCannotBeReplayedOnRestart(t *testing.T) {
	c := NewController(Options{UserDataDir: t.TempDir()})
	t.Cleanup(c.Shutdown)
	p := makeTestChapter(t, "33333333-3333-4333-8333-333333333331", "A", "before")
	if _, err := c.OpenNewProject(p, true); err != nil {
		t.Fatal(err)
	}
	snap := c.Engine.Snapshot()
	draft := document.CloneProjectEditable(snap.Project)
	draft.Pages[0].Boxes[0].Text = "rejected"
	ps := review.BuildPatchSet(snap.Project, draft, 0, review.Provenance{})
	const id = "saved-proposal"
	if err := c.Journal.SaveCheckpoint(session.RunCheckpoint{RunID: id, ProjectID: p.ProjectID, State: "awaiting_review", PendingPatchSet: &ps}); err != nil {
		t.Fatal(err)
	}
	c.RefreshRecoverableRuns()
	b, err := c.RestoreCheckpointToReview(id)
	if err != nil {
		t.Fatal(err)
	}
	c.DiscardReviewBatch(b.BatchID)
	if _, err := c.RestoreCheckpointToReview(id); !errors.Is(err, document.ErrNoOp) || len(c.RecoverableRuns()) != 0 {
		t.Fatalf("a rejected proposal was still restorable: %v", err)
	}
}

func TestControllerAdmitsOnlyOneRunAndFencesStartsAfterShutdown(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	var finished atomic.Int32
	c := NewController(Options{UserDataDir: t.TempDir(), OnAgentUpdate: func(ev orchestrator.RunEvent) {
		if ev.Kind == "run_finished" {
			finished.Add(1)
		}
	}})
	t.Cleanup(c.Shutdown)
	c.Supervisor.Shutdown()
	c.Supervisor = orchestrator.NewSupervisor(orchestrator.SupervisorOptions{LocalHandler: func(ctx context.Context, _ *domain.Project, _ orchestrator.TaskSpec) (orchestrator.TaskResult, error) {
		<-ctx.Done()
		return orchestrator.TaskResult{}, ctx.Err()
	}})
	snap, err := c.OpenNewProject(makeTestChapter(t, "33333333-3333-4333-8333-333333333332", "before", "before"), true)
	if err != nil {
		t.Fatal(err)
	}
	begin := func() error {
		_, err := c.beginSupervisedRun(ctx, snap, c.AIConfig(), "test", []orchestrator.TaskSpec{{TaskID: "wait", LocalOnly: true}})
		return err
	}
	const count = 10
	results := make(chan error, count)
	gate := make(chan struct{})
	for range count {
		go func() {
			<-gate
			results <- begin()
		}()
	}
	close(gate)
	started := 0
	for range count {
		if err := <-results; err == nil {
			started++
		} else if !errors.Is(err, orchestrator.ErrInvalidTransition) {
			t.Errorf("unexpected admission error: %v", err)
		}
	}
	if started != 1 {
		t.Errorf("admitted %d concurrent turns on one controller", started)
	}
	c.Shutdown()
	if c.Supervisor.Usage().Active != 0 || finished.Load() > 1 || ctx.Err() != nil {
		t.Errorf("shutdown left active watchers or published superseded results: %d", finished.Load())
	}
	if err := begin(); !errors.Is(err, orchestrator.ErrRunCanceled) {
		t.Errorf("admission after close: %v", err)
	}
}
