package document

import (
	"fmt"
	"strings"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

func TestHistoryBudgetCountsDistinctNonLiveImagesAndArtwork(t *testing.T) {
	p := sampleProject()
	shared := make([]byte, 16, 32)
	other := make([]byte, 16, 32)
	p.Pages[0].ImageBytes = shared
	p.Pages[0].ComicLayout = &domain.ComicLayout{Panels: []domain.ComicPanel{
		{Artwork: &domain.ArtworkMeta{Payload: shared}},
		{Artwork: &domain.ArtworkMeta{Payload: other}},
	}}
	h := NewEditHistory(4)
	live := CloneProjectEditable(&p)
	h.record(&p, live, HistoryMeta{})
	if h.usage.AssetCount != 0 || h.usage.AssetBytes != 0 || h.usage.MetadataBytes == 0 {
		t.Fatalf("charged live COW assets or omitted metadata: %+v", h.usage)
	}
	live.Pages[0].ComicLayout = nil
	h.record(&p, live, HistoryMeta{})
	if h.usage.AssetCount != 1 || h.usage.AssetBytes != int64(cap(other)) {
		t.Fatalf("wrong artwork ownership: %+v", h.usage)
	}
	newLive := CloneProjectEditable(live)
	newLive.Pages[0].ImageBytes = make([]byte, 16)
	h.record(live, newLive, HistoryMeta{})
	u := h.usage
	if u.AssetCount != 2 || u.AssetBytes != int64(cap(shared)+cap(other)) || u.Bytes != u.AssetBytes+u.MetadataBytes {
		t.Fatalf("wrong distinct asset cost: %+v", u)
	}
	start, ok := h.Jump(HistoryStart, newLive)
	if !ok || h.usage.AssetCount != 1 || h.usage.AssetBytes != 16 {
		t.Fatalf("jump did not transfer live ownership: %+v", h.usage)
	}
	if _, ok := h.Jump(HistoryHead, start); !ok || h.usage != u {
		t.Fatalf("jump round-trip changed cost: %+v vs %+v", h.usage, u)
	}
	h.Undo(newLive)
	h.record(live, live, HistoryMeta{})
	if h.usage.AssetCount != 1 || h.usage.AssetBytes != int64(cap(other)) || h.usage.Trims != 0 {
		t.Fatalf("branch retained redo image or counted a trim: %+v", h.usage)
	}
	h.Clear()
	if h.usage.Bytes != 0 || h.usage.AssetCount != 0 || h.usage.Entries != 0 {
		t.Fatalf("Clear retained usage: %+v", h.usage)
	}
}

func TestHistoryByteTrimPreservesSaveBoundaryAndRejectsExpiredToken(t *testing.T) {
	e := NewEngine()
	p := sampleProject()
	const imageSize = 64 << 10
	p.Pages[0].ImageBytes = make([]byte, imageSize)
	p.Pages[0].Size = imageSize
	if _, err := e.Open(p); err != nil {
		t.Fatal(err)
	}
	e.history.usage.ByteLimit = 2*imageSize + imageSize/2
	var tokens [3]UndoToken
	for i := range tokens {
		data := make([]byte, imageSize)
		data[0] = byte(i + 1)
		tok, snap, err := e.ApplyAt(e.Snapshot().State, ReplacePageImageCommand{NewBytes: data})
		if err != nil {
			t.Fatal(err)
		}
		tokens[i] = tok
		s := snap.State
		if i == 0 && !e.MarkSaved(s.ProjectID, s.Generation, s.Revision) {
			t.Fatal("save rejected")
		}
	}
	u := e.HistoryUsage()
	if u.Entries != 2 || u.Trims != 1 || u.AssetBytes != 2*imageSize || u.Bytes > u.ByteLimit || !e.Snapshot().State.Dirty {
		t.Fatalf("bad byte eviction: %+v", u)
	}
	if check, _ := e.UndoWithToken(tokens[0], false, false, false); check.Reason != "missing" {
		t.Fatalf("evicted token: %+v", check)
	}
	if check, _ := e.UndoWithToken(tokens[2], false, false, false); !check.OK {
		t.Fatalf("head token: %+v", check)
	}
	if s, ok := e.Undo(); !ok || s.State.Dirty || s.CanUndo || s.Project.Pages[0].ImageBytes[0] != 1 {
		t.Fatal("saved boundary lost at trimmed start")
	}
	if s, ok := e.Jump(HistoryHead); !ok || !s.State.Dirty || s.Project.Pages[0].ImageBytes[0] != 3 || e.HistoryUsage() != u {
		t.Fatal("trimmed timeline did not restore the unsaved head")
	}
	if _, err := e.Open(sampleProject()); err != nil || e.HistoryUsage().Trims != 0 || e.HistoryUsage().Bytes != 0 {
		t.Fatalf("new session inherited history: %+v, %v", e.HistoryUsage(), err)
	}
}

func TestHistoryOversizeAndNoOpDoNotLoseCurrentState(t *testing.T) {
	e := NewEngine()
	base, err := e.Open(sampleProject())
	if err != nil {
		t.Fatal(err)
	}
	e.history.usage.ByteLimit = 1
	cmd := UpdateBoxTextCommand{PageIndex: 0, BoxID: "b1", Text: "updated"}
	tok, s, err := e.ApplyAt(base.State, cmd)
	if err != nil || !s.State.Dirty || s.CanUndo || s.Project.Pages[0].Boxes[0].Text != cmd.Text || tok.ID == "" {
		t.Fatalf("oversized action corrupted live state: %+v, %v", s.State, err)
	}
	u := e.HistoryUsage()
	if u.Trims != 1 || u.Bytes != 0 || u.Entries != 0 || e.history.boundaryID() != tok.ID {
		t.Fatalf("oversized action bypassed cap: %+v", u)
	}
	if _, after, err := e.ApplyAt(s.State, cmd); err != nil || after.State != s.State || e.HistoryUsage() != u {
		t.Fatalf("no-op changed history: %+v, %v", after.State, err)
	}
}

func TestHistoryMetadataTracksTextAndTrimsDistantRedo(t *testing.T) {
	p := sampleProject()
	h := NewEditHistory(3)
	for range 3 {
		h.Record(&p, HistoryMeta{})
	}
	before := h.usage.MetadataBytes
	large := CloneProjectEditable(&p)
	large.Pages[0].Boxes[0].Text += strings.Repeat("x", int(before))
	if delta := projectMetadataBytes(large) - projectMetadataBytes(&p); delta != before {
		t.Fatalf("wrong text cost: %d, expected %d", delta, before)
	}
	h.usage.ByteLimit = before
	start, ok := h.Jump(HistoryStart, large)
	if !ok || h.usage.Trims != 1 || h.Size() != 2 || h.usage.Bytes > before {
		t.Fatalf("oversized far redo survived: %+v", h.usage)
	}
	head, ok := h.Jump(HistoryHead, start)
	if !ok || head.Pages[0].Boxes[0].Text != p.Pages[0].Boxes[0].Text || h.CanRedo() {
		t.Fatal("jump exposed a gap after trimming redo")
	}
}

func TestHistoryGroupAtByteLimitAndCountEviction(t *testing.T) {
	p := sampleProject()
	h := NewEditHistory(2)
	meta := HistoryMeta{Label: "A", Group: "type"}
	first := h.record(&p, &p, meta)
	h.usage.ByteLimit = h.usage.Bytes
	second := h.record(&p, &p, meta)
	if h.usage.Entries != 1 || h.usage.Trims != 0 || first.ID != second.ID || !CheckUndoToken(h, second, false, false, false).OK {
		t.Fatalf("equal byte limit rejected grouped action: %+v", h.usage)
	}
	meta.Label += "B"
	third := h.record(&p, &p, meta)
	if h.usage.Trims != 1 || h.Size() != 0 || h.boundaryID() != third.ID || CheckUndoToken(h, third, false, false, false).OK {
		t.Fatalf("group label bypassed budget: %+v", h.usage)
	}
	h.usage.ByteLimit = DefaultHistoryByteLimit
	for range 3 {
		h.record(&p, &p, HistoryMeta{})
	}
	if h.usage.Entries != 2 || h.usage.EntryLimit != 2 || h.usage.Trims != 2 {
		t.Fatalf("missing count eviction: %+v", h.usage)
	}
}

func BenchmarkHistory100Edits(b *testing.B) {
	for _, kind := range []string{"text", "image"} {
		b.Run(kind, func(b *testing.B) {
			const imageSize = 128 << 10
			var u HistoryUsage
			b.ReportAllocs()
			for b.Loop() {
				h := NewEditHistory(0)
				p := sampleProject()
				p.Pages[0].ImageBytes = make([]byte, imageSize)
				for i := range 100 {
					next := CloneProjectEditable(&p)
					if kind == "image" {
						next.Pages[0].ImageBytes = make([]byte, imageSize)
						next.Pages[0].ImageBytes[0] = byte(i + 1)
					} else {
						next.Pages[0].Boxes[0].Text = fmt.Sprint(i)
					}
					h.record(&p, next, HistoryMeta{Kind: kind, At: 1})
					p = *next
				}
				u = h.usage
			}
			b.ReportMetric(float64(u.AssetCount), "assets/op")
			b.ReportMetric(float64(u.AssetBytes), "asset-B/op")
			b.ReportMetric(float64(u.MetadataBytes), "metadata-B/op")
			b.ReportMetric(float64(u.Trims), "trims/op")
		})
	}
}

func BenchmarkHistoryMetadata(b *testing.B) {
	p := sampleProject()
	p.Pages = make([]domain.Page, 50)
	for i := range p.Pages {
		p.Pages[i].Boxes = make([]domain.Box, 40)
		p.Pages[i].RetouchStrokes = []domain.RetouchStroke{{Points: make([]domain.Point2D, 4000)}}
	}
	p.TranslationMemory = &domain.TranslationMemory{Entries: make([]domain.TMEntry, 4000)}
	b.ReportAllocs()
	for b.Loop() {
		projectMetadataBytes(&p)
	}
}
