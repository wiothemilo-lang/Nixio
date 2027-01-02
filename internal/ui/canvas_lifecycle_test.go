package ui

import (
	"crypto/sha256"
	"image"
	"runtime"
	"testing"
	"time"

	"gioui.org/layout"
	"gioui.org/op"

	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

func TestClosingChapterOrWindowReleasesUnconsumedCanvasResult(t *testing.T) {
	for _, action := range []string{"window", "chapter"} {
		t.Run(action, func(t *testing.T) {
			ws := NewWorkstation(Config{UserDataDir: t.TempDir(), DisableAI: true})
			t.Cleanup(ws.Close)
			cv := ws.canvas
			cv.async = true
			page := domain.Page{ImageBytes: RenderSyntheticMangaPage(128, 128, 1)}
			cv.beforeCleanup = RenderSyntheticMangaPage(128, 128, 2)
			gtx := layout.Context{Ops: new(op.Ops), Now: time.Now()}
			if _, waiting := cv.artwork(gtx, &page); !waiting {
				t.Fatal("expected a cleanup comparison")
			}
			// Model a finished render waiting for the next Gio frame. Home has
			// no canvas frame to drain it, even after the window is resized.
			result := <-cv.pending
			if result.image == nil || result.image.before == nil {
				t.Fatal("fixture did not produce both textures")
			}
			ready := make(chan pageResult, 1)
			ready <- result
			cv.pending = ready
			cv.Cache.add(result.image)
			if action == "chapter" {
				if _, err := ws.ctrl.CloseDocument(false); err != nil {
					t.Fatal(err)
				}
			} else {
				ws.Close()
			}
			if cv.pending != nil || cv.Cache.used != 0 || len(cv.beforeCleanup) != 0 || cv.lastKey != "" {
				t.Fatalf("closed %s retains a render: pending=%v cache=%d source=%d", action, cv.pending != nil, cv.Cache.used, len(cv.beforeCleanup))
			}
		})
	}
}

func TestCanvasRebindDoesNotRetainAnOldPage(t *testing.T) {
	cv := NewCanvasView()
	s := document.Snapshot{Project: document.NewEmptyProject(), State: document.SaveState{Generation: 10}}
	cv.bind(s)
	for _, change := range []string{"page", "revision", "generation"} {
		cv.beforeCleanup = make([]byte, 1<<20)
		cv.failed = "old"
		cv.pending = make(chan pageResult, 1)
		switch change {
		case "page":
			s.Project.CurrentPage++
		case "revision":
			s.State.Revision++
		case "generation":
			s.State.Generation++
		}
		cv.bind(s)
		if len(cv.beforeCleanup) > 0 || cv.pending != nil || cv.failed != "" {
			t.Errorf("stale canvas state on %s switch", change)
		}
	}
}

func BenchmarkCanvasActivePage(b *testing.B) {
	for _, kind := range []string{"Page", "CleanupCompare"} {
		b.Run(kind, func(b *testing.B) {
			const w, h = 3840, 2160
			cv := NewCanvasView()
			page := domain.Page{ImageBytes: RenderSyntheticMangaPage(w, h, 1)}
			if kind == "CleanupCompare" {
				cv.beforeCleanup = RenderSyntheticMangaPage(w, h, 2)
			}
			b.Logf(`{"width":%d,"height":%d,"codec":"PNG","sourceBytes":%d,"comparisonBytes":%d,"sha256":"%x"}`, w, h, len(page.ImageBytes), len(cv.beforeCleanup), sha256.Sum256(page.ImageBytes))
			gtx := layout.Context{Ops: new(op.Ops), Now: time.Now()}
			runtime.GC()
			b.ReportAllocs()
			for b.Loop() {
				cv.Cache.Clear()
				p, waiting := cv.artwork(gtx, &page)
				if p == nil || waiting || p.img.Bounds() != image.Rect(0, 0, w, h) || (p.before != nil) != (kind == "CleanupCompare") || cv.Cache.used > cv.Cache.budget {
					b.Fatal("invalid canvas frame")
				}
			}
			b.ReportMetric(float64(cv.Cache.used), "estimated-cache-B")
		})
	}
}
