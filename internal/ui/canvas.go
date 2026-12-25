package ui

import (
	"bytes"
	"container/list"
	"image"
	"image/color"
	_ "image/jpeg"
	_ "image/png"
	"math"

	"gioui.org/f32"
	"gioui.org/io/event"
	"gioui.org/io/pointer"
	"gioui.org/layout"
	"gioui.org/op"
	"gioui.org/op/clip"
	"gioui.org/op/paint"
	"gioui.org/text"
	"gioui.org/unit"
	"gioui.org/widget/material"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

type cachedPageImage struct {
	key    string
	img    image.Image
	op     paint.ImageOp
	width  int
	height int
}

// PageImageCache is a bounded LRU cache of decoded page bitmaps + GPU textures so
// 50-page chapters stay within tight RAM budgets.
type PageImageCache struct {
	maxEntries int
	ll         *list.List
	items      map[string]*list.Element
}

func NewPageImageCache(maxEntries int) *PageImageCache {
	if maxEntries <= 0 {
		maxEntries = 8
	}
	return &PageImageCache{
		maxEntries: maxEntries,
		ll:         list.New(),
		items:      make(map[string]*list.Element),
	}
}

func (c *PageImageCache) GetOrDecode(key string, raw []byte) (*cachedPageImage, bool) {
	if el, ok := c.items[key]; ok {
		c.ll.MoveToFront(el)
		return el.Value.(*cachedPageImage), true
	}
	if len(raw) == 0 {
		return nil, false
	}
	img, _, err := image.Decode(bytes.NewReader(raw))
	if err != nil {
		return nil, false
	}
	b := img.Bounds()
	entry := &cachedPageImage{
		key:    key,
		img:    img,
		op:     paint.NewImageOp(img),
		width:  b.Dx(),
		height: b.Dy(),
	}
	el := c.ll.PushFront(entry)
	c.items[key] = el
	for c.ll.Len() > c.maxEntries {
		back := c.ll.Back()
		if back != nil {
			old := back.Value.(*cachedPageImage)
			delete(c.items, old.key)
			c.ll.Remove(back)
		}
	}
	return entry, true
}

func (c *PageImageCache) Clear() {
	c.ll.Init()
	c.items = make(map[string]*list.Element)
}

// CanvasView manages interactive GPU viewport state (zoom-to-cursor, pan, box selection, compare split).
type CanvasView struct {
	Cache           *PageImageCache
	Zoom            float32
	PanX            float32
	PanY            float32
	Fit             bool
	CompareOriginal bool
	SplitRatio      float32
	SelectedBoxIdx  int
	dragging        bool
	dragStart       f32.Point
	panStartX       float32
	panStartY       float32
	pointerTag      int
}

func NewCanvasView() *CanvasView {
	return &CanvasView{
		Cache:          NewPageImageCache(8),
		Zoom:           1.0,
		Fit:            true,
		SplitRatio:     0.5,
		SelectedBoxIdx: 0,
	}
}

func (cv *CanvasView) ZoomBy(factor float32) {
	cv.Fit = false
	next := cv.Zoom * factor
	if next < 0.15 {
		next = 0.15
	}
	if next > 6.0 {
		next = 6.0
	}
	cv.Zoom = next
}

func (cv *CanvasView) ResetFit() {
	cv.Fit = true
	cv.PanX = 0
	cv.PanY = 0
}

func parseHexNRGBA(hexStr string, alpha uint8) color.NRGBA {
	if len(hexStr) != 7 || hexStr[0] != '#' {
		return color.NRGBA{R: 255, G: 255, B: 255, A: alpha}
	}
	hexByte := func(h, l byte) uint8 {
		val := func(c byte) uint8 {
			switch {
			case c >= '0' && c <= '9':
				return c - '0'
			case c >= 'a' && c <= 'f':
				return c - 'a' + 10
			case c >= 'A' && c <= 'F':
				return c - 'A' + 10
			default:
				return 0
			}
		}
		return (val(h) << 4) | val(l)
	}
	return color.NRGBA{
		R: hexByte(hexStr[1], hexStr[2]),
		G: hexByte(hexStr[3], hexStr[4]),
		B: hexByte(hexStr[5], hexStr[6]),
		A: alpha,
	}
}

func layerVisibility(page *domain.Page, kind domain.LayerKind) (visible bool, opacity float64) {
	layers := domain.EffectiveLayers(page)
	for _, l := range layers {
		if l.Kind == kind {
			if l.Visible {
				return true, l.Opacity
			}
		}
	}
	return false, 0
}

// Layout draws the interactive GPU manga canvas and handles pointer zoom/pan/box selection.
func (cv *CanvasView) Layout(gtx layout.Context, th *material.Theme, pal Palette, page *domain.Page, onSelectBox func(idx int)) layout.Dimensions {
	size := gtx.Constraints.Max
	defer clip.Rect{Max: size}.Push(gtx.Ops).Pop()
	paint.Fill(gtx.Ops, pal.CanvasBg)

	if page == nil {
		return layout.Dimensions{Size: size}
	}
	cacheKey := page.ExchangeID
	if cacheKey == "" {
		cacheKey = page.ID + ":" + page.Name
	}
	decoded, ok := cv.Cache.GetOrDecode(cacheKey, page.ImageBytes)
	if !ok {
		return layout.Dimensions{Size: size}
	}
	imgW, imgH := float32(decoded.width), float32(decoded.height)

	// Compute fit scale & centered origin
	if cv.Fit && imgW > 0 && imgH > 0 && size.X > 40 && size.Y > 40 {
		sx := float32(size.X-36) / imgW
		sy := float32(size.Y-36) / imgH
		cv.Zoom = float32(math.Min(float64(sx), float64(sy)))
		if cv.Zoom <= 0.05 {
			cv.Zoom = 0.5
		}
		cv.PanX = (float32(size.X) - imgW*cv.Zoom) / 2
		cv.PanY = (float32(size.Y) - imgH*cv.Zoom) / 2
	}

	// Register pointer handler for zoom-to-cursor, pan, and click-to-select box
	event.Op(gtx.Ops, &cv.pointerTag)
	for {
		ev, ok := gtx.Event(pointer.Filter{
			Target:  &cv.pointerTag,
			Kinds:   pointer.Press | pointer.Drag | pointer.Release | pointer.Scroll,
			ScrollY: pointer.ScrollRange{Min: -120, Max: 120},
		})
		if !ok {
			break
		}
		pe, ok := ev.(pointer.Event)
		if !ok {
			continue
		}
		switch pe.Kind {
		case pointer.Scroll:
			oldZoom := cv.Zoom
			factor := float32(1.1)
			if pe.Scroll.Y > 0 {
				factor = 0.9
			}
			cv.ZoomBy(factor)
			// Zoom anchored at cursor position
			ratio := cv.Zoom / oldZoom
			cv.PanX = pe.Position.X - (pe.Position.X-cv.PanX)*ratio
			cv.PanY = pe.Position.Y - (pe.Position.Y-cv.PanY)*ratio
		case pointer.Press:
			// Check hit test against boxes in page coordinates
			px := (pe.Position.X - cv.PanX) / cv.Zoom
			py := (pe.Position.Y - cv.PanY) / cv.Zoom
			hit := -1
			for i := len(page.Boxes) - 1; i >= 0; i-- {
				b := page.Boxes[i]
				bx, by := float32(b.X)*imgW, float32(b.Y)*imgH
				bw, bh := float32(b.W)*imgW, float32(b.H)*imgH
				if px >= bx && px <= bx+bw && py >= by && py <= by+bh {
					hit = i
					break
				}
			}
			if hit >= 0 {
				cv.SelectedBoxIdx = hit
				if onSelectBox != nil {
					onSelectBox(hit)
				}
			} else {
				cv.dragging = true
				cv.dragStart = pe.Position
				cv.panStartX = cv.PanX
				cv.panStartY = cv.PanY
			}
		case pointer.Drag:
			if cv.dragging {
				cv.Fit = false
				cv.PanX = cv.panStartX + (pe.Position.X - cv.dragStart.X)
				cv.PanY = cv.panStartY + (pe.Position.Y - cv.dragStart.Y)
			}
		case pointer.Release:
			cv.dragging = false
		}
	}

	// Render page image + layers inside transformed GPU coordinate space
	tr := f32.Affine2D{}.Scale(f32.Pt(0, 0), f32.Pt(cv.Zoom, cv.Zoom)).Offset(f32.Pt(cv.PanX, cv.PanY))
	stack := op.Affine(tr).Push(gtx.Ops)

	// Draw base scan
	decoded.op.Add(gtx.Ops)
	paint.PaintOp{}.Add(gtx.Ops)

	// Optional Before/After split compare clips edited layers to the right half
	var compareClip *clip.Stack
	if cv.CompareOriginal {
		splitX := int(imgW * cv.SplitRatio)
		st := clip.Rect{Min: image.Pt(splitX, 0), Max: image.Pt(int(imgW), int(imgH))}.Push(gtx.Ops)
		compareClip = &st
	}

	// Retouch layer strokes
	if retouchVis, retouchOp := layerVisibility(page, domain.LayerRetouch); retouchVis && len(page.RetouchStrokes) > 0 {
		for _, rs := range page.RetouchStrokes {
			if rs.Hidden || len(rs.Points) == 0 {
				continue
			}
			alpha := uint8(math.Round(retouchOp * 255))
			col := parseHexNRGBA(rs.Color, alpha)
			if rs.Mode == "inpaint" {
				col = color.NRGBA{R: 255, G: 255, B: 255, A: alpha}
			}
			rPx := int(math.Max(2, rs.Size*float64(math.Min(float64(imgW), float64(imgH)))/2))
			for _, pt := range rs.Points {
				cx, cy := int(pt.X*float64(imgW)), int(pt.Y*float64(imgH))
				rect := image.Rect(cx-rPx, cy-rPx, cx+rPx, cy+rPx)
				paint.FillShape(gtx.Ops, col, clip.Ellipse{Min: rect.Min, Max: rect.Max}.Op(gtx.Ops))
			}
		}
	}

	// Text & balloon layer
	if textVis, textOp := layerVisibility(page, domain.LayerText); textVis {
		alpha := uint8(math.Round(textOp * 255))
		for i, bx := range page.Boxes {
			x0 := int(math.Round(bx.X * float64(imgW)))
			y0 := int(math.Round(bx.Y * float64(imgH)))
			w := int(math.Round(bx.W * float64(imgW)))
			h := int(math.Round(bx.H * float64(imgH)))
			if w < 4 || h < 4 {
				continue
			}
			boxRect := image.Rect(x0, y0, x0+w, y0+h)

			// Fill shape & v6 balloon outlines
			if bx.Fill {
				fillHex := bx.FillColor
				if fillHex == "" {
					fillHex = "#ffffff"
				}
				fillCol := parseHexNRGBA(fillHex, alpha)
				var shapeOp clip.Op
				switch domain.BalloonShape(bx.FillShape) {
				case domain.ShapeEllipse, domain.ShapeSpeech, domain.ShapeThought:
					shapeOp = clip.Ellipse{Min: boxRect.Min, Max: boxRect.Max}.Op(gtx.Ops)
				case domain.ShapeRounded:
					rad := int(math.Min(float64(w), float64(h)) * 0.2)
					shapeOp = clip.RRect{Rect: boxRect, NE: rad, NW: rad, SE: rad, SW: rad}.Op(gtx.Ops)
				case domain.ShapeShout:
					// Draw spiky star polygon for shout balloon
					var p clip.Path
					p.Begin(gtx.Ops)
					cx, cy := float32(x0)+float32(w)/2, float32(y0)+float32(h)/2
					rx, ry := float32(w)/2, float32(h)/2
					spikes := 16
					for s := 0; s < spikes*2; s++ {
						ang := float64(s) * math.Pi / float64(spikes)
						rMul := float32(1.0)
						if s%2 == 1 {
							rMul = 0.78
						}
						pt := f32.Pt(cx+rx*rMul*float32(math.Cos(ang)), cy+ry*rMul*float32(math.Sin(ang)))
						if s == 0 {
							p.MoveTo(pt)
						} else {
							p.LineTo(pt)
						}
					}
					p.Close()
					shapeOp = clip.Outline{Path: p.End()}.Op()
				default:
					shapeOp = clip.Rect(boxRect).Op()
				}
				// Draw balloon tail behind the ellipse fill so the neck merges cleanly
				if domain.HasBalloonTail(bx.FillShape) {
					ink := color.NRGBA{R: 23, G: 23, B: 23, A: alpha}
					bw := float32(domain.BalloonBorderWidth(float64(w), float64(h)))
					tip := domain.TailPoint(bx.FillShape, bx.TailX, bx.TailY, float64(w), float64(h))
					cx, cy := float32(x0)+float32(w)/2, float32(y0)+float32(h)/2
					var tp clip.Path
					tp.Begin(gtx.Ops)
					tp.MoveTo(f32.Pt(cx-float32(w)*0.09, cy+float32(h)*0.30))
					tp.LineTo(f32.Pt(cx+float32(tip.X), cy+float32(tip.Y)))
					tp.LineTo(f32.Pt(cx+float32(w)*0.09, cy+float32(h)*0.30))
					tp.Close()
					tailSpec := tp.End()
					paint.FillShape(gtx.Ops, fillCol, clip.Outline{Path: tailSpec}.Op())
					paint.FillShape(gtx.Ops, ink, clip.Stroke{Path: tailSpec, Width: bw}.Op())
				}

				paint.FillShape(gtx.Ops, fillCol, shapeOp)

				// Balloon ink border
				if domain.IsBalloonShape(bx.FillShape) {
					ink := color.NRGBA{R: 23, G: 23, B: 23, A: alpha}
					bw := float32(domain.BalloonBorderWidth(float64(w), float64(h)))
					if domain.BalloonShape(bx.FillShape) != domain.ShapeShout {
						borderRRect := clip.RRect{Rect: boxRect, NE: h / 2, NW: h / 2, SE: h / 2, SW: h / 2}
						paint.FillShape(gtx.Ops, ink, clip.Stroke{Path: borderRRect.Path(gtx.Ops), Width: bw}.Op())
					}
				}
			}

			// Render lettering text centered horizontally and vertically inside box bounds
			padX := int(float64(w) * (1.0 - domain.BalloonTextScale(bx.FillShape)) * 0.5)
			if padX < 10 {
				padX = 10
			}
			off := op.Offset(image.Pt(x0+padX, y0+8)).Push(gtx.Ops)
			textGtx := gtx
			textGtx.Constraints = layout.Exact(image.Pt(maxInt(1, w-padX*2), maxInt(1, h-16)))
			layout.Center.Layout(textGtx, func(gtx layout.Context) layout.Dimensions {
				lbl := material.Body1(th, bx.Text)
				lbl.TextSize = unit.Sp(bx.Size)
				lbl.Color = parseHexNRGBA(bx.Color, alpha)
				lbl.Alignment = text.Middle
				if bx.Align == "left" {
					lbl.Alignment = text.Start
				} else if bx.Align == "right" {
					lbl.Alignment = text.End
				}
				return lbl.Layout(gtx)
			})
			off.Pop()

			// Selection outline & corner handles for active box
			if i == cv.SelectedBoxIdx {
				selCol := pal.Accent
				strokeOp := clip.Stroke{
					Path:  clip.Rect(boxRect).Path(),
					Width: 2.5 / cv.Zoom,
				}.Op()
				paint.FillShape(gtx.Ops, selCol, strokeOp)
				hs := int(math.Max(4, float64(6/cv.Zoom)))
				for _, corner := range []image.Point{
					{x0, y0}, {x0 + w, y0}, {x0, y0 + h}, {x0 + w, y0 + h},
				} {
					hr := image.Rect(corner.X-hs, corner.Y-hs, corner.X+hs, corner.Y+hs)
					paint.FillShape(gtx.Ops, selCol, clip.Rect(hr).Op())
				}
			}
		}
	}

	if compareClip != nil {
		compareClip.Pop()
		// Draw split compare divider line
		sx := int(imgW * cv.SplitRatio)
		div := image.Rect(sx-2, 0, sx+2, int(imgH))
		paint.FillShape(gtx.Ops, pal.Warning, clip.Rect(div).Op())
	}

	stack.Pop()
	return layout.Dimensions{Size: size}
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}
