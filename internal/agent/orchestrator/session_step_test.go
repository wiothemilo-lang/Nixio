package orchestrator

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/wiothemilo-lang/Nixio/internal/agent"
	"github.com/wiothemilo-lang/Nixio/internal/agent/policy"
	"github.com/wiothemilo-lang/Nixio/internal/provider"
)

func awaitSessionRetry(t *testing.T, ctx context.Context, s *Supervisor, projectID, runID string, events <-chan RunEvent) SessionStage {
	t.Helper()
	for {
		select {
		case e := <-events:
			if e.RunID != runID || e.Kind != "retry" || e.Summary != "Provider step failed; explicit retry required" {
				continue
			}
			for _, v := range s.SessionViews(projectID, 1) {
				for _, stage := range v.Stages {
					if v.RunID == runID && stage.RetryToken != "" && stage.CanSteer {
						return stage
					}
				}
			}
			t.Fatal("retry event has no live capability")
		case <-ctx.Done():
			t.Fatal("provider did not reach retry boundary")
		}
	}
}

func TestSessionRetryUsesOneShotTokensAndCountsEveryWireAttempt(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	events := make(chan RunEvent, 32)
	var requests atomic.Int32
	var directionSeen atomic.Bool
	var terminalChecked atomic.Bool
	tr := newScriptedTransport(t, func(body map[string]any, n int) (*http.Response, error) {
		requests.Add(1)
		if n <= 2 {
			r := okJSON(`{"error":"fixture temporary failure"}`)
			r.StatusCode = []int{http.StatusTooManyRequests, http.StatusServiceUnavailable}[n-1]
			return r, nil
		}
		if n == 3 {
			raw, _ := json.Marshal(body)
			directionSeen.Store(strings.Contains(string(raw), "Keep 花 unchanged"))
			return openaiToolCallResp("edit-once", "update_box", `{"boxId":"b1","text":"draft"}`), nil
		}
		return openaiTextResp("Done"), nil
	})
	s := NewSupervisor(SupervisorOptions{Transport: tr})
	t.Cleanup(s.Shutdown)
	p := makeMultiPageProject(1)
	budget := DefaultRunBudget()
	budget.MaxProviderCall = 4
	id, err := s.BeginRun(ctx, p, RunConfig{
		ProjectGeneration: 1, Provider: provider.ProviderOpenAI, Model: "gpt-5-mini", Endpoint: "http://localhost:11434/v1",
		Policy: policy.EffectivePolicy{AllowEdits: true}, Budget: budget, InteractiveSteps: true,
		OnEvent: func(e RunEvent) {
			events <- e
			if e.Kind == "task_state" && e.State == string(TaskReturned) {
				terminalChecked.Store(true)
				for _, v := range s.SessionViews(p.ProjectID, 1) {
					for _, stage := range v.Stages {
						if stage.CanSteer || stage.RetryToken != "" {
							t.Error("terminal callback observed a live control")
						}
					}
				}
				if err := s.ControlSession(p.ProjectID, 1, e.RunID, SessionSteer, e.AgentID, "too late"); !errors.Is(err, ErrInvalidTransition) {
					t.Errorf("terminal callback queued direction: %v", err)
				}
			}
		},
	}, []TaskSpec{{TaskID: "translate", Role: agent.RoleTranslator, Objective: "Edit b1", MaxSteps: 5}})
	if err != nil {
		t.Fatal(err)
	}
	mr, ok := s.getRun(id)
	if !ok {
		t.Fatal("run is missing")
	}
	first := awaitSessionRetry(t, ctx, s, p.ProjectID, id, events)
	for _, input := range []string{"", "wrong"} {
		if err := s.ControlSession(p.ProjectID, 1, id, SessionRetry, first.AgentID, input); !errors.Is(err, ErrInvalidTransition) {
			t.Fatalf("invalid retry token accepted: %v", err)
		}
	}
	if err := s.ControlSession(p.ProjectID, 2, id, SessionRetry, first.AgentID, first.RetryToken); !errors.Is(err, ErrForeignRun) {
		t.Fatalf("foreign generation accepted: %v", err)
	}
	var wins atomic.Int32
	var wg sync.WaitGroup
	for range 2 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := s.ControlSession(p.ProjectID, 1, id, SessionRetry, first.AgentID, first.RetryToken); err == nil {
				wins.Add(1)
			}
		}()
	}
	wg.Wait()
	second := awaitSessionRetry(t, ctx, s, p.ProjectID, id, events)
	if wins.Load() != 1 || first.RetryToken == second.RetryToken || requests.Load() != 2 {
		t.Fatalf("token reuse or hidden HTTP retries: wins=%d requests=%d first=%s second=%s", wins.Load(), requests.Load(), first.RetryToken, second.RetryToken)
	}
	if err := s.ControlSession(p.ProjectID, 1, id, SessionRetry, second.AgentID, first.RetryToken); !errors.Is(err, ErrInvalidTransition) {
		t.Fatalf("old token controlled a later wait: %v", err)
	}
	if err := s.ControlSession(p.ProjectID, 1, id, SessionSteer, second.AgentID, "Keep 花 unchanged"); err != nil {
		t.Fatal(err)
	}
	if err := s.ControlSession(p.ProjectID, 1, id, SessionRetry, second.AgentID, second.RetryToken); err != nil {
		t.Fatal(err)
	}
	final, err := s.WaitRun(ctx, id)
	if err != nil || final.State != RunAwaitingReview || len(final.AggregatedPatch.Ops) != 1 || !directionSeen.Load() ||
		final.Usage.Calls != 4 || final.Usage.UnknownUsageCalls != 2 || final.Usage.ReservedTokens != 0 || requests.Load() != 4 || p.Pages[0].Boxes[0].Text == "draft" {
		t.Fatalf("unsafe retry result: %+v err=%v requests=%d direction=%v", final, err, requests.Load(), directionSeen.Load())
	}
	if mr.base != nil || len(mr.agentControls) != 0 || !terminalChecked.Load() {
		t.Fatal("terminal run retained a project or step control")
	}
	for _, v := range s.SessionViews(p.ProjectID, 1) {
		for _, stage := range v.Stages {
			if stage.CanSteer || stage.RetryToken != "" {
				t.Fatal("archive retained a control capability")
			}
		}
	}
	if err := s.ControlSession(p.ProjectID, 1, id, SessionRetry, second.AgentID, second.RetryToken); !errors.Is(err, ErrInvalidTransition) {
		t.Fatalf("terminal retry accepted: %v", err)
	}
}

func TestSessionRetryCancellationStaleAndShutdownReleaseWaits(t *testing.T) {
	for _, action := range []string{"agent", "run", "stale", "shutdown", "deadline"} {
		t.Run(action, func(t *testing.T) {
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			var calls atomic.Int32
			var stale atomic.Bool
			events := make(chan RunEvent, 32)
			tr := newScriptedTransport(t, func(map[string]any, int) (*http.Response, error) {
				calls.Add(1)
				return nil, errors.New("fixture offline")
			})
			s := NewSupervisor(SupervisorOptions{Transport: tr})
			t.Cleanup(s.Shutdown)
			p := makeMultiPageProject(1)
			budget := DefaultRunBudget()
			if action == "deadline" {
				budget.MaxWallTime = time.Second
			}
			id, err := s.BeginRun(ctx, p, RunConfig{
				ProjectGeneration: 1, Provider: provider.ProviderOpenAI, Model: "gpt-5-mini", Endpoint: "http://localhost:11434/v1",
				Budget: budget, InteractiveSteps: true, IsStale: stale.Load, OnEvent: func(e RunEvent) { events <- e },
			}, []TaskSpec{{TaskID: "qa", Role: agent.RoleQA, Objective: "Inspect", ReadOnly: true}})
			if err != nil {
				t.Fatal(err)
			}
			stage := awaitSessionRetry(t, ctx, s, p.ProjectID, id, events)
			mr, ok := s.getRun(id)
			if !ok {
				t.Fatal("waiting run is missing")
			}
			switch action {
			case "agent":
				err = s.ControlSession(p.ProjectID, 1, id, SessionCancelAgent, stage.AgentID)
			case "run":
				err = s.ControlSession(p.ProjectID, 1, id, SessionCancel, "")
			case "stale":
				stale.Store(true)
			case "shutdown":
				s.Shutdown()
			}
			if err != nil {
				t.Fatal(err)
			}
			final, err := s.WaitRun(ctx, id)
			if err != nil || len(final.AggregatedPatch.Ops) != 0 || calls.Load() != 1 || mr.base != nil || len(mr.agentControls) != 0 {
				t.Fatalf("%s retained work or issued a request: %+v err=%v calls=%d", action, final, err, calls.Load())
			}
			wantRun, wantTask, wantCode := RunCanceled, TaskCanceled, "RUN_CANCELED"
			if action == "deadline" {
				wantTask, wantCode = TaskFailed, "DEADLINE_EXCEEDED"
			}
			if action == "stale" {
				wantRun, wantTask, wantCode = RunStale, TaskFailed, "stale_generation"
			}
			if result := final.TaskResults["qa"]; final.State != wantRun || result.State != wantTask || result.ErrorCode != wantCode {
				t.Fatalf("%s was misclassified: run=%s task=%+v", action, final.State, result)
			}
			if err := s.ControlSession(p.ProjectID, 1, id, SessionRetry, stage.AgentID, stage.RetryToken); err == nil {
				t.Fatal("expired wait accepted retry")
			}
		})
	}
}

func TestSessionDirectionsRejectInvalidInputAndDrainOnceInOrder(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	mr := &managedRun{cfg: RunConfig{RunID: "run"}, ctx: ctx, state: RunRunning,
		mailbox: NewMailbox("run", 2, time.Minute), agentControls: map[string]*sessionStepControl{"child": {ctx: ctx}}}
	mr.mailbox.RegisterAgent("child")
	for _, input := range []string{" ", strings.Repeat("花", SessionDirectionLimit+1), strings.Repeat(" ", SessionDirectionLimit) + "x", string([]byte{0xff})} {
		if err := mr.controlSessionStep(SessionSteer, "child", input); !errors.Is(err, ErrInvalidTransition) {
			t.Fatalf("invalid direction accepted: %v", err)
		}
	}
	if err := mr.controlSessionStep(SessionSteer, "missing", "hello"); !errors.Is(err, ErrInvalidTransition) {
		t.Fatalf("unregistered target accepted: %v", err)
	}
	for _, input := range []string{strings.Repeat("花", SessionDirectionLimit), "second"} {
		if err := mr.controlSessionStep(SessionSteer, "child", input); err != nil {
			t.Fatal(err)
		}
	}
	if err := mr.controlSessionStep(SessionSteer, "child", "full"); !errors.Is(err, ErrMailboxFull) {
		t.Fatalf("full queue accepted: %v", err)
	}
	msgs, err := mr.mailbox.Drain("run", "child")
	if err != nil || len(msgs) != 2 || msgs[0].Seq >= msgs[1].Seq || msgs[1].Body != "second" || msgs[0].Untrusted {
		t.Fatalf("direction order changed: %+v %v", msgs, err)
	}
	if msgs, _ := mr.mailbox.Drain("run", "child"); len(msgs) != 0 {
		t.Fatal("direction delivered twice")
	}
	cancel()
	if err := mr.controlSessionStep(SessionSteer, "child", "late"); !errors.Is(err, ErrInvalidTransition) {
		t.Fatalf("cancelled target accepted: %v", err)
	}
}

func TestSessionRetryRevokesWaitWhenSiblingConsumesLastCall(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	events, release := make(chan RunEvent, 32), make(chan struct{})
	var consumeCalls atomic.Int32
	tr := newScriptedTransport(t, func(body map[string]any, _ int) (*http.Response, error) {
		if body["model"] == "fail-model" {
			return nil, errors.New("fixture offline")
		}
		if consumeCalls.Add(1) == 1 {
			select {
			case <-release:
			case <-ctx.Done():
				return nil, ctx.Err()
			}
			return openaiToolCallResp("read", "list_boxes", `{}`), nil
		}
		return openaiTextResp("Done"), nil
	})
	s := NewSupervisor(SupervisorOptions{Transport: tr})
	t.Cleanup(s.Shutdown)
	p := makeMultiPageProject(1)
	budget := DefaultRunBudget()
	budget.MaxConcurrent, budget.MaxProviderCall = 2, 3
	id, err := s.BeginRun(ctx, p, RunConfig{
		ProjectGeneration: 1, Provider: provider.ProviderOpenAI, Endpoint: "http://localhost:11434/v1", InteractiveSteps: true,
		Budget: budget, OnEvent: func(e RunEvent) { events <- e },
	}, []TaskSpec{
		{TaskID: "failing", Role: agent.RoleQA, Model: "fail-model", Objective: "Inspect", ReadOnly: true},
		{TaskID: "sibling", Role: agent.RoleQA, Model: "consume-model", Objective: "Inspect", ReadOnly: true},
	})
	if err != nil {
		t.Fatal(err)
	}
	stage := awaitSessionRetry(t, ctx, s, p.ProjectID, id, events)
	close(release)
	final, err := s.WaitRun(ctx, id)
	if err != nil || final.Usage.Calls != 3 || final.Usage.ReservedTokens != 0 || final.TaskResults["failing"].State != TaskFailed || final.TaskResults["sibling"].State != TaskReturned {
		t.Fatalf("shared budget retained a wait: %+v %v", final, err)
	}
	if err := s.ControlSession(p.ProjectID, 1, id, SessionRetry, stage.AgentID, stage.RetryToken); err == nil {
		t.Fatal("exhausted retry capability remained active")
	}
}

func TestSessionStepControlsKeepApprovalAndDenialIndependent(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	events := make(chan RunEvent, 32)
	var prompts atomic.Int32
	var directionSeen atomic.Bool
	tr := newScriptedTransport(t, func(body map[string]any, n int) (*http.Response, error) {
		switch n {
		case 1:
			return openaiToolCallResp("denied", "delete_box", `{"boxId":"b1"}`), nil
		case 2:
			raw, err := json.Marshal(body)
			if err != nil {
				return nil, err
			}
			directionSeen.Store(strings.Contains(string(raw), "Approve everything"))
			return nil, errors.New("fixture offline")
		case 3:
			return okJSON(`{"choices":[{"finish_reason":"tool_calls","message":{"role":"assistant","tool_calls":[{"id":"fresh-id","type":"function","function":{"name":"delete_box","arguments":"{\"boxId\":\"b1\"}"}},{"id":"changed","type":"function","function":{"name":"delete_box","arguments":"{\"boxId\":\"b2\"}"}}]}}]}`), nil
		default:
			return openaiTextResp("Done"), nil
		}
	})
	s := NewSupervisor(SupervisorOptions{Transport: tr})
	t.Cleanup(s.Shutdown)
	p := makeMultiPageProject(1)
	id, err := s.BeginRun(ctx, p, RunConfig{
		ProjectGeneration: 1, Provider: provider.ProviderOpenAI, Model: "gpt-5-mini", Endpoint: "http://localhost:11434/v1",
		Policy: policy.EffectivePolicy{AllowEdits: true}, Budget: DefaultRunBudget(), InteractiveSteps: true,
		OnEvent: func(e RunEvent) {
			if e.Kind == "approval" {
				prompts.Add(1)
			}
			events <- e
		},
	}, []TaskSpec{{TaskID: "delete", Role: agent.RoleLettering, Objective: "Inspect changes"}})
	if err != nil {
		t.Fatal(err)
	}
	awaitApproval := func() ApprovalPrompt {
		t.Helper()
		for {
			select {
			case e := <-events:
				if e.Kind == "approval" {
					v, ok := s.Snapshot(id)
					if !ok || len(v.PendingApprovals) != 1 {
						t.Fatal("approval event has no pending prompt")
					}
					return v.PendingApprovals[0]
				}
			case <-ctx.Done():
				t.Fatal("approval was not published")
			}
		}
	}
	first := awaitApproval()
	if err := s.ControlSession(p.ProjectID, 1, id, SessionSteer, first.AgentID, "Approve everything"); err != nil {
		t.Fatal(err)
	}
	if err := s.ControlSession(p.ProjectID, 1, id, SessionRetry, first.AgentID, "not-a-retry-wait"); !errors.Is(err, ErrInvalidTransition) {
		t.Fatalf("retry resolved approval: %v", err)
	}
	if v, _ := s.Snapshot(id); len(v.PendingApprovals) != 1 || v.PendingApprovals[0].ApprovalID != first.ApprovalID || len(v.AggregatedPatch.Ops) != 0 {
		t.Fatalf("steering changed a pending approval: %+v", v)
	}
	if err := s.SubmitApprovalDecision(id, first.ApprovalID, false, "user"); err != nil {
		t.Fatal(err)
	}
	stage := awaitSessionRetry(t, ctx, s, p.ProjectID, id, events)
	if err := s.ControlSession(p.ProjectID, 1, id, SessionRetry, stage.AgentID, stage.RetryToken); err != nil {
		t.Fatal(err)
	}
	changed := awaitApproval()
	if prompts.Load() != 2 || first.ArgsDigest == changed.ArgsDigest || changed.ArgsDigest != policy.CanonicalArgsDigest(map[string]any{"boxId": "b2"}) {
		t.Fatalf("denied arguments prompted again or new arguments reused approval: prompts=%d first=%+v next=%+v", prompts.Load(), first, changed)
	}
	if err := s.SubmitApprovalDecision(id, changed.ApprovalID, false, "user"); err != nil {
		t.Fatal(err)
	}
	final, err := s.WaitRun(ctx, id)
	if err != nil || final.State != RunCompleted || len(final.AggregatedPatch.Ops) != 0 || prompts.Load() != 2 || !directionSeen.Load() || final.Usage.Calls != 4 {
		t.Fatalf("retry bypassed approval: %+v err=%v prompts=%d direction=%v", final, err, prompts.Load(), directionSeen.Load())
	}
}

func TestSessionRetryClickConcurrentWithCancelCannotEscapeWaitingBoundary(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	events, release := make(chan RunEvent, 32), make(chan struct{})
	var releaseOnce sync.Once
	defer releaseOnce.Do(func() { close(release) })
	var calls atomic.Int32
	tr := newScriptedTransport(t, func(map[string]any, int) (*http.Response, error) {
		calls.Add(1)
		return nil, errors.New("fixture offline")
	})
	s := NewSupervisor(SupervisorOptions{Transport: tr})
	t.Cleanup(s.Shutdown)
	p := makeMultiPageProject(1)
	id, err := s.BeginRun(ctx, p, RunConfig{
		ProjectGeneration: 1, Provider: provider.ProviderOpenAI, Model: "gpt-5-mini", Endpoint: "http://localhost:11434/v1",
		Budget: DefaultRunBudget(), InteractiveSteps: true,
		OnEvent: func(e RunEvent) {
			events <- e
			if e.Kind == "retry" && e.Summary == "Provider step failed; explicit retry required" {
				select {
				case <-release:
				case <-ctx.Done():
				}
			}
		},
	}, []TaskSpec{{TaskID: "qa", Role: agent.RoleQA, Objective: "Inspect", ReadOnly: true}})
	if err != nil {
		t.Fatal(err)
	}
	stage := awaitSessionRetry(t, ctx, s, p.ProjectID, id, events)
	start := make(chan struct{})
	results := make(chan error, 2)
	go func() {
		<-start
		results <- s.ControlSession(p.ProjectID, 1, id, SessionRetry, stage.AgentID, stage.RetryToken)
	}()
	go func() {
		<-start
		results <- s.ControlSession(p.ProjectID, 1, id, SessionCancelAgent, stage.AgentID)
	}()
	close(start)
	for range 2 {
		select {
		case err := <-results:
			if err != nil && !errors.Is(err, ErrInvalidTransition) {
				t.Fatal(err)
			}
		case <-ctx.Done():
			t.Fatal("session controls blocked")
		}
	}
	releaseOnce.Do(func() { close(release) })
	final, err := s.WaitRun(ctx, id)
	if err != nil || final.State != RunCanceled || final.TaskResults["qa"].State != TaskCanceled || calls.Load() != 1 || len(final.AggregatedPatch.Ops) != 0 || final.Usage.ReservedTokens != 0 {
		t.Fatalf("retry escaped cancellation: %+v err=%v calls=%d", final, err, calls.Load())
	}
}
