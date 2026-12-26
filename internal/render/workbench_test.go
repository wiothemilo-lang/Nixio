package render

import (
	"image/color"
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
