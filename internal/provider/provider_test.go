package provider

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestSecurityCanonicalizeSSRFAndMultiEncodingRedaction(t *testing.T) {
	// Public HTTPS allowed
	if _, err := CanonicalizeEndpoint("https://openrouter.ai/api/v1/"); err != nil {
		t.Fatalf("expected valid public HTTPS endpoint: %v", err)
	}
	// Loopback HTTP allowed
	lb, err := CanonicalizeEndpoint("http://localhost:11434/v1")
	if err != nil || !lb.IsLoopback || len(lb.Handle) != 31 {
		t.Fatalf("expected valid loopback endpoint: %+v err=%v", lb, err)
	}
	// Public HTTP rejected
	if _, err := CanonicalizeEndpoint("http://api.example.com/v1"); err != ErrPolicyBlocked {
		t.Fatalf("expected ErrPolicyBlocked for public HTTP, got %v", err)
	}
	// Private IP / Cloud metadata SSRF rejected
	for _, bad := range []string{
		"https://169.254.169.254/latest",
		"https://10.0.0.1/v1",
		"https://192.168.1.1/v1",
		"https://user:pass@openrouter.ai/v1",
		"https://openrouter.ai/v1?key=123",
	} {
		if _, err := CanonicalizeEndpoint(bad); err == nil {
			t.Fatalf("expected rejection for unsafe endpoint %s", bad)
		}
	}

	// Secret redaction covers literal, base64, base64url, and URL-escaped reflections
	secret := "sk-live-Secret+Key/123=="
	payload := strings.Join([]string{
		"lit=" + secret,
		"b64=" + base64.StdEncoding.EncodeToString([]byte(secret)),
		"b64u=" + base64.RawURLEncoding.EncodeToString([]byte(secret)),
		"url=" + url.QueryEscape(secret),
	}, " ")
	redacted := RedactSecrets(payload, []string{secret})
	if strings.Contains(redacted, "sk-live") || strings.Contains(redacted, "Secret") || strings.Count(redacted, RedactedMarker) != 4 {
		t.Fatalf("redaction leaked secret material: %s", redacted)
	}

	// Unavailable OS keyring must refuse to save/get (never silent plaintext fallback)
	unavail := NewMemoryVault(false)
	if err := unavail.Save("gemini", secret); err != ErrKeyringUnavailable {
		t.Fatalf("expected ErrKeyringUnavailable, got %v", err)
	}
}

type chunkedReader struct {
	data []byte
	pos  int
	step int
}

func (c *chunkedReader) Read(p []byte) (int, error) {
	if c.pos >= len(c.data) {
		return 0, io.EOF
	}
	n := c.step
	if n > len(p) {
		n = len(p)
	}
	if c.pos+n > len(c.data) {
		n = len(c.data) - c.pos
	}
	copy(p[:n], c.data[c.pos:c.pos+n])
	c.pos += n
	return n, nil
}

func TestSSEParserFragmentedBytesUTF8AndMockProviderRetry(t *testing.T) {
	// 1-byte fragmented UTF-8 Vietnamese + Japanese SSE frames + keepalive comments + [DONE]
	rawSSE := ": ping\n\nevent: delta\ndata: {\"text\":\"Tiếng Việt \"}\n\ndata: {\"text\":\"日本語\"}\n\ndata: [DONE]\n\n"
	var events []SSEEvent
	err := ParseSSEStream(context.Background(), &chunkedReader{data: []byte(rawSSE), step: 1}, func(ev SSEEvent) error {
		events = append(events, ev)
		return nil
	})
	if err != nil {
		t.Fatalf("ParseSSEStream fragmented failed: %v", err)
	}
	if len(events) != 2 || events[0].Event != "delta" || !strings.Contains(events[0].Data, "Tiếng Việt") || !strings.Contains(events[1].Data, "日本語") {
		t.Fatalf("unexpected parsed SSE events: %+v", events)
	}

	// Offline mock server: first attempt returns 503 with Retry-After: 0, second succeeds + echoes secret which must be redacted!
	var hits atomic.Int32
	secret := "sk-mock-secret-98765"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := hits.Add(1)
		if n == 1 {
			w.Header().Set("Retry-After", "0")
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"error":"busy"}`))
			return
		}
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		if body["reasoning_effort"] != "high" {
			t.Errorf("expected reasoning_effort=high, got %v", body["reasoning_effort"])
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true,"echo":"` + secret + `"}`))
	}))
	defer srv.Close()

	vault := NewMemoryVault(true)
	canon, err := CanonicalizeEndpoint(srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	if err := vault.Save(canon.Scope, secret); err != nil {
		t.Fatal(err)
	}
	tr := NewTransport(vault)
	tr.BaseDelay = 1 * time.Millisecond
	tr.HTTPClient = srv.Client()

	out, err := tr.ExecuteJSON(context.Background(), RequestSpec{
		Provider:  ProviderOpenAI,
		Operation: "chat.completions",
		Model:     "gpt-5-mini",
		Endpoint:  srv.URL,
		Effort:    "high",
		Payload:   map[string]any{"messages": []any{}},
	})
	if err != nil {
		t.Fatalf("ExecuteJSON retry failed: %v", err)
	}
	if hits.Load() != 2 {
		t.Fatalf("expected 2 attempts (1 retry), got %d", hits.Load())
	}
	if strings.Contains(string(out), secret) || !strings.Contains(string(out), RedactedMarker) {
		t.Fatalf("expected echoed secret to be redacted in response: %s", string(out))
	}
}

// Regression P1-A9: reasoning effort params must be emitted strictly per model capability (matching src/reasoning-effort.js)
// and MemoryVault must honestly report VaultModeSessionOnly rather than OS keyring.
func TestReasoningEffortCapabilityMappingAndVaultMode(t *testing.T) {
	vault := NewMemoryVault(true)
	if vault.Mode() != VaultModeSessionOnly || vault.Status("gemini").StorageMode != VaultModeSessionOnly {
		t.Fatalf("MemoryVault must report session-only storage mode, got %s", vault.Mode())
	}
	if NewMemoryVault(false).Mode() != VaultModeUnavailable {
		t.Fatalf("disabled vault must report unavailable")
	}
	_ = vault.Save("gemini", "gem-key-1234")
	_ = vault.Save("anthropic", "ant-key-1234")
	_ = vault.Save("chatgpt:oauth", "cgpt-tok-1234")
	tr := NewTransport(vault)

	// 1. Gemini 2.5 uses thinkingBudget, Gemini 3.1 uses thinkingLevel, Gemini 3 Pro medium->high, Gemini 2.0 omits!
	b25, err := tr.build(RequestSpec{Provider: ProviderGemini, Operation: "generateContent", Model: "gemini-2.5-flash-lite", Effort: "medium", Payload: map[string]any{}})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(b25.Body), `"thinkingBudget":2048`) {
		t.Fatalf("expected thinkingBudget=2048 for gemini-2.5, got %s", string(b25.Body))
	}
	b3Pro, err := tr.build(RequestSpec{Provider: ProviderGemini, Operation: "generateContent", Model: "gemini-3.1-pro", Effort: "medium", Payload: map[string]any{}})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(b3Pro.Body), `"thinkingLevel":"high"`) {
		t.Fatalf("expected thinkingLevel=high for gemini-3.1-pro medium, got %s", string(b3Pro.Body))
	}
	b20, err := tr.build(RequestSpec{Provider: ProviderGemini, Operation: "generateContent", Model: "gemini-2.0-flash", Effort: "high", Payload: map[string]any{}})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(b20.Body), "thinkingConfig") {
		t.Fatalf("unsupported gemini-2.0-flash must omit thinkingConfig, got %s", string(b20.Body))
	}

	// 2. OpenAI-compatible unsupported model (llama3 / gpt-4o / o1-mini) MUST omit reasoning_effort; DeepSeek maps high->max
	for _, unsup := range []string{"llama3.2", "gpt-4o", "o1-mini", "gpt-5-chat-latest"} {
		b, err := tr.build(RequestSpec{Provider: ProviderOpenAI, Operation: "chat.completions", Model: unsup, Endpoint: "http://localhost:11434/v1", Effort: "high", Payload: map[string]any{}})
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(string(b.Body), "reasoning_effort") {
			t.Fatalf("unsupported OpenAI-compat model %s must omit reasoning_effort: %s", unsup, string(b.Body))
		}
	}
	bDS, err := tr.build(RequestSpec{Provider: ProviderOpenAI, Operation: "chat.completions", Model: "deepseek-v4-pro", Endpoint: "http://localhost:11434/v1", Effort: "high", Payload: map[string]any{}})
	if err != nil || !strings.Contains(string(bDS.Body), `"reasoning_effort":"max"`) {
		t.Fatalf("expected deepseek-v4-pro high->max, got %s err=%v", string(bDS.Body), err)
	}

	// 3. Anthropic supported vs unsupported
	bAntOK, err := tr.build(RequestSpec{Provider: ProviderAnthropic, Operation: "messages", Model: "claude-sonnet-4-6", Effort: "low", Payload: map[string]any{}})
	if err != nil || !strings.Contains(string(bAntOK.Body), `"adaptive"`) || !strings.Contains(string(bAntOK.Body), `"effort":"low"`) {
		t.Fatalf("expected adaptive effort for claude-sonnet-4-6, got %s err=%v", string(bAntOK.Body), err)
	}
	bAntNo, err := tr.build(RequestSpec{Provider: ProviderAnthropic, Operation: "messages", Model: "claude-3-5-haiku", Effort: "high", Payload: map[string]any{}})
	if err != nil || strings.Contains(string(bAntNo.Body), "output_config") {
		t.Fatalf("unsupported anthropic model must omit effort, got %s err=%v", string(bAntNo.Body), err)
	}

	// 4. Responses API (gpt-5-pro maps medium->high; gpt-4o omits; OAuth sign-in honestly marked unsupported)
	bResp, err := tr.build(RequestSpec{Provider: ProviderChatGPT, Operation: "responses", Model: "gpt-5-pro", Effort: "low", Payload: map[string]any{}})
	if err != nil || !strings.Contains(string(bResp.Body), `"effort":"high"`) {
		t.Fatalf("expected gpt-5-pro effort high, got %s err=%v", string(bResp.Body), err)
	}
	bRespNo, err := tr.build(RequestSpec{Provider: ProviderChatGPT, Operation: "responses", Model: "gpt-4o", Effort: "high", Payload: map[string]any{}})
	if err != nil || strings.Contains(string(bRespNo.Body), `"reasoning"`) {
		t.Fatalf("unsupported responses model must omit reasoning, got %s err=%v", string(bRespNo.Body), err)
	}
}
