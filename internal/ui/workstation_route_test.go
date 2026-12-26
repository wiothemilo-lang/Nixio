package ui

import (
	"bytes"
	"image"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"testing"
	"time"

	"gioui.org/f32"
	"gioui.org/io/input"
	"gioui.org/io/pointer"
	"gioui.org/layout"
	"gioui.org/op"
	"gioui.org/unit"

	"github.com/wiothemilo-lang/Nixio/internal/appcore"
	"github.com/wiothemilo-lang/Nixio/internal/i18n"
	"github.com/wiothemilo-lang/Nixio/internal/storage"
)

// Use Gio's semantic bounds to target the actual pointer route without hard-coded
// coordinates that depend on a system font. All storage stays in a temp profile.
func TestWorkstationPointerRoutesOfflineEditAndExport(t *testing.T) {
	dir := t.TempDir()
	ws := NewWorkstation(Config{DisableAI: true, Locale: i18n.LocaleEN, UserDataDir: dir, WorkerPath: filepath.Join(dir, "missing-worker")})
	defer ws.Close()

	var router input.Router
	var ops op.Ops
	now := time.Now()
	frame := func() {
		now = now.Add(time.Second / 60)
		ops.Reset()
		ws.layoutRoot(layout.Context{
			Ops: &ops, Now: now, Source: router.Source(),
			Constraints: layout.Exact(image.Pt(1366, 768)),
			Metric:      unit.Metric{PxPerDp: 1, PxPerSp: 1},
		}, nil)
		router.Frame(&ops)
	}
	click := func(label string) {
		t.Helper()
		for _, node := range router.AppendSemantics(nil) {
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
			router.Queue(pointer.Event{Kind: pointer.Press, Source: pointer.Mouse, Buttons: pointer.ButtonPrimary, Position: p})
			frame()
			router.Queue(pointer.Event{Kind: pointer.Release, Source: pointer.Mouse, Position: p})
			frame()
			frame()
			return
		}
		t.Fatalf("missing enabled button %q", label)
	}

	frame()
	click("Try Sample")
	start := ws.ctrl.Engine.Snapshot()
	if ws.ctrl.DocKind() != appcore.DocSamplePractice || len(start.Project.Pages) != 2 {
		t.Fatalf("sample click did not open a practice chapter: %q", ws.statusMsg)
	}
	initialSize := start.Project.Pages[0].Boxes[0].Size
	click("A+")
	edited := ws.ctrl.Engine.Snapshot()
	if got := edited.Project.Pages[0].Boxes[0].Size; got != initialSize+2 || edited.State.Revision != start.State.Revision+1 {
		t.Fatalf("font click did not produce exactly one edit: size=%v state=%+v", got, edited.State)
	}
	click("Undo")
	if got := ws.ctrl.Engine.Snapshot().Project.Pages[0].Boxes[0].Size; got != initialSize {
		t.Fatalf("undo click left size=%v", got)
	}
	click("Redo")
	if got := ws.ctrl.Engine.Snapshot().Project.Pages[0].Boxes[0].Size; got != initialSize+2 {
		t.Fatalf("redo click left size=%v", got)
	}

	click("NIXIO")
	if got := ws.ctrl.PendingTransition(); got == nil || got.Kind != "close" {
		t.Fatal("closing dirty chapter did not show the guard")
	}
	click("Cancel")
	if ws.ctrl.PendingTransition() != nil || ws.ctrl.DocKind() != appcore.DocSamplePractice {
		t.Fatal("cancel did not preserve the chapter")
	}

	click("Save")
	saved, err := storage.ReadProjectFile(ws.ctrl.ActivePath(), false)
	if err != nil {
		t.Fatalf("save click failed: %v (%s)", err, ws.statusMsg)
	}
	if got := saved.Pages[0].Boxes[0].Size; got != initialSize+2 || ws.ctrl.Engine.Snapshot().State.Dirty {
		t.Fatalf("saved project did not preserve the edit: size=%v", got)
	}

	click("Export")
	click("Export Page PNG")
	f, err := os.Open(filepath.Join(dir, "exports", "sample-01.png"))
	if err != nil {
		t.Fatalf("export click failed: %v (%s)", err, ws.statusMsg)
	}
	defer f.Close()
	got, err := png.Decode(f)
	if err != nil {
		t.Fatal(err)
	}
	src, err := png.Decode(bytes.NewReader(saved.Pages[0].ImageBytes))
	if err != nil {
		t.Fatal(err)
	}
	if got.Bounds() != src.Bounds() || color.NRGBA64Model.Convert(got.At(1, 1)) != color.NRGBA64Model.Convert(src.At(1, 1)) {
		t.Fatalf("PNG changed the scan bounds or outside pixels: %v -> %v", src.Bounds(), got.Bounds())
	}
	differs := false
	content := image.Rect(160, 80, 710, 620).Intersect(got.Bounds())
	for y := content.Min.Y; y < content.Max.Y && !differs; y++ {
		for x := content.Min.X; x < content.Max.X; x++ {
			if color.NRGBA64Model.Convert(src.At(x, y)) != color.NRGBA64Model.Convert(got.At(x, y)) {
				differs = true
				break
			}
		}
	}
	if !differs {
		t.Fatal("PNG did not composite any lettering into the sample")
	}
}
