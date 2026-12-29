package ui

import (
	"bytes"
	"context"
	"fmt"
	"image"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"gioui.org/io/key"

	"github.com/wiothemilo-lang/Nixio/internal/appcore"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/i18n"
	"github.com/wiothemilo-lang/Nixio/internal/storage"
)

func (j *gioJourney) waitDialog(t *testing.T) {
	t.Helper()
	deadline := time.Now().Add(30 * time.Second)
	for j.ws.dialogTask != nil {
		if time.Now().After(deadline) {
			t.Fatal("dialog task did not terminate")
		}
		j.frame()
	}
	j.frame()
}

func TestChapterBuilderDoesNotImportBeforeReview(t *testing.T) {
	dir := t.TempDir()
	for name, raw := range map[string][]byte{"１２.png": RenderSyntheticMangaPage(200, 240, 1), "02.png": RenderSyntheticMangaPage(208, 240, 2), "copy.png": RenderSyntheticMangaPage(200, 240, 1), "bad.png": []byte("not a scan")} {
		if err := os.WriteFile(filepath.Join(dir, name), raw, 0600); err != nil {
			t.Fatal(err)
		}
	}
	j := newGioJourney(t, Config{DisableAI: true, Locale: i18n.LocaleEN})
	j.ws.pathEditor.SetText(dir)
	j.frame()
	before := j.ws.ctrl.DocumentState()
	j.click(t, "New Chapter")
	if j.ws.ctrl.DocKind() != appcore.DocNone || j.ws.ctrl.DocumentState() != before || !j.ws.hasModal() {
		t.Fatalf("New Chapter silently applied before review: %s", j.ws.statusMsg)
	}
	j.press(key.NameEscape, 0)
	if j.ws.hasModal() || j.ws.ctrl.DocumentState() != before {
		t.Fatal("cancel lost the current chapter")
	}
}

func TestDirtyPromptSaveAndContinueOnUntitledSample(t *testing.T) {
	dir := t.TempDir()
	j := newGioJourney(t, Config{DisableAI: true, Locale: i18n.LocaleEN, LoadSample: true, UserDataDir: dir})
	j.click(t, "A+")
	edited := j.ws.ctrl.Snapshot()
	j.click(t, "NIXIO")
	j.click(t, "Save & Continue")
	j.waitDialog(t)
	if strings.Contains(j.ws.statusMsg, "ERR_SAVE_DESTINATION_REQUIRED") {
		t.Fatalf("no way to save an untitled document: %s", j.ws.statusMsg)
	}
	if j.ws.ctrl.DocKind() != appcore.DocNone || j.ws.hasModal() || j.ws.ctrl.ActivePath() != "" {
		t.Fatalf("save did not return to Home: %s", j.ws.statusMsg)
	}
	path := filepath.Join(dir, "saves", "sample-practice-"+edited.State.ProjectID+domain.ProjectExtension)
	got, err := storage.ReadProjectFile(path, false)
	if err != nil || got.ProjectID != edited.State.ProjectID || got.Pages[0].Boxes[0].Size != edited.Project.Pages[0].Boxes[0].Size {
		t.Fatalf("did not save the edited sample: %v", err)
	}
}

func TestChapterBuilderUsesReviewedOrderingAndRechecksSource(t *testing.T) {
	dir := t.TempDir()
	for _, pair := range []struct {
		name string
		seed int
	}{{"第１０.png", 10}, {"第２.png", 2}, {"第１１.png", 2}} {
		if err := os.WriteFile(filepath.Join(dir, pair.name), RenderSyntheticMangaPage(190+pair.seed, 250, pair.seed), 0600); err != nil {
			t.Fatal(err)
		}
	}
	j := newGioJourney(t, Config{DisableAI: true, Locale: i18n.LocaleEN})
	j.press("I", key.ModShortcut)
	m := j.ws.importer
	if m == nil {
		t.Fatal("no import route")
	}
	m.path.SetText(dir)
	j.frame()
	j.click(t, "Scan pages")
	j.waitDialog(t)
	if m.preview == nil || len(m.rows) != 3 || m.plan.Items[0].Name != "第２.png" || m.plan.SelectedCount() != 2 || !m.plan.Items[2].Skip {
		t.Fatalf("invalid review: %s", j.text())
	}
	j.click(t, "3 · 第１１.png · Skipped · Duplicate")
	j.waitDialog(t)
	j.click(t, "Keep page")
	j.click(t, "Move up")
	j.click(t, "Right to left")
	if m.plan.SelectedCount() != 3 || m.plan.Items[1].Name != "第１１.png" || !m.ltr {
		t.Fatalf("changes missing: %s", j.text())
	}
	if err := os.WriteFile(filepath.Join(dir, "第１０.png"), []byte("changed"), 0600); err != nil {
		t.Fatal(err)
	}
	j.click(t, "Create chapter")
	j.waitDialog(t)
	if j.ws.ctrl.DocKind() != appcore.DocNone || j.ws.importer == nil || !strings.Contains(j.text(), j.ws.t("import.changed")) {
		t.Fatalf("changed source opened or not explained: %s", j.text())
	}
	j.click(t, "Scan pages")
	j.waitDialog(t)
	if !strings.Contains(j.text(), "第１０.png · Damaged image") {
		t.Fatalf("corrupt file omitted without a warning: %s", j.text())
	}
	j.click(t, "2 · 第１１.png · Skipped · Duplicate")
	j.waitDialog(t)
	j.click(t, "Keep page")
	j.click(t, "Reverse order")
	j.click(t, "Create chapter")
	j.waitDialog(t)
	snap := j.ws.ctrl.Snapshot()
	if j.ws.hasModal() || j.ws.ctrl.DocKind() != appcore.DocNewUnsaved || len(snap.Project.Pages) != 2 || snap.Project.Pages[0].Name != "第１１.png" || snap.Project.Pages[1].Name != "第２.png" || snap.Project.Settings["direction"] != "ltr" || snap.CanUndo || snap.State.Dirty {
		t.Fatalf("did not apply reviewed chapter: %s", j.ws.statusMsg)
	}
}

func TestChapterBuilderChoosesLastPartWithoutSilentDrop(t *testing.T) {
	dir := t.TempDir()
	for i := range domain.ProjectPageLimit + 1 {
		img := image.NewGray(image.Rect(0, 0, 2, 2))
		img.Pix[0] = byte(i)
		var raw bytes.Buffer
		if err := png.Encode(&raw, img); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, fmt.Sprintf("page-%d.png", i+1)), raw.Bytes(), 0600); err != nil {
			t.Fatal(err)
		}
	}
	j := newGioJourney(t, Config{DisableAI: true, Locale: i18n.LocaleVI})
	j.scale = 1.5
	j.ws.pathEditor.SetText(dir)
	j.frame()
	j.click(t, j.ws.t("menu.new_chapter"))
	j.waitDialog(t)
	m := j.ws.importer
	if m == nil || m.chapter != -1 || m.plan.ChapterCount() != 2 {
		t.Fatalf("missing split guard: %s", j.text())
	}
	j.click(t, fmt.Sprintf(j.ws.t("import.select_part"), 2))
	j.waitDialog(t)
	j.click(t, fmt.Sprintf(j.ws.t("import.part"), 1, 2))
	j.waitDialog(t)
	j.click(t, j.ws.t("import.create"))
	j.waitDialog(t)
	pages := j.ws.ctrl.Snapshot().Project.Pages
	if len(pages) != 1 || pages[0].Name != fmt.Sprintf("page-%d.png", domain.ProjectPageLimit+1) {
		t.Fatalf("unexpected split result: %d pages · %s", len(pages), j.text())
	}
}

func TestChapterBuilderCancelSuppressesLateResult(t *testing.T) {
	j := newGioJourney(t, Config{DisableAI: true, Locale: i18n.LocaleJA})
	j.press("I", key.ModShortcut)
	if j.ws.importer == nil {
		t.Fatal("missing dialog")
	}
	called := false
	startDialogTask(j.ws, func(ctx context.Context) (int, error) { <-ctx.Done(); return 1, nil }, func(int, error) { called = true })
	j.press(key.NameEscape, 0)
	j.waitDialog(t)
	if called || j.ws.hasModal() || j.ws.dialogTask != nil || j.ws.ctrl.DocKind() != appcore.DocNone {
		t.Fatal("canceled task published a result")
	}
}

func TestDirtyPromptSaveFailureKeepsConfirmationAndLiveEdit(t *testing.T) {
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "saves"), []byte("unrelated"), 0600); err != nil {
		t.Fatal(err)
	}
	j := newGioJourney(t, Config{DisableAI: true, Locale: i18n.LocaleEN, LoadSample: true, UserDataDir: dir})
	j.click(t, "A+")
	before := j.ws.ctrl.DocumentState()
	j.click(t, "NIXIO")
	j.click(t, "Save & Continue")
	j.waitDialog(t)
	if !j.ws.ctrl.HasPendingTransition() || j.ws.ctrl.DocumentState() != before || !strings.Contains(j.text(), j.ws.t("chapter.save_failed")) {
		t.Fatalf("no actionable save failure or lost edit: %s", j.text())
	}
	j.click(t, "Cancel")
	if j.ws.hasModal() || j.ws.ctrl.DocumentState() != before {
		t.Fatal("cancel after failure lost edit")
	}
	j.click(t, "NIXIO")
	j.click(t, "Discard")
	j.waitDialog(t)
	raw, err := os.ReadFile(filepath.Join(dir, "saves"))
	if err != nil || string(raw) != "unrelated" || j.ws.ctrl.DocKind() != appcore.DocNone || j.ws.hasModal() {
		t.Fatal("discard after retry affected disk")
	}
}
