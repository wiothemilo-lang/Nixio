package ui

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"io"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"runtime/metrics"
	"strings"
	"sync"
	"testing"
	"time"

	"gioui.org/f32"
	"gioui.org/io/pointer"
	"gioui.org/layout"
	"gioui.org/unit"

	"github.com/wiothemilo-lang/Nixio/internal/agent/orchestrator"
	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/i18n"
	"github.com/wiothemilo-lang/Nixio/internal/provider"
	"github.com/wiothemilo-lang/Nixio/internal/render"
	"github.com/wiothemilo-lang/Nixio/internal/storage"
)

const (
	journeyB02OperationTimeout = 30 * time.Second
	journeyB02TotalTimeout     = 5 * time.Minute
	journeyB02PageSwitches     = 25
	journeyB02Strokes          = 100
	journeyB02Width            = 320
	journeyB02Height           = 448
	journeyB02EntryLimit       = 4 << 20
	journeyB02ProviderHost     = "127.0.0.1:1"
	journeyB02ProviderEndpoint = "http://" + journeyB02ProviderHost + "/v1"
)

// This is one CPU-raster/Gio-input journey with a retained workstation. The
// canvas-only frames follow TestCanvasPointerGesture's coordinate convention;
// sidebar and review decisions use the full root and its persistent router.
// It deliberately does not create a native window or a headless GPU context.
func TestJourneyB02IntegratedHeadlessGio(t *testing.T) {
	ctx, cancel := context.WithTimeout(t.Context(), journeyB02TotalTimeout)
	defer cancel()
	unsupported := map[string]string{
		"native_launch_first_editable":   "unmeasured: constructor and CPU-raster timing only; no window presentation",
		"process_tree_peak_rss":          "unmeasured: no sampler for Gio, C# children or GPU",
		"gpu_pixels_and_texture_release": "unmeasured: CPU pixels and cache accounting only",
		"full_resolution_pressure":       "unmeasured: fixed two-page 320x448 PNG regression fixture",
		"mock_ocr_cleanup":               "unsupported here: appcore worker substitution is package-private; no cross-owner access",
		"live_ocr_cleanup":               "unmeasured: worker path is deliberately absent; live tests remain separate",
		"provider_network_failures":      "unmeasured: in-memory HTTP RoundTripper makes no socket connections",
		"hard_synchronous_deadline":      "unsupported for constructors, layout, save/open and shutdown; their bounded fixture work is checked when the call returns",
		"native_packaging":               "unmeasured: no application binary, installer or package launch",
		"machine_build_identity":         "unmeasured: CPU model, physical RAM, revision and dirty source-tree digest require the external driver",
		"transient_peak_and_slope":       "unmeasured: this is one journey with three post-GC observations, without a peak sampler or repeated-cycle gate",
	}
	environment := map[string]any{
		"go": runtime.Version(), "os": runtime.GOOS, "arch": runtime.GOARCH,
		"logical_cpus": runtime.NumCPU(), "gomaxprocs": runtime.GOMAXPROCS(0),
		"revision": nil, "source_tree_digest": nil, "cpu_model": nil, "physical_ram_bytes": nil,
	}
	if info, ok := debug.ReadBuildInfo(); ok {
		environment["build_settings"] = info.Settings
	}
	journeyB02JSON(t, map[string]any{
		"event": "configuration", "scope": "integrated headless Gio input and CPU raster",
		"page_switches": journeyB02PageSwitches, "strokes": journeyB02Strokes,
		"undo_strategy":        "immediate Undo and Redo of every stroke; existing history limit retained",
		"pointer_viewport":     "same workstation canvas and Gio router, fixed 400x500 layout",
		"operation_timeout_ns": int64(journeyB02OperationTimeout), "environment": environment,
		"total_timeout_ns": int64(journeyB02TotalTimeout),
		"selection_raster": "headless root frames render synchronously; fixed canvas frames use the asynchronous CPU-raster seam",
		"stale_controls": []string{
			"completed real CPU raster delivered after reopen",
			"synthetic Gio completion notification with a revoked public PageWork ticket; OCR reply ingestion unmeasured",
		},
		"unmeasured_unsupported": unsupported,
	})

	var fixture domain.Project
	journeyB02Phase(t, ctx, "fixture_setup", func(opctx context.Context) {
		fixture = journeyB02Fixture()
		pages := make([]map[string]any, len(fixture.Pages))
		for i, page := range fixture.Pages {
			pages[i] = map[string]any{"index": i, "width": journeyB02Width, "height": journeyB02Height,
				"codec": "PNG", "compressed_bytes": len(page.ImageBytes), "sha256": journeyB02Hash(page.ImageBytes)}
		}
		if pages[0]["sha256"] == pages[1]["sha256"] {
			t.Fatal("fixture pages must have distinct scan bytes")
		}
		journeyB02JSON(t, map[string]any{"event": "fixture", "pages": pages, "canonical_sha256": journeyB02Canonical(t, &fixture)})
	})
	var j *gioJourney
	journeyB02Phase(t, ctx, "constructor_to_first_editable_cpu_raster", func(opctx context.Context) {
		dir := t.TempDir()
		j = newGioJourney(t, Config{
			Locale: i18n.LocaleEN, UserDataDir: dir,
			Vault: provider.NewMemoryVault(true), WorkerPath: filepath.Join(dir, "absent-b02-worker"),
		})
		if _, err := j.ws.ctrl.OpenSample(fixture, true); err != nil {
			t.Fatal(err)
		}
		fixture = domain.Project{}
		j.frame()
		journeyB02Until(t, opctx, func() bool {
			for _, job := range j.ws.ctrl.RecentJobs() {
				if job.Operation == "worker-capabilities" && job.State == "done" {
					return j.ws.ctrl.Resources().Jobs == 0
				}
			}
			return false
		})
		if caps := j.ws.ctrl.WorkerStatus(); !caps.Probed || caps.Ready || j.ws.ctrl.WorkerAvailable() {
			t.Fatal("fixture unexpectedly has a live worker, or its startup probe did not finish")
		}
		journeyB02Raster(t, opctx, j)
	})
	journeyB02Measure(t, j, "warm")

	for i := range journeyB02PageSwitches {
		journeyB02Phase(t, ctx, fmt.Sprintf("page_switch_%02d", i+1), func(opctx context.Context) {
			before := j.ws.ctrl.Snapshot()
			target := 1 - before.Project.CurrentPage
			page := before.Project.Pages[target]
			j.frame()
			j.click(t, fmt.Sprintf("%02d. %s (%d)", target+1, page.Name, len(page.Boxes)))
			journeyB02Raster(t, opctx, j)
			want := document.CloneProjectEditable(before.Project)
			want.CurrentPage = target
			after := j.ws.ctrl.Snapshot()
			journeyB02Equal(t, after.Project, want, "page selection changed chapter content")
			if after.State != before.State || j.ws.ctrl.HistoryUsage().Entries != 0 {
				t.Fatal("page selection created history or changed save state")
			}
		})
	}
	if j.ws.ctrl.Snapshot().Project.CurrentPage != 0 {
		t.Fatal("the 25 real selection changes must finish on page zero")
	}

	journeyB02Phase(t, ctx, "routed_pan_zoom_and_box_drag", func(opctx context.Context) {
		cv := j.ws.canvas
		before := j.ws.ctrl.Snapshot()
		cv.ResetFit()
		journeyB02Raster(t, opctx, j)
		x, y := cv.PanX, cv.PanY
		journeyB02Pointer(j, pointer.Press, f32.Pt(30, 30), pointer.ButtonSecondary)
		journeyB02Pointer(j, pointer.Move, f32.Pt(48, 42), pointer.ButtonSecondary)
		journeyB02Pointer(j, pointer.Release, f32.Pt(48, 42), 0)
		if cv.Fit || math.Abs(float64(cv.PanX-x-18)) > 0.001 || math.Abs(float64(cv.PanY-y-12)) > 0.001 {
			t.Fatal("routed secondary-button drag did not pan by the pointer delta")
		}
		anchor := f32.Pt(120, 180)
		oldZoom := cv.Zoom
		oldPoint := anchor.Sub(f32.Pt(cv.PanX, cv.PanY)).Mul(1 / oldZoom)
		j.router.Queue(pointer.Event{Kind: pointer.Scroll, Source: pointer.Mouse, Position: anchor, Scroll: f32.Pt(0, -20)})
		journeyB02CanvasFrame(j)
		newPoint := anchor.Sub(f32.Pt(cv.PanX, cv.PanY)).Mul(1 / cv.Zoom)
		if cv.Zoom <= oldZoom || math.Abs(float64(oldPoint.X-newPoint.X))+math.Abs(float64(oldPoint.Y-newPoint.Y)) > 0.001 {
			t.Fatal("routed wheel zoom failed to preserve its image-space anchor")
		}
		journeyB02Equal(t, j.ws.ctrl.Snapshot().Project, before.Project, "pan or zoom edited the chapter")
		cv.Fit, cv.Zoom, cv.PanX, cv.PanY = false, 1, 0, 0
		journeyB02Raster(t, opctx, j)
		journeyB02Pointer(j, pointer.Press, f32.Pt(160, 128), pointer.ButtonPrimary)
		journeyB02Pointer(j, pointer.Move, f32.Pt(180, 144), pointer.ButtonPrimary)
		if cv.gesture == nil || j.ws.ctrl.DocumentState() != before.State {
			t.Fatal("box drag failed to stage an isolated preview")
		}
		journeyB02Pointer(j, pointer.Release, f32.Pt(180, 144), 0)
		want := document.CloneProjectEditable(before.Project)
		want.Pages[0].Boxes[0].X += 20.0 / journeyB02Width
		want.Pages[0].Boxes[0].Y += 16.0 / journeyB02Height
		journeyB02Equal(t, j.ws.ctrl.Snapshot().Project, want, "box drag changed unexpected content")
		j.ws.actionUndo()
		journeyB02Raster(t, opctx, j)
		journeyB02Equal(t, j.ws.ctrl.Snapshot().Project, before.Project, "Undo did not restore the dragged box")
	})

	for i := range journeyB02Strokes {
		journeyB02Phase(t, ctx, fmt.Sprintf("stroke_undo_redo_%03d", i+1), func(opctx context.Context) {
			journeyB02Stroke(t, opctx, j, i)
		})
	}
	journeyB02Phase(t, ctx, "compare_cpu_pixels", func(opctx context.Context) {
		before := j.ws.ctrl.Snapshot()
		journeyB02Raster(t, opctx, j)
		normalHash := journeyB02Hash(j.ws.canvas.Cache.lookup(j.ws.canvas.lastKey).img.Pix)
		if !j.ws.ExecuteCommandByID("view.compare") {
			t.Fatal("compare command was not available")
		}
		journeyB02Raster(t, opctx, j)
		cv := j.ws.canvas
		want, err := render.RenderPageImageContext(opctx, &before.Project.Pages[0], render.RenderOptions{
			StrictUnsupported: true, CompareOriginal: true, SplitRatio: float64(cv.SplitRatio),
		})
		if err != nil {
			t.Fatal(err)
		}
		got := cv.Cache.lookup(cv.lastKey).img
		if !cv.CompareOriginal || !want.Opaque() || !bytes.Equal(got.Pix, want.Pix) || journeyB02Hash(got.Pix) == normalHash {
			t.Fatal("compare failed to produce the expected distinct CPU raster")
		}
		journeyB02Equal(t, j.ws.ctrl.Snapshot().Project, before.Project, "compare edited document content")
		if !j.ws.ExecuteCommandByID("view.compare") {
			t.Fatal("compare could not be switched off")
		}
		cv.Tool = ""
		journeyB02Raster(t, opctx, j)
		if cv.CompareOriginal || journeyB02Hash(cv.Cache.lookup(cv.lastKey).img.Pix) != normalHash {
			t.Fatal("leaving compare failed to restore the normal raster")
		}
	})
	journeyB02Measure(t, j, "after_100_stroke_round_trips")

	journeyB02Phase(t, ctx, "mock_ai_selected_accept_and_reject", func(opctx context.Context) {
		journeyB02AIReviews(t, opctx, j)
	})
	journeyB02Phase(t, ctx, "cancel_export_preserves_destination", func(opctx context.Context) {
		before := j.ws.ctrl.Snapshot()
		dir := t.TempDir()
		dest := filepath.Join(dir, "prior.zip")
		prior := []byte("B02 prior destination must survive cancellation")
		if err := os.WriteFile(dest, prior, 0600); err != nil {
			t.Fatal(err)
		}
		exportCtx, stop := context.WithCancel(opctx)
		defer stop()
		progress := 0
		n, err := j.ws.ctrl.ExportChapterZIP(exportCtx, dest, "", true, func(done, total int) {
			progress++
			if done != 1 || total != len(before.Project.Pages) {
				t.Fatalf("unexpected cancel progress: %d/%d", done, total)
			}
			stop()
		})
		if n != 0 || !errors.Is(err, context.Canceled) || progress != 1 {
			t.Fatalf("cancel export returned count=%d progress=%d error=%v", n, progress, err)
		}
		if after, err := os.ReadFile(dest); err != nil || !bytes.Equal(after, prior) {
			t.Fatal("canceled export changed the prior destination")
		}
		if entries, err := os.ReadDir(dir); err != nil || len(entries) != 1 || entries[0].Name() != "prior.zip" {
			t.Fatal("canceled export retained a staging file")
		}
		journeyB02Equal(t, j.ws.ctrl.Snapshot().Project, before.Project, "canceled export edited the chapter")
		if j.ws.ctrl.DocumentState() != before.State {
			t.Fatal("canceled export changed dirty/save state")
		}
	})

	projectPath := filepath.Join(t.TempDir(), "journey.khungthoai")
	journeyB02Phase(t, ctx, "save_reopen_and_verified_zip", func(opctx context.Context) {
		before := j.ws.ctrl.Snapshot()
		if _, err := j.ws.ctrl.SaveProject(projectPath); err != nil {
			t.Fatal(err)
		}
		if j.ws.ctrl.DocumentState().Dirty {
			t.Fatal("successful save did not mark the exact chapter saved")
		}
		if _, err := j.ws.ctrl.OpenFile(projectPath, false); err != nil {
			t.Fatal(err)
		}
		journeyB02Check(t, opctx)
		j.frame()
		journeyB02Raster(t, opctx, j)
		after := j.ws.ctrl.Snapshot()
		journeyB02Equal(t, after.Project, before.Project, "save/reopen lost canonical content or scan bytes")
		if after.State.Generation <= before.State.Generation || after.CanUndo || after.CanRedo || after.State.Dirty ||
			len(after.Project.Pages[0].RetouchStrokes) != journeyB02Strokes {
			t.Fatal("save/reopen inherited history, lost strokes, or failed to replace the instance")
		}
		zipPath := filepath.Join(t.TempDir(), "chapter.zip")
		n, err := j.ws.ctrl.ExportChapterZIP(opctx, zipPath, "", true, nil)
		if err != nil || n != len(after.Project.Pages) {
			t.Fatalf("ZIP export: pages=%d error=%v", n, err)
		}
		journeyB02VerifyZIP(t, opctx, zipPath, after.Project)
		journeyB02Equal(t, j.ws.ctrl.Snapshot().Project, after.Project, "ZIP export changed the reopened chapter")
	})
	journeyB02Phase(t, ctx, "stale_raster_and_page_completion_after_reopen", func(opctx context.Context) {
		journeyB02Stale(t, opctx, j, projectPath)
	})
	journeyB02Phase(t, ctx, "close_and_release_owners", func(opctx context.Context) {
		if _, err := j.ws.ctrl.CloseDocument(false); err != nil {
			t.Fatal(err)
		}
		j.frame()
		journeyB02Join(t, opctx, j.ws.canvas.rasterDone)
		j.ws.Close()
		journeyB02Check(t, opctx)
		r := j.ws.ctrl.Resources()
		cv := j.ws.canvas
		if r.Document.Pages != 0 || r.Document.SourceImages != 0 || r.Document.SourceBytes != 0 || r.Document.History.Bytes != 0 ||
			r.Document.History.Entries != 0 || r.Jobs != 0 || r.Runs.Active != 0 || r.Runs.Pending != 0 || r.Runs.PendingBytes != 0 ||
			r.Runs.Completed > r.Runs.CompletedLimit || r.Runs.CompletedBytes > r.Runs.ByteLimit ||
			cv.pending != nil || cv.rasterDone != nil || cv.Cache.used != 0 || len(cv.Cache.items) != 0 || len(cv.beforeCleanup) != 0 ||
			cv.gesture != nil || cv.drawing != nil || len(j.ws.ctrl.OCRInbox()) != 0 || j.ws.ctrl.CurrentRedrawPreview() != nil ||
			len(j.ws.ctrl.ReviewInboxBatches()) != 0 {
			t.Fatalf("closed journey retains active owners: %+v", r)
		}
	})
	journeyB02Measure(t, j, "closed")
	journeyB02JSON(t, map[string]any{
		"event": "complete", "page_switches": journeyB02PageSwitches, "paint_strokes": journeyB02Strokes / 2,
		"erase_strokes": journeyB02Strokes / 2, "stroke_undos": journeyB02Strokes, "stroke_redos": journeyB02Strokes,
		"mock_provider_calls": 4, "unmeasured_unsupported": unsupported,
	})
}

func journeyB02Fixture() domain.Project {
	p := BuildOfflineSampleProject()
	p.ProjectID = "33333333-3333-4333-8333-000000000002"
	p.CurrentPage = 1
	for i := range p.Pages {
		page := &p.Pages[i]
		page.ImageBytes = RenderSyntheticMangaPage(journeyB02Width, journeyB02Height, i+1)
		page.Width, page.Height, page.Size = journeyB02Width, journeyB02Height, int64(len(page.ImageBytes))
		for bi := range page.Boxes {
			box := &page.Boxes[bi]
			box.Text, box.Script, box.Size = fmt.Sprintf("B02 page %d frame %d", i+1, bi+1), nil, 14
			if bi == 0 {
				box.Rect = domain.Rect{X: .25, Y: .2, W: .5, H: .2}
			} else {
				box.Rect = domain.Rect{X: .1, Y: .6, W: .34, H: .14}
			}
		}
	}
	return p
}

func journeyB02JSON(t *testing.T, record map[string]any) {
	t.Helper()
	record["scenario"], record["at_utc"] = "B02", time.Now().UTC().Format(time.RFC3339Nano)
	data, err := json.Marshal(record)
	if err != nil {
		t.Fatal(err)
	}
	fmt.Printf("\n%s\n", data)
}

func journeyB02Phase(t *testing.T, parent context.Context, name string, work func(context.Context)) {
	t.Helper()
	ctx, cancel := context.WithTimeout(parent, journeyB02OperationTimeout)
	defer cancel()
	start := time.Now()
	defer func() {
		journeyB02JSON(t, map[string]any{"event": "phase", "phase": name, "elapsed_ns": time.Since(start).Nanoseconds(), "failed": t.Failed()})
	}()
	journeyB02Check(t, ctx)
	work(ctx)
	journeyB02Check(t, ctx)
}

func journeyB02Check(t *testing.T, ctx context.Context) {
	t.Helper()
	if err := ctx.Err(); err != nil {
		t.Fatal("B02 operation exceeded its deadline:", err)
	}
}

func journeyB02Join(t *testing.T, ctx context.Context, done <-chan struct{}) {
	t.Helper()
	if done == nil {
		return
	}
	select {
	case <-done:
	case <-ctx.Done():
		t.Fatal("B02 completion exceeded its deadline:", ctx.Err())
	}
}

func journeyB02Until(t *testing.T, ctx context.Context, ready func() bool) {
	t.Helper()
	ticker := time.NewTicker(time.Millisecond)
	defer ticker.Stop()
	for !ready() {
		select {
		case <-ticker.C:
		case <-ctx.Done():
			t.Fatal("B02 publication exceeded its deadline:", ctx.Err())
		}
	}
}

func journeyB02CanvasFrame(j *gioJourney) {
	j.ops.Reset()
	j.now = j.now.Add(time.Second / 60)
	gtx := layout.Context{Ops: &j.ops, Source: j.router.Source(), Now: j.now,
		Constraints: layout.Exact(image.Pt(400, 500)), Metric: unit.Metric{PxPerDp: 1, PxPerSp: 1}}
	j.ws.layoutEditorCanvas(gtx, j.ws.ctrl.Snapshot(), true)
	j.router.Frame(&j.ops)
}

func journeyB02Pointer(j *gioJourney, kind pointer.Kind, position f32.Point, buttons pointer.Buttons) {
	j.router.Queue(pointer.Event{Kind: kind, Source: pointer.Mouse, Buttons: buttons, Position: position})
	journeyB02CanvasFrame(j)
}

func journeyB02Raster(t *testing.T, ctx context.Context, j *gioJourney) {
	t.Helper()
	cv := j.ws.canvas
	for {
		journeyB02Check(t, ctx)
		previousDone := cv.rasterDone
		journeyB02CanvasFrame(j)
		journeyB02Join(t, ctx, previousDone)
		journeyB02Join(t, ctx, cv.rasterDone)
		if cv.pending != nil {
			continue
		}
		p := j.ws.ctrl.Snapshot()
		page := p.Project.Pages[p.Project.CurrentPage]
		cached := cv.Cache.lookup(cv.lastKey)
		if cv.failed != "" || cached == nil || cached.img == nil || cached.width != journeyB02Width || cached.height != journeyB02Height {
			t.Fatal("selected page has no complete CPU raster")
		}
		prefix := fmt.Sprintf("%s:%d:%s:", p.State.ProjectID, p.State.Generation, page.ExchangeID)
		if !strings.HasPrefix(cv.lastKey, prefix) || cv.state != p.State || cv.pageIndex != p.Project.CurrentPage ||
			cv.gesture != nil || cv.drawing != nil || cv.dragging || len(cv.beforeCleanup) != 0 {
			t.Fatal("canvas retained a stale page, gesture, or comparison owner")
		}
		accounted := 0
		for key, entry := range cv.Cache.items {
			image := entry.Value.(*cachedPageImage)
			if key != image.key || !strings.HasPrefix(key, fmt.Sprintf("%s:%d:", p.State.ProjectID, p.State.Generation)) {
				t.Fatal("cache retained pixels from another document instance")
			}
			accounted += image.cost()
		}
		resources := j.ws.ctrl.Resources()
		if cv.Cache.used != accounted || cv.Cache.ll.Len() != len(cv.Cache.items) || cv.Cache.used > cv.Cache.budget || len(cv.Cache.items) > cv.Cache.maxEntries ||
			resources.Jobs != 0 || resources.Runs.Active != 0 || resources.Runs.Completed > resources.Runs.CompletedLimit || resources.Runs.CompletedBytes > resources.Runs.ByteLimit {
			t.Fatal("quiescent canvas exceeded cache budgets or retained active jobs/runs")
		}
		return
	}
}

func journeyB02Hash(data []byte) string { return fmt.Sprintf("%x", sha256.Sum256(data)) }

// Wire version/default-layer representation and file offsets are not editable
// content. Image hashes and decoded dimensions are included because Project's
// JSON intentionally omits the binary payload and runtime image metadata.
func journeyB02Canonical(t *testing.T, project *domain.Project) string {
	t.Helper()
	p := document.CloneProjectEditable(project)
	for i := range p.Pages {
		p.Pages[i].Layers = domain.SerializeLayers(p.Pages[i].Layers)
	}
	p.Version = domain.ComputeVersion(p)
	type asset struct {
		SHA256        string
		Width, Height int
	}
	assets := make([]asset, len(p.Pages))
	for i, page := range p.Pages {
		cfg, err := png.DecodeConfig(bytes.NewReader(page.ImageBytes))
		if err != nil {
			t.Fatal(err)
		}
		assets[i] = asset{journeyB02Hash(page.ImageBytes), cfg.Width, cfg.Height}
	}
	data, err := json.Marshal(struct {
		Project *domain.Project
		Assets  []asset
	}{p, assets})
	if err != nil {
		t.Fatal(err)
	}
	return journeyB02Hash(data)
}

func journeyB02Equal(t *testing.T, got, want *domain.Project, message string) {
	t.Helper()
	if g, w := journeyB02Canonical(t, got), journeyB02Canonical(t, want); g != w {
		t.Fatalf("%s: got %s want %s", message, g, w)
	}
}

func journeyB02PixelToward(t *testing.T, before, after, target color.RGBA, mode string) {
	t.Helper()
	if before == after || after.A != before.A || after.A != target.A {
		t.Fatalf("%s pixel did not change RGB while preserving opacity: before=%v after=%v target=%v", mode, before, after, target)
	}
	for _, channel := range [][3]uint8{
		{before.R, after.R, target.R},
		{before.G, after.G, target.G},
		{before.B, after.B, target.B},
	} {
		if channel[1] < min(channel[0], channel[2]) || channel[1] > max(channel[0], channel[2]) {
			t.Fatalf("%s pixel moved away from its target: before=%v after=%v target=%v", mode, before, after, target)
		}
	}
}

func journeyB02Stroke(t *testing.T, ctx context.Context, j *gioJourney, i int) {
	t.Helper()
	cv := j.ws.canvas
	journeyB02Raster(t, ctx, j)
	before := j.ws.ctrl.Snapshot()
	probe := image.Pt(90, 254)
	var beforePixel, afterPixel, sourcePixel color.RGBA
	if i < 2 {
		// This pixel is outside the boxes and inside both first-stroke footprints.
		// Decode the scan independently so erasure has no compositor-derived oracle.
		original, format, err := image.Decode(bytes.NewReader(before.Project.Pages[0].ImageBytes))
		if err != nil || format != "png" || !probe.In(original.Bounds()) {
			t.Fatalf("could not decode the PNG pixel control: format=%q error=%v", format, err)
		}
		sourcePixel = color.RGBAModel.Convert(original.At(probe.X, probe.Y)).(color.RGBA)
		beforePixel = cv.Cache.lookup(cv.lastKey).img.RGBAAt(probe.X, probe.Y)
		if i == 0 && beforePixel != sourcePixel {
			t.Fatalf("paint pixel control differs from its unedited scan: got=%v want=%v", beforePixel, sourcePixel)
		}
	}
	cv.Fit, cv.Zoom, cv.PanX, cv.PanY = false, 1, 0, 0
	cv.Tool, cv.BrushSize, cv.BrushColor, cv.BrushOpacity = "paint", 8, "#aa2244", .5
	if i%2 != 0 {
		cv.Tool = "erase"
	}
	a := f32.Pt(float32(80+(i%10)*8), float32(250+(i/10)*6))
	b := a.Add(f32.Pt(20, 8))
	journeyB02Pointer(j, pointer.Press, a, pointer.ButtonPrimary)
	journeyB02Pointer(j, pointer.Move, b, pointer.ButtonPrimary)
	if cv.drawing == nil || j.ws.ctrl.DocumentState() != before.State {
		t.Fatal("stroke preview changed document state or did not capture input")
	}
	journeyB02Pointer(j, pointer.Release, b, 0)
	journeyB02Raster(t, ctx, j)
	if i < 2 {
		afterPixel = cv.Cache.lookup(cv.lastKey).img.RGBAAt(probe.X, probe.Y)
		target := color.RGBA{R: 0xaa, G: 0x22, B: 0x44, A: 255}
		if i == 1 {
			target = sourcePixel
		}
		journeyB02PixelToward(t, beforePixel, afterPixel, target, cv.Tool)
	}
	alpha := .5
	stroke := domain.RetouchStroke{Mode: cv.Tool, Size: 8.0 / journeyB02Width, Opacity: &alpha,
		Points: []domain.Point2D{{X: float64(a.X) / journeyB02Width, Y: float64(a.Y) / journeyB02Height},
			{X: float64(b.X) / journeyB02Width, Y: float64(b.Y) / journeyB02Height}}}
	if stroke.Mode == "paint" {
		stroke.Color = "#aa2244"
	}
	want := document.CloneProjectEditable(before.Project)
	want.Pages[0].RetouchStrokes = append(want.Pages[0].RetouchStrokes, stroke)
	after := j.ws.ctrl.Snapshot()
	journeyB02Equal(t, after.Project, want, "stroke did not append exactly its normalized pointer path")
	if len(after.Project.Pages[0].RetouchStrokes) != i+1 || after.State.Revision != before.State.Revision+1 ||
		after.State.ProjectID != before.State.ProjectID || after.State.Generation != before.State.Generation ||
		!after.State.Dirty || !after.CanUndo || after.CanRedo {
		t.Fatal("stroke did not commit exactly once")
	}
	j.ws.actionUndo()
	journeyB02Raster(t, ctx, j)
	if i < 2 {
		if got := cv.Cache.lookup(cv.lastKey).img.RGBAAt(probe.X, probe.Y); got != beforePixel {
			t.Fatalf("%s Undo did not restore the exact prior pixel: got=%v want=%v", cv.Tool, got, beforePixel)
		}
	}
	undone := j.ws.ctrl.Snapshot()
	journeyB02Equal(t, undone.Project, before.Project, "stroke Undo changed canonical content")
	if !undone.CanRedo || undone.State.Revision != after.State.Revision+1 ||
		undone.State.ProjectID != before.State.ProjectID || undone.State.Generation != before.State.Generation || undone.State.Dirty != before.State.Dirty {
		t.Fatal("stroke Undo failed to restore content/save identity and expose exactly one Redo")
	}
	j.ws.actionRedo()
	journeyB02Raster(t, ctx, j)
	if i < 2 {
		if got := cv.Cache.lookup(cv.lastKey).img.RGBAAt(probe.X, probe.Y); got != afterPixel {
			t.Fatalf("%s Redo did not restore the exact edited pixel: got=%v want=%v", cv.Tool, got, afterPixel)
		}
	}
	redone := j.ws.ctrl.Snapshot()
	journeyB02Equal(t, redone.Project, want, "stroke Redo did not restore exact canonical content")
	if redone.CanRedo || !redone.CanUndo || redone.State.Revision != undone.State.Revision+1 ||
		redone.State.ProjectID != after.State.ProjectID || redone.State.Generation != after.State.Generation || redone.State.Dirty != after.State.Dirty {
		t.Fatal("stroke Redo failed to restore content/save identity and consume its entry")
	}
	u := j.ws.ctrl.HistoryUsage()
	if u.EntryLimit != domain.HistoryDefaultLimit || u.ByteLimit != document.DefaultHistoryByteLimit ||
		u.Entries != min(i+1, domain.HistoryDefaultLimit) || u.Bytes <= 0 || u.Bytes > u.ByteLimit || u.AssetBytes != 0 || u.AssetCount != 0 ||
		u.Trims != int64(max(0, i+1-domain.HistoryDefaultLimit)) {
		t.Fatalf("stroke history violated its existing count/byte budget: %+v", u)
	}
}

type journeyB02Provider struct {
	mu     sync.Mutex
	calls  map[string]int
	boxIDs [2]string
}

func journeyB02AIText(model string, i int) string { return fmt.Sprintf("B02 %s frame %d", model, i+1) }

// Use the public HTTPClient seam while retaining provider decoding, the actual
// supervisor, review queue, and F12 input routing. No sockets or API service.
func (p *journeyB02Provider) RoundTrip(req *http.Request) (*http.Response, error) {
	if err := req.Context().Err(); err != nil {
		return nil, err
	}
	defer req.Body.Close()
	var body struct {
		Model string `json:"model"`
	}
	if err := json.NewDecoder(io.LimitReader(req.Body, provider.MaxRequestBytes+1)).Decode(&body); err != nil {
		return nil, err
	}
	if req.Method != http.MethodPost || req.URL.Host != journeyB02ProviderHost || req.URL.Path != "/v1/chat/completions" ||
		(body.Model != "b02-accept" && body.Model != "b02-reject") {
		return nil, errors.New("unexpected B02 in-memory provider request")
	}
	p.mu.Lock()
	p.calls[body.Model]++
	n := p.calls[body.Model]
	p.mu.Unlock()
	if n > 2 {
		return nil, errors.New("B02 mock provider received an unexpected retry or extra turn")
	}
	message := map[string]any{"role": "assistant", "content": "B02 mock complete"}
	finish := "stop"
	if n == 1 {
		calls := make([]map[string]any, len(p.boxIDs))
		for i, id := range p.boxIDs {
			args, err := json.Marshal(map[string]any{"boxId": id, "text": journeyB02AIText(body.Model, i)})
			if err != nil {
				return nil, err
			}
			calls[i] = map[string]any{"id": fmt.Sprintf("b02-call-%d", i), "type": "function",
				"function": map[string]any{"name": "update_box", "arguments": string(args)}}
		}
		message["content"], message["tool_calls"], finish = nil, calls, "tool_calls"
	}
	raw, err := json.Marshal(map[string]any{"choices": []any{map[string]any{"message": message, "finish_reason": finish}}})
	if err != nil {
		return nil, err
	}
	return &http.Response{StatusCode: http.StatusOK, Header: http.Header{"Content-Type": {"application/json"}},
		Body: io.NopCloser(bytes.NewReader(raw)), Request: req}, nil
}

func journeyB02AIReviews(t *testing.T, ctx context.Context, j *gioJourney) {
	t.Helper()
	c := j.ws.ctrl
	before := c.Snapshot()
	mock := &journeyB02Provider{calls: make(map[string]int), boxIDs: [2]string{
		document.BoxKey(before.Project.Pages[0].Boxes[0]), document.BoxKey(before.Project.Pages[0].Boxes[1]),
	}}
	c.Transport.HTTPClient = &http.Client{Transport: mock, Timeout: journeyB02OperationTimeout}
	for _, model := range []string{"b02-accept", "b02-reject"} {
		base := c.Snapshot()
		cfg := c.AIConfig()
		cfg.Provider, cfg.Model, cfg.Endpoint, cfg.Effort = provider.ProviderOpenAI, model, journeyB02ProviderEndpoint, ""
		cfg.DemoMode = false
		c.SetAIConfig(cfg)
		id, err := c.StartCrewAsync(ctx, orchestrator.PresetTranslate, []string{document.PageKey(base.Project.Pages[0])})
		if err != nil {
			t.Fatal(err)
		}
		run, err := c.Supervisor.WaitRun(ctx, id)
		if err != nil || run.State != orchestrator.RunAwaitingReview || len(run.AggregatedPatch.Ops) != 2 {
			t.Fatalf("mock run did not propose two actual edits: state=%s error=%v", run.State, err)
		}
		journeyB02Until(t, ctx, func() bool {
			s := c.ActiveRunSummary()
			return len(c.ReviewInboxBatches()) == 1 && s.RunID == id && s.LastAnswer != ""
		})
		journeyB02Equal(t, c.Snapshot().Project, base.Project, "mock AI changed live text before review")
		if c.DocumentState() != base.State {
			t.Fatal("mock AI changed history or save state before review")
		}
		j.frame()
		openF12(t, j)
		if model == "b02-accept" {
			j.click(t, j.ws.reviewText("review.frame", 1, 2))
			journeyB02Equal(t, c.Snapshot().Project, base.Project, "review selection edited the chapter")
			j.click(t, j.ws.t("review.accept"))
			want := document.CloneProjectEditable(base.Project)
			want.Pages[0].Boxes[0].Text = journeyB02AIText(model, 0)
			accepted := c.Snapshot()
			journeyB02Equal(t, accepted.Project, want, "selected acceptance failed to preserve the rejected second frame")
			if accepted.State.Revision != base.State.Revision+1 || accepted.State.ProjectID != base.State.ProjectID ||
				accepted.State.Generation != base.State.Generation || !accepted.State.Dirty {
				t.Fatal("selected acceptance did not commit exactly one edit to the original document instance")
			}
			j.ws.actionUndo()
			journeyB02Equal(t, c.Snapshot().Project, base.Project, "one Undo did not restore pre-review content")
			j.ws.actionRedo()
			journeyB02Equal(t, c.Snapshot().Project, want, "one Redo did not restore selected acceptance")
		} else {
			j.click(t, j.ws.t("review.reject"))
			journeyB02Equal(t, c.Snapshot().Project, base.Project, "rejection edited the chapter")
			if c.DocumentState() != base.State {
				t.Fatal("rejection changed history or save state")
			}
		}
		if len(c.ReviewInboxBatches()) != 0 || c.Resources().Runs.Pending != 0 {
			t.Fatal("review decision retained an unresolved proposal")
		}
		mock.mu.Lock()
		calls := mock.calls[model]
		mock.mu.Unlock()
		if calls != 2 {
			t.Fatalf("mock run used %d provider calls, want two", calls)
		}
		journeyB02Raster(t, ctx, j)
	}
}

func journeyB02VerifyZIP(t *testing.T, ctx context.Context, path string, project *domain.Project) {
	t.Helper()
	names := make([]string, len(project.Pages))
	for i := range names {
		names[i] = fmt.Sprintf("page-%02d.png", i+1)
	}
	if err := storage.VerifyZipArchive(path, names, true); err != nil {
		t.Fatal(err)
	}
	zr, err := zip.OpenReader(path)
	if err != nil {
		t.Fatal(err)
	}
	defer zr.Close()
	for i, page := range project.Pages {
		journeyB02Check(t, ctx)
		rc, err := zr.File[i].Open()
		if err != nil {
			t.Fatal(err)
		}
		raw, readErr := io.ReadAll(io.LimitReader(rc, journeyB02EntryLimit+1))
		closeErr := rc.Close()
		if readErr != nil || closeErr != nil || len(raw) > journeyB02EntryLimit {
			t.Fatalf("could not read bounded ZIP page: read=%v close=%v bytes=%d", readErr, closeErr, len(raw))
		}
		want, err := render.CompositePagePNG(&page, render.RenderOptions{StrictUnsupported: true})
		if err != nil || !bytes.Equal(raw, want) {
			t.Fatalf("ZIP page %d differs from the reopened composite: %v", i, err)
		}
	}
}

func journeyB02Stale(t *testing.T, ctx context.Context, j *gioJourney, path string) {
	t.Helper()
	c, cv := j.ws.ctrl, j.ws.canvas
	before := c.Snapshot()
	ticket, err := c.BeginPageWork(before, 0, true)
	if err != nil {
		t.Fatal(err)
	}
	cv.purgeDerived()
	journeyB02CanvasFrame(j)
	pending, finished := cv.pending, cv.rasterDone
	if pending == nil || finished == nil {
		t.Fatal("stale-result control did not schedule a real asynchronous CPU raster")
	}
	journeyB02Join(t, ctx, finished)
	var old pageResult
	select {
	case old = <-pending:
	case <-ctx.Done():
		t.Fatal("old raster did not complete:", ctx.Err())
	}
	if old.image == nil {
		t.Fatal("old raster control returned no pixels")
	}
	if _, err := c.OpenFile(path, false); err != nil {
		t.Fatal(err)
	}
	if c.PageWorkCurrent(ticket) || c.DocumentState().Generation <= before.State.Generation {
		t.Fatal("reopen did not revoke the old page-work authority")
	}
	journeyB02Raster(t, ctx, j)
	if cv.state.Generation <= before.State.Generation || cv.state != c.DocumentState() || cv.pending != nil {
		t.Fatal("reopened canvas did not settle on the current generation before stale delivery")
	}
	// Requeue a genuinely completed old raster using TestCanvasDelayedRasterDiscard's
	// UI-owned seam after binding, so generation reset cannot discard it first.
	// The page notification below only tests revoked ticket routing.
	stale := make(chan pageResult, 1)
	stale <- old
	cv.pending, cv.pendingKey = stale, old.key
	journeyB02CanvasFrame(j)
	if len(stale) != 0 {
		t.Fatal("reopened canvas did not consume the injected old-generation raster")
	}
	if cv.Cache.items[old.key] != nil || cv.lastKey == old.key {
		t.Fatal("old-generation raster entered the reopened chapter's cache")
	}
	journeyB02Raster(t, ctx, j)
	state := c.DocumentState()
	j.ws.latestPageJob, j.ws.controls.running, j.ws.statusMsg = "b02-late", true, "B02 notification has not arrived"
	j.ws.asyncMu.Lock()
	j.ws.pageEvents = append(j.ws.pageEvents, pageEvent{id: "b02-late", operation: "ocr", ticket: ticket, count: 1})
	j.ws.asyncMu.Unlock()
	j.frame()
	if j.ws.controls.running || j.ws.statusMsg != j.ws.t("work.stale") || c.DocumentState() != state || len(c.OCRInbox()) != 0 {
		t.Fatal("stale page completion changed state or was reported as a current success")
	}
	journeyB02Equal(t, c.Snapshot().Project, before.Project, "stale result changed reopened content")
	journeyB02Raster(t, ctx, j)
}

func journeyB02Measure(t *testing.T, j *gioJourney, event string) {
	t.Helper()
	// Only these explicit observation boundaries collect. Gesture, render,
	// history, export and ownership assertions never depend on forced GC.
	runtime.GC()
	var mem runtime.MemStats
	runtime.ReadMemStats(&mem)
	samples := []metrics.Sample{
		{Name: "/gc/heap/live:bytes"}, {Name: "/gc/heap/objects:objects"},
		{Name: "/gc/heap/allocs:bytes"}, {Name: "/gc/heap/frees:bytes"},
		{Name: "/sched/goroutines:goroutines"}, {Name: "/memory/classes/heap/released:bytes"},
	}
	metrics.Read(samples)
	raw := make(map[string]uint64, len(samples))
	for _, sample := range samples {
		if sample.Value.Kind() != metrics.KindUint64 {
			t.Fatalf("required runtime metric %s is unavailable", sample.Name)
		}
		raw[sample.Name] = sample.Value.Uint64()
	}
	journeyB02JSON(t, map[string]any{
		"event": event, "runtime_metrics": raw, "heap_alloc_bytes": mem.HeapAlloc,
		"heap_inuse_bytes": mem.HeapInuse, "heap_objects": mem.HeapObjects,
		"owners": j.ws.ctrl.Resources(), "canvas_cache_accounted_bytes": j.ws.canvas.Cache.used,
		"rss_bytes": nil, "gpu_bytes": nil, "process_tree_peak_bytes": nil,
	})
}
