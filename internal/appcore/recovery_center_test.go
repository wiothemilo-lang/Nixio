package appcore

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/storage"
)

func TestRecoveryCenterCrashAfterPublication(t *testing.T) {
	const key = "NIXIO_TEST_RECOVERY_CRASH_PROFILE"
	if dir := os.Getenv(key); dir != "" {
		c := NewController(Options{UserDataDir: dir, DisableAI: true})
		for _, saved := range []bool{false, true} {
			if _, err := c.OpenNewProject(makeProjectFixture(t, "manual"), true); err != nil {
				t.Fatal(err)
			}
			if saved {
				if _, err := c.SaveProject(filepath.Join(dir, "manual.khungthoai")); err != nil {
					t.Fatal(err)
				}
			}
			editFirstDialogue(t, c, "published before the crash")
			if _, err := c.SaveRecoverySnapshot(); err != nil || !c.DocumentState().Dirty {
				t.Fatal("save failed or lost the dirty indicator", err)
			}
		}
		// Deliberately bypass shutdown and all deferred cleanup in the child.
		os.Exit(27)
	}
	dir := t.TempDir()
	cmd := exec.CommandContext(t.Context(), os.Args[0], "-test.run=^TestRecoveryCenterCrashAfterPublication$")
	cmd.Env = append(os.Environ(), key+"="+dir)
	out, err := cmd.CombinedOutput()
	var stopped *exec.ExitError
	if !errors.As(err, &stopped) || stopped.ExitCode() != 27 {
		t.Fatalf("unexpected child status: %v %s", err, out)
	}
	c := NewController(Options{UserDataDir: dir, DisableAI: true})
	t.Cleanup(c.Shutdown)
	rows, err := c.ListRecovery(t.Context())
	if err != nil || len(rows) != 3 {
		t.Fatalf("expected two snapshots and one manual file, got %d %v", len(rows), err)
	}
	seen := map[string]bool{}
	for _, row := range rows {
		v, err := c.PreviewRecovery(t.Context(), row)
		if err != nil {
			t.Fatal(err)
		}
		load, err := c.RequestRecovery(c.DocumentState(), v)
		if err != nil {
			t.Fatal(err)
		}
		prepared, err := load.Prepare(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		got, err := c.OpenPrepared(t.Context(), prepared)
		if err != nil {
			t.Fatal(err)
		}
		text := got.Project.Pages[0].Boxes[0].Text
		if row.Original {
			if text != "manual" || c.ActivePath() == "" {
				t.Fatal("manual revision changed")
			}
		} else {
			if text != "published before the crash" || c.ActivePath() != "" || got.State.ProjectID == row.ProjectID {
				t.Fatal("snapshot lost data or adopted the old identity")
			}
			seen[row.ProjectID] = true
		}
	}
	if len(seen) != 2 {
		t.Fatal("one project shadowed the other")
	}
}

func TestRecoveryCenterPartialCatalogDoesNotExposeBrokenPathsOrAcceptAnEditedTicket(t *testing.T) {
	dir := t.TempDir()
	c := NewController(Options{UserDataDir: dir, DisableAI: true})
	t.Cleanup(c.Shutdown)
	for i := range 2 {
		snap, err := c.OpenNewProject(makeProjectFixture(t, "test"), false)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := c.SaveRecoverySnapshot(); err != nil {
			t.Fatal(err)
		}
		if i == 0 {
			if err := os.WriteFile(filepath.Join(dir, "projects", snap.State.ProjectID, "metadata.json"), []byte("{"), 0600); err != nil {
				t.Fatal(err)
			}
		}
	}
	base := c.DocumentState()
	rows, err := c.ListRecovery(t.Context())
	if !errors.Is(err, ErrRecoveryUnavailable) || strings.Contains(err.Error(), dir) || len(rows) != 1 || rows[0].ProjectID != base.ProjectID {
		t.Fatal("partial catalog unavailable", err)
	}
	v, err := c.PreviewRecovery(t.Context(), rows[0])
	if err != nil {
		t.Fatal(err)
	}
	v.SHA256 = strings.Repeat("0", 64)
	if _, err := c.RequestRecovery(base, v); !errors.Is(err, ErrRecoveryChanged) || c.HasPendingTransition() {
		t.Fatal("edited digest passed", err)
	}
	c.Shutdown()
	if _, err := c.ListRecovery(t.Context()); !errors.Is(err, ErrRecoveryUnavailable) {
		t.Fatal("closed controller accepted an operation", err)
	}
}

func TestRecoveryCenterNeverPublishesAnUnreadableScanAsVerified(t *testing.T) {
	dir := t.TempDir()
	c := NewController(Options{UserDataDir: dir, DisableAI: true})
	t.Cleanup(c.Shutdown)
	p := makeProjectFixture(t, "good")
	if _, err := c.OpenNewProject(p, false); err != nil {
		t.Fatal(err)
	}
	id, err := c.SaveRecoverySnapshot()
	if err != nil {
		t.Fatal(err)
	}
	p.Pages[0].ImageBytes = bytes.Clone(p.Pages[0].ImageBytes)
	p.Pages[0].ImageBytes[len(p.Pages[0].ImageBytes)-1] ^= 1
	if _, err := c.OpenNewProject(p, false); err != nil {
		t.Fatal(err)
	}
	before := editFirstDialogue(t, c, "keep this even if staging fails")
	if bad, err := c.SaveRecoverySnapshot(); err == nil || bad != "" {
		t.Errorf("reported a corrupt scan as a verified snapshot: %s", bad)
	}
	rows, err := c.ListRecovery(t.Context())
	if err != nil || len(rows) != 1 || rows[0].SnapshotID != id {
		t.Fatal("invalid recovery published alongside the prior good copy", err)
	}
	if s := c.DocumentState(); !s.Dirty || !s.SameRevision(before.State) || s.RecoveryStatus != "failed" {
		t.Fatalf("failed verification affected the edit: %+v", s)
	}
}

func TestRecoveryCenterReopensOriginalOrDetachedCopyAcrossSessions(t *testing.T) {
	for _, saved := range []bool{false, true} {
		dir := t.TempDir()
		cfg := Options{UserDataDir: dir, DisableAI: true}
		prior := NewController(cfg)
		t.Cleanup(prior.Shutdown)
		p := makeProjectFixture(t, "original")
		if _, err := prior.OpenNewProject(p, false); err != nil {
			t.Fatal(err)
		}
		path := filepath.Join(dir, "saved.khungthoai")
		var initial []byte
		if saved {
			if _, err := prior.SaveProject(path); err != nil {
				t.Fatal(err)
			}
			initial = readProjectFixtureFile(t, path)
		}
		editFirstDialogue(t, prior, "recovered revision")
		id, err := prior.SaveRecoverySnapshot()
		if err != nil {
			t.Fatal(err)
		}
		prior.Shutdown()
		c := NewController(cfg)
		t.Cleanup(c.Shutdown)
		rows, err := c.ListRecovery(t.Context())
		if err != nil || len(rows) == 0 || rows[0].SnapshotID != id || rows[0].Original || saved != (len(rows) == 2) {
			t.Fatalf("missing snapshot or spurious original: %+v, %v", rows, err)
		}
		for _, item := range rows {
			before := c.DocumentState()
			v, err := c.PreviewRecovery(t.Context(), item)
			if err != nil || v.PageCount != 1 || len(v.SHA256) != 64 || v.Size == 0 || c.DocumentState() != before {
				t.Fatal("invalid preview or unintended open", err)
			}
			load, err := c.RequestRecovery(before, v)
			if err != nil {
				t.Fatal(err)
			}
			prepared, err := load.Prepare(t.Context())
			if err != nil || c.DocumentState() != before {
				t.Fatal("prepare changed the document", err)
			}
			next, err := c.OpenPrepared(t.Context(), prepared)
			if err != nil || next.CanUndo || next.State.Dirty || !bytes.Equal(next.Project.Pages[0].ImageBytes, p.Pages[0].ImageBytes) {
				t.Fatal("invalid replacement", err)
			}
			if item.Original {
				if c.ActivePath() != path || c.DocKind() != DocFile || next.State.ProjectID != p.ProjectID || next.Project.Pages[0].Boxes[0].Text != "original" {
					t.Fatal("did not open the original")
				}
			} else if c.ActivePath() != "" || c.DocKind() != DocNewUnsaved || next.State.ProjectID == p.ProjectID || next.Project.Pages[0].Boxes[0].Text != "recovered revision" {
				t.Fatal("did not create an independent copy")
			}
		}
		if saved && !bytes.Equal(initial, readProjectFixtureFile(t, path)) {
			t.Fatal("a read modified the manual save")
		}
	}
}

func TestRecoveryCenterRefusesStaleOriginalForeignProfileAndCanceledEdits(t *testing.T) {
	dir := t.TempDir()
	c := NewController(Options{UserDataDir: dir, DisableAI: true})
	t.Cleanup(c.Shutdown)
	p := makeProjectFixture(t, "first")
	if _, err := c.OpenNewProject(p, false); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "first.khungthoai")
	if _, err := c.SaveProject(path); err != nil {
		t.Fatal(err)
	}
	rows, err := c.ListRecovery(t.Context())
	if err != nil || len(rows) != 1 || !rows[0].Original {
		t.Fatal("original absent", err)
	}
	original := rows[0]
	v, err := c.PreviewRecovery(t.Context(), original)
	if err != nil {
		t.Fatal(err)
	}
	other := NewController(Options{UserDataDir: t.TempDir(), DisableAI: true})
	t.Cleanup(other.Shutdown)
	if _, err := other.RequestRecovery(other.DocumentState(), v); !errors.Is(err, ErrRecoveryUnavailable) {
		t.Fatal("foreign ticket accepted", err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := c.ListRecovery(ctx); !errors.Is(err, context.Canceled) {
		t.Fatal("canceled listing", err)
	}
	if _, err := c.PreviewRecovery(ctx, original); !errors.Is(err, context.Canceled) {
		t.Fatal("canceled preview", err)
	}
	if _, err := c.SaveRecoveryAt(ctx, c.DocumentState()); !errors.Is(err, context.Canceled) {
		t.Fatal("canceled snapshot published", err)
	}
	if err := c.PinRecovery(t.Context(), original, true); !errors.Is(err, ErrRecoveryUnavailable) {
		t.Fatal("manual save treated as a snapshot", err)
	}
	base := c.DocumentState()
	load, err := c.RequestRecovery(base, v)
	if err != nil {
		t.Fatal(err)
	}
	p.Pages[0].Boxes[0].Text = "another version"
	if _, err := storage.WriteProjectAtomic(path, p, "", false); err != nil {
		t.Fatal(err)
	}
	if _, err := load.Prepare(t.Context()); !errors.Is(err, ErrRecoveryChanged) || c.DocumentState() != base {
		t.Fatal("reviewed original changed without a second confirmation", err)
	}
	if _, err := storage.WriteProjectAtomic(path, makeProjectFixture(t, "wrong owner"), "", false); err != nil {
		t.Fatal(err)
	}
	if _, err := c.PreviewRecovery(t.Context(), original); !errors.Is(err, ErrRecoveryChanged) {
		t.Fatal("different project under the same file name", err)
	}
	editFirstDialogue(t, c, "manual edit")
	if _, err := c.SaveRecoveryAt(t.Context(), base); !errors.Is(err, domain.ErrStaleRevision) {
		t.Fatal("snapshot command silently changed its target", err)
	}
	files, err := os.ReadDir(filepath.Join(dir, "projects", p.ProjectID))
	if err != nil || len(files) != 1 || files[0].Name() != "metadata.json" {
		t.Fatal("unexpected snapshot on failure or cancellation", err)
	}
}
