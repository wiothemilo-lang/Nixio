package appcore

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/wiothemilo-lang/Nixio/internal/agent"
	"github.com/wiothemilo-lang/Nixio/internal/agent/orchestrator"
	"github.com/wiothemilo-lang/Nixio/internal/agent/review"
	"github.com/wiothemilo-lang/Nixio/internal/agent/session"
	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/provider"
)

const testBoxID = "22222222-2222-4222-8222-000000000001"

func makeTestChapter(t *testing.T, id, title, boxText string) domain.Project {
	t.Helper()
	p := makeProjectFixture(t, boxText)
	p.ProjectID = id
	p.Settings["source-language"] = "ja"
	p.Settings["target-language"] = "vi"
	p.Pages[0].Name = title + "-01.png"
	p.Pages[0].Boxes[0].ID = testBoxID
	p.Pages[0].Boxes[0].ExchangeID = testBoxID
	p.Pages[0].Boxes[0].Script = &domain.ScriptFields{Source: "こんにちは", Speaker: "Hero"}
	return p
}

func TestAppCoreH07NilProjectGuardAndAsyncNonBlockingStop(t *testing.T) {
	dir := t.TempDir()
	vault := provider.NewMemoryVault(true)
	_ = vault.Save(string(provider.ProviderOpenAI), "sk-test-secret-h07")

	ctrl := NewController(Options{UserDataDir: dir, Vault: vault})
	defer ctrl.Shutdown()

	// H07: Sending without an open project MUST return ErrProjectRequired and NEVER panic.
	if _, err := ctrl.SendAIMessage(context.Background(), "Translate page 1", ""); !errors.Is(err, agent.ErrProjectRequired) {
		t.Fatalf("expected ErrProjectRequired on sync nil-project send, got %v", err)
	}
	if _, err := ctrl.SendAIMessageAsync(context.Background(), "Translate page 1", ""); !errors.Is(err, agent.ErrProjectRequired) {
		t.Fatalf("expected ErrProjectRequired on async nil-project send, got %v", err)
	}

	// Open project and hit a slow delayed httptest provider to prove SendAIMessageAsync is non-blocking & Stop cancels cleanly.
	started := make(chan struct{}, 1)
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case started <- struct{}{}:
		default:
		}
		select {
		case <-r.Context().Done():
			return
		case <-release:
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"choices": []any{map[string]any{
				"finish_reason": "stop",
				"message":       map[string]any{"role": "assistant", "content": "Done late"},
			}},
		})
	}))
	defer func() {
		close(release)
		srv.Close()
	}()

	if _, err := ctrl.OpenNewProject(makeTestChapter(t, "11111111-1111-4111-8111-111111111111", "ch1", "Hello"), true); err != nil {
		t.Fatal(err)
	}
	cfg := ctrl.AIConfig()
	cfg.Provider = provider.ProviderOpenAI
	cfg.Model = "local-test-model"
	cfg.Endpoint = srv.URL + "/v1"
	ctrl.SetAIConfig(cfg)

	t0 := time.Now()
	runID, err := ctrl.SendAIMessageAsync(context.Background(), "Slow request", "22222222-2222-4222-8222-000000000001")
	elapsed := time.Since(t0)
	if err != nil {
		t.Fatalf("SendAIMessageAsync failed: %v", err)
	}
	if elapsed > 200*time.Millisecond {
		t.Fatalf("H07 violation: SendAIMessageAsync blocked caller for %v", elapsed)
	}

	// Duplicate submit while active must be rejected cleanly.
	if _, err := ctrl.SendAIMessageAsync(context.Background(), "Duplicate submit", "22222222-2222-4222-8222-000000000001"); err == nil {
		t.Fatalf("expected duplicate concurrent submit rejection")
	}

	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatalf("provider never received async request")
	}

	if err := ctrl.StopActiveRun(); err != nil {
		t.Fatalf("StopActiveRun failed: %v", err)
	}
	finalSnap, err := ctrl.Supervisor.WaitRun(context.Background(), runID)
	if err != nil {
		t.Fatalf("WaitRun failed: %v", err)
	}
	if finalSnap.State != orchestrator.RunCanceled {
		t.Fatalf("expected RunCanceled after StopActiveRun, got %s", finalSnap.State)
	}
}

func TestAppCoreH02ProjectSwitchPreventsStalePublication(t *testing.T) {
	dir := t.TempDir()
	vault := provider.NewMemoryVault(true)
	_ = vault.Save(string(provider.ProviderOpenAI), "sk-test-secret-h02")

	ctrl := NewController(Options{UserDataDir: dir, Vault: vault})
	defer ctrl.Shutdown()

	inFlight := make(chan struct{}, 1)
	allowReply := make(chan struct{})
	var step atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if step.Add(1) == 1 {
			select {
			case inFlight <- struct{}{}:
			default:
			}
			select {
			case <-r.Context().Done():
				return
			case <-allowReply:
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"choices": []any{map[string]any{
					"finish_reason": "tool_calls",
					"message": map[string]any{
						"role": "assistant",
						"tool_calls": []any{map[string]any{
							"id":   "tc-stale-1",
							"type": "function",
							"function": map[string]any{
								"name":      "update_box",
								"arguments": `{"boxId":"22222222-2222-4222-8222-000000000001","text":"STALE FROM PROJECT A"}`,
							},
						}},
					},
				}},
			})
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"choices": []any{map[string]any{
				"finish_reason": "stop",
				"message":       map[string]any{"role": "assistant", "content": "Finished A"},
			}},
		})
	}))
	defer srv.Close()

	if _, err := ctrl.OpenNewProject(makeTestChapter(t, "22222222-2222-4222-8222-222222222221", "projA", "Original A"), true); err != nil {
		t.Fatal(err)
	}
	cfg := ctrl.AIConfig()
	cfg.Provider = provider.ProviderOpenAI
	cfg.Model = "local-test"
	cfg.Endpoint = srv.URL + "/v1"
	ctrl.SetAIConfig(cfg)

	runID, err := ctrl.SendAIMessageAsync(context.Background(), "Translate A", "22222222-2222-4222-8222-000000000001")
	if err != nil {
		t.Fatal(err)
	}
	<-inFlight

	// Switch to Project B while Project A's request is in flight!
	if _, err := ctrl.OpenNewProject(makeTestChapter(t, "22222222-2222-4222-8222-222222222222", "projB", "Original B"), true); err != nil {
		t.Fatal(err)
	}
	close(allowReply)
	_, _ = ctrl.Supervisor.WaitRun(context.Background(), runID)
	ctrl.runWatchWG.Wait()

	if batches := ctrl.PendingReviewBatches(); len(batches) != 0 {
		t.Fatalf("H02 violation: stale batch leaked into Project B: %+v", batches)
	}
	if got := ctrl.Engine.Snapshot().Project.Pages[0].Boxes[0].Text; got != "Original B" {
		t.Fatalf("H02 violation: Project B text mutated to %q", got)
	}
}

func TestAppCoreH10QueuedReviewBatchesNoOverwriteAndNoOpZeroUndo(t *testing.T) {
	dir := t.TempDir()
	ctrl := NewController(Options{UserDataDir: dir})
	defer ctrl.Shutdown()

	if _, err := ctrl.OpenNewProject(makeTestChapter(t, "33333333-3333-4333-8333-333333333333", "chH10", "Xin chào"), true); err != nil {
		t.Fatal(err)
	}
	cfg := ctrl.AIConfig()
	cfg.DemoMode = true
	ctrl.SetAIConfig(cfg)

	if _, err := ctrl.SendAIMessage(context.Background(), "First draft", "22222222-2222-4222-8222-000000000001"); err != nil {
		t.Fatal(err)
	}
	if _, err := ctrl.SendAIMessage(context.Background(), "Second draft", "22222222-2222-4222-8222-000000000001"); err != nil {
		t.Fatal(err)
	}
	batches := ctrl.PendingReviewBatches()
	if len(batches) != 2 {
		t.Fatalf("H10 violation: expected 2 queued batches without overwrite, got %d", len(batches))
	}

	// Reject all ops in batch 0 -> ApplyReviewBatch must return ErrNoOp with ZERO Undo history created!
	b0 := batches[0]
	ctrl.SetReviewScopeAccepted(b0.BatchID, "", false)
	if _, err := ctrl.ApplyReviewBatch(b0.BatchID); !errors.Is(err, document.ErrNoOp) {
		t.Fatalf("expected ErrNoOp when all ops rejected, got %v", err)
	}
	if ctrl.Engine.Snapshot().CanUndo {
		t.Fatalf("no-op apply must not create an Undo history entry")
	}

	// Re-accept batch 0 -> applies as 1 Undo step and leaves batch 1 queued!
	ctrl.SetReviewScopeAccepted(b0.BatchID, "", true)
	res, err := ctrl.ApplyReviewBatch(b0.BatchID)
	if err != nil || res.Applied != 1 {
		t.Fatalf("expected 1 op applied, got res=%+v err=%v", res, err)
	}
	if len(ctrl.PendingReviewBatches()) != 1 {
		t.Fatalf("expected second queued batch to remain pending, got %d", len(ctrl.PendingReviewBatches()))
	}
	if !strings.Contains(ctrl.Engine.Snapshot().Project.Pages[0].Boxes[0].Text, "bản nháp mô phỏng") {
		t.Fatalf("expected updated box text after apply")
	}
	if _, ok := ctrl.Engine.Undo(); !ok {
		t.Fatalf("expected Undo to succeed after applying batch")
	}
	if got := ctrl.Engine.Snapshot().Project.Pages[0].Boxes[0].Text; got != "Xin chào" {
		t.Fatalf("expected 1 Undo to restore original text, got %q", got)
	}
}

func TestAppCoreMultiAgentCrewAndC12CheckpointRecovery(t *testing.T) {
	dir := t.TempDir()
	vault := provider.NewMemoryVault(true)
	secret := "sk-super-secret-c12-never-leak"
	_ = vault.Save(string(provider.ProviderOpenAI), secret)

	ctrl := NewController(Options{UserDataDir: dir, Vault: vault})
	defer ctrl.Shutdown()

	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if calls.Add(1) == 1 {
			_ = json.NewEncoder(w).Encode(map[string]any{
				"usage": map[string]any{"prompt_tokens": 50, "completion_tokens": 20},
				"choices": []any{map[string]any{
					"finish_reason": "tool_calls",
					"message": map[string]any{
						"role": "assistant",
						"tool_calls": []any{map[string]any{
							"id":   "tc-crew-1",
							"type": "function",
							"function": map[string]any{
								"name":      "update_box",
								"arguments": `{"boxId":"22222222-2222-4222-8222-000000000001","text":"Chào cậu!"}`,
							},
						}},
					},
				}},
			})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"usage": map[string]any{"prompt_tokens": 30, "completion_tokens": 12},
			"choices": []any{map[string]any{
				"finish_reason": "stop",
				"message":       map[string]any{"role": "assistant", "content": "Đã dịch trang 1."},
			}},
		})
	}))
	defer srv.Close()

	projID := "44444444-4444-4444-8444-444444444444"
	if _, err := ctrl.OpenNewProject(makeTestChapter(t, projID, "chCrew", "こんにちは"), true); err != nil {
		t.Fatal(err)
	}
	cfg := ctrl.AIConfig()
	cfg.Provider = provider.ProviderOpenAI
	cfg.Model = "crew-test-model"
	cfg.Endpoint = srv.URL + "/v1"
	ctrl.SetAIConfig(cfg)

	runID, err := ctrl.StartCrewAsync(context.Background(), orchestrator.PresetTranslate, nil)
	if err != nil {
		t.Fatalf("StartCrewAsync failed: %v", err)
	}
	snap, err := ctrl.Supervisor.WaitRun(context.Background(), runID)
	if err != nil {
		t.Fatalf("WaitRun failed: %v", err)
	}
	ctrl.runWatchWG.Wait()

	if snap.State != orchestrator.RunAwaitingReview && snap.State != orchestrator.RunCompleted {
		t.Fatalf("expected completed/awaiting_review crew state, got %s (reason=%s)", snap.State, snap.StopReason)
	}
	if len(ctrl.PendingReviewBatches()) != 1 {
		t.Fatalf("expected 1 aggregated review batch from Crew, got %d", len(ctrl.PendingReviewBatches()))
	}

	// Verify C12 redacted diagnostic export leaks neither API key nor dialogue text.
	diag, err := ctrl.ExportRunDiagnostic(runID)
	if err != nil {
		t.Fatalf("ExportRunDiagnostic failed: %v", err)
	}
	if strings.Contains(string(diag), secret) || strings.Contains(string(diag), "Chào cậu!") {
		t.Fatalf("redacted diagnostic leaked secret or dialogue text: %s", string(diag))
	}

	// Verify C12 RestoreCheckpointToReview enforces project ownership.
	foreignCP := session.RunCheckpoint{
		RunID:     "run-foreign-999",
		ProjectID: "55555555-5555-4555-8555-555555555555",
		State:     "interrupted",
		PendingPatchSet: &review.PatchSet{
			ProjectID: "55555555-5555-4555-8555-555555555555",
			Ops:       []review.PatchOp{{OpID: "op-1", Kind: review.OpUpdateBox, EntityID: "22222222-2222-4222-8222-000000000001", Field: "text", Accepted: true}},
		},
	}
	if err := ctrl.Journal.SaveCheckpoint(foreignCP); err != nil {
		t.Fatal(err)
	}
	if _, err := ctrl.RestoreCheckpointToReview("run-foreign-999"); !errors.Is(err, review.ErrForeignProject) {
		t.Fatalf("expected ErrForeignProject restoring foreign checkpoint, got %v", err)
	}
}
