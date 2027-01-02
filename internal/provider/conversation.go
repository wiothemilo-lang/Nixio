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

// AppendUserDirection leaves system policy and pending tool receipts untouched.
// The caller owns input limits and may call this only between provider steps.
func (c *Conversation) AppendUserDirection(text string) {
	if c.cfg.Provider == ProviderGemini {
		c.thread = append(c.thread, map[string]any{"role": "user", "parts": []map[string]any{{"text": text}}})
	} else {
		c.thread = append(c.thread, map[string]any{"role": "user", "content": text})
	}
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
		// Prompt caching: the system prompt and tool definitions repeat every agent step, so mark
		// that static prefix with cache_control breakpoints and repeat steps bill it at cache-read
		// rates instead of full input price. The system string becomes a one-block array (the only
		// system form that can carry cache_control) and the breakpoint sits on the last tool,
		// caching the whole tools list ahead of it. One-shot completions do not use Conversation,
		// so they never pay the cache-write premium without reading the cache back.
		if c.cfg.System != "" {
			payload["system"] = []map[string]any{{"type": "text", "text": c.cfg.System, "cache_control": anthropicCacheControl}}
		} else {
			payload["system"] = c.cfg.System
		}
		if len(c.tools) != 0 {
			payload["tools"] = markLastAnthropicTool(c.tools)
		}
		payload["messages"] = c.thread
	}
	spec.Payload = payload
	return spec, stream
}

// anthropicCacheControl is the ephemeral prompt-caching breakpoint Anthropic bills at cache-read
// rates on repeat prefixes; the 5-minute TTL refreshes on every cache hit.
var anthropicCacheControl = map[string]any{"type": "ephemeral"}

// markLastAnthropicTool returns a copy of the tool list whose last entry carries the cache_control
// breakpoint, so the whole static tools prefix ahead of it is cached. The conversation's own slice
// and maps are never mutated, so repeat Request calls produce the same marked copy.
func markLastAnthropicTool(tools []map[string]any) []map[string]any {
	marked := make([]map[string]any, len(tools))
	copy(marked, tools)
	last := make(map[string]any, len(tools[len(tools)-1])+1)
	for key, value := range tools[len(tools)-1] {
		last[key] = value
	}
	last["cache_control"] = anthropicCacheControl
	marked[len(marked)-1] = last
	return marked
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
