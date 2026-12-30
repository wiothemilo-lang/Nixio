package appcore

import (
	"context"
	"errors"
	"time"

	"github.com/wiothemilo-lang/Nixio/internal/agent/orchestrator"
	"github.com/wiothemilo-lang/Nixio/internal/agent/session"
)

const (
	sessionRecoveryLimit = 32
	sessionJournalLimit  = 50
)

type SessionScope struct {
	ProjectID  string
	Generation int64
}

type AgentSession = orchestrator.SessionView
type AgentSessionAction = orchestrator.SessionAction

const (
	SessionCancel      = orchestrator.SessionCancel
	SessionPause       = orchestrator.SessionPause
	SessionResume      = orchestrator.SessionResume
	SessionCancelAgent = orchestrator.SessionCancelAgent
	SessionSteer       = orchestrator.SessionSteer
	SessionRetry       = orchestrator.SessionRetry
)

const SessionDirectionLimit = orchestrator.SessionDirectionLimit

var (
	ErrSessionStale       = orchestrator.ErrStaleGeneration
	ErrSessionUnavailable = orchestrator.ErrForeignRun
	ErrSessionAction      = orchestrator.ErrInvalidTransition
	ErrSessionJournal     = errors.New("SESSION_JOURNAL_UNAVAILABLE")
)

type SessionRecovery struct {
	RunID, State string
	UpdatedAt    time.Time
}

type AgentSessionList struct {
	Live, Review, Archived []AgentSession
	Recovery               []SessionRecovery
}

type SessionJournalEvent struct {
	Seq         int64
	At          time.Time
	Kind, State string
}

func (c *Controller) SessionScope() SessionScope {
	c.mu.RLock()
	defer c.mu.RUnlock()
	if c.closed || c.docKind == DocNone {
		return SessionScope{}
	}
	s := c.DocumentState()
	return SessionScope{ProjectID: s.ProjectID, Generation: s.Generation}
}

func (c *Controller) AgentSessions(scope SessionScope) AgentSessionList {
	var out AgentSessionList
	if scope.ProjectID == "" || scope != c.SessionScope() || c.Supervisor == nil {
		return out
	}
	ids := make(map[string]bool)
	for _, row := range c.Supervisor.SessionViews(scope.ProjectID, scope.Generation) {
		ids[row.RunID] = true
		switch {
		case row.State == orchestrator.RunAwaitingReview:
			out.Review = append(out.Review, row)
		case row.State.IsTerminal():
			out.Archived = append(out.Archived, row)
		default:
			out.Live = append(out.Live, row)
		}
	}
	c.mu.RLock()
	for _, cp := range c.recoverableRuns {
		if cp.ProjectID != scope.ProjectID || !session.ValidRunID(cp.RunID) || ids[cp.RunID] || c.Reviews.HasRun(cp.RunID) {
			continue
		}
		out.Recovery = append(out.Recovery, SessionRecovery{cp.RunID, sessionState(cp.State), cp.UpdatedAt})
		if len(out.Recovery) == sessionRecoveryLimit {
			break
		}
	}
	c.mu.RUnlock()
	if scope != c.SessionScope() {
		return AgentSessionList{}
	}
	return out
}

func (c *Controller) ControlAgentSession(scope SessionScope, runID string, action AgentSessionAction, agentID, input string) error {
	if !c.transitionMu.TryLock() {
		return ErrSessionStale
	}
	defer c.transitionMu.Unlock()
	if scope.ProjectID == "" || scope != c.SessionScope() {
		return ErrSessionStale
	}
	if c.Supervisor == nil {
		return ErrSessionUnavailable
	}
	return c.Supervisor.ControlSession(scope.ProjectID, scope.Generation, runID, action, agentID, input)
}

// AgentSessionJournal reads one bounded, verified checkpoint. Recovery is
// project-scoped across restarts; the caller's open generation still fences publication.
func (c *Controller) AgentSessionJournal(ctx context.Context, scope SessionScope, id string) ([]SessionJournalEvent, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if scope.ProjectID == "" || scope != c.SessionScope() {
		return nil, ErrSessionStale
	}
	if !session.ValidRunID(id) {
		return nil, ErrSessionUnavailable
	}
	if c.Journal == nil {
		return nil, ErrSessionJournal
	}
	cp, err := c.Journal.LoadCheckpoint(id)
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if scope != c.SessionScope() {
		return nil, ErrSessionStale
	}
	if err != nil {
		if errors.Is(err, session.ErrCheckpointNotFound) {
			return nil, ErrSessionUnavailable
		}
		return nil, ErrSessionJournal
	}
	if cp.ProjectID != scope.ProjectID || cp.RunID != id {
		return nil, ErrSessionUnavailable
	}
	events := cp.Events[max(0, len(cp.Events)-sessionJournalLimit):]
	out := make([]SessionJournalEvent, 0, len(events))
	for _, e := range events {
		kind := "unknown"
		switch e.Kind {
		case "run_state", "agent_state", "task_state", "delta", "approval", "review_ready", "steer", "retry":
			kind = e.Kind
		}
		out = append(out, SessionJournalEvent{Seq: e.Seq, At: e.Timestamp, Kind: kind, State: sessionState(e.State)})
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if scope != c.SessionScope() {
		return nil, ErrSessionStale
	}
	return out, nil
}

func sessionState(value string) string {
	switch value {
	case "created", "planning", "queued", "running", "paused", "waiting_children", "waiting_approval", "aggregating", "awaiting_review", "completed", "failed", "capped", "canceled", "stale", "interrupted", "spawned", "waiting_tool", "waiting_dependency", "pending", "ready", "claimed", "executing", "verified", "returned", "skipped":
		return value
	default:
		return "unknown"
	}
}
