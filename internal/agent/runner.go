package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync/atomic"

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
	targetPageID := inferTargetPageID(draft, tc.Args)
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

func inferTargetPageID(draft *domain.Project, args map[string]any) string {
	if draft == nil || len(draft.Pages) == 0 || args == nil {
		return ""
	}
	if bid, ok := args["boxId"].(string); ok && bid != "" {
		if pi, _, err := document.FindBoxByID(draft, bid); err == nil {
			return document.PageKey(draft.Pages[pi])
		}
	}
	if bid, ok := args["id"].(string); ok && bid != "" {
		if pi, _, err := document.FindBoxByID(draft, bid); err == nil {
			return document.PageKey(draft.Pages[pi])
		}
	}
	if n, ok := numArg(args, "pageIndex"); ok {
		pi := int(n) - 1
		if pi >= 0 && pi < len(draft.Pages) {
			return document.PageKey(draft.Pages[pi])
		}
	}
	return ""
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

type providerStepReply struct {
	Text         string
	Thought      string
	ToolCalls    []ToolCall
	FinishReason string
	Usage        provider.UsageMetrics
	HasUsage     bool
	RawBlocks    []map[string]any // Preserves Anthropic assistant content blocks for multi-turn tool_use
}

func decodeOpenAIStep(raw []byte) (providerStepReply, error) {
	var resp struct {
		Choices []struct {
			FinishReason string `json:"finish_reason"`
			Message      struct {
				Role             string `json:"role"`
				Content          any    `json:"content"`
				ReasoningContent string `json:"reasoning_content"`
				ToolCalls        []struct {
					ID       string `json:"id"`
					Type     string `json:"type"`
					Function struct {
						Name      string `json:"name"`
						Arguments string `json:"arguments"`
					} `json:"function"`
				} `json:"tool_calls"`
			} `json:"message"`
		} `json:"choices"`
		Usage *struct {
			PromptTokens     int `json:"prompt_tokens"`
			CompletionTokens int `json:"completion_tokens"`
			TotalTokens      int `json:"total_tokens"`
		} `json:"usage"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil {
		return providerStepReply{}, err
	}
	var out providerStepReply
	if resp.Usage != nil {
		out.HasUsage = true
		out.Usage = provider.UsageMetrics{
			PromptTokens: resp.Usage.PromptTokens,
			OutputTokens: resp.Usage.CompletionTokens,
			TotalTokens:  resp.Usage.TotalTokens,
		}
	}
	if len(resp.Choices) == 0 {
		return out, nil
	}
	out.FinishReason = resp.Choices[0].FinishReason
	msg := resp.Choices[0].Message
	rawContent := ""
	switch c := msg.Content.(type) {
	case string:
		rawContent = c
	}
	th, ans := StripReasoning(rawContent)
	out.Text = ans
	out.Thought = strings.TrimSpace(msg.ReasoningContent + "\n" + th)
	for i, tc := range msg.ToolCalls {
		args := map[string]any{}
		argsErr := ""
		if strings.TrimSpace(tc.Function.Arguments) != "" {
			if err := json.Unmarshal([]byte(tc.Function.Arguments), &args); err != nil {
				argsErr = "invalid tool JSON arguments"
			}
		}
		id := tc.ID
		if id == "" {
			id = fmt.Sprintf("call_%d", i+1)
		}
		out.ToolCalls = append(out.ToolCalls, ToolCall{
			CallID:    id,
			Name:      tc.Function.Name,
			Args:      args,
			ArgsError: argsErr,
		})
	}
	return out, nil
}

// openAIStreamAssembler reconstructs fragmented OpenAI SSE deltas including multi-index tool_calls,
// Unicode chunks, finish_reason, terminal usage, and truncation detection (H04).
type openAIStreamAssembler struct {
	textBuf      strings.Builder
	thoughtBuf   strings.Builder
	finishReason string
	usage        provider.UsageMetrics
	hasUsage     bool
	sawAnyChunk  bool
	calls        map[int]*streamToolAccum
}

type streamToolAccum struct {
	id   string
	name strings.Builder
	args strings.Builder
}

func newOpenAIStreamAssembler() *openAIStreamAssembler {
	return &openAIStreamAssembler{calls: make(map[int]*streamToolAccum)}
}

func (a *openAIStreamAssembler) consume(ev provider.SSEEvent, onDelta func(text, thought string)) error {
	var chunk struct {
		Choices []struct {
			FinishReason string `json:"finish_reason"`
			Delta        struct {
				Content          string `json:"content"`
				ReasoningContent string `json:"reasoning_content"`
				ToolCalls        []struct {
					Index    int    `json:"index"`
					ID       string `json:"id"`
					Type     string `json:"type"`
					Function struct {
						Name      string `json:"name"`
						Arguments string `json:"arguments"`
					} `json:"function"`
				} `json:"tool_calls"`
			} `json:"delta"`
		} `json:"choices"`
		Usage *struct {
			PromptTokens     int `json:"prompt_tokens"`
			CompletionTokens int `json:"completion_tokens"`
			TotalTokens      int `json:"total_tokens"`
		} `json:"usage"`
	}
	if err := json.Unmarshal([]byte(ev.Data), &chunk); err != nil {
		return fmt.Errorf("malformed SSE JSON chunk: %w", err)
	}
	a.sawAnyChunk = true
	if chunk.Usage != nil {
		a.hasUsage = true
		a.usage = provider.UsageMetrics{
			PromptTokens: chunk.Usage.PromptTokens,
			OutputTokens: chunk.Usage.CompletionTokens,
			TotalTokens:  chunk.Usage.TotalTokens,
		}
	}
	if len(chunk.Choices) > 0 {
		ch := chunk.Choices[0]
		if ch.FinishReason != "" {
			a.finishReason = ch.FinishReason
		}
		if ch.Delta.Content != "" {
			a.textBuf.WriteString(ch.Delta.Content)
		}
		if ch.Delta.ReasoningContent != "" {
			a.thoughtBuf.WriteString(ch.Delta.ReasoningContent)
		}
		if onDelta != nil && (ch.Delta.Content != "" || ch.Delta.ReasoningContent != "") {
			onDelta(ch.Delta.Content, ch.Delta.ReasoningContent)
		}
		for _, tc := range ch.Delta.ToolCalls {
			acc, ok := a.calls[tc.Index]
			if !ok {
				acc = &streamToolAccum{}
				a.calls[tc.Index] = acc
			}
			if tc.ID != "" {
				acc.id = tc.ID
			}
			if tc.Function.Name != "" {
				acc.name.WriteString(tc.Function.Name)
			}
			if tc.Function.Arguments != "" {
				acc.args.WriteString(tc.Function.Arguments)
			}
		}
	}
	return nil
}

func (a *openAIStreamAssembler) finalize() (providerStepReply, error) {
	// If tool calls were streamed without any finish_reason (e.g. abrupt TCP disconnect), reject as truncated (H04).
	if len(a.calls) > 0 && a.finishReason == "" {
		return providerStepReply{}, ErrStreamTruncated
	}
	th, ans := StripReasoning(a.textBuf.String())
	out := providerStepReply{
		Text:         ans,
		Thought:      strings.TrimSpace(a.thoughtBuf.String() + "\n" + th),
		FinishReason: a.finishReason,
		Usage:        a.usage,
		HasUsage:     a.hasUsage,
	}
	idxs := make([]int, 0, len(a.calls))
	for idx := range a.calls {
		idxs = append(idxs, idx)
	}
	sort.Ints(idxs)
	for _, idx := range idxs {
		acc := a.calls[idx]
		rawArgs := strings.TrimSpace(acc.args.String())
		args := map[string]any{}
		argsErr := ""
		if rawArgs != "" {
			if err := json.Unmarshal([]byte(rawArgs), &args); err != nil || args == nil {
				args = map[string]any{}
				argsErr = "invalid streamed tool JSON arguments"
			}
		}
		id := acc.id
		if id == "" {
			id = fmt.Sprintf("stream_call_%d", idx+1)
		}
		out.ToolCalls = append(out.ToolCalls, ToolCall{
			CallID:    id,
			Name:      acc.name.String(),
			Args:      args,
			ArgsError: argsErr,
		})
	}
	return out, nil
}

var geminiCallSeq atomic.Int64

func decodeGeminiStep(raw []byte) (providerStepReply, error) {
	var resp struct {
		Candidates []struct {
			FinishReason string `json:"finishReason"`
			Content      struct {
				Role  string `json:"role"`
				Parts []struct {
					Text         string `json:"text"`
					Thought      bool   `json:"thought"`
					FunctionCall *struct {
						Name string         `json:"name"`
						Args map[string]any `json:"args"`
					} `json:"functionCall"`
				} `json:"parts"`
			} `json:"content"`
		} `json:"candidates"`
		UsageMetadata *struct {
			PromptTokenCount     int `json:"promptTokenCount"`
			CandidatesTokenCount int `json:"candidatesTokenCount"`
			TotalTokenCount      int `json:"totalTokenCount"`
		} `json:"usageMetadata"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil {
		return providerStepReply{}, err
	}
	var out providerStepReply
	if resp.UsageMetadata != nil {
		out.HasUsage = true
		out.Usage = provider.UsageMetrics{
			PromptTokens: resp.UsageMetadata.PromptTokenCount,
			OutputTokens: resp.UsageMetadata.CandidatesTokenCount,
			TotalTokens:  resp.UsageMetadata.TotalTokenCount,
		}
	}
	if len(resp.Candidates) == 0 {
		return out, nil
	}
	out.FinishReason = resp.Candidates[0].FinishReason
	var texts, thoughts []string
	for _, p := range resp.Candidates[0].Content.Parts {
		if p.Thought && p.Text != "" {
			thoughts = append(thoughts, p.Text)
			continue
		}
		if p.Text != "" {
			th, ans := StripReasoning(p.Text)
			if th != "" {
				thoughts = append(thoughts, th)
			}
			if ans != "" {
				texts = append(texts, ans)
			}
		}
		if p.FunctionCall != nil && p.FunctionCall.Name != "" {
			args := p.FunctionCall.Args
			if args == nil {
				args = map[string]any{}
			}
			out.ToolCalls = append(out.ToolCalls, ToolCall{
				CallID: fmt.Sprintf("gem_%d", geminiCallSeq.Add(1)),
				Name:   p.FunctionCall.Name,
				Args:   args,
			})
		}
	}
	out.Text = strings.TrimSpace(strings.Join(texts, "\n"))
	out.Thought = strings.TrimSpace(strings.Join(thoughts, "\n"))
	return out, nil
}

// decodeAnthropicStep decodes full Anthropic Messages API responses: text, thinking, tool_use blocks,
// stop_reason, and input/output token usage (H05).
func decodeAnthropicStep(raw []byte) (providerStepReply, error) {
	var resp struct {
		StopReason string `json:"stop_reason"`
		Content    []struct {
			Type     string         `json:"type"`
			Text     string         `json:"text"`
			Thinking string         `json:"thinking"`
			ID       string         `json:"id"`
			Name     string         `json:"name"`
			Input    map[string]any `json:"input"`
		} `json:"content"`
		Usage *struct {
			InputTokens  int `json:"input_tokens"`
			OutputTokens int `json:"output_tokens"`
		} `json:"usage"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil {
		return providerStepReply{}, err
	}
	var out providerStepReply
	out.FinishReason = resp.StopReason
	if resp.Usage != nil {
		out.HasUsage = true
		out.Usage = provider.UsageMetrics{
			PromptTokens: resp.Usage.InputTokens,
			OutputTokens: resp.Usage.OutputTokens,
			TotalTokens:  resp.Usage.InputTokens + resp.Usage.OutputTokens,
		}
	}
	var texts, thoughts []string
	for _, blk := range resp.Content {
		switch blk.Type {
		case "text":
			if blk.Text != "" {
				th, ans := StripReasoning(blk.Text)
				if th != "" {
					thoughts = append(thoughts, th)
				}
				if ans != "" {
					texts = append(texts, ans)
				}
				out.RawBlocks = append(out.RawBlocks, map[string]any{"type": "text", "text": blk.Text})
			}
		case "thinking":
			if blk.Thinking != "" {
				thoughts = append(thoughts, blk.Thinking)
			}
		case "tool_use":
			in := blk.Input
			if in == nil {
				in = map[string]any{}
			}
			id := blk.ID
			if id == "" {
				id = fmt.Sprintf("ant_%d", geminiCallSeq.Add(1))
			}
			out.ToolCalls = append(out.ToolCalls, ToolCall{
				CallID: id,
				Name:   blk.Name,
				Args:   in,
			})
			out.RawBlocks = append(out.RawBlocks, map[string]any{
				"type": "tool_use", "id": id, "name": blk.Name, "input": in,
			})
		}
	}
	out.Text = strings.TrimSpace(strings.Join(texts, "\n"))
	out.Thought = strings.TrimSpace(strings.Join(thoughts, "\n"))
	return out, nil
}

// RunTurn executes a real multi-step provider-backed agent turn against a cloned project draft.
// Live project state is NEVER mutated; proposed changes are returned as a typed review.PatchSet + ReviewDiff.
func RunTurn(ctx context.Context, tr *provider.Transport, exec ToolExecutor, live *domain.Project, cfg TurnConfig) (TurnResult, error) {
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
	if draft != nil && draft.CurrentPage >= 0 && draft.CurrentPage < len(draft.Pages) {
		var sb strings.Builder
		for _, bx := range draft.Pages[draft.CurrentPage].Boxes {
			sb.WriteString(document.BoxKey(bx) + ": " + bx.Text + "\n")
		}
		if sb.Len() > 0 {
			untrusted["active_page_boxes"] = sb.String()
		}
	}
	if strings.TrimSpace(cfg.Glossary) != "" {
		untrusted["glossary"] = cfg.Glossary
	}
	var scopeList []string
	for pid := range cfg.ScopedPageIDs {
		scopeList = append(scopeList, pid)
	}
	builtPrompt := BuildHarnessV4Prompt(V4PromptConfig{
		Role:           cfg.Role,
		Objective:      cfg.Objective,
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

	// Build provider-specific conversation threads (OpenAI, Gemini, Anthropic — H05)
	openAIMsgs := []map[string]any{
		{"role": "system", "content": builtPrompt.Text},
		{"role": "user", "content": prompt},
	}
	geminiContents := []map[string]any{
		{"role": "user", "parts": []map[string]any{{"text": prompt}}},
	}
	anthropicMsgs := []map[string]any{
		{"role": "user", "content": prompt},
	}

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

		// Atomic budget reservation before provider call (M09)
		var resv provider.BudgetReservation
		if cfg.Ledger != nil {
			r, bErr := cfg.Ledger.Reserve(512)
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
		var reply providerStepReply
		var err error
		switch cfg.Provider {
		case provider.ProviderOpenAI:
			payload := map[string]any{"messages": openAIMsgs}
			if len(toolDefs) > 0 {
				payload["tools"] = CompileOpenAITools(toolDefs)
				payload["tool_choice"] = "auto"
			}
			if cfg.Stream {
				payload["stream"] = true
				payload["stream_options"] = map[string]any{"include_usage": true}
				emitState(StateStreaming)
				asm := newOpenAIStreamAssembler()
				err = tr.ExecuteStream(ctx, provider.RequestSpec{
					Provider: provider.ProviderOpenAI, Operation: "chat.completions",
					Model: cfg.Model, Endpoint: cfg.Endpoint, Effort: cfg.Effort, Payload: payload,
				}, func(ev provider.SSEEvent) error {
					return asm.consume(ev, cfg.OnDelta)
				})
				if err == nil {
					reply, err = asm.finalize()
				}
			} else {
				raw, callErr := tr.ExecuteJSON(ctx, provider.RequestSpec{
					Provider: provider.ProviderOpenAI, Operation: "chat.completions",
					Model: cfg.Model, Endpoint: cfg.Endpoint, Effort: cfg.Effort, Payload: payload,
				})
				if callErr != nil {
					err = callErr
				} else {
					reply, err = decodeOpenAIStep(raw)
				}
			}

		case provider.ProviderGemini:
			payload := map[string]any{
				"systemInstruction": map[string]any{"parts": []map[string]any{{"text": builtPrompt.Text}}},
				"contents":          geminiContents,
			}
			if len(toolDefs) > 0 {
				payload["tools"] = CompileGeminiTools(toolDefs)
			}
			raw, callErr := tr.ExecuteJSON(ctx, provider.RequestSpec{
				Provider: provider.ProviderGemini, Operation: "generateContent",
				Model: cfg.Model, Effort: cfg.Effort, Payload: payload,
			})
			if callErr != nil {
				err = callErr
			} else {
				reply, err = decodeGeminiStep(raw)
			}

		case provider.ProviderAnthropic:
			payload := map[string]any{
				"max_tokens": 4096,
				"system":     builtPrompt.Text,
				"messages":   anthropicMsgs,
			}
			if len(toolDefs) > 0 {
				payload["tools"] = CompileAnthropicTools(toolDefs)
			}
			raw, callErr := tr.ExecuteJSON(ctx, provider.RequestSpec{
				Provider: provider.ProviderAnthropic, Operation: "messages",
				Model: cfg.Model, Effort: cfg.Effort, Payload: payload,
			})
			if callErr != nil {
				err = callErr
			} else {
				reply, err = decodeAnthropicStep(raw)
			}

		default:
			err = provider.ErrInvalidOperation
		}

		if err != nil {
			if cfg.Ledger != nil {
				cfg.Ledger.Release(&resv)
			}
			if ctx.Err() != nil {
				result.State = StateStopped
				result.Status = "stopped"
				result.StopReason = "canceled"
				emitState(StateStopped)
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

		// Append assistant step to provider-specific conversation thread
		switch cfg.Provider {
		case provider.ProviderOpenAI:
			var tcs []map[string]any
			for _, tc := range reply.ToolCalls {
				ab, _ := json.Marshal(tc.Args)
				tcs = append(tcs, map[string]any{
					"id": tc.CallID, "type": "function",
					"function": map[string]any{"name": tc.Name, "arguments": string(ab)},
				})
			}
			openAIMsgs = append(openAIMsgs, map[string]any{"role": "assistant", "content": reply.Text, "tool_calls": tcs})
		case provider.ProviderGemini:
			var parts []map[string]any
			for _, tc := range reply.ToolCalls {
				parts = append(parts, map[string]any{"functionCall": map[string]any{"name": tc.Name, "args": tc.Args}})
			}
			geminiContents = append(geminiContents, map[string]any{"role": "model", "parts": parts})
		case provider.ProviderAnthropic:
			blocks := reply.RawBlocks
			if len(blocks) == 0 {
				for _, tc := range reply.ToolCalls {
					blocks = append(blocks, map[string]any{"type": "tool_use", "id": tc.CallID, "name": tc.Name, "input": tc.Args})
				}
			}
			anthropicMsgs = append(anthropicMsgs, map[string]any{"role": "assistant", "content": blocks})
		}

		emitState(StateExecutingTools)
		var geminiReplies []map[string]any
		var anthropicToolResults []map[string]any
		var reminders []string
		budgetHit := false
		stalled := false

		for _, tc := range reply.ToolCalls {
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
			switch cfg.Provider {
			case provider.ProviderOpenAI:
				openAIMsgs = append(openAIMsgs, map[string]any{"role": "tool", "tool_call_id": tc.CallID, "content": string(resPayload)})
			case provider.ProviderGemini:
				geminiReplies = append(geminiReplies, map[string]any{
					"functionResponse": map[string]any{
						"name":     tc.Name,
						"response": map[string]any{"ok": rec.OK, "error": rec.Error, "code": rec.Code, "data": rec.Result, "spillRef": rec.SpillRef},
					},
				})
			case provider.ProviderAnthropic:
				anthropicToolResults = append(anthropicToolResults, map[string]any{
					"type":        "tool_result",
					"tool_use_id": tc.CallID,
					"content":     string(resPayload),
					"is_error":    !rec.OK,
				})
			}
		}

		switch cfg.Provider {
		case provider.ProviderOpenAI:
			for _, rem := range reminders {
				openAIMsgs = append(openAIMsgs, map[string]any{"role": "user", "content": rem})
			}
		case provider.ProviderGemini:
			for _, rem := range reminders {
				geminiReplies = append(geminiReplies, map[string]any{"text": rem})
			}
			geminiContents = append(geminiContents, map[string]any{"role": "user", "parts": geminiReplies})
		case provider.ProviderAnthropic:
			for _, rem := range reminders {
				anthropicToolResults = append(anthropicToolResults, map[string]any{"type": "text", "text": rem})
			}
			anthropicMsgs = append(anthropicMsgs, map[string]any{"role": "user", "content": anthropicToolResults})
		}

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
			RunID: cfg.RunID, AgentID: cfg.AgentID, TaskID: cfg.TaskID, Role: string(cfg.Role),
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

func RunTranslateBoxes(ctx context.Context, tr *provider.Transport, prov provider.ProviderID, model, endpoint, effort, glossary string, boxes []TranslateBoxInput, ledger *provider.TokenLedger) (map[string]string, int, error) {
	if tr == nil {
		return nil, 0, errors.New("ERR_PROVIDER_UNCONFIGURED")
	}
	expectedIDs := make(map[string]bool, len(boxes))
	var boxLines []string
	for _, b := range boxes {
		expectedIDs[strings.ToLower(b.ID)] = true
		boxLines = append(boxLines, fmt.Sprintf("%s: %s", b.ID, b.Text))
	}
	prompt := "Translate dialogue lines to JSON {\"lines\":[{\"id\":\"...\",\"text\":\"...\"}]}.\n" + strings.Join(boxLines, "\n")
	if strings.TrimSpace(glossary) != "" {
		prompt += "\nGlossary:\n" + glossary
	}

	const maxAttempts = 3
	var lastErr error
	for attempt := 1; attempt <= maxAttempts; attempt++ {
		var raw []byte
		var err error
		if prov == provider.ProviderOpenAI {
			raw, err = tr.ExecuteJSON(ctx, provider.RequestSpec{
				Provider: provider.ProviderOpenAI, Operation: "chat.completions",
				Model: model, Endpoint: endpoint, Effort: effort,
				Payload: map[string]any{
					"messages": []map[string]any{
						{"role": "system", "content": "Return strict JSON object with lines array."},
						{"role": "user", "content": prompt},
					},
				},
			})
		} else {
			raw, err = tr.ExecuteJSON(ctx, provider.RequestSpec{
				Provider: provider.ProviderGemini, Operation: "generateContent",
				Model: model, Effort: effort,
				Payload: map[string]any{
					"contents": []map[string]any{{"role": "user", "parts": []map[string]any{{"text": prompt}}}},
				},
			})
		}
		if err != nil {
			lastErr = err
			continue
		}

		var step providerStepReply
		if prov == provider.ProviderOpenAI {
			step, err = decodeOpenAIStep(raw)
		} else {
			step, err = decodeGeminiStep(raw)
		}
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
			continue
		}
		lines, ok := obj["lines"].([]any)
		if !ok {
			lastErr = errors.New("INVALID_LINES_ARRAY")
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
