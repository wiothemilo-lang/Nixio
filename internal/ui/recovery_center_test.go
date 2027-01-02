package ui

import (
	"bytes"
	"image"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"gioui.org/io/key"

	"github.com/wiothemilo-lang/Nixio/internal/appcore"
	"github.com/wiothemilo-lang/Nixio/internal/i18n"
	"github.com/wiothemilo-lang/Nixio/internal/storage"
)

func TestRecoveryCenterKeyboardSelectionInvalidatesPreviewAndOpensOriginal(t *testing.T) {
	for _, locale := range i18n.SupportedLocales {
		t.Run(string(locale), func(t *testing.T) {
			j := newGioJourney(t, Config{DisableAI: true, Locale: locale})
			j.scale, j.size = 1.5, image.Pt(1366, 768)
			j.frame()
			ws, c := j.ws, j.ws.ctrl
			j.press("R", key.ModShortcut|key.ModShift)
			j.waitDialog(t)
			if !strings.Contains(j.text(), ws.t("recovery.empty")) || strings.Contains(j.text(), ws.t("recovery.create")) {
				t.Fatal("invalid empty state", j.text())
			}
			j.press(key.NameEscape, 0)
			p := BuildOfflineSampleProject()
			path := filepath.Join(t.TempDir(), "原稿-cũ.khungthoai")
			if _, err := c.OpenNewProject(p, false); err != nil {
				t.Fatal(err)
			}
			if _, err := c.SaveProject(path); err != nil {
				t.Fatal(err)
			}
			if _, err := c.SaveRecoverySnapshot(); err != nil {
				t.Fatal(err)
			}
			if _, err := c.CloseDocument(false); err != nil {
				t.Fatal(err)
			}
			j.frame()
			j.click(t, ws.t("recovery.title"))
			j.waitDialog(t)
			j.click(t, ws.t("recovery.verify"))
			j.waitDialog(t)
			if !strings.Contains(j.text(), ws.t("recovery.restore")) {
				t.Fatal("snapshot missing")
			}
			j.press(key.NameDownArrow, 0)
			if strings.Contains(j.text(), ws.t("recovery.restore")) || strings.Contains(j.text(), "SHA-256") || !strings.Contains(j.text(), ws.t("recovery.file_hint")) {
				t.Fatal("selection reused the prior ticket", j.text())
			}
			j.click(t, ws.t("recovery.verify"))
			j.waitDialog(t)
			j.click(t, ws.t("recovery.open"))
			j.waitDialog(t)
			if ws.hasModal() || c.ActivePath() != path || c.DocumentState().ProjectID != p.ProjectID || c.DocKind() != appcore.DocFile {
				t.Fatal("wrong original opened", j.text())
			}
		})
	}
}

func TestRecoveryCenterCancelQueuedSaveAndRejectCorruption(t *testing.T) {
	j := newGioJourney(t, Config{DisableAI: true, LoadSample: true, Locale: i18n.LocaleEN})
	c := j.ws.ctrl
	j.click(t, "A+")
	j.press("R", key.ModShortcut|key.ModShift)
	j.waitDialog(t)
	before := c.DocumentState()
	c.Scheduler.Pause()
	j.click(t, "Create snapshot")
	if j.ws.dialogTask == nil {
		t.Fatal("save did not go through the worker queue")
	}
	j.press(key.NameEscape, 0)
	c.Scheduler.Resume()
	j.waitDialog(t)
	if rows, err := c.ListRecovery(t.Context()); err != nil || len(rows) != 0 || j.ws.hasModal() || c.DocumentState() != before {
		t.Fatal("canceled snapshot committed", err)
	}
	id, err := c.SaveRecoverySnapshot()
	if err != nil {
		t.Fatal(err)
	}
	path, err := c.Catalog.Resolve(before.ProjectID, id, false)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Truncate(path, 14); err != nil {
		t.Fatal(err)
	}
	j.press("R", key.ModShortcut|key.ModShift)
	j.waitDialog(t)
	j.click(t, "Verify integrity")
	j.waitDialog(t)
	if !strings.Contains(j.text(), j.ws.t("recovery.unavailable")) || strings.Contains(j.text(), "Restore as copy") || !c.DocumentState().SameRevision(before) {
		t.Fatal("damaged file accepted", j.text())
	}
}

func TestRecoveryCenterHeaderDoesNotCallAPathlessCopySaved(t *testing.T) {
	j := newGioJourney(t, Config{DisableAI: true, Locale: i18n.LocaleEN})
	if _, err := j.ws.ctrl.OpenNewProject(BuildOfflineSampleProject(), false); err != nil {
		t.Fatal(err)
	}
	j.frame()
	if !strings.Contains(j.text(), j.ws.t("status.dirty")) {
		t.Fatal("a clean history with no manual destination is shown as saved")
	}
}

func TestRecoveryCenterSurvivesRestartAndNeverSavesOverTheOriginal(t *testing.T) {
	dir := t.TempDir()
	old := newGioJourney(t, Config{UserDataDir: dir, DisableAI: true, Locale: i18n.LocaleEN, LoadSample: true})
	path := filepath.Join(dir, "Chương １２.khungthoai")
	if _, err := old.ws.ctrl.SaveProject(path); err != nil {
		t.Fatal(err)
	}
	original, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	old.click(t, "A+")
	edited := old.ws.ctrl.Snapshot()
	old.press("R", key.ModShortcut|key.ModShift)
	old.waitDialog(t)
	if !old.ws.hasModal() || !strings.Contains(old.text(), "Recovery center") {
		t.Fatal("no native route to save or inspect a recovery snapshot")
	}
	old.click(t, "Create snapshot")
	old.waitDialog(t)
	state := old.ws.ctrl.DocumentState()
	if state.RecoveryStatus != "verified" || !state.Dirty || state.SavedRevision != edited.State.SavedRevision || state.RecoveredRevision != edited.State.Revision {
		t.Fatalf("snapshot advanced the manual save boundary: %+v", state)
	}
	old.click(t, "Pin snapshot")
	old.waitDialog(t)
	old.ws.Close()

	j := newGioJourney(t, Config{UserDataDir: dir, DisableAI: true, Locale: i18n.LocaleEN})
	j.click(t, "Recovery center")
	j.waitDialog(t)
	if !strings.Contains(j.text(), "Unpin snapshot") || !strings.Contains(j.text(), filepath.Base(path)) || strings.Contains(j.text(), dir) {
		t.Fatalf("lost the pinned recovery entry or exposed its path: %s", j.text())
	}
	j.click(t, "Verify integrity")
	j.waitDialog(t)
	if !strings.Contains(j.text(), "SHA-256") || !strings.Contains(j.text(), "2 pages") {
		t.Fatalf("missing verified preview: %s", j.text())
	}
	j.click(t, "Restore as copy")
	j.waitDialog(t)
	c := j.ws.ctrl
	restored := c.Snapshot()
	if j.ws.hasModal() || c.DocKind() != appcore.DocNewUnsaved || c.ActivePath() != "" || restored.CanUndo || restored.State.ProjectID == edited.State.ProjectID || restored.Project.Pages[0].Boxes[0].Size != edited.Project.Pages[0].Boxes[0].Size {
		t.Fatalf("restored document was not a detached copy: %+v", restored.State)
	}
	if !strings.Contains(j.text(), j.ws.t("status.dirty")) {
		t.Fatal("the header says a detached copy is already saved")
	}
	j.click(t, "Save")
	if c.ActivePath() == "" || c.ActivePath() == path {
		t.Fatal("save targeted the original")
	}
	if data, err := os.ReadFile(path); err != nil || !bytes.Equal(data, original) {
		t.Fatal("recovery modified the original", err)
	}
}

func TestRecoveryCenterGuardRechecksSnapshotAfterPrompt(t *testing.T) {
	j := newGioJourney(t, Config{DisableAI: true, LoadSample: true, Locale: i18n.LocaleEN})
	c := j.ws.ctrl
	id, err := c.SaveRecoverySnapshot()
	if err != nil {
		t.Fatal(err)
	}
	j.click(t, "A+")
	before := c.Snapshot()
	j.press("R", key.ModShortcut|key.ModShift)
	j.waitDialog(t)
	j.click(t, "Verify integrity")
	j.waitDialog(t)
	j.click(t, "Restore as copy")
	if !c.HasPendingTransition() {
		t.Fatal("missing dirty prompt")
	}
	j.click(t, "Cancel")
	if c.HasPendingTransition() || !j.ws.hasModal() || c.DocumentState() != before.State {
		t.Fatal("cancel lost recovery or document state")
	}
	j.click(t, "Restore as copy")
	path, err := c.Catalog.Resolve(before.State.ProjectID, id, false)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = storage.WriteProjectAtomic(path, *before.Project, "", false); err != nil {
		t.Fatal(err)
	}
	j.click(t, "Discard")
	j.waitDialog(t)
	if c.DocumentState() != before.State || !strings.Contains(j.text(), j.ws.t("recovery.changed")) {
		t.Fatalf("a different snapshot replaced the user's edit: %s", j.text())
	}
	j.press(key.NameEscape, 0)
	if strings.Contains(j.text(), "Restore as copy") {
		t.Fatal("a failed preview is still actionable")
	}
	j.press(key.NameEscape, 0)
	if j.ws.hasModal() || c.DocumentState() != before.State {
		t.Fatal("close did not preserve the active chapter")
	}
}
