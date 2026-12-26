package appcore

import (
	"fmt"
	"image/color"
	"path/filepath"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

// Exercise actual import, command, persistence and export boundaries without providers.
func TestEditorFivePages(t *testing.T) {
	dir := t.TempDir()
	c := NewController(Options{UserDataDir: dir})
	defer c.Shutdown()
	var plan SmartImportPlan
	for i := range 5 {
		data := makePNGBytes(t, 192, 256, color.NRGBA{R: uint8(i * 40), G: 200, B: 255, A: 255})
		plan.Items = append(plan.Items, ImportCandidate{Name: fmt.Sprintf("p%d.png", i), Width: 192, Height: 256, MIME: "image/png", Bytes: data})
	}
	p, err := BuildProjectFromImport(plan, "rtl", false)
	if err != nil {
		t.Fatal(err)
	}
	s, err := c.OpenNewProject(p, true)
	if err != nil {
		t.Fatal(err)
	}
	id := document.PageKey(p.Pages[0])
	apply := func(cmd document.Command) {
		t.Helper()
		_, next, err := c.Engine.ApplyAt(s.State, cmd)
		if err != nil || next.State.Revision != s.State.Revision+1 {
			t.Fatalf("failed %T: %v", cmd, err)
		}
		s = next
	}
	apply(document.MovePageCommand{From: 0, To: 3, PageID: id})
	for i := range 3 {
		b := domain.Box{Rect: domain.Rect{X: .1, Y: .1 + float64(i)*.25, W: .55, H: .2}, Style: domain.Style{Size: 14, Font: "DejaVu Sans", Color: "#111111", Align: "center", Fill: true, FillShape: "speech"}, Text: "Xin chào"}
		apply(document.AddBoxCommand{PageIndex: 3, Box: b})
	}
	bid := document.BoxKey(s.Project.Pages[3].Boxes[0])
	apply(document.RotateBoxCommand{PageIndex: 3, BoxID: bid, Rotation: 17})
	apply(document.MoveResizeBoxCommand{PageIndex: 3, BoxID: bid, Rect: domain.Rect{X: .2, Y: .1, W: .65, H: .2}})
	for _, mode := range []string{"paint", "erase"} {
		apply(document.AddRetouchStrokeCommand{PageIndex: 3, Stroke: domain.RetouchStroke{Mode: mode, Size: .03, Color: "#ff0000", Points: []domain.Point2D{{X: .1, Y: .95}, {X: .8, Y: .95}}}})
	}
	if _, ok := c.Engine.Undo(); !ok {
		t.Fatal("undo")
	}
	if _, ok := c.Engine.Redo(); !ok {
		t.Fatal("redo")
	}
	dest := filepath.Join(dir, "chapter.khungthoai")
	if _, err = c.SaveProject(dest); err != nil {
		t.Fatal(err)
	}
	if s, err = c.OpenFile(dest, true); err != nil {
		t.Fatal(err)
	}
	pg := s.Project.Pages[3]
	if document.PageKey(pg) != id || len(pg.Boxes) != 3 || document.BoxKey(pg.Boxes[0]) != bid || pg.Boxes[0].Rotation != 17 || len(pg.RetouchStrokes) != 2 {
		t.Fatalf("lost identity or overlays on reopen %q -> %q", id, document.PageKey(pg))
	}
	if _, _, err = c.ExportPagePNG(3, filepath.Join(dir, "proof.png"), true); err != nil {
		t.Fatal(err)
	}
	if n, err := c.ExportChapterZIP(t.Context(), filepath.Join(dir, "chapter.zip"), "", true, nil); err != nil || n != 5 {
		t.Fatal(n, err)
	}
}
