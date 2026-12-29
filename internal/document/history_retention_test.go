package document

import (
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

func TestHistoryReleasesRemovedSnapshots(t *testing.T) {
	for _, op := range []string{"undo", "redo", "jump-back", "jump-forward"} {
		t.Run(op, func(t *testing.T) {
			h := NewEditHistory(4)
			var versions [5]domain.Project
			var ids [4]string
			for i := range versions {
				versions[i] = sampleProject()
				versions[i].Pages[0].ImageBytes[8] = byte(i)
				if i < len(ids) {
					ids[i] = h.Record(&versions[i], HistoryMeta{Kind: "retouch"}).ID
				}
			}
			live := &versions[4]
			if op == "redo" || op == "jump-forward" {
				live = h.Undo(h.Undo(h.Undo(live)))
			}
			var removed []historyEntry
			var want int
			switch op {
			case "undo":
				removed, want = h.past[3:], 3
				live = h.Undo(live)
			case "redo":
				removed, want = h.future[2:], 2
				live = h.Redo(live)
			case "jump-back":
				removed, want = h.past[1:], 1
				live, _ = h.Jump(ids[1], live)
			case "jump-forward":
				removed, want = h.future[1:], 3
				live, _ = h.Jump(ids[3], live)
			}
			// Keep an alias across the reslice so reducing cap cannot hide stale slots.
			for i, entry := range removed {
				if entry != (historyEntry{}) {
					t.Errorf("removed slot %d retains action %q", i, entry.ID)
				}
			}
			check := func(pos int) {
				t.Helper()
				if live == nil || len(h.past) != pos || h.Size() != len(ids) ||
					&live.Pages[0].ImageBytes[0] != &versions[pos].Pages[0].ImageBytes[0] {
					t.Fatalf("wrong playhead or shared image at position %d", pos)
				}
			}
			check(want)
			for pos := want - 1; pos >= 0; pos-- {
				live = h.Undo(live)
				check(pos)
			}
			for pos := 1; pos <= len(ids); pos++ {
				live = h.Redo(live)
				check(pos)
			}
		})
	}
}

func TestHistoryDropsDetachedBranchesAndClearsBothStacks(t *testing.T) {
	h := NewEditHistory(2)
	// Reserve room for the third edit so eviction reuses the backing array.
	h.past = make([]historyEntry, 0, 3)
	p := sampleProject()
	first := h.Record(&p, HistoryMeta{})
	h.Record(&p, HistoryMeta{})
	oldest := &h.past[0]
	branch := h.Record(&p, HistoryMeta{})
	if h.baseID != first.ID || h.Size() != 2 || h.past[0].ID == first.ID {
		t.Fatal("count eviction lost the retained boundary")
	}
	if *oldest != (historyEntry{}) {
		t.Error("eviction retained a snapshot in the backing array")
	}
	live := h.Undo(&p)
	h.Record(live, HistoryMeta{})
	if h.future != nil || h.Redo(&p) != nil || CheckUndoToken(h, branch, false, false, false).Reason != "missing" {
		t.Fatal("discarded branch remains reachable")
	}
	h.Undo(&p)
	if !h.CanUndo() || !h.CanRedo() {
		t.Fatal("expected snapshots on both stacks")
	}
	h.Clear()
	if h.past != nil || h.future != nil || h.Undo(&p) != nil || h.Redo(&p) != nil {
		t.Fatal("Clear retained history")
	}
}
