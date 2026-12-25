package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/agent/session"
	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/provider"
)

func makeV4TestProject() *domain.Project {
	p := document.NewEmptyProject()
	p.Pages = []domain.Page{{
		ID: "page-1", ExchangeID: "11111111-1111-4111-8111-000000000001", Name: "01.png",
		Type: "image/png", Size: 8, Width: 800, Height: 1200, ImageBytes: []byte("12345678"),
		Boxes: []domain.Box{
			{ID: "b1", Rect: domain.Rect{X: 0.1, Y: 0.1, W: 0.3, H: 0.1}, Style: domain.Style{Font: "DejaVu Sans", Size: 20, Color: "#111111", Align: "center", Fill: true, FillColor: "#ffffff", FillShape: "speech"}, Text: "Hello"},
			{ID: "b2", Rect: domain.Rect{X: 0.5, Y: 0.2, W: 0.3, H: 0.1}, Style: domain.Style{Font: "DejaVu Sans", Size: 20, Color: "#111111", Align: "center", Fill: true, FillColor: "#ffffff", FillShape: "speech"}, Text: "World"},
		},
		Unplaced: []domain.UnplacedLine{},
	}}
	p.CurrentPage = 0
	return p
}

// Regression H03: Tool schemas compiled to OpenAI, Gemini, and Anthropic must contain real properties,
// required fields, enums, min/max, and provider-appropriate additionalProperties (NEVER empty {}).
func TestH03CompiledToolSchemasSentToProviders(t *testing.T) {
	reg := NewRegistry()
	exec := RegistryExecutor{Reg: reg}
	defs := exec.Definitions(true, false, false)

	var updateDef map[string]any
	var alignDef map[string]any
	for _, d := range defs {
		if d["name"] == "update_box" {
			updateDef = d
		}
		if d["name"] == "align_boxes" {
			alignDef = d
		}
	}
	if updateDef == nil || alignDef == nil {
		t.Fatalf("expected update_box and align_boxes definitions")
	}
	params := updateDef["parameters"].(map[string]any)
	props := params["properties"].(map[string]any)
	if len(props) < 4 {
		t.Fatalf("expected non-empty compiled schema properties for update_box, got %v", props)
	}
	if params["additionalProperties"] != false {
		t.Fatalf("expected additionalProperties=false for OpenAI schema")
	}
	alignProps := alignDef["parameters"].(map[string]any)["properties"].(map[string]any)
	modeProp := alignProps["mode"].(map[string]any)
	if len(modeProp["enum"].([]string)) != 6 {
		t.Fatalf("expected 6 alignment enum values, got %v", modeProp["enum"])
	}

	// Gemini compiler must strip unsupported additionalProperties & maxLength while preserving properties/required
	gemTools := CompileGeminiTools([]map[string]any{alignDef})
	decls := gemTools[0]["functionDeclarations"].([]map[string]any)
	gemParams := decls[0]["parameters"].(map[string]any)
	if _, hasAP := gemParams["additionalProperties"]; hasAP {
		t.Fatalf("Gemini tool schema must omit additionalProperties")
	}
	if len(gemParams["required"].([]string)) < 2 {
		t.Fatalf("Gemini tool schema lost required fields: %v", gemParams["required"])
	}

	// Anthropic compiler must emit input_schema
	antTools := CompileAnthropicTools([]map[string]any{alignDef})
	if _, ok := antTools[0]["input_schema"].(map[string]any); !ok {
		t.Fatalf("Anthropic tool definition missing input_schema: %v", antTools[0])
	}
}

// Regression H04: OpenAI streaming SSE must assemble fragmented multi-index tool_calls, Unicode,
// finish_reason, and terminal usage, execute tools once, and reject truncated streams without tool execution!
func TestH04OpenAIStreamingToolCallsUsageAndTruncationRejection(t *testing.T) {
	var step atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := step.Add(1)
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		if n == 1 {
			// Verify real compiled tool schemas arrived on the wire (H03)
			tools, _ := body["tools"].([]any)
			if len(tools) == 0 {
				t.Errorf("expected compiled tools on OpenAI wire")
			}
			w.Header().Set("Content-Type", "text/event-stream")
			chunks := []string{
				`data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_u1","type":"function","function":{"name":"update_","arguments":"{\"boxId\":"}}]}}]}`,
				`data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"name":"box","arguments":"\"b1\",\"text\":\"Xin ch"}}]}}]}`,
				`data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"ào Việt Nam!\"}"}}]}}]}`,
				`data: {"choices":[{"index":0,"finish_reason":"tool_calls","delta":{}}],"usage":{"prompt_tokens":120,"completion_tokens":35,"total_tokens":155}}`,
				`data: [DONE]`,
			}
			for _, c := range chunks {
				_, _ = fmt.Fprintf(w, "%s\n\n", c)
			}
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Đã dịch xong!\"}}]}\n\n")
		_, _ = fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"finish_reason\":\"stop\",\"delta\":{}}],\"usage\":{\"prompt_tokens\":160,\"completion_tokens\":12,\"total_tokens\":172}}\n\n")
		_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
	}))
	defer srv.Close()

	v := provider.NewMemoryVault(true)
	canon, _ := provider.CanonicalizeEndpoint(srv.URL)
	_ = v.Save(canon.Scope, "sk-test-stream")
	tr := provider.NewTransport(v)
	tr.HTTPClient = srv.Client()

	reg := NewRegistry()
	proj := makeV4TestProject()
	ledger := provider.NewTokenLedger(1.0, 2.0)

	res, err := RunTurn(context.Background(), tr, RegistryExecutor{Reg: reg}, proj, TurnConfig{
		RunID: "run-stream-1", AgentID: "ag-1", Provider: provider.ProviderOpenAI,
		Model: "gpt-5-mini", Endpoint: srv.URL, Permission: ModeProposeEdit, Stream: true,
		UserMessage: "Dịch b1", Ledger: ledger,
	})
	if err != nil {
		t.Fatalf("streaming RunTurn failed: %v", err)
	}
	if res.State != StateAwaitingReview || res.Status != "completed" || len(res.ToolRecords) != 1 || !res.ToolRecords[0].OK {
		t.Fatalf("unexpected stream turn result: state=%s status=%s tools=%+v", res.State, res.Status, res.ToolRecords)
	}
	if res.Draft.Pages[0].Boxes[0].Text != "Xin chào Việt Nam!" {
		t.Fatalf("streamed Unicode tool call args corrupted: %q", res.Draft.Pages[0].Boxes[0].Text)
	}
	if res.Usage.PromptTokens != 280 || res.Usage.OutputTokens != 47 {
		t.Fatalf("expected accumulated stream usage 280/47, got %+v", res.Usage)
	}

	// Truncated stream (abrupt EOF without finish_reason) MUST fail with ErrStreamTruncated and execute ZERO tools!
	truncSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = fmt.Fprint(w, "data: {\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_cut\",\"function\":{\"name\":\"update_box\",\"arguments\":\"{\\\"boxId\\\":\\\"b1\\\"\"}}]}}]}\n\n")
	}))
	defer truncSrv.Close()
	c2, _ := provider.CanonicalizeEndpoint(truncSrv.URL)
	_ = v.Save(c2.Scope, "sk-test-trunc")
	tr.HTTPClient = truncSrv.Client()
	resTrunc, err := RunTurn(context.Background(), tr, RegistryExecutor{Reg: reg}, proj, TurnConfig{
		RunID: "run-trunc", Provider: provider.ProviderOpenAI, Model: "gpt-5-mini", Endpoint: truncSrv.URL,
		Permission: ModeProposeEdit, Stream: true, UserMessage: "Test truncated stream",
	})
	if !errors.Is(err, ErrStreamTruncated) || len(resTrunc.ToolRecords) != 0 {
		t.Fatalf("expected ErrStreamTruncated with 0 tool executions, got err=%v tools=%d", err, len(resTrunc.ToolRecords))
	}
}

// Regression H05: Anthropic adapter must send tools (input_schema), decode tool_use + thinking + usage + stop_reason,
// and carry multi-turn tool_result messages cleanly!
func TestH05AnthropicMultiTurnToolUseAndToolResult(t *testing.T) {
	var step atomic.Int32
	v := provider.NewMemoryVault(true)
	_ = v.Save("anthropic", "ant-test-key-1234")
	tr := provider.NewTransport(v)
	tr.HTTPClient = &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		n := step.Add(1)
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		if n == 1 {
			if tools, _ := body["tools"].([]any); len(tools) == 0 {
				t.Errorf("Anthropic request missing compiled tools")
			}
			return jsonHTTPResponse(200, `{
				"stop_reason":"tool_use",
				"content":[
					{"type":"thinking","thinking":"Inspecting box b1"},
					{"type":"text","text":"Đang cập nhật thoại b1."},
					{"type":"tool_use","id":"toolu_01","name":"update_box","input":{"boxId":"b1","text":"Chào từ Claude"}}
				],
				"usage":{"input_tokens":210,"output_tokens":55}
			}`), nil
		}
		// Step 2 must carry assistant tool_use + user tool_result matching toolu_01!
		msgs, _ := body["messages"].([]any)
		if len(msgs) != 3 {
			t.Errorf("expected 3 Anthropic messages on step 2 (user, assistant tool_use, user tool_result), got %d", len(msgs))
		}
		rawMsgs, _ := json.Marshal(msgs[2])
		if !strings.Contains(string(rawMsgs), `"tool_use_id":"toolu_01"`) || !strings.Contains(string(rawMsgs), `"type":"tool_result"`) {
			t.Errorf("step 2 missing correlated tool_result: %s", string(rawMsgs))
		}
		return jsonHTTPResponse(200, `{
			"stop_reason":"end_turn",
			"content":[{"type":"text","text":"Hoàn tất đề xuất cho b1."}],
			"usage":{"input_tokens":260,"output_tokens":20}
		}`), nil
	})}

	reg := NewRegistry()
	proj := makeV4TestProject()
	res, err := RunTurn(context.Background(), tr, RegistryExecutor{Reg: reg}, proj, TurnConfig{
		RunID: "run-ant-1", Provider: provider.ProviderAnthropic, Model: "claude-sonnet-4-6",
		Permission: ModeProposeEdit, UserMessage: "Sửa b1",
	})
	if err != nil {
		t.Fatalf("Anthropic RunTurn failed: %v", err)
	}
	if res.Steps != 2 || res.State != StateAwaitingReview || res.Draft.Pages[0].Boxes[0].Text != "Chào từ Claude" {
		t.Fatalf("unexpected Anthropic result: steps=%d state=%s text=%q", res.Steps, res.State, res.Draft.Pages[0].Boxes[0].Text)
	}
	if res.Usage.PromptTokens != 470 || res.Usage.OutputTokens != 75 {
		t.Fatalf("unexpected Anthropic usage: %+v", res.Usage)
	}
	if len(res.PatchSet.Ops) != 1 {
		t.Fatalf("expected 1 typed PatchOp from Anthropic turn, got %d", len(res.PatchSet.Ops))
	}
}

// Regression H06: Exhausting maxSteps while still requesting tools MUST return Status="capped", StateCapped, StopReason="max_steps".
func TestH06MaxStepsExhaustionMustReportCapped(t *testing.T) {
	var calls atomic.Int32
	v := provider.NewMemoryVault(true)
	_ = v.Save("openai:http://localhost:11434/v1", "sk-cap")
	tr := provider.NewTransport(v)
	tr.HTTPClient = &http.Client{Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
		c := calls.Add(1)
		return jsonHTTPResponse(200, fmt.Sprintf(`{
			"choices":[{"finish_reason":"tool_calls","message":{"role":"assistant","tool_calls":[
				{"id":"c_%d","type":"function","function":{"name":"list_pages","arguments":"{}"}}
			]}}],
			"usage":{"prompt_tokens":50,"completion_tokens":10,"total_tokens":60}
		}`, c)), nil
	})}
	res, err := RunTurn(context.Background(), tr, RegistryExecutor{Reg: NewRegistry()}, makeV4TestProject(), TurnConfig{
		RunID: "run-cap", Provider: provider.ProviderOpenAI, Model: "gpt-5-mini",
		Endpoint: "http://localhost:11434/v1", Permission: ModeAskReadOnly, MaxSteps: 2, UserMessage: "Loop forever",
	})
	if err != nil {
		t.Fatalf("unexpected err: %v", err)
	}
	if res.Status != "capped" || res.State != StateCapped || res.StopReason != "max_steps" || res.Steps != 2 {
		t.Fatalf("H06 violated: expected capped/max_steps, got status=%s state=%s stopReason=%s steps=%d", res.Status, res.State, res.StopReason, res.Steps)
	}
}

// Regression H09: Run-scoped spill isolation prevents cross-run recall; concurrent TokenLedger reservations never overshoot cap.
func TestH09SpillCrossRunIsolationAndConcurrentBudgetReservation(t *testing.T) {
	reg := NewRegistry()
	ref, _ := reg.SpillOutputScoped("proj-1", "run-A", "ag-1", "Confidential Run A Output")

	// Owner run-A recalls cleanly
	ctxA := WithRunScope(context.Background(), RunScope{ProjectID: "proj-1", RunID: "run-A", AgentID: "ag-1"})
	exec := RegistryExecutor{Reg: reg}
	out, code, err := exec.Execute(ctxA, nil, ToolCall{CallID: "r1", Name: "recall_tool_output", Args: map[string]any{"id": ref}}, false, false, false, false, false)
	if err != nil || out["chunk"] != "Confidential Run A Output" {
		t.Fatalf("owner recall failed: out=%v code=%s err=%v", out, code, err)
	}

	// Foreign run-B MUST be rejected with FOREIGN_RUN
	ctxB := WithRunScope(context.Background(), RunScope{ProjectID: "proj-1", RunID: "run-B", AgentID: "ag-2"})
	_, codeB, errB := exec.Execute(ctxB, nil, ToolCall{CallID: "r2", Name: "recall_tool_output", Args: map[string]any{"id": ref}}, false, false, false, false, false)
	if !errors.Is(errB, session.ErrForeignRun) || codeB != "FOREIGN_RUN" {
		t.Fatalf("expected FOREIGN_RUN for cross-run recall, got code=%s err=%v", codeB, errB)
	}

	// Concurrent TokenLedger reservation race test: 20 goroutines competing for 5000 tokens (1000 each -> max 5 succeed!)
	ledger := provider.NewTokenLedger(1.0, 2.0)
	ledger.SetLimits(5000, 10)
	var granted atomic.Int32
	var wg sync.WaitGroup
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			resv, err := ledger.Reserve(1000)
			if err == nil {
				granted.Add(1)
				ledger.Reconcile(&resv, provider.UsageMetrics{PromptTokens: 600, OutputTokens: 400, TotalTokens: 1000})
			}
		}()
	}
	wg.Wait()
	if granted.Load() != 5 {
		t.Fatalf("expected exact 5 budget reservations granted under concurrency, got %d", granted.Load())
	}
	snap := ledger.Snapshot()
	if snap.PromptTokens+snap.OutputTokens != 5000 || snap.ReservedTokens != 0 {
		t.Fatalf("unexpected ledger snapshot after concurrent race: %+v", snap)
	}
}

// FuzzOpenAISSEAssembler verifies malformed/arbitrary SSE chunks never panic or hang (Section X.3).
func FuzzOpenAISSEAssembler(f *testing.F) {
	f.Add(`{"choices":[{"index":0,"delta":{"content":"Xin chào"}}]}`)
	f.Add(`{"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"update_box","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}`)
	f.Add(`{bad json`)
	f.Fuzz(func(t *testing.T, data string) {
		asm := newOpenAIStreamAssembler()
		_ = asm.consume(provider.SSEEvent{Data: data}, nil)
		_, _ = asm.finalize()
	})
}

func jsonHTTPResponse(status int, body string) *http.Response {
	return &http.Response{
		StatusCode: status,
		Header:     http.Header{"Content-Type": []string{"application/json"}},
		Body:       readCloserString(body),
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

type stringReadCloser struct{ *strings.Reader }

func (stringReadCloser) Close() error { return nil }

func readCloserString(s string) *stringReadCloser {
	return &stringReadCloser{strings.NewReader(s)}
}
