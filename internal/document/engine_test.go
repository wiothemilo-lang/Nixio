package document

import (
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

func sampleProject() domain.Project {
	p := *NewEmptyProject()
	img := []byte{137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4}
	p.Pages = []domain.Page{
		{
			ID:         "page-1",
			Name:       "01.png",
			Type:       "image/png",
			Size:       int64(len(img)),
			Width:      800,
			Height:     1200,
			ImageBytes: img,
			Boxes: []domain.Box{
				{
					ID:    "b1",
					Rect:  domain.Rect{X: 0.1, Y: 0.1, W: 0.3, H: 0.15},
					Style: domain.Style{Size: 22, Font: "Be Vietnam Pro", Color: "#111111", Align: "center", Fill: true},
					Text:  "Initial line",
				},
			},
			Unplaced: []domain.UnplacedLine{},
		},
	}
	p.CurrentPage = 0
	return p
}

func TestEngineTransactionUndoRedoAndSharedBitmaps(t *testing.T) {
	eng := NewEngine()
	snap0, err := eng.Open(sampleProject())
	if err != nil {
		t.Fatalf("Open failed: %v", err)
	}
	if snap0.State.Dirty {
		t.Fatalf("freshly opened project must not be dirty")
	}

	// Stale revision must be rejected without mutating state
	_, _, err = eng.Apply(snap0.State.Revision+99, FuncCommand{
		ActionMeta: HistoryMeta{Label: "Stale edit"},
		Fn: func(p *domain.Project) error {
			p.Pages[0].Boxes[0].Text = "should not apply"
			return nil
		},
	})
	if err != domain.ErrStaleRevision {
		t.Fatalf("expected ErrStaleRevision, got %v", err)
	}

	// Failed command must roll back cleanly
	_, _, err = eng.Apply(snap0.State.Revision, FuncCommand{
		ActionMeta: HistoryMeta{Label: "Invalid edit"},
		Fn: func(p *domain.Project) error {
			p.Pages[0].Boxes[0].Size = 9999 // violates [8..400]
			return nil
		},
	})
	if err == nil {
		t.Fatalf("expected invalid style size to fail and roll back")
	}
	if eng.Snapshot().Project.Pages[0].Boxes[0].Text != "Initial line" {
		t.Fatalf("rollback failed to preserve state")
	}

	// Valid edit advances revision & marks dirty
	tok1, snap1, err := eng.Apply(snap0.State.Revision, FuncCommand{
		ActionMeta: HistoryMeta{Label: "Sửa lời thoại", Kind: "text"},
		Fn: func(p *domain.Project) error {
			p.Pages[0].Boxes[0].Text = "Edited line 1"
			return nil
		},
	})
	if err != nil {
		t.Fatalf("valid Apply failed: %v", err)
	}
	if !snap1.State.Dirty || !snap1.CanUndo || snap1.Project.Pages[0].Boxes[0].Text != "Edited line 1" {
		t.Fatalf("unexpected snap1: %+v", snap1.State)
	}

	// Verify immutable ImageBytes slice backing array is shared (not copied per history entry)
	if &snap1.Project.Pages[0].ImageBytes[0] != &snap0.Project.Pages[0].ImageBytes[0] {
		t.Fatalf("expected ImageBytes backing array to be shared across snapshots")
	}

	// Recovery verified MUST NOT clear Dirty flag
	if !eng.MarkRecovery(snap1.State.ProjectID, snap1.State.Generation, snap1.State.Revision, "verified") {
		t.Fatalf("MarkRecovery returned false for active generation")
	}
	afterRec := eng.Snapshot()
	if !afterRec.State.Dirty || afterRec.State.RecoveryStatus != "verified" {
		t.Fatalf("recovery must keep Dirty=true, got %+v", afterRec.State)
	}
	// Stale generation MarkSaved must be ignored
	if eng.MarkSaved(snap1.State.ProjectID, snap1.State.Generation-1, snap1.State.Revision) {
		t.Fatalf("stale generation MarkSaved should fail")
	}

	// Vietnamese diacritic folding search in timeline
	matches := eng.HistoryEntries("sua loi thoai")
	if len(matches) != 1 || matches[0].ID != tok1.ID {
		t.Fatalf("expected diacritic-folded history match, got %+v", matches)
	}

	// One-click UndoToken rejected when busy, accepted when idle
	if res, _ := eng.UndoWithToken(tok1, true, false, false); res.OK || res.Reason != "busy" {
		t.Fatalf("expected busy rejection, got %+v", res)
	}
	res, undone := eng.UndoWithToken(tok1, false, false, false)
	if !res.OK || undone.Project.Pages[0].Boxes[0].Text != "Initial line" {
		t.Fatalf("UndoWithToken failed: %+v", res)
	}
	// Re-using undone token must be rejected
	if res2, _ := eng.UndoWithToken(tok1, false, false, false); res2.OK || res2.Reason != "undone" {
		t.Fatalf("expected undone rejection, got %+v", res2)
	}
	// Redo restores edited line
	redone, ok := eng.Redo()
	if !ok || redone.Project.Pages[0].Boxes[0].Text != "Edited line 1" {
		t.Fatalf("Redo failed")
	}
}
