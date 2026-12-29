package ui

import (
	"fmt"
	"path/filepath"
	"strings"

	"gioui.org/layout"
	"gioui.org/op/clip"
	"gioui.org/op/paint"
	"gioui.org/unit"
	"gioui.org/widget/material"

	"github.com/wiothemilo-lang/Nixio/internal/appcore"
	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

// layoutHeader renders a clean, single-row C02 workspace header (no 16-button clutter)
// plus the subtle, non-locking C03 Guided Flow bar below it.
func (ws *Workstation) layoutHeader(gtx layout.Context, snap document.Snapshot) layout.Dimensions {
	return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
		// Row 1: Primary compact header bar
		layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			return layout.Stack{}.Layout(gtx,
				layout.Expanded(func(gtx layout.Context) layout.Dimensions {
					paint.FillShape(gtx.Ops, ws.palette.SurfaceBg, clip.Rect{Max: gtx.Constraints.Min}.Op())
					return layout.Dimensions{Size: gtx.Constraints.Min}
				}),
				layout.Stacked(func(gtx layout.Context) layout.Dimensions {
					return layout.Inset{Top: Space8, Bottom: Space8, Left: Space12, Right: Space12}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
						title := ws.t("status.sample_practice")
						if p := ws.ctrl.ActivePath(); p != "" {
							title = filepath.Base(p)
						} else if ws.ctrl.DocKind() == appcore.DocNewUnsaved {
							title = ws.t("menu.new_chapter")
						}

						statusLabel := ws.t("status.saved")
						statusBg := ws.palette.Success
						if ws.ctrl.DocKind() == appcore.DocSamplePractice {
							statusLabel = ws.t("status.sample_practice")
							statusBg = ws.palette.Warning
						} else if snap.State.Dirty || ws.ctrl.DocKind() == appcore.DocNewUnsaved {
							statusLabel = ws.t("status.dirty")
							statusBg = ws.palette.Warning
						}

						modeLbl := ws.t("menu.mode_beginner")
						if ws.proMode {
							modeLbl = ws.t("menu.mode_pro")
						}
						themeLbl := ws.t("menu.theme_light")
						if ws.palette.Name == "light" {
							themeLbl = ws.t("menu.theme_dark")
						}

						narrow := gtx.Constraints.Max.X < gtx.Dp(1120)
						gtx.Constraints.Min.X = gtx.Constraints.Max.X
						return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle, Spacing: layout.SpaceBetween}.Layout(gtx,
							// Left: Brand + Home + Doc Title (when wide) + Save badge
							layout.Rigid(func(gtx layout.Context) layout.Dimensions {
								left := []layout.FlexChild{ws.gapBtn(&ws.btnHome, "NIXIO", false)}
								if !narrow && title != statusLabel {
									left = append(left, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
										return layout.Inset{Left: Space4, Right: Space8}.Layout(gtx, material.Body2(ws.theme, title).Layout)
									}))
								}
								left = append(left, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
									return ws.pillBadge(gtx, statusLabel, statusBg, ws.palette.AccentText)
								}))
								return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx, left...)
							}),
							// Middle: Undo / Redo / Save / Command Palette search
							layout.Rigid(func(gtx layout.Context) layout.Dimensions {
								return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
									ws.gapBtnState(&ws.btnUndo, ws.t("menu.undo"), false, !snap.CanUndo),
									ws.gapBtnState(&ws.btnRedo, ws.t("menu.redo"), false, !snap.CanRedo),
									ws.gapBtn(&ws.btnSave, ws.t("menu.save"), false),
									ws.gapBtn(&ws.btnPalette, ws.t("menu.palette"), ws.showPalette),
								)
							}),
							// Right: Beginner/Pro + AI Toggle + Theme/Locale (wide) + Primary Export CTA (always visible!)
							layout.Rigid(func(gtx layout.Context) layout.Dimensions {
								right := []layout.FlexChild{}
								if !narrow {
									right = append(right,
										ws.gapBtn(&ws.btnModeToggle, modeLbl, ws.proMode),
										ws.gapBtn(&ws.btnChatToggle, ws.t("menu.chat"), ws.showChat),
										ws.gapBtn(&ws.btnTheme, themeLbl, false),
										ws.gapBtn(&ws.btnLocale, strings.ToUpper(string(ws.locale)), false),
									)
								}
								right = append(right, ws.gapBtn(&ws.btnExportOpen, ws.t("menu.export"), true))
								return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx, right...)
							}),
						)
					})
				}),
			)
		}),
		layout.Rigid(ws.hairlineH),
		// Row 2: C03 Non-locking 5-step Guided Flow bar (with 1-line contextual hint in Beginner mode)
		layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			return layout.Stack{}.Layout(gtx,
				layout.Expanded(func(gtx layout.Context) layout.Dimensions {
					paint.FillShape(gtx.Ops, ws.palette.PanelBg, clip.Rect{Max: gtx.Constraints.Min}.Op())
					return layout.Dimensions{Size: gtx.Constraints.Min}
				}),
				layout.Stacked(func(gtx layout.Context) layout.Dimensions {
					stepKeys := []string{"flow.step_import", "flow.step_ocr", "flow.step_letter", "flow.step_qa", "flow.step_export"}
					hintKeys := []string{"flow.hint_import", "flow.hint_ocr", "flow.hint_letter", "flow.hint_qa", "flow.hint_export"}
					return layout.Inset{Top: Space4, Bottom: Space4, Left: Space12, Right: Space12}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
						gtx.Constraints.Min.X = gtx.Constraints.Max.X
						return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle, Spacing: layout.SpaceBetween}.Layout(gtx,
							layout.Rigid(func(gtx layout.Context) layout.Dimensions {
								children := make([]layout.FlexChild, 0, len(stepKeys))
								for i, k := range stepKeys {
									idx := i
									children = append(children, ws.gapBtn(&ws.btnFlowSteps[idx], ws.t(k), ws.flowStep == idx))
								}
								return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx, children...)
							}),
							layout.Rigid(func(gtx layout.Context) layout.Dimensions {
								if ws.proMode || gtx.Constraints.Max.X < gtx.Dp(1100) {
									return layout.Dimensions{}
								}
								hint := ws.t(hintKeys[ws.flowStep])
								lbl := material.Caption(ws.theme, hint)
								lbl.Color = ws.palette.TextMuted
								return lbl.Layout(gtx)
							}),
						)
					})
				}),
			)
		}),
		layout.Rigid(ws.hairlineH),
	)
}

// layoutCanvasToolbar renders the slim contextual tool strip above the manga canvas (C02).
func (ws *Workstation) layoutCanvasToolbar(gtx layout.Context, snap document.Snapshot) layout.Dimensions {
	workerReady := ws.ctrl.WorkerStatus().Ready
	return layout.Stack{}.Layout(gtx,
		layout.Expanded(func(gtx layout.Context) layout.Dimensions {
			paint.FillShape(gtx.Ops, ws.palette.SurfaceBg, clip.Rect{Max: gtx.Constraints.Min}.Op())
			return layout.Dimensions{Size: gtx.Constraints.Min}
		}),
		layout.Stacked(func(gtx layout.Context) layout.Dimensions {
			return layout.Inset{Top: Space4, Bottom: Space4, Left: Space8, Right: Space8}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
				compact := gtx.Constraints.Max.X < gtx.Dp(660)
				gtx.Constraints.Min.X = gtx.Constraints.Max.X
				tools := []layout.FlexChild{
					ws.gapBtn(&ws.btnToggleLeft, ws.t("tab.pages"), !ws.leftCollapsed),
					ws.gapBtn(&ws.btnAddBox, ws.t("inspector.add_box"), false),
				}
				if !compact {
					tools = append(tools,
						ws.gapBtnState(&ws.btnRedraw, ws.t("menu.redraw"), ws.ctrl.CurrentRedrawPreview() != nil, !workerReady),
						ws.gapBtnState(&ws.btnOCR, ws.t("menu.ocr"), len(ws.ctrl.OCRInbox()) > 0, !workerReady),
						ws.gapBtn(&ws.btnCompare, ws.t("menu.compare"), ws.canvas.CompareOriginal),
						ws.gapBtn(&ws.btnQA, ws.t("menu.qa"), ws.leftTab == 2 && !ws.leftCollapsed),
					)
				}
				return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle, Spacing: layout.SpaceBetween}.Layout(gtx,
					layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx, tools...)
					}),
					layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
							ws.gapBtn(&ws.btnZoomOut, "−", false),
							ws.gapBtn(&ws.btnZoomFit, fmt.Sprintf("%d%%", int(ws.canvas.Zoom*100)), false),
							ws.gapBtn(&ws.btnZoomIn, "+", false),
						)
					}),
				)
			})
		}),
	)
}

func (ws *Workstation) layoutStatusBar(gtx layout.Context, snap document.Snapshot) layout.Dimensions {
	return layout.Stack{}.Layout(gtx,
		layout.Expanded(func(gtx layout.Context) layout.Dimensions {
			paint.FillShape(gtx.Ops, ws.palette.SurfaceBg, clip.Rect{Max: gtx.Constraints.Min}.Op())
			return layout.Dimensions{Size: gtx.Constraints.Min}
		}),
		layout.Stacked(func(gtx layout.Context) layout.Dimensions {
			wSt := ws.ctrl.WorkerStatus()
			wStr := ws.t("status.worker_missing")
			if !wSt.Probed {
				wStr = ws.t("status.worker_probing")
			} else if wSt.Ready {
				wStr = ws.t("status.worker_ready")
			}
			line := fmt.Sprintf("%s: %d/%d · Rev %d · %s",
				ws.t("tab.pages"), len(snap.Project.Pages), domain.ProjectPageLimit, snap.State.Revision, wStr)
			if n := ws.ctrl.HistoryUsage().Trims; n > 0 {
				line += " · " + fmt.Sprintf(ws.t("memory.trimmed"), n)
			}
			if ws.ctrl.DocKind() != appcore.DocNone && snap.State.RecoveryStatus != "idle" {
				line += " · " + fmt.Sprintf(ws.t("memory.recovery"), ws.t("recovery."+snap.State.RecoveryStatus), snap.State.RecoveredRevision)
			}
			if ws.ctrl.CatalogWarning() {
				line += " · " + ws.t("memory.catalog_warning")
			}
			if ws.statusMsg != "" {
				line += " · " + ws.statusMsg
			}
			return layout.Inset{Top: Space4, Bottom: Space4, Left: Space12, Right: Space12}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
				return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle, Spacing: layout.SpaceBetween}.Layout(gtx,
					layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
						lbl := material.Caption(ws.theme, line)
						lbl.Color = ws.palette.TextMuted
						return lbl.Layout(gtx)
					}),
					layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						btn := material.Button(ws.theme, &ws.btnHealth, ws.t("menu.health"))
						btn.TextSize = unit.Sp(11)
						btn.Inset = layout.Inset{Top: unit.Dp(2), Bottom: unit.Dp(2), Left: unit.Dp(6), Right: unit.Dp(6)}
						btn.Background = ws.palette.ButtonBg
						btn.Color = ws.palette.TextMuted
						return btn.Layout(gtx)
					}),
				)
			})
		}),
	)
}
