package appcore

import (
	"context"
	"errors"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

func TestF06PreviewCannotFollowReopenOrOverwriteEdits(t *testing.T) {
	c := NewController(Options{DisableAI: true, UserDataDir: t.TempDir()})
	t.Cleanup(c.Shutdown)
	p := makeProjectFixture(t, "MÈO 猫")
	s, err := c.OpenSample(p, true)
	if err != nil {
		t.Fatal(err)
	}
	q := document.SearchQuery{Scope: document.SearchTranslation, Pattern: "mèo", Replacement: "犬"}
	plan, err := c.PreviewSearchReplace(t.Context(), s.State, q)
	if err != nil || len(plan.Hits()) != 1 || c.DocumentState() != s.State {
		t.Fatalf("preview: %v", err)
	}
	if _, err := c.OpenSample(p, true); err != nil {
		t.Fatal(err)
	}
	if _, err := c.PreviewSearchReplace(t.Context(), s.State, q); !errors.Is(err, domain.ErrStaleRevision) {
		t.Fatalf("stale queued preview: %v", err)
	}
	if _, err := c.ApplySearchReplace(t.Context(), plan, []int{0}); !errors.Is(err, domain.ErrStaleRevision) {
		t.Fatalf("reopened chapter: %v", err)
	}
	base := c.DocumentState()
	plan, err = c.PreviewSearchReplace(t.Context(), base, q)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := c.PreviewSearchReplace(ctx, base, q); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	if _, err := c.ApplySearchReplace(ctx, plan, []int{0}); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	if _, err := c.ApplySearchReplace(t.Context(), nil, nil); !errors.Is(err, document.ErrSearchSelection) {
		t.Fatal(err)
	}
	if _, err := c.ApplySearchReplace(t.Context(), plan, []int{0, 0}); !errors.Is(err, document.ErrSearchSelection) {
		t.Fatal(err)
	}
	if tok, err := c.ApplySearchReplace(t.Context(), plan, nil); err != nil || tok.ID != "" || c.DocumentState() != base || c.Snapshot().CanUndo {
		t.Fatalf("empty selection: %v", err)
	}
	_, edited, err := c.ApplyEdit(base, document.UpdateBoxTextCommand{PageIndex: 0, BoxID: document.BoxKey(p.Pages[0].Boxes[0]), Text: "manual"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := c.ApplySearchReplace(t.Context(), plan, []int{0}); !errors.Is(err, domain.ErrStaleRevision) || c.DocumentState() != edited.State || c.Snapshot().Project.Pages[0].Boxes[0].Text != "manual" {
		t.Fatalf("lost manual edit: %v", err)
	}
}

func TestF06LockedAndSelectedAcrossPages(t *testing.T) {
	c := NewController(Options{DisableAI: true, UserDataDir: t.TempDir()})
	t.Cleanup(c.Shutdown)
	p := makeProjectFixture(t, "猫")
	for range 2 {
		pg := p.Pages[0]
		pg.ExchangeID = document.NewPageID()
		pg.ID = pg.ExchangeID
		pg.Boxes = []domain.Box{pg.Boxes[0]}
		pg.Boxes[0].ExchangeID = document.NewPageID()
		pg.Boxes[0].ID = pg.Boxes[0].ExchangeID
		p.Pages = append(p.Pages, pg)
	}
	p.Pages[0].Layers = domain.DefaultLayers()
	p.Pages[0].Layers[2].Locked = true
	s, err := c.OpenSample(p, true)
	if err != nil {
		t.Fatal(err)
	}
	q := document.SearchQuery{Scope: document.SearchSource, Pattern: "猫", Replacement: "犬"}
	plan, err := c.PreviewSearchReplace(t.Context(), s.State, q)
	if err != nil || plan.SkippedLocked() != 1 || len(plan.Hits()) != 2 {
		t.Fatalf("preview: %v", err)
	}
	if _, err := c.SelectPage(2); err != nil {
		t.Fatal(err)
	}
	if tok, err := c.ApplySearchReplace(t.Context(), plan, []int{0, 1}); err != nil || tok.ID == "" {
		t.Fatalf("apply: %v", err)
	}
	after := c.Snapshot()
	if !after.State.Dirty || after.State.Revision != s.State.Revision+1 || after.Project.Pages[0].Boxes[0].Script != nil {
		t.Fatal("locked or history mismatch")
	}
	for _, pg := range after.Project.Pages[1:] {
		b := pg.Boxes[0]
		if b.Text != "猫" || b.Script == nil || b.Script.Source != "犬" {
			t.Fatalf("wrong scope: %+v", b)
		}
	}
	if u, ok := c.UndoEdit(); !ok || u.State.Dirty || u.CanUndo || u.Project.Pages[1].Boxes[0].Script != nil || u.Project.Pages[2].Boxes[0].Script != nil {
		t.Fatal("expected one undo")
	}
}
