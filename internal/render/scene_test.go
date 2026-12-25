package render

import (
	"bytes"
	"errors"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

func makeSolidPNG(t *testing.T, w, h int, c color.NRGBA) []byte {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.SetNRGBA(x, y, c)
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func makeSolidJPEG(t *testing.T, w, h int, c color.NRGBA) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		for x := 0; x < w; x++ {
			img.Set(x, y, c)
		}
	}
	var buf bytes.Buffer
	if err := jpeg.Encode(&buf, img, &jpeg.Options{Quality: 95}); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func countDifferentPixels(a, b image.Image) int {
	ab := a.Bounds()
	diff := 0
	for y := ab.Min.Y; y < ab.Max.Y; y++ {
		for x := ab.Min.X; x < ab.Max.X; x++ {
			ar, ag, ab2, aa := a.At(x, y).RGBA()
			br, bg, bb2, ba := b.At(x, y).RGBA()
			if ar != br || ag != bg || ab2 != bb2 || aa != ba {
				diff++
			}
		}
	}
	return diff
}

// Regression P0-A2: exported PNG must composite visible text/balloon/retouch layers, reflect edits/opacity/visibility,
// re-encode JPEG inputs as true PNGs, and reject unsupported render features explicitly in strict mode.
func TestCompositePagePNGIncludesLetteringLayersAndVisibility(t *testing.T) {
	bg := color.NRGBA{R: 220, G: 230, B: 245, A: 255}
	basePNG := makeSolidPNG(t, 128, 128, bg)
	baseImg, err := png.Decode(bytes.NewReader(basePNG))
	if err != nil {
		t.Fatal(err)
	}

	page := domain.Page{
		ID:         "p1",
		Name:       "clean-64.png",
		Type:       "image/png",
		Size:       int64(len(basePNG)),
		Width:      128,
		Height:     128,
		ImageBytes: basePNG,
		Boxes: []domain.Box{
			{
				ID:   "b1",
				Rect: domain.Rect{X: 0.1, Y: 0.1, W: 0.8, H: 0.5},
				Style: domain.Style{
					Size: 18, Font: "DejaVu Sans", Color: "#cc0000", Align: "center",
					Fill: true, FillColor: "#ffffff", FillShape: "speech",
				},
				Text: "Xin chào 日本語",
			},
		},
		RetouchStrokes: []domain.RetouchStroke{
			{
				Mode:  "paint",
				Size:  0.12,
				Color: "#00aa00",
				Points: []domain.Point2D{
					{X: 0.85, Y: 0.85},
				},
			},
		},
	}

	// 1. Composite PNG differs significantly from raw background (contains balloon + text + paint stroke)
	out1, err := CompositePagePNG(&page, RenderOptions{StrictUnsupported: true})
	if err != nil {
		t.Fatalf("CompositePagePNG failed: %v", err)
	}
	img1, err := png.Decode(bytes.NewReader(out1))
	if err != nil {
		t.Fatalf("exported PNG failed decode: %v", err)
	}
	if img1.Bounds().Dx() != 128 || img1.Bounds().Dy() != 128 {
		t.Fatalf("unexpected exported dimensions: %v", img1.Bounds())
	}
	diffRaw := countDifferentPixels(baseImg, img1)
	if diffRaw < 400 {
		t.Fatalf("expected composited balloon+text+retouch pixels to differ from raw background, only %d pixels changed", diffRaw)
	}

	// 2. Changing dialogue text MUST change rendered pixels (not just balloon fill!)
	pageEdited := page
	pageEdited.Boxes = append([]domain.Box(nil), page.Boxes...)
	pageEdited.Boxes[0].Text = "DIFFERENT TEXT 999!"
	out2, err := CompositePagePNG(&pageEdited, RenderOptions{StrictUnsupported: true})
	if err != nil {
		t.Fatal(err)
	}
	img2, err := png.Decode(bytes.NewReader(out2))
	if err != nil {
		t.Fatal(err)
	}
	if diffText := countDifferentPixels(img1, img2); diffText < 20 {
		t.Fatalf("editing box text did not change exported PNG pixels (diff=%d)", diffText)
	}

	// 3. Changing text layer opacity to 0.4 changes blended pixel values vs opacity 1.0
	pageHalf := page
	pageHalf.Layers = domain.DefaultLayers()
	pageHalf.Layers[2].Opacity = 0.4
	outHalf, err := CompositePagePNG(&pageHalf, RenderOptions{StrictUnsupported: true})
	if err != nil {
		t.Fatal(err)
	}
	imgHalf, _ := png.Decode(bytes.NewReader(outHalf))
	if diffOp := countDifferentPixels(img1, imgHalf); diffOp < 200 {
		t.Fatalf("changing text layer opacity did not affect export (diff=%d)", diffOp)
	}

	// 4. Hiding both retouch and text layers exports pure background matching base scan
	pageHidden := page
	pageHidden.Layers = domain.DefaultLayers()
	pageHidden.Layers[1].Visible = false
	pageHidden.Layers[2].Visible = false
	outHidden, err := CompositePagePNG(&pageHidden, RenderOptions{StrictUnsupported: true})
	if err != nil {
		t.Fatal(err)
	}
	imgHidden, _ := png.Decode(bytes.NewReader(outHidden))
	if diffHidden := countDifferentPixels(baseImg, imgHidden); diffHidden != 0 {
		t.Fatalf("hiding text+retouch layers should match raw scan exactly, got %d differing pixels", diffHidden)
	}

	// 5. JPEG source scan must be encoded as a genuine PNG artifact
	jpgBytes := makeSolidJPEG(t, 64, 64, color.NRGBA{R: 250, G: 240, B: 230, A: 255})
	jpgPage := domain.Page{
		ID: "p-jpg", Name: "scan.jpg", Type: "image/jpeg", Size: int64(len(jpgBytes)),
		ImageBytes: jpgBytes,
		Boxes: []domain.Box{{
			ID: "jb1", Rect: domain.Rect{X: 0.1, Y: 0.1, W: 0.8, H: 0.4},
			Style: domain.Style{Size: 16, Font: "DejaVu Sans", Color: "#000000", Align: "center", Fill: true},
			Text:  "JPEG->PNG",
		}},
	}
	pngFromJPG, err := CompositePagePNG(&jpgPage, RenderOptions{StrictUnsupported: true})
	if err != nil {
		t.Fatalf("CompositePagePNG on JPEG failed: %v", err)
	}
	if _, err := png.Decode(bytes.NewReader(pngFromJPG)); err != nil {
		t.Fatalf("JPEG input did not produce valid PNG output: %v", err)
	}

	// 6. Strict mode explicitly refuses unsupported warp feature instead of silently dropping it
	pageWarp := page
	pageWarp.Boxes = append([]domain.Box(nil), page.Boxes...)
	wa := 20.0
	pageWarp.Boxes[0].Warp = "arc"
	pageWarp.Boxes[0].WarpAmount = &wa
	if _, err := CompositePagePNG(&pageWarp, RenderOptions{StrictUnsupported: true}); !errors.Is(err, ErrUnsupportedRenderFeature) {
		t.Fatalf("expected ErrUnsupportedRenderFeature for arc warp in strict mode, got %v", err)
	}
}
