package appcore

import (
	"errors"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

func focusFixture(t *testing.T) (*Controller, []FocusItem) {
	t.Helper()
	ctrl := NewController(Options{UserDataDir: t.TempDir()})
	t.Cleanup(func() { ctrl.Shutdown() })
	p := makeProjectFixture(t, "A")
	p.Pages[0].Boxes[0].Script = &domain.ScriptFields{Source: "src", Notes: "n0"}
	if _, err := ctrl.Engine.Open(p); err != nil {
		t.Fatal(err)
	}
	return ctrl, ctrl.BuildDialogueFocusItems()
}

func TestFocusPreservesConcurrentChanges(t *testing.T) {
	for _, tc := range []struct {
		name, localText, localNote, draft, note, wantText, wantNote string
		applied                                                     int
		conflict                                                    bool
	}{
		{"untouched", "B", "n1", "A", "n0", "B", "n1", 0, false},
		{"note only", "B", "n0", "A", "n2", "B", "n2", 1, false},
		{"text only", "A", "n1", "C", "n0", "C", "n1", 1, false},
		{"conflicting note", "B", "n1", "A", "n2", "B", "n1", 0, true},
		{"conflicting text", "B", "n1", "C", "n0", "B", "n1", 0, true},
		{"independent note", "B", "n0", "C", "n2", "B", "n2", 1, true},
		{"already applied", "B", "n1", "B", "n1", "B", "n1", 0, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c, items := focusFixture(t)
			_, before, err := c.Engine.Apply(c.Engine.Snapshot().State.Revision, document.FuncCommand{Fn: func(p *domain.Project) error {
				b := &p.Pages[0].Boxes[0]
				b.Text, b.Script.Notes = tc.localText, tc.localNote
				return nil
			}})
			if err != nil {
				t.Fatal(err)
			}
			items[0].DraftText, items[0].Note = tc.draft, tc.note
			n, locked, err := c.CommitDialogueFocus(items)
			after := c.Engine.Snapshot()
			b := after.Project.Pages[0].Boxes[0]
			if n != tc.applied || locked != 0 || (err != nil) != tc.conflict || b.Text != tc.wantText || b.Script.Notes != tc.wantNote {
				t.Fatalf("applied %d locked %d err %v text %q note %q", n, locked, err, b.Text, b.Script.Notes)
			}
			if n == 0 && after.State != before.State {
				t.Fatal("spurious history")
			}
			if n != 0 {
				undo, ok := c.Engine.Undo()
				b = undo.Project.Pages[0].Boxes[0]
				if !ok || b.Text != tc.localText || b.Script.Notes != tc.localNote {
					t.Fatal("undo lost manual edits")
				}
			}
		})
	}
}

func TestFocusRejectsReopenedGeneration(t *testing.T) {
	c, items := focusFixture(t)
	items[0].DraftText = "C"
	before, err := c.Engine.Open(*c.Engine.Snapshot().Project)
	if err != nil {
		t.Fatal(err)
	}
	if n, _, err := c.CommitDialogueFocus(items); n != 0 || !errors.Is(err, domain.ErrStaleRevision) {
		t.Fatalf("n=%d err=%v", n, err)
	}
	if after := c.Engine.Snapshot(); after.State != before.State || after.CanUndo {
		t.Fatal("reopened document changed")
	}
}

func TestFocusReportsFieldConflictsAndSkippedRows(t *testing.T) {
	c, items := focusFixture(t)
	_, before, err := c.Engine.Apply(c.Engine.Snapshot().State.Revision, document.FuncCommand{Fn: func(p *domain.Project) error {
		b := &p.Pages[0].Boxes[0]
		b.Script.Notes = "manual"
		b.Script.Status = "draft"
		return nil
	}})
	if err != nil {
		t.Fatal(err)
	}
	items[0].Note = "conflict"
	items[0].PageIndex = 100 // stale display index must not affect identity
	missing, rejected := items[0], items[0]
	missing.BoxID = "deleted"
	rejected.Status = "rejected"
	r, err := c.CommitDialogueFocusDetailed([]FocusItem{rejected, items[0], missing})
	if err != nil || r.Applied != 0 || r.Missing != 1 || r.Rejected != 1 || r.NoOp != 0 || r.Locked != 0 || len(r.Conflicts) != 1 || r.Conflicts[0] != (FocusConflict{Index: 1, Note: true}) {
		t.Fatalf("report %+v err %v", r, err)
	}
	if c.Engine.Snapshot().State != before.State {
		t.Fatal("conflicts created history")
	}
	items[0].Note = "manual"
	if r, err := c.CommitDialogueFocusDetailed(items); err != nil || r.NoOp != 1 || r.Applied != 0 {
		t.Fatalf("report %+v err %v", r, err)
	}
	refreshed := c.BuildDialogueFocusItems()
	refreshed[0].Note = "new note"
	if r, err := c.CommitDialogueFocusDetailed(refreshed); err != nil || r.Applied != 1 {
		t.Fatalf("report %+v err %v", r, err)
	}
	if c.Engine.Snapshot().Project.Pages[0].Boxes[0].Script.Status != "draft" {
		t.Fatal("note edit overwrote unrelated status")
	}
}

func TestFocusLockedNoteAndRollback(t *testing.T) {
	c, items := focusFixture(t)
	items[0].Note = "changed"
	if r, err := c.CommitDialogueFocusDetailed(append(items, items[0])); !errors.Is(err, document.ErrDuplicateID) || r.Applied != 0 || c.Engine.Snapshot().CanUndo {
		t.Fatalf("report %+v err %v", r, err)
	}
	_, before, err := c.Engine.Apply(c.Engine.Snapshot().State.Revision, document.ToggleLayerLockCommand{PageIndex: 0, LayerIndex: 2})
	if err != nil {
		t.Fatal(err)
	}
	if r, err := c.CommitDialogueFocusDetailed(items); !errors.Is(err, domain.ErrLayerLocked) || r.Locked != 1 || r.Applied != 0 {
		t.Fatalf("report %+v err %v", r, err)
	}
	if c.Engine.Snapshot().State != before.State {
		t.Fatal("locked note edit created history")
	}
}
