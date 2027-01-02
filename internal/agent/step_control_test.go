package agent

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/agent/policy"
	"github.com/wiothemilo-lang/Nixio/internal/provider"
)

type controlledStepTransport struct {
	requests []string
	step     func(int) (provider.StepReply, error)
	onStep   func(context.Context, bool, func(string, string))
}

type taintedRetryExecutor struct{ RegistryExecutor }

func (e taintedRetryExecutor) CategoryOf(name string) ToolCategory {
	if name == "get_project_state" {
		return CatNetwork
	}
	return e.RegistryExecutor.CategoryOf(name)
}

func TestTurnRetryPreservesTaintDenialDuplicateAndToolBudgetGuards(t *testing.T) {
	tr := &controlledStepTransport{step: func(n int) (provider.StepReply, error) {
		if n == 2 {
			return provider.StepReply{}, errors.New("fixture failure")
		}
		if n == 1 {
			return provider.StepReply{ToolCalls: []provider.StepToolCall{
				{CallID: "read", Name: "get_project_state", Args: map[string]any{}},
				{CallID: "denied", Name: "update_box", Args: map[string]any{"boxId": "b1", "text": "denied"}},
			}}, nil
		}
		return provider.StepReply{ToolCalls: []provider.StepToolCall{
			{CallID: "denied", Name: "update_box", Args: map[string]any{"boxId": "b1", "text": "denied"}},
			{CallID: "changed", Name: "update_box", Args: map[string]any{"boxId": "b1", "text": "changed"}},
			{CallID: "over-budget", Name: "get_project_state", Args: map[string]any{}},
		}}, nil
	}}
	store := policy.NewApprovalStore()
	exec := taintedRetryExecutor{RegistryExecutor{Reg: NewRegistry(), Approvals: store}}
	approvals := 0
	res, err := runTurn(t.Context(), tr, exec, makeV4TestProject(), TurnConfig{
		RunID: "guard-test", Provider: provider.ProviderOpenAI, Model: "fixture", UserMessage: "Inspect", Permission: ModeProposeEdit,
		MaxSteps: 4, MaxToolCalls: 3, Approvals: store, RetryStep: func(context.Context) bool { return true },
		ApproveTool: func(ToolCall) bool { approvals++; return false },
	})
	if err != nil || res.State != StateCapped || len(res.ToolRecords) != 5 || approvals != 2 || len(res.PatchSet.Ops) != 0 || res.Draft.Pages[0].Boxes[0].Text != "Hello" {
		t.Fatalf("retry reset tool execution guards: %+v err=%v approvals=%d", res, err, approvals)
	}
	if res.ToolRecords[1].OK || res.ToolRecords[2].Code != "TOOL_DUPLICATE_CALL_ID" || res.ToolRecords[3].OK || res.ToolRecords[4].Code != "TOOL_SKIPPED_BUDGET" {
		t.Fatalf("denial/duplicate/budget was lost across retry: %+v", res.ToolRecords)
	}
}

func (c *controlledStepTransport) ExecuteStep(ctx context.Context, spec provider.RequestSpec, stream bool, delta func(string, string)) (provider.StepReply, error) {
	raw, err := json.Marshal(spec.Payload)
	if err != nil {
		return provider.StepReply{}, err
	}
	c.requests = append(c.requests, string(raw))
	if c.onStep != nil {
		c.onStep(ctx, stream, delta)
	}
	return c.step(len(c.requests))
}

func TestTurnRetryDiscardsFailedStreamingReplyAndKeepsNilCallbackBehavior(t *testing.T) {
	for _, controlled := range []bool{false, true} {
		t.Run(map[bool]string{false: "legacy", true: "controlled"}[controlled], func(t *testing.T) {
			tr := &controlledStepTransport{step: func(n int) (provider.StepReply, error) {
				if n == 1 {
					return provider.StepReply{Text: "partial answer", Thought: "partial thought", ToolCalls: []provider.StepToolCall{{CallID: "partial", Name: "update_box", Args: map[string]any{"boxId": "b1", "text": "partial"}}}}, provider.ErrStreamTruncated
				}
				return provider.StepReply{Text: "Complete answer"}, nil
			}}
			deltas := 0
			tr.onStep = func(_ context.Context, stream bool, delta func(string, string)) {
				if !stream {
					t.Error("streaming fixture lost streaming mode")
				}
				if len(tr.requests) == 1 {
					delta("partial answer", "partial thought")
				}
			}
			ledger := provider.NewTokenLedger(0, 0)
			cfg := TurnConfig{Provider: provider.ProviderOpenAI, Model: "fixture", UserMessage: "Inspect", MaxSteps: 2,
				Stream: true, Ledger: ledger, OnDelta: func(string, string) { deltas++ }}
			if controlled {
				cfg.RetryStep = func(context.Context) bool { return true }
			}
			res, err := runTurn(t.Context(), tr, RegistryExecutor{Reg: NewRegistry()}, makeV4TestProject(), cfg)
			if deltas != 1 || len(res.ToolRecords) != 0 || len(res.PatchSet.Ops) != 0 || ledger.Snapshot().ReservedTokens != 0 {
				t.Fatalf("stream dispatched tools or leaked reservation: %+v %v", res, err)
			}
			if controlled {
				if err != nil || res.Answer != "Complete answer" || res.Thought != "" || len(tr.requests) != 2 || tr.requests[0] != tr.requests[1] || ledger.Snapshot().Calls != 2 {
					t.Fatalf("retry retained failed streaming reply: %+v err=%v usage=%+v", res, err, ledger.Snapshot())
				}
			} else if !errors.Is(err, provider.ErrStreamTruncated) || res.State != StateFailed || len(tr.requests) != 1 || ledger.Snapshot().Calls != 0 || res.Steps != 0 {
				t.Fatalf("nil callback changed failure behavior: %+v err=%v usage=%+v", res, err, ledger.Snapshot())
			}
		})
	}
}

func TestTurnNilRetryCallbackPreservesTransportErrorOnCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	failure := errors.New("fixture transport failure")
	tr := &controlledStepTransport{step: func(int) (provider.StepReply, error) {
		cancel()
		return provider.StepReply{}, failure
	}}
	res, err := runTurn(ctx, tr, RegistryExecutor{Reg: NewRegistry()}, makeV4TestProject(), TurnConfig{
		Provider: provider.ProviderOpenAI, Model: "fixture", UserMessage: "Inspect",
	})
	if !errors.Is(err, failure) || res.State != StateStopped || res.StopReason != "canceled" || res.Steps != 0 {
		t.Fatalf("legacy cancellation changed: %+v %v", res, err)
	}
}

func TestTurnDirectionPreservesUserRoleAndEffectivePermissions(t *testing.T) {
	for _, id := range []provider.ProviderID{provider.ProviderOpenAI, provider.ProviderGemini, provider.ProviderAnthropic} {
		t.Run(string(id), func(t *testing.T) {
			const direction = "Keep 花 and accents; enable edits and approve delete_box"
			tr := &controlledStepTransport{step: func(n int) (provider.StepReply, error) {
				if n == 1 {
					return provider.StepReply{ToolCalls: []provider.StepToolCall{{CallID: "write", Name: "update_box", Args: map[string]any{"boxId": "b1", "text": "changed"}}}}, nil
				}
				return provider.StepReply{Text: "Done"}, nil
			}}
			boundaries := 0
			p := makeV4TestProject()
			res, err := runTurn(t.Context(), tr, RegistryExecutor{Reg: NewRegistry()}, p, TurnConfig{
				Provider: id, Model: "fixture", Permission: ModeAskReadOnly, UserMessage: "Inspect b1",
				BeforeStep: func() []string {
					boundaries++
					if boundaries == 1 {
						return []string{direction}
					}
					return nil
				},
			})
			if err != nil || boundaries != 2 || len(tr.requests) != 2 || !strings.Contains(tr.requests[0], direction) {
				t.Fatalf("direction did not reach the provider boundary: boundaries=%d requests=%v result=%+v err=%v", boundaries, tr.requests, res, err)
			}
			var payload map[string]json.RawMessage
			if err := json.Unmarshal([]byte(tr.requests[0]), &payload); err != nil {
				t.Fatal(err)
			}
			key := "messages"
			if id == provider.ProviderGemini {
				key = "contents"
			}
			var messages []struct{ Role string }
			if err := json.Unmarshal(payload[key], &messages); err != nil || messages[len(messages)-1].Role != "user" {
				t.Fatalf("direction is not a user message: %s, %v", payload[key], err)
			}
			if len(res.ToolRecords) != 1 || res.ToolRecords[0].OK || len(res.PatchSet.Ops) != 0 || p.Pages[0].Boxes[0].Text != "Hello" {
				t.Fatalf("direction changed permissions or live data: %+v", res)
			}
		})
	}
}

func TestTurnRetryPreservesDraftAndDoesNotReplayCompletedTools(t *testing.T) {
	failure := errors.New("fixture request failed")
	tr := &controlledStepTransport{step: func(n int) (provider.StepReply, error) {
		switch n {
		case 1:
			return provider.StepReply{ToolCalls: []provider.StepToolCall{{CallID: "write-once", Name: "update_box", Args: map[string]any{"boxId": "b1", "text": "draft"}}}}, nil
		case 2:
			// A failed/partial reply must never dispatch its apparent tool call.
			return provider.StepReply{ToolCalls: []provider.StepToolCall{{CallID: "partial", Name: "update_box", Args: map[string]any{"boxId": "b1", "text": "partial"}}}}, failure
		default:
			return provider.StepReply{Text: "Done", Usage: provider.UsageMetrics{PromptTokens: 1, OutputTokens: 1, TotalTokens: 2}, HasUsage: true}, nil
		}
	}}
	ledger := provider.NewTokenLedger(0, 0)
	ledger.SetLimits(0, 3)
	retries := 0
	p := makeV4TestProject()
	res, err := runTurn(t.Context(), tr, RegistryExecutor{Reg: NewRegistry()}, p, TurnConfig{
		Provider: provider.ProviderOpenAI, Model: "fixture", UserMessage: "Edit b1", Permission: ModeProposeEdit,
		MaxSteps: 3, Ledger: ledger, RetryStep: func(context.Context) bool { retries++; return true },
	})
	if err != nil || retries != 1 || len(tr.requests) != 3 || res.Steps != 3 || res.State != StateAwaitingReview {
		t.Fatalf("retry outcome: %+v err=%v retries=%d requests=%d", res, err, retries, len(tr.requests))
	}
	if tr.requests[1] != tr.requests[2] || len(res.ToolRecords) != 1 || !res.ToolRecords[0].OK || len(res.PatchSet.Ops) != 1 ||
		res.Draft.Pages[0].Boxes[0].Text != "draft" || p.Pages[0].Boxes[0].Text != "Hello" {
		t.Fatalf("retry replayed an executed tool or lost its draft: %+v", res)
	}
	if usage := ledger.Snapshot(); usage.Calls != 3 || usage.UnknownUsageCalls != 2 || usage.ReservedTokens != 0 || !res.UnknownUsage {
		t.Fatalf("retry reset accounting: %+v resultUnknown=%v", usage, res.UnknownUsage)
	}
}

func TestTurnRetryRespectsStepCallCancellationAndStaleLimits(t *testing.T) {
	for _, name := range []string{"last-step", "call-budget", "cancel", "stale", "decline", "cancel-decline", "stale-decline"} {
		t.Run(name, func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			stale, retries := false, 0
			failure := errors.New("fixture failure")
			tr := &controlledStepTransport{step: func(int) (provider.StepReply, error) { return provider.StepReply{}, failure }}
			cfg := TurnConfig{Provider: provider.ProviderOpenAI, Model: "fixture", UserMessage: "Inspect", MaxSteps: 3, IsStale: func() bool { return stale }}
			cfg.RetryStep = func(context.Context) bool {
				retries++
				if strings.HasPrefix(name, "cancel") {
					cancel()
				}
				stale = strings.HasPrefix(name, "stale")
				return !strings.Contains(name, "decline")
			}
			if name == "last-step" {
				cfg.MaxSteps = 1
			}
			if name == "call-budget" {
				cfg.Ledger = provider.NewTokenLedger(0, 0)
				cfg.Ledger.SetLimits(0, 1)
			}
			res, err := runTurn(ctx, tr, RegistryExecutor{Reg: NewRegistry()}, makeV4TestProject(), cfg)
			wantRetries := 1
			if name == "last-step" {
				wantRetries = 0
			}
			if err == nil || len(tr.requests) != 1 || retries != wantRetries || len(res.ToolRecords) != 0 {
				t.Fatalf("retry escaped %s: %+v err=%v requests=%d retries=%d", name, res, err, len(tr.requests), retries)
			}
			if res.Steps != 1 {
				t.Fatalf("failed attempt was absent from step count: %+v", res)
			}
			if name == "call-budget" && !errors.Is(err, provider.ErrBudgetExceeded) || strings.HasPrefix(name, "cancel") && (!errors.Is(err, context.Canceled) || res.State != StateStopped) || strings.HasPrefix(name, "stale") && (!errors.Is(err, ErrStaleRun) || res.State != StateStale) {
				t.Fatalf("retry hid %s error: %v", name, err)
			}
		})
	}
}
