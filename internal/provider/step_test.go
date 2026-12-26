package provider

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"reflect"
	"strings"
	"testing"
	"testing/iotest"
)

type stepRoundTrip func(*http.Request) (*http.Response, error)

func (f stepRoundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestExecuteStepNormalizesFinishReasonAndUsage(t *testing.T) {
	for _, tc := range []struct {
		name, key, body, finish, callID string
		spec                            RequestSpec
	}{
		{
			name: "openai", finish: "tool_calls", callID: "call_a",
			spec: RequestSpec{Provider: ProviderOpenAI, Operation: "chat.completions", Model: "llama3.2", Endpoint: "http://localhost:11434/v1"},
			body: `{
				"choices":[{"finish_reason":"tool_calls","message":{
					"content":"Đọc <think>Fixture thought</think>日本語",
					"tool_calls":[{"id":"call_a","function":{"name":"list_pages","arguments":"{\"page\":1}"}}]
				}}],
				"usage":{"prompt_tokens":32,"completion_tokens":7,"total_tokens":39}
			}`,
		},
		{
			name: "gemini", key: "gemini", finish: "STOP", callID: "gem_",
			spec: RequestSpec{Provider: ProviderGemini, Operation: "generateContent", Model: "gemini-3.1-flash-lite"},
			body: `{
				"candidates":[{"finishReason":"STOP","content":{"parts":[
					{"text":"Fixture thought","thought":true},{"text":"Đọc 日本語"},
					{"functionCall":{"name":"list_pages","args":{"page":1}}}
				]}}],
				"usageMetadata":{"promptTokenCount":32,"candidatesTokenCount":7,"totalTokenCount":39}
			}`,
		},
		{
			name: "anthropic", key: "anthropic", finish: "tool_use", callID: "toolu_a",
			spec: RequestSpec{Provider: ProviderAnthropic, Operation: "messages", Model: "claude-sonnet-4-6"},
			body: `{
				"stop_reason":"tool_use",
				"content":[{"type":"thinking","thinking":"Fixture thought"},{"type":"text","text":"Đọc 日本語"},
					{"type":"tool_use","id":"toolu_a","name":"list_pages","input":{"page":1}}],
				"usage":{"input_tokens":32,"output_tokens":7}
			}`,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			vault := NewMemoryVault(true)
			if tc.key != "" {
				if err := vault.Save(tc.key, "fixture-key-scope"); err != nil {
					t.Fatal(err)
				}
			}
			tr := NewTransport(vault)
			tr.HTTPClient = &http.Client{Transport: stepRoundTrip(func(*http.Request) (*http.Response, error) {
				return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(tc.body))}, nil
			})}
			reply, err := tr.ExecuteStep(t.Context(), tc.spec, false, nil)
			if err != nil {
				t.Fatal(err)
			}
			if reply.Text != "Đọc 日本語" || reply.Thought != "Fixture thought" || reply.FinishReason != tc.finish ||
				!reply.HasUsage || reply.Usage != (UsageMetrics{PromptTokens: 32, OutputTokens: 7, TotalTokens: 39}) {
				t.Fatalf("wrong %s reply: %+v", tc.name, reply)
			}
			if len(reply.ToolCalls) != 1 {
				t.Fatalf("tool calls: %+v", reply.ToolCalls)
			}
			call := reply.ToolCalls[0]
			validID := call.CallID == tc.callID
			if tc.spec.Provider == ProviderGemini {
				validID = strings.HasPrefix(call.CallID, tc.callID)
			}
			if !validID || call.Name != "list_pages" || call.ArgsError != "" || !reflect.DeepEqual(call.Args, map[string]any{"page": float64(1)}) {
				t.Fatalf("wrong normalized tool call: %+v", call)
			}
		})
	}
}

func TestExecuteStepStreamHandlesFragmentedBytesAndUsageOnlyEvent(t *testing.T) {
	tr := NewTransport(NewMemoryVault(true))
	raw := strings.Join([]string{
		": keep-alive", "",
		`data: {"choices":[{"delta":{"content":"Đọc ","reasoning_content":"Fixture "}}]}`, "",
		`data: {"choices":[{"delta":{"content":"日本語","reasoning_content":"thought"},`,
		`data: "finish_reason":"stop"}]}`, "",
		`data: {"choices":[],"usage":{"prompt_tokens":11,"completion_tokens":3,"total_tokens":14}}`, "",
		"data: [DONE]", "",
		"data: ignored after terminator", "",
	}, "\r\n")
	tr.HTTPClient = &http.Client{Transport: stepRoundTrip(func(r *http.Request) (*http.Response, error) {
		if got := r.Header.Get("Accept"); got != "text/event-stream" {
			t.Errorf("Accept=%q, want SSE", got)
		}
		return &http.Response{
			StatusCode: http.StatusOK,
			Body:       io.NopCloser(iotest.OneByteReader(strings.NewReader(raw))),
		}, nil
	})}
	spec, stream := NewConversation(ConversationConfig{
		Provider: ProviderOpenAI, Model: "llama3.2", Endpoint: "http://localhost:11434/v1", Stream: true,
	}).Request()
	var deltas [][2]string
	reply, err := tr.ExecuteStep(t.Context(), spec, stream, func(text, thought string) {
		deltas = append(deltas, [2]string{text, thought})
	})
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(deltas, [][2]string{{"Đọc ", "Fixture "}, {"日本語", "thought"}}) {
		t.Fatalf("wrong event deltas: %q", deltas)
	}
	if reply.Text != "Đọc 日本語" || reply.Thought != "Fixture thought" || reply.FinishReason != "stop" ||
		!reply.HasUsage || reply.Usage != (UsageMetrics{PromptTokens: 11, OutputTokens: 3, TotalTokens: 14}) ||
		len(reply.ToolCalls) != 0 {
		t.Fatalf("wrong terminal reply: %+v", reply)
	}
}

func TestExecuteStepFailureRetainsErrorContracts(t *testing.T) {
	for _, tc := range []struct {
		name        string
		status      int
		body        string
		stream      bool
		cancel      bool
		wantContact bool
		want        error
		wantSyntax  bool
	}{
		{name: "unauthorized", status: http.StatusUnauthorized, body: `{"error":"fixture-api-key"}`, wantContact: true, want: ErrProviderStatus},
		{name: "rate limit", status: http.StatusTooManyRequests, body: `{"error":"rate limit"}`, wantContact: true, want: ErrProviderStatus},
		{name: "canceled before network", cancel: true, want: context.Canceled},
		{name: "invalid json", status: http.StatusOK, body: `{"choices"`, wantContact: true, wantSyntax: true},
		{name: "invalid stream frame", status: http.StatusOK, body: "data: {broken}\n\n", stream: true, wantContact: true, wantSyntax: true},
		{name: "truncated stream tool", status: http.StatusOK, body: `data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"partial","function":{"name":"update_box","arguments":"{"}}]}}]}`, stream: true, wantContact: true, want: ErrStreamTruncated},
	} {
		t.Run(tc.name, func(t *testing.T) {
			endpoint := "http://localhost:11434/v1"
			canon, err := CanonicalizeEndpoint(endpoint)
			if err != nil {
				t.Fatal(err)
			}
			vault := NewMemoryVault(true)
			if err := vault.Save(canon.Scope, "fixture-api-key"); err != nil {
				t.Fatal(err)
			}
			tr := NewTransport(vault)
			tr.MaxRetries = 0
			contacted := 0
			tr.HTTPClient = &http.Client{Transport: stepRoundTrip(func(*http.Request) (*http.Response, error) {
				contacted++
				return &http.Response{StatusCode: tc.status, Body: io.NopCloser(strings.NewReader(tc.body))}, nil
			})}
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			if tc.cancel {
				cancel()
			}
			spec, stream := NewConversation(ConversationConfig{
				Provider: ProviderOpenAI, Model: "llama3.2", Endpoint: endpoint, Stream: tc.stream,
			}).Request()
			reply, err := tr.ExecuteStep(ctx, spec, stream, nil)
			if tc.wantSyntax {
				var syntax *json.SyntaxError
				if !errors.As(err, &syntax) {
					t.Fatalf("error %v must preserve the JSON syntax error", err)
				}
			} else if !errors.Is(err, tc.want) {
				t.Fatalf("error %v must retain %v", err, tc.want)
			}
			if strings.Contains(err.Error(), "fixture-api-key") || !reflect.DeepEqual(reply, StepReply{}) {
				t.Fatalf("failed step exposed credential or executable result: err=%v reply=%+v", err, reply)
			}
			if contacted > 1 || (contacted == 1) != tc.wantContact {
				t.Fatalf("contacted provider %d times; wantContact=%t", contacted, tc.wantContact)
			}
		})
	}
}
