package ui

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"gioui.org/io/key"
	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/i18n"
)

func finishF06(t *testing.T, j *gioJourney) {
	t.Helper()
	deadline := time.NewTimer(5 * time.Second)
	defer deadline.Stop()
	for task := j.ws.dialogTask; task != nil; task = j.ws.dialogTask {
		// Observe worker completion before synchronous headless rasterization.
		// Forward its exact result to the production UI publication path.
		select {
		case err, ok := <-task.done:
			if !ok {
				t.Fatal("dialog task closed without its terminal result")
			}
			ready := make(chan error, 1)
			ready <- err
			close(ready)
			task.done = ready
		case <-deadline.C:
			t.Fatal("dialog worker failed to settle within five seconds")
		}
		j.ws.finishDialogTask()
	}
	j.frame()
}

func TestF06GioSelectedReplaceAndDirtyClose(t *testing.T) {
	for _, loc := range []i18n.Locale{i18n.LocaleVI, i18n.LocaleEN, i18n.LocaleJA} {
		t.Run(string(loc), func(t *testing.T) {
			j := newGioJourney(t, Config{DisableAI: true, Locale: loc, LoadSample: true})
			ws := j.ws
			before := ws.ctrl.Snapshot()
			j.press("H", key.ModShortcut)
			if ws.search == nil || !ws.hasModal() || ws.t("search.title") == "search.title" || !strings.Contains(j.text(), ws.t("search.title")) {
				t.Fatalf("missing dialog: %s", j.text())
			}
			m := ws.search
			m.find.SetText("hải đăng")
			m.replace.SetText("灯台")
			j.frame()
			j.click(t, ws.t("search.preview"))
			finishF06(t, j)
			if len(m.hits) != 2 || !strings.Contains(j.text(), "灯台") || ws.ctrl.DocumentState() != before.State {
				t.Fatalf("preview: %s", j.text())
			}
			j.click(t, fmt.Sprintf(ws.t("search.row"), 1, 1, 1))
			j.click(t, ws.t("search.apply"))
			after := ws.ctrl.Snapshot()
			if ws.hasModal() || !after.State.Dirty || after.State.Revision != before.State.Revision+1 || after.Project.Pages[0].Boxes[0].Text != before.Project.Pages[0].Boxes[0].Text || !strings.Contains(after.Project.Pages[1].Boxes[0].Text, "灯台") {
				t.Fatalf("selection failed: %+v %s", after.State, j.text())
			}
			j.click(t, ws.t("tool.history"))
			if !strings.Contains(j.text(), "1 · "+ws.t("search.title")) {
				t.Fatalf("history label: %s", j.text())
			}
			j.click(t, "NIXIO")
			j.press("H", key.ModShortcut)
			if !ws.ctrl.HasPendingTransition() || ws.search != nil {
				t.Fatal("search displaced the dirty guard")
			}
			j.press(key.NameEscape, 0)
			if ws.ctrl.DocumentState() != after.State {
				t.Fatal("cancel discarded dirty edit")
			}
			j.press("Z", key.ModShortcut)
			u := ws.ctrl.Snapshot()
			if u.CanUndo || u.State.Dirty || u.Project.Pages[1].Boxes[0].Text != before.Project.Pages[1].Boxes[0].Text {
				t.Fatal("undo failed")
			}
		})
	}
}

func TestF06GioRegexStaleAndCancel(t *testing.T) {
	j := newGioJourney(t, Config{DisableAI: true, Locale: i18n.LocaleEN, LoadSample: true})
	ws := j.ws
	j.press("K", key.ModShortcut)
	ws.paletteEditor.SetText("Ctrl+H")
	j.frame()
	j.click(t, ws.t("search.title")+"  [Ctrl+H]")
	m := ws.search
	if m == nil {
		t.Fatal("palette did not open search")
	}
	j.click(t, ws.t("search.source"))
	j.click(t, ws.t("search.regex"))
	m.find.SetText("[")
	j.frame()
	j.click(t, ws.t("search.preview"))
	finishF06(t, j)
	if !strings.Contains(j.text(), ws.t("search.invalid")) || m.plan != nil {
		t.Fatalf("invalid expression: %s", j.text())
	}
	m.find.SetText("灯[台]")
	m.replace.SetText("猫")
	j.frame()
	j.click(t, ws.t("search.preview"))
	finishF06(t, j)
	if len(m.hits) != 2 {
		t.Fatalf("regex: %s", j.text())
	}
	m.replace.SetText("犬")
	j.frame()
	if m.plan != nil {
		t.Fatal("changed replacement kept a usable plan")
	}
	j.click(t, ws.t("search.notes"))
	m.find.SetText("^Mở")
	j.frame()
	j.click(t, ws.t("search.preview"))
	finishF06(t, j)
	if len(m.hits) != 1 || m.hits[0].Before != "Mở đầu" {
		t.Fatalf("notes: %s", j.text())
	}
	_, s, err := ws.ctrl.ApplyEdit(ws.ctrl.DocumentState(), document.UpdateBoxTextCommand{PageIndex: 0, BoxID: m.hits[0].BoxID, Text: "manual"})
	if err != nil {
		t.Fatal(err)
	}
	j.frame()
	if m.plan != nil || !strings.Contains(j.text(), ws.t("work.stale")) {
		t.Fatalf("stale: %s", j.text())
	}
	j.click(t, ws.t("dialog.cancel"))
	j.press("H", key.ModShortcut)
	ws.search.find.SetText("manual")
	ws.previewSearch(ws.search)
	if ws.dialogTask == nil {
		t.Fatal("preview did not enqueue work")
	}
	j.press(key.NameEscape, 0)
	finishF06(t, j)
	if ws.search != nil || ws.ctrl.DocumentState() != s.State {
		t.Fatal("late publish after cancellation")
	}
}

func TestF06GioCaseOptionAndNoOp(t *testing.T) {
	j := newGioJourney(t, Config{DisableAI: true, Locale: i18n.LocaleEN, LoadSample: true})
	ws := j.ws
	before := ws.ctrl.DocumentState()
	j.press("H", key.ModShortcut)
	m := ws.search
	m.find.SetText("HẢI ĐĂNG")
	j.frame()
	j.click(t, ws.t("search.case"))
	j.click(t, ws.t("search.preview"))
	finishF06(t, j)
	if !m.matchCase.Value || len(m.hits) != 0 || !strings.Contains(j.text(), ws.t("search.none")) {
		t.Fatalf("case-sensitive result: %s", j.text())
	}
	m.find.SetText("Hải đăng")
	m.replace.SetText("Hải đăng")
	j.frame()
	j.click(t, ws.t("search.preview"))
	finishF06(t, j)
	if len(m.hits) != 1 || m.hits[0].PageIndex != 1 {
		t.Fatalf("case-sensitive exact match: %s", j.text())
	}
	j.click(t, ws.t("search.apply"))
	if ws.hasModal() || ws.ctrl.DocumentState() != before || ws.ctrl.Snapshot().CanUndo || ws.statusMsg != ws.t("search.unchanged") {
		t.Fatal("identical replacement changed document or history")
	}
}
