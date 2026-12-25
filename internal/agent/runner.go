package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync/atomic"

	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/provider"
)

// TurnState models the explicit Harness v3 execution state machine (Wave E).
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
	StateFailed         TurnState = "failed"
)

// PermissionMode represents the 4 user-facing policy presets backed directly by harness enforcement.
type PermissionMode string

const (
	ModeAskReadOnly PermissionMode = "ask"     // Read-only; no writes
	ModePlan        PermissionMode = "plan"    // Read + planning tools; no writes
	ModeProposeEdit PermissionMode = "propose" // Draft edits staged for explicit human review
	ModeApproved    PermissionMode = "apply"   // Draft edits + explicit human approval for risky/destructive ops
)

// TurnConfig configures one real provider-backed or offline-replay agent turn.
type TurnConfig struct {
	Provider       provider.ProviderID
	Model          string
	Endpoint       string
	Effort         string
	Permission     PermissionMode
	AllowWebSearch bool
	Stream         bool
	MaxSteps       int
	MaxToolCalls   int
	SourceLang     string
	TargetLang     string
	Direction      string
	Glossary       string
	UserMessage    string
	IsStale        func() bool
	ApproveTool    func(tc ToolCall) bool
	OnState        func(TurnState)
	OnDelta        func(text, thought string)
	Ledger         *provider.TokenLedger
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
	Category ToolCategory   `json:"category,omitempty"`
}

// TurnResult captures the full observable outcome of RunTurn.
type TurnResult struct {
	State        TurnState             `json:"state"`
	Status       string                `json:"status"` // "completed", "capped", "stalled", "stopped", "failed"
	Steps        int                   `json:"steps"`
	Answer       string                `json:"answer"`
	Thought      string                `json:"thought,omitempty"`
	ToolRecords  []ToolExecutionRecord `json:"toolRecords"`
	BlockedTools []string              `json:"blockedTools,omitempty"`
	BlockedCodes []string              `json:"blockedCodes,omitempty"`
	Usage        provider.UsageMetrics `json:"usage"`
	ReviewDiff   []ReviewChange        `json:"reviewDiff,omitempty"`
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

// RegistryExecutor adapts the production Go agent.Registry to ToolExecutor.
type RegistryExecutor struct {
	Reg *Registry
}

func (re RegistryExecutor) Definitions(allowEdits, allowWeb, planMode bool) []map[string]any {
	active := re.Reg.ActiveTools(allowEdits, allowWeb, planMode)
	defs := make([]map[string]any, 0, len(active))
	for _, s := range active {
		defs = append(defs, map[string]any{
			"name":        s.Name,
			"description": s.Description,
			"parameters":  map[string]any{"type": "object", "properties": map[string]any{}},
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
	return s.RequiresApproval || (forceWriteApproval && s.Category == CatWrite)
}

func (re RegistryExecutor) Execute(ctx context.Context, draft *domain.Project, tc ToolCall, allowEdits, allowWeb, planMode, forceWriteApproval, approved bool) (map[string]any, string, error) {
	spec, ok := re.Reg.Lookup(tc.Name)
	if !ok {
		return nil, "TOOL_UNKNOWN", ErrUnknownTool
	}
	if spec.Status != StatusImplemented {
		return nil, "ERR_TOOL_UNAVAILABLE", fmt.Errorf("%w: %s", ErrToolUnavailable, tc.Name)
	}
	if tc.ArgsError != "" {
		return nil, "BAD_ARGS", fmt.Errorf("%w: %s", ErrBadArgs, tc.ArgsError)
	}
	if err := ValidateArgs(spec, tc.Args); err != nil {
		return nil, "BAD_ARGS", err
	}
	if spec.Category == CatNetwork && !allowWeb {
		return nil, "PERMISSION_DENIED", ErrApprovalRejected
	}
	if (spec.Category == CatWrite || spec.Category == CatDirect) && (!allowEdits || planMode) {
		return nil, "PERMISSION_DENIED", ErrApprovalRejected
	}
	if re.NeedsApproval(tc.Name, forceWriteApproval) && !approved {
		return nil, "TOOL_APPROVAL_REJECTED", ErrApprovalRejected
	}
	if spec.RequiresProject && draft == nil {
		return nil, "ERR_PROJECT_REQUIRED", ErrProjectRequired
	}
	res, err := spec.Handler(ctx, draft, tc.Args)
	if err != nil {
		code := "TOOL_ERROR"
		if errors.Is(err, domain.ErrLayerLocked) {
			code = "LAYER_LOCKED"
		} else if errors.Is(err, ErrBadArgs) {
			code = "BAD_ARGS"
		}
		return nil, code, err
	}
	return res, "", nil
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
	Text      string
	Thought   string
	ToolCalls []ToolCall
	Usage     provider.UsageMetrics
	RawMsg    map[string]any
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
		Usage struct {
			PromptTokens     int `json:"prompt_tokens"`
			CompletionTokens int `json:"completion_tokens"`
			TotalTokens      int `json:"total_tokens"`
		} `json:"usage"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil {
		return providerStepReply{}, err
	}
	var out providerStepReply
	out.Usage = provider.UsageMetrics{
		PromptTokens: resp.Usage.PromptTokens,
		OutputTokens: resp.Usage.CompletionTokens,
		TotalTokens:  resp.Usage.TotalTokens,
	}
	if len(resp.Choices) == 0 {
		return out, nil
	}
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

var geminiCallSeq atomic.Int64

func decodeGeminiStep(raw []byte) (providerStepReply, error) {
	var resp struct {
		Candidates []struct {
			Content struct {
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
		UsageMetadata struct {
			PromptTokenCount     int `json:"promptTokenCount"`
			CandidatesTokenCount int `json:"candidatesTokenCount"`
			TotalTokenCount      int `json:"totalTokenCount"`
		} `json:"usageMetadata"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil {
		return providerStepReply{}, err
	}
	var out providerStepReply
	out.Usage = provider.UsageMetrics{
		PromptTokens: resp.UsageMetadata.PromptTokenCount,
		OutputTokens: resp.UsageMetadata.CandidatesTokenCount,
		TotalTokens:  resp.UsageMetadata.TotalTokenCount,
	}
	if len(resp.Candidates) == 0 {
		return out, nil
	}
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

// RunTurn executes a real multi-step provider-backed agent turn against a cloned project draft.
// Live project state is NEVER mutated; proposed changes are returned in TurnResult.ReviewDiff for explicit user approval.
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
		return TurnResult{State: StateFailed, Status: "failed"}, ErrEmptyPrompt
	}
	if tr == nil {
		emitState(StateFailed)
		return TurnResult{State: StateFailed, Status: "failed"}, errors.New("ERR_PROVIDER_UNCONFIGURED")
	}
	if ctx.Err() != nil {
		emitState(StateStopped)
		return TurnResult{State: StateStopped, Status: "stopped"}, ctx.Err()
	}
	if cfg.IsStale != nil && cfg.IsStale() {
		emitState(StateStopped)
		return TurnResult{State: StateStopped, Status: "stopped"}, ErrStaleRun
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

	var draft *domain.Project
	if live != nil {
		draft = document.CloneProjectEditable(live)
	}

	toolDefs := exec.Definitions(allowEdits, cfg.AllowWebSearch, planMode)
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
	builtPrompt := BuildLayeredSystemPrompt(PromptConfig{
		AllowEdits:     allowEdits,
		AllowWebSearch: cfg.AllowWebSearch,
		PlanMode:       planMode,
		SourceLang:     cfg.SourceLang,
		TargetLang:     cfg.TargetLang,
		Direction:      cfg.Direction,
		ActiveTools:    activeNames,
		UntrustedData:  untrusted,
	})

	result := TurnResult{
		State:      StatePreparing,
		Status:     "completed",
		PromptHash: builtPrompt.Hash,
		Draft:      draft,
	}

	// Build provider-specific conversation thread
	openAIMsgs := []map[string]any{
		{"role": "system", "content": builtPrompt.Text},
		{"role": "user", "content": prompt},
	}
	geminiContents := []map[string]any{
		{"role": "user", "parts": []map[string]any{{"text": prompt}}},
	}

	seenCallIDs := map[string]bool{}
	dispatched := 0
	webTainted := false
	guard := &RepeatToolGuard{}

	for step := 1; step <= maxSteps; step++ {
		if ctx.Err() != nil {
			result.State = StateStopped
			result.Status = "stopped"
			emitState(StateStopped)
			return result, ctx.Err()
		}
		if cfg.IsStale != nil && cfg.IsStale() {
			result.State = StateStopped
			result.Status = "stopped"
			emitState(StateStopped)
			return result, ErrStaleRun
		}

		emitState(StateContacting)
		var reply providerStepReply
		var err error
		switch cfg.Provider {
		case provider.ProviderOpenAI:
			payload := map[string]any{"messages": openAIMsgs}
			if len(toolDefs) > 0 {
				var funcs []map[string]any
				for _, td := range toolDefs {
					funcs = append(funcs, map[string]any{"type": "function", "function": td})
				}
				payload["tools"] = funcs
				payload["tool_choice"] = "auto"
			}
			if cfg.Stream {
				payload["stream"] = true
				emitState(StateStreaming)
				var textBuf, thoughtBuf strings.Builder
				err = tr.ExecuteStream(ctx, provider.RequestSpec{
					Provider: provider.ProviderOpenAI, Operation: "chat.completions",
					Model: cfg.Model, Endpoint: cfg.Endpoint, Effort: cfg.Effort, Payload: payload,
				}, func(ev provider.SSEEvent) error {
					var chunk struct {
						Choices []struct {
							Delta struct {
								Content          string `json:"content"`
								ReasoningContent string `json:"reasoning_content"`
							} `json:"delta"`
						} `json:"choices"`
					}
					if json.Unmarshal([]byte(ev.Data), &chunk) == nil && len(chunk.Choices) > 0 {
						d := chunk.Choices[0].Delta
						if d.Content != "" {
							textBuf.WriteString(d.Content)
						}
						if d.ReasoningContent != "" {
							thoughtBuf.WriteString(d.ReasoningContent)
						}
						if cfg.OnDelta != nil && (d.Content != "" || d.ReasoningContent != "") {
							cfg.OnDelta(d.Content, d.ReasoningContent)
						}
					}
					return nil
				})
				if err == nil {
					_, ans := StripReasoning(textBuf.String())
					reply = providerStepReply{Text: ans, Thought: thoughtBuf.String()}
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
				payload["tools"] = []map[string]any{{"functionDeclarations": toolDefs}}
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
				"messages":   []map[string]any{{"role": "user", "content": prompt}},
			}
			raw, callErr := tr.ExecuteJSON(ctx, provider.RequestSpec{
				Provider: provider.ProviderAnthropic, Operation: "messages",
				Model: cfg.Model, Effort: cfg.Effort, Payload: payload,
			})
			if callErr != nil {
				err = callErr
			} else {
				var ant struct {
					Content []struct {
						Type string `json:"type"`
						Text string `json:"text"`
					} `json:"content"`
				}
				if jErr := json.Unmarshal(raw, &ant); jErr == nil {
					var parts []string
					for _, c := range ant.Content {
						if c.Type == "text" && c.Text != "" {
							parts = append(parts, c.Text)
						}
					}
					reply.Text = strings.TrimSpace(strings.Join(parts, "\n"))
				}
			}

		default:
			err = provider.ErrInvalidOperation
		}

		if err != nil {
			if ctx.Err() != nil {
				result.State = StateStopped
				result.Status = "stopped"
				emitState(StateStopped)
			} else {
				result.State = StateFailed
				result.Status = "failed"
				emitState(StateFailed)
			}
			return result, err
		}

		result.Steps = step
		result.Usage.PromptTokens += reply.Usage.PromptTokens
		result.Usage.OutputTokens += reply.Usage.OutputTokens
		result.Usage.TotalTokens += reply.Usage.TotalTokens
		if cfg.Ledger != nil && (reply.Usage.PromptTokens > 0 || reply.Usage.OutputTokens > 0) {
			cfg.Ledger.Record(reply.Usage)
		}

		if len(reply.ToolCalls) == 0 {
			result.Answer = reply.Text
			result.Thought = reply.Thought
			break
		}

		// Append assistant step to thread
		if cfg.Provider == provider.ProviderOpenAI {
			var tcs []map[string]any
			for _, tc := range reply.ToolCalls {
				ab, _ := json.Marshal(tc.Args)
				tcs = append(tcs, map[string]any{
					"id": tc.CallID, "type": "function",
					"function": map[string]any{"name": tc.Name, "arguments": string(ab)},
				})
			}
			openAIMsgs = append(openAIMsgs, map[string]any{"role": "assistant", "content": reply.Text, "tool_calls": tcs})
		} else if cfg.Provider == provider.ProviderGemini {
			var parts []map[string]any
			for _, tc := range reply.ToolCalls {
				parts = append(parts, map[string]any{"functionCall": map[string]any{"name": tc.Name, "args": tc.Args}})
			}
			geminiContents = append(geminiContents, map[string]any{"role": "model", "parts": parts})
		}

		emitState(StateExecutingTools)
		var toolReplies []map[string]any
		var reminders []string
		budgetHit := false
		stalled := false

		for _, tc := range reply.ToolCalls {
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
					}
				}
				if approvalUnavailable {
					rec.OK = false
					rec.Code = "TOOL_APPROVAL_UNAVAILABLE"
					rec.Error = "Approval required after untrusted web read, but no interactive approver is available."
					result.BlockedTools = append(result.BlockedTools, tc.Name)
					result.BlockedCodes = append(result.BlockedCodes, rec.Code)
				} else {
					res, code, execErr := exec.Execute(ctx, draft, tc, allowEdits, cfg.AllowWebSearch, planMode, webTainted, approved)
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

			result.ToolRecords = append(result.ToolRecords, rec)
			resPayload, _ := json.Marshal(rec)
			if cfg.Provider == provider.ProviderOpenAI {
				openAIMsgs = append(openAIMsgs, map[string]any{"role": "tool", "tool_call_id": tc.CallID, "content": string(resPayload)})
			} else if cfg.Provider == provider.ProviderGemini {
				toolReplies = append(toolReplies, map[string]any{
					"functionResponse": map[string]any{
						"name":     tc.Name,
						"response": map[string]any{"ok": rec.OK, "error": rec.Error, "code": rec.Code, "data": rec.Result},
					},
				})
			}
		}

		if cfg.Provider == provider.ProviderOpenAI {
			for _, rem := range reminders {
				openAIMsgs = append(openAIMsgs, map[string]any{"role": "user", "content": rem})
			}
		} else if cfg.Provider == provider.ProviderGemini {
			for _, rem := range reminders {
				toolReplies = append(toolReplies, map[string]any{"text": rem})
			}
			geminiContents = append(geminiContents, map[string]any{"role": "user", "parts": toolReplies})
		}

		if stalled {
			result.State = StateStalled
			result.Status = "stalled"
			emitState(StateStalled)
			return result, nil
		}
		if budgetHit {
			result.State = StateCapped
			result.Status = "capped"
			emitState(StateCapped)
			return result, nil
		}
	}

	if live != nil && draft != nil {
		result.ReviewDiff = BuildReviewDiff(live, draft)
	}
	if len(result.ReviewDiff) > 0 {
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
		// Normalize keys back to original casing from input boxes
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
