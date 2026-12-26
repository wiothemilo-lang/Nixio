package orchestrator

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/wiothemilo-lang/Nixio/internal/agent"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

func TestStopRunCancelsParentBeforeDrainingChild(t *testing.T) {
	project := makeMultiPageProject(1)
	started := make(chan struct{})
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	supervisor := NewSupervisor(SupervisorOptions{
		LocalHandler: func(ctx context.Context, _ *domain.Project, _ TaskSpec) (TaskResult, error) {
			close(started)
			<-ctx.Done()
			return TaskResult{}, ctx.Err()
		},
	})
	t.Cleanup(supervisor.Shutdown)
	id, err := supervisor.BeginRun(ctx, project, RunConfig{
		ProjectID: project.ProjectID, ProjectGeneration: 1, BaseRevision: 1, Budget: DefaultRunBudget(),
	}, []TaskSpec{{TaskID: "qa", Role: agent.RoleQA, LocalOnly: true}})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal("local QA task did not start")
	}

	// Record parent state at the exact point StopRun drains a child. This
	// catches the completion race without depending on scheduler timing.
	run, ok := supervisor.getRun(id)
	if !ok {
		t.Fatal("started run missing")
	}
	run.mu.Lock()
	var parentAtDrain error
	for childID, stop := range run.agentCancels {
		run.agentCancels[childID] = func() {
			parentAtDrain = run.ctx.Err()
			stop()
		}
	}
	run.mu.Unlock()

	if err := supervisor.StopRun(id, "user_clicked_stop"); err != nil {
		t.Fatal(err)
	}
	if !errors.Is(parentAtDrain, context.Canceled) {
		t.Errorf("child was drained before the parent observed cancellation: %v", parentAtDrain)
	}
	snap, err := supervisor.WaitRun(ctx, id)
	if err != nil || snap.State != RunCanceled || snap.StopReason != "user_clicked_stop" || len(snap.AggregatedPatch.Ops) != 0 {
		t.Fatalf("expected a canceled run without proposals, got %+v, %v", snap, err)
	}
}

func TestSteerEventsCanRaceWithPauseAndResume(t *testing.T) {
	const turns = 24
	events := make(chan RunEvent, turns)
	started := make(chan struct{})
	project := makeMultiPageProject(1)
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	supervisor := NewSupervisor(SupervisorOptions{
		LocalHandler: func(ctx context.Context, _ *domain.Project, _ TaskSpec) (TaskResult, error) {
			close(started)
			<-ctx.Done()
			return TaskResult{}, ctx.Err()
		},
	})
	t.Cleanup(supervisor.Shutdown)
	id, err := supervisor.BeginRun(ctx, project, RunConfig{
		ProjectID: project.ProjectID, ProjectGeneration: 1, BaseRevision: 1, Budget: DefaultRunBudget(),
		OnEvent: func(event RunEvent) {
			if event.Kind == "steer" {
				events <- event
			}
		},
	}, []TaskSpec{{TaskID: "qa", Role: agent.RoleQA, LocalOnly: true}})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-started:
	case <-ctx.Done():
		t.Fatal("local QA task did not start")
	}

	begin, transitioned := make(chan struct{}), make(chan error, 1)
	go func() {
		<-begin
		for range turns {
			if err := supervisor.PauseRun(id); err != nil {
				transitioned <- err
				return
			}
			if err := supervisor.ResumeRun(id); err != nil {
				transitioned <- err
				return
			}
		}
		transitioned <- nil
	}()
	close(begin)
	for range turns {
		msg, err := supervisor.SteerRun(id, "coordinator", "Keep glossary spellings")
		if err != nil || msg.Kind != MsgSteer || msg.RunID != id {
			t.Fatalf("steer delivery failed: %+v, %v", msg, err)
		}
	}
	if err := <-transitioned; err != nil {
		t.Fatal(err)
	}
	if len(events) != turns {
		t.Fatalf("steer events %d, expected %d", len(events), turns)
	}
	for range turns {
		event := <-events
		if event.State != string(RunPaused) && event.State != string(RunRunning) {
			t.Errorf("steer event has invalid state %q", event.State)
		}
	}
}
