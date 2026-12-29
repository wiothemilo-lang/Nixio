package provider

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

// Preserve the production method, path, headers and body. The only dial target
// is the fixture listener, even for providers with fixed HTTPS endpoints.
func selectionFixture(t *testing.T, handler http.HandlerFunc) (*Transport, string) {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	vault := NewMemoryVault(true)
	for _, scope := range []string{"gemini", "anthropic", "chatgpt:oauth"} {
		if err := vault.Save(scope, "dummy-wire-test"); err != nil {
			t.Fatal(err)
		}
	}
	tr := NewTransport(vault)
	local := &http.Transport{}
	t.Cleanup(local.CloseIdleConnections)
	tr.HTTPClient.Transport = stepRoundTrip(func(req *http.Request) (*http.Response, error) {
		r := req.Clone(req.Context())
		r.URL.Scheme = "http"
		r.URL.Host = server.Listener.Addr().String()
		r.Host = r.URL.Host
		return local.RoundTrip(r)
	})
	return tr, server.URL + "/v1"
}

func TestSelectionWireEffortAndAgentCapabilities(t *testing.T) {
	for _, tc := range []struct {
		provider                          ProviderID
		model, effort, path, field, value string
		stream                            bool
	}{
		{ProviderGemini, "gemini-2.5-flash-lite", "medium", "/v1beta/models/gemini-2.5-flash-lite:generateContent", "generationConfig.thinkingConfig.thinkingBudget", "2048", false},
		{ProviderGemini, "gemini-3.1-pro", "medium", "/v1beta/models/gemini-3.1-pro:generateContent", "generationConfig.thinkingConfig.thinkingLevel", "high", false},
		{ProviderAnthropic, "claude-sonnet-4-6", "low", "/v1/messages", "output_config.effort", "low", false},
		{ProviderOpenAI, "gpt-5-mini", "medium", "/v1/chat/completions", "reasoning_effort", "medium", true},
		{ProviderOpenAI, "deepseek-v4-pro", "high", "/v1/chat/completions", "reasoning_effort", "max", true},
		{ProviderOpenAI, "llama3.2", "high", "/v1/chat/completions", "reasoning_effort", "<nil>", true},
		{ProviderOpenAI, "gpt-5-mini", "invalid", "/v1/chat/completions", "reasoning_effort", "<nil>", true},
	} {
		t.Run(tc.model+"-"+tc.effort, func(t *testing.T) {
			var calls atomic.Int32
			tr, endpoint := selectionFixture(t, func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				var body map[string]any
				if r.Method != "POST" || r.URL.Path != tc.path || json.NewDecoder(r.Body).Decode(&body) != nil {
					t.Error("unexpected wire request")
					return
				}
				if tc.provider != ProviderGemini && body["model"] != tc.model {
					t.Error("selected model changed")
				}
				var field any = body
				for _, key := range strings.Split(tc.field, ".") {
					obj, _ := field.(map[string]any)
					field = obj[key]
				}
				if fmt.Sprint(field) != tc.value {
					t.Errorf("%s=%v, want %s", tc.field, field, tc.value)
				}
				if (body["stream"] == true) != tc.stream || (r.Header.Get("Accept") == "text/event-stream") != tc.stream || body["tools"] == nil {
					t.Error("stream or tools mismatch")
				}
				switch tc.provider {
				case ProviderGemini:
					io.WriteString(w, `{"candidates":[{"finishReason":"STOP","content":{"parts":[{"functionCall":{"name":"list_pages","args":{}}}]}}]}`)
				case ProviderAnthropic:
					io.WriteString(w, `{"stop_reason":"tool_use","content":[{"type":"tool_use","id":"a","name":"list_pages","input":{}}]}`)
				default:
					w.Header().Set("Content-Type", "text/event-stream")
					fmt.Fprintln(w, `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","function":{"name":"list_","arguments":"{"}}]}}]}`)
					fmt.Fprintln(w)
					fmt.Fprintln(w, `data: {"choices":[{"finish_reason":"tool_calls","delta":{"tool_calls":[{"index":0,"function":{"name":"pages","arguments":"}"}}]}}]}`)
					io.WriteString(w, "\ndata: [DONE]\n\n")
				}
			})
			cfg := ConversationConfig{Provider: tc.provider, Model: tc.model, Endpoint: endpoint, Effort: tc.effort, Stream: true, Prompt: "inspect", Definitions: []map[string]any{{"name": "list_pages", "parameters": map[string]any{"type": "object"}}}}
			spec, stream := NewConversation(cfg).Request()
			reply, err := tr.ExecuteStep(t.Context(), spec, stream, nil)
			if err != nil || calls.Load() != 1 || len(reply.ToolCalls) != 1 || reply.ToolCalls[0].Name != "list_pages" || reply.ToolCalls[0].ArgsError != "" {
				t.Fatalf("step: %+v err=%v attempts=%d", reply, err, calls.Load())
			}
			caps := ResolveModelCapabilities(tc.provider, tc.model)
			if !caps.Known || !caps.SupportsTools || caps.SupportsStreaming != stream || caps.SupportsEffort != SupportsReasoningEffort(tc.provider, tc.model) {
				t.Errorf("advertised capabilities disagree with agent wire: %+v stream=%v", caps, stream)
			}
		})
	}
}

func TestSelectionUnknownCapabilitiesAndResponsesBoundary(t *testing.T) {
	for _, id := range []ProviderID{ProviderOpenAI, ProviderGemini, ProviderAnthropic, ProviderChatGPT, "unknown"} {
		for _, model := range []string{"", "vendor/custom:7b", "local-deepseek-adapter"} {
			caps := ResolveModelCapabilities(id, model)
			if caps.Model != model || caps.Known || caps.SupportsTools || caps.SupportsStreaming || caps.SupportsVision || caps.SupportsEffort {
				t.Errorf("unverified capabilities: %+v", caps)
			}
		}
	}
	tr, _ := selectionFixture(t, func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Model         string
			Stream, Store bool
			Reasoning     struct{ Effort string }
		}
		if json.NewDecoder(r.Body).Decode(&body) != nil || r.URL.Path != "/v1/responses" || body.Model != "gpt-5-pro" || !body.Stream || body.Store || body.Reasoning.Effort != "high" {
			t.Error("wrong Responses wire options")
		}
		io.WriteString(w, "data: [DONE]\n\n")
	})
	spec := RequestSpec{Provider: ProviderChatGPT, Operation: "responses", Model: "gpt-5-pro", Effort: "low"}
	if err := tr.ExecuteStream(t.Context(), spec, func(SSEEvent) error { return nil }); err != nil {
		t.Fatal(err)
	}
	if _, err := tr.ExecuteStep(t.Context(), spec, true, nil); !errors.Is(err, ErrInvalidOperation) {
		t.Fatalf("Responses agent unsupported: %v", err)
	}
	if caps := ResolveModelCapabilities(spec.Provider, spec.Model); caps.SupportsTools || caps.SupportsStreaming || !caps.SupportsEffort {
		t.Errorf("raw Responses transport advertised as agent: %+v", caps)
	}
}

func TestSelectionRejectedCustomModelNeverFallsBack(t *testing.T) {
	const custom = "custom/vendor-model:42"
	for _, tc := range []struct {
		name     string
		stream   bool
		status   int
		code     string
		modelErr bool
	}{
		{"json", false, 404, "model_not_found", true}, {"stream", true, 404, "model_not_found", true},
		{"json-embedded", false, 200, "model_not_found", true}, {"stream-embedded", true, 200, "model_not_found", true},
		{"wrong-route", true, 404, "not_found", false}, {"other-error", false, 200, "quota", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var calls atomic.Int32
			tr, endpoint := selectionFixture(t, func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				var body map[string]any
				if json.NewDecoder(r.Body).Decode(&body) != nil || body["model"] != custom || body["reasoning_effort"] != nil {
					t.Error("custom selection changed")
				}
				w.WriteHeader(tc.status)
				if tc.stream && tc.status == 200 {
					io.WriteString(w, "data: ")
				}
				fmt.Fprintf(w, `{"error":{"code":%q,"message":"private-fixture"}}`, tc.code)
				io.WriteString(w, "\n\n")
			})
			conv := NewConversation(ConversationConfig{Provider: ProviderOpenAI, Model: custom, Endpoint: endpoint, Stream: tc.stream, Effort: "high"})
			spec, stream := conv.Request()
			reply, err := tr.ExecuteStep(t.Context(), spec, stream, nil)
			after, _ := conv.Request()
			if !errors.Is(err, ErrProviderStatus) || errors.Is(err, ErrInvalidModel) != tc.modelErr || strings.Contains(err.Error(), "private-fixture") || len(reply.ToolCalls) != 0 || calls.Load() != 1 || after.Model != custom {
				t.Fatalf("model error=%v, attempts=%d", err, calls.Load())
			}
		})
	}
}

func TestSelectionIncompleteToolResponsesCannotExecute(t *testing.T) {
	for _, stream := range []bool{false, true} {
		for _, reason := range []string{"length", "content_filter"} {
			tr, endpoint := selectionFixture(t, func(w http.ResponseWriter, r *http.Request) {
				field := "message"
				if stream {
					field = "delta"
					io.WriteString(w, "data: ")
				}
				fmt.Fprintf(w, `{"choices":[{"finish_reason":%q,%q:{"tool_calls":[{"index":0,"id":"c1","function":{"name":"list_pages","arguments":"{}"}}]}}]}`, reason, field)
				io.WriteString(w, "\n\n")
			})
			spec, useStream := NewConversation(ConversationConfig{Provider: ProviderOpenAI, Endpoint: endpoint, Model: "gpt-5-mini", Stream: stream}).Request()
			reply, err := tr.ExecuteStep(t.Context(), spec, useStream, nil)
			if !errors.Is(err, ErrStreamTruncated) || len(reply.ToolCalls) != 0 {
				t.Errorf("stream=%v finish=%s returned %d tools: %v", stream, reason, len(reply.ToolCalls), err)
			}
		}
	}
}

func TestSelectionToolReplayAndNullArguments(t *testing.T) {
	var calls atomic.Int32
	tr, endpoint := selectionFixture(t, func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Model    string
			Effort   string `json:"reasoning_effort"`
			Messages []struct {
				Role   string
				ToolID string                `json:"tool_call_id"`
				Tools  []struct{ ID string } `json:"tool_calls"`
			}
		}
		if json.NewDecoder(r.Body).Decode(&body) != nil || body.Model != "gpt-5-mini" || body.Effort != "high" {
			t.Error("lost selection on replay")
		}
		if calls.Add(1) == 1 {
			io.WriteString(w, `{"choices":[{"finish_reason":"tool_calls","message":{"tool_calls":[{"id":"call-a","function":{"name":"list_pages","arguments":"{}"}}]}}]}`)
			return
		}
		m := body.Messages
		if len(m) != 4 || m[2].Role != "assistant" || len(m[2].Tools) != 1 || m[2].Tools[0].ID != "call-a" || m[3].Role != "tool" || m[3].ToolID != "call-a" {
			t.Error("tool receipt lost correlation")
		}
		io.WriteString(w, `{"choices":[{"finish_reason":"tool_calls","message":{"tool_calls":[{"id":"call-b","function":{"name":"list_pages","arguments":"null"}}]}}]}`)
	})
	conv := NewConversation(ConversationConfig{Provider: ProviderOpenAI, Endpoint: endpoint, Model: "gpt-5-mini", Effort: "high"})
	spec, stream := conv.Request()
	first, err := tr.ExecuteStep(t.Context(), spec, stream, nil)
	if err != nil || len(first.ToolCalls) != 1 || first.ToolCalls[0].ArgsError != "" {
		t.Fatalf("first call: %v", err)
	}
	conv.AppendAssistant(first)
	conv.AppendToolResult(StepToolResult{CallID: first.ToolCalls[0].CallID, Text: "{}", OK: true})
	conv.FinishToolBatch(nil)
	spec, stream = conv.Request()
	second, err := tr.ExecuteStep(t.Context(), spec, stream, nil)
	if err != nil || calls.Load() != 2 || len(second.ToolCalls) != 1 || second.ToolCalls[0].ArgsError == "" || second.ToolCalls[0].Args == nil {
		t.Fatalf("null tool args not flagged: %+v %v", second, err)
	}
}
