package orchestrator

import (
	"net/http"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/agent/policy"
	"github.com/wiothemilo-lang/Nixio/internal/agent/session"
	"github.com/wiothemilo-lang/Nixio/internal/provider"
)

func TestF12WorkflowStageReachesReviewPatch(t *testing.T) {
	p := makeMultiPageProject(1)
	tasks := BuildChapterCrewTasks(p, PresetTranslate, nil, "", "")
	transport := newScriptedTransport(t, func(body map[string]any, n int) (*http.Response, error) {
		if n == 1 {
			return openaiToolCallResp("c1", "update_box", `{"boxId":"b1","text":"Shorter"}`), nil
		}
		return openaiTextResp("Done"), nil
	})
	sup := NewSupervisor(SupervisorOptions{Transport: transport, Journal: session.NewJournalStore(t.TempDir())})
	defer sup.Shutdown()
	id, err := sup.BeginRun(t.Context(), p, RunConfig{
		Title: "Translation", ProjectID: p.ProjectID, ProjectGeneration: 1, BaseRevision: 1,
		Provider: provider.ProviderOpenAI, Model: "gpt-5-mini", Endpoint: "http://localhost:11434/v1",
		Policy: policy.FromMode(policy.ModePropose, false, false), Budget: DefaultRunBudget(),
	}, tasks)
	if err != nil {
		t.Fatal(err)
	}
	snap, err := sup.WaitRun(t.Context(), id)
	if err != nil || snap.State != RunAwaitingReview || len(snap.AggregatedPatch.Ops) != 1 {
		t.Fatalf("expected one proposed edit: state=%s, ops=%d, err=%v", snap.State, len(snap.AggregatedPatch.Ops), err)
	}
	source := snap.AggregatedPatch.Ops[0].Provenance
	if source.Stage != "translate" || source.TaskID != "translate-01" || source.AgentID == "" || source.Role != "translator" {
		t.Fatalf("workflow provenance was lost: %+v", source)
	}
}
