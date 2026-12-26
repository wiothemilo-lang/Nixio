package ui

import (
	"strings"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/document"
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
