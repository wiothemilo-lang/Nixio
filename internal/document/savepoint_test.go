package document

import "testing"

func TestSavedBoundary(t *testing.T) {
	e := NewEngine()
	base, err := e.Open(sampleProject())
	if err != nil {
		t.Fatal(err)
	}
	edit := func(text string) Snapshot {
		_, s, err := e.ApplyAt(e.Snapshot().State, UpdateBoxTextCommand{PageIndex: 0, BoxID: "b1", Text: text, Group: "typed"})
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	a := edit("a")
	if e.MarkSaved(base.State.ProjectID, base.State.Generation, base.State.Revision) {
		t.Error("stale save accepted")
	}
	if !e.MarkSaved(a.State.ProjectID, a.State.Generation, a.State.Revision) {
		t.Fatal("save")
	}
	edit("ab")
	s, ok := e.Undo()
	if !ok || s.State.Dirty || s.Project.Pages[0].Boxes[0].Text != "a" {
		t.Fatal("save boundary lost")
	}
	if s, _ = e.Redo(); !s.State.Dirty {
		t.Error("redo clean")
	}
	if s, _ = e.Jump(HistoryStart); !s.State.Dirty {
		t.Error("initial state should be dirty after saving a")
	}
	if !edit("branch").State.Dirty {
		t.Fatal("same depth on another branch treated as clean")
	}
}
