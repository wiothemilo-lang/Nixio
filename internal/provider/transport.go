package provider

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

type ProviderID string

const (
	ProviderGemini    ProviderID = "gemini"
	ProviderOpenAI    ProviderID = "openai"
	ProviderAnthropic ProviderID = "anthropic"
	ProviderChatGPT   ProviderID = "chatgpt"
)

const (
	GeminiHost          = "generativelanguage.googleapis.com"
	AnthropicURL        = "https://api.anthropic.com/v1/messages"
	AnthropicAPIVersion = "2023-06-01"
	ChatGPTResponsesURL = "https://api.openai.com/v1/responses"
	MaxRequestBytes     = 20 * 1024 * 1024
	MaxResponseBytes    = 8 * 1024 * 1024
	MaxStreamChunks     = 20000
	MaxRetryAfter       = 15 * time.Second
)

var (
	geminiModelRe = regexp.MustCompile(`^[a-z][a-z0-9]*(?:[.-][a-z0-9]+){0,7}$`)
	fixedModelRe  = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$`)

	ErrInvalidModel     = errors.New("ERR_PROVIDER_MODEL")
	ErrInvalidOperation = errors.New("ERR_PROVIDER_OPERATION")
	ErrResponseLimit    = errors.New("ERR_PROVIDER_LIMIT")
	ErrProviderStatus   = errors.New("ERR_PROVIDER_STATUS")
	ErrContextOverflow  = errors.New("ERR_CONTEXT_OVERFLOW")
)

// RequestSpec is the narrow typed input UI/Agent passes to the trusted transport service.
// Callers NEVER pass raw URLs, arbitrary HTTP headers, or API keys.
type RequestSpec struct {
	Provider  ProviderID
	Operation string // "generateContent", "streamGenerateContent", "chat.completions", "messages", "responses"
	Model     string
	Endpoint  string // Only used for OpenAI-compatible endpoints
	Effort    string // "", "low", "medium", "high"
	Payload   map[string]any
	Timeout   time.Duration
}

// estimatedBytesPerToken is the conservative bytes-per-token divisor for budget
// pre-reservation. JSON wire payloads (system prompt + conversation + tool schemas)
// skew denser than plain prose; ~4 bytes/token is a widely used lower-bound ratio
// for mixed JSON+text content across OpenAI/Gemini/Anthropic tokenizers. The estimate
// deliberately errs toward under-reserving so Reconcile with actual provider-reported
// usage remains the source of truth for billing; Reserve only gates whether a call
// may start under MaxTotalTokens.
const estimatedBytesPerToken = 4

// EstimatedPromptTokens returns a deterministic sizing estimate of the prompt token
// count for this request, derived from the serialized payload byte length plus the
// model/operation fields Transport.build adds before wire serialization. The agent
// runner uses it for atomic budget pre-reservation (M09) so MaxTotalTokens bounds
// real spend instead of a flat per-call figure. This is a budget-gating heuristic
// only; actual usage is reconciled from provider-reported counts after the call.
// Payloads built by Conversation.Request contain only JSON-marshalable types, so a
// marshal failure indicates a programming error and yields 0 rather than silently
// reserving a fabricated nonzero value.
func (s RequestSpec) EstimatedPromptTokens() int {
	body, err := json.Marshal(s.Payload)
	if err != nil {
		return 0
	}
	overhead := len(s.Model) + len(s.Operation) + len(string(s.Provider))
	return (len(body) + overhead) / estimatedBytesPerToken
}

type UsageMetrics struct {
	PromptTokens int `json:"promptTokens"`
	OutputTokens int `json:"outputTokens"`
	TotalTokens  int `json:"totalTokens"`
}

// TokenLedger tracks cumulative simulated or actual token usage & estimated cost per session.
type TokenLedger struct {
	mu                  sync.Mutex
	InputPerMillionUSD  float64
	OutputPerMillionUSD float64
	HasPricing          bool
	MaxTotalTokens      int
	MaxCalls            int
	ReservedTokens      int
	TotalPromptTokens   int
	TotalOutputTokens   int
	Calls               int
	UnknownUsageCalls   int
	EstimatedCostUSD    float64
}

// BudgetReservation holds a pre-reserved token/call slice released or reconciled after a provider request.
type BudgetReservation struct {
	Tokens int
	Active bool
}

// LedgerSnapshot is an immutable point-in-time view of token & cost accounting.
type LedgerSnapshot struct {
	PromptTokens      int     `json:"promptTokens"`
	OutputTokens      int     `json:"outputTokens"`
	ReservedTokens    int     `json:"reservedTokens"`
	Calls             int     `json:"calls"`
	UnknownUsageCalls int     `json:"unknownUsageCalls"`
	HasPricing        bool    `json:"hasPricing"`
	EstimatedCostUSD  float64 `json:"estimatedCostUsd"`
	MaxTotalTokens    int     `json:"maxTotalTokens,omitempty"`
	MaxCalls          int     `json:"maxCalls,omitempty"`
}

func NewTokenLedger(inPerM, outPerM float64) *TokenLedger {
	return &TokenLedger{
		InputPerMillionUSD:  inPerM,
		OutputPerMillionUSD: outPerM,
		HasPricing:          inPerM > 0 || outPerM > 0,
	}
}

// SetLimits configures optional hard global caps enforced atomically across concurrent agents (M09).
func (l *TokenLedger) SetLimits(maxTotalTokens, maxCalls int) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.MaxTotalTokens = maxTotalTokens
	l.MaxCalls = maxCalls
}

// Reserve atomically reserves estimated tokens + 1 call slot before issuing a provider call or child spawn.
func (l *TokenLedger) Reserve(estimatedTokens int) (BudgetReservation, error) {
	if estimatedTokens < 0 {
		estimatedTokens = 0
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.MaxCalls > 0 && l.Calls >= l.MaxCalls {
		return BudgetReservation{}, ErrBudgetExceeded
	}
	used := l.TotalPromptTokens + l.TotalOutputTokens + l.ReservedTokens
	if l.MaxTotalTokens > 0 && used+estimatedTokens > l.MaxTotalTokens {
		return BudgetReservation{}, ErrBudgetExceeded
	}
	l.ReservedTokens += estimatedTokens
	l.Calls++
	return BudgetReservation{Tokens: estimatedTokens, Active: true}, nil
}

// Reconcile releases a reservation and records actual provider usage (marking unknown if provider omitted counts).
func (l *TokenLedger) Reconcile(res *BudgetReservation, u UsageMetrics) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if res != nil && res.Active {
		l.ReservedTokens -= res.Tokens
		if l.ReservedTokens < 0 {
			l.ReservedTokens = 0
		}
		res.Active = false
	} else {
		l.Calls++
	}
	if u.PromptTokens == 0 && u.OutputTokens == 0 && u.TotalTokens == 0 {
		l.UnknownUsageCalls++
		return
	}
	l.TotalPromptTokens += u.PromptTokens
	l.TotalOutputTokens += u.OutputTokens
	if l.HasPricing {
		l.EstimatedCostUSD = (float64(l.TotalPromptTokens)/1e6)*l.InputPerMillionUSD +
			(float64(l.TotalOutputTokens)/1e6)*l.OutputPerMillionUSD
	}
}

// Release cancels an unused reservation (for example, when a request was canceled before reaching the wire).
func (l *TokenLedger) Release(res *BudgetReservation) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if res != nil && res.Active {
		l.ReservedTokens -= res.Tokens
		if l.ReservedTokens < 0 {
			l.ReservedTokens = 0
		}
		if l.Calls > 0 {
			l.Calls--
		}
		res.Active = false
	}
}

func (l *TokenLedger) Record(u UsageMetrics) {
	l.Reconcile(nil, u)
}

func (l *TokenLedger) Snapshot() LedgerSnapshot {
	l.mu.Lock()
	defer l.mu.Unlock()
	return LedgerSnapshot{
		PromptTokens:      l.TotalPromptTokens,
		OutputTokens:      l.TotalOutputTokens,
		ReservedTokens:    l.ReservedTokens,
		Calls:             l.Calls,
		UnknownUsageCalls: l.UnknownUsageCalls,
		HasPricing:        l.HasPricing,
		EstimatedCostUSD:  l.EstimatedCostUSD,
		MaxTotalTokens:    l.MaxTotalTokens,
		MaxCalls:          l.MaxCalls,
	}
}

func (l *TokenLedger) Totals() (prompt, output, calls int, cost float64) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.TotalPromptTokens, l.TotalOutputTokens, l.Calls, l.EstimatedCostUSD
}

// SSEEvent represents one incremental Server-Sent Event parsed safely across arbitrary byte chunks.
type SSEEvent struct {
	Event string
	Data  string
}

// ParseSSEStream reads an SSE stream across fragmented chunks/UTF-8 boundaries up to bounded caps.
func ParseSSEStream(ctx context.Context, r io.Reader, onEvent func(SSEEvent) error) error {
	// ReadString buffers until a newline, which may never arrive. Bound the
	// source itself, with one excess byte to distinguish overflow from EOF.
	reader := bufio.NewReaderSize(io.LimitReader(r, MaxResponseBytes+1), 8*1024)
	var eventName string
	var dataLines []string
	var totalBytes int
	var chunks int

	flush := func() error {
		if len(dataLines) == 0 && eventName == "" {
			return nil
		}
		ev := SSEEvent{
			Event: eventName,
			Data:  strings.Join(dataLines, "\n"),
		}
		eventName = ""
		dataLines = nil
		if ev.Data == "[DONE]" {
			return io.EOF
		}
		return onEvent(ev)
	}

	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		line, err := reader.ReadString('\n')
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if len(line) > 0 {
			totalBytes += len(line)
			chunks++
			if totalBytes > MaxResponseBytes || chunks > MaxStreamChunks {
				return ErrResponseLimit
			}
			trimmed := strings.TrimRight(line, "\r\n")
			if trimmed == "" {
				if fErr := flush(); fErr != nil {
					if errors.Is(fErr, io.EOF) {
						return nil
					}
					return fErr
				}
			} else if strings.HasPrefix(trimmed, ":") {
				// SSE comment keep-alive line; ignore safely.
			} else if strings.HasPrefix(trimmed, "event:") {
				eventName = strings.TrimSpace(strings.TrimPrefix(trimmed, "event:"))
			} else if strings.HasPrefix(trimmed, "data:") {
				d := strings.TrimPrefix(trimmed, "data:")
				d = strings.TrimPrefix(d, " ")
				dataLines = append(dataLines, d)
			}
		}
		if err != nil {
			if errors.Is(err, io.EOF) {
				if fErr := flush(); fErr != nil && !errors.Is(fErr, io.EOF) {
					return fErr
				}
				return nil
			}
			return err
		}
	}
}

var (
	geminiEffortRe       = regexp.MustCompile(`^gemini-(?:2\.5-|3(?:\.\d+)?-)`)
	gemini3ProRe         = regexp.MustCompile(`^gemini-3(?:\.\d+)?-pro(?:-|$)`)
	openAIReasoningRe    = regexp.MustCompile(`^(?:gpt-5(?:[.-]|$)|o[134](?:-|$))`)
	deepSeekThinkingRe   = regexp.MustCompile(`^deepseek-(?:flash|v4-(?:flash|pro))$`)
	legacyO1Re           = regexp.MustCompile(`^o1-(?:mini|preview)(?:-|$)`)
	gptOssRe             = regexp.MustCompile(`^gpt-oss(?:[:-]|$)`)
	anthropicEffortRe    = regexp.MustCompile(`^claude-(?:(?:opus|sonnet)-(?:4-[67]|5-5)|fable-5-2)(?:-|$)`)
	responsesEffortRe    = regexp.MustCompile(`^(?:gpt-[56](?:[.-]|$)|o[134](?:-|$))`)
	responsesExcludeRe   = regexp.MustCompile(`(?:-chat(?:-|$)|^o1-(?:mini|preview)(?:-|$))`)
	gpt5ProRe            = regexp.MustCompile(`^gpt-5-pro(?:-|$)`)
	geminiThinkingBudget = map[string]int{"low": 512, "medium": 2048, "high": 8192}
)

func normalizedModelBase(model string) string {
	s := strings.ToLower(strings.TrimSpace(model))
	if idx := strings.LastIndexByte(s, '/'); idx >= 0 {
		s = s[idx+1:]
	}
	return s
}

// NormalizeEffort validates reasoning effort levels cleanly.
func NormalizeEffort(e string) string {
	switch strings.ToLower(strings.TrimSpace(e)) {
	case "low", "medium", "high":
		return strings.ToLower(strings.TrimSpace(e))
	default:
		return ""
	}
}

// SupportsReasoningEffort mirrors src/reasoning-effort.js so unsupported models never receive invalid effort params.
func SupportsReasoningEffort(provider ProviderID, model string) bool {
	name := normalizedModelBase(model)
	if name == "" {
		return false
	}
	switch provider {
	case ProviderGemini:
		return geminiEffortRe.MatchString(name)
	case ProviderAnthropic:
		return anthropicEffortRe.MatchString(name)
	case ProviderChatGPT:
		return responsesEffortRe.MatchString(name) && !responsesExcludeRe.MatchString(name)
	case ProviderOpenAI:
		openAIReasoning := openAIReasoningRe.MatchString(name) && !strings.Contains(name, "-chat-latest")
		legacyO1 := legacyO1Re.MatchString(name)
		return (openAIReasoning && !legacyO1) || deepSeekThinkingRe.MatchString(name) || gptOssRe.MatchString(name)
	default:
		return false
	}
}

func applyGeminiEffort(payload map[string]any, model, effort string) {
	if effort == "" {
		return
	}
	name := normalizedModelBase(model)
	if !geminiEffortRe.MatchString(name) {
		return
	}
	gc, _ := payload["generationConfig"].(map[string]any)
	if gc == nil {
		gc = map[string]any{}
	} else {
		// The outer payload copy still shares the caller's nested settings.
		gc = maps.Clone(gc)
	}
	if strings.HasPrefix(name, "gemini-2.5-") {
		gc["thinkingConfig"] = map[string]any{"thinkingBudget": geminiThinkingBudget[effort]}
	} else {
		lvl := effort
		if gemini3ProRe.MatchString(name) && effort == "medium" {
			lvl = "high"
		}
		gc["thinkingConfig"] = map[string]any{"thinkingLevel": lvl}
	}
	payload["generationConfig"] = gc
}

func applyOpenAIEffort(payload map[string]any, model, effort string) {
	if effort == "" || !SupportsReasoningEffort(ProviderOpenAI, model) {
		return
	}
	name := normalizedModelBase(model)
	if deepSeekThinkingRe.MatchString(name) {
		dsMap := map[string]string{"low": "low", "medium": "high", "high": "max"}
		payload["reasoning_effort"] = dsMap[effort]
		return
	}
	payload["reasoning_effort"] = effort
}

func applyAnthropicEffort(payload map[string]any, model, effort string) {
	if effort == "" || !SupportsReasoningEffort(ProviderAnthropic, model) {
		return
	}
	payload["thinking"] = map[string]any{"type": "adaptive"}
	payload["output_config"] = map[string]any{"effort": effort}
}

func applyResponsesEffort(payload map[string]any, model, effort string) {
	if effort == "" || !SupportsReasoningEffort(ProviderChatGPT, model) {
		return
	}
	name := normalizedModelBase(model)
	eff := effort
	if gpt5ProRe.MatchString(name) {
		eff = "high"
	}
	payload["reasoning"] = map[string]any{"effort": eff}
}

// ProviderDescriptor describes static capabilities & authentication requirements of each provider.
type ProviderDescriptor struct {
	ID                ProviderID `json:"id"`
	Label             string     `json:"label"`
	DefaultModel      string     `json:"defaultModel"`
	FixedEndpoint     bool       `json:"fixedEndpoint"`
	RequiresKey       bool       `json:"requiresKey"`
	SupportsOAuthFlow bool       `json:"supportsOAuthFlow"`
	OAuthNotice       string     `json:"oauthNotice,omitempty"`
}

// ProviderCatalog enumerates the 4 provider descriptors honestly (no fake ChatGPT OAuth sign-in flow in Go).
var ProviderCatalog = []ProviderDescriptor{
	{ID: ProviderGemini, Label: "Gemini", DefaultModel: "gemini-3.1-flash-lite", FixedEndpoint: true, RequiresKey: true},
	{ID: ProviderOpenAI, Label: "OpenAI-compatible / Local LLM", DefaultModel: "llama3.2", FixedEndpoint: false, RequiresKey: false},
	{ID: ProviderAnthropic, Label: "Anthropic", DefaultModel: "claude-sonnet-4-6", FixedEndpoint: true, RequiresKey: true},
	{ID: ProviderChatGPT, Label: "OpenAI Responses (API Token)", DefaultModel: "gpt-5-mini", FixedEndpoint: true, RequiresKey: true, SupportsOAuthFlow: false, OAuthNotice: "Requires an official OpenAI API token; browser OAuth sign-in is not implemented in Go native."},
}

// Transport builds provider HTTP requests from narrow specs, injects credentials from SecretVault,
// enforces SSRF/redaction rules, and retries transient 429/503 responses.
type Transport struct {
	Vault      SecretVault
	HTTPClient *http.Client // Injectable for 100% offline mock testing
	Limiter    *RateLimiter // Shared per-(provider, endpointHandle) rate limiter (M10)
	MaxRetries int
	BaseDelay  time.Duration
}

func NewTransport(vault SecretVault) *Transport {
	return &Transport{
		Vault:      vault,
		HTTPClient: NewGuardedHTTPClient(true, 120*time.Second),
		Limiter:    NewRateLimiter(0),
		MaxRetries: 2,
		BaseDelay:  200 * time.Millisecond,
	}
}

type builtRequest struct {
	URL        string
	Headers    map[string]string
	Body       []byte
	Secret     string
	IsLoopback bool
}

func (t *Transport) build(spec RequestSpec) (builtRequest, error) {
	payloadCopy := make(map[string]any, len(spec.Payload)+2)
	for k, v := range spec.Payload {
		payloadCopy[k] = v
	}
	effort := NormalizeEffort(spec.Effort)

	switch spec.Provider {
	case ProviderGemini:
		if !geminiModelRe.MatchString(spec.Model) || len(spec.Model) > 64 {
			return builtRequest{}, ErrInvalidModel
		}
		var suffix string
		switch spec.Operation {
		case "generateContent":
			suffix = ":generateContent"
		case "streamGenerateContent":
			suffix = ":streamGenerateContent?alt=sse"
		default:
			return builtRequest{}, ErrInvalidOperation
		}
		key, err := t.Vault.Get("gemini")
		if err != nil {
			return builtRequest{}, err
		}
		applyGeminiEffort(payloadCopy, spec.Model, effort)
		body, err := json.Marshal(payloadCopy)
		if err != nil || len(body) > MaxRequestBytes {
			return builtRequest{}, ErrResponseLimit
		}
		return builtRequest{
			URL: fmt.Sprintf("https://%s/v1beta/models/%s%s", GeminiHost, spec.Model, suffix),
			Headers: map[string]string{
				"Content-Type":   "application/json",
				"x-goog-api-key": key,
			},
			Body:   body,
			Secret: key,
		}, nil

	case ProviderOpenAI:
		if spec.Operation != "chat.completions" {
			return builtRequest{}, ErrInvalidOperation
		}
		canon, err := CanonicalizeEndpoint(spec.Endpoint)
		if err != nil {
			return builtRequest{}, err
		}
		if strings.TrimSpace(spec.Model) == "" || len(spec.Model) > 128 {
			return builtRequest{}, ErrInvalidModel
		}
		payloadCopy["model"] = spec.Model
		applyOpenAIEffort(payloadCopy, spec.Model, effort)
		headers := map[string]string{"Content-Type": "application/json"}
		var secret string
		if s, err := t.Vault.Get(canon.Scope); err == nil && s != "" {
			headers["Authorization"] = "Bearer " + s
			secret = s
		} else if !canon.IsLoopback {
			// Public OpenAI-compatible endpoints require an API key unless explicitly local loopback.
			if err != nil {
				return builtRequest{}, err
			}
		}
		body, err := json.Marshal(payloadCopy)
		if err != nil || len(body) > MaxRequestBytes {
			return builtRequest{}, ErrResponseLimit
		}
		return builtRequest{
			URL:        canon.RawURL + "/chat/completions",
			Headers:    headers,
			Body:       body,
			Secret:     secret,
			IsLoopback: canon.IsLoopback,
		}, nil

	case ProviderAnthropic:
		if spec.Operation != "messages" {
			return builtRequest{}, ErrInvalidOperation
		}
		if !fixedModelRe.MatchString(spec.Model) {
			return builtRequest{}, ErrInvalidModel
		}
		key, err := t.Vault.Get("anthropic")
		if err != nil {
			return builtRequest{}, err
		}
		payloadCopy["model"] = spec.Model
		applyAnthropicEffort(payloadCopy, spec.Model, effort)
		body, err := json.Marshal(payloadCopy)
		if err != nil || len(body) > MaxRequestBytes {
			return builtRequest{}, ErrResponseLimit
		}
		return builtRequest{
			URL: AnthropicURL,
			Headers: map[string]string{
				"Content-Type":      "application/json",
				"x-api-key":         key,
				"anthropic-version": AnthropicAPIVersion,
			},
			Body:   body,
			Secret: key,
		}, nil

	case ProviderChatGPT:
		if spec.Operation != "responses" {
			return builtRequest{}, ErrInvalidOperation
		}
		if !fixedModelRe.MatchString(spec.Model) {
			return builtRequest{}, ErrInvalidModel
		}
		tok, err := t.Vault.Get("chatgpt:oauth")
		if err != nil {
			return builtRequest{}, err
		}
		payloadCopy["model"] = spec.Model
		payloadCopy["store"] = false
		payloadCopy["stream"] = true
		applyResponsesEffort(payloadCopy, spec.Model, effort)
		body, err := json.Marshal(payloadCopy)
		if err != nil || len(body) > MaxRequestBytes {
			return builtRequest{}, ErrResponseLimit
		}
		return builtRequest{
			URL: ChatGPTResponsesURL,
			Headers: map[string]string{
				"Content-Type":  "application/json",
				"Authorization": "Bearer " + tok,
			},
			Body:   body,
			Secret: tok,
		}, nil

	default:
		return builtRequest{}, ErrInvalidOperation
	}
}

// maxRetriesOverrideKey carries a per-call retry cap on the context so a flow
// with its own retry loop can stop the transport from multiplying attempts.
// It rides on the context instead of mutating Transport.MaxRetries, which is
// shared across flows and would race with concurrent runs.
type maxRetriesOverrideKey struct{}

// WithMaxRetries returns a context that caps transport-level 429/503 retries for
// this call chain at n extra attempts (0 means exactly one wire request per
// call). Call chains without the override keep Transport.MaxRetries behavior.
func WithMaxRetries(ctx context.Context, n int) context.Context {
	if n < 0 {
		n = 0
	}
	return context.WithValue(ctx, maxRetriesOverrideKey{}, n)
}

// One deadline covers pacing, all attempts and body reads. The shared HTTP
// client's timeout remains an independent per-attempt upper bound.
func requestContext(ctx context.Context, timeout time.Duration) (context.Context, context.CancelFunc) {
	if timeout > 0 {
		return context.WithTimeout(ctx, timeout)
	}
	return ctx, func() {}
}

func transportError(ctx context.Context, err error, secrets []string) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if errors.Is(err, context.Canceled) {
		return context.Canceled
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return context.DeadlineExceeded
	}
	return errors.New(RedactSecrets(err.Error(), secrets))
}

// Provider error bodies may echo arbitrary project text, even without a key.
func statusError(status int) error { return fmt.Errorf("%w (%d)", ErrProviderStatus, status) }

// A 404 alone can mean a bad endpoint. Only a structured provider code
// identifies the selected model as unavailable. Never echo the response.
func selectionStatusError(prov ProviderID, status int, body io.Reader) error {
	err := statusError(status)
	if prov != ProviderOpenAI || (status != http.StatusBadRequest && status != http.StatusNotFound) {
		return err
	}
	const maxErrorBytes = 64 * 1024
	var envelope openAIEnvelope
	if json.NewDecoder(io.LimitReader(body, maxErrorBytes)).Decode(&envelope) != nil {
		return err
	}
	return envelope.failure(err)
}

// ExecuteJSON sends a non-streaming request with 429/503 retries and strict secret redaction on any error/response.
func (t *Transport) ExecuteJSON(ctx context.Context, spec RequestSpec) ([]byte, error) {
	ctx, cancel := requestContext(ctx, spec.Timeout)
	defer cancel()
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	built, err := t.build(spec)
	if err != nil {
		return nil, err
	}
	secrets := []string{built.Secret}
	attempts := t.MaxRetries + 1
	if override, ok := ctx.Value(maxRetriesOverrideKey{}).(int); ok {
		attempts = override + 1
	}
	if attempts < 1 {
		attempts = 1
	}

	rateKey := string(spec.Provider) + ":" + ScopeHandle(spec.Endpoint)
	var lastErr error
	for attempt := 0; attempt < attempts; attempt++ {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if t.Limiter != nil {
			if wErr := t.Limiter.Wait(ctx, rateKey); wErr != nil {
				return nil, wErr
			}
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, built.URL, bytes.NewReader(built.Body))
		if err != nil {
			return nil, err
		}
		req.Header.Set("User-Agent", "Nixio/1.0 (Go Native Desktop Transport)")
		for k, v := range built.Headers {
			req.Header.Set(k, v)
		}
		resp, err := t.HTTPClient.Do(req)
		if err != nil {
			return nil, transportError(ctx, err, secrets)
		}
		raw, rErr := io.ReadAll(io.LimitReader(resp.Body, MaxResponseBytes+1))
		_ = resp.Body.Close()
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if rErr != nil {
			return nil, transportError(ctx, rErr, secrets)
		}
		if len(raw) > MaxResponseBytes {
			return nil, ErrResponseLimit
		}
		if resp.StatusCode >= 200 && resp.StatusCode < 300 {
			if built.Secret == "" {
				return raw, nil
			}
			return []byte(RedactSecrets(string(raw), secrets)), nil
		}
		if (resp.StatusCode == 429 || resp.StatusCode == 503) && attempt+1 < attempts {
			delay := t.BaseDelay * time.Duration(1<<attempt)
			if ra := resp.Header.Get("Retry-After"); ra != "" {
				if secs, pErr := strconv.ParseUint(strings.TrimSpace(ra), 10, 64); pErr == nil || errors.Is(pErr, strconv.ErrRange) {
					// Clamp seconds before conversion to avoid duration overflow.
					delay = time.Duration(min(secs, uint64(MaxRetryAfter/time.Second))) * time.Second
				}
			}
			if t.Limiter != nil {
				t.Limiter.ApplyRetryAfter(rateKey, delay)
			}
			timer := time.NewTimer(delay)
			select {
			case <-ctx.Done():
				timer.Stop()
				return nil, ctx.Err()
			case <-timer.C:
				continue
			}
		}
		message := strings.ToLower(string(raw))
		if strings.Contains(message, "context length") || strings.Contains(message, "token limit") {
			return nil, ErrContextOverflow
		}
		lastErr = selectionStatusError(spec.Provider, resp.StatusCode, bytes.NewReader(raw))
		break
	}
	return nil, lastErr
}

// ExecuteStream opens a streaming SSE provider request and delivers redacted SSEEvents incrementally.
func (t *Transport) ExecuteStream(ctx context.Context, spec RequestSpec, onEvent func(SSEEvent) error) error {
	ctx, cancel := requestContext(ctx, spec.Timeout)
	defer cancel()
	if ctx.Err() != nil {
		return ctx.Err()
	}
	built, err := t.build(spec)
	if err != nil {
		return err
	}
	rateKey := string(spec.Provider) + ":" + ScopeHandle(spec.Endpoint)
	if t.Limiter != nil {
		if wErr := t.Limiter.Wait(ctx, rateKey); wErr != nil {
			return wErr
		}
	}
	secrets := []string{built.Secret}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, built.URL, bytes.NewReader(built.Body))
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "Nixio/1.0 (Go Native Desktop Transport)")
	req.Header.Set("Accept", "text/event-stream")
	for k, v := range built.Headers {
		req.Header.Set(k, v)
	}
	resp, err := t.HTTPClient.Do(req)
	if err != nil {
		return transportError(ctx, err, secrets)
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		statusErr := selectionStatusError(spec.Provider, resp.StatusCode, resp.Body)
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return statusErr
	}
	var callbackErr error
	err = ParseSSEStream(ctx, resp.Body, func(ev SSEEvent) error {
		ev.Event = RedactSecrets(ev.Event, secrets)
		ev.Data = RedactSecrets(ev.Data, secrets)
		callbackErr = onEvent(ev)
		return callbackErr
	})
	// Preserve the caller's typed decoder errors; only sanitize wire failures.
	if err == nil || callbackErr != nil || errors.Is(err, ErrResponseLimit) {
		return err
	}
	return transportError(ctx, err, secrets)
}
