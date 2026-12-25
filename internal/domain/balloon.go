package domain

import "math"

// BalloonShape enumerates the v6 editable comic balloon shapes alongside basic shapes.
type BalloonShape string

const (
	ShapeRect    BalloonShape = "rect"
	ShapeEllipse BalloonShape = "ellipse"
	ShapeRounded BalloonShape = "rounded"
	ShapeSpeech  BalloonShape = "speech"
	ShapeThought BalloonShape = "thought"
	ShapeShout   BalloonShape = "shout"
)

const BalloonInk = "#171717"

// TailCoords stores a balloon tail tip as percentage of box width/height from centre.
type TailCoords struct {
	TailX float64 `json:"tailX"`
	TailY float64 `json:"tailY"`
}

// Extent represents local pixel bounds relative to a box centre.
type Extent struct {
	MinX float64
	MaxX float64
	MinY float64
	MaxY float64
}

// Point2D represents a 2D point in float64 coordinates.
type Point2D struct {
	X float64 `json:"x"`
	Y float64 `json:"y"`
}

// HandlePos represents percentage coordinates inside a rotated box outline.
type HandlePos struct {
	Left float64
	Top  float64
}

var balloonTailDefaults = map[BalloonShape]TailCoords{
	ShapeSpeech:  {TailX: -18, TailY: 95},
	ShapeThought: {TailX: -30, TailY: 135},
}

var balloonTextScales = map[BalloonShape]float64{
	ShapeSpeech:  0.94,
	ShapeThought: 0.90,
	ShapeShout:   0.74,
}

func Clamp(v, minV, maxV float64) float64 {
	if v < minV {
		return minV
	}
	if v > maxV {
		return maxV
	}
	return v
}

func isFinite(v float64) bool {
	return !math.IsNaN(v) && !math.IsInf(v, 0)
}

// IsValidFillShape returns true for both legacy shapes and v6 comic balloons.
func IsValidFillShape(shape string) bool {
	switch BalloonShape(shape) {
	case ShapeRect, ShapeEllipse, ShapeRounded, ShapeSpeech, ShapeThought, ShapeShout:
		return true
	default:
		return false
	}
}

// IsBalloonShape returns true only for v6 balloon shapes (speech, thought, shout).
func IsBalloonShape(shape string) bool {
	switch BalloonShape(shape) {
	case ShapeSpeech, ShapeThought, ShapeShout:
		return true
	default:
		return false
	}
}

// HasBalloonTail returns true for speech and thought balloons.
func HasBalloonTail(shape string) bool {
	return BalloonShape(shape) == ShapeSpeech || BalloonShape(shape) == ShapeThought
}

// BalloonTextScale returns the inner text chord scale for a fill shape.
func BalloonTextScale(shape string) float64 {
	if s, ok := balloonTextScales[BalloonShape(shape)]; ok {
		return s
	}
	return 1.0
}

// ResolveTail fills per-shape defaults and clamps to [-BalloonTailLimit, BalloonTailLimit].
func ResolveTail(shape string, tailX, tailY *float64) TailCoords {
	fb, ok := balloonTailDefaults[BalloonShape(shape)]
	if !ok {
		fb = balloonTailDefaults[ShapeSpeech]
	}
	tx := fb.TailX
	if tailX != nil && isFinite(*tailX) {
		tx = Clamp(*tailX, -BalloonTailLimit, BalloonTailLimit)
	}
	ty := fb.TailY
	if tailY != nil && isFinite(*tailY) {
		ty = Clamp(*tailY, -BalloonTailLimit, BalloonTailLimit)
	}
	return TailCoords{TailX: tx, TailY: ty}
}

// TailPoint returns the tail tip in the box's local pixel frame (origin at centre).
func TailPoint(shape string, tailX, tailY *float64, w, h float64) Point2D {
	t := ResolveTail(shape, tailX, tailY)
	return Point2D{
		X: (t.TailX / 100.0) * w,
		Y: (t.TailY / 100.0) * h,
	}
}

// BalloonBorderWidth computes the proportional outline width matching src/balloon.js.
func BalloonBorderWidth(w, h float64) float64 {
	return Clamp(math.Min(w, h)*0.022, 1, 7)
}

// BalloonExtent returns local pixel bounds including tail tip padding for export crops.
func BalloonExtent(shape string, tailX, tailY *float64, w, h float64) Extent {
	ext := Extent{MinX: -w / 2, MaxX: w / 2, MinY: -h / 2, MaxY: h / 2}
	if !HasBalloonTail(shape) {
		return ext
	}
	tip := TailPoint(shape, tailX, tailY, w, h)
	pad := math.Min(w, h) * 0.13
	ext.MinX = math.Min(ext.MinX, tip.X-pad)
	ext.MaxX = math.Max(ext.MaxX, tip.X+pad)
	ext.MinY = math.Min(ext.MinY, tip.Y-pad)
	ext.MaxY = math.Max(ext.MaxY, tip.Y+pad)
	return ext
}

// TailHandlePosition returns the handle position in percent inside the rotated outline.
func TailHandlePosition(shape string, tailX, tailY *float64) HandlePos {
	t := ResolveTail(shape, tailX, tailY)
	return HandlePos{Left: 50 + t.TailX/2, Top: 50 + t.TailY/2}
}

func roundZero(v float64) float64 {
	r := math.Round(v)
	if r == 0 {
		return 0
	}
	return r
}

// TailFromPagePoint converts a page-space pixel point into box-relative tail percentages.
func TailFromPagePoint(box Box, px, py, imgW, imgH float64) TailCoords {
	w := math.Max(1, box.W*imgW)
	h := math.Max(1, box.H*imgH)
	angle := box.Rotation * math.Pi / 180.0
	dx := px - (box.X+box.W/2)*imgW
	dy := py - (box.Y+box.H/2)*imgH
	cos := math.Cos(-angle)
	sin := math.Sin(-angle)
	tx := roundZero(Clamp((dx*cos-dy*sin)/w*100.0, -BalloonTailLimit, BalloonTailLimit))
	ty := roundZero(Clamp((dx*sin+dy*cos)/h*100.0, -BalloonTailLimit, BalloonTailLimit))
	return TailCoords{TailX: tx, TailY: ty}
}

// NudgeTail shifts a balloon tail by a page-space fractional delta (dx, dy).
func NudgeTail(box Box, dx, dy, imgW, imgH float64) TailCoords {
	angle := box.Rotation * math.Pi / 180.0
	stepX := dx * math.Max(1, imgW)
	stepY := dy * math.Max(1, imgH)
	cos := math.Cos(-angle)
	sin := math.Sin(-angle)
	localX := stepX*cos - stepY*sin
	localY := stepX*sin + stepY*cos
	cur := ResolveTail(box.FillShape, box.TailX, box.TailY)
	tx := roundZero(Clamp(cur.TailX+localX/math.Max(1, box.W*imgW)*100.0, -BalloonTailLimit, BalloonTailLimit))
	ty := roundZero(Clamp(cur.TailY+localY/math.Max(1, box.H*imgH)*100.0, -BalloonTailLimit, BalloonTailLimit))
	return TailCoords{TailX: tx, TailY: ty}
}
