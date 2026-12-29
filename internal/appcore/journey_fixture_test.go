package appcore

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"image"
	"image/png"
	"io"
	"os"
	"path/filepath"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/storage"
)

// Only hashes and dimensions survive fixture generation. Never retain the
// source project's image buffers across the post-close measurement boundary.
type journeyDimensions struct {
	Chapter         int    `json:"chapter"`
	Seed            int    `json:"first_page_seed"`
	Width           int    `json:"width"`
	Height          int    `json:"height"`
	Pages           int    `json:"pages"`
	Pixels          int64  `json:"pixels"`
	Codec           string `json:"codec"`
	CompressedBytes int64  `json:"compressed_bytes"`
	FileBytes       int64  `json:"file_bytes"`
	SHA256          string `json:"fixture_sha256"`
}

type journeyFixture struct {
	journeyDimensions
	PageSHA256      []string `json:"page_sha256"`
	path, projectID string
}

func journeyFileHash(tb testing.TB, path string) string {
	tb.Helper()
	f, err := os.Open(path)
	if err != nil {
		tb.Fatal("could not open synthetic chapter for verification")
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		tb.Fatal("could not hash synthetic chapter")
	}
	return hex.EncodeToString(h.Sum(nil))
}

// One grayscale surface is reused only for encoding. Each PNG has different
// pixels, a separate backing array and a deterministic, page-specific seed.
func journeyPNG(tb testing.TB, img *image.Gray, seed int) []byte {
	tb.Helper()
	for y := 0; y < img.Rect.Dy(); y++ {
		row := img.Pix[y*img.Stride : (y+1)*img.Stride]
		for x := range row {
			row[x] = byte(seed*37 + (x/32)*7 + (y/48)*13)
		}
	}
	var buf bytes.Buffer
	enc := png.Encoder{CompressionLevel: png.BestSpeed}
	if err := enc.Encode(&buf, img); err != nil {
		tb.Fatal(err)
	}
	return buf.Bytes()
}

func makeJourneyFixture(tb testing.TB, dir string, chapter, pages, width, height int, seen map[string]bool) journeyFixture {
	tb.Helper()
	const firstSeed = 1729
	f := journeyFixture{
		journeyDimensions: journeyDimensions{
			Chapter: chapter, Seed: firstSeed + (chapter-1)*pages,
			Width: width, Height: height, Pages: pages, Codec: "png-gray8",
			Pixels: int64(width) * int64(height) * int64(pages),
		},
		path:      filepath.Join(dir, fmt.Sprintf("synthetic-%d.khungthoai", chapter)),
		projectID: fmt.Sprintf("aaaaaaaa-bbbb-4ccc-8ddd-%012d", chapter),
	}
	p := document.NewEmptyProject()
	p.ProjectID = f.projectID
	p.CurrentPage = 0
	img := image.NewGray(image.Rect(0, 0, width, height))
	for i := range pages {
		seed := f.Seed + i
		data := journeyPNG(tb, img, seed)
		digest := sha256Hex(data)
		if seen[digest] {
			tb.Fatalf("duplicate PNG at chapter %d page %d", chapter, i+1)
		}
		seen[digest] = true
		f.PageSHA256 = append(f.PageSHA256, digest)
		f.CompressedBytes += int64(len(data))
		p.Pages = append(p.Pages, domain.Page{
			ExchangeID: fmt.Sprintf("11111111-1111-4111-8111-%012d", seed),
			Name:       fmt.Sprintf("page-%03d.png", i+1), Type: "image/png", Size: int64(len(data)), ImageBytes: data,
			Boxes: []domain.Box{{
				ExchangeID: fmt.Sprintf("22222222-2222-4222-8222-%012d", seed),
				Rect:       domain.Rect{X: 0.1, Y: 0.1, W: 0.6, H: 0.3},
				Style:      domain.Style{Size: 18, Font: domain.DefaultFontFamily, Color: "#111111", Align: "center"},
				Text:       fmt.Sprintf("Trang %d 日本語", i+1),
			}}, Unplaced: []domain.UnplacedLine{},
		})
	}
	result, err := storage.WriteProjectAtomic(f.path, *p, "", false)
	if err != nil {
		tb.Fatalf("creating chapter %d failed (%T)", chapter, err)
	}
	f.FileBytes = result.Bytes
	f.SHA256 = journeyFileHash(tb, f.path)
	return f
}

func (f journeyFixture) verify(tb testing.TB, s document.Snapshot) {
	tb.Helper()
	if s.State.ProjectID != f.projectID || s.Project == nil || len(s.Project.Pages) != f.Pages || s.CanUndo || s.CanRedo || s.State.Dirty || s.State.Revision != s.State.SavedRevision {
		tb.Fatalf("chapter %d opened with stale identity, history or save state", f.Chapter)
	}
	for i, page := range s.Project.Pages {
		cfg, err := png.DecodeConfig(bytes.NewReader(page.ImageBytes))
		if err != nil || cfg.Width != f.Width || cfg.Height != f.Height || sha256Hex(page.ImageBytes) != f.PageSHA256[i] || len(page.Boxes) != 1 || page.Boxes[0].Text != fmt.Sprintf("Trang %d 日本語", i+1) {
			tb.Fatalf("chapter %d page %d content changed", f.Chapter, i+1)
		}
	}
}
