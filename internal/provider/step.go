package provider

import (
	"context"
	"errors"
	"regexp"
	"strings"
	"sync/atomic"
)

// ErrStreamTruncated reports a stream that ended before its tool calls finished.
var ErrStreamTruncated = errors.New("ERR_STREAM_TRUNCATED")

var (
	syntheticCallSeq atomic.Int64
	thinkBlockRe     = regexp.MustCompile(`(?is)<think>([\s\S]*?)</think>`)
)

// StepToolCall is a normalized provider response, prior to agent schema and permission checks.
type StepToolCall struct {
	CallID    string
	Name      string
	Args      map[string]any
	ArgsError string
}

// StepReply is one complete vendor response. Only the agent decides whether to execute any tool calls.
type StepReply struct {
	Text         string
	Thought      string
	ToolCalls    []StepToolCall
	FinishReason string
	Usage        UsageMetrics
	HasUsage     bool

	// The Messages API needs assistant text and tool_use blocks replayed in wire order.
	anthropicBlocks []map[string]any
}

// ExecuteStep sends one agent request through the transport and normalizes the response.
// Streaming support here matches the existing OpenAI-compatible agent path.
func (t *Transport) ExecuteStep(ctx context.Context, spec RequestSpec, stream bool, onDelta func(text, thought string)) (StepReply, error) {
	var decode func([]byte) (StepReply, error)
	switch spec.Provider {
	case ProviderOpenAI:
		if stream {
			assembler := newOpenAIStreamAssembler()
			if err := t.ExecuteStream(ctx, spec, func(event SSEEvent) error {
				return assembler.consume(event, onDelta)
			}); err != nil {
				return StepReply{}, err
			}
			return assembler.finalize()
		}
		decode = decodeOpenAIStep
	case ProviderGemini:
		decode = decodeGeminiStep
	case ProviderAnthropic:
		decode = decodeAnthropicStep
	default:
		return StepReply{}, ErrInvalidOperation
	}
	if stream {
		return StepReply{}, ErrInvalidOperation
	}
	raw, err := t.ExecuteJSON(ctx, spec)
	if err != nil {
		return StepReply{}, err
	}
	return decode(raw)
}

// StripReasoning removes <think>...</think> blocks without exposing hidden reasoning in final output.
func StripReasoning(raw string) (thought, answer string) {
	var thoughts []string
	cleaned := thinkBlockRe.ReplaceAllStringFunc(raw, func(m string) string {
		sub := thinkBlockRe.FindStringSubmatch(m)
		if len(sub) > 1 && strings.TrimSpace(sub[1]) != "" {
			thoughts = append(thoughts, strings.TrimSpace(sub[1]))
		}
		return ""
	})
	return strings.Join(thoughts, "\n\n"), strings.TrimSpace(cleaned)
}
