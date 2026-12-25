package ui

import (
	"context"
	"encoding/json"
	"fmt"
	"image"
	"image/color"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"gioui.org/app"
	"gioui.org/io/key"
	"gioui.org/layout"
	"gioui.org/op"
	"gioui.org/op/clip"
	"gioui.org/op/paint"
	"gioui.org/text"
	"gioui.org/unit"
	"gioui.org/widget"
	"gioui.org/widget/material"

	"github.com/wiothemilo-lang/Nixio/internal/agent"
	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/i18n"
	"github.com/wiothemilo-lang/Nixio/internal/imagebridge"
	"github.com/wiothemilo-lang/Nixio/internal/jobs"
	"github.com/wiothemilo-lang/Nixio/internal/storage"
)

type Config struct {
	InitialFile string
	LoadSample  bool
	Locale      i18n.Locale
	DarkTheme   bool
	Width       int
	Height      int
	WorkerPath  string
	UserDataDir string
	E2ESmokeDir string
}

type Workstation struct {
	cfg           Config
	engine        *document.Engine
	catalog       *storage.RecoveryCatalog
	scheduler     *jobs.Scheduler
	worker        *imagebridge.WorkerClient
	agentRegistry *agent.Registry
	canvas        *CanvasView
	shaper        *text.Shaper
	fontsLoaded   int

	palette       Palette
	theme         *material.Theme
	locale        i18n.Locale
	activePath    string
	statusMsg     string
	workerReady   bool
	showChat      bool
	showPalette   bool
	showCloseDlg  bool
	allowClose    bool
	leftTab       int // 0=Pages, 1=Layers, 2=Readiness, 3=Creative
	providerIdx   int
	effortIdx     int
	pendingReview []agent.ReviewChange
	chatLog       []string

	// Gio widget states
	btnSample      widget.Clickable
	btnSave        widget.Clickable
	btnExportPNG   widget.Clickable
	btnExportZIP   widget.Clickable
	btnUndo        widget.Clickable
	btnRedo        widget.Clickable
	btnCompare     widget.Clickable
	btnRedraw      widget.Clickable
	btnOCR         widget.Clickable
	btnZoomIn      widget.Clickable
	btnZoomOut     widget.Clickable
	btnZoomFit     widget.Clickable
	btnTheme       widget.Clickable
	btnLocale      widget.Clickable
	btnChatToggle  widget.Clickable
	btnPalette     widget.Clickable
	btnTabPages    widget.Clickable
	btnTabLayers   widget.Clickable
	btnTabReady    widget.Clickable
	btnTabCreative widget.Clickable
	btnAddBox      widget.Clickable
	btnDeleteBox   widget.Clickable
	btnApplyBox    widget.Clickable
	btnFontUp      widget.Clickable
	btnFontDown    widget.Clickable
	btnCycleShape  widget.Clickable
	btnProvider    widget.Clickable
	btnEffort      widget.Clickable
	btnChatSend    widget.Clickable
	btnApplyReview widget.Clickable
	btnRejReview   widget.Clickable
	btnCloseSave   widget.Clickable
	btnCloseDisc   widget.Clickable
	btnCloseCancel widget.Clickable
	btnClosePal    widget.Clickable

	pageClicks  []widget.Clickable
	layerVisBtn []widget.Clickable
	layerLckBtn []widget.Clickable
	leftList    widget.List
	chatList    widget.List

	boxEditor  widget.Editor
	chatEditor widget.Editor
	syncedBox  string
	keyTag     int
}

func NewWorkstation(cfg Config) *Workstation {
	if cfg.Width <= 0 {
		cfg.Width = 1366
	}
	if cfg.Height <= 0 {
		cfg.Height = 768
	}
	if cfg.UserDataDir == "" {
		home, _ := os.UserHomeDir()
		cfg.UserDataDir = filepath.Join(home, ".config", "nixio-go")
	}
	shaper, fcnt := LoadCompactShaper()
	pal := DarkPalette
	if !cfg.DarkTheme {
		pal = LightPalette
	}
	ws := &Workstation{
		cfg:           cfg,
		engine:        document.NewEngine(),
		catalog:       storage.NewRecoveryCatalog(cfg.UserDataDir),
		worker:        imagebridge.NewWorkerClient(cfg.WorkerPath, imagebridge.WorkerOptions{Isolated: true}),
		agentRegistry: agent.NewRegistry(),
		canvas:        NewCanvasView(),
		shaper:        shaper,
		fontsLoaded:   fcnt,
		palette:       pal,
		theme:         NewTheme(pal, shaper),
		locale:        cfg.Locale,
		showChat:      true,
		leftList:      widget.List{List: layout.List{Axis: layout.Vertical}},
		chatList:      widget.List{List: layout.List{Axis: layout.Vertical}},
		chatLog:       []string{"Nixio Harness v3 (75 tools · draft-review · 1 Undo)"},
	}
	ws.scheduler = jobs.NewScheduler(2, 16, nil)
	ws.boxEditor.SingleLine = false
	ws.chatEditor.SingleLine = true

	// Probe C# worker capabilities in background (non-blocking)
	if ws.worker.Available() {
		if _, err := ws.worker.Call(context.Background(), "capabilities", nil, nil, nil); err == nil {
			ws.workerReady = true
		}
	}

	if cfg.InitialFile != "" {
		if proj, err := storage.ReadProjectFile(cfg.InitialFile, false); err == nil {
			if _, err := ws.engine.Open(proj); err == nil {
				ws.activePath = cfg.InitialFile
				ws.statusMsg = "Opened: " + filepath.Base(cfg.InitialFile)
			}
		}
	} else if cfg.LoadSample {
		_, _ = ws.engine.Open(BuildOfflineSampleProject())
		ws.statusMsg = "Loaded 2-page offline sample"
	}
	return ws
}

func (ws *Workstation) t(k string, params ...string) string {
	return i18n.T(ws.locale, k, params...)
}

func (ws *Workstation) syncInspectorFromSelection(snap document.Snapshot) {
	pg := ws.currentPage(snap)
	if pg == nil || ws.canvas.SelectedBoxIdx < 0 || ws.canvas.SelectedBoxIdx >= len(pg.Boxes) {
		ws.syncedBox = ""
		return
	}
	bx := pg.Boxes[ws.canvas.SelectedBoxIdx]
	sig := fmt.Sprintf("%d:%d:%d:%s", snap.State.Revision, snap.Project.CurrentPage, ws.canvas.SelectedBoxIdx, bx.Text)
	if ws.syncedBox != sig {
		ws.boxEditor.SetText(bx.Text)
		ws.syncedBox = sig
	}
}

func (ws *Workstation) currentPage(snap document.Snapshot) *domain.Page {
	if snap.Project == nil || snap.Project.CurrentPage < 0 || snap.Project.CurrentPage >= len(snap.Project.Pages) {
		return nil
	}
	return &snap.Project.Pages[snap.Project.CurrentPage]
}

func (ws *Workstation) saveActiveProject(dest string) error {
	snap := ws.engine.Snapshot()
	if dest == "" {
		dest = ws.activePath
	}
	if dest == "" {
		dest = filepath.Join(ws.cfg.UserDataDir, "autosaved-chapter.khungthoai")
	}
	if _, err := storage.WriteProjectAtomic(dest, *snap.Project, ws.activePath, true); err != nil {
		return err
	}
	ws.activePath = dest
	ws.engine.MarkSaved(snap.State.ProjectID, snap.State.Generation, snap.State.Revision)
	ws.statusMsg = "Saved: " + filepath.Base(dest)
	return nil
}

func (ws *Workstation) exportActivePNG(dest string) error {
	snap := ws.engine.Snapshot()
	pg := ws.currentPage(snap)
	if pg == nil {
		return fmt.Errorf("no active page")
	}
	if dest == "" {
		dest = filepath.Join(ws.cfg.UserDataDir, "export-"+pg.Name)
	}
	w, h, err := storage.WriteVerifiedPNG(dest, pg.ImageBytes)
	if err != nil {
		return err
	}
	ws.statusMsg = fmt.Sprintf("Exported verified PNG (%dx%d): %s", w, h, filepath.Base(dest))
	return nil
}

func (ws *Workstation) exportChapterZIP(dest string) error {
	snap := ws.engine.Snapshot()
	if len(snap.Project.Pages) == 0 {
		return fmt.Errorf("no pages to export")
	}
	if dest == "" {
		dest = filepath.Join(ws.cfg.UserDataDir, "nixio-chapter.zip")
	}
	entries := make([]storage.ZipExportEntry, 0, len(snap.Project.Pages))
	for i, pg := range snap.Project.Pages {
		entries = append(entries, storage.ZipExportEntry{
			Name: fmt.Sprintf("page-%03d.png", i+1),
			Data: pg.ImageBytes,
		})
	}
	if err := storage.WriteDeterministicZip(dest, entries, domain.DefaultExportProfileID, true); err != nil {
		return err
	}
	ws.statusMsg = fmt.Sprintf("Exported verified ZIP (%d pages): %s", len(entries), filepath.Base(dest))
	return nil
}

func (ws *Workstation) runMockAgentProposal(prompt string) {
	snap := ws.engine.Snapshot()
	pg := ws.currentPage(snap)
	if pg == nil || len(pg.Boxes) == 0 {
		ws.chatLog = append(ws.chatLog, "Agent: No dialogue boxes on current page to review.")
		return
	}
	draft := document.CloneProjectEditable(snap.Project)
	sess := agent.NewSession(ws.agentRegistry, true, false)
	idx := ws.canvas.SelectedBoxIdx
	if idx < 0 || idx >= len(pg.Boxes) {
		idx = 0
	}
	bid := pg.Boxes[idx].ExchangeID
	if bid == "" {
		bid = pg.Boxes[idx].ID
	}
	proposed := pg.Boxes[idx].Text + " [AI Polished]"
	if strings.Contains(strings.ToLower(prompt), "vi") {
		proposed = "Giữ vững ngọn đèn hải đăng nhé!"
	}
	_, err := sess.ExecuteCall(context.Background(), draft, agent.ToolCall{
		CallID: fmt.Sprintf("ui-call-%d", time.Now().UnixNano()),
		Name:   "update_box",
		Args:   map[string]any{"boxId": bid, "text": proposed},
	}, true)
	if err != nil {
		ws.chatLog = append(ws.chatLog, "Agent error: "+err.Error())
		return
	}
	ws.pendingReview = agent.BuildReviewDiff(snap.Project, draft)
	ws.chatLog = append(ws.chatLog, fmt.Sprintf("You: %s", prompt))
	ws.chatLog = append(ws.chatLog, fmt.Sprintf("Agent staged %d review change(s) on draft (live untouched).", len(ws.pendingReview)))
}

// Run executes the native Gio desktop event loop (zero Chromium, zero WebView, zero HTTP server).
func (ws *Workstation) Run() {
	tStart := time.Now()
	go func() {
		defer ws.worker.Close()
		defer ws.scheduler.Shutdown()

		w := new(app.Window)
		w.Option(
			app.Title(ws.t("app.title")),
			app.Size(unit.Dp(ws.cfg.Width), unit.Dp(ws.cfg.Height)),
			app.MinSize(unit.Dp(900), unit.Dp(600)),
		)

		var ops op.Ops
		frameCount := 0
		var firstFrameMs float64

		for {
			switch e := w.Event().(type) {
			case app.DestroyEvent:
				os.Exit(0)
			case *app.ClosingEvent:
				if !ws.allowClose && ws.engine.Snapshot().State.Dirty {
					e.Abort()
					ws.showCloseDlg = true
					w.Invalidate()
				}
			case app.FrameEvent:
				gtx := app.NewContext(&ops, e)
				ws.handleShortcuts(gtx, w)
				ws.layoutRoot(gtx, w)
				e.Frame(gtx.Ops)
				if frameCount == 0 {
					firstFrameMs = float64(time.Since(tStart).Microseconds()) / 1000.0
				}
				frameCount++

				// Automated real-GUI E2E smoke mode (runs against the live native Gio window!)
				if ws.cfg.E2ESmokeDir != "" {
					if frameCount == 1 {
						w.Invalidate()
					} else if frameCount >= 2 {
						report, err := ws.executeNativeE2ESmoke(firstFrameMs)
						out, _ := json.MarshalIndent(report, "", "  ")
						fmt.Println(string(out))
						if err != nil {
							fmt.Fprintf(os.Stderr, "E2E SMOKE FAILED: %v\n", err)
							os.Exit(1)
						}
						ws.allowClose = true
						os.Exit(0)
					}
				}
			}
		}
	}()
	app.Main()
}

func (ws *Workstation) handleShortcuts(gtx layout.Context, w *app.Window) {
	// Skip destructive/global shortcuts while user is typing in a text editor!
	if gtx.Focused(&ws.boxEditor) || gtx.Focused(&ws.chatEditor) {
		return
	}
	for {
		ev, ok := gtx.Event(
			key.Filter{Name: "Z", Required: key.ModShortcut},
			key.Filter{Name: "Y", Required: key.ModShortcut},
			key.Filter{Name: "S", Required: key.ModShortcut},
			key.Filter{Name: "P", Required: key.ModShortcut | key.ModShift},
			key.Filter{Name: "C"},
			key.Filter{Name: key.NameEscape},
		)
		if !ok {
			break
		}
		ke, ok := ev.(key.Event)
		if !ok || ke.State != key.Press {
			continue
		}
		switch {
		case ke.Name == "Z" && ke.Modifiers.Contain(key.ModShortcut):
			ws.engine.Undo()
		case ke.Name == "Y" && ke.Modifiers.Contain(key.ModShortcut):
			ws.engine.Redo()
		case ke.Name == "S" && ke.Modifiers.Contain(key.ModShortcut):
			_ = ws.saveActiveProject("")
		case ke.Name == "P" && ke.Modifiers.Contain(key.ModShortcut|key.ModShift):
			ws.showPalette = !ws.showPalette
		case ke.Name == "C" && ke.Modifiers == 0:
			ws.canvas.CompareOriginal = !ws.canvas.CompareOriginal
		case ke.Name == key.NameEscape:
			ws.showPalette = false
			ws.showCloseDlg = false
		}
		w.Invalidate()
	}
}

func (ws *Workstation) smallBtn(gtx layout.Context, b *widget.Clickable, label string, accent bool) layout.Dimensions {
	btn := material.Button(ws.theme, b, label)
	btn.TextSize = unit.Sp(12)
	btn.Inset = layout.Inset{Top: unit.Dp(5), Bottom: unit.Dp(5), Left: unit.Dp(8), Right: unit.Dp(8)}
	if !accent {
		btn.Background = ws.palette.ButtonBg
		btn.Color = ws.palette.TextPrimary
	}
	return btn.Layout(gtx)
}

func (ws *Workstation) layoutRoot(gtx layout.Context, w *app.Window) layout.Dimensions {
	snap := ws.engine.Snapshot()
	ws.syncInspectorFromSelection(snap)
	ws.processButtonClicks(gtx, w, snap)

	paint.Fill(gtx.Ops, ws.palette.WindowBg)

	dims := layout.Flex{Axis: layout.Vertical}.Layout(gtx,
		// Top Workstation Header Bar
		layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			return ws.layoutHeader(gtx, snap)
		}),
		// Main 3-Pane Studio Area (Left Sidebar | Center GPU Canvas | Right Inspector + AI Dock)
		layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
			return layout.Flex{Axis: layout.Horizontal}.Layout(gtx,
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					gtx.Constraints.Min.X = 240
					gtx.Constraints.Max.X = 250
					return ws.layoutLeftSidebar(gtx, snap)
				}),
				layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
					return ws.layoutCenter(gtx, snap)
				}),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					width := 310
					if !ws.showChat {
						width = 250
					}
					gtx.Constraints.Min.X = width
					gtx.Constraints.Max.X = width
					return ws.layoutRightPanel(gtx, snap)
				}),
			)
		}),
		// Bottom Status Bar
		layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			return ws.layoutStatusBar(gtx, snap)
		}),
	)

	// Modal overlays (Command Palette or Unsaved Close Confirmation)
	if ws.showCloseDlg {
		ws.layoutCloseDialog(gtx, w)
	} else if ws.showPalette {
		ws.layoutCommandPalette(gtx)
	}
	return dims
}

func (ws *Workstation) processButtonClicks(gtx layout.Context, w *app.Window, snap document.Snapshot) {
	if ws.btnSample.Clicked(gtx) {
		_, _ = ws.engine.Open(BuildOfflineSampleProject())
		ws.canvas.ResetFit()
		ws.canvas.SelectedBoxIdx = 0
		ws.statusMsg = "Loaded offline 2-page manga sample"
	}
	if ws.btnSave.Clicked(gtx) {
		if err := ws.saveActiveProject(""); err != nil {
			ws.statusMsg = "Save failed: " + err.Error()
		}
	}
	if ws.btnExportPNG.Clicked(gtx) {
		if err := ws.exportActivePNG(""); err != nil {
			ws.statusMsg = "Export PNG failed: " + err.Error()
		}
	}
	if ws.btnExportZIP.Clicked(gtx) {
		if err := ws.exportChapterZIP(""); err != nil {
			ws.statusMsg = "Export ZIP failed: " + err.Error()
		}
	}
	if ws.btnUndo.Clicked(gtx) {
		ws.engine.Undo()
	}
	if ws.btnRedo.Clicked(gtx) {
		ws.engine.Redo()
	}
	if ws.btnCompare.Clicked(gtx) {
		ws.canvas.CompareOriginal = !ws.canvas.CompareOriginal
	}
	if ws.btnZoomIn.Clicked(gtx) {
		ws.canvas.ZoomBy(1.15)
	}
	if ws.btnZoomOut.Clicked(gtx) {
		ws.canvas.ZoomBy(0.85)
	}
	if ws.btnZoomFit.Clicked(gtx) {
		ws.canvas.ResetFit()
	}
	if ws.btnTheme.Clicked(gtx) {
		if ws.palette.Name == "dark" {
			ws.palette = LightPalette
		} else {
			ws.palette = DarkPalette
		}
		ws.theme = NewTheme(ws.palette, ws.shaper)
	}
	if ws.btnLocale.Clicked(gtx) {
		switch ws.locale {
		case i18n.LocaleVI:
			ws.locale = i18n.LocaleEN
		case i18n.LocaleEN:
			ws.locale = i18n.LocaleJA
		default:
			ws.locale = i18n.LocaleVI
		}
		w.Option(app.Title(ws.t("app.title")))
	}
	if ws.btnChatToggle.Clicked(gtx) {
		ws.showChat = !ws.showChat
	}
	if ws.btnPalette.Clicked(gtx) {
		ws.showPalette = !ws.showPalette
	}
	if ws.btnTabPages.Clicked(gtx) {
		ws.leftTab = 0
	}
	if ws.btnTabLayers.Clicked(gtx) {
		ws.leftTab = 1
	}
	if ws.btnTabReady.Clicked(gtx) {
		ws.leftTab = 2
	}
	if ws.btnTabCreative.Clicked(gtx) {
		ws.leftTab = 3
	}
	if ws.btnProvider.Clicked(gtx) {
		ws.providerIdx = (ws.providerIdx + 1) % 4
	}
	if ws.btnEffort.Clicked(gtx) {
		ws.effortIdx = (ws.effortIdx + 1) % 4
	}
	if ws.btnChatSend.Clicked(gtx) {
		q := strings.TrimSpace(ws.chatEditor.Text())
		if q == "" {
			q = "Polish dialogue for selected box"
		}
		ws.runMockAgentProposal(q)
		ws.chatEditor.SetText("")
	}
	if ws.btnApplyReview.Clicked(gtx) && len(ws.pendingReview) > 0 {
		applied, conf, _, err := agent.ApplyAcceptedChanges(ws.engine, ws.pendingReview)
		if err != nil {
			ws.statusMsg = "Review apply error: " + err.Error()
		} else {
			ws.statusMsg = fmt.Sprintf("AI Review applied: %d OK, %d conflicts preserved", applied, conf)
			ws.pendingReview = nil
		}
	}
	if ws.btnRejReview.Clicked(gtx) {
		ws.pendingReview = nil
		ws.statusMsg = "AI proposal rejected"
	}

	// Inspector mutations via single-writer Engine
	if ws.btnAddBox.Clicked(gtx) && ws.currentPage(snap) != nil {
		pIdx := snap.Project.CurrentPage
		_, next, err := ws.engine.Apply(snap.State.Revision, document.FuncCommand{
			ActionMeta: document.HistoryMeta{Label: "Thêm khung thoại", Kind: "box"},
			Fn: func(p *domain.Project) error {
				if domain.IsLayerKindLocked(&p.Pages[pIdx], domain.LayerText) {
					return domain.ErrLayerLocked
				}
				p.Pages[pIdx].Boxes = append(p.Pages[pIdx].Boxes, domain.Box{
					ID:    fmt.Sprintf("box-%d", time.Now().UnixNano()),
					Rect:  domain.Rect{X: 0.25, Y: 0.35, W: 0.35, H: 0.14},
					Style: domain.Style{Size: 22, Font: "DejaVu Sans", Color: "#171717", Align: "center", Fill: true, FillShape: "speech"},
					Text:  "Lời thoại mới",
				})
				return nil
			},
		})
		if err == nil {
			ws.canvas.SelectedBoxIdx = len(next.Project.Pages[pIdx].Boxes) - 1
		}
	}
	if ws.btnApplyBox.Clicked(gtx) && ws.currentPage(snap) != nil {
		pIdx := snap.Project.CurrentPage
		bIdx := ws.canvas.SelectedBoxIdx
		newTxt := ws.boxEditor.Text()
		_, _, err := ws.engine.Apply(snap.State.Revision, document.FuncCommand{
			ActionMeta: document.HistoryMeta{Label: "Sửa lời thoại", Kind: "text"},
			Fn: func(p *domain.Project) error {
				if domain.IsLayerKindLocked(&p.Pages[pIdx], domain.LayerText) {
					return domain.ErrLayerLocked
				}
				if bIdx < 0 || bIdx >= len(p.Pages[pIdx].Boxes) {
					return fmt.Errorf("no box selected")
				}
				p.Pages[pIdx].Boxes[bIdx].Text = newTxt
				return nil
			},
		})
		if err != nil {
			ws.statusMsg = err.Error()
		}
	}
	if ws.btnDeleteBox.Clicked(gtx) && ws.currentPage(snap) != nil {
		pIdx := snap.Project.CurrentPage
		bIdx := ws.canvas.SelectedBoxIdx
		_, _, _ = ws.engine.Apply(snap.State.Revision, document.FuncCommand{
			ActionMeta: document.HistoryMeta{Label: "Xoá khung thoại", Kind: "box"},
			Fn: func(p *domain.Project) error {
				if domain.IsLayerKindLocked(&p.Pages[pIdx], domain.LayerText) {
					return domain.ErrLayerLocked
				}
				if bIdx < 0 || bIdx >= len(p.Pages[pIdx].Boxes) {
					return fmt.Errorf("no box")
				}
				p.Pages[pIdx].Boxes = append(p.Pages[pIdx].Boxes[:bIdx], p.Pages[pIdx].Boxes[bIdx+1:]...)
				return nil
			},
		})
		if ws.canvas.SelectedBoxIdx > 0 {
			ws.canvas.SelectedBoxIdx--
		}
	}
	if ws.btnFontUp.Clicked(gtx) || ws.btnFontDown.Clicked(gtx) {
		delta := 2.0
		if ws.btnFontDown.Clicked(gtx) {
			delta = -2.0
		}
		pIdx := snap.Project.CurrentPage
		bIdx := ws.canvas.SelectedBoxIdx
		if pIdx >= 0 && bIdx >= 0 {
			_, _, _ = ws.engine.Apply(snap.State.Revision, document.FuncCommand{
				ActionMeta: document.HistoryMeta{Label: "Đổi cỡ chữ", Kind: "style"},
				Fn: func(p *domain.Project) error {
					if bIdx >= len(p.Pages[pIdx].Boxes) {
						return nil
					}
					p.Pages[pIdx].Boxes[bIdx].Size = domain.Clamp(p.Pages[pIdx].Boxes[bIdx].Size+delta, 8, 400)
					return nil
				},
			})
		}
	}
	if ws.btnCycleShape.Clicked(gtx) && ws.currentPage(snap) != nil {
		shapes := []string{"rect", "rounded", "ellipse", "speech", "thought", "shout"}
		pIdx := snap.Project.CurrentPage
		bIdx := ws.canvas.SelectedBoxIdx
		_, _, _ = ws.engine.Apply(snap.State.Revision, document.FuncCommand{
			ActionMeta: document.HistoryMeta{Label: "Đổi hình bong bóng", Kind: "style"},
			Fn: func(p *domain.Project) error {
				if bIdx < 0 || bIdx >= len(p.Pages[pIdx].Boxes) {
					return nil
				}
				cur := p.Pages[pIdx].Boxes[bIdx].FillShape
				if cur == "" {
					cur = "rect"
				}
				next := shapes[0]
				for i, s := range shapes {
					if s == cur {
						next = shapes[(i+1)%len(shapes)]
						break
					}
				}
				p.Pages[pIdx].Boxes[bIdx].FillShape = next
				return nil
			},
		})
	}
	if ws.btnRedraw.Clicked(gtx) {
		if !ws.workerReady {
			ws.statusMsg = ws.t("status.worker_missing")
		} else {
			sample := []byte{40, 40, 40, 255, 200, 200, 200, 255}
			if _, err := ws.worker.Call(context.Background(), "tone", map[string]any{"width": 2, "height": 1, "mode": "auto-threshold"}, sample, nil); err == nil {
				ws.statusMsg = "C# KTR1 pixel kernel OK"
			} else {
				ws.statusMsg = "C# KTR1 error: " + err.Error()
			}
		}
	}
	if ws.btnOCR.Clicked(gtx) {
		if !ws.workerReady {
			ws.statusMsg = ws.t("status.worker_missing")
		} else {
			ws.statusMsg = "C# OCR ready via KTR1"
		}
	}
}

func (ws *Workstation) layoutHeader(gtx layout.Context, snap document.Snapshot) layout.Dimensions {
	return layout.Stack{}.Layout(gtx,
		layout.Expanded(func(gtx layout.Context) layout.Dimensions {
			paint.FillShape(gtx.Ops, ws.palette.SurfaceBg, clip.Rect{Max: gtx.Constraints.Min}.Op())
			return layout.Dimensions{Size: gtx.Constraints.Min}
		}),
		layout.Stacked(func(gtx layout.Context) layout.Dimensions {
			return layout.UniformInset(unit.Dp(6)).Layout(gtx, func(gtx layout.Context) layout.Dimensions {
				themeLbl := ws.t("menu.theme_light")
				if ws.palette.Name == "light" {
					themeLbl = ws.t("menu.theme_dark")
				}
				return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle, Spacing: layout.SpaceBetween}.Layout(gtx,
					layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
							layout.Rigid(func(gtx layout.Context) layout.Dimensions {
								lbl := material.Body1(ws.theme, "NIXIO")
								lbl.Color = ws.palette.Accent
								return layout.Inset{Right: unit.Dp(10)}.Layout(gtx, lbl.Layout)
							}),
							ws.gapBtn(&ws.btnSample, ws.t("menu.sample"), true),
							ws.gapBtn(&ws.btnSave, ws.t("menu.save"), false),
							ws.gapBtn(&ws.btnExportPNG, ws.t("menu.export_png"), false),
							ws.gapBtn(&ws.btnExportZIP, ws.t("menu.export_zip"), false),
							ws.gapBtn(&ws.btnUndo, ws.t("menu.undo"), false),
							ws.gapBtn(&ws.btnRedo, ws.t("menu.redo"), false),
							ws.gapBtn(&ws.btnCompare, ws.t("menu.compare"), ws.canvas.CompareOriginal),
							ws.gapBtn(&ws.btnRedraw, ws.t("menu.redraw"), false),
							ws.gapBtn(&ws.btnOCR, ws.t("menu.ocr"), false),
						)
					}),
					layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
							ws.gapBtn(&ws.btnZoomOut, "-", false),
							ws.gapBtn(&ws.btnZoomFit, fmt.Sprintf("%d%%", int(ws.canvas.Zoom*100)), false),
							ws.gapBtn(&ws.btnZoomIn, "+", false),
							ws.gapBtn(&ws.btnTheme, themeLbl, false),
							ws.gapBtn(&ws.btnLocale, strings.ToUpper(string(ws.locale)), false),
							ws.gapBtn(&ws.btnChatToggle, ws.t("menu.chat"), ws.showChat),
							ws.gapBtn(&ws.btnPalette, ws.t("menu.palette"), ws.showPalette),
						)
					}),
				)
			})
		}),
	)
}

func (ws *Workstation) gapBtn(b *widget.Clickable, label string, accent bool) layout.FlexChild {
	return layout.Rigid(func(gtx layout.Context) layout.Dimensions {
		return layout.Inset{Right: unit.Dp(4)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
			return ws.smallBtn(gtx, b, label, accent)
		})
	})
}

func (ws *Workstation) layoutLeftSidebar(gtx layout.Context, snap document.Snapshot) layout.Dimensions {
	paint.FillShape(gtx.Ops, ws.palette.PanelBg, clip.Rect{Max: gtx.Constraints.Max}.Op())
	return layout.UniformInset(unit.Dp(8)).Layout(gtx, func(gtx layout.Context) layout.Dimensions {
		return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				return layout.Flex{Axis: layout.Horizontal}.Layout(gtx,
					ws.gapBtn(&ws.btnTabPages, ws.t("tab.pages"), ws.leftTab == 0),
					ws.gapBtn(&ws.btnTabLayers, ws.t("tab.layers"), ws.leftTab == 1),
				)
			}),
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				return layout.Inset{Top: unit.Dp(4), Bottom: unit.Dp(8)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
					return layout.Flex{Axis: layout.Horizontal}.Layout(gtx,
						ws.gapBtn(&ws.btnTabReady, ws.t("tab.readiness"), ws.leftTab == 2),
						ws.gapBtn(&ws.btnTabCreative, ws.t("tab.creative"), ws.leftTab == 3),
					)
				})
			}),
			layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
				switch ws.leftTab {
				case 0:
					return ws.layoutPagesList(gtx, snap)
				case 1:
					return ws.layoutLayersList(gtx, snap)
				case 2:
					return ws.layoutReadinessTab(gtx, snap)
				default:
					return ws.layoutCreativeTab(gtx, snap)
				}
			}),
		)
	})
}

func (ws *Workstation) layoutPagesList(gtx layout.Context, snap document.Snapshot) layout.Dimensions {
	pages := snap.Project.Pages
	for len(ws.pageClicks) < len(pages) {
		ws.pageClicks = append(ws.pageClicks, widget.Clickable{})
	}
	return material.List(ws.theme, &ws.leftList).Layout(gtx, len(pages), func(gtx layout.Context, i int) layout.Dimensions {
		if ws.pageClicks[i].Clicked(gtx) {
			pIdx := i
			_, _, _ = ws.engine.Apply(snap.State.Revision, document.FuncCommand{
				ActionMeta: document.HistoryMeta{Label: "Chuyển trang", Kind: "nav"},
				Fn: func(p *domain.Project) error {
					p.CurrentPage = pIdx
					return nil
				},
			})
			ws.canvas.SelectedBoxIdx = 0
		}
		pg := pages[i]
		label := fmt.Sprintf("%02d. %s (%d)", i+1, pg.Name, len(pg.Boxes))
		return layout.Inset{Bottom: unit.Dp(4)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
			return ws.smallBtn(gtx, &ws.pageClicks[i], label, i == snap.Project.CurrentPage)
		})
	})
}

func (ws *Workstation) layoutLayersList(gtx layout.Context, snap document.Snapshot) layout.Dimensions {
	pg := ws.currentPage(snap)
	if pg == nil {
		return material.Body2(ws.theme, "-").Layout(gtx)
	}
	layers := domain.EffectiveLayers(pg)
	for len(ws.layerVisBtn) < len(layers) {
		ws.layerVisBtn = append(ws.layerVisBtn, widget.Clickable{})
		ws.layerLckBtn = append(ws.layerLckBtn, widget.Clickable{})
	}
	return material.List(ws.theme, &ws.leftList).Layout(gtx, len(layers), func(gtx layout.Context, i int) layout.Dimensions {
		l := layers[i]
		if ws.layerVisBtn[i].Clicked(gtx) {
			pIdx, lIdx := snap.Project.CurrentPage, i
			_, _, _ = ws.engine.Apply(snap.State.Revision, document.FuncCommand{
				ActionMeta: document.HistoryMeta{Label: "Ẩn/hiện lớp", Kind: "layer"},
				Fn: func(p *domain.Project) error {
					if len(p.Pages[pIdx].Layers) == 0 {
						p.Pages[pIdx].Layers = domain.DefaultLayers()
					}
					if p.Pages[pIdx].Layers[lIdx].Locked {
						return domain.ErrLayerLocked
					}
					p.Pages[pIdx].Layers[lIdx].Visible = !p.Pages[pIdx].Layers[lIdx].Visible
					return nil
				},
			})
		}
		if ws.layerLckBtn[i].Clicked(gtx) {
			pIdx, lIdx := snap.Project.CurrentPage, i
			_, _, _ = ws.engine.Apply(snap.State.Revision, document.FuncCommand{
				ActionMeta: document.HistoryMeta{Label: "Khoá/mở lớp", Kind: "layer"},
				Fn: func(p *domain.Project) error {
					if len(p.Pages[pIdx].Layers) == 0 {
						p.Pages[pIdx].Layers = domain.DefaultLayers()
					}
					p.Pages[pIdx].Layers[lIdx].Locked = !p.Pages[pIdx].Layers[lIdx].Locked
					return nil
				},
			})
		}
		visTxt := ws.t("layer.visible")
		if !l.Visible {
			visTxt = ws.t("layer.hidden")
		}
		lckTxt := ws.t("layer.unlocked")
		if l.Locked {
			lckTxt = ws.t("layer.locked")
		}
		return layout.Inset{Bottom: unit.Dp(6)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
			return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
				layout.Rigid(material.Body2(ws.theme, fmt.Sprintf("%s (%d%%)", l.Name, int(l.Opacity*100))).Layout),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return layout.Flex{Axis: layout.Horizontal}.Layout(gtx,
						ws.gapBtn(&ws.layerVisBtn[i], visTxt, l.Visible),
						ws.gapBtn(&ws.layerLckBtn[i], lckTxt, l.Locked),
					)
				}),
			)
		})
	})
}

func (ws *Workstation) layoutReadinessTab(gtx layout.Context, snap document.Snapshot) layout.Dimensions {
	rep := domain.EvaluateChapterReadiness(snap.Project, map[string]bool{"dejavu sans": true, "arial": true})
	return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
		layout.Rigid(material.Body1(ws.theme, fmt.Sprintf("Overall: %s", strings.ToUpper(string(rep.Overall)))).Layout),
		layout.Rigid(material.Body2(ws.theme, ws.t("readiness.blockers", "count", fmt.Sprintf("%d", rep.Blockers))).Layout),
		layout.Rigid(material.Body2(ws.theme, ws.t("readiness.warnings", "count", fmt.Sprintf("%d", rep.Warnings))).Layout),
		layout.Rigid(material.Body2(ws.theme, ws.t("readiness.unknowns", "count", fmt.Sprintf("%d", rep.Unknowns))).Layout),
	)
}

func (ws *Workstation) layoutCreativeTab(gtx layout.Context, snap document.Snapshot) layout.Dimensions {
	rhythm := domain.ComputeReadingRhythm(snap.Project)
	return material.List(ws.theme, &ws.leftList).Layout(gtx, len(rhythm), func(gtx layout.Context, i int) layout.Dimensions {
		r := rhythm[i]
		return layout.Inset{Bottom: unit.Dp(4)}.Layout(gtx,
			material.Body2(ws.theme, fmt.Sprintf("P%02d · %d boxes · %d words · %s", r.PageIndex, r.BoxCount, r.WordCount, r.PaceStatus)).Layout,
		)
	})
}

func (ws *Workstation) layoutCenter(gtx layout.Context, snap document.Snapshot) layout.Dimensions {
	pg := ws.currentPage(snap)
	if pg == nil {
		paint.FillShape(gtx.Ops, ws.palette.CanvasBg, clip.Rect{Max: gtx.Constraints.Max}.Op())
		return layout.Center.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
			return layout.UniformInset(unit.Dp(24)).Layout(gtx, func(gtx layout.Context) layout.Dimensions {
				return layout.Flex{Axis: layout.Vertical, Alignment: layout.Middle}.Layout(gtx,
					layout.Rigid(material.H5(ws.theme, ws.t("onboarding.title")).Layout),
					layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						return layout.Inset{Top: unit.Dp(8), Bottom: unit.Dp(16)}.Layout(gtx,
							material.Body2(ws.theme, ws.t("onboarding.subtitle")).Layout,
						)
					}),
					layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						return ws.smallBtn(gtx, &ws.btnSample, ws.t("onboarding.try_sample"), true)
					}),
				)
			})
		})
	}
	return ws.canvas.Layout(gtx, ws.theme, ws.palette, pg, func(idx int) {
		ws.syncedBox = ""
	})
}

func (ws *Workstation) layoutRightPanel(gtx layout.Context, snap document.Snapshot) layout.Dimensions {
	paint.FillShape(gtx.Ops, ws.palette.PanelBg, clip.Rect{Max: gtx.Constraints.Max}.Op())
	pg := ws.currentPage(snap)
	return layout.UniformInset(unit.Dp(8)).Layout(gtx, func(gtx layout.Context) layout.Dimensions {
		return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
			// Box Inspector section
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				return layout.Flex{Axis: layout.Horizontal, Spacing: layout.SpaceBetween, Alignment: layout.Middle}.Layout(gtx,
					layout.Rigid(material.Body1(ws.theme, ws.t("panel.inspector")).Layout),
					ws.gapBtn(&ws.btnAddBox, ws.t("inspector.add_box"), true),
				)
			}),
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				if pg == nil || ws.canvas.SelectedBoxIdx < 0 || ws.canvas.SelectedBoxIdx >= len(pg.Boxes) {
					return layout.Inset{Top: unit.Dp(8), Bottom: unit.Dp(12)}.Layout(gtx,
						material.Body2(ws.theme, ws.t("inspector.no_selection")).Layout,
					)
				}
				bx := pg.Boxes[ws.canvas.SelectedBoxIdx]
				shape := bx.FillShape
				if shape == "" {
					shape = "rect"
				}
				return layout.Inset{Top: unit.Dp(6), Bottom: unit.Dp(10)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
					return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							return widget.Border{Color: ws.palette.Border, CornerRadius: unit.Dp(4), Width: unit.Dp(1)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
								gtx.Constraints.Min.Y = 64
								gtx.Constraints.Max.Y = 96
								return layout.UniformInset(unit.Dp(6)).Layout(gtx, material.Editor(ws.theme, &ws.boxEditor, ws.t("inspector.text")).Layout)
							})
						}),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							return layout.Inset{Top: unit.Dp(6)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
								return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
									ws.gapBtn(&ws.btnFontDown, "A-", false),
									layout.Rigid(func(gtx layout.Context) layout.Dimensions {
										return layout.Inset{Right: unit.Dp(4)}.Layout(gtx, material.Body2(ws.theme, fmt.Sprintf("%.0fpx", bx.Size)).Layout)
									}),
									ws.gapBtn(&ws.btnFontUp, "A+", false),
									ws.gapBtn(&ws.btnCycleShape, shape, false),
								)
							})
						}),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							return layout.Inset{Top: unit.Dp(6)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
								return layout.Flex{Axis: layout.Horizontal}.Layout(gtx,
									ws.gapBtn(&ws.btnApplyBox, ws.t("inspector.apply"), true),
									ws.gapBtn(&ws.btnDeleteBox, ws.t("inspector.delete_box"), false),
								)
							})
						}),
					)
				})
			}),
			// AI Chat Dock (Harness v3)
			layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
				if !ws.showChat {
					return layout.Dimensions{}
				}
				providers := []string{"Gemini", "OpenAI-compat", "Anthropic", "ChatGPT"}
				efforts := []string{"Default", "Low", "Medium", "High"}
				return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
					layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						return layout.Inset{Top: unit.Dp(6), Bottom: unit.Dp(4)}.Layout(gtx,
							material.Body1(ws.theme, ws.t("panel.chat")).Layout,
						)
					}),
					layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						return layout.Flex{Axis: layout.Horizontal}.Layout(gtx,
							ws.gapBtn(&ws.btnProvider, providers[ws.providerIdx], false),
							ws.gapBtn(&ws.btnEffort, efforts[ws.effortIdx], false),
						)
					}),
					layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
						return layout.Inset{Top: unit.Dp(6), Bottom: unit.Dp(6)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
							return material.List(ws.theme, &ws.chatList).Layout(gtx, len(ws.chatLog), func(gtx layout.Context, i int) layout.Dimensions {
								lbl := material.Body2(ws.theme, ws.chatLog[i])
								lbl.Color = ws.palette.TextMuted
								return layout.Inset{Bottom: unit.Dp(4)}.Layout(gtx, lbl.Layout)
							})
						})
					}),
					// Draft Review Card if staged proposals exist
					layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						if len(ws.pendingReview) == 0 {
							return layout.Dimensions{}
						}
						return layout.Inset{Bottom: unit.Dp(6)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
							return layout.Flex{Axis: layout.Horizontal}.Layout(gtx,
								ws.gapBtn(&ws.btnApplyReview, ws.t("chat.apply_review"), true),
								ws.gapBtn(&ws.btnRejReview, ws.t("chat.reject_review"), false),
							)
						})
					}),
					layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
							layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
								return widget.Border{Color: ws.palette.Border, CornerRadius: unit.Dp(4), Width: unit.Dp(1)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
									return layout.UniformInset(unit.Dp(5)).Layout(gtx, material.Editor(ws.theme, &ws.chatEditor, ws.t("chat.placeholder")).Layout)
								})
							}),
							layout.Rigid(func(gtx layout.Context) layout.Dimensions {
								return layout.Inset{Left: unit.Dp(4)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
									return ws.smallBtn(gtx, &ws.btnChatSend, ws.t("chat.send"), true)
								})
							}),
						)
					}),
				)
			}),
		)
	})
}

func (ws *Workstation) layoutStatusBar(gtx layout.Context, snap document.Snapshot) layout.Dimensions {
	return layout.Stack{}.Layout(gtx,
		layout.Expanded(func(gtx layout.Context) layout.Dimensions {
			paint.FillShape(gtx.Ops, ws.palette.SurfaceBg, clip.Rect{Max: gtx.Constraints.Min}.Op())
			return layout.Dimensions{Size: gtx.Constraints.Min}
		}),
		layout.Stacked(func(gtx layout.Context) layout.Dimensions {
			dirtyStr := ws.t("status.saved")
			if snap.State.Dirty {
				dirtyStr = ws.t("status.dirty")
			}
			wStr := ws.t("status.worker_missing")
			if ws.workerReady {
				wStr = ws.t("status.worker_ready")
			}
			line := fmt.Sprintf("Pages: %d/%d · Rev %d (%s) · %s · %s",
				len(snap.Project.Pages), domain.ProjectPageLimit, snap.State.Revision, dirtyStr, wStr, ws.statusMsg)
			return layout.Inset{Top: unit.Dp(4), Bottom: unit.Dp(4), Left: unit.Dp(10), Right: unit.Dp(10)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
				lbl := material.Caption(ws.theme, line)
				lbl.Color = ws.palette.TextMuted
				return lbl.Layout(gtx)
			})
		}),
	)
}

func (ws *Workstation) layoutCloseDialog(gtx layout.Context, w *app.Window) {
	if ws.btnCloseSave.Clicked(gtx) {
		if err := ws.saveActiveProject(""); err == nil {
			ws.allowClose = true
			ws.showCloseDlg = false
			os.Exit(0)
		}
	}
	if ws.btnCloseDisc.Clicked(gtx) {
		ws.allowClose = true
		ws.showCloseDlg = false
		os.Exit(0)
	}
	if ws.btnCloseCancel.Clicked(gtx) {
		ws.showCloseDlg = false
	}
	paint.Fill(gtx.Ops, color.NRGBA{A: 150})
	layout.Center.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
		gtx.Constraints.Max.X = 420
		paint.FillShape(gtx.Ops, ws.palette.SurfaceBg, clip.RRect{Rect: image.Rect(0, 0, 420, 140), NE: 8, NW: 8, SE: 8, SW: 8}.Op(gtx.Ops))
		return layout.UniformInset(unit.Dp(16)).Layout(gtx, func(gtx layout.Context) layout.Dimensions {
			return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
				layout.Rigid(material.H6(ws.theme, ws.t("dialog.close_title")).Layout),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return layout.Inset{Top: unit.Dp(8), Bottom: unit.Dp(12)}.Layout(gtx, material.Body2(ws.theme, ws.t("dialog.close_body")).Layout)
				}),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return layout.Flex{Axis: layout.Horizontal}.Layout(gtx,
						ws.gapBtn(&ws.btnCloseSave, ws.t("dialog.save_close"), true),
						ws.gapBtn(&ws.btnCloseDisc, ws.t("dialog.discard_close"), false),
						ws.gapBtn(&ws.btnCloseCancel, ws.t("dialog.cancel"), false),
					)
				}),
			)
		})
	})
}

func (ws *Workstation) layoutCommandPalette(gtx layout.Context) {
	if ws.btnClosePal.Clicked(gtx) {
		ws.showPalette = false
	}
	paint.Fill(gtx.Ops, color.NRGBA{A: 140})
	layout.Center.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
		paint.FillShape(gtx.Ops, ws.palette.SurfaceBg, clip.RRect{Rect: image.Rect(0, 0, 440, 180), NE: 8, NW: 8, SE: 8, SW: 8}.Op(gtx.Ops))
		return layout.UniformInset(unit.Dp(16)).Layout(gtx, func(gtx layout.Context) layout.Dimensions {
			return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
				layout.Rigid(material.H6(ws.theme, ws.t("menu.palette")+" (Ctrl+Shift+P)").Layout),
				layout.Rigid(material.Body2(ws.theme, "• Ctrl+Z / Ctrl+Y — Undo / Redo\n• Ctrl+S — Atomic Save .khungthoai\n• C — Toggle Before/After Compare\n• Esc — Close modal").Layout),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return layout.Inset{Top: unit.Dp(12)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
						return ws.smallBtn(gtx, &ws.btnClosePal, ws.t("dialog.cancel"), false)
					})
				}),
			)
		})
	})
}

// E2ESmokeReport records live native binary verification metrics (Prompt 4 Acceptance).
type E2ESmokeReport struct {
	Toolkit           string  `json:"toolkit"`
	FirstFrameMs      float64 `json:"firstFrameMs"`
	PeakRssMiB        float64 `json:"peakRssMiB"`
	HeapAllocMiB      float64 `json:"heapAllocMiB"`
	PagesImported     int     `json:"pagesImported"`
	UndoRedoOK        bool    `json:"undoRedoOk"`
	SaveReopenOK      bool    `json:"saveReopenOk"`
	ExportPNGOK       bool    `json:"exportPngOk"`
	ExportZIPOK       bool    `json:"exportZipOk"`
	CSharpRedrawOK    bool    `json:"csharpRedrawOk"`
	AIReviewApplied   int     `json:"aiReviewApplied"`
	AIReviewConflicts int     `json:"aiReviewConflicts"`
	NoWebViewRuntime  bool    `json:"noWebViewRuntime"`
}

func readProcessRssMiB() float64 {
	b, err := os.ReadFile("/proc/self/status")
	if err != nil {
		return 0
	}
	for _, line := range strings.Split(string(b), "\n") {
		if strings.HasPrefix(line, "VmRSS:") {
			var kb float64
			fmt.Sscanf(strings.TrimPrefix(line, "VmRSS:"), "%f", &kb)
			return kb / 1024.0
		}
	}
	return 0
}

func (ws *Workstation) executeNativeE2ESmoke(firstFrameMs float64) (E2ESmokeReport, error) {
	rep := E2ESmokeReport{
		Toolkit:          "gio-v0.10.3",
		FirstFrameMs:     firstFrameMs,
		NoWebViewRuntime: true,
	}
	dir := ws.cfg.E2ESmokeDir
	if err := os.MkdirAll(dir, 0700); err != nil {
		return rep, err
	}

	// 1. Open 2-page offline sample
	snap, err := ws.engine.Open(BuildOfflineSampleProject())
	if err != nil {
		return rep, err
	}
	rep.PagesImported = len(snap.Project.Pages)

	// 2. Edit text & toggle layer visibility, verify Undo/Redo
	_, _, err = ws.engine.Apply(snap.State.Revision, document.FuncCommand{
		ActionMeta: document.HistoryMeta{Label: "Edit text & layer"},
		Fn: func(p *domain.Project) error {
			p.Pages[0].Boxes[0].Text = "E2E Edited Line (Tiếng Việt & 日本語)"
			p.Pages[0].Layers = domain.DefaultLayers()
			p.Pages[0].Layers[1].Opacity = 0.8
			return nil
		},
	})
	if err != nil {
		return rep, err
	}
	undone, ok := ws.engine.Undo()
	if !ok || undone.Project.Pages[0].Boxes[0].Text == "E2E Edited Line (Tiếng Việt & 日本語)" {
		return rep, fmt.Errorf("undo did not revert text")
	}
	redone, ok := ws.engine.Redo()
	if !ok || redone.Project.Pages[0].Boxes[0].Text != "E2E Edited Line (Tiếng Việt & 日本語)" {
		return rep, fmt.Errorf("redo did not restore text")
	}
	rep.UndoRedoOK = true

	// 3. Save .khungthoai atomically, reopen & verify byte/field fidelity
	projPath := filepath.Join(dir, "e2e-chapter.khungthoai")
	if err := ws.saveActiveProject(projPath); err != nil {
		return rep, err
	}
	reopened, err := storage.ReadProjectFile(projPath, false)
	if err != nil || len(reopened.Pages) != 2 || reopened.Pages[0].Boxes[0].Text != "E2E Edited Line (Tiếng Việt & 日本語)" {
		return rep, fmt.Errorf("reopen mismatch: err=%v", err)
	}
	rep.SaveReopenOK = true

	// 4. Export verified PNG & deterministic ZIP
	if err := ws.exportActivePNG(filepath.Join(dir, "page-01.png")); err != nil {
		return rep, err
	}
	rep.ExportPNGOK = true
	if err := ws.exportChapterZIP(filepath.Join(dir, "chapter.zip")); err != nil {
		return rep, err
	}
	rep.ExportZIPOK = true

	// 5. Run live C# KTR1 retouch/tone if compiled worker is available
	if ws.workerReady {
		sample := []byte{30, 30, 30, 255, 210, 210, 210, 255}
		if _, err := ws.worker.Call(context.Background(), "tone", map[string]any{"width": 2, "height": 1, "mode": "auto-threshold"}, sample, nil); err != nil {
			return rep, fmt.Errorf("C# KTR1 call failed: %w", err)
		}
		rep.CSharpRedrawOK = true
	}

	// 6. Stage & apply mock Harness v3 AI review proposal (1 Undo)
	ws.runMockAgentProposal("vi")
	applied, conf, _, err := agent.ApplyAcceptedChanges(ws.engine, ws.pendingReview)
	if err != nil || applied != 1 || conf != 0 {
		return rep, fmt.Errorf("AI review apply failed: applied=%d conf=%d err=%v", applied, conf, err)
	}
	rep.AIReviewApplied = applied
	rep.AIReviewConflicts = conf

	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)
	rep.HeapAllocMiB = float64(ms.HeapAlloc) / (1024 * 1024)
	rep.PeakRssMiB = readProcessRssMiB()
	return rep, nil
}
