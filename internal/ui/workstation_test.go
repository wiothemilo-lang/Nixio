package ui

import (
	"context"
	"encoding/json"
	"image"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"gioui.org/io/input"
	"gioui.org/layout"
	"gioui.org/op"
	"gioui.org/unit"

	"github.com/wiothemilo-lang/Nixio/internal/agent/orchestrator"
	"github.com/wiothemilo-lang/Nixio/internal/appcore"
	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/i18n"
	"github.com/wiothemilo-lang/Nixio/internal/provider"
)

func renderFrame(ws *Workstation, w, h int) {
	var ops op.Ops
	var router input.Router
	gtx := layout.Context{
		Ops:         &ops,
		Now:         time.Now(),
		Metric:      unit.Metric{PxPerDp: 1, PxPerSp: 1},
		Constraints: layout.Exact(image.Pt(w, h)),
		Source:      router.Source(),
	}
	ws.layoutRoot(gtx, nil)
}

// Wave G6: Real UI layout, CommandRegistry, diacritic search, locked-layer UI guard, dirty transition guard,
// and beginner-first default state (Home screen clean, AI Chat closed by default) test.
func TestWorkstationJourneyHomeSampleEditLockExportAndCloseGuard(t *testing.T) {
	dir := t.TempDir()
	ws := NewWorkstation(Config{
		Locale:      i18n.LocaleVI,
		DarkTheme:   true,
		Width:       1366,
		Height:      768,
		UserDataDir: filepath.Join(dir, "ud"),
	})
	defer ws.Close()

	// 1. First-run defaults: Home screen (DocNone), Beginner mode, AI Chat CLOSED by default (C01 & C02)
	if ws.ctrl.DocKind() != appcore.DocNone || ws.showChat || ws.proMode {
		t.Fatalf("unexpected first-run defaults: kind=%s showChat=%v proMode=%v", ws.ctrl.DocKind(), ws.showChat, ws.proMode)
	}
	renderFrame(ws, 1366, 768)

	// 2. D08 Command Palette diacritic-insensitive search ("xuat truyen" matches Export, "xoa chu" matches Redraw)
	if matches := ws.FilterCommands("xuat truyen"); len(matches) == 0 || matches[0].ID != "file.export" {
		t.Fatalf("expected 'xuat truyen' to match file.export, got %+v", matches)
	}
	if matches := ws.FilterCommands("xoa chu"); len(matches) == 0 || matches[0].ID != "worker.redraw" {
		t.Fatalf("expected 'xoa chu' to match worker.redraw, got %+v", matches)
	}

	// 3. Execute sample command -> switches to workspace with 2 pages
	if !ws.ExecuteCommandByID("file.sample") {
		t.Fatalf("file.sample command failed: %s", ws.statusMsg)
	}
	if ws.ctrl.DocKind() != appcore.DocSamplePractice || len(ws.ctrl.Engine.Snapshot().Project.Pages) != 2 {
		t.Fatalf("expected 2-page sample open")
	}
	renderFrame(ws, 1366, 768)

	// 4. Edit text, adjust font, Undo/Redo, then lock text layer and confirm UI actions reject cleanly without altering selection
	ws.boxEditor.SetText("UI Journey Edited Text")
	ws.actionApplyBoxText()
	if got := ws.ctrl.Engine.Snapshot().Project.Pages[0].Boxes[0].Text; got != "UI Journey Edited Text" {
		t.Fatalf("expected edited text, got %q", got)
	}
	ws.actionAdjustFont(4)
	if sz := ws.ctrl.Engine.Snapshot().Project.Pages[0].Boxes[0].Size; sz != 28 {
		t.Fatalf("expected size 28, got %.1f", sz)
	}
	// Lock text layer (index 2)
	snap := ws.ctrl.Engine.Snapshot()
	if _, _, err := ws.ctrl.Engine.Apply(snap.State.Revision, document.ToggleLayerLockCommand{PageIndex: 0, LayerIndex: 2}); err != nil {
		t.Fatal(err)
	}
	prevSel := ws.canvas.SelectedBoxIdx
	ws.actionAdjustFont(4) // must be blocked by lock
	ws.actionDeleteBox()   // must be blocked by lock and NOT corrupt SelectedBoxIdx!
	if ws.canvas.SelectedBoxIdx != prevSel || len(ws.ctrl.Engine.Snapshot().Project.Pages[0].Boxes) != 2 {
		t.Fatalf("locked layer failed to protect selection or boxes: sel=%d boxes=%d", ws.canvas.SelectedBoxIdx, len(ws.ctrl.Engine.Snapshot().Project.Pages[0].Boxes))
	}

	// 5. Dirty return to Home triggers P0-A1 confirmation dialog; Cancel preserves dirty state!
	ws.actionCloseToHome()
	if ws.ctrl.PendingTransition() == nil {
		t.Fatalf("expected pending dirty confirmation dialog on close to Home")
	}
	renderFrame(ws, 1366, 768) // renders transition modal without panic
	ws.ctrl.CancelTransition()
	if ws.ctrl.DocKind() != appcore.DocSamplePractice {
		t.Fatalf("CancelTransition did not keep active sample open")
	}

	// 6. Export Wizard, D05 Script Import Wizard, D10 Dialogue Focus Mode, Command Palette & Health Modal
	// render cleanly across narrow (900x600) and wide (1920x1080) viewports
	ws.showExportDlg = true
	renderFrame(ws, 900, 600)
	ws.showExportDlg = false
	ws.showPalette = true
	renderFrame(ws, 1920, 1080)
	ws.showPalette = false
	ws.showHealthDlg = true
	renderFrame(ws, 1366, 768)
	ws.showHealthDlg = false

	// Unlock text layer (index 2) to test D05 & D10 interactive commands end-to-end
	snap = ws.ctrl.Engine.Snapshot()
	if _, _, err := ws.ctrl.Engine.Apply(snap.State.Revision, document.ToggleLayerLockCommand{PageIndex: 0, LayerIndex: 2}); err != nil {
		t.Fatal(err)
	}
	if matches := ws.FilterCommands("nhap loi thoai"); len(matches) == 0 || matches[0].ID != "script.import" {
		t.Fatalf("expected 'nhap loi thoai' to match script.import, got %+v", matches)
	}
	if matches := ws.FilterCommands("duyet thoai"); len(matches) == 0 || matches[0].ID != "dialogue.focus" {
		t.Fatalf("expected 'duyet thoai' to match dialogue.focus, got %+v", matches)
	}
	if !ws.ExecuteCommandByID("script.import") || !ws.showScriptDlg {
		t.Fatalf("script.import command failed to open wizard")
	}
	renderFrame(ws, 1366, 768)
	ws.showScriptDlg = false

	if !ws.ExecuteCommandByID("dialogue.focus") || !ws.showFocusDlg || len(ws.focusItems) == 0 {
		t.Fatalf("dialogue.focus command failed to open focus mode")
	}
	renderFrame(ws, 900, 600)
	ws.focusTextEd.SetText("Focus Mode Updated Line")
	ws.focusItems[ws.focusIdx].Status = "accepted"
	if n, _, err := ws.actionCommitFocusMode(); err != nil || n != 1 {
		t.Fatalf("actionCommitFocusMode failed: n=%d err=%v", n, err)
	}
	if ws.showFocusDlg {
		t.Fatalf("expected Focus Mode to close on commit")
	}

	// 7. Export composited PNG directly via actionExportPNG and verify file written
	outPNG := filepath.Join(dir, "journey-export.png")
	ws.actionExportPNG(outPNG)
	if info, err := os.Stat(outPNG); err != nil || info.Size() < 500 {
		t.Fatalf("expected verified composited PNG export, err=%v", err)
	}
}

func renderFrameDPI(ws *Workstation, w, h int, scale float32) {
	var ops op.Ops
	var router input.Router
	gtx := layout.Context{
		Ops:         &ops,
		Now:         time.Now(),
		Metric:      unit.Metric{PxPerDp: scale, PxPerSp: scale},
		Constraints: layout.Exact(image.Pt(w, h)),
		Source:      router.Source(),
	}
	ws.layoutRoot(gtx, nil)
}

func TestWorkstationMultiAgentDockAsyncNonBlockingReviewAndViewports(t *testing.T) {
	dir := t.TempDir()
	ws := NewWorkstation(Config{
		Locale:      i18n.LocaleVI,
		DarkTheme:   true,
		Width:       1366,
		Height:      768,
		UserDataDir: filepath.Join(dir, "ud"),
		Vault:       provider.NewMemoryVault(true),
	})
	defer ws.Close()

	// 1. H07 no-doc Send guard: never panics on Home screen when no project is open.
	ws.chatEditor.SetText("Translate without project")
	ws.actionSendChatAsync()
	if !strings.Contains(ws.statusMsg, "mở chương") {
		t.Fatalf("expected localized project-required notice, got %q", ws.statusMsg)
	}

	// 2. Open sample, enable AI Dock & Crew Mode, verify rendering across viewports/DPI/themes/locales.
	if !ws.ExecuteCommandByID("file.sample") {
		t.Fatalf("failed to open sample")
	}
	ws.showChat = true
	cfg := ws.ctrl.AIConfig()
	cfg.CrewMode = true
	cfg.CrewPreset = orchestrator.PresetFullChapter
	ws.ctrl.SetAIConfig(cfg)

	for _, vp := range [][2]int{{900, 600}, {1366, 768}, {1920, 1080}} {
		for _, dpi := range []float32{1.0, 1.25, 1.5} {
			renderFrameDPI(ws, vp[0], vp[1], dpi)
		}
	}
	ws.palette = LightPalette
	ws.theme = NewTheme(ws.palette, ws.shaper)
	for _, loc := range []i18n.Locale{i18n.LocaleVI, i18n.LocaleEN, i18n.LocaleJA} {
		ws.locale = loc
		renderFrameDPI(ws, 1366, 768, 1.0)
	}
	ws.locale = i18n.LocaleVI

	// 3. Delayed httptest provider: verify async Send never blocks Gio frames, manual edits stay responsive, and Stop cancels cleanly.
	started := make(chan struct{}, 1)
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case started <- struct{}{}:
		default:
		}
		select {
		case <-r.Context().Done():
			return
		case <-release:
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"choices": []any{map[string]any{
				"finish_reason": "stop",
				"message":       map[string]any{"role": "assistant", "content": "ok"},
			}},
		})
	}))
	defer func() {
		close(release)
		srv.Close()
	}()

	_ = ws.ctrl.Vault.Save(string(provider.ProviderOpenAI), "sk-ui-delayed-test")
	cfg = ws.ctrl.AIConfig()
	cfg.Provider = provider.ProviderOpenAI
	cfg.Model = "ui-delayed-model"
	cfg.Endpoint = srv.URL + "/v1"
	cfg.CrewMode = false
	ws.ctrl.SetAIConfig(cfg)

	ws.chatEditor.SetText("Delayed provider responsiveness test")
	t0 := time.Now()
	ws.actionSendChatAsync()
	if d := time.Since(t0); d > 250*time.Millisecond {
		t.Fatalf("H07 UI freeze: actionSendChatAsync blocked for %v", d)
	}
	select {
	case <-started:
	case <-time.After(10 * time.Second):
		rs, _ := ws.ctrl.ActiveRunSnapshot()
		t.Fatalf("delayed provider never received request (status=%q runState=%s stopReason=%s)", ws.statusMsg, rs.State, rs.StopReason)
	}
	// Render multiple UI frames and perform a manual edit while provider is delayed!
	tf := time.Now()
	renderFrameDPI(ws, 1366, 768, 1.0)
	if fd := time.Since(tf); fd > 250*time.Millisecond {
		t.Fatalf("UI frame blocked during delayed provider: %v", fd)
	}
	ws.boxEditor.SetText("Edited while AI running")
	ws.actionApplyBoxText()
	if got := ws.ctrl.Engine.Snapshot().Project.Pages[0].Boxes[0].Text; got != "Edited while AI running" {
		t.Fatalf("manual edit failed while AI run active: got %q", got)
	}
	if err := ws.ctrl.StopActiveRun(); err != nil {
		t.Fatalf("StopActiveRun failed: %v", err)
	}
	if runID := ws.ctrl.ActiveRunID(); runID != "" {
		_, _ = ws.ctrl.Supervisor.WaitRun(context.Background(), runID)
	}
	renderFrameDPI(ws, 1366, 768, 1.0)

	// 4. Demo proposal staged into Review Inbox -> renders -> applies in 1 Undo -> Undo restores!
	cfg = ws.ctrl.AIConfig()
	cfg.DemoMode = true
	ws.ctrl.SetAIConfig(cfg)
	ws.chatEditor.SetText("Generate offline demo draft")
	ws.actionSendChatAsync()
	if len(ws.ctrl.PendingReviewBatches()) == 0 {
		t.Fatalf("expected queued ReviewBatch in UI Review Inbox")
	}
	renderFrameDPI(ws, 1366, 768, 1.0)
	ws.actionApplyTopReviewBatch()
	if !strings.Contains(ws.ctrl.Engine.Snapshot().Project.Pages[0].Boxes[0].Text, "bản nháp mô phỏng") {
		t.Fatalf("expected demo draft applied to box")
	}
	ws.actionUndo()
	if got := ws.ctrl.Engine.Snapshot().Project.Pages[0].Boxes[0].Text; got != "Edited while AI running" {
		t.Fatalf("expected 1 Undo to restore pre-apply text, got %q", got)
	}
}
