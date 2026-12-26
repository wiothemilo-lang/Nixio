package provider

import (
	"encoding/json"
	"fmt"
	"strings"
)

// decodeAnthropicStep decodes full Anthropic Messages API responses: text, thinking, tool_use blocks,
// stop_reason, and input/output token usage (H05).
func decodeAnthropicStep(raw []byte) (StepReply, error) {
	var resp struct {
		StopReason string `json:"stop_reason"`
		Content    []struct {
			Type     string         `json:"type"`
			Text     string         `json:"text"`
			Thinking string         `json:"thinking"`
			ID       string         `json:"id"`
			Name     string         `json:"name"`
			Input    map[string]any `json:"input"`
		} `json:"content"`
		Usage *struct {
			InputTokens  int `json:"input_tokens"`
			OutputTokens int `json:"output_tokens"`
		} `json:"usage"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil {
		return StepReply{}, err
	}
	var out StepReply
	out.FinishReason = resp.StopReason
	if resp.Usage != nil {
		out.HasUsage = true
		out.Usage = UsageMetrics{
			PromptTokens: resp.Usage.InputTokens,
			OutputTokens: resp.Usage.OutputTokens,
			TotalTokens:  resp.Usage.InputTokens + resp.Usage.OutputTokens,
		}
	}
	var texts, thoughts []string
	for _, blk := range resp.Content {
		switch blk.Type {
		case "text":
			if blk.Text != "" {
				th, ans := StripReasoning(blk.Text)
				if th != "" {
					thoughts = append(thoughts, th)
				}
				if ans != "" {
					texts = append(texts, ans)
				}
				out.anthropicBlocks = append(out.anthropicBlocks, map[string]any{"type": "text", "text": blk.Text})
			}
		case "thinking":
			if blk.Thinking != "" {
				thoughts = append(thoughts, blk.Thinking)
			}
		case "tool_use":
			in := blk.Input
			if in == nil {
				in = map[string]any{}
			}
			id := blk.ID
			if id == "" {
				id = fmt.Sprintf("ant_%d", syntheticCallSeq.Add(1))
			}
			out.ToolCalls = append(out.ToolCalls, StepToolCall{
				CallID: id,
				Name:   blk.Name,
				Args:   in,
			})
			out.anthropicBlocks = append(out.anthropicBlocks, map[string]any{
				"type": "tool_use", "id": id, "name": blk.Name, "input": in,
			})
		}
	}
	out.Text = strings.TrimSpace(strings.Join(texts, "\n"))
	out.Thought = strings.TrimSpace(strings.Join(thoughts, "\n"))
	return out, nil
}
