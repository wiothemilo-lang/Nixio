package orchestrator

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/wiothemilo-lang/Nixio/internal/agent"
	"github.com/wiothemilo-lang/Nixio/internal/agent/review"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/provider"
)

// Tool arguments are untrusted. The run and project must both match the
// server-supplied scope, even when a previous run is still inspectable.
func (s *Supervisor) scopedRun(ctx context.Context, draft *domain.Project, id string) (*managedRun, *runRecord, error) {
	if err := ctx.Err(); err != nil {
		return nil, nil, err
	}
	sc := agent.ScopeFromContext(ctx)
	if id == "" || sc.RunID != id || sc.ProjectID == "" || draft == nil || draft.ProjectID != sc.ProjectID {
		return nil, nil, ErrForeignRun
	}
	mr, record, err := s.lookup(id)
	if err != nil {
		return nil, nil, err
	}
	if (mr != nil && mr.cfg.ProjectID != sc.ProjectID) || (record != nil && record.view.ProjectID != sc.ProjectID) {
		return nil, nil, ErrForeignRun
	}
	return mr, record, nil
}

func (s *Supervisor) scopedSnapshot(ctx context.Context, draft *domain.Project, id string) (RunSnapshot, error) {
	mr, saved, err := s.scopedRun(ctx, draft, id)
	if err != nil {
		return RunSnapshot{}, err
	}
	if saved != nil {
		return saved.snapshot(false), nil
	}
	return s.snapshotRun(mr), nil
}

func (s *Supervisor) scopedActive(ctx context.Context, draft *domain.Project, id string) (*managedRun, error) {
	mr, _, err := s.scopedRun(ctx, draft, id)
	if err != nil {
		return nil, err
	}
	if mr == nil {
		return nil, ErrInvalidTransition
	}
	return mr, nil
}

// RegisterOrchestrationTools registers genuine, schema-validated multi-agent orchestration tools
// backed directly by Supervisor (Section VI). Never registers stubs or fakes.
func RegisterOrchestrationTools(reg *agent.Registry, sup *Supervisor) {
	if reg == nil || sup == nil {
		return
	}

	reg.RegisterTool(agent.ToolSpec{
		Name:        "list_agents",
		Category:    agent.CatRead,
		Status:      agent.StatusImplemented,
		Description: "List agents owned by the current run with safe status summaries (no cross-run access).",
		Params: map[string]agent.ParamRule{
			"runId": {Type: "string", Required: true, MaxLen: 96},
		},
		Handler: func(ctx context.Context, draft *domain.Project, args map[string]any) (map[string]any, error) {
			runID, _ := args["runId"].(string)
			snap, err := sup.scopedSnapshot(ctx, draft, runID)
			if err != nil {
				return nil, err
			}
			return map[string]any{"runId": runID, "state": snap.State, "agents": snap.Agents, "count": len(snap.Agents)}, nil
		},
	})

	reg.RegisterTool(agent.ToolSpec{
		Name:        "inspect_agent",
		Category:    agent.CatRead,
		Status:      agent.StatusImplemented,
		Description: "Inspect one agent's stage, task, evidence summary, and error inside the current run.",
		Params: map[string]agent.ParamRule{
			"runId":   {Type: "string", Required: true, MaxLen: 96},
			"agentId": {Type: "string", Required: true, MaxLen: 96},
		},
		Handler: func(ctx context.Context, draft *domain.Project, args map[string]any) (map[string]any, error) {
			runID, _ := args["runId"].(string)
			agentID, _ := args["agentId"].(string)
			snap, err := sup.scopedSnapshot(ctx, draft, runID)
			if err != nil {
				return nil, err
			}
			for _, ag := range snap.Agents {
				if ag.AgentID == agentID {
					return map[string]any{"agent": ag, "taskResult": snap.TaskResults[ag.TaskID]}, nil
				}
			}
			return nil, ErrForeignRun
		},
	})

	reg.RegisterTool(agent.ToolSpec{
		Name:        "send_agent_message",
		Category:    agent.CatCoord,
		Status:      agent.StatusImplemented,
		Description: "Send a bounded, typed message to an agent in the same run (treated strictly as untrusted data).",
		Params: map[string]agent.ParamRule{
			"runId":   {Type: "string", Required: true, MaxLen: 96},
			"agentId": {Type: "string", Required: true, MaxLen: 96},
			"kind":    {Type: "string", Required: true, Enum: []string{"task", "clarification", "progress", "result", "review_request"}},
			"message": {Type: "string", Required: true, MaxLen: 4000},
		},
		Handler: func(ctx context.Context, draft *domain.Project, args map[string]any) (map[string]any, error) {
			runID, _ := args["runId"].(string)
			to, _ := args["agentId"].(string)
			kind, _ := args["kind"].(string)
			body, _ := args["message"].(string)
			mr, err := sup.scopedActive(ctx, draft, runID)
			if err != nil {
				return nil, err
			}
			from := agent.ScopeFromContext(ctx).AgentID
			if from == "" {
				from = "coordinator"
			}
			mr.mu.Lock()
			if mr.state.IsTerminal() || mr.ctx.Err() != nil {
				mr.mu.Unlock()
				return nil, ErrInvalidTransition
			}
			msg, err := mr.mailbox.Send(runID, from, to, MessageKind(kind), body)
			mr.mu.Unlock()
			if err != nil {
				return nil, err
			}
			return map[string]any{"delivered": true, "seq": msg.Seq, "untrusted": msg.Untrusted}, nil
		},
	})

	reg.RegisterTool(agent.ToolSpec{
		Name:        "cancel_agent",
		Category:    agent.CatCoord,
		Status:      agent.StatusImplemented,
		Description: "Cancel one active agent within the current run.",
		Params: map[string]agent.ParamRule{
			"runId":   {Type: "string", Required: true, MaxLen: 96},
			"agentId": {Type: "string", Required: true, MaxLen: 96},
			"reason":  {Type: "string", MaxLen: 400},
		},
		Handler: func(ctx context.Context, draft *domain.Project, args map[string]any) (map[string]any, error) {
			runID, _ := args["runId"].(string)
			agentID, _ := args["agentId"].(string)
			reason, _ := args["reason"].(string)
			if _, err := sup.scopedActive(ctx, draft, runID); err != nil {
				return nil, err
			}
			canceled, err := sup.CancelAgent(runID, agentID, reason)
			if err != nil {
				return nil, err
			}
			return map[string]any{"canceled": canceled, "agentId": agentID}, nil
		},
	})

	reg.RegisterTool(agent.ToolSpec{
		Name:        "get_task_graph",
		Category:    agent.CatRead,
		Status:      agent.StatusImplemented,
		Description: "Inspect the current run's DAG topological order, task states, and dependency results.",
		Params: map[string]agent.ParamRule{
			"runId": {Type: "string", Required: true, MaxLen: 96},
		},
		Handler: func(ctx context.Context, draft *domain.Project, args map[string]any) (map[string]any, error) {
			runID, _ := args["runId"].(string)
			snap, err := sup.scopedSnapshot(ctx, draft, runID)
			if err != nil {
				return nil, err
			}
			return map[string]any{
				"runId":   runID,
				"order":   snap.TaskOrder,
				"states":  snap.TaskStates,
				"results": snap.TaskResults,
			}, nil
		},
	})

	reg.RegisterTool(agent.ToolSpec{
		Name:        "get_task_result",
		Category:    agent.CatRead,
		Status:      agent.StatusImplemented,
		Description: "Inspect the structured result and patch reference of one task in the current run.",
		Params: map[string]agent.ParamRule{
			"runId":  {Type: "string", Required: true, MaxLen: 96},
			"taskId": {Type: "string", Required: true, MaxLen: 96},
		},
		Handler: func(ctx context.Context, draft *domain.Project, args map[string]any) (map[string]any, error) {
			runID, _ := args["runId"].(string)
			taskID, _ := args["taskId"].(string)
			snap, err := sup.scopedSnapshot(ctx, draft, runID)
			if err != nil {
				return nil, err
			}
			res, exists := snap.TaskResults[taskID]
			if !exists {
				return nil, fmt.Errorf("%w: task %s has no result yet", agent.ErrBadArgs, taskID)
			}
			return map[string]any{"taskResult": res}, nil
		},
	})

	reg.RegisterTool(agent.ToolSpec{
		Name:        "merge_agent_proposals",
		Category:    agent.CatRead,
		Status:      agent.StatusImplemented,
		Description: "Deterministically merge completed task patch proposals into a canonical PatchSet with explicit conflict groups (never commits to live project).",
		Params: map[string]agent.ParamRule{
			"runId":   {Type: "string", Required: true, MaxLen: 96},
			"taskIds": {Type: "array", Required: true},
		},
		Handler: func(ctx context.Context, draft *domain.Project, args map[string]any) (map[string]any, error) {
			runID, _ := args["runId"].(string)
			snap, err := sup.scopedSnapshot(ctx, draft, runID)
			if err != nil {
				return nil, err
			}
			if snap.State.IsTerminal() {
				return nil, ErrInvalidTransition
			}
			rawIDs, _ := args["taskIds"].([]any)
			var props []review.AgentProposal
			for _, item := range rawIDs {
				tid, _ := item.(string)
				if r, ok := snap.TaskResults[tid]; ok && r.State == TaskReturned {
					props = append(props, review.AgentProposal{
						AgentID: r.AgentID, TaskID: r.TaskID, Role: string(r.Role), PatchSet: r.PatchSet,
					})
				}
			}
			agg := review.AggregateProposals(snap.ProjectID, snap.BaseRevision, props)
			return map[string]any{
				"patchRef":      agg.PatchRef,
				"canonicalHash": agg.CanonicalHash,
				"opsCount":      len(agg.Ops),
				"conflictCount": len(agg.Conflicts),
				"patchSet":      agg,
			}, nil
		},
	})

	reg.RegisterTool(agent.ToolSpec{
		Name:        "inspect_resource_budget",
		Category:    agent.CatRead,
		Status:      agent.StatusImplemented,
		Description: "Inspect the real scheduler token ledger, call count, unknown-usage calls, and hard limits for a run.",
		Params: map[string]agent.ParamRule{
			"runId": {Type: "string", Required: true, MaxLen: 96},
		},
		Handler: func(ctx context.Context, draft *domain.Project, args map[string]any) (map[string]any, error) {
			runID, _ := args["runId"].(string)
			snap, err := sup.scopedSnapshot(ctx, draft, runID)
			if err != nil {
				return nil, err
			}
			return map[string]any{"runId": runID, "usage": snap.Usage, "metrics": snap.Metrics}, nil
		},
	})

	reg.RegisterTool(agent.ToolSpec{
		Name:        "inspect_task_queue",
		Category:    agent.CatRead,
		Status:      agent.StatusImplemented,
		Description: "Inspect live task queue states (pending, ready, executing, returned, failed, skipped) for a run.",
		Params: map[string]agent.ParamRule{
			"runId": {Type: "string", Required: true, MaxLen: 96},
		},
		Handler: func(ctx context.Context, draft *domain.Project, args map[string]any) (map[string]any, error) {
			runID, _ := args["runId"].(string)
			snap, err := sup.scopedSnapshot(ctx, draft, runID)
			if err != nil {
				return nil, err
			}
			states := snap.TaskStates
			counts := map[string]int{}
			for _, st := range states {
				counts[string(st)]++
			}
			return map[string]any{"runId": runID, "counts": counts, "states": states}, nil
		},
	})

	reg.RegisterTool(agent.ToolSpec{
		Name:        "checkpoint_run",
		Category:    agent.CatRead,
		Status:      agent.StatusImplemented,
		Description: "Persist an atomic, checksummed, secret-free checkpoint of the current run's metadata and pending patches.",
		Params: map[string]agent.ParamRule{
			"runId": {Type: "string", Required: true, MaxLen: 96},
		},
		Handler: func(ctx context.Context, draft *domain.Project, args map[string]any) (map[string]any, error) {
			runID, _ := args["runId"].(string)
			mr, err := sup.scopedActive(ctx, draft, runID)
			if err != nil {
				return nil, err
			}
			if err := sup.persistCheckpoint(mr); err != nil {
				return nil, err
			}
			return map[string]any{"checkpointed": true, "runId": runID, "persistedAt": time.Now().UTC().Format(time.RFC3339)}, nil
		},
	})

	reg.RegisterTool(agent.ToolSpec{
		Name:        "inspect_provider_capabilities",
		Category:    agent.CatRead,
		Status:      agent.StatusImplemented,
		Description: "Inspect actual supported vs unknown capabilities for a provider and model (never guesses from brand name).",
		Params: map[string]agent.ParamRule{
			"provider": {Type: "string", Required: true, Enum: []string{"gemini", "openai", "anthropic", "chatgpt"}},
			"model":    {Type: "string", Required: true, MaxLen: 120},
		},
		Handler: func(ctx context.Context, draft *domain.Project, args map[string]any) (map[string]any, error) {
			provStr, _ := args["provider"].(string)
			model, _ := args["model"].(string)
			caps := provider.ResolveModelCapabilities(provider.ProviderID(strings.TrimSpace(provStr)), model)
			return map[string]any{"capabilities": caps}, nil
		},
	})
}
