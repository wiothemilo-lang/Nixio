package appcore

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

func TestTerminologyFocusCannotSuggestFromAnotherLanguageOrGlossary(t *testing.T) {
	c := NewController(Options{UserDataDir: t.TempDir(), DisableAI: true})
	t.Cleanup(c.Shutdown)
	p := makeProjectFixture(t, "?")
	p.Settings["source-language"], p.Settings["target-language"] = "ja", "vi"
	p.Settings["translation-glossary"] = "先生 = Thầy\n@alias せんせい"
	p.Pages[0].Boxes[0].Script = &domain.ScriptFields{Source: "せんせい", Speaker: "Mai"}
	p.TranslationMemory = &domain.TranslationMemory{Version: domain.TranslationMemoryVersion, Entries: []domain.TMEntry{
		{ID: "first", Source: "せんせい", Target: "wrong language", SourceLanguage: "zh", TargetLanguage: "en", GlossaryKey: "other", Reviewed: true},
		{ID: "second", Source: "せんせい", Target: "wrong glossary", SourceLanguage: "ja", TargetLanguage: "vi", GlossaryKey: "stale", Reviewed: true},
	}}
	if _, err := c.OpenNewProject(p, false); err != nil {
		t.Fatal(err)
	}
	items := c.BuildDialogueFocusItems()
	if len(items) != 1 || len(items[0].GlossaryHits) != 1 || !strings.Contains(items[0].GlossaryHits[0], "Thầy") {
		t.Fatal("wrong glossary hints for the current language pair", items)
	}
}

func TestTerminologyFocusBoundsChapterMemoryWorkBeforeLookup(t *testing.T) {
	c := NewController(Options{UserDataDir: t.TempDir(), DisableAI: true})
	t.Cleanup(c.Shutdown)
	p := makeProjectFixture(t, "draft")
	p.Settings["source-language"], p.Settings["target-language"] = "en", "vi"
	scope, err := domain.TranslationScope("en", "vi", "", "", "")
	if err != nil {
		t.Fatal(err)
	}
	box := p.Pages[0].Boxes[0]
	p.Pages[0].Boxes = make([]domain.Box, 300)
	for i := range p.Pages[0].Boxes {
		p.Pages[0].Boxes[i] = box
		p.Pages[0].Boxes[i].ID = fmt.Sprint(i)
		p.Pages[0].Boxes[i].ExchangeID = ""
		p.Pages[0].Boxes[i].Script = &domain.ScriptFields{Source: "z"}
	}
	p.TranslationMemory = &domain.TranslationMemory{Version: domain.TranslationMemoryVersion, Entries: make([]domain.TMEntry, 1000)}
	for i := range p.TranslationMemory.Entries {
		p.TranslationMemory.Entries[i] = domain.TMEntry{ID: fmt.Sprint(i), Source: strings.Repeat("a", domain.TMSourceLimit), Target: "target", SourceLanguage: "en", TargetLanguage: "vi", GlossaryKey: scope.GlossaryKey}
	}
	opened, err := c.OpenNewProject(p, false)
	if err != nil {
		t.Fatal(err)
	}
	items := c.BuildDialogueFocusItems()
	if len(items) != 300 || c.DocumentState() != opened.State {
		t.Fatal("manual review rows or document changed", len(items))
	}
	for _, item := range items {
		if !item.GlossaryUnavailable || len(item.GlossaryHits) != 0 {
			t.Fatal("expensive chapter lookup bypassed the work budget")
		}
	}
}

func TestTerminologyWorkbenchFencesReopenAndPreservesNotes(t *testing.T) {
	c := NewController(Options{UserDataDir: t.TempDir(), DisableAI: true})
	t.Cleanup(c.Shutdown)
	p := makeProjectFixture(t, "Teacher")
	p.Settings["source-language"], p.Settings["target-language"] = "ja", "vi"
	p.Settings["translation-glossary"] = "先生 = Teacher\n@alias せんせい"
	p.Pages[0].Boxes[0].Script = &domain.ScriptFields{Source: "せんせい", Notes: "old"}
	s, err := c.OpenNewProject(p, false)
	if err != nil {
		t.Fatal(err)
	}
	raw := "先生 = Thầy\n@alias せんせい"
	plan, err := c.PreviewTerminology(t.Context(), s.State, raw, "")
	if err != nil || len(plan.Rows()) != 1 || c.DocumentState() != s.State {
		t.Fatal("preview mutated document", err)
	}
	_, current, err := c.ApplyEdit(s.State, document.FuncCommand{Fn: func(p *domain.Project) error {
		p.Pages[0].Boxes[0].Script.Notes = "current"
		return nil
	}})
	if err != nil {
		t.Fatal(err)
	}
	token, report, err := c.ApplyTerminology(t.Context(), plan, []document.TerminologyEdit{{Index: 0, Text: "Thầy"}}, true)
	if err != nil || token.ID == "" || report.Applied != 1 || c.Snapshot().Project.Pages[0].Boxes[0].Script.Notes != "current" || c.DocumentState().Revision != current.State.Revision+1 {
		t.Fatal("apply", report, err)
	}
	if undo, ok := c.UndoEdit(); !ok || undo.Project.Settings["translation-glossary"] != p.Settings["translation-glossary"] || undo.Project.Pages[0].Boxes[0].Text != "Teacher" || undo.Project.Pages[0].Boxes[0].Script.Notes != "current" {
		t.Fatal("one undo failed")
	}
	base := c.DocumentState()
	plan, err = c.PreviewTerminology(t.Context(), base, raw, "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = c.OpenNewProject(p, true); err != nil {
		t.Fatal(err)
	}
	if _, err := c.PreviewTerminology(t.Context(), base, raw, ""); !errors.Is(err, domain.ErrStaleRevision) {
		t.Fatal("queued preview followed reopen", err)
	}
	if _, _, err := c.ApplyTerminology(t.Context(), plan, []document.TerminologyEdit{{Index: 0, Text: "x"}}, true); !errors.Is(err, domain.ErrStaleRevision) {
		t.Fatal("plan followed reopen", err)
	}
}

func TestTerminologyWorkbenchCancelEmptyAndClosed(t *testing.T) {
	c := NewController(Options{UserDataDir: t.TempDir(), DisableAI: true})
	t.Cleanup(c.Shutdown)
	base := c.DocumentState()
	plan, err := c.PreviewTerminology(t.Context(), base, "", "")
	if err != nil || len(plan.Rows()) != 0 || len(plan.Terms("")) != 0 {
		t.Fatal("empty project", err)
	}
	if token, report, err := c.ApplyTerminology(t.Context(), plan, nil, false); err != nil || token.ID != "" || report.Applied != 0 || c.DocumentState() != base {
		t.Fatal("empty acceptance changed document", err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := c.PreviewTerminology(ctx, base, "", ""); !errors.Is(err, context.Canceled) {
		t.Fatal("canceled preview", err)
	}
	if _, _, err := c.ApplyTerminology(ctx, plan, nil, false); !errors.Is(err, context.Canceled) {
		t.Fatal("canceled acceptance", err)
	}
	if _, _, err := c.ApplyTerminology(t.Context(), nil, nil, false); !errors.Is(err, document.ErrSearchSelection) {
		t.Fatal("nil plan accepted", err)
	}
	c.Shutdown()
	if _, err := c.PreviewTerminology(t.Context(), base, "", ""); err == nil {
		t.Fatal("closed controller accepted work")
	}
}
