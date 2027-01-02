package provider

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
)

func TestAnthropicRequestMarksStaticPrefixForPromptCaching(t *testing.T) {
	definitions := []map[string]any{
		{"name": "a", "description": "A", "parameters": map[string]any{"type": "object"}},
		{"name": "b", "description": "B", "parameters": map[string]any{"type": "object"}},
	}
	c := NewConversation(ConversationConfig{
		Provider: ProviderAnthropic, Model: "claude-sonnet-4-6",
		System: "Hệ thống", Prompt: "Liệt kê trang", Definitions: definitions,
	})
	spec, stream := c.Request()
	if stream {
		t.Fatal("anthropic must not select the OpenAI SSE path")
	}
	if spec.Operation != "messages" {
		t.Fatalf("operation = %q, want messages", spec.Operation)
	}

	system, ok := spec.Payload["system"].([]map[string]any)
	if !ok || len(system) != 1 {
		t.Fatalf("system = %#v, want a one-block array", spec.Payload["system"])
	}
	if system[0]["type"] != "text" || system[0]["text"] != "Hệ thống" {
		t.Fatalf("system block = %#v, want the original prompt text", system[0])
	}
	if !reflect.DeepEqual(system[0]["cache_control"], map[string]any{"type": "ephemeral"}) {
		t.Fatalf("system cache_control = %#v, want ephemeral breakpoint", system[0]["cache_control"])
	}

	tools, ok := spec.Payload["tools"].([]map[string]any)
	if !ok || len(tools) != 2 {
		t.Fatalf("tools = %#v, want both definitions", spec.Payload["tools"])
	}
	if _, marked := tools[0]["cache_control"]; marked {
		t.Error("only the last tool may carry the breakpoint")
	}
	if !reflect.DeepEqual(tools[1]["cache_control"], map[string]any{"type": "ephemeral"}) {
		t.Fatalf("last tool cache_control = %#v, want ephemeral breakpoint", tools[1]["cache_control"])
	}
	if tools[1]["name"] != "b" || tools[1]["description"] != "B" {
		t.Fatalf("last tool lost its own fields: %#v", tools[1])
	}

	// Repeat requests must produce the same marked copy while the conversation's own slice and
	// maps stay unmarked, so nothing accumulates across steps.
	again, _ := c.Request()
	if !reflect.DeepEqual(spec.Payload["tools"], again.Payload["tools"]) {
		t.Error("repeat Request() must produce the same marked tools copy")
	}
	if !reflect.DeepEqual(spec.Payload["system"], again.Payload["system"]) {
		t.Error("repeat Request() must produce the same marked system block")
	}
	if _, marked := c.tools[1]["cache_control"]; marked {
		t.Error("the conversation's own tools must not be mutated")
	}
}

func TestAnthropicRequestWithoutToolsOrSystemKeepsPlainShape(t *testing.T) {
	c := NewConversation(ConversationConfig{Provider: ProviderAnthropic, Model: "claude-sonnet-4-6", Prompt: "hi"})
	spec, _ := c.Request()
	if _, ok := spec.Payload["tools"]; ok {
		t.Error("no definitions means no tools key")
	}
	if system, ok := spec.Payload["system"].(string); !ok || system != "" {
		t.Errorf("empty system keeps the original string form, got %#v", spec.Payload["system"])
	}
}

func TestOtherProvidersDoNotGainCacheControl(t *testing.T) {
	definitions := []map[string]any{{"name": "a", "description": "A", "parameters": map[string]any{"type": "object"}}}
	for _, prov := range []ProviderID{ProviderOpenAI, ProviderGemini} {
		c := NewConversation(ConversationConfig{
			Provider: prov, Model: "m", System: "S", Prompt: "P", Definitions: definitions,
		})
		spec, _ := c.Request()
		raw, err := json.Marshal(spec.Payload)
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(raw), "cache_control") {
			t.Errorf("%s payload must not carry cache_control: %s", prov, raw)
		}
	}
}

func TestDirectionPreservesPolicyAndCompletedToolTranscript(t *testing.T) {
	for _, id := range []ProviderID{ProviderOpenAI, ProviderGemini, ProviderAnthropic} {
		t.Run(string(id), func(t *testing.T) {
			c := NewConversation(ConversationConfig{
				Provider: id, Model: "fixture", System: "Fixed policy", Prompt: "Initial request",
				Definitions: []map[string]any{{"name": "read", "description": "Read", "parameters": map[string]any{"type": "object"}}},
			})
			c.AppendAssistant(StepReply{ToolCalls: []StepToolCall{{CallID: "receipt", Name: "read", Args: map[string]any{}}}})
			c.AppendToolResult(StepToolResult{CallID: "receipt", Name: "read", Text: "fixture receipt", Data: map[string]any{"receipt": "fixture receipt"}, OK: true})
			c.FinishToolBatch(nil)
			before, _ := c.Request()
			prefix, err := json.Marshal(c.thread)
			if err != nil {
				t.Fatal(err)
			}
			c.AppendUserDirection("First 花")
			c.AppendUserDirection("Second direction")
			after, _ := c.Request()
			unchanged, err := json.Marshal(c.thread[:len(c.thread)-2])
			if err != nil || string(prefix) != string(unchanged) || len(c.pendingResults) != 0 {
				t.Fatalf("direction changed completed transcript: %s %s %v", prefix, unchanged, err)
			}
			for _, key := range []string{"tools", "system", "systemInstruction"} {
				if !reflect.DeepEqual(before.Payload[key], after.Payload[key]) {
					t.Fatalf("direction changed %s: %#v", key, after.Payload)
				}
			}
			for _, m := range c.thread[len(c.thread)-2:] {
				if m["role"] != "user" {
					t.Fatalf("direction gained a different role: %#v", m)
				}
			}
			wire, err := json.Marshal(after.Payload)
			if err != nil || strings.Count(string(wire), "First 花") != 1 || strings.Count(string(wire), "Second direction") != 1 || strings.Count(string(wire), "fixture receipt") != 1 {
				t.Fatalf("direction or tool receipt duplicated: %s %v", wire, err)
			}
		})
	}
}
