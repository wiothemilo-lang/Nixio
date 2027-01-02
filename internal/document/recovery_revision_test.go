package document

import (
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

func TestRecoveryPublicationRequiresExactRevision(t *testing.T) {
	e := NewEngine()
	first, err := e.Open(sampleProject())
	if err != nil {
		t.Fatal(err)
	}
	mark := func(s SaveState, status string) bool {
		return e.MarkRecovery(s.ProjectID, s.Generation, s.Revision, status)
	}
	if !mark(first.State, "running") {
		t.Fatal("recovery did not start")
	}
	_, edited, err := e.ApplyAt(first.State, FuncCommand{Fn: func(p *domain.Project) error {
		p.Pages[0].Boxes[0].Text = "newer revision"
		return nil
	}})
	if err != nil || !edited.State.Dirty {
		t.Fatal("fixture did not edit the chapter", err)
	}
	if mark(first.State, "verified") || e.Snapshot().State.RecoveryStatus != "pending" {
		t.Error("old completion confirmed a newer edit or left the job running")
	}
	if !mark(edited.State, "verified") {
		t.Fatal("current revision was rejected")
	}
	for _, stale := range []SaveState{first.State, {ProjectID: edited.State.ProjectID, Generation: edited.State.Generation, Revision: edited.State.Revision + 1}} {
		for _, status := range []string{"running", "failed", "verified"} {
			if mark(stale, status) {
				t.Errorf("accepted stale status %s for revision %d", status, stale.Revision)
			}
		}
	}
	if state := e.Snapshot().State; state.RecoveredRevision != edited.State.Revision || state.RecoveryStatus != "verified" || !state.Dirty {
		t.Errorf("lost latest recovery or manual save boundary: %+v", state)
	}
	if undo, ok := e.Undo(); !ok || undo.State.RecoveryStatus == "verified" || undo.State.Dirty {
		t.Error("undo inherited a recovery for another revision")
	}
	if redo, ok := e.Redo(); !ok || redo.State.RecoveryStatus == "verified" || !redo.State.Dirty {
		t.Error("redo inherited a recovery for another revision")
	}
}
