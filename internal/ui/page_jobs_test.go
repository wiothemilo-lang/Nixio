package ui

import (
	"strings"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/jobs"
)

func TestClosedPageQueue(t *testing.T) {
	ws := NewWorkstation(Config{LoadSample: true, UserDataDir: t.TempDir()})
	defer ws.Close()
	ws.ctrl.Scheduler.Shutdown()
	ws.canvas.SelectedBoxIdx = 0
	ws.actionPreviewRedraw("redraw")
	if !strings.Contains(ws.statusMsg, jobs.ErrClosed.Error()) {
		t.Fatalf("lost submit failure: %q", ws.statusMsg)
	}
}
func TestBrushControls(t *testing.T) {
	ws := NewWorkstation(Config{LoadSample: true, UserDataDir: t.TempDir()})
	defer ws.Close()
	ws.controls.tools[2].Click()
	renderFrame(ws, 1366, 768)
	if ws.canvas.Tool != "paint" {
		t.Fatal("paint button")
	}
	before := ws.canvas.BrushSize
	ws.controls.size.Click()
	renderFrame(ws, 1366, 768)
	if ws.canvas.BrushSize == before || ws.ctrl.Engine.Snapshot().CanUndo {
		t.Fatal("size or history")
	}
}

func TestOrganizerButtons(t *testing.T) {
	ws := NewWorkstation(Config{LoadSample: true, UserDataDir: t.TempDir()})
	defer ws.Close()
	s := ws.ctrl.Engine.Snapshot()
	ws.controls.move[1].Click()
	renderFrame(ws, 1366, 768)
	next := ws.ctrl.Engine.Snapshot()
	if next.Project.CurrentPage != 1 || next.Project.Pages[1].Name != s.Project.Pages[0].Name || !next.CanUndo {
		t.Fatal("move lost selected page")
	}
	prev, ok := ws.ctrl.Engine.Undo()
	if !ok || prev.Project.CurrentPage != 0 || prev.Project.Pages[0].Name != s.Project.Pages[0].Name {
		t.Fatal("undo")
	}
}

func TestStyleHistoryAndSnap(t *testing.T) {
	ws := NewWorkstation(Config{LoadSample: true, Width: 1366, Height: 768, UserDataDir: t.TempDir()})
	defer ws.Close()
	ws.proMode = true
	ws.canvas.SelectedBoxIdx = 0
	old := ws.ctrl.Engine.Snapshot()
	ws.controls.style[2].Click()
	renderFrame(ws, 1366, 768)
	newer := ws.ctrl.Engine.Snapshot()
	if old.Project.Pages[0].Boxes[0].Vertical == newer.Project.Pages[0].Boxes[0].Vertical || !newer.State.Dirty {
		t.Fatal("vertical button did not change style")
	}
	ws.controls.timeline.Click()
	renderFrame(ws, 1366, 768)
	if len(ws.controls.steps) != 2 {
		t.Fatal("timeline")
	}
	ws.controls.steps[0].Click()
	renderFrame(ws, 1366, 768)
	if ws.ctrl.Engine.Snapshot().State.Dirty {
		t.Fatal("jump to open state")
	}
	x, g := snapAxis(.401, .2, .002, nil, -1, false)
	if x != .4 || g != .5 {
		t.Fatal("center guide", x, g)
	}
	if x, g = snapAxis(.401, .2, .0005, nil, -1, false); x != .401 || g != -1 {
		t.Fatal("outside threshold", x, g)
	}
}

func TestBeginnerFitPreview(t *testing.T) {
	ws := NewWorkstation(Config{LoadSample: true, Width: 1366, Height: 768, UserDataDir: t.TempDir()})
	defer ws.Close()
	ws.canvas.SelectedBoxIdx = 0
	ws.actionAdjustFont(76)
	base := ws.ctrl.Engine.Snapshot()
	frame := func() { renderFrame(ws, 1366, 768) }
	ws.controls.fit.Click()
	frame()
	frame()
	if ws.canvas.activeFit == nil || ws.ctrl.Engine.Snapshot().State != base.State {
		t.Fatal("no non-destructive size preview")
	}
	ws.controls.fitCancel.Click()
	frame()
	frame()
	if ws.canvas.activeFit != nil || ws.ctrl.Engine.Snapshot().State != base.State {
		t.Fatal("cancel lost original")
	}
	ws.controls.fit.Click()
	frame()
	frame()
	if ws.canvas.activeFit == nil {
		t.Fatal("preview missing")
	}
	size := ws.canvas.activeFit.size
	ws.controls.fit.Click()
	frame()
	got := ws.ctrl.Engine.Snapshot()
	if got.State.Revision != base.State.Revision+1 || got.Project.Pages[0].Boxes[0].Size != float64(size) {
		t.Fatal("fit did not commit exactly once")
	}
}
