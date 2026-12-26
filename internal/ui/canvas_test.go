package ui

import (
	"bytes"
	"image"
	"image/draw"
	"image/png"
	"math"
	"testing"
	"time"

	"gioui.org/f32"
	"gioui.org/gpu/headless"
	"gioui.org/io/input"
	"gioui.org/io/pointer"
	"gioui.org/layout"
	"gioui.org/op"
	"gioui.org/unit"

	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/render"
)

func TestCanvasContentReplacement(t *testing.T) {
	cache := NewPageImageCache(4)
	first := RenderSyntheticMangaPage(128, 128, 1)
	second := RenderSyntheticMangaPage(145, 128, 2)
	for _, raw := range [][]byte{first, second, first, second} {
		got, ok := cache.GetOrDecode("same", raw)
		cfg, err := png.DecodeConfig(bytes.NewReader(raw))
		if err != nil || !ok || got.width != cfg.Width {
			t.Fatalf("stale page %v, expected width %d", ok, cfg.Width)
		}
	}
}

func TestCanvasArtworkMatchesPNG(t *testing.T) {
	cv := NewCanvasView()
	page := BuildOfflineSampleProject().Pages[0]
	page.ImageBytes = RenderSyntheticMangaPage(450, 640, 1)
	page.Boxes[0].Rotation = 17
	page.Boxes[0].Uppercase = true
	page.Boxes[0].StrokeWidth = 1
	page.Boxes[0].StrokeColor = "#ff0000"
	page.Boxes[1].Vertical = true
	page.Boxes[1].Text = "日本語"
	opacity := 0.5
	page.RetouchStrokes = []domain.RetouchStroke{
		{Mode: "paint", Color: "#55aa55", Opacity: &opacity, Size: 0.1, Points: []domain.Point2D{{X: 0.5, Y: 0.45}}},
		{Mode: "erase", Size: 0.04, Points: []domain.Point2D{{X: 0.5, Y: 0.45}}},
	}
	var router input.Router
	for _, dpi := range []float32{1, 1.25, 1.5} {
		gtx := layout.Context{Ops: new(op.Ops), Source: router.Source(), Now: time.Now(), Constraints: layout.Exact(image.Pt(450, 640)), Metric: unit.Metric{PxPerDp: dpi, PxPerSp: dpi}}
		cv.Layout(gtx, nil, Palette{}, &page, nil)
		got := cv.Cache.ll.Front().Value.(*cachedPageImage).img
		data, err := render.CompositePagePNG(&page, render.RenderOptions{StrictUnsupported: true})
		if err != nil {
			t.Fatal(err)
		}
		want, err := png.Decode(bytes.NewReader(data))
		if err != nil {
			t.Fatal(err)
		}
		pixels := func(img image.Image) []byte {
			dst := image.NewRGBA(img.Bounds())
			draw.Draw(dst, dst.Bounds(), img, image.Point{}, draw.Src)
			return dst.Pix
		}
		if !bytes.Equal(pixels(got), pixels(want)) {
			t.Fatalf("artwork differs at DPI %g", dpi)
		}
		page.Boxes[0].Text += "!"
	}
}

func TestCanvasByteLRU(t *testing.T) {
	c := NewPageImageCache(8)
	c.budget = 2 * 128 * 128 * 8
	for i := 0; i < 50; i++ {
		raw := RenderSyntheticMangaPage(80+i, 128, i)
		if _, ok := c.GetOrDecode("id", raw); !ok {
			t.Fatal(i)
		}
		if c.used > c.budget {
			t.Fatal("byte budget exceeded")
		}
	}
	if len(c.items) != 1 {
		t.Fatalf("expected eviction, got %d", len(c.items))
	}
	if _, ok := c.GetOrDecode("large", RenderSyntheticMangaPage(256, 256, 7)); ok {
		t.Fatal("accepted oversize image")
	}
	c.Clear()
	if c.used != 0 || len(c.items) != 0 {
		t.Fatal("dirty cache after clear")
	}
}

func TestCanvasPointerGesture(t *testing.T) {
	ws := NewWorkstation(Config{UserDataDir: t.TempDir()})
	defer ws.Close()
	project := BuildOfflineSampleProject()
	pg := &project.Pages[0]
	pg.Width, pg.Height = 400, 500
	pg.ImageBytes = RenderSyntheticMangaPage(400, 500, 1)
	pg.Size = int64(len(pg.ImageBytes))
	pg.Boxes[0].Rect = domain.Rect{X: 0.25, Y: 0.2, W: 0.5, H: 0.2}
	eng := ws.ctrl.Engine
	original, err := eng.Open(project)
	if err != nil {
		t.Fatal(err)
	}
	cv := ws.canvas
	cv.Fit = false
	var router input.Router
	frame := func() {
		snap := eng.Snapshot()
		cv.bind(ws, snap)
		gtx := layout.Context{Ops: new(op.Ops), Source: router.Source(), Now: time.Now(), Constraints: layout.Exact(image.Pt(400, 500)), Metric: unit.Metric{PxPerDp: 1, PxPerSp: 1}}
		cv.Layout(gtx, ws.theme, ws.palette, &snap.Project.Pages[0], nil)
		router.Frame(gtx.Ops)
	}
	frame()
	send := func(kind pointer.Kind, x, y float32) {
		var buttons pointer.Buttons
		if kind == pointer.Press || kind == pointer.Move {
			buttons = pointer.ButtonPrimary
		}
		router.Queue(pointer.Event{Kind: kind, Buttons: buttons, Position: f32.Pt(x, y)})
		frame()
	}
	for i, tc := range []struct {
		x, y, tx, ty float32
		want         domain.Rect
		angle        float64
	}{
		{200, 150, 220, 180, domain.Rect{X: 0.30, Y: 0.26, W: 0.5, H: 0.2}, 0},
		{300, 200, 320, 225, domain.Rect{X: 0.25, Y: 0.2, W: 0.55, H: 0.25}, 0},
		{200, 76, 274, 150, pg.Boxes[0].Rect, 90},
	} {
		send(pointer.Press, tc.x, tc.y)
		send(pointer.Move, tc.tx, tc.ty)
		if cv.gesture == nil || eng.Snapshot().CanUndo {
			t.Fatalf("preview %d", i)
		}
		send(pointer.Release, tc.tx, tc.ty)
		got := eng.Snapshot().Project.Pages[0].Boxes[0]
		if got.Rect != tc.want || math.Abs(got.Rotation-tc.angle) > 0.001 {
			t.Fatalf("gesture %d got %+v, angle %.2f", i, got.Rect, got.Rotation)
		}
		snap, ok := eng.Undo()
		if !ok || snap.CanUndo || snap.Project.Pages[0].Boxes[0].Rect != original.Project.Pages[0].Boxes[0].Rect {
			t.Fatal("expected one undo")
		}
		frame()
	}
	send(pointer.Press, 200, 150)
	send(pointer.Move, 220, 180)
	send(pointer.Cancel, 220, 180)
	if cv.gesture != nil || eng.Snapshot().CanUndo {
		t.Fatal("cancel mutated document")
	}
	send(pointer.Press, 200, 150)
	send(pointer.Move, 220, 180)
	if _, err := eng.Open(project); err != nil {
		t.Fatal(err)
	}
	send(pointer.Release, 220, 180)
	if eng.Snapshot().CanUndo {
		t.Fatal("reopen accepted stale gesture")
	}
	frame()
	for _, tool := range []string{"text", "paint", "erase"} {
		cv.Tool = tool
		cv.BrushSize = 12
		cv.BrushColor = "#ff0000"
		cv.BrushOpacity = 0.5
		before := eng.Snapshot()
		send(pointer.Press, 300, 275)
		send(pointer.Move, 100, 225)
		if cv.drawing == nil || eng.Snapshot().State.Revision != before.State.Revision {
			t.Fatalf("%s preview changed document", tool)
		}
		send(pointer.Cancel, 100, 225)
		if cv.drawing != nil || eng.Snapshot().State.Revision != before.State.Revision {
			t.Fatalf("%s cancel changed document", tool)
		}
		send(pointer.Press, 300, 275)
		send(pointer.Move, 100, 225)
		send(pointer.Release, 100, 225)
		after := eng.Snapshot()
		if after.State.Revision != before.State.Revision+1 {
			t.Fatalf("%s failed to commit once: %s", tool, ws.statusMsg)
		}
		page := after.Project.Pages[0]
		if tool == "text" {
			if len(page.Boxes) != 3 || document.BoxKey(page.Boxes[2]) == "" || cv.SelectedBoxIdx != 2 || page.Boxes[2].X != 0.25 || page.Boxes[2].Y != 0.45 {
				t.Fatalf("bad box creation: %+v", page.Boxes)
			}
		} else {
			strokes := page.RetouchStrokes
			if len(strokes) != len(before.Project.Pages[0].RetouchStrokes)+1 {
				t.Fatal("wrong stroke count")
			}
			st := strokes[len(strokes)-1]
			if st.Mode != tool || len(st.Points) != 2 || st.Size != 0.03 || st.Opacity == nil || *st.Opacity != 0.5 {
				t.Fatalf("bad stroke: %+v", st)
			}
		}
		frame()
	}
	for i := 0; i < 3; i++ {
		if _, ok := eng.Undo(); !ok {
			t.Fatal("expected undo")
		}
	}
	if eng.Snapshot().CanUndo {
		t.Fatal("extra gesture history")
	}
	cv.Tool = ""
	cv.SelectedBoxIdx = 0
	if _, _, err := eng.Apply(eng.Snapshot().State.Revision, document.ToggleLayerLockCommand{PageIndex: 0, LayerIndex: 2}); err != nil {
		t.Fatal(err)
	}
	locked := eng.Snapshot().State.Revision
	frame()
	send(pointer.Press, 200, 150)
	send(pointer.Move, 220, 180)
	send(pointer.Release, 220, 180)
	if eng.Snapshot().State.Revision != locked {
		t.Fatal("locked layer changed")
	}
}

func TestCanvasGioReadback(t *testing.T) {
	const w, h = 450, 640
	gpu, err := headless.NewWindow(w, h)
	if err != nil {
		t.Skipf("headless GPU unavailable: %v", err)
	}
	defer gpu.Release()
	page := BuildOfflineSampleProject().Pages[0]
	page.ImageBytes = RenderSyntheticMangaPage(w, h, 1)
	page.Boxes[0].Rotation = 17
	page.Boxes[0].Uppercase = true
	page.Boxes[0].Text = "Tiếng Việt"
	page.Boxes[1].Vertical = true
	page.Boxes[1].Text = "日本語"
	cv := NewCanvasView()
	cv.Fit = false
	cv.SelectedBoxIdx = -1
	var router input.Router
	gtx := layout.Context{Ops: new(op.Ops), Source: router.Source(), Now: time.Now(), Constraints: layout.Exact(image.Pt(w, h)), Metric: unit.Metric{PxPerDp: 1.5, PxPerSp: 1.5}}
	cv.Layout(gtx, nil, DarkPalette, &page, nil)
	if err := gpu.Frame(gtx.Ops); err != nil {
		t.Fatal(err)
	}
	got := image.NewRGBA(image.Rect(0, 0, w, h))
	if err := gpu.Screenshot(got); err != nil {
		t.Fatal(err)
	}
	raw, err := render.CompositePagePNG(&page, render.RenderOptions{StrictUnsupported: true})
	if err != nil {
		t.Fatal(err)
	}
	want, err := png.Decode(bytes.NewReader(raw))
	if err != nil {
		t.Fatal(err)
	}
	rgba := image.NewRGBA(got.Bounds())
	draw.Draw(rgba, rgba.Bounds(), want, image.Point{}, draw.Src)
	worst := 0
	for i, v := range rgba.Pix {
		worst = max(worst, int(math.Abs(float64(v)-float64(got.Pix[i]))))
	}
	t.Logf("1:1 screenshot vs decoded PNG, max channel delta %d", worst)
	// The framebuffer goes through sRGB/linear conversions on the GPU.
	if worst > 2 {
		t.Fatalf("max channel delta %d exceeds 2/255", worst)
	}
}

func TestCanvasRotatedHit(t *testing.T) {
	b := domain.Box{Rect: domain.Rect{X: .25, Y: .2, W: .5, H: .2}, Style: domain.Style{Rotation: 90}}
	page := domain.Page{Boxes: []domain.Box{b, b}}
	size := f32.Pt(400, 500)
	for _, test := range []struct {
		p    f32.Point
		want int
	}{{f32.Pt(200, 70), 1}, {f32.Pt(110, 110), -1}} {
		if got, _ := hitBox(&page, test.p, size, -1, 6, true); got != test.want {
			t.Fatalf("hit at %v = %d want %d", test.p, got, test.want)
		}
	}
}

func TestCanvasDelayedRasterDiscard(t *testing.T) {
	cv := NewCanvasView()
	cv.async = true
	page := domain.Page{ImageBytes: RenderSyntheticMangaPage(128, 128, 1)}
	gtx := layout.Context{Ops: new(op.Ops), Now: time.Now()}
	if p, waiting := cv.artwork(gtx, &page); p != nil || !waiting {
		t.Fatal("expected background raster")
	}
	// Delay result consumption until the selected page changes.
	old := <-cv.pending
	next := domain.Page{ImageBytes: RenderSyntheticMangaPage(129, 128, 2)}
	ready := make(chan pageResult, 1)
	ready <- old
	cv.pending = ready
	if p, waiting := cv.artwork(gtx, &next); p != nil || !waiting || cv.Cache.used != 0 {
		t.Fatal("published stale raster")
	}
	ready <- <-cv.pending
	cv.pending = ready
	if p, waiting := cv.artwork(gtx, &next); waiting || p == nil || p.width != 129 {
		t.Fatal("wrong raster after switch")
	}
}
