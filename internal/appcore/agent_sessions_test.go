package appcore

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/wiothemilo-lang/Nixio/internal/agent/orchestrator"
	"github.com/wiothemilo-lang/Nixio/internal/agent/review"
	"github.com/wiothemilo-lang/Nixio/internal/agent/session"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

func TestSessionManagerControlsAndGenerationFence(t *testing.T) {
	c := NewController(Options{UserDataDir: t.TempDir()})
	t.Cleanup(c.Shutdown)
	c.Supervisor.Shutdown()
	started, release := make(chan struct{}), make(chan struct{})
	c.Supervisor = orchestrator.NewSupervisor(orchestrator.SupervisorOptions{Journal: c.Journal, LocalHandler: func(ctx context.Context, _ *domain.Project, task orchestrator.TaskSpec) (orchestrator.TaskResult, error) {
		if task.TaskID == "first" {
			close(started)
			select {
			case <-release:
			case <-ctx.Done():
				return orchestrator.TaskResult{}, ctx.Err()
			}
		}
		return orchestrator.TaskResult{}, nil
	}})
	p := makeTestChapter(t, "33333333-3333-4333-8333-333333333331", "A", "before")
	if _, err := c.OpenNewProject(p, true); err != nil {
		t.Fatal(err)
	}
	scope := c.SessionScope()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	id, err := c.beginSupervisedRun(ctx, c.Engine.Snapshot(), c.AIConfig(), "test", []orchestrator.TaskSpec{
		{TaskID: "first", LocalOnly: true}, {TaskID: "second", LocalOnly: true, DependsOn: []string{"first"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	list := c.AgentSessions(scope)
	if len(list.Live) != 1 || len(list.Live[0].Stages) != 2 || len(list.Live[0].Stages[1].DependsOn) != 1 || list.Live[0].Stages[1].DependsOn[0] != "first" || list.Live[0].Budget.MaxWallTime <= 0 {
		t.Fatalf("live graph: %+v", list)
	}
	if err := c.ControlAgentSession(scope, id, SessionPause, "", ""); err != nil {
		t.Fatal(err)
	}
	if got := c.AgentSessions(scope).Live[0]; !got.Paused || !got.CanControl {
		t.Fatalf("pause: %+v", got)
	}
	if err := c.ControlAgentSession(scope, id, SessionSteer, list.Live[0].Stages[0].AgentID, "local does not consume steering"); !errors.Is(err, orchestrator.ErrInvalidTransition) {
		t.Fatalf("local steering: %v", err)
	}
	if err := c.ControlAgentSession(scope, id, SessionResume, "", ""); err != nil {
		t.Fatal(err)
	}
	close(release)
	if _, err := c.Supervisor.WaitRun(ctx, id); err != nil {
		t.Fatal(err)
	}
	c.runWatchWG.Wait()
	list = c.AgentSessions(scope)
	if len(list.Archived) != 1 || list.Archived[0].CanControl || len(list.Archived[0].Stages) != 2 || len(list.Archived[0].Stages[1].DependsOn) != 1 {
		t.Fatalf("archive: %+v", list)
	}
	if err := c.ControlAgentSession(scope, id, SessionCancel, "", ""); !errors.Is(err, orchestrator.ErrInvalidTransition) {
		t.Fatalf("terminal cancel: %v", err)
	}
	if _, err := c.OpenNewProject(p, true); err != nil {
		t.Fatal(err)
	}
	if len(c.AgentSessions(c.SessionScope()).Archived) != 0 || !errors.Is(c.ControlAgentSession(scope, id, SessionCancel, "", ""), orchestrator.ErrStaleGeneration) {
		t.Fatal("old generation exposed")
	}
}

func TestSessionManagerReviewAndLiveCancellation(t *testing.T) {
	c := NewController(Options{UserDataDir: t.TempDir()})
	t.Cleanup(c.Shutdown)
	c.Supervisor.Shutdown()
	started := make(chan struct{}, 1)
	c.Supervisor = orchestrator.NewSupervisor(orchestrator.SupervisorOptions{LocalHandler: func(ctx context.Context, p *domain.Project, task orchestrator.TaskSpec) (orchestrator.TaskResult, error) {
		if task.TaskID == "proposal" {
			return orchestrator.TaskResult{PatchSet: review.PatchSet{Ops: []review.PatchOp{{
				Kind: review.OpUpdateBox, PageID: p.Pages[0].ID, EntityID: p.Pages[0].Boxes[0].ID,
				Field: "text", BeforeJSON: []byte(`"before"`), AfterJSON: []byte(`"after"`), Accepted: true,
			}}}}, nil
		}
		started <- struct{}{}
		<-ctx.Done()
		return orchestrator.TaskResult{}, ctx.Err()
	}})
	p := makeTestChapter(t, "33333333-3333-4333-8333-333333333331", "A", "before")
	if _, err := c.OpenNewProject(p, true); err != nil {
		t.Fatal(err)
	}
	scope := c.SessionScope()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	start := func(task string, generation int64) string {
		t.Helper()
		id, err := c.Supervisor.BeginRun(ctx, &p, orchestrator.RunConfig{ProjectGeneration: generation}, []orchestrator.TaskSpec{{TaskID: task, LocalOnly: true}})
		if err != nil {
			t.Fatal(err)
		}
		return id
	}
	wait := func(id string) orchestrator.RunSnapshot {
		t.Helper()
		s, err := c.Supervisor.WaitRun(ctx, id)
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	reviewID := start("proposal", scope.Generation)
	wait(reviewID)
	rows := c.AgentSessions(scope)
	if len(rows.Review) != 1 || rows.Review[0].RunID != reviewID || rows.Review[0].CanControl || len(rows.Review[0].Stages) != 1 || len(rows.Archived) != 0 {
		t.Fatalf("awaiting review: %+v", rows)
	}
	if err := c.ControlAgentSession(scope, reviewID, SessionCancel, "", ""); !errors.Is(err, ErrSessionAction) {
		t.Fatalf("cancel pending review: %v", err)
	}
	foreign := start("proposal", scope.Generation+1)
	wait(foreign)
	if err := c.ControlAgentSession(scope, foreign, SessionCancel, "", ""); !errors.Is(err, ErrSessionUnavailable) {
		t.Fatalf("cancel foreign generation: %v", err)
	}
	if err := c.Supervisor.ResolveReview(reviewID, scope.ProjectID, scope.Generation, orchestrator.ReviewDiscarded); err != nil {
		t.Fatal(err)
	}
	rows = c.AgentSessions(scope)
	if len(rows.Review) != 0 || len(rows.Archived) != 1 || rows.Archived[0].Budget != orchestrator.DefaultRunBudget() {
		t.Fatalf("review moved to archive with limits: %+v", rows)
	}
	for _, action := range []AgentSessionAction{SessionCancelAgent, SessionCancel} {
		id := start("blocking", scope.Generation)
		select {
		case <-started:
		case <-ctx.Done():
			t.Fatal(ctx.Err())
		}
		live := c.AgentSessions(scope).Live
		if len(live) != 1 || live[0].RunID != id || len(live[0].Stages) != 1 || !live[0].Stages[0].CanCancel {
			t.Fatalf("live cancel: %+v", live)
		}
		if err := c.ControlAgentSession(scope, id, action, live[0].Stages[0].AgentID, ""); err != nil {
			t.Fatal(err)
		}
		end := wait(id)
		if end.TaskStates["blocking"] != orchestrator.TaskCanceled || (action == SessionCancel && end.State != orchestrator.RunCanceled) {
			t.Fatalf("cancel %s: %s %v", action, end.State, end.TaskStates)
		}
	}
}

func TestSessionJournalReturnsBoundedStructuredEventsForCurrentProject(t *testing.T) {
	c := NewController(Options{UserDataDir: t.TempDir()})
	t.Cleanup(c.Shutdown)
	p := makeTestChapter(t, "33333333-3333-4333-8333-333333333331", "A", "before")
	if _, err := c.OpenNewProject(p, true); err != nil {
		t.Fatal(err)
	}
	scope := c.SessionScope()
	cp := session.RunCheckpoint{RunID: "recover", State: "interrupted", ProjectID: p.ProjectID, ProjectGeneration: scope.Generation, ResumeNote: "secret"}
	for i := 1; i <= session.MaxCheckpointEvents; i++ {
		cp.Events = append(cp.Events, session.EventRecord{Seq: int64(i), Kind: "task_state", State: "returned", Summary: "secret", TaskID: "secret", ErrorCode: "secret"})
	}
	cp.Events[len(cp.Events)-1].State = "/private/secret"
	if err := c.Journal.SaveCheckpoint(cp); err != nil {
		t.Fatal(err)
	}
	cp.RunID, cp.ProjectID = "foreign", "foreign"
	if err := c.Journal.SaveCheckpoint(cp); err != nil {
		t.Fatal(err)
	}
	c.RefreshRecoverableRuns()
	if got := c.AgentSessions(scope).Recovery; len(got) != 1 || got[0].RunID != "recover" {
		t.Fatalf("recovery: %+v", got)
	}
	got, err := c.AgentSessionJournal(t.Context(), scope, "recover")
	if err != nil || len(got) != 50 || got[49].Seq != session.MaxCheckpointEvents || strings.Contains(fmt.Sprint(got), "secret") {
		t.Fatalf("journal: %+v %v", got, err)
	}
	if _, err := c.AgentSessionJournal(t.Context(), scope, "foreign"); !errors.Is(err, orchestrator.ErrForeignRun) {
		t.Fatalf("foreign journal: %v", err)
	}
}
