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
		Model:     "fixture-model",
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
