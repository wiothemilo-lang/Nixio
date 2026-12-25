package review

import (
	"errors"
	"math"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

func makeReviewProject() domain.Project {
	p := *document.NewEmptyProject()
	p.Pages = []domain.Page{
		{
			ID: "page-A", ExchangeID: "11111111-1111-4111-8111-000000000001", Name: "01.png",
			Type: "image/png", Size: 8, Width: 800, Height: 1200, ImageBytes: []byte("12345678"),
			Boxes: []domain.Box{
				{ID: "b1", Rect: domain.Rect{X: 0.1, Y: 0.1, W: 0.3, H: 0.1}, Style: domain.Style{Font: "DejaVu Sans", Size: 20.25, Color: "#111111", Align: "center", Fill: true, FillColor: "#ffffff", FillShape: "speech"}, Text: "Orig 1"},
				{ID: "b2", Rect: domain.Rect{X: 0.5, Y: 0.5, W: 0.25, H: 0.1}, Style: domain.Style{Font: "DejaVu Sans", Size: 18, Color: "#111111", Align: "center", Fill: true, FillColor: "#ffffff", FillShape: "speech"}, Text: "To Delete"},
			},
			Unplaced: []domain.UnplacedLine{},
		},
		{
			ID: "page-B", ExchangeID: "11111111-1111-4111-8111-000000000002", Name: "02.png",
			Type: "image/png", Size: 8, Width: 800, Height: 1200, ImageBytes: []byte("87654321"),
			Boxes: []domain.Box{
				{ID: "b3", Rect: domain.Rect{X: 0.2, Y: 0.2, W: 0.3, H: 0.1}, Style: domain.Style{Font: "DejaVu Sans", Size: 22, Color: "#111111", Align: "center", Fill: true, FillColor: "#ffffff", FillShape: "speech"}, Text: "Page 2 Box"},
			},
			Unplaced: []domain.UnplacedLine{},
		},
	}
	p.CurrentPage = 0
	return p
}

// Regression H01 & H10: full typed patch coverage (geometry, float precision, add/delete box, retouch,
// page reordering by stable PageID, 1-Undo logical equivalence, idempotency, and fencing).
func TestH01FullPatchCoveragePrecisionPageReorderAndSingleUndo(t *testing.T) {
	eng := document.NewEngine()
	base := makeReviewProject()
	snap0, err := eng.Open(base)
	if err != nil {
		t.Fatal(err)
	}

	draft := document.CloneProjectEditable(snap0.Project)
	// Mutate geometry, exact float size (20.25 -> 21.75), color, add a box, delete b2, add retouch stroke
	draft.Pages[0].Boxes[0].X = 0.22
	draft.Pages[0].Boxes[0].Size = 21.75
	draft.Pages[0].Boxes[0].Color = "#cc0000"
	draft.Pages[0].Boxes[0].Text = "Updated 1"
	draft.Pages[0].Boxes = append(draft.Pages[0].Boxes[:1], domain.Box{
		ID: "b-new", Rect: domain.Rect{X: 0.6, Y: 0.1, W: 0.3, H: 0.1},
		Style: domain.Style{Font: "DejaVu Sans", Size: 20, Color: "#111111", Align: "center", Fill: true, FillColor: "#ffffff", FillShape: "shout"},
		Text:  "Added Box",
	})
	op1 := 1.0
	draft.Pages[0].RetouchStrokes = append(draft.Pages[0].RetouchStrokes, domain.RetouchStroke{
		Mode: "paint", Size: 16, Color: "#ffffff", Opacity: &op1, Points: []domain.Point2D{{X: 0.1, Y: 0.1}, {X: 0.2, Y: 0.2}},
	})
	draft.Pages[1].Boxes[0].Text = "Page B Updated"

	ps := BuildPatchSet(snap0.Project, draft, snap0.State.Revision, Provenance{RunID: "r1", AgentID: "a1"})
	if len(ps.Ops) < 8 {
		t.Fatalf("expected full typed ops (text+x+size+color+delete+add+retouch+pageB), got %d", len(ps.Ops))
	}

	// Reorder pages in live document (swap page-A and page-B) — stable PageID MUST still apply to the right page!
	_, snapReordered, err := eng.Apply(snap0.State.Revision, document.FuncCommand{
		ActionMeta: document.HistoryMeta{Label: "reorder", Kind: "page"},
		Fn: func(p *domain.Project) error {
			p.Pages[0], p.Pages[1] = p.Pages[1], p.Pages[0]
			return nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	q := NewReviewQueue()
	batch := q.Enqueue(ReviewBatch{
		RunID: "r1", Title: "Full Patch Test",
		ProjectID: snapReordered.State.ProjectID, ProjectGeneration: snapReordered.State.Generation,
		BaseRevision: snap0.State.Revision, PatchSet: ps,
	})

	// Foreign generation MUST fail with ErrStaleGeneration
	if _, err := ApplyBatch(eng, batch, snapReordered.State.ProjectID, snapReordered.State.Generation+1); !errors.Is(err, ErrStaleGeneration) {
		t.Fatalf("expected ErrStaleGeneration, got %v", err)
	}

	// Apply cleanly in ONE atomic Undo batch
	res, err := ApplyBatch(eng, batch, snapReordered.State.ProjectID, snapReordered.State.Generation)
	if err != nil || res.Applied != len(ps.Ops) || res.Conflicted != 0 {
		t.Fatalf("ApplyBatch failed: res=%+v err=%v", res, err)
	}
	// Repeated Apply MUST fail idempotently
	if _, err := ApplyBatch(eng, batch, snapReordered.State.ProjectID, snapReordered.State.Generation); !errors.Is(err, ErrAlreadyApplied) {
		t.Fatalf("expected ErrAlreadyApplied on second Apply, got %v", err)
	}

	after := eng.Snapshot().Project
	// After reorder: index 0 is page-B, index 1 is page-A!
	if after.Pages[0].Boxes[0].Text != "Page B Updated" {
		t.Fatalf("page-B did not receive update after reorder: %q", after.Pages[0].Boxes[0].Text)
	}
	pA := after.Pages[1]
	if math.Abs(pA.Boxes[0].Size-21.75) > 1e-9 || math.Abs(pA.Boxes[0].X-0.22) > 1e-9 || pA.Boxes[0].Color != "#cc0000" {
		t.Fatalf("precision or geometry lost: %+v", pA.Boxes[0])
	}
	if len(pA.Boxes) != 2 || pA.Boxes[1].ID != "b-new" || len(pA.RetouchStrokes) != 1 {
		t.Fatalf("add/delete/retouch failed: boxes=%d retouch=%d", len(pA.Boxes), len(pA.RetouchStrokes))
	}

	// Single Undo restores logical state completely!
	chk, undone := eng.UndoWithToken(res.UndoToken, false, false, false)
	if !chk.OK || math.Abs(undone.Project.Pages[1].Boxes[0].Size-20.25) > 1e-9 || len(undone.Project.Pages[1].RetouchStrokes) != 0 || undone.Project.Pages[0].Boxes[0].Text != "Page 2 Box" {
		t.Fatalf("single Undo failed to restore exact state: chk=%+v", chk)
	}
}

// Regression M06: Deterministic aggregator produces identical canonical hash under reversed completion order,
// deduplicates identical proposals, merges disjoint fields, and surfaces conflicting alternatives without LWW.
func TestM06DeterministicAggregatorOrderIndependenceDedupeAndConflicts(t *testing.T) {
	base := makeReviewProject()
	d1 := document.CloneProjectEditable(&base)
	d1.Pages[0].Boxes[0].Text = "Option A"
	d1.Pages[0].Boxes[0].Size = 24
	d1.Pages[1].Boxes[0].Text = "Same Agreed Line"

	d2 := document.CloneProjectEditable(&base)
	d2.Pages[0].Boxes[0].Text = "Option B"
	d2.Pages[0].Boxes[0].Color = "#0055ff"
	d2.Pages[1].Boxes[0].Text = "Same Agreed Line"

	p1 := AgentProposal{AgentID: "agent-1", TaskID: "t1", Role: "translator", PatchSet: BuildPatchSet(&base, d1, 1, Provenance{AgentID: "agent-1", TaskID: "t1"})}
	p2 := AgentProposal{AgentID: "agent-2", TaskID: "t2", Role: "translator", PatchSet: BuildPatchSet(&base, d2, 1, Provenance{AgentID: "agent-2", TaskID: "t2"})}

	agg12 := AggregateProposals(base.ProjectID, 1, []AgentProposal{p1, p2})
	agg21 := AggregateProposals(base.ProjectID, 1, []AgentProposal{p2, p1})

	if agg12.CanonicalHash != agg21.CanonicalHash {
		t.Fatalf("aggregator is order-dependent! hash12=%s hash21=%s", agg12.CanonicalHash, agg21.CanonicalHash)
	}
	// Expected: 3 non-conflicting ops (size=24 from agent-1, color=#0055ff from agent-2, deduplicated Page 2 text) + 1 conflict group (Option A vs Option B)
	if len(agg12.Ops) != 3 || len(agg12.Conflicts) != 1 || len(agg12.Conflicts[0].Alternatives) != 2 {
		t.Fatalf("unexpected aggregation result: ops=%d conflicts=%d", len(agg12.Ops), len(agg12.Conflicts))
	}
	if agg12.Conflicts[0].SelectedIndex != -1 {
		t.Fatalf("conflict group must default unresolved (-1), got %d", agg12.Conflicts[0].SelectedIndex)
	}
}
