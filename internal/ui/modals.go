package ui

import (
	"fmt"
	"image"
	"image/color"

	"gioui.org/app"
	"gioui.org/layout"
	"gioui.org/op/clip"
	"gioui.org/op/paint"
	"gioui.org/unit"
	"gioui.org/widget"
	"gioui.org/widget/material"

	"github.com/wiothemilo-lang/Nixio/internal/appcore"
)

// layoutTransitionDialog renders the P0-A1 Save / Discard / Cancel guard for dirty document switches or window close.
func (ws *Workstation) layoutTransitionDialog(gtx layout.Context, w *app.Window) {
	save, discard := ws.btnCloseSave.Clicked(gtx), ws.btnCloseDisc.Clicked(gtx)
	if ws.btnCloseCancel.Clicked(gtx) {
		ws.dismissModal()
		return
	}
	if (save || discard) && ws.dialogTask == nil {
		if ws.showCloseDlg {
			if discard || ws.actionSave("") {
				ws.allowClose = true
				ws.showCloseDlg = false
				ws.requestGracefulExit(w)
			} else {
				ws.transitionError = ws.statusMsg
			}
		} else if load, err := ws.ctrl.ConfirmChapter(save, ws.defaultSavePath()); err != nil {
			ws.transitionError = ws.chapterError(err)
		} else {
			ws.loadChapter(load)
		}
	}
	busy := ws.dialogTask != nil
	ws.modal(gtx, ws.t("dialog.close_title"), 510, 250, func(gtx layout.Context) layout.Dimensions {
		body := ws.t("dialog.close_body")
		if ws.ctrl.DocKind() != appcore.DocFile {
			body += "\n" + ws.t("chapter.save_hint")
		}
		if busy {
			body = ws.t("chapter.busy")
		}
		if ws.transitionError != "" {
			body += "\n" + ws.transitionError
		}
		return ws.dialogNote(gtx, body, ws.transitionError != "")
	}, func(gtx layout.Context) layout.Dimensions {
		return layout.Flex{Alignment: layout.Middle, Spacing: layout.SpaceBetween}.Layout(gtx,
			ws.gapBtnState(&ws.btnCloseSave, ws.t("dialog.save_close"), true, busy),
			ws.gapBtnState(&ws.btnCloseDisc, ws.t("dialog.discard_close"), false, busy),
			ws.gapBtn(&ws.btnCloseCancel, ws.t("dialog.cancel"), false),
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

// Keep the title and actions visible. Each body owns its scrolling state.
func (ws *Workstation) modal(gtx layout.Context, title string, width, height unit.Dp, body, actions layout.Widget) {
	paint.Fill(gtx.Ops, color.NRGBA{A: 150})
	layout.Center.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
		border := gtx.Dp(Space16 * 2)
		size := image.Pt(min(gtx.Dp(width), max(0, gtx.Constraints.Max.X-border)), min(gtx.Dp(height), max(0, gtx.Constraints.Max.Y-border)))
		gtx.Constraints = layout.Exact(size)
		r := clip.UniformRRect(image.Rectangle{Max: size}, gtx.Dp(RadiusMd))
		defer r.Push(gtx.Ops).Pop()
		paint.Fill(gtx.Ops, ws.palette.SurfaceBg)
		return layout.UniformInset(Space16).Layout(gtx, func(gtx layout.Context) layout.Dimensions {
			return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return layout.Inset{Bottom: Space12}.Layout(gtx, material.H6(ws.theme, title).Layout)
				}),
				layout.Rigid(ws.hairlineH),
				layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
					return layout.Inset{Top: Space8, Bottom: Space8}.Layout(gtx, body)
				}),
				layout.Rigid(ws.hairlineH),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions { return layout.Inset{Top: Space12}.Layout(gtx, actions) }),
			)
		})
	})
}
