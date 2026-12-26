package provider

import (
	"encoding/json"
	"fmt"
	"strings"
)

func decodeGeminiStep(raw []byte) (StepReply, error) {
	var resp struct {
		Candidates []struct {
			FinishReason string `json:"finishReason"`
			Content      struct {
				Role  string `json:"role"`
				Parts []struct {
					Text         string `json:"text"`
					Thought      bool   `json:"thought"`
					FunctionCall *struct {
						Name string         `json:"name"`
						Args map[string]any `json:"args"`
					} `json:"functionCall"`
				} `json:"parts"`
			} `json:"content"`
		} `json:"candidates"`
		UsageMetadata *struct {
			PromptTokenCount     int `json:"promptTokenCount"`
			CandidatesTokenCount int `json:"candidatesTokenCount"`
			TotalTokenCount      int `json:"totalTokenCount"`
		} `json:"usageMetadata"`
	}
	if err := json.Unmarshal(raw, &resp); err != nil {
		return StepReply{}, err
	}
	var out StepReply
	if resp.UsageMetadata != nil {
		out.HasUsage = true
		out.Usage = UsageMetrics{
			PromptTokens: resp.UsageMetadata.PromptTokenCount,
			OutputTokens: resp.UsageMetadata.CandidatesTokenCount,
			TotalTokens:  resp.UsageMetadata.TotalTokenCount,
		}
	}
	if len(resp.Candidates) == 0 {
		return out, nil
	}
	out.FinishReason = resp.Candidates[0].FinishReason
	var texts, thoughts []string
	for _, p := range resp.Candidates[0].Content.Parts {
		if p.Thought && p.Text != "" {
			thoughts = append(thoughts, p.Text)
			continue
		}
		if p.Text != "" {
			th, ans := StripReasoning(p.Text)
			if th != "" {
				thoughts = append(thoughts, th)
			}
			if ans != "" {
				texts = append(texts, ans)
			}
		}
		if p.FunctionCall != nil && p.FunctionCall.Name != "" {
			args := p.FunctionCall.Args
			if args == nil {
				args = map[string]any{}
			}
			out.ToolCalls = append(out.ToolCalls, StepToolCall{
				CallID: fmt.Sprintf("gem_%d", syntheticCallSeq.Add(1)),
				Name:   p.FunctionCall.Name,
				Args:   args,
			})
		}
	}
	out.Text = strings.TrimSpace(strings.Join(texts, "\n"))
	out.Thought = strings.TrimSpace(strings.Join(thoughts, "\n"))
	return out, nil
}
