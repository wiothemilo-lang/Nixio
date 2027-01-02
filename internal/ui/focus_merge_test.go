package ui

import (
	"errors"
	"strings"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/i18n"
)

func TestFocusCommitButtonKeepsConflictingDraft(t *testing.T) {
	ws := NewWorkstation(Config{Locale: i18n.LocaleVI, Width: 1366, Height: 768, UserDataDir: t.TempDir()})
	defer ws.Close()
	if !ws.ExecuteCommandByID("file.sample") || !ws.ExecuteCommandByID("dialogue.focus") {
		t.Fatal("could not open sample review")
	}
	ws.focusIdx = 0
	ws.syncFocusEditors()
	ws.focusTextEd.SetText("Focus draft")
	ws.focusNoteEd.SetText("Independent note")
	engine := ws.ctrl.Engine
	_, before, err := engine.ApplyAt(engine.Snapshot().State, document.UpdateBoxTextCommand{PageIndex: 0, BoxID: ws.focusItems[0].BoxID, Text: "Manual edit"})
	if err != nil {
		t.Fatal(err)
	}
	ws.btnFocusCommit.Click()
	renderFrame(ws, 1366, 768)
	b := engine.Snapshot().Project.Pages[0].Boxes[0]
	if b.Text != "Manual edit" || b.Script.Notes != "Independent note" {
		t.Fatalf("text %q note %q", b.Text, b.Script.Notes)
	}
	if !ws.showFocusDlg || ws.focusTextEd.Text() != "Focus draft" || !strings.Contains(ws.statusMsg, ws.t("focus.text_conflict")) {
		t.Fatalf("lost conflict or draft: %s", ws.statusMsg)
	}
	if _, ok := engine.Undo(); !ok {
		t.Fatal("missing undo")
	}
	b = engine.Snapshot().Project.Pages[0].Boxes[0]
	if b.Text != "Manual edit" || b.Script.Notes != before.Project.Pages[0].Boxes[0].Script.Notes {
		t.Fatal("undo lost manual edit or kept note")
	}
}

func TestFocusHintsRunOnBoundedWorkerAndKeepDrafts(t *testing.T) {
	j := newGioJourney(t, Config{DisableAI: true, LoadSample: true, Locale: i18n.LocaleVI})
	ws := j.ws
	_, _, err := ws.ctrl.ApplyEdit(ws.ctrl.DocumentState(), document.FuncCommand{Fn: func(p *domain.Project) error {
		p.Settings["source-language"], p.Settings["target-language"] = "ja", "en"
		p.Settings["translation-glossary"] = "先生 = Teacher"
		p.Pages[0].Boxes[0].Script = &domain.ScriptFields{Source: "先生"}
		return nil
	}})
	if err != nil {
		t.Fatal(err)
	}
	ws.ctrl.Scheduler.Pause()
	ws.openFocusMode()
	if ws.dialogTask == nil || len(ws.focusItems) == 0 || len(ws.focusItems[0].GlossaryHits) != 0 {
		t.Fatal("focus ran terminology matching on the UI thread")
	}
	ws.focusTextEd.SetText("Current draft")
	ws.focusNoteEd.SetText("Current note")
	ws.ctrl.Scheduler.Resume()
	finishF06(t, j)
	if len(ws.focusItems[0].GlossaryHits) == 0 || ws.focusTextEd.Text() != "Current draft" || ws.focusNoteEd.Text() != "Current note" {
		t.Fatal("hint publication lost the current draft or source hint")
	}
	ws.dismissModal()
	if ws.focusItems != nil || ws.focusTextEd.Text() != "" || ws.focusNoteEd.Text() != "" {
		t.Fatal("closed focus retained review data")
	}
	ws.ctrl.Scheduler.Pause()
	ws.openFocusMode()
	ws.dismissModal()
	ws.ctrl.Scheduler.Resume()
	finishF06(t, j)
	if ws.showFocusDlg || ws.focusItems != nil {
		t.Fatal("canceled hint task reopened a closed review")
	}
}

func TestFocusTaskWaitPreservesCompletionErrorForPublication(t *testing.T) {
	j := newGioJourney(t, Config{DisableAI: true, Locale: i18n.LocaleVI})
	want := errors.New("focus completion control")
	var got error
	var published, canceled bool
	done := make(chan error, 1)
	done <- want
	close(done)
	// Keep the error solely in the channel so a captured work error cannot
	// mask a lost terminal result in the test's completion helper.
	j.ws.dialogTask = &dialogTask{
		done: done, cancel: func() { canceled = true },
		publish: func(err error) { published, got = true, err },
	}
	if published {
		t.Fatal("worker result published before a UI frame")
	}
	finishF06(t, j)
	if !published || got != want || !canceled || j.ws.dialogTask != nil {
		t.Fatal("waiting for focus completion lost its original error", got)
	}
}
