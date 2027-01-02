package document

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"unsafe"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

func termFixture(t *testing.T) (*Engine, Snapshot) {
	t.Helper()
	e := NewEngine()
	fixture := sampleProject()
	p := &fixture
	p.Settings["source-language"], p.Settings["target-language"] = "ja", "vi"
	p.Settings["translation-glossary"] = "先生 = Teacher\n@alias せんせい\n@pos honorific\n@conflict 悟君\n悟君 = Gojo-kun\n@forbid Goyo"
	page := p.Pages[0]
	page.ID = "page"
	template := page.Boxes[0]
	page.Boxes = []domain.Box{
		{ID: "one", Text: "Teacher", Script: &domain.ScriptFields{Source: "せんせい", Speaker: "Mai", Notes: "old"}},
		{ID: "two", Text: "Gojo-kun Goyo", Script: &domain.ScriptFields{Source: "悟君", Speaker: "Mai", Notes: "keep"}},
	}
	for i := range page.Boxes {
		page.Boxes[i].Rect, page.Boxes[i].Style = template.Rect, template.Style
	}
	p.Pages = []domain.Page{page}
	p.CurrentPage = 0
	s, err := e.Open(*p)
	if err != nil {
		t.Fatal(err)
	}
	return e, s
}

func TestTerminologyPreviewAndSelectedAcceptanceUseOneUndo(t *testing.T) {
	e, before := termFixture(t)
	raw := strings.Replace(before.Project.Settings["translation-glossary"], "Teacher", "Thầy", 1)
	plan, err := PreviewTerminology(t.Context(), before, raw, "")
	if err != nil || plan.Scope().SourceLanguage != "ja" || len(plan.Rows()) != 2 || len(plan.Conflicts()) != 1 {
		t.Fatal("missing preview", plan, err)
	}
	rows := plan.Rows()
	if len(rows[0].Issues) != 1 || rows[0].Issues[0].Source != "先生" || rows[1].Issues[0].Kind != "forbidden" || len(plan.Terms("せんせい")) != 1 {
		t.Fatalf("wrong graph %+v", rows)
	}
	rows[0].Source = "injected"
	rows[0].Issues[0].Target = "injected"
	if plan.Rows()[0].Source != "せんせい" || plan.Rows()[0].Issues[0].Target != "Thầy" || e.Snapshot().State != before.State {
		t.Fatal("preview shares mutable state")
	}
	_, withNote, err := e.ApplyAt(before.State, FuncCommand{Fn: func(p *domain.Project) error {
		p.Pages[0].Boxes[0].Script.Notes = "current note"
		return nil
	}})
	if err != nil {
		t.Fatal(err)
	}
	cmd, report, err := plan.Command(t.Context(), []TerminologyEdit{{Index: 0, Text: "Thầy"}, {Index: 1, Text: "Gojo-kun"}}, true)
	if err != nil {
		t.Fatal(err)
	}
	_, next, err := e.ApplyAt(withNote.State, cmd)
	if err != nil || report.Applied != 2 || !report.GlossaryChanged || next.State.Revision != withNote.State.Revision+1 || next.Project.Pages[0].Boxes[0].Script.Notes != "current note" || next.Project.Pages[0].Boxes[1].Script.Notes != "keep" {
		t.Fatalf("commit: %+v %v", report, err)
	}
	undo, ok := e.Undo()
	if !ok || undo.Project.Settings["translation-glossary"] != before.Project.Settings["translation-glossary"] || undo.Project.Pages[0].Boxes[0].Text != "Teacher" || undo.Project.Pages[0].Boxes[0].Script.Notes != "current note" {
		t.Fatal("one undo lost metadata or glossary")
	}
	redo, ok := e.Redo()
	if !ok || redo.Project.Pages[0].Boxes[0].Text != "Thầy" || redo.Project.Settings["translation-glossary"] != raw {
		t.Fatal("redo failed")
	}
}

func TestTerminologyReviewSkipsLockedAndConflictingText(t *testing.T) {
	e, before := termFixture(t)
	plan, err := PreviewTerminology(t.Context(), before, before.Project.Settings["translation-glossary"], "")
	if err != nil {
		t.Fatal(err)
	}
	_, current, err := e.ApplyAt(before.State, FuncCommand{Fn: func(p *domain.Project) error {
		p.Pages[0].Boxes[0].Text = "manual edit"
		return nil
	}})
	if err != nil {
		t.Fatal(err)
	}
	cmd, report, err := plan.Command(t.Context(), []TerminologyEdit{{Index: 0, Text: "Thầy"}, {Index: 1, Text: "Gojo-kun"}}, false)
	if err != nil {
		t.Fatal(err)
	}
	_, after, err := e.ApplyAt(current.State, cmd)
	if err != nil || report.Applied != 1 || report.Conflicts != 1 || after.Project.Pages[0].Boxes[0].Text != "manual edit" {
		t.Fatalf("overwrote manual text: %+v %v", report, err)
	}
	e2, s := termFixture(t)
	plan, _ = PreviewTerminology(t.Context(), s, s.Project.Settings["translation-glossary"], "")
	_, locked, err := e2.ApplyAt(s.State, ToggleLayerLockCommand{PageIndex: 0, LayerIndex: 2})
	if err != nil {
		t.Fatal(err)
	}
	cmd, report, _ = plan.Command(t.Context(), []TerminologyEdit{{Index: 0, Text: "Thầy"}}, false)
	_, after, err = e2.ApplyAt(locked.State, cmd)
	if err != nil || report.Applied != 0 || report.Locked != 1 || after.State != locked.State {
		t.Fatalf("locked changes: %+v %v", report, err)
	}
}

func TestTerminologyReviewRejectsStaleScopeMalformedSelectionAndCancel(t *testing.T) {
	e, s := termFixture(t)
	raw := s.Project.Settings["translation-glossary"]
	plan, err := PreviewTerminology(t.Context(), s, raw, "")
	if err != nil {
		t.Fatal(err)
	}
	for _, edits := range [][]TerminologyEdit{
		{{Index: -1, Text: "x"}}, {{Index: 2, Text: "x"}}, {{Index: 0, Text: "x"}, {Index: 0, Text: "y"}},
		{{Index: 0, Text: "\xff"}}, {{Index: 0, Text: strings.Repeat("x", 16001)}},
	} {
		if _, _, err := plan.Command(t.Context(), edits, false); err == nil {
			t.Fatal("accepted invalid selection")
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	cmd, _, _ := plan.Command(ctx, []TerminologyEdit{{Index: 0, Text: "x"}}, false)
	cancel()
	if _, _, err := e.ApplyAt(s.State, cmd); !errors.Is(err, context.Canceled) || e.Snapshot().State != s.State {
		t.Fatal("cancellation changed document", err)
	}
	if _, err := PreviewTerminology(ctx, s, raw, ""); !errors.Is(err, context.Canceled) {
		t.Fatal("canceled preview", err)
	}
	for _, change := range []func(*domain.Project){
		func(p *domain.Project) { p.Settings["target-language"] = "en" },
		func(p *domain.Project) { p.Settings["translation-glossary"] = "X=Y" },
		func(p *domain.Project) { p.ProjectID = NewEmptyProject().ProjectID },
	} {
		p := CloneProjectEditable(s.Project)
		change(p)
		current, _ := e.Open(*p)
		cmd, _, _ = plan.Command(t.Context(), []TerminologyEdit{{Index: 0, Text: "x"}}, true)
		if _, _, err := e.ApplyAt(current.State, cmd); !errors.Is(err, domain.ErrStaleRevision) || e.Snapshot().State != current.State {
			t.Fatal("changed scope accepted", err)
		}
	}
	if _, err := PreviewTerminology(t.Context(), s, "先生 =\n@alias せんせい", ""); !errors.Is(err, domain.ErrInvalidGlossary) {
		t.Fatal("invalid glossary accepted", err)
	}
}

func TestTerminologyReviewMemoryScopeAndLimits(t *testing.T) {
	_, s := termFixture(t)
	raw := s.Project.Settings["translation-glossary"]
	scope, _ := domain.TranslationScope("ja", "vi", raw, "", "")
	s.Project.TranslationMemory = &domain.TranslationMemory{Version: 1, Entries: []domain.TMEntry{
		{Source: "せんせい", Target: "wrong", SourceLanguage: "ja", TargetLanguage: "en", GlossaryKey: scope.GlossaryKey, Reviewed: true},
		{Source: "せんせい", Target: "Thầy", SourceLanguage: "ja", TargetLanguage: "vi", GlossaryKey: scope.GlossaryKey, Reviewed: true},
	}}
	plan, err := PreviewTerminology(t.Context(), s, raw, "せんせい")
	if err != nil || len(plan.Rows()) != 1 || plan.Rows()[0].Memory == nil || plan.Rows()[0].Memory.Entry.Target != "Thầy" {
		t.Fatal("wrong memory result", plan, err)
	}
	s.Project.Pages[0].Boxes[0].Text = strings.Repeat("x", TerminologyPreviewMaxBytes+1)
	if _, err := PreviewTerminology(t.Context(), s, raw, ""); !errors.Is(err, domain.ErrTerminologyLimit) {
		t.Fatal("unbounded scan", err)
	}
}

func TestTerminologyReviewSelectionIsStableAcrossReorderAndMetadataChanges(t *testing.T) {
	e, s := termFixture(t)
	plan, err := PreviewTerminology(t.Context(), s, s.Project.Settings["translation-glossary"], "")
	if err != nil {
		t.Fatal(err)
	}
	_, current, err := e.ApplyAt(s.State, FuncCommand{Fn: func(p *domain.Project) error {
		p.Pages[0].Boxes[0], p.Pages[0].Boxes[1] = p.Pages[0].Boxes[1], p.Pages[0].Boxes[0]
		return nil
	}})
	if err != nil {
		t.Fatal(err)
	}
	cmd, report, err := plan.Command(t.Context(), []TerminologyEdit{{Index: 0, Text: "Thầy"}}, false)
	if err != nil {
		t.Fatal(err)
	}
	_, after, err := e.ApplyAt(current.State, cmd)
	if err != nil || report.Applied != 1 || after.Project.Pages[0].Boxes[1].ID != "one" || after.Project.Pages[0].Boxes[1].Text != "Thầy" || after.Project.Pages[0].Boxes[0].Text != "Gojo-kun Goyo" {
		t.Fatal("reorder targeted another row", report, err)
	}
	for _, change := range []func(*domain.Project){
		func(p *domain.Project) { p.Pages[0].Boxes[0].Script.Source = "new" },
		func(p *domain.Project) { p.Pages[0].Boxes[0].Script.Speaker = "Minh" },
		func(p *domain.Project) { p.Pages[0].Boxes[0].Style.Size++ },
		func(p *domain.Project) { p.Pages[0].Name = "new page" },
	} {
		e, s := termFixture(t)
		plan, err := PreviewTerminology(t.Context(), s, s.Project.Settings["translation-glossary"], "")
		if err != nil {
			t.Fatal(err)
		}
		_, current, err := e.ApplyAt(s.State, FuncCommand{Fn: func(p *domain.Project) error { change(p); return nil }})
		if err != nil {
			t.Fatal(err)
		}
		cmd, report, err := plan.Command(t.Context(), []TerminologyEdit{{Index: 0, Text: "Thầy"}}, false)
		if err != nil {
			t.Fatal(err)
		}
		_, after, err := e.ApplyAt(current.State, cmd)
		if err != nil || report.Conflicts != 1 || report.Applied != 0 || after.State != current.State {
			t.Fatal("changed metadata accepted", report, err)
		}
	}
}

func TestTerminologyReviewEmptyNoOpAndLegacyGraphPreservation(t *testing.T) {
	e, s := termFixture(t)
	for _, raw := range []string{"", "# note\nlegacy unparsed line\n先生 = Teacher\n@future value"} {
		_, current, err := e.ApplyAt(e.Snapshot().State, FuncCommand{Fn: func(p *domain.Project) error {
			p.Settings["translation-glossary"] = raw
			return nil
		}})
		if err != nil {
			t.Fatal(err)
		}
		plan, err := PreviewTerminology(t.Context(), current, raw, "")
		if err != nil {
			t.Fatal("legacy view failed", err)
		}
		cmd, report, err := plan.Command(t.Context(), []TerminologyEdit{{Index: 0, Text: "Teacher"}}, true)
		if err != nil {
			t.Fatal(err)
		}
		token, next, err := e.ApplyAt(current.State, cmd)
		if err != nil || token.ID != "" || report.GlossaryChanged || report.Applied != 0 || next.State != current.State || next.Project.Settings["translation-glossary"] != raw {
			t.Fatal("legacy no-op rewrote data", report, err)
		}
	}
	if _, err := PreviewTerminology(t.Context(), s, "x="+strings.Repeat("a", domain.GlossaryMaxBytes), ""); !errors.Is(err, domain.ErrTerminologyLimit) {
		t.Fatal("accepted oversize draft", err)
	}
	s.Project.Pages[0].Boxes[1].ID = s.Project.Pages[0].Boxes[0].ID
	if _, err := PreviewTerminology(t.Context(), s, s.Project.Settings["translation-glossary"], ""); !errors.Is(err, ErrDuplicateID) {
		t.Fatal("ambiguous targets accepted", err)
	}
}

func TestTerminologyPreviewRejectsExcessiveGraphAndMemoryWork(t *testing.T) {
	_, s := termFixture(t)
	const rows = 100
	box := s.Project.Pages[0].Boxes[0]
	s.Project.Pages[0].Boxes = make([]domain.Box, rows)
	for i := range rows {
		b := box
		b.ID = fmt.Sprint("box-", i)
		s.Project.Pages[0].Boxes[i] = b
	}
	s.Project.TranslationMemory = &domain.TranslationMemory{Version: domain.TranslationMemoryVersion, Entries: make([]domain.TMEntry, domain.TranslationMemoryEntryLimit)}
	for i := range s.Project.TranslationMemory.Entries {
		s.Project.TranslationMemory.Entries[i] = domain.TMEntry{ID: fmt.Sprint(i), Source: strings.Repeat("a", domain.TMSourceLimit), Target: "a", SourceLanguage: "ja", TargetLanguage: "vi", GlossaryKey: "g", Reviewed: true}
	}
	if _, err := PreviewTerminology(t.Context(), s, s.Project.Settings["translation-glossary"], ""); !errors.Is(err, domain.ErrTerminologyLimit) {
		t.Fatal("unbounded fuzzy TM chapter work", err)
	}
	s.Project.TranslationMemory = nil
	raw := strings.Repeat("# comment\n", domain.GlossaryMaxLines-2) + "先生 = Teacher"
	box.Text = strings.Repeat("a", 16000)
	for i := range s.Project.Pages[0].Boxes {
		s.Project.Pages[0].Boxes[i].Text = box.Text
	}
	if _, err := PreviewTerminology(t.Context(), s, raw, ""); !errors.Is(err, domain.ErrTerminologyLimit) {
		t.Fatal("unbounded graph chapter work", err)
	}
}

func TestTerminologyPreviewDetachesConflictSpeakerBackingStorage(t *testing.T) {
	_, s := termFixture(t)
	large := strings.Repeat("x", 1<<20) + "Linh"
	speaker := large[len(large)-4:]
	for i := range s.Project.Pages[0].Boxes {
		s.Project.Pages[0].Boxes[i].Script.Speaker = speaker
	}
	raw := "先生 = Teacher\n@conflict 悟\n悟 = Gojo"
	s.Project.Settings["translation-glossary"] = raw
	plan, err := PreviewTerminology(t.Context(), s, raw, "")
	if err != nil || len(plan.conflicts) == 0 {
		t.Fatal("expected declared speaker conflict", err)
	}
	for _, conflict := range plan.conflicts {
		if conflict.Speaker != speaker || unsafe.StringData(conflict.Speaker) == unsafe.StringData(speaker) {
			t.Fatal("conflict retained caller's large string backing storage")
		}
	}
	s.Project.Pages[0].Name = strings.Repeat("n", TerminologyPreviewMaxBytes+1)
	if _, err := PreviewTerminology(t.Context(), s, raw, ""); !errors.Is(err, domain.ErrTerminologyLimit) {
		t.Fatal("oversize row metadata bypassed preview budget", err)
	}
}
