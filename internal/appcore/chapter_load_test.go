package appcore

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/storage"
)

func TestChapterLoadOnlyPublishesOnExplicitCommit(t *testing.T) {
	var resets int
	c := NewController(Options{DisableAI: true, UserDataDir: t.TempDir(), OnReset: func() { resets++ }})
	t.Cleanup(c.Shutdown)
	path := filepath.Join(t.TempDir(), "あ １２.png")
	writeImportFixture(t, path, importFixturePNG(t, 24, 1))
	plan, err := PlanSmartImport([]string{path})
	if err != nil {
		t.Fatal(err)
	}
	start := c.Snapshot()
	load, err := c.RequestImport(start.State, plan, "ltr", false)
	if err != nil {
		t.Fatal(err)
	}
	plan.Items[0].Hash = "edited-by-view"
	ready, err := load.Prepare(t.Context())
	if err != nil || !reflect.DeepEqual(start, c.Snapshot()) || resets != 0 {
		t.Fatalf("preparation published a chapter: %v", err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err = c.OpenPrepared(ctx, ready); !errors.Is(err, context.Canceled) || resets != 0 {
		t.Fatalf("canceled publication: %v", err)
	}
	other := NewController(Options{DisableAI: true, UserDataDir: t.TempDir()})
	t.Cleanup(other.Shutdown)
	if _, err = other.OpenPrepared(t.Context(), ready); !errors.Is(err, domain.ErrStaleRevision) {
		t.Fatalf("foreign chapter accepted: %v", err)
	}
	next, err := c.OpenPrepared(t.Context(), ready)
	if err != nil || resets != 1 || len(next.Project.Pages) != 1 || next.Project.Settings["direction"] != "ltr" || c.DocKind() != DocNewUnsaved || c.ActivePath() != "" {
		t.Fatalf("incorrect chapter: %v, %d", err, resets)
	}
	if _, err = c.OpenPrepared(t.Context(), ready); !errors.Is(err, domain.ErrStaleRevision) || resets != 1 {
		t.Fatalf("replayed publication: %v", err)
	}
}

func TestChapterLoadDefersIOUntilConfirmationAndFencesPreparedData(t *testing.T) {
	c := NewController(Options{DisableAI: true, UserDataDir: t.TempDir()})
	t.Cleanup(c.Shutdown)
	if _, err := c.OpenNewProject(makeProjectFixture(t, "old"), false); err != nil {
		t.Fatal(err)
	}
	before := editFirstDialogue(t, c, "new")
	path := filepath.Join(t.TempDir(), "first.png")
	writeImportFixture(t, path, importFixturePNG(t, 32, 1))
	plan, err := PlanSmartImport([]string{path})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = c.RequestImport(before.State, plan, "rtl", false); !errors.Is(err, ErrNeedsConfirmation) {
		t.Fatal(err)
	}
	pt := c.PendingTransition()
	if pt == nil || pt.Project != nil || pt.staged != nil || !reflect.DeepEqual(before, c.Snapshot()) {
		t.Fatal("retained source payload or changed old chapter")
	}
	writeImportFixture(t, path, importFixturePNG(t, 32, 2))
	load, err := c.ConfirmChapter(false, "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = load.Prepare(t.Context()); !errors.Is(err, ErrImportSourceChanged) || !reflect.DeepEqual(before, c.Snapshot()) {
		t.Fatalf("accepted changed source: %v", err)
	}
	c.CancelTransition()
	for _, cancel := range []bool{true, false} {
		plan, err = PlanSmartImport([]string{path})
		if err != nil {
			t.Fatal(err)
		}
		if _, err = c.RequestImport(c.DocumentState(), plan, "rtl", false); !errors.Is(err, ErrNeedsConfirmation) {
			t.Fatal(err)
		}
		saved := filepath.Join(t.TempDir(), "saved.khungthoai")
		load, err = c.ConfirmChapter(!cancel, saved)
		if err != nil {
			t.Fatal(err)
		}
		ready, err := load.Prepare(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		if cancel {
			c.CancelTransition()
		} else {
			p, err := storage.ReadProjectFile(saved, false)
			if err != nil || p.Pages[0].Boxes[0].Text != "new" || c.DocumentState().Dirty {
				t.Fatalf("save first lost text: %v", err)
			}
			before = editFirstDialogue(t, c, "newer than confirmation")
		}
		if _, err = c.OpenPrepared(t.Context(), ready); !errors.Is(err, domain.ErrStaleRevision) || !reflect.DeepEqual(before, c.Snapshot()) {
			t.Fatalf("stale commit replaced document: %v", err)
		}
	}
}

func TestSmartImportSplitRequiresExplicitSelectionAndKeepsOrder(t *testing.T) {
	var p SmartImportPlan
	for i := range domain.ProjectPageLimit*2 + 2 {
		p.Items = append(p.Items, ImportCandidate{Name: fmt.Sprint(i), Skip: i == 1})
	}
	if p.SelectedCount() != 101 || p.ChapterCount() != 3 {
		t.Fatal("wrong split")
	}
	for _, bad := range []int{-1, 3, 1 << 30} {
		if _, err := p.Chapter(bad); !errors.Is(err, ErrImportPageLimit) {
			t.Fatalf("invalid batch %d: %v", bad, err)
		}
	}
	var names []string
	for i := range p.ChapterCount() {
		part, err := p.Chapter(i)
		if err != nil || len(part.Items) != min(domain.ProjectPageLimit, p.SelectedCount()-i*domain.ProjectPageLimit) {
			t.Fatalf("invalid part %d: %v", i, err)
		}
		for _, v := range part.Items {
			names = append(names, v.Name)
		}
		part.Items[0].Name = "edited"
	}
	if p.Items[0].Name != "0" || len(names) != 101 || names[0] != "0" || names[1] != "2" || names[100] != "101" {
		t.Fatalf("duplicate or missing input: %v", names)
	}
	if _, err := (SmartImportPlan{}).Chapter(0); !errors.Is(err, ErrNoImportableImages) {
		t.Fatal(err)
	}
}
