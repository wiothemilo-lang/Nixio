package provider

import (
	"context"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"
	"testing/iotest"
	"time"
)

// Generate a finite, newline-free frame without allocating the entire input.
type frameReader struct{ read int }

func (r *frameReader) Read(p []byte) (int, error) {
	n := min(len(p), MaxResponseBytes+65536-r.read)
	if n == 0 {
		return 0, io.EOF
	}
	for i := range p[:n] {
		p[i] = 'a'
	}
	r.read += n
	return n, nil
}

func TestSSEStopsReadingOversizedLineAtFirstExcessByte(t *testing.T) {
	r := &frameReader{}
	err := ParseSSEStream(t.Context(), r, func(SSEEvent) error { t.Fatal("oversize event delivered"); return nil })
	if !errors.Is(err, ErrResponseLimit) || r.read != MaxResponseBytes+1 {
		t.Fatalf("read %d bytes, want %d: %v", r.read, MaxResponseBytes+1, err)
	}
}

type trackedResponseBody struct {
	io.Reader
	closed int
}

func (b *trackedResponseBody) Close() error { b.closed++; return nil }

func TestTransportRequestDeadlineAndCancellationCoverBothPaths(t *testing.T) {
	for _, stream := range []bool{false, true} {
		name := "json"
		if stream {
			name = "stream"
		}
		t.Run(name, func(t *testing.T) {
			spec := retryTestSpec()
			spec.Timeout = time.Second
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			calls := 0
			tr := newRetryTestTransport(stepRoundTrip(func(r *http.Request) (*http.Response, error) {
				calls++
				defer r.Body.Close()
				if d, ok := r.Context().Deadline(); !ok || time.Until(d) > spec.Timeout {
					t.Error("missing per-request deadline")
				}
				cancel()
				return nil, r.Context().Err()
			}))
			for range 2 {
				if _, err := tr.ExecuteStep(ctx, spec, stream, nil); !errors.Is(err, context.Canceled) {
					t.Errorf("lost cancellation: %v", err)
				}
			}
			if calls != 1 {
				t.Errorf("canceled request reached wire, calls=%d", calls)
			}
		})
	}
}

func TestTransportClosesEveryBodyAndDoesNotReturnEchoedPrompt(t *testing.T) {
	const prompt = "private-dialogue-fixture"
	for _, tc := range []struct {
		name     string
		stream   bool
		status   int
		attempts int
	}{
		{"json-401", false, 401, 1}, {"json-429", false, 429, 3}, {"json-503", false, 503, 3}, {"stream-401", true, 401, 1}, {"stream-429", true, 429, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var bodies []*trackedResponseBody
			tr := newRetryTestTransport(stepRoundTrip(func(req *http.Request) (*http.Response, error) {
				defer req.Body.Close()
				if len(bodies) > 0 && bodies[len(bodies)-1].closed != 1 {
					t.Fatal("previous body still open during retry")
				}
				b := &trackedResponseBody{Reader: strings.NewReader(`{"error":"` + prompt + `"}`)}
				bodies = append(bodies, b)
				return &http.Response{StatusCode: tc.status, Header: http.Header{"Retry-After": {"0"}}, Body: b}, nil
			}))
			spec := retryTestSpec()
			spec.Payload["messages"] = []map[string]any{{"role": "user", "content": prompt}}
			reply, err := tr.ExecuteStep(t.Context(), spec, tc.stream, nil)
			if !errors.Is(err, ErrProviderStatus) || strings.Contains(err.Error(), prompt) || len(reply.ToolCalls) > 0 {
				t.Errorf("unexpected status or echoed request in error: %v", err)
			}
			if len(bodies) != tc.attempts {
				t.Fatalf("attempts=%d, want %d", len(bodies), tc.attempts)
			}
			for _, b := range bodies {
				if b.closed != 1 {
					t.Errorf("close count %d", b.closed)
				}
			}
		})
	}
}

func TestTransportStreamRedactsEventNameAndReaderFailure(t *testing.T) {
	const secret = "session-only-fixture"
	spec := retryTestSpec()
	endpoint, err := CanonicalizeEndpoint(spec.Endpoint)
	if err != nil {
		t.Fatal(err)
	}
	b := &trackedResponseBody{Reader: io.MultiReader(strings.NewReader("event: "+secret+"\ndata: "+secret+"\n\n"), iotest.ErrReader(errors.New("read interrupted: "+secret)))}
	tr := newRetryTestTransport(stepRoundTrip(func(req *http.Request) (*http.Response, error) {
		defer req.Body.Close()
		return &http.Response{StatusCode: 200, Body: b}, nil
	}))
	if err := tr.Vault.Save(endpoint.Scope, secret); err != nil {
		t.Fatal(err)
	}
	events := 0
	err = tr.ExecuteStream(t.Context(), spec, func(ev SSEEvent) error {
		events++
		if strings.Contains(ev.Event, secret) || strings.Contains(ev.Data, secret) {
			t.Error("event contains a reflected key")
		}
		return nil
	})
	if events != 1 || b.closed != 1 || err == nil || strings.Contains(err.Error(), secret) {
		t.Fatal("stream cut must close once and return a sanitized error")
	}
}

func TestTransportMissingKeyFailsBeforeNetwork(t *testing.T) {
	tr := newRetryTestTransport(stepRoundTrip(func(*http.Request) (*http.Response, error) { t.Fatal("unexpected provider request"); return nil, nil }))
	for _, spec := range []RequestSpec{
		{Provider: ProviderGemini, Operation: "generateContent", Model: "gemini-2.5-flash"},
		{Provider: ProviderAnthropic, Operation: "messages", Model: "claude-sonnet-4-6"},
		{Provider: ProviderOpenAI, Operation: "chat.completions", Endpoint: "https://example.org/v1", Model: "custom-model"},
	} {
		if _, err := tr.ExecuteJSON(t.Context(), spec); !errors.Is(err, ErrCredentialMissing) {
			t.Fatalf("missing key for %s: %v", spec.Provider, err)
		}
	}
}

func TestTransportReusedGeminiPayloadKeepsCallerConfiguration(t *testing.T) {
	tr := NewTransport(NewMemoryVault(true))
	if err := tr.Vault.Save("gemini", "session-only-fixture"); err != nil {
		t.Fatal(err)
	}
	gc := map[string]any{"temperature": 0.1}
	spec := RequestSpec{Provider: ProviderGemini, Operation: "generateContent", Model: "gemini-2.5-flash", Effort: "high", Payload: map[string]any{"generationConfig": gc}}
	first, err := tr.build(spec)
	if err != nil {
		t.Fatal(err)
	}
	spec.Effort = ""
	second, err := tr.build(spec)
	if err != nil {
		t.Fatal(err)
	}
	if len(gc) != 1 || !strings.Contains(string(first.Body), "thinkingBudget") || strings.Contains(string(second.Body), "thinkingBudget") {
		t.Fatal("per-request effort leaked through shared generationConfig")
	}
}

func TestTransportGuardedClientBoundsIdleConnections(t *testing.T) {
	tr := NewTransport(NewMemoryVault(true))
	rt := tr.HTTPClient.Transport.(*http.Transport)
	if rt.MaxIdleConns <= 0 || rt.IdleConnTimeout <= 0 || rt.DisableKeepAlives {
		t.Fatal("expected bounded reusable idle connections")
	}
}

func TestTransportRetryAfterOverflowCannotBypassBackoff(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	calls := 0
	tr := newRetryTestTransport(stepRoundTrip(func(req *http.Request) (*http.Response, error) {
		defer req.Body.Close()
		calls++
		return &http.Response{StatusCode: 429, Header: http.Header{"Retry-After": {"10000000000"}}, Body: io.NopCloser(strings.NewReader("busy"))}, nil
	}))
	now := time.Unix(1, 0)
	tr.Limiter.nowFn = func() time.Time {
		if calls > 0 {
			cancel()
		}
		return now
	}
	spec := retryTestSpec()
	_, err := tr.ExecuteJSON(ctx, spec)
	key := string(spec.Provider) + ":" + ScopeHandle(spec.Endpoint)
	if !errors.Is(err, context.Canceled) || calls != 1 || !tr.Limiter.nextAllowed[key].Equal(now.Add(MaxRetryAfter)) {
		t.Fatalf("retry window not capped before conversion: %v calls=%d %v", tr.Limiter.nextAllowed, calls, err)
	}
}

func TestTransportCanceledBodyReadCannotDeliverResult(t *testing.T) {
	for _, stream := range []bool{false, true} {
		ctx, cancel := context.WithCancel(t.Context())
		b := &trackedResponseBody{Reader: iotest.ErrReader(context.Canceled)}
		tr := newRetryTestTransport(stepRoundTrip(func(req *http.Request) (*http.Response, error) {
			defer req.Body.Close()
			cancel()
			return &http.Response{StatusCode: 200, Body: b}, nil
		}))
		if _, err := tr.ExecuteStep(ctx, retryTestSpec(), stream, nil); !errors.Is(err, context.Canceled) || b.closed != 1 {
			t.Errorf("stream=%v closed=%d: %v", stream, b.closed, err)
		}
		cancel()
	}
}

func TestTransportStreamCallbackErrorAndSyntaxRemainTyped(t *testing.T) {
	sentinel := errors.New("stop consuming")
	b := &trackedResponseBody{Reader: strings.NewReader("data: first\n\ndata: second\n\n")}
	tr := newRetryTestTransport(stepRoundTrip(func(req *http.Request) (*http.Response, error) {
		defer req.Body.Close()
		return &http.Response{StatusCode: 200, Body: b}, nil
	}))
	count := 0
	err := tr.ExecuteStream(t.Context(), retryTestSpec(), func(SSEEvent) error { count++; return sentinel })
	if !errors.Is(err, sentinel) || b.closed != 1 || count != 1 {
		t.Fatalf("callback stop: %v closed=%d events=%d", err, b.closed, count)
	}
}

func TestTransportUsageEstimateDoesNotBecomeReportedUsage(t *testing.T) {
	ledger := NewTokenLedger(1, 2)
	estimate := retryTestSpec().EstimatedPromptTokens()
	reservation, err := ledger.Reserve(estimate)
	if err != nil || estimate <= 0 {
		t.Fatalf("reserve: %v", err)
	}
	ledger.Reconcile(&reservation, UsageMetrics{})
	s := ledger.Snapshot()
	if s.UnknownUsageCalls != 1 || s.Calls != 1 || s.PromptTokens != 0 || s.OutputTokens != 0 || s.EstimatedCostUSD != 0 || s.ReservedTokens != 0 {
		t.Fatalf("unknown usage: %+v", s)
	}
}

type readOnlyFixtureBackend struct {
	*fakeKeyringBackend
	offline bool
}

func (b *readOnlyFixtureBackend) Set(context.Context, string, string) error {
	return errors.New("read-only test store")
}
func (b *readOnlyFixtureBackend) Get(ctx context.Context, account string) (string, error) {
	if b.offline {
		return "", ErrKeyringUnavailable
	}
	return b.fakeKeyringBackend.Get(ctx, account)
}

func TestVaultStatusDistinguishesAnUnavailableProbeFromAnAbsentKey(t *testing.T) {
	bk := &readOnlyFixtureBackend{fakeKeyringBackend: &fakeKeyringBackend{store: map[string]string{}}, offline: true}
	vault, err := NewOSKeyringVaultWithBackend(bk)
	if err != nil {
		t.Fatal(err)
	}
	if status := vault.Status("isolated-fixture"); status.Available || status.HasSecret || status.StorageMode != VaultModeOSKeyring {
		t.Fatal("temporary probe failure looked like a confirmed empty keyring")
	}
	bk.offline = false
	if status := vault.Status("isolated-fixture"); !status.Available || status.HasSecret {
		t.Fatal("keyring did not recover or claimed to contain a missing key")
	}
}

func TestTransportTransientVaultFailureDoesNotCacheMissingOrChangeModel(t *testing.T) {
	spec := retryTestSpec()
	spec.Endpoint = "https://example.org/v1"
	spec.Model = "custom/vendor-model:42"
	ep, err := CanonicalizeEndpoint(spec.Endpoint)
	if err != nil {
		t.Fatal(err)
	}
	bk := &readOnlyFixtureBackend{fakeKeyringBackend: &fakeKeyringBackend{store: map[string]string{ScopeHandle(ep.Scope): "fixture-existing"}}, offline: true}
	vault, err := NewOSKeyringVaultWithBackend(bk)
	if err != nil {
		t.Fatal(err)
	}
	tr := NewTransport(vault)
	tr.HTTPClient.Transport = stepRoundTrip(func(*http.Request) (*http.Response, error) {
		t.Fatal("unavailable vault reached network")
		return nil, nil
	})
	if vault.Status(ep.Scope).HasSecret {
		t.Fatal("unavailable key reported present")
	}
	if _, err := tr.ExecuteJSON(t.Context(), spec); !errors.Is(err, ErrKeyringUnavailable) {
		t.Fatalf("vault failure: %v", err)
	}
	bk.offline = false
	if !vault.Status(ep.Scope).HasSecret {
		t.Error("transient lookup failure cached as a missing key")
	}
	if err := vault.Save(ep.Scope, "fixture-replacement"); !errors.Is(err, ErrKeyringUnavailable) || vault.Mode() != VaultModeOSKeyring {
		t.Fatal("failed save changed storage mode or reported success")
	}
	built, err := tr.build(spec)
	if err != nil || built.Secret != "fixture-existing" || !strings.Contains(string(built.Body), `"model":"custom/vendor-model:42"`) {
		t.Fatal("existing credential or custom model changed")
	}
}
