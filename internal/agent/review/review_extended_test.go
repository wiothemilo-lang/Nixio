package review

import (
	"errors"
	"math"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

func makeExtendedReviewProject(id string) domain.Project {
	lh := 1.25
	tx := 0.5
	ty := 1.15
	p := *document.NewEmptyProject()
	p.ProjectID = id
	p.Settings["direction"] = "rtl"
	raw := []byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a}
	p.Pages = []domain.Page{
		{
			ID:         "page-alpha",
			ExchangeID: "11111111-1111-4111-8111-000000000011",
			Name:       "01.png",
			Type:       "image/png",
			Size:       int64(len(raw)),
			ImageBytes: raw,
			Width:      800,
			Height:     1200,
			Layers:     domain.DefaultLayers(),
			Unplaced:   []domain.UnplacedLine{},
			Boxes: []domain.Box{
				{
					ID:   "box-alpha",
					Text: "Original",
					Rect: domain.Rect{X: 0.123456, Y: 0.234567, W: 0.345678, H: 0.222222},
					Style: domain.Style{
						Size:        18.5,
						Font:        "Noto Sans",
						Color:       "#111111",
						Align:       "center",
						Rotation:    0,
						Fill:        true,
						FillColor:   "#ffffff",
						FillShape:   "speech",
						Bold:        false,
						Italic:      false,
						Uppercase:   false,
						Vertical:    false,
						BubbleFit:   false,
						StrokeWidth: 0,
						StrokeColor: "#000000",
						ShadowBlur:  0,
						ShadowColor: "#000000",
						LineHeight:  &lh,
						TailX:       &tx,
						TailY:       &ty,
					},
				},
			},
		},
		{
			ID:         "page-beta",
			ExchangeID: "11111111-1111-4111-8111-000000000012",
			Name:       "02.png",
			Type:       "image/png",
			Size:       int64(len(raw)),
			ImageBytes: raw,
			Width:      800,
			Height:     1200,
			Layers:     domain.DefaultLayers(),
			Unplaced:   []domain.UnplacedLine{},
			Boxes: []domain.Box{
				{
					ID:    "box-beta",
					Text:  "Page 2 Line",
					Rect:  domain.Rect{X: 0.1, Y: 0.1, W: 0.4, H: 0.2},
					Style: domain.Style{Size: 16, Font: "Noto Sans", Color: "#000000", Align: "left", FillShape: "rect"},
				},
			},
		},
	}
	p.CurrentPage = 0
	return p
}

func TestReviewPatchSetAll25BoxFieldsPrecisionPreserved(t *testing.T) {
	base := makeExtendedReviewProject("11111111-1111-4111-8111-111111111111")
	eng := document.NewEngine()
	snap, err := eng.Open(base)
	if err != nil {
		t.Fatal(err)
	}
	draft := document.CloneProjectEditable(snap.Project)
	bx := &draft.Pages[0].Boxes[0]
	newLH := 1.425
	newTX := 0.777777
	newTY := 1.333333
	bx.Text = "Translated精确"
	bx.X = 0.151234
	bx.Y = 0.251234
	bx.W = 0.412345
	bx.H = 0.312345
	bx.Size = 24.75
	bx.Font = "Mali"
	bx.Color = "#223344"
	bx.Align = "right"
	bx.Rotation = -12.5
	bx.Fill = false
	bx.FillColor = "#ffeecc"
	bx.FillShape = "thought"
	bx.Bold = true
	bx.Italic = true
	bx.Uppercase = true
	bx.Vertical = true
	bx.BubbleFit = true
	bx.StrokeWidth = 3.25
	bx.StrokeColor = "#ffffff"
	bx.ShadowBlur = 4.5
	bx.ShadowColor = "#333333"
	bx.LineHeight = &newLH
	bx.TailX = &newTX
	bx.TailY = &newTY

	ps := BuildPatchSet(snap.Project, draft, snap.State.Revision, Provenance{RunID: "r1", AgentID: "a1"})
	if len(ps.Ops) != 25 {
		t.Fatalf("expected exactly 25 typed box field ops, got %d", len(ps.Ops))
	}
	batch := &ReviewBatch{BatchID: "b-25", ProjectID: snap.State.ProjectID, ProjectGeneration: snap.State.Generation, PatchSet: ps}
	res, err := ApplyBatch(eng, batch, snap.State.ProjectID, snap.State.Generation)
	if err != nil || res.Applied != 25 || res.Conflicted != 0 {
		t.Fatalf("expected 25 ops applied cleanly, got res=%+v err=%v", res, err)
	}
	got := eng.Snapshot().Project.Pages[0].Boxes[0]
	if got.Text != "Translated精确" || math.Abs(got.X-0.151234) > 1e-6 || math.Abs(got.Size-24.75) > 1e-6 ||
		got.FillShape != "thought" || !got.Bold || !got.Vertical || got.TailX == nil || math.Abs(*got.TailX-0.777777) > 1e-6 {
		t.Fatalf("precision or field lost on apply: %+v", got)
	}
}

func TestReviewPatchSetSurvivesPageReorderByStablePageID(t *testing.T) {
	base := makeExtendedReviewProject("11111111-1111-4111-8111-111111111112")
	eng := document.NewEngine()
	snap, _ := eng.Open(base)

	draft := document.CloneProjectEditable(snap.Project)
	draft.Pages[1].Boxes[0].Text = "Updated Page Beta"
	ps := BuildPatchSet(snap.Project, draft, snap.State.Revision, Provenance{RunID: "r1"})

	// Reorder pages in live document (swap page-alpha and page-beta) before applying review batch!
	_, _, err := eng.Apply(snap.State.Revision, document.FuncCommand{
		ActionMeta: document.HistoryMeta{Label: "Reorder", Kind: "page"},
		Fn: func(p *domain.Project) error {
			p.Pages[0], p.Pages[1] = p.Pages[1], p.Pages[0]
			return nil
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	batch := &ReviewBatch{BatchID: "b-reorder", ProjectID: snap.State.ProjectID, ProjectGeneration: snap.State.Generation, PatchSet: ps}
	res, err := ApplyBatch(eng, batch, snap.State.ProjectID, snap.State.Generation)
	if err != nil || res.Applied != 1 {
		t.Fatalf("expected apply by stable PageID after reorder, got res=%+v err=%v", res, err)
	}
	live := eng.Snapshot().Project
	if live.Pages[0].ID != "page-beta" || live.Pages[0].Boxes[0].Text != "Updated Page Beta" {
		t.Fatalf("patch landed on wrong page after reorder: %+v", live.Pages[0])
	}
}

func TestReviewPatchSetAddAndDeleteBoxAtomicUndo(t *testing.T) {
	base := makeExtendedReviewProject("11111111-1111-4111-8111-111111111113")
	eng := document.NewEngine()
	snap, _ := eng.Open(base)

	draft := document.CloneProjectEditable(snap.Project)
	draft.Pages[0].Boxes = append(draft.Pages[0].Boxes, domain.Box{
		ID: "box-new", Text: "Brand new", Rect: domain.Rect{X: 0.5, Y: 0.5, W: 0.2, H: 0.1},
		Style: domain.Style{Size: 16, Font: "Noto Sans", Color: "#000000"},
	})
	draft.Pages[1].Boxes = nil // delete box-beta

	ps := BuildPatchSet(snap.Project, draft, snap.State.Revision, Provenance{RunID: "r1"})
	batch := &ReviewBatch{BatchID: "b-adddel", ProjectID: snap.State.ProjectID, ProjectGeneration: snap.State.Generation, PatchSet: ps}
	res, err := ApplyBatch(eng, batch, snap.State.ProjectID, snap.State.Generation)
	if err != nil || res.Applied != 2 {
		t.Fatalf("expected add+delete = 2 ops applied, got res=%+v err=%v", res, err)
	}
	if len(eng.Snapshot().Project.Pages[0].Boxes) != 2 || len(eng.Snapshot().Project.Pages[1].Boxes) != 0 {
		t.Fatalf("unexpected box counts after apply")
	}
	if _, ok := eng.Undo(); !ok {
		t.Fatalf("expected 1-step Undo")
	}
	if len(eng.Snapshot().Project.Pages[0].Boxes) != 1 || len(eng.Snapshot().Project.Pages[1].Boxes) != 1 {
		t.Fatalf("1-step Undo failed to restore both add and delete")
	}
}

func TestReviewPatchSetAddRetouchStrokeRespectsRetouchLayerLock(t *testing.T) {
	base := makeExtendedReviewProject("11111111-1111-4111-8111-111111111114")
	base.Pages[0].Layers[1].Locked = true // retouch layer locked
	eng := document.NewEngine()
	snap, _ := eng.Open(base)

	draft := document.CloneProjectEditable(snap.Project)
	draft.Pages[0].RetouchStrokes = append(draft.Pages[0].RetouchStrokes, domain.RetouchStroke{
		Mode: "paint", Color: "#ffffff", Size: 12,
		Points: []domain.Point2D{{X: 0.1, Y: 0.1}, {X: 0.2, Y: 0.2}},
	})
	ps := BuildPatchSet(snap.Project, draft, snap.State.Revision, Provenance{RunID: "r1"})
	batch := &ReviewBatch{BatchID: "b-retouch", ProjectID: snap.State.ProjectID, ProjectGeneration: snap.State.Generation, PatchSet: ps}
	res, err := ApplyBatch(eng, batch, snap.State.ProjectID, snap.State.Generation)
	if !errors.Is(err, document.ErrNoOp) || res.Conflicted != 1 {
		t.Fatalf("expected locked retouch layer conflict + ErrNoOp, got res=%+v err=%v", res, err)
	}
}

func TestReviewPatchSetUpdateLayerVisibilityRespectsLockAndConflict(t *testing.T) {
	base := makeExtendedReviewProject("11111111-1111-4111-8111-111111111115")
	eng := document.NewEngine()
	snap, _ := eng.Open(base)

	draft := document.CloneProjectEditable(snap.Project)
	draft.Pages[0].Layers[2].Visible = false
	ps := BuildPatchSet(snap.Project, draft, snap.State.Revision, Provenance{RunID: "r1"})

	// Lock text layer before apply -> must conflict!
	_, _, _ = eng.Apply(snap.State.Revision, document.ToggleLayerLockCommand{PageIndex: 0, LayerIndex: 2})
	batch := &ReviewBatch{BatchID: "b-layer", ProjectID: snap.State.ProjectID, ProjectGeneration: snap.State.Generation, PatchSet: ps}
	res, err := ApplyBatch(eng, batch, snap.State.ProjectID, snap.State.Generation)
	if !errors.Is(err, document.ErrNoOp) || res.Conflicted != 1 {
		t.Fatalf("expected locked layer visibility change to conflict, got res=%+v err=%v", res, err)
	}
}

func TestReviewPatchSetRecordQAAndSetSettingConflictPreservation(t *testing.T) {
	base := makeExtendedReviewProject("11111111-1111-4111-8111-111111111116")
	eng := document.NewEngine()
	snap, _ := eng.Open(base)

	draft := document.CloneProjectEditable(snap.Project)
	draft.Settings["direction"] = "ltr"
	draft.QAReview = &domain.QAReview{
		Version: domain.QAReviewVersion,
		Entries: []domain.QAReviewEntry{{ID: "qa-1", State: "accepted", Note: "Checked"}},
	}
	ps := BuildPatchSet(snap.Project, draft, snap.State.Revision, Provenance{RunID: "r1"})

	// Manually edit direction to "webtoon" -> setting op must conflict while QA entry still applies!
	_, _, _ = eng.Apply(snap.State.Revision, document.FuncCommand{
		ActionMeta: document.HistoryMeta{Label: "Manual setting", Kind: "setting"},
		Fn: func(p *domain.Project) error {
			p.Settings["direction"] = "webtoon"
			return nil
		},
	})
	batch := &ReviewBatch{BatchID: "b-qaset", ProjectID: snap.State.ProjectID, ProjectGeneration: snap.State.Generation, PatchSet: ps}
	res, err := ApplyBatch(eng, batch, snap.State.ProjectID, snap.State.Generation)
	if err != nil || res.Applied != 1 || res.Conflicted != 1 {
		t.Fatalf("expected QA applied & setting conflicted, got res=%+v err=%v", res, err)
	}
	if eng.Snapshot().Project.Settings["direction"] != "webtoon" {
		t.Fatalf("manual setting edit must be preserved")
	}
}

func TestReviewApplyBatchRejectsForeignProjectAndStaleGeneration(t *testing.T) {
	base := makeExtendedReviewProject("11111111-1111-4111-8111-111111111117")
	eng := document.NewEngine()
	snap, _ := eng.Open(base)
	draft := document.CloneProjectEditable(snap.Project)
	draft.Pages[0].Boxes[0].Text = "New"
	ps := BuildPatchSet(snap.Project, draft, snap.State.Revision, Provenance{RunID: "r1"})

	bForeign := &ReviewBatch{BatchID: "bf", ProjectID: "99999999-9999-4999-8999-999999999999", ProjectGeneration: snap.State.Generation, PatchSet: ps}
	if _, err := ApplyBatch(eng, bForeign, snap.State.ProjectID, snap.State.Generation); !errors.Is(err, ErrForeignProject) {
		t.Fatalf("expected ErrForeignProject, got %v", err)
	}
	bStale := &ReviewBatch{BatchID: "bs", ProjectID: snap.State.ProjectID, ProjectGeneration: snap.State.Generation + 99, PatchSet: ps}
	if _, err := ApplyBatch(eng, bStale, snap.State.ProjectID, snap.State.Generation); !errors.Is(err, ErrStaleGeneration) {
		t.Fatalf("expected ErrStaleGeneration, got %v", err)
	}
}

func TestReviewApplyBatchIdempotencyRejectsDoubleApply(t *testing.T) {
	base := makeExtendedReviewProject("11111111-1111-4111-8111-111111111118")
	eng := document.NewEngine()
	snap, _ := eng.Open(base)
	draft := document.CloneProjectEditable(snap.Project)
	draft.Pages[0].Boxes[0].Text = "Once"
	ps := BuildPatchSet(snap.Project, draft, snap.State.Revision, Provenance{RunID: "r1"})
	batch := &ReviewBatch{BatchID: "b-once", ProjectID: snap.State.ProjectID, ProjectGeneration: snap.State.Generation, PatchSet: ps}

	if _, err := ApplyBatch(eng, batch, snap.State.ProjectID, snap.State.Generation); err != nil {
		t.Fatal(err)
	}
	if _, err := ApplyBatch(eng, batch, snap.State.ProjectID, snap.State.Generation); !errors.Is(err, ErrAlreadyApplied) {
		t.Fatalf("expected ErrAlreadyApplied on double apply, got %v", err)
	}
}

func TestReviewQueueToggleOpAndScopeAcceptPreservePriorDecisions(t *testing.T) {
	q := NewReviewQueue()
	b := q.Enqueue(ReviewBatch{
		PatchSet: PatchSet{
			Ops: []PatchOp{
				{OpID: "op-1", PageID: "p1", Accepted: true},
				{OpID: "op-2", PageID: "p1", Accepted: true},
				{OpID: "op-3", PageID: "p2", Accepted: true},
			},
		},
	})
	if !q.ToggleOp(b.BatchID, "op-1") {
		t.Fatalf("ToggleOp should succeed")
	}
	// Reject only p2 scope -> op-2 on p1 must stay true and op-1 must stay false!
	if n := q.SetAllAccepted(b.BatchID, "p2", false); n != 1 {
		t.Fatalf("expected 1 op updated on p2, got %d", n)
	}
	got := q.Get(b.BatchID)
	if got.PatchSet.Ops[0].Accepted || !got.PatchSet.Ops[1].Accepted || got.PatchSet.Ops[2].Accepted {
		t.Fatalf("scope update clobbered prior decisions: %+v", got.PatchSet.Ops)
	}
}

func TestReviewAggregateProposalsOrderIndependence3Permutations(t *testing.T) {
	base := makeExtendedReviewProject("11111111-1111-4111-8111-111111111119")
	dA := document.CloneProjectEditable(&base)
	dA.Pages[0].Boxes[0].Text = "Variant A"
	dB := document.CloneProjectEditable(&base)
	dB.Pages[0].Boxes[0].Text = "Variant B"
	dC := document.CloneProjectEditable(&base)
	dC.Pages[1].Boxes[0].Size = 26

	psA := BuildPatchSet(&base, dA, 1, Provenance{AgentID: "a", TaskID: "tA"})
	psB := BuildPatchSet(&base, dB, 1, Provenance{AgentID: "b", TaskID: "tB"})
	psC := BuildPatchSet(&base, dC, 1, Provenance{AgentID: "c", TaskID: "tC"})

	pA := AgentProposal{AgentID: "a", TaskID: "tA", PatchSet: psA}
	pB := AgentProposal{AgentID: "b", TaskID: "tB", PatchSet: psB}
	pC := AgentProposal{AgentID: "c", TaskID: "tC", PatchSet: psC}

	m1 := AggregateProposals(base.ProjectID, 1, []AgentProposal{pA, pB, pC})
	m2 := AggregateProposals(base.ProjectID, 1, []AgentProposal{pC, pB, pA})
	m3 := AggregateProposals(base.ProjectID, 1, []AgentProposal{pB, pC, pA})
	if m1.CanonicalHash != m2.CanonicalHash || m2.CanonicalHash != m3.CanonicalHash {
		t.Fatalf("AggregateProposals not permutation-invariant: %s vs %s vs %s", m1.CanonicalHash, m2.CanonicalHash, m3.CanonicalHash)
	}
	if len(m1.Ops) != 1 || len(m1.Conflicts) != 1 {
		t.Fatalf("expected 1 clean op and 1 conflict group, got ops=%d conf=%d", len(m1.Ops), len(m1.Conflicts))
	}
}

func TestReviewAggregateProposalsExactDeduplicationAndDisjointMerge(t *testing.T) {
	base := makeExtendedReviewProject("11111111-1111-4111-8111-111111111120")
	d1 := document.CloneProjectEditable(&base)
	d1.Pages[0].Boxes[0].Text = "Same Translation"
	d2 := document.CloneProjectEditable(&base)
	d2.Pages[0].Boxes[0].Text = "Same Translation"
	d2.Pages[0].Boxes[0].Size = 22

	ps1 := BuildPatchSet(&base, d1, 1, Provenance{AgentID: "a1"})
	ps2 := BuildPatchSet(&base, d2, 1, Provenance{AgentID: "a2"})
	merged := AggregateProposals(base.ProjectID, 1, []AgentProposal{
		{AgentID: "a1", PatchSet: ps1},
		{AgentID: "a2", PatchSet: ps2},
	})
	if len(merged.Conflicts) != 0 {
		t.Fatalf("identical text + disjoint size should produce 0 conflicts, got %d", len(merged.Conflicts))
	}
	if len(merged.Ops) != 2 {
		t.Fatalf("expected deduplicated text + size = 2 ops, got %d", len(merged.Ops))
	}
}

func TestReviewAggregateProposalsConflictGroupSelectionAndUnresolvedBlocking(t *testing.T) {
	base := makeExtendedReviewProject("11111111-1111-4111-8111-111111111121")
	eng := document.NewEngine()
	snap, _ := eng.Open(base)

	d1 := document.CloneProjectEditable(snap.Project)
	d1.Pages[0].Boxes[0].Text = "Choice One"
	d2 := document.CloneProjectEditable(snap.Project)
	d2.Pages[0].Boxes[0].Text = "Choice Two"
	merged := AggregateProposals(snap.State.ProjectID, snap.State.Revision, []AgentProposal{
		{AgentID: "a1", PatchSet: BuildPatchSet(snap.Project, d1, snap.State.Revision, Provenance{AgentID: "a1"})},
		{AgentID: "a2", PatchSet: BuildPatchSet(snap.Project, d2, snap.State.Revision, Provenance{AgentID: "a2"})},
	})

	q := NewReviewQueue()
	b := q.Enqueue(ReviewBatch{ProjectID: snap.State.ProjectID, ProjectGeneration: snap.State.Generation, PatchSet: merged})
	// Unresolved conflict group (SelectedIndex == -1) must NOT auto-apply!
	if _, err := ApplyBatch(eng, q.Get(b.BatchID), snap.State.ProjectID, snap.State.Generation); !errors.Is(err, document.ErrNoOp) {
		t.Fatalf("unresolved conflict must not auto-apply, got err=%v", err)
	}
	// Explicitly select alternative 1 -> applies cleanly!
	if !q.SelectConflict(b.BatchID, merged.Conflicts[0].GroupID, 1) {
		t.Fatalf("SelectConflict failed")
	}
	res, err := ApplyBatch(eng, q.Get(b.BatchID), snap.State.ProjectID, snap.State.Generation)
	if err != nil || res.Applied != 1 {
		t.Fatalf("expected selected conflict alternative applied, got res=%+v err=%v", res, err)
	}
	if got := eng.Snapshot().Project.Pages[0].Boxes[0].Text; got != merged.Conflicts[0].Alternatives[1].AfterText {
		t.Fatalf("expected alternative 1 text %q, got %q", merged.Conflicts[0].Alternatives[1].AfterText, got)
	}
}
