package render

import (
	"math"

	"golang.org/x/image/font"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

func lineAdvance(b domain.Box, face font.Face) int {
	m := face.Metrics()
	lh := domain.DefaultLineHeight
	if b.LineHeight != nil {
		lh = *b.LineHeight
	}
	return max(8, int(math.Round(math.Max(float64(m.Ascent.Ceil()+m.Descent.Ceil()), b.Size)*lh)))
}

// Estimate overflow against the balloon's inset text rectangle. This uses the
// drawing face and the scene's actual wrap, not a character-count heuristic.
func overflows(b domain.Box, face font.Face, lines []string, w, h int) bool {
	if len(lines) == 0 {
		return false
	}
	scale := domain.BalloonTextScale(b.FillShape)
	pad := int(math.Ceil(2 * (b.StrokeWidth + b.ShadowBlur)))
	maxW := w - 2*max(4, int(float64(w)*(1-scale)*.5)) - pad
	maxH := int(float64(h)*scale) - pad
	if b.Vertical {
		if len(lines)*int(math.Round(math.Max(b.Size, 10)*1.15)) > maxW {
			return true
		}
		for _, line := range lines {
			if len(clusters(line))*int(math.Round(b.Size*1.08)) > maxH {
				return true
			}
		}
		return false
	}
	if lineAdvance(b, face)*len(lines) > maxH {
		return true
	}
	for _, line := range lines {
		if font.MeasureString(face, line).Ceil() > maxW {
			return true
		}
	}
	return false
}

// FitText returns a proposed whole-pixel size. The caller owns preview and commit.
func FitText(pg *domain.Page, b domain.Box, lower, upper int) (int, bool) {
	if pg == nil || lower < 8 || upper > 400 || lower > upper || b.Text == "" {
		return 0, false
	}
	sample := *pg
	sample.RetouchStrokes = nil
	sample.Boxes = []domain.Box{b}
	best := 0
	for lower <= upper {
		mid := (lower + upper) / 2
		sample.Boxes[0].Size = float64(mid)
		scene, err := BuildPageScene(&sample, RenderOptions{StrictUnsupported: true})
		if err != nil || len(scene.Boxes) != 1 {
			return 0, false
		}
		if scene.Boxes[0].Overflow {
			upper = mid - 1
		} else {
			best = mid
			lower = mid + 1
		}
	}
	return best, best != 0
}
