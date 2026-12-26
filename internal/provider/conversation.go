package provider

import "encoding/json"

// ConversationConfig supplies one agent turn's model selection, prompts, and filtered tool definitions.
type ConversationConfig struct {
	Provider    ProviderID
	Model       string
	Endpoint    string
	Effort      string
	System      string
	Prompt      string
	Stream      bool
	Definitions []map[string]any
}

// Conversation builds provider requests for a single agent turn. It owns the wire transcript
// and neither executes tools nor decides which calls the agent may approve.
type Conversation struct {
	cfg            ConversationConfig
	thread         []map[string]any
	pendingResults []map[string]any
	tools          []map[string]any
}

func NewConversation(cfg ConversationConfig) *Conversation {
	definitions := cfg.Definitions
	cfg.Definitions = nil
	c := &Conversation{cfg: cfg}
	switch cfg.Provider {
	case ProviderOpenAI:
		c.thread = []map[string]any{
			{"role": "system", "content": cfg.System},
			{"role": "user", "content": cfg.Prompt},
		}
		if len(definitions) != 0 {
			c.tools = CompileOpenAITools(definitions)
		}
	case ProviderGemini:
		c.thread = []map[string]any{{"role": "user", "parts": []map[string]any{{"text": cfg.Prompt}}}}
		if len(definitions) != 0 {
			c.tools = CompileGeminiTools(definitions)
		}
	case ProviderAnthropic:
		c.thread = []map[string]any{{"role": "user", "content": cfg.Prompt}}
		if len(definitions) != 0 {
			c.tools = CompileAnthropicTools(definitions)
		}
	}
	return c
}

// Request returns the next request and whether it uses the supported OpenAI-compatible SSE path.
func (c *Conversation) Request() (RequestSpec, bool) {
	spec := RequestSpec{Provider: c.cfg.Provider, Model: c.cfg.Model, Effort: c.cfg.Effort}
	payload := make(map[string]any, 4)
	if len(c.tools) != 0 {
		payload["tools"] = c.tools
	}
	stream := false
	switch c.cfg.Provider {
	case ProviderOpenAI:
		spec.Operation = "chat.completions"
		spec.Endpoint = c.cfg.Endpoint
		payload["messages"] = c.thread
		if len(c.tools) > 0 {
			payload["tool_choice"] = "auto"
		}
		if c.cfg.Stream {
			stream = true
			payload["stream"] = true
			payload["stream_options"] = map[string]any{"include_usage": true}
		}
	case ProviderGemini:
		spec.Operation = "generateContent"
		payload["systemInstruction"] = map[string]any{"parts": []map[string]any{{"text": c.cfg.System}}}
		payload["contents"] = c.thread
	case ProviderAnthropic:
		spec.Operation = "messages"
		payload["max_tokens"] = 4096
		payload["system"] = c.cfg.System
		payload["messages"] = c.thread
	}
	spec.Payload = payload
	return spec, stream
}

// AppendAssistant records the provider response before the agent returns its tool results.
func (c *Conversation) AppendAssistant(reply StepReply) {
	switch c.cfg.Provider {
	case ProviderOpenAI:
		var calls []map[string]any
		for _, call := range reply.ToolCalls {
			args, _ := json.Marshal(call.Args)
			calls = append(calls, map[string]any{
				"id": call.CallID, "type": "function",
				"function": map[string]any{"name": call.Name, "arguments": string(args)},
			})
		}
		c.thread = append(c.thread, map[string]any{"role": "assistant", "content": reply.Text, "tool_calls": calls})
	case ProviderGemini:
		var parts []map[string]any
		for _, call := range reply.ToolCalls {
			parts = append(parts, map[string]any{"functionCall": map[string]any{"name": call.Name, "args": call.Args}})
		}
		c.thread = append(c.thread, map[string]any{"role": "model", "parts": parts})
	case ProviderAnthropic:
		blocks := reply.anthropicBlocks
		if len(blocks) == 0 {
			for _, call := range reply.ToolCalls {
				blocks = append(blocks, map[string]any{"type": "tool_use", "id": call.CallID, "name": call.Name, "input": call.Args})
			}
		}
		c.thread = append(c.thread, map[string]any{"role": "assistant", "content": blocks})
	}
}

// StepToolResult carries the execution outcome back to the provider. Text is the agent's
// JSON receipt, which may have been compacted into a spill reference before serialization.
type StepToolResult struct {
	CallID   string
	Name     string
	Text     string
	OK       bool
	Error    string
	Code     string
	Data     map[string]any
	SpillRef string
}

func (c *Conversation) AppendToolResult(result StepToolResult) {
	switch c.cfg.Provider {
	case ProviderOpenAI:
		c.thread = append(c.thread, map[string]any{"role": "tool", "tool_call_id": result.CallID, "content": result.Text})
	case ProviderGemini:
		c.pendingResults = append(c.pendingResults, map[string]any{
			"functionResponse": map[string]any{
				"name": result.Name,
				"response": map[string]any{"ok": result.OK, "error": result.Error, "code": result.Code,
					"data": result.Data, "spillRef": result.SpillRef},
			},
		})
	case ProviderAnthropic:
		c.pendingResults = append(c.pendingResults, map[string]any{
			"type": "tool_result", "tool_use_id": result.CallID, "content": result.Text, "is_error": !result.OK,
		})
	}
}

// FinishToolBatch appends any agent reminders and emits the vendor's result batch.
func (c *Conversation) FinishToolBatch(reminders []string) {
	switch c.cfg.Provider {
	case ProviderOpenAI:
		for _, rem := range reminders {
			c.thread = append(c.thread, map[string]any{"role": "user", "content": rem})
		}
	case ProviderGemini:
		for _, rem := range reminders {
			c.pendingResults = append(c.pendingResults, map[string]any{"text": rem})
		}
		c.thread = append(c.thread, map[string]any{"role": "user", "parts": c.pendingResults})
	case ProviderAnthropic:
		for _, rem := range reminders {
			c.pendingResults = append(c.pendingResults, map[string]any{"type": "text", "text": rem})
		}
		c.thread = append(c.thread, map[string]any{"role": "user", "content": c.pendingResults})
	}
	c.pendingResults = nil
}
