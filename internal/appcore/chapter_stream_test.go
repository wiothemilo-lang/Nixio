package appcore

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image"
	"image/png"
	"math/rand/v2"
	"os"
	"path/filepath"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/storage"
)

func TestChapterZipGuardsAndCancellation(t *testing.T) {
	dir := t.TempDir()
	ctrl := NewController(Options{UserDataDir: dir})
	defer ctrl.Shutdown()
	src := filepath.Join(dir, "source.khungthoai")
	if _, err := storage.WriteProjectAtomic(src, makeProjectFixture(t, "chapter"), "", false); err != nil {
		t.Fatal(err)
	}
	if _, err := ctrl.OpenFile(src, false); err != nil {
		t.Fatal(err)
	}
	orig, err := os.ReadFile(src)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := ctrl.ExportChapterZIP(context.Background(), src, "", true, nil); err == nil {
		t.Fatal("allowed source overwrite")
	}
	if _, _, err := ctrl.ExportPagePNG(0, src, true); err == nil {
		t.Fatal("allowed PNG source overwrite")
	}
	if after, err := os.ReadFile(src); err != nil || !bytes.Equal(orig, after) {
		t.Fatal("source modified")
	}
	out := t.TempDir()
	dest := filepath.Join(out, "chapter.zip")
	if err := os.WriteFile(dest, []byte("prior"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := ctrl.ExportChapterZIP(context.Background(), dest, "naver", true, nil); err == nil {
		t.Fatal("unsupported profile accepted")
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	n, err := ctrl.ExportChapterZIP(ctx, dest, "", true, func(done, total int) {
		if done != 1 || total != 1 {
			t.Fatalf("progress %d/%d", done, total)
		}
		cancel()
	})
	if n != 0 || !errors.Is(err, context.Canceled) {
		t.Fatalf("count %d, error %v", n, err)
	}
	if data, err := os.ReadFile(dest); err != nil || string(data) != "prior" {
		t.Fatal("destination changed")
	}
	if files, err := os.ReadDir(out); err != nil || len(files) != 1 {
		t.Fatal("temporary file leaked")
	}
}

// Use distinct synthetic pages with incompressible pixels so retaining the
// encoded chapter has a measurable cost. Setup is outside the timed export.
func BenchmarkChapterZip50(b *testing.B) {
	dir := b.TempDir()
	ctrl := NewController(Options{UserDataDir: dir})
	defer ctrl.Shutdown()
	p := document.NewEmptyProject()
	p.CurrentPage = 0
	rng := rand.New(rand.NewPCG(11, 12))
	for i := range 50 {
		img := image.NewNRGBA(image.Rect(0, 0, 192, 256))
		for j := 0; j < len(img.Pix); j += 4 {
			v := rng.Uint32()
			img.Pix[j], img.Pix[j+1], img.Pix[j+2], img.Pix[j+3] = byte(v), byte(v>>8), byte(v>>16), 255
		}
		var buf bytes.Buffer
		if err := png.Encode(&buf, img); err != nil {
			b.Fatal(err)
		}
		id := fmt.Sprintf("11111111-1111-4111-8111-%012d", i+1)
		boxID := fmt.Sprintf("22222222-2222-4222-8222-%012d", i+1)
		p.Pages = append(p.Pages, domain.Page{
			ID: id, ExchangeID: id, Name: fmt.Sprintf("page-%02d.png", i+1), Type: "image/png",
			ImageBytes: buf.Bytes(), Size: int64(buf.Len()), Width: 192, Height: 256,
			Unplaced:       []domain.UnplacedLine{},
			Boxes:          []domain.Box{{ID: boxID, ExchangeID: boxID, Rect: domain.Rect{X: .1, Y: .1, W: .75, H: .2}, Text: "Hello", Style: domain.Style{Size: 18, Font: "DejaVu Sans", Color: "#222222", Align: "center"}}},
			RetouchStrokes: []domain.RetouchStroke{{Mode: "paint", Color: "#ffffff", Size: .03, Points: []domain.Point2D{{X: .5, Y: .5}, {X: .6, Y: .6}}}},
		})
	}
	if _, err := ctrl.OpenSample(*p, true); err != nil {
		b.Fatal(err)
	}
	dest := filepath.Join(dir, "chapter.zip")
	b.ReportAllocs()
	b.ResetTimer()
	for range b.N {
		if n, err := ctrl.ExportChapterZIP(context.Background(), dest, "", true, nil); err != nil || n != 50 {
			b.Fatalf("export %d: %v", n, err)
		}
	}
}
