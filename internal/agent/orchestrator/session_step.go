package orchestrator

import (
	"context"
	"strings"
	"time"
	"unicode/utf8"
)

const SessionDirectionLimit = 4000
const sessionStaleCheckInterval = 100 * time.Millisecond

type sessionStepControl struct {
	ctx        context.Context
	retry      chan struct{}
	retryToken string
}

func (mr *managedRun) retireSessionControl(agentID string) {
	mr.mu.Lock()
	defer mr.mu.Unlock()
	delete(mr.agentControls, agentID)
	mr.mailbox.Drain(mr.cfg.RunID, agentID)
}

func (mr *managedRun) sessionRetryBudgetAvailable() bool {
	usage := mr.ledger.Snapshot()
	return (usage.MaxCalls <= 0 || usage.Calls < usage.MaxCalls) &&
		(usage.MaxTotalTokens <= 0 || usage.PromptTokens+usage.OutputTokens+usage.ReservedTokens < usage.MaxTotalTokens)
}

func (mr *managedRun) controlSessionStep(action SessionAction, agentID, input string) error {
	if mr.cfg.IsStale != nil && mr.cfg.IsStale() {
		return ErrStaleGeneration
	}
	mr.mu.Lock()
	defer mr.mu.Unlock()
	c := mr.agentControls[agentID]
	if c == nil || c.ctx.Err() != nil || mr.ctx.Err() != nil || mr.state.IsTerminal() {
		return ErrInvalidTransition
	}
	if action == SessionRetry {
		if input == "" || c.retry == nil || input != c.retryToken {
			return ErrInvalidTransition
		}
		ch := c.retry
		c.retry, c.retryToken = nil, ""
		close(ch)
		return nil
	}
	if !utf8.ValidString(input) || utf8.RuneCountInString(input) > SessionDirectionLimit {
		return ErrInvalidTransition
	}
	input = strings.Clone(strings.TrimSpace(input))
	if input == "" {
		return ErrInvalidTransition
	}
	_, err := mr.mailbox.Send(mr.cfg.RunID, "user", agentID, MsgSteer, input)
	return err
}

func (s *Supervisor) waitSessionRetry(ctx context.Context, mr *managedRun, agentID, taskID string) bool {
	if ctx.Err() != nil || mr.cfg.IsStale != nil && mr.cfg.IsStale() {
		return false
	}
	if !mr.sessionRetryBudgetAvailable() {
		return false
	}
	mr.mu.Lock()
	c := mr.agentControls[agentID]
	if c == nil || c.ctx.Err() != nil || mr.ctx.Err() != nil || mr.state.IsTerminal() {
		mr.mu.Unlock()
		return false
	}
	ch := make(chan struct{})
	c.retry, c.retryToken = ch, OpaqueID("retry")
	mr.mu.Unlock()
	s.emitEvent(mr, agentID, taskID, "retry", "running", "Provider step failed; explicit retry required", "")
	defer func() {
		mr.mu.Lock()
		if c.retry == ch {
			c.retry, c.retryToken = nil, ""
		}
		mr.mu.Unlock()
	}()
	ticker := time.NewTicker(sessionStaleCheckInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return false
		case <-ch:
			return ctx.Err() == nil && (mr.cfg.IsStale == nil || !mr.cfg.IsStale())
		case <-ticker.C:
			if !mr.sessionRetryBudgetAvailable() || mr.cfg.IsStale != nil && mr.cfg.IsStale() {
				return false
			}
		}
	}
}
