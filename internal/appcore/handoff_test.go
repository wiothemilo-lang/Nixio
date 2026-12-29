package appcore

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/storage"
)

func TestHandoffProfilesUseTheReviewedRevisionAndOnlySelectedResources(t *testing.T) {
	c := NewController(Options{DisableAI: true, UserDataDir: t.TempDir()})
	t.Cleanup(c.Shutdown)
	dir := t.TempDir()
	p := makeProjectFixture(t, "検証 • giữ nguyên")
	p.Pages[0].Boxes[0].Font = "Mali"
	if _, err := c.OpenNewProject(p, false); err != nil {
		t.Fatal(err)
	}
	base := c.Snapshot()
	profiles := HandoffProfiles()
	if len(profiles) != len(storage.HandoffProfiles) {
		t.Fatal("profile list drift")
	}
	for _, opt := range profiles {
		path := filepath.Join(dir, opt.Kind+".zip")
		if err := c.ExportHandoff(t.Context(), base.State, path, opt); err != nil {
			t.Fatalf("%s: %v", opt.Kind, err)
		}
		got, err := storage.ReadHandoff(t.Context(), path, nil)
		defaults := storage.HandoffProfiles[opt.Kind]
		if err != nil || got.Manifest.Kind != opt.Kind || got.Project.ProjectID != p.ProjectID || got.Extras.Series != nil ||
			(got.Extras.QA != nil) != slices.Contains(defaults, "qa") || (got.Extras.Script != nil) != slices.Contains(defaults, "script") || (got.Extras.Fonts != nil) != slices.Contains(defaults, "fonts") {
			t.Fatalf("profile %q included unrequested entries or lost data: %v", opt.Kind, err)
		}
	}
	if !reflect.DeepEqual(c.Snapshot(), base) {
		t.Fatal("export changed the document or its save boundary")
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	path := filepath.Join(dir, "unused.zip")
	if err := c.ExportHandoff(ctx, base.State, path, profiles[0]); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled export: %v", err)
	}
	editFirstDialogue(t, c, "manual")
	if err := c.ExportHandoff(t.Context(), base.State, path, profiles[0]); !errors.Is(err, domain.ErrStaleRevision) {
		t.Fatalf("stale export: %v", err)
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unexpected output: %v", err)
	}
}

func TestHandoffCopyStaysDetachedAndRefusesStalePublication(t *testing.T) {
	dir := t.TempDir()
	c := NewController(Options{DisableAI: true, UserDataDir: dir})
	t.Cleanup(c.Shutdown)
	path := filepath.Join(dir, "archive.zip")
	original := makeProjectFixture(t, "reviewed text")
	if _, err := storage.WriteHandoffAtomic(t.Context(), path, original, storage.HandoffOptions{Kind: "backup"}); err != nil {
		t.Fatal(err)
	}
	if _, err := c.OpenNewProject(makeProjectFixture(t, "current"), false); err != nil {
		t.Fatal(err)
	}
	view, err := VerifyHandoff(t.Context(), path)
	if err != nil || len(view.Files) != 1 || view.Pages != 1 || view.Kind != "backup" {
		t.Fatalf("review failed: %v", err)
	}
	before := editFirstDialogue(t, c, "unsaved")
	if _, err := c.RequestHandoffCopy(before.State, view); !errors.Is(err, ErrNeedsConfirmation) {
		t.Fatal(err)
	}
	view.Files[0].Name = "bad"
	load, err := c.ConfirmChapter(false, "")
	if err != nil {
		t.Fatal(err)
	}
	prepared, err := load.Prepare(t.Context())
	if err != nil || !reflect.DeepEqual(c.Snapshot(), before) || prepared.project.ProjectID == original.ProjectID || !domain.IsUUID(prepared.project.ProjectID) {
		t.Fatalf("copy retained source identity or replaced unsaved edits: %v", err)
	}
	latest := editFirstDialogue(t, c, "new edit during load")
	if _, err := c.OpenPrepared(t.Context(), prepared); !errors.Is(err, domain.ErrStaleRevision) || !reflect.DeepEqual(c.Snapshot(), latest) {
		t.Fatalf("newer edits were lost: %v", err)
	}
}
