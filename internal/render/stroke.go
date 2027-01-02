package render

import (
	"context"
	"image"
	"image/color"
	"math"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

// Rasterize a union of round segments. Each pixel receives the stroke's
// opacity once, even when the pointer reverses or samples overlap.
func paintStroke(dst *image.NRGBA, s domain.RetouchStroke) {
	_ = paintStrokeContext(context.Background(), dst, s)
}

func paintStrokeContext(ctx context.Context, dst *image.NRGBA, s domain.RetouchStroke) error {
	opacity := 1.
	if s.Opacity != nil {
		opacity = domain.Clamp(*s.Opacity, 0, 1)
	}
	if opacity == 0 || len(s.Points) == 0 {
		return ctx.Err()
	}
	alpha := uint8(math.Round(255 * opacity))
	col := ParseHexColor(s.Color, alpha)
	if s.Mode == "inpaint" {
		col = color.NRGBA{255, 255, 255, alpha}
	}
	w, h := dst.Bounds().Dx(), dst.Bounds().Dy()
	r := math.Max(1.5, s.Size*float64(min(w, h))/2)
	seen := make([]uint64, (w*h+63)/64)
	ax, ay := s.Points[0].X*float64(w), s.Points[0].Y*float64(h)
	for _, p := range s.Points {
		bx, by := p.X*float64(w), p.Y*float64(h)
		dx, dy := bx-ax, by-ay
		length2 := dx*dx + dy*dy
		for y := max(0, int(math.Floor(min(ay, by)-r))); y < min(h, int(math.Ceil(max(ay, by)+r))); y++ {
			if err := ctx.Err(); err != nil {
				return err
			}
			py := float64(y) + .5
			lo, hi := ax, bx
			if dy != 0 {
				lo = ax + dx*domain.Clamp((py-r-ay)/dy, 0, 1)
				hi = ax + dx*domain.Clamp((py+r-ay)/dy, 0, 1)
			}
			for x := max(0, int(math.Floor(min(lo, hi)-r))); x < min(w, int(math.Ceil(max(lo, hi)+r))); x++ {
				i := y*w + x
				bit := uint64(1) << (i % 64)
				if seen[i/64]&bit != 0 {
					continue
				}
				px := float64(x) + .5
				t := 0.
				if length2 > 0 {
					t = domain.Clamp(((px-ax)*dx+(py-ay)*dy)/length2, 0, 1)
				}
				ux, uy := px-ax-t*dx, py-ay-t*dy
				if ux*ux+uy*uy > r*r {
					continue
				}
				seen[i/64] |= bit
				base := dst.NRGBAAt(x, y)
				if s.Mode == "erase" {
					base.A = uint8(math.Round(float64(base.A) * (1 - opacity)))
				} else {
					base = overNRGBA(base, col)
				}
				dst.SetNRGBA(x, y, base)
			}
		}
		ax, ay = bx, by
	}
	return ctx.Err()
}
