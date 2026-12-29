package document

import (
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

// Repeated grouped edits isolate budget enforcement: no new snapshot, no
// metadata walk, and the same live assets regardless of timeline depth.
func BenchmarkHistoryGroupedChapter(b *testing.B) {
	for _, tc := range []struct {
		name  string
		depth int
	}{{"shallow", 1}, {"full", domain.HistoryDefaultLimit}} {
		b.Run(tc.name, func(b *testing.B) {
			h := NewEditHistory(0)
			p := sampleProject()
			p.Pages = make([]domain.Page, domain.ProjectPageLimit)
			for i := range p.Pages {
				pg := &p.Pages[i]
				pg.ImageBytes = make([]byte, 64)
				pg.ComicLayout = &domain.ComicLayout{Panels: []domain.ComicPanel{
					{Artwork: &domain.ArtworkMeta{Payload: pg.ImageBytes}},
					{Artwork: &domain.ArtworkMeta{Payload: make([]byte, 64)}},
				}}
			}
			meta := HistoryMeta{Group: "typing", Kind: "text", At: 1}
			for i := 1; i < tc.depth; i++ {
				h.record(&p, &p, HistoryMeta{At: 1})
			}
			h.record(&p, &p, meta)
			b.ReportAllocs()
			for b.Loop() {
				h.record(&p, &p, meta)
			}
			if h.Size() != tc.depth || h.usage.AssetCount != 0 {
				b.Fatal(h.usage)
			}
		})
	}
}

func TestHistoryCapacityViewsAcrossEviction(t *testing.T) {
	h := NewEditHistory(2)
	p := sampleProject()
	data := make([]byte, 64)
	p.Pages[0].ImageBytes = data
	h.Record(&p, HistoryMeta{})
	p.Pages[0].ImageBytes = data[:8:8]
	h.Record(&p, HistoryMeta{})
	p.Pages[0].ImageBytes = nil
	h.Record(&p, HistoryMeta{Group: "typing"})
	// A trim charges the largest view seen during that budget check. The next
	// operation must use only the views still present in retained snapshots.
	if h.usage.AssetBytes != 64 {
		t.Fatal(h.usage)
	}
	h.Record(&p, HistoryMeta{Group: "typing"})
	if h.usage.AssetBytes != 8 || h.usage.AssetCount != 1 {
		t.Fatal(h.usage)
	}
}

func TestHistoryIndexReleasesLastReferenceAtEveryBoundary(t *testing.T) {
	h := NewEditHistory(3)
	versions := make([]domain.Project, 6)
	for i := range versions {
		versions[i] = sampleProject()
		pg := &versions[i].Pages[0]
		pg.ImageBytes = make([]byte, 0, 10+i)
		pg.ComicLayout = &domain.ComicLayout{Panels: []domain.ComicPanel{
			{Artwork: &domain.ArtworkMeta{Payload: pg.ImageBytes}},
		}}
	}
	// Inspect the actual strong references, including assets excluded from
	// usage as live. No garbage collection or process memory sampling needed.
	check := func(want ...int) {
		t.Helper()
		if len(h.assets.index) != len(want) {
			t.Fatalf("index has %d keys; want versions %v", len(h.assets.index), want)
		}
		for _, i := range want {
			key := &versions[i].Pages[0].ImageBytes[:1][0]
			if a := h.assets.index[key]; a.refs != 2 || a.capacity != 10+i {
				t.Fatalf("version %d: %+v", i, a)
			}
		}
	}
	for i := range 4 {
		h.record(&versions[i], &versions[i+1], HistoryMeta{})
	}
	check(1, 2, 3)
	live, ok := h.Jump(HistoryStart, &versions[4])
	if !ok {
		t.Fatal("jump failed")
	}
	check(2, 3, 4)
	live = h.Redo(live)
	check(1, 3, 4)
	h.record(live, &versions[5], HistoryMeta{Group: "paint"})
	check(1, 2)
	h.record(&versions[5], live, HistoryMeta{Group: "paint", Kind: "image"})
	check(1, 2)
	if h.usage.AssetCount != 1 || h.usage.AssetBytes != 11 {
		t.Fatal(h.usage)
	}
	h.usage.ByteLimit = 1
	h.record(live, live, HistoryMeta{Group: "paint"})
	check()
	if h.usage.Bytes != 0 || h.usage.Trims != 3 {
		t.Fatal(h.usage)
	}
	h.usage.ByteLimit = DefaultHistoryByteLimit
	h.Record(live, HistoryMeta{})
	check(2)
	h.Clear()
	if h.assets.index != nil {
		t.Fatal("Clear kept the asset index")
	}
}
