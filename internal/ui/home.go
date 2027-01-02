package ui

import (
	"fmt"
	"image"
	"path/filepath"
	"strings"

	"gioui.org/layout"
	"gioui.org/op/clip"
	"gioui.org/op/paint"
	"gioui.org/unit"
	"gioui.org/widget"
	"gioui.org/widget/material"
)

// layoutHome renders the calm, beginner-first C01 Home screen when no document is open.
// Zero cluttered 16-button bars, zero empty inspectors, zero AI chat noise on first run.
func (ws *Workstation) layoutHome(gtx layout.Context) layout.Dimensions {
	paint.Fill(gtx.Ops, ws.palette.WindowBg)

	return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
		// Minimal top brand bar: logo + Theme + Locale + Commands
		layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			return layout.Stack{}.Layout(gtx,
				layout.Expanded(func(gtx layout.Context) layout.Dimensions {
					paint.FillShape(gtx.Ops, ws.palette.SurfaceBg, clip.Rect{Max: gtx.Constraints.Min}.Op())
					return layout.Dimensions{Size: gtx.Constraints.Min}
				}),
				layout.Stacked(func(gtx layout.Context) layout.Dimensions {
					themeLbl := ws.t("menu.theme_light")
					if ws.palette.Name == "light" {
						themeLbl = ws.t("menu.theme_dark")
					}
					return layout.Inset{Top: Space8, Bottom: Space8, Left: Space16, Right: Space16}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
						gtx.Constraints.Min.X = gtx.Constraints.Max.X
						return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle, Spacing: layout.SpaceBetween}.Layout(gtx,
							layout.Rigid(func(gtx layout.Context) layout.Dimensions {
								lbl := material.H6(ws.theme, "NIXIO")
								lbl.Color = ws.palette.Accent
								return lbl.Layout(gtx)
							}),
							layout.Rigid(func(gtx layout.Context) layout.Dimensions {
								return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
									ws.gapBtn(&ws.btnTheme, themeLbl, false),
									ws.gapBtn(&ws.btnLocale, strings.ToUpper(string(ws.locale)), false),
									ws.gapBtn(&ws.btnPalette, ws.t("menu.palette"), false),
								)
							}),
						)
					})
				}),
			)
		}),
		layout.Rigid(ws.hairlineH),
		// Centered hero & 3 clear primary paths + Recent/Recovery Hub
		layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
			return layout.Center.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
				maxW := gtx.Dp(760)
				if gtx.Constraints.Max.X < maxW {
					maxW = gtx.Constraints.Max.X - gtx.Dp(24)
				}
				gtx.Constraints.Max.X = maxW
				return layout.UniformInset(Space24).Layout(gtx, func(gtx layout.Context) layout.Dimensions {
					return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
						layout.Rigid(material.H5(ws.theme, ws.t("home.title")).Layout),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							return layout.Inset{Top: Space8, Bottom: Space16}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
								lbl := material.Body2(ws.theme, ws.t("home.subtitle"))
								lbl.Color = ws.palette.TextMuted
								return lbl.Layout(gtx)
							})
						}),
						// Primary 3 actions
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
								ws.gapBtn(&ws.btnSample, ws.t("menu.sample"), true),
								ws.gapBtn(&ws.btnHomeImport, ws.t("menu.new_chapter"), false),
								ws.gapBtn(&ws.btnHomeOpen, ws.t("menu.open"), false),
							)
						}),
						// Optional direct path input for importing folder/ZIP or opening .khungthoai cleanly
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							return layout.Inset{Top: Space12, Bottom: Space16}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
								return widget.Border{Color: ws.palette.Border, CornerRadius: unit.Dp(RadiusSm), Width: unit.Dp(1)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
									return layout.UniformInset(Space8).Layout(gtx, material.Editor(ws.theme, &ws.pathEditor, ws.t("home.open_path_hint")).Layout)
								})
							})
						}),
						// Recent & Recovery Hub (D02)
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							return layout.Stack{}.Layout(gtx,
								layout.Expanded(func(gtx layout.Context) layout.Dimensions {
									rr := clip.RRect{Rect: image.Rect(0, 0, gtx.Constraints.Min.X, gtx.Constraints.Min.Y), NE: RadiusMd, NW: RadiusMd, SE: RadiusMd, SW: RadiusMd}
									paint.FillShape(gtx.Ops, ws.palette.CardBg, rr.Op(gtx.Ops))
									return layout.Dimensions{Size: gtx.Constraints.Min}
								}),
								layout.Stacked(func(gtx layout.Context) layout.Dimensions {
									return layout.UniformInset(Space16).Layout(gtx, func(gtx layout.Context) layout.Dimensions {
										recent := ws.ctrl.RecentPaths()
										return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
											layout.Rigid(func(gtx layout.Context) layout.Dimensions {
												return layout.Inset{Bottom: Space8}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
													return layout.Flex{Alignment: layout.Middle}.Layout(gtx,
														layout.Flexed(1, material.Body1(ws.theme, ws.t("home.recent")).Layout),
														ws.gapBtn(&ws.btnRecovery, ws.t("recovery.title"), false),
													)
												})
											}),
											layout.Rigid(func(gtx layout.Context) layout.Dimensions {
												if len(recent) == 0 {
													lbl := material.Body2(ws.theme, ws.t("home.no_recent"))
													lbl.Color = ws.palette.TextMuted
													return lbl.Layout(gtx)
												}
												for len(ws.recentClicks) < len(recent) {
													ws.recentClicks = append(ws.recentClicks, widget.Clickable{})
												}
												children := make([]layout.FlexChild, 0, len(recent))
												for i, p := range recent {
													idx, path := i, p
													if ws.recentClicks[idx].Clicked(gtx) {
														ws.actionOpenFile(path)
													}
													pinMark := ""
													if ws.ctrl.IsPinned(path) {
														pinMark = "★ "
													}
													lbl := fmt.Sprintf("%s%s", pinMark, filepath.Base(path))
													children = append(children, layout.Rigid(func(gtx layout.Context) layout.Dimensions {
														return layout.Inset{Bottom: Space4}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
															return ws.smallBtn(gtx, &ws.recentClicks[idx], lbl, false)
														})
													}))
												}
												return layout.Flex{Axis: layout.Vertical}.Layout(gtx, children...)
											}),
										)
									})
								}),
							)
						}),
					)
				})
			})
		}),
		layout.Rigid(ws.hairlineH),
		// Compact status footer on Home
		layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			return ws.layoutStatusBar(gtx, ws.ctrl.Snapshot())
		}),
	)
}
