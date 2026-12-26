package agent

import (
	"encoding/json"
	"fmt"
	"net/http"
	"reflect"
	"strings"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/provider"
)

func TestProviderTurnReplaysMatchingToolResult(t *testing.T) {
	for _, tc := range []struct {
		id                        provider.ProviderID
		model, endpoint, vaultKey string
		thread, wireID            string
		first, final, assistant   string
	}{
		{
			id: provider.ProviderOpenAI, model: "gpt-5-mini", endpoint: "http://localhost:11434/v1",
			thread: "messages", wireID: "call_u1",
			first:     `{"choices":[{"finish_reason":"tool_calls","message":{"content":"Đang sửa","tool_calls":[{"id":"call_u1","type":"function","function":{"name":"update_box","arguments":"{\"boxId\":\"b1\",\"text\":\"花 Việt\"}"}}]}}],"usage":{"prompt_tokens":43,"completion_tokens":7,"total_tokens":50}}`,
			final:     `{"choices":[{"finish_reason":"stop","message":{"content":"Xong","reasoning_content":"Fixture thought"}}],"usage":{"prompt_tokens":71,"completion_tokens":8,"total_tokens":79}}`,
			assistant: `{"role":"assistant","content":"Đang sửa","tool_calls":[{"id":"call_u1","type":"function","function":{"name":"update_box","arguments":"{\"boxId\":\"b1\",\"text\":\"花 Việt\"}"}}]}`,
		},
		{
			id: provider.ProviderGemini, model: "gemini-3.1-flash-lite", vaultKey: "gemini",
			thread:    "contents",
			first:     `{"candidates":[{"finishReason":"STOP","content":{"role":"model","parts":[{"text":"Fixture thinking part","thought":true},{"functionCall":{"name":"update_box","args":{"boxId":"b1","text":"花 Việt"}}}]}}],"usageMetadata":{"promptTokenCount":43,"candidatesTokenCount":7,"totalTokenCount":50}}`,
			final:     `{"candidates":[{"finishReason":"STOP","content":{"role":"model","parts":[{"text":"Fixture thought","thought":true},{"text":"Xong"}]}}],"usageMetadata":{"promptTokenCount":71,"candidatesTokenCount":8,"totalTokenCount":79}}`,
			assistant: `{"role":"model","parts":[{"functionCall":{"name":"update_box","args":{"boxId":"b1","text":"花 Việt"}}}]}`,
		},
		{
			id: provider.ProviderAnthropic, model: "claude-sonnet-4-6", vaultKey: "anthropic",
			thread: "messages", wireID: "toolu_u1",
			first:     `{"stop_reason":"tool_use","content":[{"type":"thinking","thinking":"Fixture thinking block"},{"type":"text","text":"Đang sửa"},{"type":"tool_use","id":"toolu_u1","name":"update_box","input":{"boxId":"b1","text":"花 Việt"}}],"usage":{"input_tokens":43,"output_tokens":7}}`,
			final:     `{"stop_reason":"end_turn","content":[{"type":"thinking","thinking":"Fixture thought"},{"type":"text","text":"Xong"}],"usage":{"input_tokens":71,"output_tokens":8}}`,
			assistant: `{"role":"assistant","content":[{"type":"text","text":"Đang sửa"},{"type":"tool_use","id":"toolu_u1","name":"update_box","input":{"boxId":"b1","text":"花 Việt"}}]}`,
		},
	} {
		t.Run(string(tc.id), func(t *testing.T) {
			vault := provider.NewMemoryVault(true)
			if tc.vaultKey != "" {
				if err := vault.Save(tc.vaultKey, "fixture-api-key"); err != nil {
					t.Fatal(err)
				}
			}
			var requests []map[string]json.RawMessage
			tr := provider.NewTransport(vault)
			tr.HTTPClient = &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
				var request map[string]json.RawMessage
				if err := json.NewDecoder(req.Body).Decode(&request); err != nil {
					return nil, err
				}
				requests = append(requests, request)
				switch len(requests) {
				case 1:
					return jsonHTTPResponse(http.StatusOK, tc.first), nil
				case 2:
					return jsonHTTPResponse(http.StatusOK, tc.final), nil
				default:
					return nil, fmt.Errorf("unexpected request %d", len(requests))
				}
			})}
			original := makeV4TestProject()
			result, err := RunTurn(t.Context(), tr, RegistryExecutor{Reg: NewRegistry()}, original, TurnConfig{
				Provider: tc.id, Model: tc.model, Endpoint: tc.endpoint,
				Permission: ModeProposeEdit, UserMessage: "Sửa thoại b1",
			})
			if err != nil {
				t.Fatal(err)
			}
			if len(requests) != 2 || result.Steps != 2 || result.State != StateAwaitingReview ||
				result.Answer != "Xong" || result.Thought != "Fixture thought" || result.UnknownUsage ||
				result.Usage != (provider.UsageMetrics{PromptTokens: 114, OutputTokens: 15, TotalTokens: 129}) {
				t.Fatalf("unexpected turn outcome: %+v", result)
			}
			if len(result.ToolRecords) != 1 || !result.ToolRecords[0].OK || len(result.PatchSet.Ops) != 1 ||
				original.Pages[0].Boxes[0].Text != "Hello" || result.Draft.Pages[0].Boxes[0].Text != "花 Việt" {
				t.Fatalf("tool call must create exactly one proposal and leave the live page intact: %+v", result)
			}
			callID := result.ToolRecords[0].CallID
			if tc.wireID != "" && callID != tc.wireID || tc.id == provider.ProviderGemini && !strings.HasPrefix(callID, "gem_") {
				t.Fatalf("wrong tool call ID %q", callID)
			}

			var thread []json.RawMessage
			if err := json.Unmarshal(requests[1][tc.thread], &thread); err != nil {
				t.Fatal(err)
			}
			wantSize := 3
			if tc.id == provider.ProviderOpenAI {
				wantSize = 4 // OpenAI places the system prompt in the thread.
			}
			if len(thread) != wantSize {
				t.Fatalf("request thread has %d entries, want %d", len(thread), wantSize)
			}
			wantAssistant := decodeObject(t, []byte(tc.assistant))
			gotAssistant := decodeObject(t, thread[len(thread)-2])
			if !reflect.DeepEqual(gotAssistant, wantAssistant) {
				t.Fatalf("replayed assistant message: got %s, want %s", thread[len(thread)-2], tc.assistant)
			}

			replayed := thread[len(thread)-1]
			switch tc.id {
			case provider.ProviderOpenAI:
				var msg struct {
					Role    string `json:"role"`
					CallID  string `json:"tool_call_id"`
					Content string `json:"content"`
				}
				if err := json.Unmarshal(replayed, &msg); err != nil || msg.Role != "tool" || msg.CallID != callID {
					t.Fatalf("missing correlated OpenAI tool result: %s, %v", replayed, err)
				}
				checkToolReceipt(t, msg.Content, callID)
			case provider.ProviderGemini:
				var msg struct {
					Role  string `json:"role"`
					Parts []struct {
						Result struct {
							Name     string `json:"name"`
							Response struct {
								OK bool `json:"ok"`
							} `json:"response"`
						} `json:"functionResponse"`
					} `json:"parts"`
				}
				if err := json.Unmarshal(replayed, &msg); err != nil || msg.Role != "user" || len(msg.Parts) != 1 ||
					msg.Parts[0].Result.Name != "update_box" || !msg.Parts[0].Result.Response.OK {
					t.Fatalf("missing correlated Gemini function response: %s, %v", replayed, err)
				}
			case provider.ProviderAnthropic:
				var msg struct {
					Role    string `json:"role"`
					Content []struct {
						Type    string `json:"type"`
						CallID  string `json:"tool_use_id"`
						Result  string `json:"content"`
						IsError bool   `json:"is_error"`
					} `json:"content"`
				}
				if err := json.Unmarshal(replayed, &msg); err != nil || msg.Role != "user" || len(msg.Content) != 1 ||
					msg.Content[0].Type != "tool_result" || msg.Content[0].CallID != callID || msg.Content[0].IsError {
					t.Fatalf("missing correlated Anthropic tool result: %s, %v", replayed, err)
				}
				checkToolReceipt(t, msg.Content[0].Result, callID)
			}
		})
	}
}

func decodeObject(t *testing.T, raw []byte) map[string]any {
	t.Helper()
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func checkToolReceipt(t *testing.T, wire string, callID string) {
	t.Helper()
	var receipt ToolExecutionRecord
	if err := json.Unmarshal([]byte(wire), &receipt); err != nil || receipt.CallID != callID ||
		receipt.Name != "update_box" || !receipt.OK || receipt.Args["text"] != "花 Việt" {
		t.Fatalf("wrong tool receipt: %s, %v", wire, err)
	}
}
