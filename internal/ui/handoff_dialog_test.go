package ui

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"gioui.org/io/key"

	"github.com/wiothemilo-lang/Nixio/internal/appcore"
	"github.com/wiothemilo-lang/Nixio/internal/i18n"
	"github.com/wiothemilo-lang/Nixio/internal/storage"
)

func TestPortableHandoffPackAndSelectOneFileWithoutOpening(t *testing.T) {
	for _, locale := range i18n.SupportedLocales {
		t.Run(string(locale), func(t *testing.T) {
			dir := t.TempDir()
			j := newGioJourney(t, Config{DisableAI: true, Locale: locale, LoadSample: true})
			j.scale = 1.25
			before := j.ws.ctrl.DocumentState()
			j.press("H", key.ModShortcut|key.ModShift)
			m := j.ws.handoff
			if m == nil || !strings.Contains(j.text(), j.ws.t("handoff.title")) {
				t.Fatal("dialog missing")
			}
			j.click(t, j.ws.t("handoff.outgoing"))
			j.click(t, j.ws.t("handoff.backup"))
			if !m.script.Value || !m.fonts.Value || !m.qa.Value || m.bundles.Value {
				t.Fatal("wrong defaults")
			}
			j.click(t, j.ws.t("handoff.fonts"))
			path := filepath.Join(dir, "bản sao.zip")
			m.export.SetText(path)
			j.frame()
			j.click(t, j.ws.t("handoff.pack"))
			j.waitDialog(t)
			if m.packing || !m.current() || m.view.Kind != "backup" || len(m.view.Files) != 3 {
				t.Fatalf("package does not match selection: %s", j.text())
			}
			for _, f := range m.view.Files {
				if f.Name == "script.json" {
					j.click(t, fmt.Sprintf("%s · %d B", f.Name, f.Size))
				}
			}
			if m.view.Files[m.selected].Name != "script.json" {
				t.Fatal("script missing")
			}
			dest := filepath.Join(dir, "台本.json")
			m.dest.SetText(dest)
			j.frame()
			j.click(t, j.ws.t("handoff.save"))
			j.waitDialog(t)
			if raw, err := os.ReadFile(dest); err != nil || !bytes.Contains(raw, []byte(before.ProjectID)) {
				t.Fatalf("did not copy selected script: %v %s", err, j.text())
			}
			j.click(t, j.ws.t("handoff.save"))
			j.waitDialog(t)
			if !strings.Contains(j.text(), j.ws.t("handoff.exists")) {
				t.Fatalf("collision not explained: %s", j.text())
			}
			m.archive.SetText(path + ".changed")
			j.frame()
			if strings.Contains(j.text(), j.ws.t("handoff.copy")) {
				t.Fatal("changed path can open an old ticket")
			}
			j.press(key.NameEscape, 0)
			if j.ws.hasModal() || j.ws.ctrl.DocumentState() != before {
				t.Fatal("export or cancel changed document")
			}
		})
	}
}

func TestPortableHandoffFromHomeExplainsEmptyAndDamagedPackages(t *testing.T) {
	j := newGioJourney(t, Config{DisableAI: true, Locale: i18n.LocaleVI})
	j.press("K", key.ModShortcut)
	j.ws.paletteEditor.SetText("handoff")
	j.frame()
	j.click(t, j.ws.t("handoff.title")+"  [Ctrl+Shift+H]")
	j.click(t, j.ws.t("handoff.outgoing"))
	if !strings.Contains(j.text(), j.ws.t("handoff.empty")) {
		t.Fatalf("missing empty state: %s", j.text())
	}
	j.click(t, j.ws.t("handoff.incoming"))
	path := filepath.Join(t.TempDir(), "bad.zip")
	if err := os.WriteFile(path, []byte("damaged"), 0600); err != nil {
		t.Fatal(err)
	}
	j.ws.handoff.archive.SetText(path)
	j.frame()
	j.click(t, j.ws.t("handoff.verify"))
	j.waitDialog(t)
	if !strings.Contains(j.text(), j.ws.t("handoff.invalid")) || j.ws.handoff.current() || j.ws.ctrl.DocKind() != appcore.DocNone {
		t.Fatalf("invalid zip accepted or not explained: %s", j.text())
	}
}

func TestPortableHandoffRechecksReviewedZIPAfterDirtyConfirmation(t *testing.T) {
	path := filepath.Join(t.TempDir(), "受け渡し.zip")
	p := BuildOfflineSampleProject()
	write := func(text string) {
		t.Helper()
		p.Pages[0].Boxes[0].Text = text
		if _, err := storage.WriteHandoffAtomic(t.Context(), path, p, storage.HandoffOptions{Kind: "reviewer"}); err != nil {
			t.Fatal(err)
		}
	}
	write("first version")
	j := newGioJourney(t, Config{DisableAI: true, Locale: i18n.LocaleEN, LoadSample: true})
	j.click(t, "A+")
	before := j.ws.ctrl.Snapshot()
	if !before.State.Dirty {
		t.Fatal("fixture requires an unsaved edit")
	}
	j.ws.pathEditor.SetText(path)
	j.press("H", key.ModShortcut|key.ModShift)
	if !j.ws.hasModal() || !strings.Contains(j.text(), "Verify ZIP") {
		t.Fatal("missing native Portable Handoff review and copy route")
	}
	j.click(t, "Verify ZIP")
	j.waitDialog(t)
	if !strings.Contains(j.text(), "chapter.khungthoai") || !strings.Contains(j.text(), "SHA-256") {
		t.Fatalf("no verified inventory: %s", j.text())
	}
	j.click(t, "Open a copy")
	if !j.ws.ctrl.HasPendingTransition() || j.ws.ctrl.DocumentState() != before.State {
		t.Fatal("missing dirty guard")
	}
	j.click(t, "Cancel")
	if j.ws.ctrl.HasPendingTransition() || j.ws.ctrl.DocumentState() != before.State || !j.ws.hasModal() {
		t.Fatal("cancellation discarded review or live chapter")
	}
	j.click(t, "Open a copy")
	write("other version")
	if got, err := storage.ReadHandoff(t.Context(), path, nil); err != nil || got.Project.Pages[0].Boxes[0].Text != "other version" {
		t.Fatalf("replacement must be an independently valid archive: %v", err)
	}
	j.click(t, "Discard")
	j.waitDialog(t)
	if j.ws.ctrl.DocumentState() != before.State || !strings.Contains(j.text(), j.ws.t("handoff.changed")) {
		t.Fatalf("silently opened a different valid archive: %s", j.text())
	}
	j.click(t, "Cancel")
	j.click(t, "Verify ZIP")
	j.waitDialog(t)
	j.click(t, "Open a copy")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	j.click(t, "Save & Continue")
	j.waitDialog(t)
	next := j.ws.ctrl.Snapshot()
	if j.ws.hasModal() || j.ws.ctrl.DocKind() != appcore.DocNewUnsaved || j.ws.ctrl.ActivePath() != "" || next.State.Dirty || next.CanUndo || next.State.ProjectID == p.ProjectID || next.Project.Pages[0].Boxes[0].Text != "other version" {
		t.Fatalf("copy was not detached: %s", j.text())
	}
	if disk, err := os.ReadFile(path); err != nil || !bytes.Equal(raw, disk) {
		t.Fatalf("opening a copy altered the archive: %v", err)
	}
	old, err := storage.ReadProjectFile(filepath.Join(j.ws.ctrl.UserDataDir, "saves", "sample-practice-"+before.State.ProjectID+".khungthoai"), false)
	if err != nil || old.Pages[0].Boxes[0].Size != before.Project.Pages[0].Boxes[0].Size {
		t.Fatalf("lost the previous edit: %v", err)
	}
}
