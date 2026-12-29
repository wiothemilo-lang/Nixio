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

// Additional catalogue/fixture IDs beyond ProviderCatalog defaults. Exact IDs
// only: a brand substring in a custom name establishes no model capabilities.
var agentModelProfiles = map[ProviderID]map[string]struct{ vision bool }{
	ProviderGemini: {
		"gemini-2.5-flash-lite": {vision: true},
		"gemini-3.1-pro":        {vision: true},
		"gemini-3.5-flash-lite": {vision: true},
	},
	ProviderOpenAI: {
		"gpt-4o": {vision: true}, "gpt-4o-mini": {vision: true},
		"gpt-5": {vision: true}, "gpt-5-mini": {vision: true},
		"deepseek-v4-pro": {},
	},
	ProviderChatGPT: {"gpt-5-pro": {}},
}

// ResolveModelCapabilities reports agent capabilities, not every operation
// supported by the raw HTTP transport. An unknown ID can still be sent to a
// compatible endpoint. The effort dialect follows the existing wire mapping.
func ResolveModelCapabilities(prov ProviderID, model string) ModelCapabilities {
	caps := ModelCapabilities{Provider: prov, Model: model}
	if model == "" || strings.TrimSpace(model) != model {
		return caps
	}
	if profile, ok := agentModelProfiles[prov][model]; ok {
		caps.Known, caps.SupportsVision = true, profile.vision
	}
	for _, d := range ProviderCatalog {
		if d.ID == prov && d.DefaultModel == model {
			caps.Known = true
			caps.SupportsVision = prov == ProviderGemini || prov == ProviderAnthropic
			break
		}
	}
	switch prov {
	case ProviderGemini:
		if !geminiModelRe.MatchString(model) || len(model) > 64 {
			return caps
		}
		if SupportsReasoningEffort(ProviderGemini, model) {
			caps.SupportsEffort = true
			if strings.HasPrefix(normalizedModelBase(model), "gemini-2.5-") {
				caps.EffortKind = "thinkingBudget"
			} else {
				caps.EffortKind = "thinkingLevel"
			}
		}
	case ProviderOpenAI:
		if len(model) > 128 {
			return caps
		}
		if SupportsReasoningEffort(ProviderOpenAI, model) {
			caps.SupportsEffort = true
			caps.EffortKind = "reasoning_effort"
		}
	case ProviderAnthropic:
		if !fixedModelRe.MatchString(model) {
			return caps
		}
		if SupportsReasoningEffort(ProviderAnthropic, model) {
			caps.SupportsEffort = true
			caps.EffortKind = "adaptive"
		}
	case ProviderChatGPT:
		if !fixedModelRe.MatchString(model) {
			return caps
		}
		if SupportsReasoningEffort(ProviderChatGPT, model) {
			caps.SupportsEffort = true
			caps.EffortKind = "responses"
		}
	}
	caps.SupportsTools = caps.Known && prov != ProviderChatGPT
	caps.SupportsStreaming = caps.Known && prov == ProviderOpenAI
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
