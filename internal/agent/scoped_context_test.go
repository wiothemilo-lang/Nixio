package agent

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/agent/policy"
	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/provider"
)

func TestScopedDefaultPageUsesIntersectedPageScope(t *testing.T) {
	p := makeV4TestProject()
	p.Pages[0].Boxes[0].Text = "first-page-only"
	p.Pages = append(p.Pages, domain.Page{
		ID: "page-2", ExchangeID: "11111111-1111-4111-8111-000000000002",
		Boxes: []domain.Box{{ID: "b3", Text: "second-page-only"}},
	})
	first, second := document.PageKey(p.Pages[0]), document.PageKey(p.Pages[1])
	for _, tc := range []struct {
		name        string
		exec, cfg   map[string]bool
		currentPage int
		wantPage    int
	}{
		{name: "configuration only", cfg: map[string]bool{second: true}, wantPage: 1},
		{name: "executor only", exec: map[string]bool{second: true}, wantPage: 1},
		{name: "configuration narrows executor", exec: map[string]bool{first: true, second: true}, cfg: map[string]bool{second: true}, wantPage: 1},
		{name: "executor narrows configuration", exec: map[string]bool{second: true}, cfg: map[string]bool{first: true, second: true}, wantPage: 1},
		{name: "keep permitted current page", exec: map[string]bool{first: true, second: true}, wantPage: 0},
		{name: "first permitted page in project order", exec: map[string]bool{first: true, second: true}, currentPage: -1, wantPage: 0},
		{name: "no scope", wantPage: 0},
		{name: "empty scope", cfg: map[string]bool{}, wantPage: -1},
		{name: "false scope entry", cfg: map[string]bool{second: false}, wantPage: -1},
		{name: "disjoint scopes", exec: map[string]bool{first: true}, cfg: map[string]bool{second: true}, wantPage: -1},
		{name: "unknown page", cfg: map[string]bool{"missing-page": true}, wantPage: -1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p.CurrentPage = tc.currentPage
			tr := &captureTransport{}
			exec := &RegistryExecutor{Reg: NewRegistry(), ScopedPageIDs: tc.exec}
			result, err := runTurn(t.Context(), tr, exec, p, TurnConfig{
				Provider: provider.ProviderOpenAI, Model: "gpt-5-mini", IsChild: true,
				UserMessage: "Inspect assigned page", ScopedPageIDs: tc.cfg,
			})
			if err != nil || len(tr.specs) != 1 {
				t.Fatalf("turn failed: %v", err)
			}
			system := tr.specs[0].Payload["messages"].([]map[string]any)[0]["content"].(string)
			for i, text := range []string{"first-page-only", "second-page-only"} {
				if strings.Contains(system, text) != (i == tc.wantPage) {
					t.Errorf("page %d context did not respect effective scope", i+1)
				}
			}
			if tc.wantPage >= 0 && result.Draft.CurrentPage != tc.wantPage {
				t.Errorf("default page=%d want=%d", result.Draft.CurrentPage, tc.wantPage)
			}
			if tc.wantPage >= 0 && (tc.exec != nil || tc.cfg != nil) {
				for _, want := range []string{fmt.Sprintf("pageIndex=%d", tc.wantPage+1), "pageId=" + document.PageKey(p.Pages[tc.wantPage])} {
					if !strings.Contains(system, want) {
						t.Errorf("assigned default page metadata missing: %s", want)
					}
				}
			}
			if p.CurrentPage != tc.currentPage || len(result.PatchSet.Ops) != 0 || len(result.ReviewDiff) != 0 {
				t.Error("default page selection mutated the live cursor or created a proposal")
			}
		})
	}
}

func TestScopedTerminologyReadPreservesToolAllowlistAndValidation(t *testing.T) {
	p := document.NewEmptyProject()
	p.Settings["translation-glossary"] = "SharedTerm = SharedTarget"
	allowed := map[string]bool{
		"query_terminology": true, "read_script_excerpt": true, "search_chapter_text": true,
		"inspect_glossary_coverage": true, "inspect_style_guide": true, "update_glossary": true,
	}
	exec := RegistryExecutor{Reg: NewRegistry(), ScopedPageIDs: map[string]bool{}, AllowedTools: allowed}
	defs := exec.Definitions(true, false, false)
	if len(defs) != 1 || defs[0]["name"] != "query_terminology" {
		t.Errorf("shared glossary exception advertised unrelated tools: %v", defs)
	}
	call := ToolCall{Name: "query_terminology", Args: map[string]any{"query": "SharedTerm"}}
	result, code, err := exec.Execute(t.Context(), p, call, false, false, false, false, false)
	if err != nil || code != "" || result["count"] != 1 {
		t.Errorf("shared glossary must work without readable pages: %v %s %v", result, code, err)
	}
	for name := range allowed {
		if name == "query_terminology" {
			continue
		}
		if res, code, err := exec.Execute(t.Context(), p, ToolCall{Name: name}, true, false, false, false, true); err == nil || code != policy.CodeScopeViolation || res != nil {
			t.Errorf("shared glossary permission authorized %s: %v %s %v", name, res, code, err)
		}
	}
	if _, code, err := exec.Execute(t.Context(), nil, call, false, false, false, false, false); !errors.Is(err, ErrProjectRequired) || code != "ERR_PROJECT_REQUIRED" {
		t.Errorf("missing project validation changed: %s %v", code, err)
	}
	if _, code, err := exec.Execute(t.Context(), p, ToolCall{Name: call.Name, Args: map[string]any{"query": 123}}, false, false, false, false, false); !errors.Is(err, ErrBadArgs) || code != policy.CodeBadArgs {
		t.Errorf("shared glossary bypassed argument validation: %s %v", code, err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, _, err := exec.Execute(ctx, p, call, false, false, false, false, false); !errors.Is(err, context.Canceled) {
		t.Errorf("shared glossary ignored cancellation: %v", err)
	}
	exec.AllowedTools = map[string]bool{"query_terminology": false}
	if len(exec.Definitions(false, false, false)) != 0 {
		t.Error("explicitly excluded glossary read was advertised")
	}
	if _, code, err := exec.Execute(t.Context(), p, call, false, false, false, false, false); !errors.Is(err, ErrApprovalRejected) || code != policy.CodePermissionDenied {
		t.Errorf("shared glossary bypassed tool allowlist: %s %v", code, err)
	}
}
