package document

import (
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

func TestResourceUsageCountsLiveBackingsOnceAndExcludesThemFromHistory(t *testing.T) {
	p := sampleProject()
	first := p.Pages[0].ImageBytes
	second := append([]byte(nil), first...)
	for i, data := range [][]byte{first, second} {
		cp := p.Pages[0]
		cp.ID = []string{"page-2", "page-3"}[i]
		cp.Boxes = []domain.Box{}
		cp.ImageBytes = data
		p.Pages = append(p.Pages, cp)
	}
	e := NewEngine()
	start, err := e.Open(p)
	if err != nil {
		t.Fatal(err)
	}
	_, snap, err := e.ApplyAt(start.State, UpdateBoxTextCommand{PageIndex: 0, BoxID: BoxKey(start.Project.Pages[0].Boxes[0]), Text: "new"})
	if err != nil {
		t.Fatal(err)
	}
	usage := e.ResourceUsage()
	if usage.State != snap.State || !usage.State.Dirty || usage.Pages != 3 || usage.SourceImages != 2 || usage.SourceBytes != int64(cap(first)+cap(second)) || usage.History.Entries != 1 || usage.History.AssetBytes != 0 {
		t.Fatalf("wrong resource accounting: %+v", usage)
	}
	if _, err = e.Open(*NewEmptyProject()); err != nil {
		t.Fatal(err)
	}
	if got := e.ResourceUsage(); got.SourceBytes != 0 || got.SourceImages != 0 || got.Pages != 0 || got.History.Bytes != 0 || got.History.Entries != 0 || got.State.Dirty {
		t.Fatalf("retained closed chapter: %+v", got)
	}
}

func TestResourceUsageIncludesPanelArtwork(t *testing.T) {
	e := NewEngine()
	p := sampleProject()
	art := make([]byte, 32, 40)
	p.Pages[0].ComicLayout = &domain.ComicLayout{Panels: []domain.ComicPanel{{Artwork: &domain.ArtworkMeta{Payload: art}}}}
	e.project = &p
	if got := e.ResourceUsage(); got.SourceImages != 2 || got.SourceBytes != int64(cap(art)+cap(p.Pages[0].ImageBytes)) {
		t.Fatalf("missing artwork: %+v", got)
	}
}
