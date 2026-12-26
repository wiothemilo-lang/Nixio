package render

import (
	"image"
	"image/color"
	"math"
	"strings"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

func TestWorkbenchWrap(t *testing.T) {
	s := "a\u0302\u0301  b"
	got := WrapTextLines(s, nil, 8)
	if strings.Join(got, "") != s || got[0] != "a\u0302\u0301" {
		t.Fatalf("split cluster or lost spaces: %q", got)
	}
}
func TestWorkbenchStroke(t *testing.T) {
	opacity := .5
	st := domain.RetouchStroke{Mode: "paint", Size: .1, Color: "#ffffff", Opacity: &opacity, Points: []domain.Point2D{{X: .1, Y: .5}, {X: .9, Y: .5}, {X: .1, Y: .5}}}
	p := domain.Page{Width: 100, Height: 100, ImageBytes: makeSolidPNG(t, 100, 100, color.NRGBA{A: 255}), RetouchStrokes: []domain.RetouchStroke{st}}
	for i, want := range []uint8{128, 64, 64} {
		img, err := RenderPageImage(&p, RenderOptions{})
		if err != nil {
			t.Fatal(err)
		}
		for x := 10; x <= 90; x++ {
			if got := img.NRGBAAt(x, 50).R; got != want {
				t.Errorf("step %d x=%d got %d want %d", i, x, got, want)
				break
			}
		}
		st.Mode = "erase"
		if i == 1 {
			zero := 0.
			st.Opacity = &zero
		}
		p.RetouchStrokes = append(p.RetouchStrokes, st)
	}
}

func TestFitUsesScene(t *testing.T) {
	p := domain.Page{Width: 400, Height: 400}
	b := domain.Box{Text: "Hello there world", Rect: domain.Rect{W: .5, H: .25}, Style: domain.Style{Size: 96, StrokeWidth: 2, FillShape: "speech"}}
	for _, v := range []bool{true, false} {
		b.Vertical = v
		size, ok := FitText(&p, b, 8, 96)
		if !ok || size >= 96 || b.Size != 96 {
			t.Fatal(size, ok)
		}
		b2 := b
		b2.Size = float64(size)
		p.Boxes = []domain.Box{b2}
		scene, err := BuildPageScene(&p, RenderOptions{})
		if err != nil || scene.Boxes[0].Overflow {
			t.Fatal("proposed size overflows", err)
		}
		if _, ok = FitText(&p, b, 96, 96); ok {
			t.Fatal("ignored minimum")
		}
	}
}

func TestStrokeRasterMatchesSegmentDistance(t *testing.T) {
	for _, tc := range []struct {
		name   string
		points []domain.Point2D
	}{
		{"tap", []domain.Point2D{{X: .5, Y: .5}}},
		{"left edge", []domain.Point2D{{X: 0, Y: 0}, {X: 0, Y: 1}}},
		{"right edge", []domain.Point2D{{X: 1, Y: 1}, {X: 1, Y: 0}}},
		{"ascending diagonal", []domain.Point2D{{X: .1, Y: .9}, {X: .9, Y: .1}}},
		{"descending diagonal", []domain.Point2D{{X: .1, Y: .1}, {X: .9, Y: .9}}},
		{"stationary samples", []domain.Point2D{{X: .5, Y: .5}, {X: .5, Y: .5}, {X: .5, Y: .5}}},
		{"backtracking", []domain.Point2D{{X: .2, Y: .2}, {X: .8, Y: .2}, {X: .2, Y: .2}}},
		{"self-crossing", []domain.Point2D{{X: .1, Y: .1}, {X: .9, Y: .9}, {X: .9, Y: .1}, {X: .1, Y: .9}}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			const width, height, radius = 41, 27, 2.75
			img := image.NewNRGBA(image.Rect(0, 0, width, height))
			opacity := .5
			paintStroke(img, domain.RetouchStroke{
				Mode: "paint", Size: 2 * radius / height, Color: "#ffffff", Opacity: &opacity, Points: tc.points,
			})
			for y := 0; y < height; y++ {
				for x := 0; x < width; x++ {
					want := uint8(0)
					for i, end := range tc.points {
						start := tc.points[max(i-1, 0)]
						ax := start.X*width - (float64(x) + .5)
						ay := start.Y*height - (float64(y) + .5)
						bx := end.X*width - (float64(x) + .5)
						by := end.Y*height - (float64(y) + .5)
						distance := min(math.Hypot(ax, ay), math.Hypot(bx, by))
						dx, dy := bx-ax, by-ay
						if ax*dx+ay*dy < 0 && bx*dx+by*dy > 0 {
							distance = math.Abs(ax*by-ay*bx) / math.Hypot(dx, dy)
						}
						if distance <= radius {
							want = 128
							break
						}
					}
					if got := img.NRGBAAt(x, y).A; got != want {
						t.Fatalf("pixel (%d,%d) alpha %d, expected %d", x, y, got, want)
					}
				}
			}
		})
	}
}
