package ui

import (
	"bytes"
	"context"
	"image"
	"image/color"
	"image/png"
	"runtime"
	"strings"
	"testing"
	"time"

	"gioui.org/f32"
	"gioui.org/io/input"
	"gioui.org/io/key"
	"gioui.org/io/pointer"
	"gioui.org/layout"
	"gioui.org/op"
	"gioui.org/unit"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/i18n"
	"github.com/wiothemilo-lang/Nixio/internal/render"
)

// Exercise the same input routing order as Run. Reloading a context per click
// would miss key focus, press/release state and disabled background controls.
type gioJourney struct {
	ws     *Workstation
	router input.Router
	ops    op.Ops
	now    time.Time
	size   image.Point
	scale  float32
}

func newGioJourney(t *testing.T, cfg Config) *gioJourney {
	t.Helper()
	if cfg.UserDataDir == "" {
		cfg.UserDataDir = t.TempDir()
	}
	ws := NewWorkstation(cfg)
	t.Cleanup(ws.Close)
	j := &gioJourney{ws: ws, now: time.Now(), size: image.Pt(1366, 768), scale: 1}
	j.frame()
	return j
}

func (j *gioJourney) frame() {
	j.ops.Reset()
	j.now = j.now.Add(time.Second / 60)
	gtx := layout.Context{Ops: &j.ops, Source: j.router.Source(), Now: j.now, Constraints: layout.Exact(j.size), Metric: unit.Metric{PxPerDp: j.scale, PxPerSp: j.scale}}
	j.ws.handleShortcuts(gtx, nil)
	j.ws.layoutRoot(gtx, nil)
	j.router.Frame(&j.ops)
}

func (j *gioJourney) press(name key.Name, modifiers key.Modifiers) {
	j.router.Queue(key.Event{Name: name, Modifiers: modifiers, State: key.Press})
	j.frame()
	j.router.Queue(key.Event{Name: name, Modifiers: modifiers, State: key.Release})
	j.frame()
}

func (j *gioJourney) text() string {
	var labels []string
	for _, node := range j.router.AppendSemantics(nil) {
		labels = append(labels, node.Desc.Label)
	}
	return strings.Join(labels, "\n")
}

func (j *gioJourney) click(t *testing.T, label string) {
	t.Helper()
	for _, node := range j.router.AppendSemantics(nil) {
		d := node.Desc
		if d.Disabled || d.Gestures&input.ClickGesture == 0 || d.Bounds.Empty() {
			continue
		}
		matches := d.Label == label
		for _, child := range node.Children {
			matches = matches || child.Desc.Label == label
		}
		if !matches {
			continue
		}
		p := f32.Pt(float32(d.Bounds.Min.X+d.Bounds.Dx()/2), float32(d.Bounds.Min.Y+d.Bounds.Dy()/2))
		j.router.Queue(pointer.Event{Kind: pointer.Press, Source: pointer.Mouse, Buttons: pointer.ButtonPrimary, Position: p})
		j.frame()
		j.router.Queue(pointer.Event{Kind: pointer.Release, Source: pointer.Mouse, Position: p})
		j.frame()
		j.frame()
		return
	}
	t.Fatalf("missing button %q in %s", label, j.text())
}

func TestResourceMonitorShowsRealLimitsAndProtectsUnsavedEdits(t *testing.T) {
	j := newGioJourney(t, Config{DisableAI: true, LoadSample: true, Locale: i18n.LocaleEN})
	j.click(t, "A+")
	before := j.ws.ctrl.Snapshot()
	if !before.State.Dirty || !before.CanUndo || j.ws.canvas.Cache.used == 0 {
		t.Fatal("missing test edit or cache")
	}
	j.click(t, j.ws.t("menu.health"))
	if !j.ws.showHealthDlg {
		t.Fatal("monitor failed to open")
	}
	for _, expected := range []string{"Source images", "Undo history", "Canvas cache", "256 MiB", "Jobs", "Archived runs", "GPU", "Low memory"} {
		if !strings.Contains(j.text(), expected) {
			t.Errorf("missing monitor field %q", expected)
		}
	}
	if runtime.GOOS == "windows" && readProcessRssMiB() <= 0 {
		t.Error("Windows process memory shown as zero")
	}
	j.press("Z", key.ModShortcut)
	if !j.ws.ctrl.DocumentState().SameRevision(before.State) {
		t.Fatal("shortcut edited the document behind the monitor")
	}
	j.click(t, "Low memory")
	if !strings.Contains(j.text(), "64 MiB") {
		t.Fatal("cache target did not change")
	}
	j.click(t, "Clear cache")
	after := j.ws.ctrl.Snapshot()
	if !after.State.SameRevision(before.State) || !after.State.Dirty || !after.CanUndo || !bytes.Equal(before.Project.Pages[0].ImageBytes, after.Project.Pages[0].ImageBytes) || after.Project.Pages[0].Boxes[0].Size != before.Project.Pages[0].Boxes[0].Size {
		t.Fatal("cache maintenance changed the chapter")
	}
	j.press(key.NameEscape, 0)
	if j.ws.showHealthDlg {
		t.Fatal("Escape left monitor open")
	}
	j.press("Z", key.ModShortcut)
	if j.ws.ctrl.DocumentState().Dirty {
		t.Fatal("Undo did not resume on return to canvas")
	}
}

func TestDirtyPromptConsumesShortcutsWithoutRetargeting(t *testing.T) {
	j := newGioJourney(t, Config{DisableAI: true, LoadSample: true, Locale: i18n.LocaleEN})
	j.click(t, "A+")
	before := j.ws.ctrl.DocumentState()
	j.click(t, "NIXIO")
	for _, k := range []key.Name{"Z", "K", "S", "E"} {
		j.press(k, key.ModShortcut)
	}
	if j.ws.showPalette || j.ws.showExportDlg || !j.ws.ctrl.HasPendingTransition() || j.ws.ctrl.DocumentState() != before || j.ws.ctrl.ActivePath() != "" {
		t.Error("commands escaped the dirty prompt")
	}
	j.press(key.NameEscape, 0)
	if j.ws.ctrl.HasPendingTransition() || j.ws.ctrl.DocumentState() != before {
		t.Fatal("Escape did not preserve the pending edit")
	}
}

func TestRasterPremultiplicationPreservesTranslucentPixels(t *testing.T) {
	src := image.NewNRGBA(image.Rect(0, 0, 256, 131))
	for y := range 131 {
		for x := range 256 {
			src.SetNRGBA(x, y, color.NRGBA{uint8(y), uint8(255 - x), 143, uint8(x)})
		}
	}
	var raw bytes.Buffer
	if err := png.Encode(&raw, src); err != nil {
		t.Fatal(err)
	}
	p := &domain.Page{ImageBytes: raw.Bytes()}
	got := rasterPage(context.Background(), "alpha", p, render.RenderOptions{SourceOnly: true}, canvasBudget)
	if got == nil {
		t.Fatal("missing raster")
	}
	for y := range 131 {
		for x := range 256 {
			if want := color.RGBAModel.Convert(src.At(x, y)); got.img.RGBAAt(x, y) != want {
				t.Fatalf("pixel (%d,%d) = %v, want %v", x, y, got.img.RGBAAt(x, y), want)
			}
		}
	}
}

func TestLowMemoryTargetTrimsOnlyInactivePages(t *testing.T) {
	c := NewPageImageCache(8)
	for _, key := range []string{"old", "recent", "visible"} {
		c.add(&cachedPageImage{key: key, width: 3072, height: 2048})
	}
	c.setTarget(lowMemoryTarget)
	if c.ll.Len() != 1 || c.used > lowMemoryTarget || c.lookup("visible") == nil {
		t.Fatalf("cached %d pages at %d bytes", c.ll.Len(), c.used)
	}
	large := &cachedPageImage{key: "large", width: 4096, height: 3000}
	c.add(large)
	if c.ll.Len() != 1 || c.lookup("large") != large || c.used != large.cost() || c.used > canvasBudget {
		t.Fatal("visible full-resolution page lost or counted twice")
	}
	c.add(&cachedPageImage{key: "too-large", width: 16384, height: 16384})
	if c.lookup("too-large") != nil || c.used != large.cost() {
		t.Fatal("hard cap bypassed")
	}
	c.setTarget(-1)
	if c.target != lowMemoryTarget {
		t.Fatal("negative target accepted")
	}
	c.setTarget(canvasBudget + 1)
	if c.target != canvasBudget {
		t.Fatal("target over hard cap accepted")
	}
	c.Clear()
	if len(c.items) != 0 || c.used != 0 || c.ll.Len() != 0 {
		t.Fatal("cache retained an entry after clear")
	}
}
