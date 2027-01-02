package provider

import (
	"encoding/json"
	"fmt"
	"sort"
	"strings"
)

// Some compatible servers send errors inside a successful JSON or SSE body.
// Preserve the status contract without returning any provider-supplied text.
type openAIEnvelope struct {
	Error json.RawMessage `json:"error"`
}

func (e openAIEnvelope) failure(status error) error {
	if len(e.Error) == 0 || string(e.Error) == "null" {
		return status
	}
	if status == nil {
		status = ErrProviderStatus
	}
	var detail struct {
		Code string `json:"code"`
	}
	if json.Unmarshal(e.Error, &detail) == nil && detail.Code == "model_not_found" {
		return fmt.Errorf("%w: %w", status, ErrInvalidModel)
	}
	return status
}

func incompleteToolFinish(reason string) bool {
	return reason == "length" || reason == "content_filter"
}

func decodeOpenAIStep(raw []byte) (StepReply, error) {
	var resp struct {
		openAIEnvelope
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
		return StepReply{}, err
	}
	if err := resp.failure(nil); err != nil {
		return StepReply{}, err
	}
	var out StepReply
	if resp.Usage != nil {
		out.HasUsage = true
		out.Usage = UsageMetrics{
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
	if len(msg.ToolCalls) > 0 && incompleteToolFinish(out.FinishReason) {
		return StepReply{}, ErrStreamTruncated
	}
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
			if err := json.Unmarshal([]byte(tc.Function.Arguments), &args); err != nil || args == nil {
				args = map[string]any{}
				argsErr = "invalid tool JSON arguments"
			}
		}
		id := tc.ID
		if id == "" {
			id = fmt.Sprintf("call_%d", i+1)
		}
		out.ToolCalls = append(out.ToolCalls, StepToolCall{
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
	usage        UsageMetrics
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

func (a *openAIStreamAssembler) consume(ev SSEEvent, onDelta func(text, thought string)) error {
	var chunk struct {
		openAIEnvelope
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
	if err := chunk.failure(nil); err != nil {
		return err
	}
	a.sawAnyChunk = true
	if chunk.Usage != nil {
		a.hasUsage = true
		a.usage = UsageMetrics{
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

func (a *openAIStreamAssembler) finalize() (StepReply, error) {
	// Even valid argument JSON can be only part of a truncated tool batch.
	if len(a.calls) > 0 && (a.finishReason == "" || incompleteToolFinish(a.finishReason)) {
		return StepReply{}, ErrStreamTruncated
	}
	th, ans := StripReasoning(a.textBuf.String())
	out := StepReply{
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
		out.ToolCalls = append(out.ToolCalls, StepToolCall{
			CallID:    id,
			Name:      acc.name.String(),
			Args:      args,
			ArgsError: argsErr,
		})
	}
	return out, nil
}
