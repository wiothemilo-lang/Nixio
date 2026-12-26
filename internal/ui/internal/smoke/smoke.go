// Package smoke runs an integration journey after the Gio event loop has
// presented a frame. User gestures are exercised separately through Gio input
// routing. This package uses the same application commands as the shell.
package smoke

import (
	"bytes"
	"context"
	"fmt"
	"image/png"
	"os"
	"path/filepath"
	"runtime"

	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/storage"
)

type Chapter interface {
	OpenSample(domain.Project, bool) (document.Snapshot, error)
	ApplyEdit(document.SaveState, document.Command) (document.UndoToken, document.Snapshot, error)
	UndoEdit() (document.Snapshot, bool)
	RedoEdit() (document.Snapshot, bool)
	SaveProject(string) (storage.WriteResult, error)
	OpenFile(string, bool) (document.Snapshot, error)
}

type Exporter interface {
	ExportPagePNG(page int, path string, strict bool) (int, int, error)
	ExportChapterZIP(context.Context, string, string, bool, func(int, int)) (int, error)
}

type Operations struct {
	Chapter Chapter
	Export  Exporter
	Redraw  func(context.Context) (changed bool, err error)
	Demo    func(context.Context, string) (applied, conflicts int, err error)
	RSSMiB  func() float64
}

// Report retains the --e2e-smoke JSON contract. PeakRssMiB is a process RSS
// reading after the journey, kept under its original key for compatibility.
type Report struct {
	Toolkit              string  `json:"toolkit"`
	FirstFrameMs         float64 `json:"firstFrameMs"`
	PeakRssMiB           float64 `json:"peakRssMiB"`
	HeapAllocMiB         float64 `json:"heapAllocMiB"`
	PagesImported        int     `json:"pagesImported"`
	UndoRedoOK           bool    `json:"undoRedoOk"`
	SaveReopenOK         bool    `json:"saveReopenOk"`
	CompositeExportPNGOK bool    `json:"compositeExportPngOk"`
	CompositeExportZIPOK bool    `json:"compositeExportZipOk"`
	CSharpRedrawOK       bool    `json:"csharpRedrawOk"`
	DemoReviewApplied    int     `json:"demoReviewApplied"`
	DemoReviewConflicts  int     `json:"demoReviewConflicts"`
	NoWebViewRuntime     bool    `json:"noWebViewRuntime"`
}

func Run(ctx context.Context, dir string, sample domain.Project, firstFrameMs float64, ops Operations) (Report, error) {
	rep := Report{Toolkit: "gio-v0.10.3", FirstFrameMs: firstFrameMs, NoWebViewRuntime: true}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return rep, err
	}
	projPath := filepath.Join(dir, "e2e-chapter.khungthoai")
	pngPath := filepath.Join(dir, "page-01.png")
	zipPath := filepath.Join(dir, "chapter.zip")
	for _, name := range []string{projPath, projPath + ".bak", pngPath, zipPath} {
		if _, err := os.Lstat(name); err == nil {
			return rep, fmt.Errorf("smoke output already exists: %s", filepath.Base(name))
		} else if !os.IsNotExist(err) {
			return rep, err
		}
	}
	snap, err := ops.Chapter.OpenSample(sample, true)
	if err != nil {
		return rep, err
	}
	if snap.Project == nil || len(snap.Project.Pages) != 2 || len(snap.Project.Pages[0].Boxes) == 0 {
		return rep, fmt.Errorf("smoke sample is missing pages or dialogue")
	}
	rep.PagesImported = len(snap.Project.Pages)

	const edited = "E2E Edited Line (Tiếng Việt & 日本語)"
	bid := document.BoxKey(snap.Project.Pages[0].Boxes[0])
	_, _, err = ops.Chapter.ApplyEdit(snap.State, document.UpdateBoxTextCommand{PageIndex: 0, BoxID: bid, Text: edited})
	if err != nil {
		return rep, err
	}
	undo, ok := ops.Chapter.UndoEdit()
	if !ok || undo.Project.Pages[0].Boxes[0].Text != snap.Project.Pages[0].Boxes[0].Text {
		return rep, fmt.Errorf("undo did not restore text")
	}
	redo, ok := ops.Chapter.RedoEdit()
	if !ok || redo.Project.Pages[0].Boxes[0].Text != edited {
		return rep, fmt.Errorf("redo did not restore text")
	}
	rep.UndoRedoOK = true

	if _, err := ops.Chapter.SaveProject(projPath); err != nil {
		return rep, err
	}
	reopened, err := ops.Chapter.OpenFile(projPath, false)
	if err != nil || reopened.Project == nil || len(reopened.Project.Pages) != 2 ||
		len(reopened.Project.Pages[0].Boxes) == 0 || reopened.Project.Pages[0].Boxes[0].Text != edited {
		return rep, fmt.Errorf("reopen mismatch: %v", err)
	}
	rep.SaveReopenOK = true

	if _, _, err := ops.Export.ExportPagePNG(0, pngPath, true); err != nil {
		return rep, err
	}
	if err := verifyCompositedPNG(pngPath, reopened.Project.Pages[0].ImageBytes); err != nil {
		return rep, err
	}
	rep.CompositeExportPNGOK = true

	n, err := ops.Export.ExportChapterZIP(ctx, zipPath, domain.DefaultExportProfileID, true, nil)
	if err != nil || n != 2 {
		return rep, fmt.Errorf("exported %d pages, expected two: %v", n, err)
	}
	if err := storage.VerifyZipArchive(zipPath, []string{"page-01.png", "page-02.png"}, true); err != nil {
		return rep, err
	}
	rep.CompositeExportZIPOK = true

	if ops.Redraw != nil {
		rep.CSharpRedrawOK, err = ops.Redraw(ctx)
		if err != nil || !rep.CSharpRedrawOK {
			return rep, fmt.Errorf("live C# KTR1 redraw failed or produced no change: %v", err)
		}
	}
	applied, conflicts, err := ops.Demo(ctx, document.BoxKey(reopened.Project.Pages[0].Boxes[0]))
	if err != nil || applied != 1 || conflicts != 0 {
		return rep, fmt.Errorf("demo review apply failed: applied=%d conflicts=%d err=%v", applied, conflicts, err)
	}
	rep.DemoReviewApplied, rep.DemoReviewConflicts = applied, conflicts

	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)
	rep.HeapAllocMiB = float64(ms.HeapAlloc) / (1024 * 1024)
	if ops.RSSMiB != nil {
		rep.PeakRssMiB = ops.RSSMiB()
	}
	return rep, nil
}

func verifyCompositedPNG(path string, source []byte) error {
	raw, err := png.Decode(bytes.NewReader(source))
	if err != nil {
		return err
	}
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	defer file.Close()
	out, err := png.Decode(file)
	if err != nil {
		return err
	}
	bounds := raw.Bounds()
	if bounds != out.Bounds() {
		return fmt.Errorf("PNG export changed image bounds")
	}
	for y := bounds.Min.Y; y < bounds.Max.Y; y++ {
		for x := bounds.Min.X; x < bounds.Max.X; x++ {
			r, g, b, a := raw.At(x, y).RGBA()
			rr, gg, bb, aa := out.At(x, y).RGBA()
			if r != rr || g != gg || b != bb || a != aa {
				return nil
			}
		}
	}
	return fmt.Errorf("exported PNG contains no composited pixels")
}
