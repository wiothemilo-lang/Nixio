package ui

import (
	"bytes"
	"container/list"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"image"
	"image/draw"
	_ "image/jpeg"
	_ "image/png"
	"math"
	"time"

	"gioui.org/f32"
	"gioui.org/io/event"
	"gioui.org/io/key"
	"gioui.org/io/pointer"
	"gioui.org/layout"
	"gioui.org/op"
	"gioui.org/op/clip"
	"gioui.org/op/paint"
	"gioui.org/unit"
	"gioui.org/widget/material"

	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/render"
)

const (
	canvasBudget    = 256 << 20 // one CPU RGBA + estimated GPU texture per entry
	lowMemoryTarget = canvasBudget / 4
)

type cachedPageImage struct {
	before        *cachedPageImage
	key           string
	img           *image.RGBA
	op            paint.ImageOp
	width, height int
}

func (p *cachedPageImage) cost() int {
	cost := p.width * p.height * 8
	if p.before != nil {
		cost += p.before.cost()
	}
	return cost
}

type PageImageCache struct {
	maxEntries, used, budget, target int
	ll                               *list.List
	items                            map[string]*list.Element
}

func NewPageImageCache(maxEntries int) *PageImageCache {
	if maxEntries <= 0 {
		maxEntries = 8
	}
	return &PageImageCache{maxEntries: maxEntries, budget: canvasBudget, target: canvasBudget, ll: list.New(), items: make(map[string]*list.Element)}
}

func (c *PageImageCache) lookup(key string) *cachedPageImage {
	if el := c.items[key]; el != nil {
		c.ll.MoveToFront(el)
		return el.Value.(*cachedPageImage)
	}
	return nil
}

func (c *PageImageCache) add(p *cachedPageImage) {
	if p == nil || c.lookup(p.key) != nil || p.cost() > c.budget {
		return
	}
	c.used += p.cost()
	c.items[p.key] = c.ll.PushFront(p)
	c.trim()
}

// An active page larger than the user-selected cache target can be the sole
// entry. The hard render limit still applies; never reduce image resolution.
func (c *PageImageCache) trim() {
	for c.ll.Len() > c.maxEntries || c.used > c.budget || (c.used > c.target && c.ll.Len() > 1) {
		el := c.ll.Back()
		old := el.Value.(*cachedPageImage)
		delete(c.items, old.key)
		c.ll.Remove(el)
		c.used -= old.cost()
	}
}

func (c *PageImageCache) setTarget(target int) {
	c.target = min(c.budget, max(lowMemoryTarget, target))
	c.trim()
}

func (c *PageImageCache) Clear() { c.ll.Init(); clear(c.items); c.used = 0 }

func rasterPage(ctx context.Context, key string, page *domain.Page, opts render.RenderOptions, budget int) *cachedPageImage {
	if ctx.Err() != nil {
		return nil
	}
	cfg, _, err := image.DecodeConfig(bytes.NewReader(page.ImageBytes))
	if err != nil || cfg.Width <= 0 || cfg.Height <= 0 || cfg.Width > budget/8/cfg.Height {
		return nil
	}
	src, err := render.RenderPageImageContext(ctx, page, opts)
	if err != nil {
		return nil
	}
	// The compositor gives this caller exclusive ownership of a fresh NRGBA.
	// Convert identical pixel positions in place, retaining only Gio's RGBA.
	rgba := &image.RGBA{Pix: src.Pix, Stride: src.Stride, Rect: src.Rect}
	const blockRows = 64
	if !src.Opaque() {
		for y := src.Rect.Min.Y; y < src.Rect.Max.Y; y += blockRows {
			if ctx.Err() != nil {
				return nil
			}
			r := image.Rect(src.Rect.Min.X, y, src.Rect.Max.X, min(src.Rect.Max.Y, y+blockRows))
			draw.Draw(rgba, r, src, r.Min, draw.Src)
		}
	}
	if ctx.Err() != nil {
		return nil
	}
	return &cachedPageImage{key: key, img: rgba, op: paint.NewImageOp(rgba), width: rgba.Bounds().Dx(), height: rgba.Bounds().Dy()}
}

func (c *PageImageCache) GetOrDecode(key string, raw []byte) (*cachedPageImage, bool) {
	key = fmt.Sprintf("source:%s:%x", key, sha256.Sum256(raw))
	if p := c.lookup(key); p != nil {
		return p, true
	}
	p := rasterPage(context.Background(), key, &domain.Page{ImageBytes: raw}, render.RenderOptions{SourceOnly: true}, c.budget)
	c.add(p)
	return p, p != nil
}

type pageResult struct {
	key   string
	image *cachedPageImage
}

// Detach unconsumed pixels immediately. The separate completion channel holds
// no page data and prevents overlapping decodes while cancellation propagates.
func (cv *CanvasView) cancelRaster() {
	if cv.stopRaster != nil {
		cv.stopRaster()
		cv.stopRaster = nil
	}
	cv.pending, cv.pendingKey = nil, ""
}

func (cv *CanvasView) purgeDerived() {
	cv.cancelRaster()
	cv.Cache.Clear()
	cv.lastKey, cv.failed = "", ""
}

func (cv *CanvasView) clearPage() {
	cv.cancelRaster()
	cv.cancelGesture()
	cv.lastKey, cv.failed = "", ""
	cv.beforeCleanup, cv.activeFit = nil, nil
}

func (cv *CanvasView) releaseChapter() {
	cv.clearPage()
	cv.Cache.Clear()
	cv.ResetFit()
}

func (cv *CanvasView) close() {
	cv.releaseChapter()
	if cv.rasterDone != nil {
		<-cv.rasterDone
		cv.rasterDone = nil
	}
}

// Only the active page can schedule a render. A buffered result allows the worker
// to exit even if the window closes. All cache and Gio state stays on the UI thread.
func (cv *CanvasView) artwork(gtx layout.Context, page *domain.Page) (*cachedPageImage, bool) {
	opts := render.RenderOptions{StrictUnsupported: true, CompareOriginal: cv.CompareOriginal, SplitRatio: float64(cv.SplitRatio)}
	before := cv.beforeCleanup
	if len(before) > 0 {
		opts = render.RenderOptions{SourceOnly: true}
	}
	key := cv.lastKey
	// A bound Engine snapshot is immutable for this generation, page and
	// revision. During zoom/pan or drag, avoid hashing the whole scan per frame.
	if cv.edits.apply == nil || key == "" || cv.lastCompare != opts.CompareOriginal || cv.lastSplit != opts.SplitRatio {
		h := sha256.New()
		h.Write(page.ImageBytes)
		h.Write(before)
		enc := json.NewEncoder(h)
		if enc.Encode(opts) != nil || enc.Encode(page.Boxes) != nil || enc.Encode(page.Layers) != nil || enc.Encode(page.RetouchStrokes) != nil {
			return nil, false
		}
		key = fmt.Sprintf("%s:%d:%s:%x", cv.state.ProjectID, cv.state.Generation, page.ExchangeID, h.Sum(nil))
		cv.lastKey, cv.lastCompare, cv.lastSplit = key, opts.CompareOriginal, opts.SplitRatio
	}
	if cv.pending != nil {
		select {
		case result := <-cv.pending:
			cv.cancelRaster()
			// Only a non-blocking buffered send and defer remain after delivery.
			cv.rasterDone = nil
			if result.key == key {
				if result.image == nil {
					cv.failed = key
				}
				cv.Cache.add(result.image)
			}
		default:
			if cv.pendingKey != key {
				cv.cancelRaster()
			}
		}
	}
	if p := cv.Cache.lookup(key); p != nil {
		return p, false
	}
	if key == cv.failed {
		return nil, false
	}
	budget := cv.Cache.budget
	// A pointer into Project.Pages would keep every other page's assets alive.
	active := *page
	build := func(ctx context.Context) *cachedPageImage {
		if len(before) == 0 {
			return rasterPage(ctx, key, &active, opts, budget)
		}
		p := rasterPage(ctx, key, &active, opts, budget/2)
		if p == nil {
			return nil
		}
		p.before = rasterPage(ctx, "", &domain.Page{ImageBytes: before}, opts, budget/2)
		if p.before == nil || p.before.width != p.width || p.before.height != p.height {
			return nil
		}
		return p
	}
	if !cv.async {
		p := build(context.Background())
		cv.Cache.add(p)
		return p, false
	}
	if cv.pending == nil {
		if cv.rasterDone != nil {
			select {
			case <-cv.rasterDone:
			default:
				gtx.Execute(op.InvalidateCmd{At: gtx.Now.Add(16 * time.Millisecond)})
				return nil, true
			}
		}
		ctx, cancel := context.WithCancel(context.Background())
		out := make(chan pageResult, 1)
		done := make(chan struct{})
		cv.pending, cv.pendingKey = out, key
		cv.rasterDone, cv.stopRaster = done, cancel
		go func() {
			defer close(done)
			image := build(ctx)
			if ctx.Err() == nil {
				out <- pageResult{key, image}
			}
		}()
	}
	gtx.Execute(op.InvalidateCmd{At: gtx.Now.Add(16 * time.Millisecond)})
	return nil, true
}

// CanvasView manages interactive GPU viewport state (zoom-to-cursor, pan, box selection, compare split).
// canvasEdits is the set of document and view actions used by the canvas.
// A standalone renderer leaves it empty and cannot commit a gesture.
type canvasEdits struct {
	apply    func(document.SaveState, document.Command) (document.UndoToken, document.Snapshot, error)
	rejected func()
	added    func(layout.Context)
	label    func(string, ...string) string
}

type CanvasView struct {
	activeFit               *sizeDraft
	beforeCleanup           []byte
	cleanupSplit            float32
	Tool                    string
	BrushSize, BrushOpacity float64
	BrushColor              string
	drawing                 *drawGesture
	lastKey                 string
	lastCompare             bool
	lastSplit               float64
	Cache                   *PageImageCache
	Zoom                    float32
	PanX                    float32
	PanY                    float32
	Fit                     bool
	CompareOriginal         bool
	SplitRatio              float32
	SelectedBoxIdx          int
	dragging                bool
	dragStart               f32.Point
	panStartX               float32
	panStartY               float32
	pointerTag              int
	active                  pointer.ID
	edits                   canvasEdits
	state                   document.SaveState
	pageIndex               int
	gesture                 *boxDrag
	pending                 <-chan pageResult
	pendingKey              string
	stopRaster              context.CancelFunc
	rasterDone              <-chan struct{}
	failed                  string
	async                   bool
}

func NewCanvasView() *CanvasView {
	return &CanvasView{
		BrushSize: 24, BrushOpacity: 1, BrushColor: "#ffffff",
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

func (cv *CanvasView) bind(snap document.Snapshot) {
	if cv.state.Generation != snap.State.Generation || cv.state.ProjectID != snap.State.ProjectID {
		cv.clearPage()
		cv.Cache.Clear()
	} else if cv.state.Revision != snap.State.Revision || cv.pageIndex != snap.Project.CurrentPage {
		cv.clearPage()
	}
	cv.state, cv.pageIndex = snap.State, snap.Project.CurrentPage
}

func (cv *CanvasView) cancelGesture() { cv.dragging = false; cv.gesture = nil; cv.drawing = nil }

type drawGesture struct {
	tool   string
	start  f32.Point
	box    domain.Rect
	stroke domain.RetouchStroke
}

func visibleLayer(page *domain.Page, kind domain.LayerKind) bool {
	for _, l := range domain.EffectiveLayers(page) {
		if l.Kind == kind && l.Visible && l.Opacity > 0 {
			return true
		}
	}
	return false
}

func (cv *CanvasView) beginDraw(page *domain.Page, p, size f32.Point) {
	if cv.edits.apply == nil || p.X < 0 || p.X >= size.X || p.Y < 0 || p.Y >= size.Y {
		return
	}
	d := &drawGesture{tool: cv.Tool, start: p}
	switch cv.Tool {
	case "text":
		if !visibleLayer(page, domain.LayerText) || domain.IsLayerKindLocked(page, domain.LayerText) {
			return
		}
	case "paint", "erase":
		if !visibleLayer(page, domain.LayerRetouch) || domain.IsLayerKindLocked(page, domain.LayerRetouch) {
			return
		}
		opacity := cv.BrushOpacity
		d.stroke = domain.RetouchStroke{Mode: cv.Tool, Size: cv.BrushSize / float64(min(size.X, size.Y)), Color: cv.BrushColor, Opacity: &opacity}
	default:
		return
	}
	d.update(p, size)
	cv.drawing = d
}

func (d *drawGesture) update(p, size f32.Point) {
	x := domain.Clamp(float64(p.X)/float64(size.X), 0, 1)
	y := domain.Clamp(float64(p.Y)/float64(size.Y), 0, 1)
	if d.tool == "text" {
		x0, y0 := float64(d.start.X)/float64(size.X), float64(d.start.Y)/float64(size.Y)
		w, h := math.Abs(x0-x), math.Abs(y0-y)
		if w*float64(size.X) < 4 && h*float64(size.Y) < 4 {
			d.box = domain.Rect{X: domain.Clamp(x0-0.15, 0, 0.7), Y: domain.Clamp(y0-0.07, 0, 0.86), W: 0.3, H: 0.14}
		} else if w*float64(size.X) >= 4 && h*float64(size.Y) >= 4 {
			d.box = domain.Rect{X: min(x0, x), Y: min(y0, y), W: w, H: h}
		} else {
			d.box = domain.Rect{}
		}
		return
	}
	pt := domain.Point2D{X: x, Y: y}
	pts := d.stroke.Points
	if len(pts) == 0 || pts[len(pts)-1] != pt {
		d.stroke.Points = append(pts, pt)
	}
}

func (cv *CanvasView) finishDraw(gtx layout.Context) {
	d := cv.drawing
	var cmd document.Command
	if d.tool == "text" {
		if _, err := domain.ValidateRect(d.box); err != nil {
			return
		}
		cmd = document.AddBoxCommand{PageIndex: cv.pageIndex, Box: domain.Box{
			Rect: d.box, Style: domain.Style{Size: 22, Font: domain.DefaultFontFamily, Color: "#171717", Align: "center", Fill: true, FillShape: "speech"},
		}}
	} else {
		cmd = document.AddRetouchStrokeCommand{PageIndex: cv.pageIndex, Stroke: d.stroke}
	}
	_, next, err := cv.edits.apply(cv.state, cmd)
	if err != nil {
		cv.edits.rejected()
		return
	}
	if d.tool == "text" {
		cv.SelectedBoxIdx = len(next.Project.Pages[cv.pageIndex].Boxes) - 1
		cv.Tool = ""
		cv.edits.added(gtx)
	}
}

func (cv *CanvasView) drawPreview(gtx layout.Context, pal Palette, size f32.Point) {
	d := cv.drawing
	defer clip.Rect(image.Rect(0, 0, int(size.X), int(size.Y))).Push(gtx.Ops).Pop()
	if d.tool == "text" {
		if d.box.W <= 0 {
			return
		}
		r, _ := boxFrame(domain.Box{Rect: d.box}, size)
		paint.FillShape(gtx.Ops, pal.Accent, clip.Stroke{Path: clip.Rect(r).Path(), Width: 2 / cv.Zoom}.Op())
		return
	}
	// The eraser's highlighted footprint is a guide, not white paint.
	col := render.ParseHexColor(d.stroke.Color, uint8(math.Round(*d.stroke.Opacity*255)))
	if d.tool == "erase" {
		col = pal.Warning
		col.A = 128
	}
	width := float32(d.stroke.Size) * min(size.X, size.Y)
	var path clip.Path
	path.Begin(gtx.Ops)
	var pos f32.Point
	for i, pt := range d.stroke.Points {
		pos = f32.Pt(float32(pt.X)*size.X, float32(pt.Y)*size.Y)
		if i == 0 {
			path.MoveTo(pos)
		} else {
			path.LineTo(pos)
		}
	}
	spec := path.End()
	if len(d.stroke.Points) > 1 {
		paint.FillShape(gtx.Ops, col, clip.Stroke{Path: spec, Width: width}.Op())
	}
	r := max(1, int(math.Round(float64(width/2))))
	cursor := clip.Ellipse(image.Rect(-r, -r, r, r).Add(pos.Round()))
	if len(d.stroke.Points) == 1 {
		paint.FillShape(gtx.Ops, col, cursor.Op(gtx.Ops))
	}
	paint.FillShape(gtx.Ops, pal.Accent, clip.Stroke{Path: cursor.Path(gtx.Ops), Width: 1 / cv.Zoom}.Op())
}

type boxDrag struct {
	guideX, guideY    float64
	original, preview domain.Box
	start             f32.Point
	handle            int // 0 body, 1..4 corners, 5 rotation
}

func boxFrame(b domain.Box, size f32.Point) (image.Rectangle, f32.Affine2D) {
	x, y := int(math.Round(b.X*float64(size.X))), int(math.Round(b.Y*float64(size.Y)))
	w, h := int(math.Round(b.W*float64(size.X))), int(math.Round(b.H*float64(size.Y)))
	center := f32.Pt(float32(x)+float32(w)/2, float32(y)+float32(h)/2)
	return image.Rect(x, y, x+w, y+h), f32.Affine2D{}.Rotate(center, float32(b.Rotation*math.Pi/180))
}

func handlePositions(r image.Rectangle, radius int) [5]image.Point {
	return [5]image.Point{r.Min, {X: r.Max.X, Y: r.Min.Y}, {X: r.Min.X, Y: r.Max.Y}, r.Max, {X: (r.Min.X + r.Max.X) / 2, Y: r.Min.Y - radius*4}}
}

func hitBox(page *domain.Page, p, size f32.Point, selected, radius int, editable bool) (int, int) {
	if editable && selected >= 0 && selected < len(page.Boxes) {
		r, tr := boxFrame(page.Boxes[selected], size)
		q := tr.Invert().Transform(p)
		for i, pt := range handlePositions(r, radius) {
			if math.Abs(float64(q.X)-float64(pt.X)) <= float64(radius) && math.Abs(float64(q.Y)-float64(pt.Y)) <= float64(radius) {
				return selected, i + 1
			}
		}
	}
	for i := len(page.Boxes) - 1; i >= 0; i-- {
		r, tr := boxFrame(page.Boxes[i], size)
		q := tr.Invert().Transform(p)
		if q.X >= float32(r.Min.X) && q.X < float32(r.Max.X) && q.Y >= float32(r.Min.Y) && q.Y < float32(r.Max.Y) {
			return i, 0
		}
	}
	return -1, 0
}

func (d *boxDrag) update(p, size f32.Point) {
	b := d.original
	w, h := float64(size.X), float64(size.Y)
	dx, dy := float64(p.X-d.start.X), float64(p.Y-d.start.Y)
	if dx == 0 && dy == 0 {
		d.preview = b
		return
	}
	switch d.handle {
	case 0:
		b.X = domain.Clamp(b.X+dx/w, 0, 1-b.W)
		b.Y = domain.Clamp(b.Y+dy/h, 0, 1-b.H)
	case 5:
		cx, cy := (b.X+b.W/2)*w, (b.Y+b.H/2)*h
		angle := func(q f32.Point) float64 { return math.Atan2(float64(q.Y)-cy, float64(q.X)-cx) }
		b.Rotation = math.Remainder(b.Rotation+(angle(p)-angle(d.start))*180/math.Pi, 360)
	default:
		// Project onto original local axes. Moving the center by half the drag
		// keeps the diagonally opposite corner stationary at every rotation.
		s, c := math.Sincos(b.Rotation * math.Pi / 180)
		dw, dh := dx*c+dy*s, dy*c-dx*s
		if d.handle == 1 || d.handle == 3 {
			dw = -dw
		}
		if d.handle <= 2 {
			dh = -dh
		}
		b.X += (dx - dw) / (2 * w)
		b.Y += (dy - dh) / (2 * h)
		b.W += dw / w
		b.H += dh / h
		if b.W*w < 2 || b.H*h < 2 {
			return
		}
	}
	if _, err := domain.ValidateRect(b.Rect); err == nil && !math.IsNaN(b.Rotation) {
		d.preview = b
	}
}

func (cv *CanvasView) commit() {
	d := cv.gesture
	if d == nil || cv.edits.apply == nil {
		return
	}
	id := document.BoxKey(d.original)
	if id == "" {
		return
	}
	var cmd document.Command
	if d.handle == 5 {
		cmd = document.RotateBoxCommand{PageIndex: cv.pageIndex, BoxID: id, Rotation: d.preview.Rotation}
	} else {
		cmd = document.MoveResizeBoxCommand{PageIndex: cv.pageIndex, BoxID: id, Rect: d.preview.Rect}
	}
	if _, _, err := cv.edits.apply(cv.state, cmd); err != nil {
		cv.edits.rejected()
	}
}

// Layout draws the interactive GPU manga canvas and handles pointer zoom/pan/box selection.
func (cv *CanvasView) Layout(gtx layout.Context, th *material.Theme, pal Palette, page *domain.Page, onSelectBox func(idx int)) layout.Dimensions {
	size := gtx.Constraints.Max
	defer clip.Rect{Max: size}.Push(gtx.Ops).Pop()
	paint.Fill(gtx.Ops, pal.CanvasBg)

	if page == nil {
		return layout.Dimensions{Size: size}
	}
	decoded, loading := cv.artwork(gtx, page)
	if decoded == nil {
		cv.cancelGesture()
		if cv.edits.apply != nil && th != nil {
			msg := "canvas.failed"
			if loading {
				msg = "canvas.loading"
			}
			layout.Center.Layout(gtx, material.Body1(th, cv.edits.label(msg)).Layout)
		}
		return layout.Dimensions{Size: size}
	}
	imgW, imgH := float32(decoded.width), float32(decoded.height)

	// Compute fit scale & centered origin
	if cv.Fit && imgW > 0 && imgH > 0 && size.X > 40 && size.Y > 40 {
		sx := float32(size.X-36) / imgW
		sy := float32(size.Y-36) / imgH
		cv.Zoom = float32(math.Min(float64(sx), float64(sy)))
		if cv.Zoom <= 0 {
			cv.Zoom = 0.5
		}
		cv.PanX = (float32(size.X) - imgW*cv.Zoom) / 2
		cv.PanY = (float32(size.Y) - imgH*cv.Zoom) / 2
	}

	// Register pointer handler for zoom-to-cursor, pan, and click-to-select box
	dimensions := f32.Pt(imgW, imgH)
	if (cv.drawing != nil && cv.Tool != cv.drawing.tool) || (cv.gesture != nil && cv.Tool != "") {
		cv.cancelGesture()
	}
	visible := visibleLayer(page, domain.LayerText)
	editable := visible && cv.edits.apply != nil && !domain.IsLayerKindLocked(page, domain.LayerText)
	radius := max(1, int(math.Round(float64(gtx.Dp(unit.Dp(6)))/float64(cv.Zoom))))
	event.Op(gtx.Ops, &cv.pointerTag)
	for {
		ev, ok := gtx.Event(pointer.Filter{
			Target:  &cv.pointerTag,
			Kinds:   pointer.Press | pointer.Drag | pointer.Release | pointer.Cancel | pointer.Scroll,
			ScrollY: pointer.ScrollRange{Min: -120, Max: 120},
		})
		if !ok {
			break
		}
		pe, ok := ev.(pointer.Event)
		if !ok {
			continue
		}
		if pe.Kind == pointer.Cancel {
			cv.cancelGesture()
			continue
		}
		if (cv.dragging || cv.gesture != nil || cv.drawing != nil) && (pe.PointerID != cv.active || pe.Kind == pointer.Press || pe.Kind == pointer.Scroll) {
			continue
		}
		pos := pe.Position.Sub(f32.Pt(cv.PanX, cv.PanY)).Mul(1 / cv.Zoom)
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
			cv.active = pe.PointerID
			hit, handle := -1, 0
			primary := decoded.before == nil && (pe.Source == pointer.Touch || pe.Buttons.Contain(pointer.ButtonPrimary)) && (!cv.CompareOriginal || pos.X >= imgW*cv.SplitRatio)
			if primary && cv.Tool != "" {
				cv.beginDraw(page, pos, dimensions)
				continue
			}
			if visible && primary {
				hit, handle = hitBox(page, pos, dimensions, cv.SelectedBoxIdx, radius, editable)
			}
			if hit >= 0 {
				changed := cv.SelectedBoxIdx != hit
				cv.SelectedBoxIdx = hit
				if changed && onSelectBox != nil {
					onSelectBox(hit)
				}
				if editable && document.BoxKey(page.Boxes[hit]) != "" {
					b := page.Boxes[hit]
					cv.gesture = &boxDrag{original: b, preview: b, start: pos, handle: handle, guideX: -1, guideY: -1}
				}
			} else {
				cv.dragging = true
				cv.dragStart = pe.Position
				cv.panStartX, cv.panStartY = cv.PanX, cv.PanY
			}
		case pointer.Drag, pointer.Release:
			if cv.drawing != nil {
				cv.drawing.update(pos, dimensions)
				if pe.Kind == pointer.Release {
					cv.finishDraw(gtx)
					gtx.Execute(op.InvalidateCmd{})
				}
			} else if cv.gesture != nil {
				d := cv.gesture
				d.guideX, d.guideY = -1, -1
				if d.handle == 0 && pe.Modifiers.Contain(key.ModShift) {
					if math.Abs(float64(pos.X-d.start.X)) > math.Abs(float64(pos.Y-d.start.Y)) {
						pos.Y = d.start.Y
					} else {
						pos.X = d.start.X
					}
				}
				d.update(pos, dimensions)
				if d.handle == 0 && pos != d.start && !pe.Modifiers.Contain(key.ModAlt) && !pe.Modifiers.Contain(key.ModShift) {
					threshold := float64(gtx.Dp(4)) / float64(cv.Zoom)
					d.preview.X, d.guideX = snapAxis(d.preview.X, d.preview.W, threshold/float64(imgW), page.Boxes, cv.SelectedBoxIdx, false)
					d.preview.Y, d.guideY = snapAxis(d.preview.Y, d.preview.H, threshold/float64(imgH), page.Boxes, cv.SelectedBoxIdx, true)
				}
				if pe.Kind == pointer.Release {
					cv.commit()
					gtx.Execute(op.InvalidateCmd{})
				}
			} else if cv.dragging && pe.Kind == pointer.Drag {
				cv.Fit = false
				cv.PanX = cv.panStartX + pe.Position.X - cv.dragStart.X
				cv.PanY = cv.panStartY + pe.Position.Y - cv.dragStart.Y
			}
			if pe.Kind == pointer.Release {
				cv.cancelGesture()
			}
		}
	}

	tr := f32.Affine2D{}.Scale(f32.Point{}, f32.Pt(cv.Zoom, cv.Zoom)).Offset(f32.Pt(cv.PanX, cv.PanY))
	defer op.Affine(tr).Push(gtx.Ops).Pop()
	if decoded.before != nil {
		split := int(math.Round(float64(imgW * cv.cleanupSplit)))
		left := clip.Rect(image.Rect(0, 0, split, decoded.height)).Push(gtx.Ops)
		decoded.before.op.Add(gtx.Ops)
		paint.PaintOp{}.Add(gtx.Ops)
		left.Pop()
		right := clip.Rect(image.Rect(split, 0, decoded.width, decoded.height)).Push(gtx.Ops)
		decoded.op.Add(gtx.Ops)
		paint.PaintOp{}.Add(gtx.Ops)
		right.Pop()
		paint.FillShape(gtx.Ops, pal.Warning, clip.Rect(image.Rect(split-1, 0, split+1, decoded.height)).Op())
		return layout.Dimensions{Size: size}
	}
	decoded.op.Add(gtx.Ops)
	paint.PaintOp{}.Add(gtx.Ops)
	if cv.CompareOriginal {
		sx := int(math.Round(float64(imgW * cv.SplitRatio)))
		paint.FillShape(gtx.Ops, pal.Warning, clip.Rect(image.Rect(sx-2, 0, sx+2, int(imgH))).Op())
		defer clip.Rect(image.Rect(sx, 0, int(imgW), int(imgH))).Push(gtx.Ops).Pop()
	}
	// Selection and drag ghost are viewport chrome only.
	if cv.drawing != nil {
		cv.drawPreview(gtx, pal, dimensions)
	} else if cv.Tool == "" && visible && cv.SelectedBoxIdx >= 0 && cv.SelectedBoxIdx < len(page.Boxes) {
		b := page.Boxes[cv.SelectedBoxIdx]
		if cv.gesture != nil {
			b = cv.gesture.preview
			if cv.gesture.guideX >= 0 {
				x := int(math.Round(cv.gesture.guideX * float64(imgW)))
				paint.FillShape(gtx.Ops, pal.Accent, clip.Rect(image.Rect(x, 0, x+max(1, int(1/cv.Zoom)), int(imgH))).Op())
			}
			if cv.gesture.guideY >= 0 {
				y := int(math.Round(cv.gesture.guideY * float64(imgH)))
				paint.FillShape(gtx.Ops, pal.Accent, clip.Rect(image.Rect(0, y, int(imgW), y+max(1, int(1/cv.Zoom)))).Op())
			}
		}
		r, rotation := boxFrame(b, dimensions)
		defer op.Affine(rotation).Push(gtx.Ops).Pop()
		paint.FillShape(gtx.Ops, pal.Accent, clip.Stroke{Path: clip.Rect(r).Path(), Width: 2.5 / cv.Zoom}.Op())
		if editable && document.BoxKey(b) != "" {
			for i, pt := range handlePositions(r, radius) {
				hr := image.Rect(-radius, -radius, radius, radius).Add(pt)
				if i == 4 {
					paint.FillShape(gtx.Ops, pal.Accent, clip.Ellipse(hr).Op(gtx.Ops))
				} else {
					paint.FillShape(gtx.Ops, pal.Accent, clip.Rect(hr).Op())
				}
			}
		}
	}
	return layout.Dimensions{Size: size}
}

// snapAxis compares normalized layout anchors. Page anchors win exact ties,
// followed by boxes in document order. A negative guide means no snap.
func snapAxis(pos, span, threshold float64, boxes []domain.Box, selected int, vertical bool) (float64, float64) {
	result, guide := pos, -1.
	consider := func(target float64) {
		for _, offset := range []float64{0, span / 2, span} {
			candidate := target - offset
			distance := math.Abs(candidate - pos)
			if distance < threshold && candidate >= 0 && candidate+span <= 1 {
				threshold = distance
				result = candidate
				guide = target
			}
		}
	}
	consider(0)
	consider(.5)
	consider(1)
	for i, b := range boxes {
		if i == selected {
			continue
		}
		lo, length := b.X, b.W
		if vertical {
			lo, length = b.Y, b.H
		}
		consider(lo)
		consider(lo + length/2)
		consider(lo + length)
	}
	return result, guide
}

func (ws *Workstation) nudge(e key.Event) {
	cv := ws.canvas
	if cv.Tool != "" || cv.gesture != nil || cv.dragging || len(cv.beforeCleanup) != 0 {
		return
	}
	s := ws.ctrl.Snapshot()
	pg := ws.currentPage(s)
	if pg == nil || pg.Width <= 0 || pg.Height <= 0 || !visibleLayer(pg, domain.LayerText) || domain.IsLayerKindLocked(pg, domain.LayerText) || ws.selectedBoxID(s) == "" {
		return
	}
	b := pg.Boxes[cv.SelectedBoxIdx]
	step := 1.
	if e.Modifiers.Contain(key.ModShift) {
		step = 10
	}
	switch e.Name {
	case key.NameLeftArrow:
		b.X -= step / float64(pg.Width)
	case key.NameRightArrow:
		b.X += step / float64(pg.Width)
	case key.NameUpArrow:
		b.Y -= step / float64(pg.Height)
	case key.NameDownArrow:
		b.Y += step / float64(pg.Height)
	}
	b.X = domain.Clamp(b.X, 0, 1-b.W)
	b.Y = domain.Clamp(b.Y, 0, 1-b.H)
	_, _, err := ws.ctrl.ApplyEdit(s.State, document.MoveResizeBoxCommand{PageIndex: s.Project.CurrentPage, BoxID: document.BoxKey(b), Rect: b.Rect})
	if err != nil {
		ws.statusMsg = ws.t("work.stale")
	}
}
