package ui

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"

	"gioui.org/app"
	"gioui.org/io/key"
	"gioui.org/layout"
	"gioui.org/op"
	"gioui.org/op/paint"
	"gioui.org/text"
	"gioui.org/unit"
	"gioui.org/widget"
	"gioui.org/widget/material"

	"github.com/wiothemilo-lang/Nixio/internal/agent/orchestrator"
	"github.com/wiothemilo-lang/Nixio/internal/appcore"
	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/i18n"
	"github.com/wiothemilo-lang/Nixio/internal/jobs"
	"github.com/wiothemilo-lang/Nixio/internal/provider"
)

type Config struct {
	DisableAI   bool
	InitialFile string
	LoadSample  bool
	Locale      i18n.Locale
	DarkTheme   bool
	Width       int
	Height      int
	WorkerPath  string
	UserDataDir string
	E2ESmokeDir string
	Vault       provider.SecretVault
	AfterClose  func()
}

// Workstation is the slim Gio shell composer delegating all domain/IO/worker/AI logic to appcore.Controller.
type Workstation struct {
	controls         toolControls
	monitor          resourceMonitor
	importer         *importDialog
	handoff          *handoffDialog
	search           *searchDialog
	terminology      *terminologyDialog
	providerSettings *providerDialog
	reviewInbox      *reviewInbox
	sessionManager   *sessionManagerDialog
	recovery         *recoveryCenter
	dialogTask       *dialogTask
	nativeOwner      uintptr
	transitionError  string
	cfg              Config
	ctrl             *appcore.Controller
	canvas           *CanvasView
	shaper           *text.Shaper
	fontsLoaded      int
	commands         []CommandEntry

	palette       Palette
	theme         *material.Theme
	locale        i18n.Locale
	statusMsg     string
	showChat      bool // Closed by default on first run (C02)
	proMode       bool // Beginner-first default (C02)
	leftCollapsed bool
	flowStep      int // 0..4 non-locking guided flow step (C03)
	leftTab       int // 0=Pages, 1=Layers, 2=Checks, 3=Rhythm
	showPalette   bool
	showExportDlg bool
	showHealthDlg bool
	showScriptDlg bool
	showFocusDlg  bool
	showCloseDlg  bool
	allowClose    bool
	exitRequested bool
	win           atomic.Pointer[app.Window]
	closeOnce     sync.Once
	chatLog       []string

	// D05 Script Import Wizard state
	scriptChanges    []domain.ScriptChange
	scriptSelected   []bool
	scriptSummary    string
	scriptPathEd     widget.Editor
	scriptBodyEd     widget.Editor
	scriptList       widget.List
	scriptRowClicks  []widget.Clickable
	btnScriptLoad    widget.Clickable
	btnScriptTpl     widget.Clickable
	btnScriptPreview widget.Clickable
	btnScriptApply   widget.Clickable
	btnScriptClose   widget.Clickable

	// D10 Dialogue Focus Mode state
	focusItems     []appcore.FocusItem
	focusIdx       int
	focusTextEd    widget.Editor
	focusNoteEd    widget.Editor
	btnFocusPrev   widget.Clickable
	btnFocusNext   widget.Clickable
	btnFocusAccept widget.Clickable
	btnFocusReject widget.Clickable
	btnFocusCommit widget.Clickable
	btnFocusCancel widget.Clickable

	// Stable Gio widget states
	btnHome         widget.Clickable
	btnHomeImport   widget.Clickable
	btnHomeOpen     widget.Clickable
	btnRecovery     widget.Clickable
	btnSample       widget.Clickable
	btnSave         widget.Clickable
	btnExportOpen   widget.Clickable
	btnExportPNG    widget.Clickable
	btnExportZIP    widget.Clickable
	btnExportClose  widget.Clickable
	btnUndo         widget.Clickable
	btnRedo         widget.Clickable
	btnCompare      widget.Clickable
	btnRedraw       widget.Clickable
	btnRedrawApply  widget.Clickable
	btnRedrawCancel widget.Clickable
	btnOCR          widget.Clickable
	btnOCRAccept    widget.Clickable
	btnOCRClear     widget.Clickable
	btnQA           widget.Clickable
	btnZoomIn       widget.Clickable
	btnZoomOut      widget.Clickable
	btnZoomFit      widget.Clickable
	btnTheme        widget.Clickable
	btnLocale       widget.Clickable
	btnModeToggle   widget.Clickable
	btnChatToggle   widget.Clickable
	btnPalette      widget.Clickable
	btnToggleLeft   widget.Clickable
	btnHealth       widget.Clickable
	btnHealthClose  widget.Clickable
	btnClearCache   widget.Clickable
	btnTabPages     widget.Clickable
	btnTabLayers    widget.Clickable
	btnTabReady     widget.Clickable
	btnTabCreative  widget.Clickable
	btnAddBox       widget.Clickable
	btnAddBoxRight  widget.Clickable
	btnDeleteBox    widget.Clickable
	btnApplyBox     widget.Clickable
	btnFontUp       widget.Clickable
	btnFontDown     widget.Clickable
	btnCycleShape   widget.Clickable
	btnSaveStyle    widget.Clickable
	btnApplyStyle   widget.Clickable
	btnProvider     widget.Clickable
	btnEffort       widget.Clickable
	btnPermMode     widget.Clickable
	btnCrewToggle   widget.Clickable
	btnCrewPreset   widget.Clickable
	btnRunCrew      widget.Clickable
	btnDemoToggle   widget.Clickable
	btnChatSend     widget.Clickable
	btnChatStop     widget.Clickable
	btnChatPause    widget.Clickable
	btnApprAllow    widget.Clickable
	btnApprDeny     widget.Clickable
	btnApplyReview  widget.Clickable
	btnOpenReview   widget.Clickable
	btnRejReview    widget.Clickable
	btnRestoreRun   widget.Clickable
	btnDiscardRun   widget.Clickable
	btnCloseSave    widget.Clickable
	btnCloseDisc    widget.Clickable
	btnCloseCancel  widget.Clickable
	btnClosePal     widget.Clickable
	btnFlowSteps    [5]widget.Clickable

	pageClicks    []widget.Clickable
	recentClicks  []widget.Clickable
	paletteClicks []widget.Clickable
	layerVisBtn   []widget.Clickable
	layerLckBtn   []widget.Clickable
	leftList      widget.List
	chatList      widget.List
	paletteList   widget.List

	boxEditor     widget.Editor
	chatEditor    widget.Editor
	pathEditor    widget.Editor
	paletteEditor widget.Editor
	syncedBox     string

	// Thread-safe async UI update bridge for Supervisor / background jobs (H07).
	asyncMu          sync.Mutex
	pendingChatLines []string
	pendingStatusMsg string
	pendingStatusKey string
	pageEvents       []pageEvent
	latestPageJob    string
	runCtx           context.Context
	runCancel        context.CancelFunc
}

func NewWorkstation(cfg Config) *Workstation {
	if cfg.Width <= 0 {
		cfg.Width = 1366
	}
	if cfg.Height <= 0 {
		cfg.Height = 768
	}
	shaper, fcnt := LoadCompactShaper()
	pal := DarkPalette
	if !cfg.DarkTheme {
		pal = LightPalette
	}
	runCtx, runCancel := context.WithCancel(context.Background())
	ws := &Workstation{
		cfg:           cfg,
		canvas:        NewCanvasView(),
		shaper:        shaper,
		fontsLoaded:   fcnt,
		palette:       pal,
		theme:         NewTheme(pal, shaper),
		locale:        cfg.Locale,
		showChat:      false, // Beginner-first: AI dock closed by default on first run (C02)
		proMode:       false,
		flowStep:      2,
		leftCollapsed: cfg.Width < 1050,
		leftList:      widget.List{List: layout.List{Axis: layout.Vertical}},
		chatList:      widget.List{List: layout.List{Axis: layout.Vertical}},
		paletteList:   widget.List{List: layout.List{Axis: layout.Vertical}},
		scriptList:    widget.List{List: layout.List{Axis: layout.Vertical}},
		runCtx:        runCtx,
		runCancel:     runCancel,
	}
	vault := cfg.Vault
	if vault == nil && !cfg.DisableAI {
		vault = provider.NewDefaultVault()
	}
	ws.ctrl = appcore.NewController(appcore.Options{
		UserDataDir: cfg.UserDataDir,
		WorkerPath:  cfg.WorkerPath,
		DisableAI:   cfg.DisableAI,
		Vault:       vault,
		OnReset: func() {
			ws.cancelDialogTask()
			ws.resetChatLog()
			ws.reviewInbox = nil
			ws.sessionManager = nil
			ws.recovery = nil
			ws.search = nil
			ws.terminology = nil
			ws.providerSettings = nil
			ws.importer = nil
			ws.handoff = nil
			ws.transitionError = ""
			ws.latestPageJob = ""
			ws.controls.running = false
			ws.controls.loaded = appcore.OCRReviewRow{}
			ws.controls.fitDraft = nil
			ws.controls.preview = nil
			ws.canvas.releaseChapter()
			ws.selectFirstBoxIfAny()
			ws.syncedBox = ""
		},
		OnJobUpdate: func(u jobs.ProgressUpdate) {
			if win := ws.win.Load(); win != nil {
				win.Invalidate()
			}
		},
		OnAgentUpdate: func(ev orchestrator.RunEvent) {
			switch ev.Kind {
			case "run_finished":
				sum := ws.ctrl.ActiveRunSummary()
				line := sum.LastAnswer
				if sum.LastError != "" {
					if line != "" {
						line += "\n"
					}
					line += "Error: " + sum.LastError
				}
				if line == "" {
					line = fmt.Sprintf("AI run finished [%s]", ev.State)
				}
				ws.pushAsyncChatLine(ev.RunID, line, fmt.Sprintf("AI: %s", ev.State), "")
			case "approval":
				ws.pushAsyncChatLine(ev.RunID, ev.Summary, "", "chat.approval_title")
			default:
				if win := ws.win.Load(); win != nil {
					win.Invalidate()
				}
			}
		},
	})
	ws.canvas.edits = canvasEdits{
		apply:    ws.ctrl.ApplyEdit,
		rejected: func() { ws.statusMsg = ws.t("work.stale") },
		added: func(gtx layout.Context) {
			ws.syncedBox = ""
			gtx.Execute(key.FocusCmd{Tag: &ws.boxEditor})
		},
		label: ws.t,
	}
	ws.commands = buildCommandRegistry()
	activeTools, allTools := ws.ctrl.ToolCounts()
	ws.chatLog = []string{
		fmt.Sprintf("Nixio Harness v4 (%d/%d active tools · multi-agent · draft review · 1 Undo)", activeTools, allTools),
	}
	ws.boxEditor.SingleLine = false
	ws.chatEditor.SingleLine = true
	ws.pathEditor.SingleLine = true
	ws.paletteEditor.SingleLine = true
	ws.scriptPathEd.SingleLine = true
	ws.scriptBodyEd.SingleLine = false
	ws.focusTextEd.SingleLine = false
	ws.focusNoteEd.SingleLine = true

	// P1-A8: Probe C# worker capabilities asynchronously on background scheduler (never blocks window init!)
	_, _ = ws.ctrl.ProbeWorkerAsync(context.Background())

	if cfg.InitialFile != "" {
		if _, err := ws.ctrl.OpenFile(cfg.InitialFile, true); err != nil {
			ws.statusMsg = "Open failed: " + err.Error()
		} else {
			ws.statusMsg = "Opened: " + filepath.Base(cfg.InitialFile)
		}
	} else if cfg.LoadSample {
		if _, err := ws.ctrl.OpenSample(BuildOfflineSampleProject(), true); err == nil {
			ws.statusMsg = "Loaded 2-page offline sample"
		}
	}
	return ws
}

func (ws *Workstation) runContext() context.Context {
	if ws.runCtx != nil {
		return ws.runCtx
	}
	return context.Background()
}

// Close shuts down active AI runs, background scheduler, and C# worker cleanly (P1-A8/M01).
func (ws *Workstation) Close() {
	ws.closeOnce.Do(func() {
		ws.win.Store(nil)
		if ws.runCancel != nil {
			ws.runCancel()
		}
		ws.cancelDialogTask()
		ws.closeFocusMode()
		ws.reviewInbox = nil
		ws.sessionManager = nil
		ws.recovery = nil
		ws.search = nil
		ws.terminology = nil
		ws.providerSettings = nil
		ws.importer = nil
		ws.handoff = nil
		if ws.canvas != nil {
			ws.canvas.close()
			ws.controls.preview = nil
		}
		if ws.ctrl != nil {
			ws.ctrl.Shutdown()
		}
		ws.resetChatLog()
		ws.dialogTask = nil
		if ws.cfg.AfterClose != nil {
			ws.cfg.AfterClose()
		}
	})
}

func (ws *Workstation) requestGracefulExit(w *app.Window) {
	ws.exitRequested = true
	ws.Close()
	if w != nil {
		w.Perform(0)
	}
	os.Exit(0)
}

func (ws *Workstation) t(k string, params ...string) string {
	return i18n.T(ws.locale, k, params...)
}

// Run executes the native Gio desktop event loop with graceful defer shutdown (P1-A8).
func (ws *Workstation) Run() {
	tStart := time.Now()
	go func() {
		defer ws.Close()

		w := new(app.Window)
		ws.win.Store(w)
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
			case app.ViewEvent:
				ws.nativeOwner = nativeDialogOwner(e)
			case app.DestroyEvent:
				ws.Close()
				os.Exit(0)
			case *app.ClosingEvent:
				if ws.providerSettings != nil && ws.providerSettings.committing {
					e.Abort()
					w.Invalidate()
					continue
				}
				if !ws.allowClose && ws.ctrl.Snapshot().State.Dirty {
					e.Abort()
					ws.cancelDialogTask()
					ws.search = nil
					ws.terminology = nil
					ws.providerSettings = nil
					ws.ctrl.CancelTransition()
					ws.showCloseDlg = true
					w.Invalidate()
				} else {
					ws.Close()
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

				if ws.cfg.E2ESmokeDir != "" {
					if frameCount == 1 {
						w.Invalidate()
					} else if frameCount >= 2 {
						report, err := ws.executeNativeE2ESmoke(firstFrameMs)
						out, _ := json.MarshalIndent(report, "", "  ")
						fmt.Println(string(out))
						ws.Close()
						if err != nil {
							fmt.Fprintf(os.Stderr, "E2E SMOKE FAILED: %v\n", err)
							os.Exit(1)
						}
						os.Exit(0)
					}
				}
			}
		}
	}()
	app.Main()
}

func (ws *Workstation) handleShortcuts(gtx layout.Context, w *app.Window) {
	if ws.hasModal() {
		// Modal editors receive text/IME input themselves. Only Escape belongs
		// to the shell while a decision is pending, including Save/Discard.
		for {
			ev, ok := gtx.Event(key.Filter{Name: key.NameEscape})
			if !ok {
				return
			}
			if k, ok := ev.(key.Event); ok && k.State == key.Press {
				ws.dismissModal()
				if w != nil {
					w.Invalidate()
				}
				return
			}
		}
	}
	if gtx.Focused(&ws.controls.editor) || gtx.Focused(&ws.boxEditor) || gtx.Focused(&ws.chatEditor) || gtx.Focused(&ws.pathEditor) || gtx.Focused(&ws.paletteEditor) ||
		gtx.Focused(&ws.scriptPathEd) || gtx.Focused(&ws.scriptBodyEd) || gtx.Focused(&ws.focusTextEd) || gtx.Focused(&ws.focusNoteEd) {
		return
	}
	for {
		ev, ok := gtx.Event(
			key.Filter{Name: "Z", Required: key.ModShortcut},
			key.Filter{Name: "Y", Required: key.ModShortcut},
			key.Filter{Name: "S", Required: key.ModShortcut},
			key.Filter{Name: "E", Required: key.ModShortcut},
			key.Filter{Name: "K", Required: key.ModShortcut},
			key.Filter{Name: "I", Required: key.ModShortcut},
			key.Filter{Name: "R", Required: key.ModShortcut | key.ModShift},
			key.Filter{Name: "H", Required: key.ModShortcut | key.ModShift},
			key.Filter{Name: "H", Required: key.ModShortcut},
			key.Filter{Name: "G", Required: key.ModShortcut | key.ModShift},
			key.Filter{Name: "P", Required: key.ModShortcut | key.ModShift},
			key.Filter{Name: "V"}, key.Filter{Name: "T"}, key.Filter{Name: "P"}, key.Filter{Name: "E"}, key.Filter{Name: "O"},
			key.Filter{Name: key.NameLeftArrow, Optional: key.ModShift}, key.Filter{Name: key.NameRightArrow, Optional: key.ModShift},
			key.Filter{Name: key.NameUpArrow, Optional: key.ModShift}, key.Filter{Name: key.NameDownArrow, Optional: key.ModShift},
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
			ws.ExecuteCommandByID("edit.undo")
		case ke.Name == "Y" && ke.Modifiers.Contain(key.ModShortcut):
			ws.ExecuteCommandByID("edit.redo")
		case ke.Name == "S" && ke.Modifiers.Contain(key.ModShortcut):
			ws.ExecuteCommandByID("file.save")
		case ke.Name == "E" && ke.Modifiers.Contain(key.ModShortcut):
			ws.ExecuteCommandByID("file.export")
		case ke.Name == "I" && ke.Modifiers.Contain(key.ModShortcut):
			ws.ExecuteCommandByID("file.import")
		case ke.Name == "R" && ke.Modifiers.Contain(key.ModShortcut|key.ModShift):
			ws.ExecuteCommandByID("file.recovery")
		case ke.Name == "H" && ke.Modifiers.Contain(key.ModShortcut|key.ModShift):
			ws.ExecuteCommandByID("file.handoff")
		case ke.Name == "H" && ke.Modifiers == key.ModShortcut:
			ws.ExecuteCommandByID("edit.search_replace")
		case ke.Name == "G" && ke.Modifiers.Contain(key.ModShortcut|key.ModShift):
			ws.ExecuteCommandByID("edit.terminology")
		case (ke.Name == "K" && ke.Modifiers.Contain(key.ModShortcut)) || (ke.Name == "P" && ke.Modifiers.Contain(key.ModShortcut|key.ModShift)):
			ws.showPalette = !ws.showPalette
		case ke.Name == "V":
			ws.ExecuteCommandByID("tool.select")
		case ke.Name == "T":
			ws.ExecuteCommandByID("tool.text")
		case ke.Name == "P":
			ws.ExecuteCommandByID("tool.paint")
		case ke.Name == "E":
			ws.ExecuteCommandByID("tool.erase")
		case ke.Name == "O":
			ws.ExecuteCommandByID("worker.ocr")
		case ke.Name == key.NameLeftArrow || ke.Name == key.NameRightArrow || ke.Name == key.NameUpArrow || ke.Name == key.NameDownArrow:
			ws.nudge(ke)
		case ke.Name == "C" && ke.Modifiers == 0:
			ws.ExecuteCommandByID("view.compare")
		case ke.Name == key.NameEscape:
			ws.canvas.cancelGesture()
			ws.controls.fitDraft = nil
		}
		if w != nil {
			w.Invalidate()
		}
		if ws.hasModal() {
			return
		}
	}
}

func (ws *Workstation) hasModal() bool {
	return ws.showCloseDlg || ws.ctrl.HasPendingTransition() || ws.importer != nil || ws.handoff != nil || ws.search != nil || ws.terminology != nil ||
		ws.providerSettings != nil || ws.reviewInbox != nil || ws.sessionManager != nil || ws.recovery != nil || ws.showPalette ||
		ws.showHealthDlg || ws.showExportDlg || ws.showScriptDlg || ws.showFocusDlg
}

func (ws *Workstation) dismissModal() {
	if ws.providerSettings != nil && ws.providerSettings.committing {
		return
	}
	ws.cancelDialogTask()
	ws.reviewInbox = nil
	ws.sessionManager = nil
	if ws.showCloseDlg || ws.ctrl.HasPendingTransition() {
		ws.showCloseDlg = false
		ws.transitionError = ""
		ws.ctrl.CancelTransition()
		return
	}
	ws.importer = nil
	ws.handoff = nil
	ws.recovery = nil
	ws.search = nil
	ws.terminology = nil
	ws.providerSettings = nil
	ws.showPalette, ws.showHealthDlg, ws.showExportDlg = false, false, false
	ws.showScriptDlg, ws.showFocusDlg = false, false
	ws.closeFocusMode()
}

func (ws *Workstation) layoutRoot(gtx layout.Context, w *app.Window) layout.Dimensions {
	ws.finishDialogTask()
	ws.drainAsyncEvents()
	snap := ws.ctrl.Snapshot()
	if m := ws.reviewInbox; m != nil && (ws.showCloseDlg || ws.ctrl.HasPendingTransition() ||
		m.state.ProjectID != snap.State.ProjectID || m.state.Generation != snap.State.Generation) {
		ws.reviewInbox = nil
	}
	ws.syncInspectorFromSelection(snap)
	if !ws.hasModal() {
		ws.routeClicks(gtx, w, snap)
		if next := ws.ctrl.DocumentState(); !snap.State.SameRevision(next) {
			snap = ws.ctrl.Snapshot()
		}
	}
	modalContext := gtx
	if ws.hasModal() {
		ws.canvas.cancelGesture()
		gtx = gtx.Disabled()
	}

	var dims layout.Dimensions
	if ws.ctrl.DocKind() == appcore.DocNone || len(snap.Project.Pages) == 0 {
		dims = ws.layoutHome(gtx)
	} else {
		paint.Fill(gtx.Ops, ws.palette.WindowBg)
		dims = layout.Flex{Axis: layout.Vertical}.Layout(gtx,
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				return ws.layoutHeader(gtx, snap)
			}),
			layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
				return layout.Flex{Axis: layout.Horizontal}.Layout(gtx,
					layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						if ws.leftCollapsed {
							return layout.Dimensions{}
						}
						gtx.Constraints.Min.X = 220
						gtx.Constraints.Max.X = 230
						return ws.layoutLeftSidebar(gtx, snap)
					}),
					layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
						return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
							layout.Rigid(func(gtx layout.Context) layout.Dimensions {
								return ws.layoutCanvasToolbar(gtx, snap)
							}),
							layout.Rigid(ws.hairlineH),
							layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
								return ws.layoutEditorCanvas(gtx, snap, w != nil)
							}),
						)
					}),
					layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						width := min(gtx.Dp(280), gtx.Constraints.Max.X/3)
						if ws.showChat {
							width = min(gtx.Dp(320), gtx.Constraints.Max.X/2)
						}
						gtx.Constraints.Min.X = width
						gtx.Constraints.Max.X = width
						return ws.layoutRightPanel(gtx, snap)
					}),
				)
			}),
			layout.Rigid(ws.hairlineH),
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				return ws.layoutStatusBar(gtx, snap)
			}),
		)
	}

	// Modals (highest priority first)
	gtx = modalContext
	if ws.showCloseDlg || ws.ctrl.HasPendingTransition() {
		ws.layoutTransitionDialog(gtx, w)
	} else if ws.importer != nil {
		ws.layoutImportDialog(gtx)
	} else if ws.handoff != nil {
		ws.layoutHandoffDialog(gtx)
	} else if ws.recovery != nil {
		ws.layoutRecoveryCenter(gtx, snap.State)
	} else if ws.terminology != nil {
		ws.layoutTerminology(gtx)
	} else if ws.search != nil {
		ws.layoutSearchDialog(gtx)
	} else if ws.providerSettings != nil {
		ws.layoutProviderDialog(gtx)
	} else if ws.reviewInbox != nil {
		ws.layoutReviewInbox(gtx, snap.State)
	} else if ws.sessionManager != nil {
		ws.layoutSessionManager(gtx)
	} else if ws.showExportDlg {
		ws.layoutExportModal(gtx)
	} else if ws.showScriptDlg {
		ws.layoutScriptModal(gtx)
	} else if ws.showFocusDlg {
		ws.layoutFocusModal(gtx)
	} else if ws.showHealthDlg {
		ws.layoutHealthModal(gtx)
	} else if ws.showPalette {
		ws.layoutCommandPalette(gtx)
	}
	return dims
}

func (ws *Workstation) routeClicks(gtx layout.Context, w *app.Window, snap document.Snapshot) {
	ws.routeChapterClicks(gtx)
	if ws.hasModal() {
		return
	}
	ws.routeHistoryClicks(gtx)
	ws.routeViewClicks(gtx, w)
	if ws.hasModal() {
		return
	}
	ws.routeLetteringClicks(gtx, snap)
	ws.routePageJobClicks(gtx, snap)
	ws.routeAgentClicks(gtx)
}
