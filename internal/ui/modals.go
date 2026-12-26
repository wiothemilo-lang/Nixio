package ui

import (
	"fmt"
	"image"
	"image/color"
	"os"
	"runtime"
	"strings"

	"gioui.org/app"
	"gioui.org/layout"
	"gioui.org/op/clip"
	"gioui.org/op/paint"
	"gioui.org/unit"
	"gioui.org/widget"
	"gioui.org/widget/material"
)

// layoutTransitionDialog renders the P0-A1 Save / Discard / Cancel guard for dirty document switches or window close.
func (ws *Workstation) layoutTransitionDialog(gtx layout.Context, w *app.Window) {
	if ws.btnCloseSave.Clicked(gtx) {
		if ws.showCloseDlg {
			if ws.actionSave("") {
				ws.allowClose = true
				ws.showCloseDlg = false
				ws.requestGracefulExit(w)
			}
		} else if ws.ctrl.PendingTransition() != nil {
			if _, err := ws.ctrl.ResolveTransition(true, ""); err != nil {
				ws.statusMsg = "Lưu thất bại: " + err.Error()
			} else {
				ws.statusMsg = "Đã lưu và chuyển phiên."
			}
		}
	}
	if ws.btnCloseDisc.Clicked(gtx) {
		if ws.showCloseDlg {
			ws.allowClose = true
			ws.showCloseDlg = false
			ws.requestGracefulExit(w)
		} else if ws.ctrl.PendingTransition() != nil {
			if _, err := ws.ctrl.ResolveTransition(false, ""); err != nil {
				ws.statusMsg = err.Error()
			} else {
				ws.statusMsg = "Đã bỏ thay đổi và chuyển phiên."
			}
		}
	}
	if ws.btnCloseCancel.Clicked(gtx) {
		ws.showCloseDlg = false
		ws.ctrl.CancelTransition()
	}

	paint.Fill(gtx.Ops, color.NRGBA{A: 150})
	layout.Center.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
		gtx.Constraints.Max.X = 440
		return layout.Stack{}.Layout(gtx,
			layout.Expanded(func(gtx layout.Context) layout.Dimensions {
				rr := clip.RRect{Rect: image.Rect(0, 0, gtx.Constraints.Min.X, gtx.Constraints.Min.Y), NE: RadiusMd, NW: RadiusMd, SE: RadiusMd, SW: RadiusMd}
				paint.FillShape(gtx.Ops, ws.palette.SurfaceBg, rr.Op(gtx.Ops))
				return layout.Dimensions{Size: gtx.Constraints.Min}
			}),
			layout.Stacked(func(gtx layout.Context) layout.Dimensions {
				return layout.UniformInset(Space16).Layout(gtx, func(gtx layout.Context) layout.Dimensions {
					return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
						layout.Rigid(material.H6(ws.theme, ws.t("dialog.close_title")).Layout),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							return layout.Inset{Top: Space8, Bottom: Space16}.Layout(gtx, material.Body2(ws.theme, ws.t("dialog.close_body")).Layout)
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
			}),
		)
	})
}

// layoutExportModal renders the D07 Actual Export Wizard with composited PNG/ZIP actions & honest PSD block notice.
func (ws *Workstation) layoutExportModal(gtx layout.Context) {
	if ws.btnExportPNG.Clicked(gtx) {
		ws.actionExportPNG("")
		ws.showExportDlg = false
	}
	if ws.btnExportZIP.Clicked(gtx) {
		ws.actionExportZIP("")
		ws.showExportDlg = false
	}
	if ws.btnExportClose.Clicked(gtx) {
		ws.showExportDlg = false
	}

	snap := ws.ctrl.Snapshot()
	plan := ws.ctrl.ExportPlan("png")
	qa := ws.ctrl.RunChapterQA()

	paint.Fill(gtx.Ops, color.NRGBA{A: 150})
	layout.Center.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
		gtx.Constraints.Max.X = 520
		return layout.Stack{}.Layout(gtx,
			layout.Expanded(func(gtx layout.Context) layout.Dimensions {
				rr := clip.RRect{Rect: image.Rect(0, 0, gtx.Constraints.Min.X, gtx.Constraints.Min.Y), NE: RadiusMd, NW: RadiusMd, SE: RadiusMd, SW: RadiusMd}
				paint.FillShape(gtx.Ops, ws.palette.SurfaceBg, rr.Op(gtx.Ops))
				return layout.Dimensions{Size: gtx.Constraints.Min}
			}),
			layout.Stacked(func(gtx layout.Context) layout.Dimensions {
				return layout.UniformInset(Space16).Layout(gtx, func(gtx layout.Context) layout.Dimensions {
					return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
						layout.Rigid(material.H6(ws.theme, ws.t("dialog.export_title")).Layout),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							info := fmt.Sprintf("Pages: %d · Preflight: %d blockers, %d warnings", len(plan), qa.Blockers, qa.Warnings)
							if len(plan) > 0 && snap.Project.CurrentPage >= 0 && snap.Project.CurrentPage < len(plan) {
								cur := plan[snap.Project.CurrentPage]
								info += fmt.Sprintf(" · Active: %s (%dx%d)", cur.Filename, cur.Width, cur.Height)
							}
							return layout.Inset{Top: Space8, Bottom: Space8}.Layout(gtx, material.Body2(ws.theme, info).Layout)
						}),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							lbl := material.Caption(ws.theme, ws.t("dialog.export_psd_blocked"))
							lbl.Color = ws.palette.Warning
							return layout.Inset{Bottom: Space12}.Layout(gtx, lbl.Layout)
						}),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							return layout.Flex{Axis: layout.Horizontal}.Layout(gtx,
								ws.gapBtnState(&ws.btnExportPNG, ws.t("menu.export_png"), true, len(plan) == 0),
								ws.gapBtnState(&ws.btnExportZIP, ws.t("menu.export_zip"), false, len(plan) == 0),
								ws.gapBtn(&ws.btnExportClose, ws.t("dialog.cancel"), false),
							)
						}),
					)
				})
			}),
		)
	})
}

// layoutCommandPalette renders the D08 Searchable Command Palette backed by the single CommandRegistry.
func (ws *Workstation) layoutCommandPalette(gtx layout.Context) {
	if ws.btnClosePal.Clicked(gtx) {
		ws.showPalette = false
	}
	matches := ws.FilterCommands(ws.paletteEditor.Text())
	for len(ws.paletteClicks) < len(matches) {
		ws.paletteClicks = append(ws.paletteClicks, widget.Clickable{})
	}

	paint.Fill(gtx.Ops, color.NRGBA{A: 150})
	layout.Center.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
		gtx.Constraints.Max.X = 520
		gtx.Constraints.Max.Y = 420
		return layout.Stack{}.Layout(gtx,
			layout.Expanded(func(gtx layout.Context) layout.Dimensions {
				rr := clip.RRect{Rect: image.Rect(0, 0, gtx.Constraints.Min.X, gtx.Constraints.Min.Y), NE: RadiusMd, NW: RadiusMd, SE: RadiusMd, SW: RadiusMd}
				paint.FillShape(gtx.Ops, ws.palette.SurfaceBg, rr.Op(gtx.Ops))
				return layout.Dimensions{Size: gtx.Constraints.Min}
			}),
			layout.Stacked(func(gtx layout.Context) layout.Dimensions {
				return layout.UniformInset(Space16).Layout(gtx, func(gtx layout.Context) layout.Dimensions {
					return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							return layout.Flex{Axis: layout.Horizontal, Spacing: layout.SpaceBetween, Alignment: layout.Middle}.Layout(gtx,
								layout.Rigid(material.H6(ws.theme, ws.t("menu.palette")+" (Ctrl+K)").Layout),
								layout.Rigid(func(gtx layout.Context) layout.Dimensions {
									return ws.smallBtn(gtx, &ws.btnClosePal, ws.t("dialog.cancel"), false)
								}),
							)
						}),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							return layout.Inset{Top: Space8, Bottom: Space8}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
								return widget.Border{Color: ws.palette.Border, CornerRadius: unit.Dp(RadiusSm), Width: unit.Dp(1)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
									return layout.UniformInset(Space8).Layout(gtx, material.Editor(ws.theme, &ws.paletteEditor, ws.t("dialog.palette_hint")).Layout)
								})
							})
						}),
						layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
							return material.List(ws.theme, &ws.paletteList).Layout(gtx, len(matches), func(gtx layout.Context, i int) layout.Dimensions {
								cmd := matches[i]
								enabled, reason := cmd.Enabled(ws)
								if ws.paletteClicks[i].Clicked(gtx) {
									if enabled {
										ws.showPalette = false
										cmd.Run(ws)
									} else {
										ws.statusMsg = reason
									}
								}
								label := ws.t(cmd.LabelKey)
								if cmd.Shortcut != "" {
									label += "  [" + cmd.Shortcut + "]"
								}
								if !enabled && reason != "" {
									label += " — " + reason
								}
								return layout.Inset{Bottom: Space4}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
									return ws.uiButton(gtx, &ws.paletteClicks[i], label, false, !enabled)
								})
							})
						}),
					)
				})
			}),
		)
	})
}

// layoutHealthModal renders D11 Project Health & Resource Monitor honestly distinguishing Go heap vs process RSS.
func (ws *Workstation) layoutHealthModal(gtx layout.Context) {
	if ws.btnHealthClose.Clicked(gtx) {
		ws.showHealthDlg = false
	}
	if ws.btnClearCache.Clicked(gtx) {
		ws.canvas.Cache.Clear()
		ws.statusMsg = "Đã dọn bộ đệm ảnh giải mã (không ảnh hưởng dữ liệu dự án)."
	}
	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)
	heapMiB := float64(ms.HeapAlloc) / (1024 * 1024)
	rssMiB := readProcessRssMiB()
	snap := ws.ctrl.Snapshot()
	wSt := ws.ctrl.WorkerStatus()
	activeTools, allTools := ws.ctrl.ToolCounts()

	paint.Fill(gtx.Ops, color.NRGBA{A: 150})
	layout.Center.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
		gtx.Constraints.Max.X = 500
		return layout.Stack{}.Layout(gtx,
			layout.Expanded(func(gtx layout.Context) layout.Dimensions {
				rr := clip.RRect{Rect: image.Rect(0, 0, gtx.Constraints.Min.X, gtx.Constraints.Min.Y), NE: RadiusMd, NW: RadiusMd, SE: RadiusMd, SW: RadiusMd}
				paint.FillShape(gtx.Ops, ws.palette.SurfaceBg, rr.Op(gtx.Ops))
				return layout.Dimensions{Size: gtx.Constraints.Min}
			}),
			layout.Stacked(func(gtx layout.Context) layout.Dimensions {
				return layout.UniformInset(Space16).Layout(gtx, func(gtx layout.Context) layout.Dimensions {
					body := fmt.Sprintf(
						"Document: %s (Gen %d, Rev %d, Dirty=%v)\nRecovery: %s (Rev %d)\nGo Heap: %.1f MiB · Process RSS (Go only): %.1f MiB\nC# KTR1 Worker: ready=%v (%d ops, %d OCR langs)\nAI Active Tools: %d/%d · Vault: %s",
						ws.ctrl.DocKind(), snap.State.Generation, snap.State.Revision, snap.State.Dirty,
						snap.State.RecoveryStatus, snap.State.RecoveredRevision,
						heapMiB, rssMiB,
						wSt.Ready, len(wSt.Operations), len(wSt.Languages),
						activeTools, allTools, ws.ctrl.CredentialStorageMode(),
					)
					return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
						layout.Rigid(material.H6(ws.theme, ws.t("menu.health")).Layout),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							return layout.Inset{Top: Space8, Bottom: Space16}.Layout(gtx, material.Body2(ws.theme, body).Layout)
						}),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							return layout.Flex{Axis: layout.Horizontal}.Layout(gtx,
								ws.gapBtn(&ws.btnClearCache, "Clear Image Cache", false),
								ws.gapBtn(&ws.btnHealthClose, ws.t("dialog.cancel"), true),
							)
						}),
					)
				})
			}),
		)
	})
}

func readProcessRssMiB() float64 {
	stat, err := os.ReadFile("/proc/self/status")
	if err != nil {
		return 0
	}
	for _, line := range strings.Split(string(stat), "\n") {
		if value, ok := strings.CutPrefix(line, "VmRSS:"); ok {
			var kib float64
			fmt.Sscan(value, &kib)
			return kib / 1024
		}
	}
	return 0
}
