package agent

import (
	"context"
	"errors"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

func TestGlossaryToolPreservesNotesDirectivesAndRejectsExtraLines(t *testing.T) {
	p := document.NewEmptyProject()
	const original = "# chapter 3\r\n先生 -> Teacher\r\n@alias せんせい\r\n@pos honorific\r\n// voice\r\n悟: Gojo\r\n@forbid Goyo\r\n"
	const want = "# chapter 3\r\n先生 -> Thầy\r\n@alias せんせい\r\n@pos honorific\r\n// voice\r\n悟: Gojo\r\n@forbid Goyo\r\n"
	call := func(ctx context.Context, allow bool, source, target string) (map[string]any, error) {
		s := NewSession(NewRegistry(), allow, false)
		return s.ExecuteCall(ctx, p, ToolCall{Name: "update_glossary", Args: map[string]any{"source": source, "target": target}}, true)
	}
	p.Settings["translation-glossary"] = original
	result, err := call(t.Context(), true, "先生", "Thầy")
	if err != nil || result["termCount"] != 2 || p.Settings["translation-glossary"] != want {
		t.Errorf("a single mapping edit lost graph data: %q %+v %v", p.Settings["translation-glossary"], result, err)
	}
	for _, input := range [][2]string{{"先生", "Teacher\n@keep"}, {"先生", "a\rB = C"}, {"@forbid X", "B"}, {"A=B", "C"}, {"#note", "title"}, {"先生", "  "}} {
		p.Settings["translation-glossary"] = original
		if _, err := call(t.Context(), true, input[0], input[1]); !errors.Is(err, ErrBadArgs) || p.Settings["translation-glossary"] != original {
			t.Errorf("unexpected mutation for %q: %v", input, err)
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := call(ctx, true, "a", "b"); !errors.Is(err, context.Canceled) || p.Settings["translation-glossary"] != original {
		t.Fatal("cancellation changed the glossary", err)
	}
	if _, err := call(t.Context(), false, "a", "b"); err == nil || p.Settings["translation-glossary"] != original {
		t.Fatal("read-only mutation", err)
	}
}

func TestGlossaryQueryAndCoverageUseTheSameGraph(t *testing.T) {
	p := document.NewEmptyProject()
	p.Settings["translation-glossary"] = "先生 = Thầy\n@alias せんせい\n@variant Giáo viên\n海 = sea\n@keep"
	p.Pages = []domain.Page{{Boxes: []domain.Box{
		{ID: "keep", Text: "海", Script: &domain.ScriptFields{Source: "海"}},
		{ID: "ok", Text: "Giáo viên", Script: &domain.ScriptFields{Source: "先生"}},
		{ID: "missing", Text: "?", Script: &domain.ScriptFields{Source: "せんせい"}},
	}}}
	s := NewSession(NewRegistry(), false, false)
	q, err := s.ExecuteCall(t.Context(), p, ToolCall{Name: "query_terminology", Args: map[string]any{"query": "せんせい"}}, false)
	if err != nil || q["count"] != 1 || q["terms"].(map[string]string)["先生"] != "Thầy" {
		t.Errorf("alias lost: %v %v", q, err)
	}
	coverage, err := s.ExecuteCall(t.Context(), p, ToolCall{Name: "inspect_glossary_coverage"}, false)
	if err != nil || coverage["mismatchCount"] != 1 || coverage["mismatches"].([]map[string]any)[0]["boxId"] != "missing" {
		t.Errorf("wrong frame marked: %v %v", coverage, err)
	}
}
