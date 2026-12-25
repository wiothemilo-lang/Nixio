package document

import (
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

// Regression P0-A6: locked text layer must block ALL box mutation commands (font size, balloon shape,
// move/resize, rotate, text edit, add, delete, style card) without creating empty history entries,
// while an unrelated locked page MUST NOT block edits on an unlocked target page.
func TestLockedLayerGuardsAcrossAllMutationPathsAndMultiPageIsolation(t *testing.T) {
	eng := NewEngine()
	p := sampleProject()
	// Add a second page with its own box and lock ONLY page 0's text layer.
	p2 := p.Pages[0]
	p2.ID = "page-2"
	p2.Name = "02.png"
	p2.Boxes = []domain.Box{{
		ID:    "b2",
		Rect:  domain.Rect{X: 0.2, Y: 0.2, W: 0.3, H: 0.15},
		Style: domain.Style{Size: 20, Font: "DejaVu Sans", Color: "#111111", Align: "center", Fill: true},
		Text:  "Page 2 unlocked",
	}}
	p.Pages[0].Layers = domain.DefaultLayers()
	p.Pages[0].Layers[2].Locked = true // Lock LayerText on page 0 ONLY
	p.Pages = append(p.Pages, p2)

	snap0, err := eng.Open(p)
	if err != nil {
		t.Fatal(err)
	}

	// All mutation commands on locked page 0 must fail with domain.ErrLayerLocked
	lockedCmds := []Command{
		AdjustFontSizeCommand{PageIndex: 0, BoxID: "b1", Delta: 2},
		AdjustFontSizeCommand{PageIndex: 0, BoxID: "b1", Delta: -2},
		CycleBalloonShapeCommand{PageIndex: 0, BoxID: "b1"},
		MoveResizeBoxCommand{PageIndex: 0, BoxID: "b1", Rect: domain.Rect{X: 0.2, Y: 0.2, W: 0.3, H: 0.15}},
		RotateBoxCommand{PageIndex: 0, BoxID: "b1", Rotation: 15},
		UpdateBoxTextCommand{PageIndex: 0, BoxID: "b1", Text: "Should fail"},
		DeleteBoxCommand{PageIndex: 0, BoxID: "b1"},
		AddBoxCommand{PageIndex: 0, Box: domain.Box{
			Rect:  domain.Rect{X: 0.5, Y: 0.5, W: 0.2, H: 0.1},
			Style: domain.Style{Size: 18, Font: "DejaVu Sans", Color: "#000000", Align: "center"},
			Text:  "New",
		}},
		ApplyStyleSubsetCommand{PageIndex: 0, BoxID: "b1", Style: domain.Style{Size: 30, Font: "Arial", Color: "#ff0000", Align: "left"}},
	}
	for i, cmd := range lockedCmds {
		_, _, err := eng.Apply(snap0.State.Revision, cmd)
		if err != domain.ErrLayerLocked {
			t.Fatalf("cmd %d (%T) expected ErrLayerLocked, got %v", i, cmd, err)
		}
	}
	// History must remain completely clean (no empty entries, revision unchanged, dirty=false)
	afterLocked := eng.Snapshot()
	if afterLocked.State.Revision != snap0.State.Revision || afterLocked.CanUndo || afterLocked.State.Dirty {
		t.Fatalf("failed locked commands polluted history: %+v", afterLocked.State)
	}

	// Editing unlocked page 1 MUST succeed even though page 0 is locked!
	_, snap1, err := eng.Apply(snap0.State.Revision, AdjustFontSizeCommand{PageIndex: 1, BoxID: "b2", Delta: 4})
	if err != nil {
		t.Fatalf("unlocked page 1 edit blocked by locked page 0: %v", err)
	}
	if snap1.Project.Pages[1].Boxes[0].Size != 24 {
		t.Fatalf("expected page 1 box font size 24, got %.1f", snap1.Project.Pages[1].Boxes[0].Size)
	}

	// No-op text edit must NOT advance revision or create empty Undo history
	_, snapNoop, err := eng.Apply(snap1.State.Revision, UpdateBoxTextCommand{PageIndex: 1, BoxID: "b2", Text: "Page 2 unlocked"})
	if err != nil {
		t.Fatalf("noop returned unexpected error: %v", err)
	}
	if snapNoop.State.Revision != snap1.State.Revision {
		t.Fatalf("no-op edit unexpectedly advanced revision from %d to %d", snap1.State.Revision, snapNoop.State.Revision)
	}

	// Navigating page via SetCurrentPage must NOT dirty or create Undo entries
	navSnap, err := eng.SetCurrentPage(1)
	if err != nil || navSnap.Project.CurrentPage != 1 || navSnap.State.Revision != snap1.State.Revision {
		t.Fatalf("SetCurrentPage polluted revision or failed: err=%v rev=%d", err, navSnap.State.Revision)
	}

	// Missing box ID returns ErrBoxNotFound
	if _, _, err := eng.Apply(snap1.State.Revision, UpdateBoxTextCommand{PageIndex: 1, BoxID: "nonexistent", Text: "x"}); err != ErrBoxNotFound {
		t.Fatalf("expected ErrBoxNotFound, got %v", err)
	}
}
