package domain

import (
	"math"
	"sort"
)

const (
	minPlacementCoverage = 0.45
	minPlacementIoU      = 0.08
	requiredLead         = 0.05
	LocalLetteringLimit  = 24
)

// ReadOcrBox validates integer [top, left, bottom, right] in 0..1000 and converts to [left, top, right, bottom].
func ReadOcrBox(coords []int) ([4]int, bool) {
	if len(coords) != 4 {
		return [4]int{}, false
	}
	for _, v := range coords {
		if v < 0 || v > 1000 {
			return [4]int{}, false
		}
	}
	top, left, bottom, right := coords[0], coords[1], coords[2], coords[3]
	if right <= left || bottom <= top {
		return [4]int{}, false
	}
	return [4]int{left, top, right, bottom}, true
}

// ReadModelOcrBox rounds finite float coordinates returned by LLMs before validating.
func ReadModelOcrBox(coords []float64) ([4]int, bool) {
	if len(coords) != 4 {
		return [4]int{}, false
	}
	rounded := make([]int, 4)
	for i, v := range coords {
		if !isFinite(v) {
			return [4]int{}, false
		}
		rounded[i] = int(math.Round(v))
	}
	return ReadOcrBox(rounded)
}

func ToRectangle(box [4]int) Rect {
	return Rect{
		X: float64(box[0]) / 1000.0,
		Y: float64(box[1]) / 1000.0,
		W: float64(box[2]-box[0]) / 1000.0,
		H: float64(box[3]-box[1]) / 1000.0,
	}
}

func ToCoordinates(r Rect) [4]float64 {
	return [4]float64{r.X * 1000.0, r.Y * 1000.0, (r.X + r.W) * 1000.0, (r.Y + r.H) * 1000.0}
}

func OverlapScore(first, second [4]float64) float64 {
	area := (first[2] - first[0]) * (first[3] - first[1])
	otherArea := (second[2] - second[0]) * (second[3] - second[1])
	ow := math.Min(first[2], second[2]) - math.Max(first[0], second[0])
	oh := math.Min(first[3], second[3]) - math.Max(first[1], second[1])
	if area <= 0 || otherArea <= 0 || ow <= 0 || oh <= 0 {
		return 0
	}
	inter := ow * oh
	coverage := inter / math.Min(area, otherArea)
	iou := inter / (area + otherArea - inter)
	if coverage >= minPlacementCoverage && iou >= minPlacementIoU {
		return (coverage + iou) / 2.0
	}
	return 0
}

// OrderRectangles sorts rectangles in manga RTL or LTR reading order using row clustering.
func OrderRectangles(rects []Rect, direction string) []Rect {
	out := make([]Rect, len(rects))
	copy(out, rects)
	rtl := direction != "ltr"
	sort.SliceStable(out, func(i, j int) bool {
		a, b := out[i], out[j]
		ay := a.Y + a.H/2
		by := b.Y + b.H/2
		rowTol := math.Max(a.H, b.H) * 0.55
		if math.Abs(ay-by) > rowTol {
			return ay < by
		}
		ax := a.X + a.W/2
		bx := b.X + b.W/2
		if rtl {
			return ax > bx
		}
		return ax < bx
	})
	return out
}

func RectsIntersect(a, b Rect) bool {
	return math.Min(a.X+a.W, b.X+b.W)-math.Max(a.X, b.X) > 0.001 &&
		math.Min(a.Y+a.H, b.Y+b.H)-math.Max(a.Y, b.Y) > 0.001
}

// OpenBubbleSlots filters detected bubble regions against existing boxes without overlap.
func OpenBubbleSlots(boxes []Box, detected []Rect, limit int) []Rect {
	if limit <= 0 {
		return nil
	}
	var slots []Rect
	for _, cand := range detected {
		if len(slots) >= limit {
			break
		}
		overlap := false
		for _, bx := range boxes {
			if RectsIntersect(cand, bx.Rect) {
				overlap = true
				break
			}
		}
		if overlap {
			continue
		}
		for _, sl := range slots {
			if RectsIntersect(cand, sl) {
				overlap = true
				break
			}
		}
		if !overlap {
			slots = append(slots, cand)
		}
	}
	return slots
}
