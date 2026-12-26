package provider

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestProviderRateLimiterHonorsRetryAfterAndContextCancel(t *testing.T) {
	rl := NewRateLimiter(5 * time.Millisecond)
	key := "openai:local"
	if err := rl.Wait(context.Background(), key); err != nil {
		t.Fatal(err)
	}
	rl.ApplyRetryAfter(key, 60*time.Millisecond)

	// Canceled context must abort Wait promptly instead of sleeping through Retry-After!
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Millisecond)
	defer cancel()
	t0 := time.Now()
	if err := rl.Wait(ctx, key); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected context.DeadlineExceeded during Retry-After wait, got %v", err)
	}
	if time.Since(t0) > 55*time.Millisecond {
		t.Fatalf("Wait did not respect context cancellation promptly")
	}
}

func TestProviderTokenLedgerConcurrentReserveReconcileNeverExceedsCap(t *testing.T) {
	ledger := NewTokenLedger(0, 0)
	ledger.SetLimits(500, 10)

	var wg sync.WaitGroup
	var granted atomic.Int32
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			res, err := ledger.Reserve(100)
			if err != nil {
				return
			}
			granted.Add(1)
			ledger.Reconcile(&res, UsageMetrics{PromptTokens: 60, OutputTokens: 40, TotalTokens: 100})
		}()
	}
	wg.Wait()

	snap := ledger.Snapshot()
	if granted.Load() > 5 {
		t.Fatalf("concurrent reservations exceeded 500-token cap: granted=%d", granted.Load())
	}
	if snap.PromptTokens+snap.OutputTokens > 500 {
		t.Fatalf("ledger recorded tokens above cap: %+v", snap)
	}
}

func TestProviderResolveModelCapabilitiesKnownAndUnknownModels(t *testing.T) {
	g3 := ResolveModelCapabilities(ProviderGemini, "gemini-3.1-flash-lite")
	if !g3.SupportsTools || !g3.SupportsEffort {
		t.Fatalf("expected gemini-3.1-flash-lite tool+effort support, got %+v", g3)
	}
	unk := ResolveModelCapabilities(ProviderOpenAI, "totally-custom-local-gguf-7b")
	if unk.SupportsEffort {
		t.Fatalf("unknown custom model must not guess SupportsEffort=true: %+v", unk)
	}
	ant := ResolveModelCapabilities(ProviderAnthropic, "claude-sonnet-4-6")
	if !ant.SupportsTools || !ant.SupportsEffort {
		t.Fatalf("expected claude-sonnet-4-6 tool+effort support, got %+v", ant)
	}
}
