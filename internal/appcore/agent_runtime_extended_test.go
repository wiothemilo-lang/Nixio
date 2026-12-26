package appcore

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/agent/orchestrator"
	"github.com/wiothemilo-lang/Nixio/internal/agent/review"
	"github.com/wiothemilo-lang/Nixio/internal/agent/session"
	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/provider"
)

func TestAppCoreForecastAndLocalProofZeroAPICalls(t *testing.T) {
	ctrl := NewController(Options{UserDataDir: t.TempDir()})
	defer ctrl.Shutdown()

	ch := makeTestChapter(t, "66666666-6666-4666-8666-666666666661", "localqa", "こんにちは")
	if _, err := ctrl.OpenNewProject(ch, true); err != nil {
		t.Fatal(err)
	}
	fc := ctrl.ForecastCrewRun(0, 0)
	if fc.PageCount != 1 || fc.BoxCount != 1 || fc.PricingKnown {
		t.Fatalf("unexpected forecast: %+v", fc)
	}
	proof, cont := ctrl.RunLocalProofAndContinuity()
	// Text matches Source ("こんにちは") -> deterministic untranslated finding with 0 API calls!
	foundUntranslated := false
	for _, f := range proof {
		if f.Kind == "untranslated" {
			foundUntranslated = true
			break
		}
	}
	if !foundUntranslated {
		t.Fatalf("expected untranslated deterministic proof finding, got proof=%+v cont=%+v", proof, cont)
	}
}

func TestAppCoreRestoreCheckpointToReviewSameProjectSuccessAndNoOp(t *testing.T) {
	ctrl := NewController(Options{UserDataDir: t.TempDir()})
	defer ctrl.Shutdown()

	projID := "66666666-6666-4666-8666-666666666662"
	if _, err := ctrl.OpenNewProject(makeTestChapter(t, projID, "restore", "Old Line"), true); err != nil {
		t.Fatal(err)
	}
	// Empty patch checkpoint -> ErrNoOp
	_ = ctrl.Journal.SaveCheckpoint(session.RunCheckpoint{
		RunID:     "run-empty-cp",
		ProjectID: projID,
		State:     "interrupted",
	})
	if _, err := ctrl.RestoreCheckpointToReview("run-empty-cp"); !errors.Is(err, document.ErrNoOp) {
		t.Fatalf("expected ErrNoOp for checkpoint without pending patchset, got %v", err)
	}

	// Valid patch checkpoint -> restores into ReviewQueue & applies!
	snap := ctrl.Engine.Snapshot()
	draft := document.CloneProjectEditable(snap.Project)
	draft.Pages[0].Boxes[0].Text = "Restored Line"
	ps := review.BuildPatchSet(snap.Project, draft, snap.State.Revision, review.Provenance{RunID: "run-good-cp"})
	_ = ctrl.Journal.SaveCheckpoint(session.RunCheckpoint{
		RunID:           "run-good-cp",
		ProjectID:       projID,
		BaseRevision:    snap.State.Revision,
		State:           "interrupted",
		PendingPatchSet: &ps,
	})
	ctrl.RefreshRecoverableRuns()
	if len(ctrl.RecoverableRuns()) < 2 {
		t.Fatalf("expected RefreshRecoverableRuns to populate cache")
	}
	b, err := ctrl.RestoreCheckpointToReview("run-good-cp")
	if err != nil || b == nil {
		t.Fatalf("RestoreCheckpointToReview failed: %v", err)
	}
	res, err := ctrl.ApplyReviewBatch(b.BatchID)
	if err != nil || res.Applied != 1 {
		t.Fatalf("expected restored batch apply 1 op, got res=%+v err=%v", res, err)
	}
	if got := ctrl.Engine.Snapshot().Project.Pages[0].Boxes[0].Text; got != "Restored Line" {
		t.Fatalf("expected Restored Line, got %q", got)
	}
}

func TestAppCoreStartTranslationDuelSurfacesConflictGroup(t *testing.T) {
	vault := provider.NewMemoryVault(true)
	_ = vault.Save(string(provider.ProviderOpenAI), "sk-duel-secret")
	ctrl := NewController(Options{UserDataDir: t.TempDir(), Vault: vault})
	defer ctrl.Shutdown()

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		_ = json.NewDecoder(r.Body).Decode(&body)
		model, _ := body["model"].(string)
		msgs, _ := body["messages"].([]any)
		w.Header().Set("Content-Type", "application/json")
		if len(msgs) <= 2 {
			txt := "Bản dịch A tự nhiên"
			if strings.Contains(model, "model-b") {
				txt = "Bản dịch B trang trọng"
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"choices": []any{map[string]any{
					"finish_reason": "tool_calls",
					"message": map[string]any{
						"role": "assistant",
						"tool_calls": []any{map[string]any{
							"id":   "tc-" + model,
							"type": "function",
							"function": map[string]any{
								"name":      "update_box",
								"arguments": `{"boxId":"` + testBoxID + `","text":"` + txt + `"}`,
							},
						}},
					},
				}},
			})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"choices": []any{map[string]any{
				"finish_reason": "stop",
				"message":       map[string]any{"role": "assistant", "content": "Done " + model},
			}},
		})
	}))
	defer srv.Close()

	if _, err := ctrl.OpenNewProject(makeTestChapter(t, "66666666-6666-4666-8666-666666666663", "duel", "こんにちは"), true); err != nil {
		t.Fatal(err)
	}
	cfg := ctrl.AIConfig()
	cfg.Provider = provider.ProviderOpenAI
	cfg.Endpoint = srv.URL + "/v1"
	ctrl.SetAIConfig(cfg)

	runID, err := ctrl.StartTranslationDuelAsync(context.Background(), 0, provider.ProviderOpenAI, "model-a", provider.ProviderOpenAI, "model-b")
	if err != nil {
		t.Fatalf("StartTranslationDuelAsync failed: %v", err)
	}
	snap, err := ctrl.Supervisor.WaitRun(context.Background(), runID)
	if err != nil {
		t.Fatal(err)
	}
	ctrl.runWatchWG.Wait()

	if len(snap.AggregatedPatch.Conflicts) != 1 {
		t.Fatalf("expected 1 ConflictGroup from differing Translation Duel variants, got %d", len(snap.AggregatedPatch.Conflicts))
	}
	batches := ctrl.PendingReviewBatches()
	if len(batches) != 1 || len(batches[0].PatchSet.Conflicts) != 1 {
		t.Fatalf("expected 1 queued review batch carrying the duel conflict group")
	}
}

func TestAppCoreRapidSwitchProjectsCancelsInFlightRunsCleanly(t *testing.T) {
	vault := provider.NewMemoryVault(true)
	_ = vault.Save(string(provider.ProviderOpenAI), "sk-rapid-switch")
	ctrl := NewController(Options{UserDataDir: t.TempDir(), Vault: vault})
	defer ctrl.Shutdown()

	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case <-r.Context().Done():
		case <-release:
		}
	}))
	defer func() {
		close(release)
		srv.Close()
	}()

	for i := 0; i < 4; i++ {
		id := "77777777-7777-4777-8777-77777777777" + string(rune('1'+i))
		if _, err := ctrl.OpenNewProject(makeTestChapter(t, id, "rapid", "Line"), true); err != nil {
			t.Fatal(err)
		}
		cfg := ctrl.AIConfig()
		cfg.Provider = provider.ProviderOpenAI
		cfg.Model = "rapid-model"
		cfg.Endpoint = srv.URL + "/v1"
		ctrl.SetAIConfig(cfg)

		runID, err := ctrl.SendAIMessageAsync(context.Background(), "Translate", testBoxID)
		if err != nil {
			t.Fatalf("iteration %d SendAIMessageAsync failed: %v", i, err)
		}
		if i == 3 {
			// Final switch to CloseDocument cancels cleanly
			if _, err := ctrl.CloseDocument(true); err != nil {
				t.Fatal(err)
			}
			finalSnap, _ := ctrl.Supervisor.WaitRun(context.Background(), runID)
			if finalSnap.State != orchestrator.RunCanceled && finalSnap.State != orchestrator.RunStale {
				t.Fatalf("expected canceled/stale on CloseDocument, got %s", finalSnap.State)
			}
		}
	}
}
