package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"

	"github.com/wiothemilo-lang/Nixio/internal/agent/policy"
	"github.com/wiothemilo-lang/Nixio/internal/agent/review"
	"github.com/wiothemilo-lang/Nixio/internal/agent/session"
	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/provider"
)

// TurnState models the explicit Harness v4 execution state machine.
type TurnState string

const (
	StateIdle           TurnState = "idle"
	StatePreparing      TurnState = "preparing"
	StateContacting     TurnState = "contacting"
	StateStreaming      TurnState = "streaming"
	StateExecutingTools TurnState = "executing_tools"
	StateAwaitingReview TurnState = "awaiting_review"
	StateCompleted      TurnState = "completed"
	StateCapped         TurnState = "capped"
	StateStalled        TurnState = "stalled"
	StateStopped        TurnState = "stopped"
	StateStale          TurnState = "stale"
	StateFailed         TurnState = "failed"
)

// PermissionMode represents the 4 user-facing policy presets backed directly by policy.Evaluate.
type PermissionMode string

const (
	ModeAskReadOnly PermissionMode = "ask"     // Read-only; no writes
	ModePlan        PermissionMode = "plan"    // Read + planning tools; no writes
	ModeProposeEdit PermissionMode = "propose" // Draft edits staged for explicit human review
	ModeApproved    PermissionMode = "apply"   // Draft edits + explicit human approval for risky/destructive ops
)

// TurnConfig configures one real provider-backed or offline-replay agent turn.
type TurnConfig struct {
	RunID             string
	AgentID           string
	TaskID            string
	Stage             string
	Role              RoleName
	Objective         string
	IsChild           bool
	BaseRevision      int64
	Provider          provider.ProviderID
	Model             string
	Endpoint          string
	Effort            string
	Permission        PermissionMode
	AllowDirect       bool
	AllowWebSearch    bool
	AllowedTools      map[string]bool
	ScopedPageIDs     map[string]bool
	Stream            bool
	MaxSteps          int
	MaxToolCalls      int
	SourceLang        string
	TargetLang        string
	Direction         string
	Glossary          string
	UserMessage       string
	IsStale           func() bool
	ApproveTool       func(tc ToolCall) bool
	Approvals         *policy.ApprovalStore
	OnState           func(TurnState)
	OnDelta           func(text, thought string)
	BeforeStep        func() []string
	RetryStep         func(context.Context) bool
	Ledger            *provider.TokenLedger
	MaxToolOutputByte int
}

// ToolExecutionRecord logs one model-requested tool call and its actual outcome.
type ToolExecutionRecord struct {
	CallID   string         `json:"callId"`
	Name     string         `json:"name"`
	Args     map[string]any `json:"args"`
	OK       bool           `json:"ok"`
	Code     string         `json:"code,omitempty"`
	Error    string         `json:"error,omitempty"`
	Result   map[string]any `json:"result,omitempty"`
	SpillRef string         `json:"spillRef,omitempty"`
	Category ToolCategory   `json:"category,omitempty"`
}

// TurnResult captures the full observable outcome of RunTurn (including typed PatchSet + StopReason).
type TurnResult struct {
	RunID        string                `json:"runId,omitempty"`
	AgentID      string                `json:"agentId,omitempty"`
	State        TurnState             `json:"state"`
	Status       string                `json:"status"` // "completed", "capped", "stalled", "stopped", "stale", "failed"
	StopReason   string                `json:"stopReason,omitempty"`
	Steps        int                   `json:"steps"`
	Answer       string                `json:"answer"`
	Thought      string                `json:"thought,omitempty"`
	ToolRecords  []ToolExecutionRecord `json:"toolRecords"`
	BlockedTools []string              `json:"blockedTools,omitempty"`
	BlockedCodes []string              `json:"blockedCodes,omitempty"`
	Usage        provider.UsageMetrics `json:"usage"`
	UnknownUsage bool                  `json:"unknownUsage,omitempty"`
	ReviewDiff   []ReviewChange        `json:"reviewDiff,omitempty"`
	PatchSet     review.PatchSet       `json:"patchSet,omitempty"`
	PromptHash   string                `json:"promptHash"`
	Draft        *domain.Project       `json:"-"`
}

// ToolExecutor abstracts either the real Go Registry or a deterministic fixture tool runner (eval_test).
type ToolExecutor interface {
	Definitions(allowEdits, allowWeb, planMode bool) []map[string]any
	CategoryOf(name string) ToolCategory
	NeedsApproval(name string, forceWriteApproval bool) bool
	Execute(ctx context.Context, draft *domain.Project, tc ToolCall, allowEdits, allowWeb, planMode, forceWriteApproval, approved bool) (map[string]any, string, error)
}

// RegistryExecutor adapts the production Go agent.Registry to ToolExecutor with real compiled JSON Schemas (H03)
// and centralized policy.Evaluate authorization (H08).
type RegistryExecutor struct {
	Reg           *Registry
	AllowedTools  map[string]bool
	ScopedPageIDs map[string]bool
	Approvals     *policy.ApprovalStore
	BaseRevision  int64
}

func (re RegistryExecutor) Definitions(allowEdits, allowWeb, planMode bool) []map[string]any {
	active := re.Reg.ActiveTools(allowEdits, allowWeb, planMode)
	defs := make([]map[string]any, 0, len(active))
	for _, s := range active {
		if re.ScopedPageIDs != nil && !supportsPageScope(s) {
			continue
		}
		if re.AllowedTools != nil && !re.AllowedTools[s.Name] {
			continue
		}
		defs = append(defs, map[string]any{
			"name":        s.Name,
			"description": s.Description,
			"parameters":  CompileToolSchema(s, provider.ProviderOpenAI),
		})
	}
	return defs
}

// Whole-chapter handlers can read or change other pages even when the input
// happens to contain a pageIndex. Audit each permitted project handler.
func supportsPageScope(s ToolSpec) bool {
	switch s.Name {
	case "query_terminology":
		// This read uses only the shared glossary in Settings, never page data or TM.
		return true
	case "list_boxes", "inspect_dialogue_order", "update_box", "replace_box_text_exact", "create_box", "delete_box",
		"autofit_page", "nudge_boxes", "rotate_box", "update_layer", "add_layer", "remove_layer", "align_boxes",
		"distribute_boxes", "apply_style_preset", "add_retouch_stroke", "place_unplaced_lines", "inspect_webtoon_slices",
		"inspect_comic_layout", "inspect_accessibility_proof", "propose_balloon_tail", "propose_lettering_variants":
		return true
	default:
		return !s.RequiresProject && s.Name != "build_support_diagnostic"
	}
}

func (re RegistryExecutor) CategoryOf(name string) ToolCategory {
	if s, ok := re.Reg.Lookup(name); ok {
		return s.Category
	}
	return CatRead
}

func (re RegistryExecutor) NeedsApproval(name string, forceWriteApproval bool) bool {
	s, ok := re.Reg.Lookup(name)
	if !ok {
		return false
	}
	return s.RequiresApproval || s.Destructive || (forceWriteApproval && (s.Category == CatWrite || s.Category == CatDirect))
}

func (re RegistryExecutor) Execute(ctx context.Context, draft *domain.Project, tc ToolCall, allowEdits, allowWeb, planMode, forceWriteApproval, approved bool) (map[string]any, string, error) {
	spec, ok := re.Reg.Lookup(tc.Name)
	if !ok {
		return nil, policy.CodeToolUnknown, ErrUnknownTool
	}
	sc := ScopeFromContext(ctx)
	var targetPageID string
	if re.ScopedPageIDs != nil && spec.Status == StatusImplemented && draft != nil {
		if !supportsPageScope(spec) {
			return nil, policy.CodeScopeViolation, ErrApprovalRejected
		}
		// The shared glossary read has no page target. All other project tools
		// must resolve the same page identifier their handler consumes.
		if spec.RequiresProject && spec.Name != "query_terminology" {
			targetPageID = inferTargetPageID(draft, spec, tc.Args)
			if targetPageID == "" {
				return nil, policy.CodeScopeViolation, ErrApprovalRejected
			}
		}
	}
	eff := policy.EffectivePolicy{
		AllowEdits:         allowEdits,
		AllowDirect:        allowEdits && !planMode,
		AllowWebSearch:     allowWeb,
		PlanMode:           planMode,
		ForceWriteApproval: forceWriteApproval,
		AllowedTools:       re.AllowedTools,
		ScopedPageIDs:      re.ScopedPageIDs,
	}
	dec := policy.Evaluate(policy.Request{
		RunID:            sc.RunID,
		AgentID:          sc.AgentID,
		ToolName:         tc.Name,
		Category:         policy.Category(spec.Category),
		Implemented:      spec.Status == StatusImplemented,
		RequiresProject:  spec.RequiresProject,
		RequiresApproval: spec.RequiresApproval,
		Destructive:      spec.Destructive,
		HasProject:       draft != nil,
		TargetPageID:     targetPageID,
		ArgsDigest:       policy.CanonicalArgsDigest(tc.Args),
		BaseRevision:     re.BaseRevision,
		Approved:         approved,
		Approvals:        re.Approvals,
	}, eff)
	if !dec.Allowed {
		switch dec.Code {
		case policy.CodeToolUnavailable:
			return nil, dec.Code, fmt.Errorf("%w: %s", ErrToolUnavailable, tc.Name)
		case policy.CodeProjectRequired:
			return nil, "ERR_PROJECT_REQUIRED", ErrProjectRequired
		default:
			return nil, dec.Code, ErrApprovalRejected
		}
	}
	if tc.ArgsError != "" {
		return nil, policy.CodeBadArgs, fmt.Errorf("%w: %s", ErrBadArgs, tc.ArgsError)
	}
	if err := ValidateArgs(spec, tc.Args); err != nil {
		return nil, policy.CodeBadArgs, err
	}
	res, err := spec.Handler(ctx, draft, tc.Args)
	if err != nil {
		code := "TOOL_ERROR"
		if errors.Is(err, domain.ErrLayerLocked) {
			code = "LAYER_LOCKED"
		} else if errors.Is(err, ErrBadArgs) {
			code = policy.CodeBadArgs
		} else if errors.Is(err, session.ErrForeignRun) {
			code = policy.CodeForeignRun
		}
		return nil, code, err
	}
	return res, "", nil
}

func inferTargetPageID(draft *domain.Project, spec ToolSpec, args map[string]any) string {
	// Resolve the identifier the handler actually consumes. An extra argument
	// must never authorize a different page or rescue an unresolved box ID.
	if _, byPage := spec.Params["pageIndex"]; byPage {
		if pi, err := resolvePageIndexArg(draft, args); err == nil {
			return document.PageKey(draft.Pages[pi])
		}
		return ""
	}
	id := strArg(args, "boxId")
	if id == "" && spec.Name == "update_box" {
		id = strArg(args, "id")
	}
	if id == "" || id != strings.TrimSpace(id) {
		return ""
	}
	pi, _, err := document.FindBoxByID(draft, id)
	if err != nil {
		return ""
	}
	return document.PageKey(draft.Pages[pi])
}

// RepeatToolGuard mirrors src/agent-guards.js sliding-window stall detection (3 consecutive failures = stage 1/2/stop).
type RepeatToolGuard struct {
	window     []stallEntry
	stallStage int
}

type stallEntry struct {
	key      string
	toolName string
	ok       bool
}

func canonicalArgsString(args map[string]any) string {
	b, _ := json.Marshal(args)
	return string(b)
}

func (g *RepeatToolGuard) Observe(toolName string, args map[string]any, ok bool) (stop bool, reminder string) {
	if toolName == "" || toolName == "todo_write" {
		return false, ""
	}
	can := canonicalArgsString(args)
	okFlag := "0"
	if ok {
		okFlag = "1"
	}
	g.window = append(g.window, stallEntry{key: toolName + "::" + can + "::" + okFlag, toolName: toolName, ok: ok})
	if len(g.window) > 8 {
		g.window = g.window[1:]
	}
	kind := ""
	if len(g.window) >= 3 {
		tail := g.window[len(g.window)-3:]
		if !tail[0].ok && !tail[1].ok && !tail[2].ok && tail[0].toolName == toolName && tail[1].toolName == toolName && tail[2].toolName == toolName {
			kind = "failures"
		}
	}
	if kind == "" {
		for _, period := range []int{2, 3} {
			if len(g.window) < period*2 {
				continue
			}
			span := g.window[len(g.window)-period*2:]
			uniq := map[string]bool{}
			for i := 0; i < period; i++ {
				uniq[span[i].key] = true
			}
			if len(uniq) < 2 {
				continue
			}
			match := true
			for i := 0; i < len(span); i++ {
				if span[i].key != span[i%period].key {
					match = false
					break
				}
			}
			if match {
				kind = "cycle"
				break
			}
		}
	}
	if kind == "" {
		return false, ""
	}
	g.window = nil
	g.stallStage++
	if g.stallStage >= 3 {
		return true, ""
	}
	return false, fmt.Sprintf("<system-reminder>Repeated %s detected for %s (warning %d/2). Change approach.</system-reminder>", kind, toolName, g.stallStage)
}

// stepTransport is the runner's consumer port. The provider owns each wire request and decoder.
type stepTransport interface {
	ExecuteStep(context.Context, provider.RequestSpec, bool, func(text, thought string)) (provider.StepReply, error)
}

// RunTurn executes a real multi-step provider-backed agent turn against a cloned project draft.
// Live project state is NEVER mutated; proposed changes are returned as a typed review.PatchSet + ReviewDiff.
func RunTurn(ctx context.Context, tr *provider.Transport, exec ToolExecutor, live *domain.Project, cfg TurnConfig) (TurnResult, error) {
	var transport stepTransport
	if tr != nil {
		transport = tr
	}
	return runTurn(ctx, transport, exec, live, cfg)
}

func runTurn(ctx context.Context, tr stepTransport, exec ToolExecutor, live *domain.Project, cfg TurnConfig) (TurnResult, error) {
	emitState := func(st TurnState) {
		if cfg.OnState != nil {
			cfg.OnState(st)
		}
	}
	emitState(StatePreparing)

	prompt := strings.TrimSpace(cfg.UserMessage)
	if prompt == "" {
		emitState(StateFailed)
		return TurnResult{RunID: cfg.RunID, AgentID: cfg.AgentID, State: StateFailed, Status: "failed", StopReason: "empty_prompt"}, ErrEmptyPrompt
	}
	if tr == nil {
		emitState(StateFailed)
		return TurnResult{RunID: cfg.RunID, AgentID: cfg.AgentID, State: StateFailed, Status: "failed", StopReason: "provider_unconfigured"}, errors.New("ERR_PROVIDER_UNCONFIGURED")
	}
	if ctx.Err() != nil {
		emitState(StateStopped)
		return TurnResult{RunID: cfg.RunID, AgentID: cfg.AgentID, State: StateStopped, Status: "stopped", StopReason: "canceled"}, ctx.Err()
	}
	if cfg.IsStale != nil && cfg.IsStale() {
		emitState(StateStale)
		return TurnResult{RunID: cfg.RunID, AgentID: cfg.AgentID, State: StateStale, Status: "stale", StopReason: "stale_generation"}, ErrStaleRun
	}

	allowEdits := cfg.Permission == ModeProposeEdit || cfg.Permission == ModeApproved
	planMode := cfg.Permission == ModePlan
	maxSteps := cfg.MaxSteps
	if maxSteps <= 0 || maxSteps > HardMaxSteps {
		maxSteps = 10
	}
	maxCalls := cfg.MaxToolCalls
	if maxCalls <= 0 || maxCalls > HardMaxToolCalls {
		maxCalls = 40
	}
	maxToolBytes := cfg.MaxToolOutputByte
	if maxToolBytes <= 0 {
		maxToolBytes = 16 * 1024
	}

	var draft *domain.Project
	projectID := ""
	if live != nil {
		draft = document.CloneProjectEditable(live)
		projectID = live.ProjectID
	}

	// Callers may narrow the scope in either configuration. Use their
	// intersection for context, advertised definitions and actual dispatch.
	if ptr, ok := exec.(*RegistryExecutor); ok && ptr != nil {
		exec = *ptr
	}
	if re, ok := exec.(RegistryExecutor); ok {
		eff := policy.Intersect(policy.EffectivePolicy{ScopedPageIDs: re.ScopedPageIDs, AllowedTools: re.AllowedTools}, policy.EffectivePolicy{ScopedPageIDs: cfg.ScopedPageIDs, AllowedTools: cfg.AllowedTools})
		cfg.ScopedPageIDs = eff.ScopedPageIDs
		re.ScopedPageIDs, re.AllowedTools = eff.ScopedPageIDs, eff.AllowedTools
		exec = re
	}
	if draft != nil && cfg.ScopedPageIDs != nil {
		current := draft.CurrentPage
		if current < 0 || current >= len(draft.Pages) || !cfg.ScopedPageIDs[document.PageKey(draft.Pages[current])] {
			// Context and default page tools share this draft-local cursor. Keep
			// the live cursor intact and choose deterministically after intersection.
			for i, pg := range draft.Pages {
				if cfg.ScopedPageIDs[document.PageKey(pg)] {
					draft.CurrentPage = i
					break
				}
			}
		}
	}
	toolDefs := exec.Definitions(allowEdits, cfg.AllowWebSearch, planMode)
	if cfg.AllowedTools != nil {
		filtered := make([]map[string]any, 0, len(toolDefs))
		for _, td := range toolDefs {
			if n, ok := td["name"].(string); ok && cfg.AllowedTools[n] {
				filtered = append(filtered, td)
			}
		}
		toolDefs = filtered
	}
	activeNames := make([]string, 0, len(toolDefs))
	for _, td := range toolDefs {
		if n, ok := td["name"].(string); ok {
			activeNames = append(activeNames, n)
		}
	}

	untrusted := map[string]string{}
	if draft != nil && draft.CurrentPage >= 0 && draft.CurrentPage < len(draft.Pages) &&
		(cfg.ScopedPageIDs == nil || cfg.ScopedPageIDs[document.PageKey(draft.Pages[draft.CurrentPage])]) {
		if cfg.ScopedPageIDs != nil {
			untrusted["active_page"] = fmt.Sprintf("pageIndex=%d pageId=%s", draft.CurrentPage+1, document.PageKey(draft.Pages[draft.CurrentPage]))
		}
		var sb strings.Builder
		// Even a page with thousands of lines can contribute at most one
		// context block. Bound the temporary string before escaping it.
		remaining := defaultDataBlockRunes
		for _, bx := range draft.Pages[draft.CurrentPage].Boxes {
			for _, part := range []string{document.BoxKey(bx), ": ", bx.Text, "\n"} {
				for _, r := range part {
					if remaining == 0 {
						break
					}
					sb.WriteRune(r)
					remaining--
				}
			}
			if remaining == 0 {
				break
			}
		}
		if sb.Len() > 0 {
			untrusted["active_page_boxes"] = sb.String()
		}
	}
	if strings.TrimSpace(cfg.Glossary) != "" {
		untrusted["glossary"] = cfg.Glossary
	}
	var scopeList []string
	for pid, allowed := range cfg.ScopedPageIDs {
		if allowed {
			scopeList = append(scopeList, pid)
		}
	}
	// Supervisor supplies the task in UserMessage. Its objective may contain
	// filenames or user-authored text and must never be repeated as system policy.
	builtPrompt := BuildHarnessV4Prompt(V4PromptConfig{
		Role:           cfg.Role,
		AllowedScope:   scopeList,
		ActiveTools:    activeNames,
		BudgetSummary:  fmt.Sprintf("maxSteps=%d maxToolCalls=%d", maxSteps, maxCalls),
		AllowEdits:     allowEdits,
		AllowWebSearch: cfg.AllowWebSearch,
		PlanMode:       planMode,
		Direction:      cfg.Direction,
		SourceLang:     cfg.SourceLang,
		TargetLang:     cfg.TargetLang,
		IsChild:        cfg.IsChild,
		UntrustedData:  untrusted,
	})

	result := TurnResult{
		RunID:      cfg.RunID,
		AgentID:    cfg.AgentID,
		State:      StatePreparing,
		Status:     "completed",
		PromptHash: builtPrompt.Hash,
		Draft:      draft,
	}

	// Scoped context for spill store isolation (H09).
	toolCtx := WithRunScope(ctx, RunScope{ProjectID: projectID, RunID: cfg.RunID, AgentID: cfg.AgentID})
	var spillReg *Registry
	if re, ok := exec.(RegistryExecutor); ok {
		spillReg = re.Reg
	}

	thread := provider.NewConversation(provider.ConversationConfig{
		Provider: cfg.Provider, Model: cfg.Model, Endpoint: cfg.Endpoint, Effort: cfg.Effort,
		System: builtPrompt.Text, Prompt: prompt, Stream: cfg.Stream, Definitions: toolDefs,
	})

	seenCallIDs := map[string]bool{}
	dispatched := 0
	webTainted := false
	guard := &RepeatToolGuard{}
	reachedFinalAnswer := false

	checkStale := func() bool {
		return cfg.IsStale != nil && cfg.IsStale()
	}

	for step := 1; step <= maxSteps; step++ {
		if ctx.Err() != nil {
			result.State = StateStopped
			result.Status = "stopped"
			result.StopReason = "canceled"
			emitState(StateStopped)
			return result, ctx.Err()
		}
		if checkStale() {
			result.State = StateStale
			result.Status = "stale"
			result.StopReason = "stale_generation"
			emitState(StateStale)
			return result, ErrStaleRun
		}
		if cfg.BeforeStep != nil {
			for _, direction := range cfg.BeforeStep() {
				thread.AppendUserDirection(direction)
			}
		}

		// Build the request spec first so the budget reservation can be sized
		// to the actual prompt about to be sent, not a flat per-call figure (M09).
		spec, stream := thread.Request()

		// Atomic budget reservation before provider call (M09). Reserve a realistic
		// estimate of the prompt tokens (serialized payload bytes / ~4) so the
		// MaxTotalTokens cap actually bounds spend across multi-step turns.
		var resv provider.BudgetReservation
		if cfg.Ledger != nil {
			r, bErr := cfg.Ledger.Reserve(spec.EstimatedPromptTokens())
			if bErr != nil {
				result.State = StateCapped
				result.Status = "capped"
				result.StopReason = "budget_exceeded"
				emitState(StateCapped)
				return result, bErr
			}
			resv = r
		}

		emitState(StateContacting)
		if stream {
			emitState(StateStreaming)
		}
		requestCtx := ctx
		if cfg.RetryStep != nil {
			result.Steps = step
			requestCtx = provider.WithMaxRetries(ctx, 0)
		}
		reply, err := tr.ExecuteStep(requestCtx, spec, stream, cfg.OnDelta)

		if err != nil {
			if cfg.Ledger != nil {
				if cfg.RetryStep != nil {
					// The provider may have charged a failed or truncated attempt.
					cfg.Ledger.Reconcile(&resv, provider.UsageMetrics{})
				} else {
					cfg.Ledger.Release(&resv)
				}
			}
			if cfg.RetryStep != nil {
				result.UnknownUsage = true
				// No reply tools have executed for this attempt. The next iteration
				// retains draft, receipts, guards and the original budget/deadline.
				if step < maxSteps && ctx.Err() == nil && !checkStale() && cfg.RetryStep(ctx) {
					continue
				}
				if checkStale() && ctx.Err() == nil {
					result.State, result.Status, result.StopReason = StateStale, "stale", "stale_generation"
					emitState(StateStale)
					return result, ErrStaleRun
				}
			}
			if ctx.Err() != nil {
				result.State = StateStopped
				result.Status = "stopped"
				result.StopReason = "canceled"
				emitState(StateStopped)
				if cfg.RetryStep != nil {
					return result, ctx.Err()
				}
			} else {
				result.State = StateFailed
				result.Status = "failed"
				result.StopReason = "provider_error"
				emitState(StateFailed)
			}
			return result, err
		}

		result.Steps = step
		if reply.HasUsage && (reply.Usage.PromptTokens > 0 || reply.Usage.OutputTokens > 0) {
			result.Usage.PromptTokens += reply.Usage.PromptTokens
			result.Usage.OutputTokens += reply.Usage.OutputTokens
			result.Usage.TotalTokens += reply.Usage.TotalTokens
			if cfg.Ledger != nil {
				cfg.Ledger.Reconcile(&resv, reply.Usage)
			}
		} else {
			result.UnknownUsage = true
			if cfg.Ledger != nil {
				cfg.Ledger.Reconcile(&resv, provider.UsageMetrics{})
			}
		}

		if len(reply.ToolCalls) == 0 {
			result.Answer = reply.Text
			result.Thought = reply.Thought
			reachedFinalAnswer = true
			break
		}

		thread.AppendAssistant(reply)
		emitState(StateExecutingTools)
		var reminders []string
		budgetHit := false
		stalled := false

		for _, call := range reply.ToolCalls {
			tc := ToolCall{CallID: call.CallID, Name: call.Name, Args: call.Args, ArgsError: call.ArgsError}
			// H02: Re-check staleness right before every tool call and approval!
			if ctx.Err() != nil {
				result.State = StateStopped
				result.Status = "stopped"
				result.StopReason = "canceled"
				emitState(StateStopped)
				return result, ctx.Err()
			}
			if checkStale() {
				result.State = StateStale
				result.Status = "stale"
				result.StopReason = "stale_generation"
				emitState(StateStale)
				return result, ErrStaleRun
			}

			rec := ToolExecutionRecord{
				CallID:   tc.CallID,
				Name:     tc.Name,
				Args:     tc.Args,
				Category: exec.CategoryOf(tc.Name),
			}
			if tc.CallID != "" && seenCallIDs[tc.CallID] {
				rec.OK = false
				rec.Code = "TOOL_DUPLICATE_CALL_ID"
				rec.Error = "Duplicate tool call id rejected."
				result.BlockedTools = append(result.BlockedTools, tc.Name)
				result.BlockedCodes = append(result.BlockedCodes, rec.Code)
			} else if dispatched >= maxCalls {
				budgetHit = true
				rec.OK = false
				rec.Code = "TOOL_SKIPPED_BUDGET"
				rec.Error = "Tool call skipped because the per-turn tool-call budget was exhausted."
				result.BlockedTools = append(result.BlockedTools, tc.Name)
				result.BlockedCodes = append(result.BlockedCodes, rec.Code)
			} else {
				if tc.CallID != "" {
					seenCallIDs[tc.CallID] = true
				}
				dispatched++
				approved := false
				approvalUnavailable := false
				if exec.NeedsApproval(tc.Name, webTainted) {
					if cfg.ApproveTool == nil {
						approvalUnavailable = true
					} else {
						approved = cfg.ApproveTool(tc)
						if !approved && cfg.Approvals != nil && cfg.RunID != "" {
							cfg.Approvals.RecordDenial(cfg.RunID, tc.Name, policy.CanonicalArgsDigest(tc.Args))
						}
					}
				}
				if checkStale() {
					result.State = StateStale
					result.Status = "stale"
					result.StopReason = "stale_generation"
					emitState(StateStale)
					return result, ErrStaleRun
				}
				if approvalUnavailable {
					rec.OK = false
					rec.Code = "TOOL_APPROVAL_UNAVAILABLE"
					rec.Error = "Approval required after untrusted web read, but no interactive approver is available."
					result.BlockedTools = append(result.BlockedTools, tc.Name)
					result.BlockedCodes = append(result.BlockedCodes, rec.Code)
				} else {
					res, code, execErr := exec.Execute(toolCtx, draft, tc, allowEdits, cfg.AllowWebSearch, planMode, webTainted, approved)
					if execErr != nil {
						rec.OK = false
						rec.Code = code
						rec.Error = execErr.Error()
						if code != "" {
							result.BlockedTools = append(result.BlockedTools, tc.Name)
							result.BlockedCodes = append(result.BlockedCodes, code)
						}
					} else {
						rec.OK = true
						rec.Result = res
						if rec.Category == CatNetwork {
							webTainted = true
						}
					}
				}
				if stopNow, rem := guard.Observe(tc.Name, tc.Args, rec.OK); stopNow {
					stalled = true
				} else if rem != "" {
					reminders = append(reminders, rem)
				}
			}

			// H09: Spill oversized tool payloads into owner-scoped SpillStore so context never explodes.
			resPayload, _ := json.Marshal(rec)
			if len(resPayload) > maxToolBytes && spillReg != nil && cfg.RunID != "" {
				ref, _ := spillReg.SpillOutputScoped(projectID, cfg.RunID, cfg.AgentID, string(resPayload))
				rec.SpillRef = ref
				compact := map[string]any{
					"ok":       rec.OK,
					"spilled":  true,
					"spillRef": ref,
					"bytes":    len(resPayload),
					"hint":     "Use recall_tool_output(id=spillRef, offset=0, limit=4096) to read chunks.",
				}
				resPayload, _ = json.Marshal(compact)
			}

			result.ToolRecords = append(result.ToolRecords, rec)
			thread.AppendToolResult(provider.StepToolResult{
				CallID: tc.CallID, Name: tc.Name, Text: string(resPayload), OK: rec.OK,
				Error: rec.Error, Code: rec.Code, Data: rec.Result, SpillRef: rec.SpillRef,
			})
		}
		thread.FinishToolBatch(reminders)

		if stalled {
			result.State = StateStalled
			result.Status = "stalled"
			result.StopReason = "repeat_stalled"
			emitState(StateStalled)
			return result, nil
		}
		if budgetHit {
			result.State = StateCapped
			result.Status = "capped"
			result.StopReason = "tool_budget_exhausted"
			emitState(StateCapped)
			return result, nil
		}
	}

	// H02: Final staleness gate right before publishing review patches!
	if checkStale() {
		result.State = StateStale
		result.Status = "stale"
		result.StopReason = "stale_generation"
		emitState(StateStale)
		return result, ErrStaleRun
	}

	// Build complete typed PatchSet (H01) alongside legacy ReviewDiff
	if live != nil && draft != nil {
		result.PatchSet = review.BuildPatchSet(live, draft, cfg.BaseRevision, review.Provenance{
			RunID: cfg.RunID, AgentID: cfg.AgentID, TaskID: cfg.TaskID, Stage: cfg.Stage, Role: string(cfg.Role),
		})
		result.ReviewDiff = BuildReviewDiff(live, draft)
	}

	// H06: If maxSteps exhausted while still issuing tools (never reached final answer), MUST report capped!
	if !reachedFinalAnswer {
		result.State = StateCapped
		result.Status = "capped"
		result.StopReason = "max_steps"
		emitState(StateCapped)
		return result, nil
	}

	if len(result.PatchSet.Ops) > 0 || len(result.ReviewDiff) > 0 {
		result.State = StateAwaitingReview
	} else {
		result.State = StateCompleted
	}
	emitState(result.State)
	return result, nil
}

// TranslateBoxesRequest runs the deterministic box translation protocol (matching src/translation.js)
// with missing/duplicate ID validation and retry handling through provider.Transport.
type TranslateBoxInput struct {
	ID   string `json:"id"`
	Text string `json:"text"`
}

// translateRetryFeedbackFormat appends the rejection reason to a retried
// translation prompt so the next billed attempt differs from the failed one
// instead of blindly resending identical bytes. It stays in the same English
// instruction style as the base prompt.
const translateRetryFeedbackFormat = "\n[Retry %d/%d] An earlier reply was rejected: %s. Respond with strict JSON only, exactly {\"lines\":[{\"id\":\"...\",\"text\":\"...\"}]} with every requested id appearing exactly once."

func RunTranslateBoxes(ctx context.Context, tr *provider.Transport, prov provider.ProviderID, model, endpoint, effort, glossary string, boxes []TranslateBoxInput, ledger *provider.TokenLedger) (map[string]string, int, error) {
	if tr == nil {
		return nil, 0, errors.New("ERR_PROVIDER_UNCONFIGURED")
	}
	// Cap total wire attempts for this flow at maxAttempts: the retry loop below
	// already re-issues requests, so transport-level 429/503 retries must not
	// multiply each runner attempt into MaxRetries+1 billed wire requests (worst
	// case was 3 runner attempts x 3 transport attempts = 9 requests per batch).
	// The override rides on the context, leaving the shared Transport untouched
	// for other flows and avoiding a data race on tr.MaxRetries.
	ctx = provider.WithMaxRetries(ctx, 0)
	expectedIDs := make(map[string]bool, len(boxes))
	var boxLines []string
	for _, b := range boxes {
		expectedIDs[strings.ToLower(b.ID)] = true
		boxLines = append(boxLines, fmt.Sprintf("%s: %s", b.ID, b.Text))
	}
	basePrompt := "Translate dialogue lines to JSON {\"lines\":[{\"id\":\"...\",\"text\":\"...\"}]}.\n" + strings.Join(boxLines, "\n")
	if strings.TrimSpace(glossary) != "" {
		basePrompt += "\nGlossary:\n" + glossary
	}

	const maxAttempts = 3
	var lastErr error
	// lastContentErr is set only by content/parse failures; a transport failure
	// never produced a reply, so resending the same prompt there is correct.
	var lastContentErr error
	for attempt := 1; attempt <= maxAttempts; attempt++ {
		prompt := basePrompt
		if lastContentErr != nil {
			// Blind identical-prompt retries tend to reproduce the same malformed
			// output and every attempt is billed, so tell the model what was
			// rejected; the attempt counter keeps repeated failures distinct too.
			prompt += fmt.Sprintf(translateRetryFeedbackFormat, attempt, maxAttempts, lastContentErr.Error())
		}
		var spec provider.RequestSpec
		if prov == provider.ProviderOpenAI {
			spec = provider.RequestSpec{
				Provider: provider.ProviderOpenAI, Operation: "chat.completions",
				Model: model, Endpoint: endpoint, Effort: effort,
				Payload: map[string]any{
					"messages": []map[string]any{
						{"role": "system", "content": "Return strict JSON object with lines array."},
						{"role": "user", "content": prompt},
					},
				},
			}
		} else {
			spec = provider.RequestSpec{
				Provider: provider.ProviderGemini, Operation: "generateContent",
				Model: model, Effort: effort,
				Payload: map[string]any{
					"contents": []map[string]any{{"role": "user", "parts": []map[string]any{{"text": prompt}}}},
				},
			}
		}
		step, err := tr.ExecuteStep(ctx, spec, false, nil)
		if err != nil {
			lastErr = err
			continue
		}
		if ledger != nil && (step.Usage.PromptTokens > 0 || step.Usage.OutputTokens > 0) {
			ledger.Record(step.Usage)
		}

		obj, err := ExtractJSONObject(step.Text)
		if err != nil {
			lastErr = err
			lastContentErr = err
			continue
		}
		lines, ok := obj["lines"].([]any)
		if !ok {
			lastErr = errors.New("INVALID_LINES_ARRAY")
			lastContentErr = lastErr
			continue
		}
		got := make(map[string]string, len(boxes))
		dupOrBad := false
		for _, item := range lines {
			m, ok := item.(map[string]any)
			if !ok {
				dupOrBad = true
				break
			}
			id, _ := m["id"].(string)
			txt, _ := m["text"].(string)
			low := strings.ToLower(strings.TrimSpace(id))
			if low == "" || !expectedIDs[low] {
				dupOrBad = true
				break
			}
			if _, exists := got[low]; exists {
				dupOrBad = true
				break
			}
			got[low] = txt
		}
		if dupOrBad || len(got) != len(expectedIDs) {
			lastErr = errors.New("thiếu hoặc trùng mã thoại trong kết quả dịch")
			lastContentErr = lastErr
			continue
		}
		out := make(map[string]string, len(boxes))
		for _, b := range boxes {
			out[b.ID] = got[strings.ToLower(b.ID)]
		}
		sortKeys := make([]string, 0, len(out))
		for k := range out {
			sortKeys = append(sortKeys, k)
		}
		sort.Strings(sortKeys)
		return out, attempt, nil
	}
	return nil, maxAttempts, lastErr
}
