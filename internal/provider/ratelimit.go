package provider

import (
	"context"
	"errors"
	"strings"
	"sync"
	"time"
)

var (
	ErrRateLimited    = errors.New("RATE_LIMITED")
	ErrBudgetExceeded = errors.New("BUDGET_EXCEEDED")
)

// ModelCapabilities reports real, explicit provider/model capabilities (unknown != supported; M13).
type ModelCapabilities struct {
	Provider          ProviderID `json:"provider"`
	Model             string     `json:"model"`
	SupportsTools     bool       `json:"supportsTools"`
	SupportsStreaming bool       `json:"supportsStreaming"`
	SupportsVision    bool       `json:"supportsVision"`
	SupportsEffort    bool       `json:"supportsEffort"`
	EffortKind        string     `json:"effortKind,omitempty"` // "thinkingLevel", "thinkingBudget", "reasoning_effort", "adaptive", "responses"
	Known             bool       `json:"known"`
}

// ResolveModelCapabilities derives honest per-model capabilities from the canonical reasoning-effort & provider matrix.
func ResolveModelCapabilities(prov ProviderID, model string) ModelCapabilities {
	m := strings.ToLower(strings.TrimSpace(model))
	caps := ModelCapabilities{
		Provider:          prov,
		Model:             model,
		SupportsTools:     true,
		SupportsStreaming: prov == ProviderOpenAI || prov == ProviderGemini || prov == ProviderAnthropic,
	}
	if m == "" {
		caps.SupportsTools = false
		return caps
	}
	switch prov {
	case ProviderGemini:
		caps.Known = strings.HasPrefix(m, "gemini-")
		caps.SupportsVision = caps.Known
		if SupportsReasoningEffort(ProviderGemini, model) {
			caps.SupportsEffort = true
			if strings.HasPrefix(normalizedModelBase(model), "gemini-2.5-") {
				caps.EffortKind = "thinkingBudget"
			} else {
				caps.EffortKind = "thinkingLevel"
			}
		}
	case ProviderOpenAI:
		caps.Known = strings.HasPrefix(m, "gpt-") || strings.HasPrefix(m, "o1") || strings.HasPrefix(m, "o3") || strings.HasPrefix(m, "o4") || strings.Contains(m, "deepseek")
		caps.SupportsVision = strings.Contains(m, "gpt-4o") || strings.Contains(m, "gpt-5")
		if SupportsReasoningEffort(ProviderOpenAI, model) {
			caps.SupportsEffort = true
			caps.EffortKind = "reasoning_effort"
		}
	case ProviderAnthropic:
		caps.Known = strings.HasPrefix(m, "claude-")
		caps.SupportsVision = caps.Known
		if SupportsReasoningEffort(ProviderAnthropic, model) {
			caps.SupportsEffort = true
			caps.EffortKind = "adaptive"
		}
	case ProviderChatGPT:
		caps.Known = strings.HasPrefix(m, "gpt-")
		caps.SupportsVision = strings.Contains(m, "gpt-4o") || strings.Contains(m, "gpt-5")
		if SupportsReasoningEffort(ProviderChatGPT, model) {
			caps.SupportsEffort = true
			caps.EffortKind = "responses"
		}
	}
	return caps
}

// RateLimiter coordinates shared per-(provider, endpointHandle) pacing and Retry-After windows across agents (M10).
// Never stores or logs raw secrets or credentials.
type RateLimiter struct {
	mu          sync.Mutex
	minInterval time.Duration
	nextAllowed map[string]time.Time
	nowFn       func() time.Time
}

func NewRateLimiter(minInterval time.Duration) *RateLimiter {
	if minInterval < 0 {
		minInterval = 0
	}
	return &RateLimiter{
		minInterval: minInterval,
		nextAllowed: make(map[string]time.Time),
		nowFn:       time.Now,
	}
}

// Wait blocks fairly until the (provider, scopeHandle) bucket is ready or ctx is canceled.
func (rl *RateLimiter) Wait(ctx context.Context, key string) error {
	if rl == nil {
		return nil
	}
	for {
		rl.mu.Lock()
		now := rl.nowFn()
		target := rl.nextAllowed[key]
		if !target.After(now) {
			if rl.minInterval > 0 {
				rl.nextAllowed[key] = now.Add(rl.minInterval)
			}
			rl.mu.Unlock()
			return nil
		}
		waitDur := target.Sub(now)
		rl.mu.Unlock()

		timer := time.NewTimer(waitDur)
		select {
		case <-ctx.Done():
			timer.Stop()
			return ctx.Err()
		case <-timer.C:
		}
	}
}

// ApplyRetryAfter advances the shared backoff window for key when a provider responds 429/503 with Retry-After.
func (rl *RateLimiter) ApplyRetryAfter(key string, delay time.Duration) {
	if rl == nil || delay <= 0 {
		return
	}
	const maxBackoff = 60 * time.Second
	if delay > maxBackoff {
		delay = maxBackoff
	}
	rl.mu.Lock()
	defer rl.mu.Unlock()
	until := rl.nowFn().Add(delay)
	if until.After(rl.nextAllowed[key]) {
		rl.nextAllowed[key] = until
	}
}
