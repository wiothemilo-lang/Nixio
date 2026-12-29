package orchestrator

import (
	"encoding/json"
	"fmt"
	"net/http"
	"reflect"
	"strings"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/agent"
	"github.com/wiothemilo-lang/Nixio/internal/agent/policy"
	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/provider"
)

func crewToolRecord(t *testing.T, body map[string]any, callID string) agent.ToolExecutionRecord {
	t.Helper()
	messages, _ := body["messages"].([]any)
	for _, item := range messages {
		message, _ := item.(map[string]any)
		if message["role"] != "tool" || message["tool_call_id"] != callID {
			continue
		}
		content, _ := message["content"].(string)
		var record agent.ToolExecutionRecord
		if err := json.Unmarshal([]byte(content), &record); err != nil {
			t.Errorf("decode tool result %s: %v", callID, err)
		}
		return record
	}
	t.Errorf("missing tool result %s", callID)
	return agent.ToolExecutionRecord{}
}

func TestScopedCrewChildUsesAssignedNoncurrentPageWithoutLeakingOthers(t *testing.T) {
	p := makeMultiPageProject(30)
	for i := range p.Pages {
		p.Pages[i].Boxes[0].Text = fmt.Sprintf("private-dialogue-%02d", i+1)
		p.Pages[i].Boxes[0].Script.Source = fmt.Sprintf("private-source-%02d-end", i+1)
	}
	assigned := &p.Pages[29]
	assigned.Name = "final-scan.png"
	assigned.Boxes[0].Text = "assigned-dialogue"
	assigned.Boxes[0].Script.Source = "assigned-source-only"
	pageID := document.PageKey(*assigned)
	before := document.CloneProjectEditable(p)
	tasks := BuildChapterCrewTasks(p, PresetTranslate, []string{pageID}, p.Settings["translation-glossary"], "")
	calls := 0
	tr := newScriptedTransport(t, func(body map[string]any, n int) (*http.Response, error) {
		calls = n
		raw, _ := json.Marshal(body)
		for _, pg := range p.Pages[:29] {
			for _, private := range []string{pg.Name, document.PageKey(pg), pg.Boxes[0].Text, pg.Boxes[0].Script.Source} {
				if strings.Contains(string(raw), private) {
					t.Errorf("unassigned page data reached crew provider: %q", private)
				}
			}
		}
		switch n {
		case 1:
			messages := body["messages"].([]any)
			system := messages[0].(map[string]any)["content"].(string)
			for _, want := range []string{"pageIndex=30", "pageId=" + pageID, "assigned-dialogue"} {
				if !strings.Contains(system, want) {
					t.Errorf("crew child lacks assigned page context %q", want)
				}
			}
			return openaiToolCallResp("default-page", "list_boxes", `{}`), nil
		case 2:
			record := crewToolRecord(t, body, "default-page")
			if !record.OK || record.Result["pageIndex"] != float64(30) || record.Result["count"] != float64(1) {
				t.Errorf("default tool did not read assigned page 30: %+v", record)
			} else {
				boxes, _ := record.Result["boxes"].([]any)
				if len(boxes) != 1 {
					t.Errorf("unexpected assigned boxes: %v", boxes)
				} else if box, _ := boxes[0].(map[string]any); box["id"] != "b30" || box["text"] != "assigned-dialogue" || box["source"] != "assigned-source-only" {
					t.Errorf("wrong default page content: %v", box)
				}
			}
			return openaiToolCallResp("outside-read", "list_boxes", `{"pageIndex":1}`), nil
		case 3:
			record := crewToolRecord(t, body, "outside-read")
			if record.OK || record.Code != policy.CodeScopeViolation || record.Result != nil {
				t.Errorf("explicit outside read was allowed: %+v", record)
			}
			return openaiToolCallResp("outside-write", "update_box", `{"boxId":"b1","text":"forbidden","pageIndex":30}`), nil
		case 4:
			record := crewToolRecord(t, body, "outside-write")
			if record.OK || record.Code != policy.CodeScopeViolation || record.Result != nil {
				t.Errorf("spoofed page index authorized an outside box: %+v", record)
			}
			return openaiToolCallResp("assigned-write", "update_box", `{"boxId":"b30","text":"translated assigned"}`), nil
		default:
			if record := crewToolRecord(t, body, "assigned-write"); !record.OK {
				t.Errorf("assigned proposal failed: %+v", record)
			}
			return openaiTextResp("Assigned page proposed"), nil
		}
	})
	sup := NewSupervisor(SupervisorOptions{Transport: tr})
	defer sup.Shutdown()
	id, err := sup.BeginRun(t.Context(), p, RunConfig{
		ProjectID: p.ProjectID, ProjectGeneration: 1, BaseRevision: 1,
		Provider: provider.ProviderOpenAI, Model: "gpt-5-mini", Endpoint: "http://localhost:11434/v1",
		Policy: policy.FromMode(policy.ModePropose, false, false), Budget: DefaultRunBudget(),
	}, tasks)
	if err != nil {
		t.Fatal(err)
	}
	snap, err := sup.WaitRun(t.Context(), id)
	if err != nil || snap.State != RunAwaitingReview || calls != 5 {
		t.Fatalf("crew child did not finish: state=%s calls=%d err=%v", snap.State, calls, err)
	}
	if len(snap.AggregatedPatch.Ops) != 1 || snap.AggregatedPatch.Ops[0].PageID != pageID || snap.AggregatedPatch.Ops[0].EntityID != "b30" {
		t.Errorf("proposal escaped the assigned page: %+v", snap.AggregatedPatch)
	}
	if !reflect.DeepEqual(p, before) {
		t.Error("crew changed the live project or its current page")
	}
}

func TestScopedCrewChildQueriesSharedGlossaryBeyondInitialContext(t *testing.T) {
	p := makeMultiPageProject(2)
	p.CurrentPage = 1
	p.Pages[0].Boxes[0].Text = "private-page-dialogue"
	p.Pages[0].Boxes[0].Script.Source = "PrivatePageOnlyTerm"
	p.TranslationMemory = &domain.TranslationMemory{Entries: []domain.TMEntry{{Source: "MemoryOnlyTerm", Target: "private-memory-target"}}}
	p.Settings["private-setting"] = "private-setting-value"
	p.Settings["translation-glossary"] = strings.Repeat("# glossary context padding only\n", 200) + "LateSourceTerm = SharedTargetOnly\n"
	pageID := document.PageKey(p.Pages[1])
	tasks := BuildChapterCrewTasks(p, PresetTranslate, []string{pageID}, p.Settings["translation-glossary"], "")
	before := document.CloneProjectEditable(p)
	calls := 0
	tr := newScriptedTransport(t, func(body map[string]any, n int) (*http.Response, error) {
		calls = n
		raw, _ := json.Marshal(body)
		for _, private := range []string{"private-page-dialogue", "private-memory-target", "private-setting-value", p.Pages[0].Name, document.PageKey(p.Pages[0])} {
			if strings.Contains(string(raw), private) {
				t.Errorf("shared glossary read exposed unrelated project data: %q", private)
			}
		}
		switch n {
		case 1:
			if strings.Contains(string(raw), "LateSourceTerm") || strings.Contains(string(raw), "SharedTargetOnly") {
				t.Error("test glossary term must be beyond initial bounded context")
			}
			var names []string
			tools, _ := body["tools"].([]any)
			for _, tool := range tools {
				entry := tool.(map[string]any)["function"].(map[string]any)
				names = append(names, entry["name"].(string))
			}
			if !reflect.DeepEqual(names, []string{"list_boxes", "query_terminology", "update_box"}) {
				t.Errorf("effective translation definitions: %v", names)
			}
			return openaiToolCallResp("late-term", "query_terminology", `{"query":"LateSourceTerm"}`), nil
		case 2:
			record := crewToolRecord(t, body, "late-term")
			terms, _ := record.Result["terms"].(map[string]any)
			if !record.OK || record.Result["count"] != float64(1) || len(terms) != 1 || terms["LateSourceTerm"] != "SharedTargetOnly" {
				t.Errorf("late shared glossary term was not retrievable: %+v", record)
			}
			return openaiToolCallResp("private-term", "query_terminology", `{"query":"PrivatePageOnlyTerm"}`), nil
		case 3:
			record := crewToolRecord(t, body, "private-term")
			if !record.OK || record.Result["count"] != float64(0) {
				t.Errorf("glossary query must exclude page content: %+v", record)
			}
			return openaiToolCallResp("memory-term", "query_terminology", `{"query":"MemoryOnlyTerm"}`), nil
		case 4:
			record := crewToolRecord(t, body, "memory-term")
			if !record.OK || record.Result["count"] != float64(0) {
				t.Errorf("glossary query must exclude translation memory: %+v", record)
			}
			return openaiToolCallResp("chapter-read", "read_script_excerpt", `{}`), nil
		default:
			record := crewToolRecord(t, body, "chapter-read")
			if record.OK || record.Code != policy.CodeScopeViolation || record.Result != nil {
				t.Errorf("shared glossary permission authorized a whole-chapter read: %+v", record)
			}
			return openaiTextResp("Shared glossary inspected"), nil
		}
	})
	sup := NewSupervisor(SupervisorOptions{Transport: tr})
	defer sup.Shutdown()
	id, err := sup.BeginRun(t.Context(), p, RunConfig{
		ProjectID: p.ProjectID, ProjectGeneration: 1, BaseRevision: 1,
		Provider: provider.ProviderOpenAI, Model: "gpt-5-mini", Endpoint: "http://localhost:11434/v1",
		Policy: policy.FromMode(policy.ModePropose, false, false), Budget: DefaultRunBudget(),
		Glossary: p.Settings["translation-glossary"],
	}, tasks)
	if err != nil {
		t.Fatal(err)
	}
	snap, err := sup.WaitRun(t.Context(), id)
	if err != nil || snap.State != RunCompleted || calls != 5 || len(snap.AggregatedPatch.Ops) != 0 {
		t.Errorf("shared glossary run: state=%s calls=%d ops=%d err=%v", snap.State, calls, len(snap.AggregatedPatch.Ops), err)
	}
	if !reflect.DeepEqual(p, before) {
		t.Error("glossary query mutated project data")
	}
}
