package orchestrator

import (
	"slices"
	"sort"
	"time"
)

type sessionStageSpec struct {
	id, role string
	deps     []string
}

type SessionStage struct {
	ID, Role, AgentID      string
	DependsOn              []string
	State                  TaskState
	StartedAt, CompletedAt time.Time
	CanCancel              bool
	CanSteer               bool
	RetryToken             string
}

// SessionView deliberately excludes provider data, objectives, results and patches.
type SessionView struct {
	RunID                  string
	State                  RunState
	Budget                 RunBudget
	GlobalConcurrency      int
	StartedAt, CompletedAt time.Time
	Paused, CanControl     bool
	Stages                 []SessionStage
}

func (d *TaskDAG) sessionGraph() []sessionStageSpec {
	d.mu.Lock()
	defer d.mu.Unlock()
	out := make([]sessionStageSpec, 0, len(d.order))
	for _, id := range d.order {
		out = append(out, sessionStageSpec{id, string(d.tasks[id].Role), slices.Clone(d.deps[id])})
	}
	return out
}

func (mr *managedRun) sessionView(global int) SessionView {
	mr.mu.Lock()
	v := SessionView{RunID: mr.cfg.RunID, State: mr.state, Budget: mr.cfg.Budget, GlobalConcurrency: global,
		StartedAt: mr.metrics.StartedAt, CompletedAt: mr.metrics.CompletedAt, Paused: mr.paused,
		CanControl: !mr.state.IsTerminal() && mr.ctx.Err() == nil}
	agents := make(map[string]SessionStage, len(mr.agents))
	for _, a := range mr.agents {
		agents[a.TaskID] = SessionStage{AgentID: a.AgentID, StartedAt: a.StartedAt, CompletedAt: a.CompletedAt,
			CanCancel: v.CanControl && mr.agentCancels[a.AgentID] != nil && a.State != AgentCanceled}
		if c := mr.agentControls[a.AgentID]; c != nil && v.CanControl && c.ctx.Err() == nil {
			stage := agents[a.TaskID]
			stage.CanSteer, stage.RetryToken = true, c.retryToken
			agents[a.TaskID] = stage
		}
	}
	mr.mu.Unlock()
	states, results := mr.dag.snapshot(false)
	v.Stages = sessionStages(mr.dag.sessionGraph(), states, results, agents)
	return v
}

func sessionStages(graph []sessionStageSpec, states map[string]TaskState, results map[string]TaskResult, agents map[string]SessionStage) []SessionStage {
	out := make([]SessionStage, 0, len(graph))
	for _, stage := range graph {
		a := agents[stage.id]
		r := results[stage.id]
		if a.StartedAt.IsZero() {
			a.StartedAt = r.StartedAt
		}
		if a.CompletedAt.IsZero() {
			a.CompletedAt = r.CompletedAt
		}
		a.ID, a.Role, a.State, a.DependsOn = stage.id, stage.role, states[stage.id], slices.Clone(stage.deps)
		out = append(out, a)
	}
	return out
}

func (s *Supervisor) SessionViews(projectID string, generation int64) []SessionView {
	s.mu.Lock()
	a := &s.archive
	a.prune(a.now())
	var active []*managedRun
	var saved []*runRecord
	for _, mr := range s.runs {
		if mr.cfg.ProjectID == projectID && mr.cfg.ProjectGeneration == generation {
			active = append(active, mr)
		}
	}
	for _, group := range []map[string]*runRecord{a.pending, a.completed} {
		for _, r := range group {
			if r.view.ProjectID == projectID && r.view.ProjectGeneration == generation {
				saved = append(saved, r)
			}
		}
	}
	s.mu.Unlock()
	out := make([]SessionView, 0, len(active)+len(saved))
	global := cap(s.globalSem)
	for _, mr := range active {
		out = append(out, mr.sessionView(global))
	}
	for _, r := range saved {
		v := r.view
		agents := make(map[string]SessionStage, len(v.Agents))
		for _, a := range v.Agents {
			agents[a.TaskID] = SessionStage{AgentID: a.AgentID, StartedAt: a.StartedAt, CompletedAt: a.CompletedAt}
		}
		out = append(out, SessionView{RunID: v.RunID, State: v.State, Budget: v.sessionBudget, GlobalConcurrency: global,
			StartedAt: v.Metrics.StartedAt, CompletedAt: v.Metrics.CompletedAt,
			Stages: sessionStages(v.sessionGraph, v.TaskStates, v.TaskResults, agents)})
	}
	sort.Slice(out, func(i, j int) bool {
		x, y := out[i], out[j]
		xAt, yAt := x.CompletedAt, y.CompletedAt
		if xAt.IsZero() {
			xAt = x.StartedAt
		}
		if yAt.IsZero() {
			yAt = y.StartedAt
		}
		if xAt.Equal(yAt) {
			return x.RunID < y.RunID
		}
		return xAt.After(yAt)
	})
	return out
}

type SessionAction string

const (
	SessionCancel      SessionAction = "cancel"
	SessionPause       SessionAction = "pause"
	SessionResume      SessionAction = "resume"
	SessionCancelAgent SessionAction = "cancel_agent"
	SessionSteer       SessionAction = "steer"
	SessionRetry       SessionAction = "retry"
)

func (s *Supervisor) ControlSession(projectID string, generation int64, id string, action SessionAction, agentID string, input ...string) error {
	if len(input) > 1 {
		return ErrInvalidTransition
	}
	mr, saved, err := s.lookup(id)
	if err != nil {
		// Expiration tombstones do not retain scope, so they cannot prove ownership.
		return ErrForeignRun
	}
	if saved != nil {
		if saved.view.ProjectID != projectID || saved.view.ProjectGeneration != generation {
			return ErrForeignRun
		}
		return ErrInvalidTransition
	}
	if mr.cfg.ProjectID != projectID || mr.cfg.ProjectGeneration != generation {
		return ErrForeignRun
	}
	// Use the scoped run pointer throughout. A registry lookup by ID after
	// validation could retarget a request after expiration and explicit ID reuse.
	switch action {
	case SessionCancel:
		if mr.requestStop("user_stopped") {
			return nil
		}
	case SessionPause, SessionResume:
		return mr.setSessionPaused(action == SessionPause)
	case SessionCancelAgent:
		ok, err := mr.cancelAgent(agentID, "user_stopped")
		if err != nil || ok {
			return err
		}
	case SessionSteer, SessionRetry:
		if len(input) != 1 {
			return ErrInvalidTransition
		}
		if err := mr.controlSessionStep(action, agentID, input[0]); err != nil {
			return err
		}
		summary := "User direction queued"
		if action == SessionRetry {
			summary = "User requested provider step retry"
		}
		s.emitEvent(mr, agentID, "", string(action), "running", summary, "")
		return nil
	}
	return ErrInvalidTransition
}
