package ui

import (
	"fmt"

	"gioui.org/layout"
	"gioui.org/op/clip"
	"gioui.org/op/paint"
	"gioui.org/unit"
	"gioui.org/widget"
	"gioui.org/widget/material"

	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/render"
)

// layoutRightPanel renders the contextual Inspector (default), plus active OCR Inbox (D04),
// Clean Page Studio (D06), and collapsible AI Dock (D12/D13 — OFF by default on first run).
func (ws *Workstation) layoutRightPanel(gtx layout.Context, snap document.Snapshot) layout.Dimensions {
	paint.FillShape(gtx.Ops, ws.palette.PanelBg, clip.Rect{Max: gtx.Constraints.Max}.Op())
	pg := ws.currentPage(snap)
	locked := pg != nil && domain.IsLayerKindLocked(pg, domain.LayerText)

	return layout.UniformInset(Space12).Layout(gtx, func(gtx layout.Context) layout.Dimensions {
		return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
			layout.Rigid(ws.layoutTools),
			// 1. Contextual Box Inspector
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				return layout.Flex{Axis: layout.Horizontal, Spacing: layout.SpaceBetween, Alignment: layout.Middle}.Layout(gtx,
					layout.Rigid(material.Body1(ws.theme, ws.t("panel.inspector")).Layout),
					ws.gapBtnState(&ws.btnAddBoxRight, ws.t("inspector.add_box"), true, pg == nil || locked),
				)
			}),
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				if locked {
					return layout.Inset{Top: Space8, Bottom: Space8}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
						lbl := material.Caption(ws.theme, ws.t("inspector.locked_notice"))
						lbl.Color = ws.palette.Warning
						return lbl.Layout(gtx)
					})
				}
				return layout.Dimensions{}
			}),
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				prev, rows := ws.ctrl.CurrentRedrawPreview(), ws.ctrl.OCRInbox()
				if (prev != nil && prev.PageIndex == snap.Project.CurrentPage) || (len(rows) > 0 && rows[0].PageIndex == snap.Project.CurrentPage) || ws.showChat {
					return layout.Dimensions{}
				}
				if pg == nil || ws.canvas.SelectedBoxIdx < 0 || ws.canvas.SelectedBoxIdx >= len(pg.Boxes) {
					return layout.Inset{Top: Space8, Bottom: Space12}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
						lbl := material.Body2(ws.theme, ws.t("inspector.no_selection"))
						lbl.Color = ws.palette.TextMuted
						return lbl.Layout(gtx)
					})
				}
				bx := pg.Boxes[ws.canvas.SelectedBoxIdx]
				shape := bx.FillShape
				if shape == "" {
					shape = "rect"
				}
				hasPreset := len(snap.Project.Presets) > 0
				return layout.Inset{Top: Space8, Bottom: Space12}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
					return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							return widget.Border{Color: ws.palette.Border, CornerRadius: unit.Dp(RadiusSm), Width: unit.Dp(1)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
								gtx.Constraints.Min.Y = 64
								gtx.Constraints.Max.Y = 96
								return layout.UniformInset(Space8).Layout(gtx, material.Editor(ws.theme, &ws.boxEditor, ws.t("inspector.text")).Layout)
							})
						}),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							return layout.Inset{Top: Space8}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
								return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
									ws.gapBtnState(&ws.btnFontDown, "A−", false, locked),
									layout.Rigid(func(gtx layout.Context) layout.Dimensions {
										return layout.Inset{Left: Space4, Right: Space8}.Layout(gtx, material.Body2(ws.theme, fmt.Sprintf("%.0fpx", bx.Size)).Layout)
									}),
									ws.gapBtnState(&ws.btnFontUp, "A+", false, locked),
									ws.gapBtnState(&ws.btnCycleShape, shape, false, locked),
								)
							})
						}),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							return layout.Inset{Top: Space8}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
								return layout.Flex{Axis: layout.Horizontal}.Layout(gtx,
									ws.gapBtnState(&ws.btnApplyBox, ws.t("inspector.apply"), true, locked),
									ws.gapBtnState(&ws.btnDeleteBox, ws.t("inspector.delete_box"), false, locked),
								)
							})
						}),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							if !ws.proMode {
								return layout.Dimensions{}
							}
							return ws.layoutTypeOptions(gtx, snap, bx, locked)
						}),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions { return ws.layoutFit(gtx, snap, bx, locked) }),
						// D14 Reusable Style Card quick controls
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							return layout.Inset{Top: Space8}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
								return layout.Flex{Axis: layout.Horizontal}.Layout(gtx,
									ws.gapBtn(&ws.btnSaveStyle, ws.t("inspector.style_save"), false),
									ws.gapBtnState(&ws.btnApplyStyle, ws.t("inspector.style_apply"), false, locked || !hasPreset),
								)
							})
						}),
					)
				})
			}),

			// 2. D04 OCR Review Inbox (only shown when real OCR lines are staged)
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				inbox := ws.ctrl.OCRInbox()
				if len(inbox) == 0 || inbox[0].PageIndex != snap.Project.CurrentPage {
					return layout.Dimensions{}
				}
				return layout.Inset{Bottom: Space12}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
					return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
						layout.Rigid(ws.hairlineH),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							return layout.Inset{Top: Space8, Bottom: Space4}.Layout(gtx,
								material.Body1(ws.theme, fmt.Sprintf("%s (%d)", ws.t("panel.ocr_inbox"), len(inbox))).Layout,
							)
						}),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							return ws.layoutOCRRow(gtx, inbox)
						}),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							return layout.Inset{Top: Space8}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
								return layout.Flex{Axis: layout.Horizontal}.Layout(gtx,
									ws.gapBtnState(&ws.btnOCRAccept, ws.t("ocr.accept"), true, locked),
									ws.gapBtn(&ws.btnOCRClear, ws.t("ocr.clear"), false),
								)
							})
						}),
					)
				})
			}),

			// 3. D06 Clean Page Studio (only shown when real KTR1 redraw preview is active)
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				prev := ws.ctrl.CurrentRedrawPreview()
				if prev == nil || prev.PageIndex != snap.Project.CurrentPage {
					return layout.Dimensions{}
				}
				return layout.Inset{Bottom: Space12}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
					return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
						layout.Rigid(ws.hairlineH),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							return layout.Inset{Top: Space8, Bottom: Space4}.Layout(gtx,
								material.Body1(ws.theme, ws.t("panel.redraw_studio")).Layout,
							)
						}),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							lbl := material.Caption(ws.theme, fmt.Sprintf("KTR1 %s · %d px changed (%dx%d)", prev.Operation, prev.ChangedPx, prev.Width, prev.Height))
							lbl.Color = ws.palette.TextMuted
							return lbl.Layout(gtx)
						}),
						layout.Rigid(material.Caption(ws.theme, ws.t("work.compare")).Layout),
						layout.Rigid(material.Slider(ws.theme, &ws.controls.split).Layout),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							return layout.Inset{Top: Space8}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
								return layout.Flex{Axis: layout.Horizontal}.Layout(gtx,
									ws.gapBtn(&ws.btnRedrawApply, ws.t("redraw.apply"), true),
									ws.gapBtn(&ws.btnRedrawCancel, ws.t("redraw.cancel"), false),
								)
							})
						}),
					)
				})
			}),

			// 4. D12/D13 & Harness v4 Collapsible AI Assistant / Multi-Agent Dock (CLOSED by default on first run!)
			layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
				return ws.layoutAgentDock(gtx, snap)
			}),
		)
	})
}

func (ws *Workstation) layoutTypeOptions(gtx layout.Context, snap document.Snapshot, b domain.Box, locked bool) layout.Dimensions {
	buttons := &ws.controls.style
	s := b.Style
	lh := domain.DefaultLineHeight
	if s.LineHeight != nil {
		lh = *s.LineHeight
	}
	labels := []string{"B", "AA", ws.t("tool.vertical"), s.Align, fmt.Sprintf("↕ %.1f", lh), fmt.Sprintf("%s %.0f", ws.t("tool.stroke"), s.StrokeWidth), s.Color}
	active := []bool{s.Bold, s.Uppercase, s.Vertical, false, false, s.StrokeWidth > 0, false}
	var opts []layout.FlexChild
	for i, label := range labels {
		if buttons[i].Clicked(gtx) && !locked {
			switch i {
			case 0:
				s.Bold = !s.Bold
			case 1:
				s.Uppercase = !s.Uppercase
			case 2:
				s.Vertical = !s.Vertical
			case 3:
				s.Align = cycle([]string{"left", "center", "right"}, s.Align)
			case 4:
				next := cycle([]float64{1, 1.2, 1.5, 1.8, 2}, lh)
				s.LineHeight = &next
			case 5:
				s.StrokeWidth = cycle([]float64{0, 1, 2, 4}, s.StrokeWidth)
			case 6:
				s.Color = cycle([]string{"#171717", "#ffffff", "#a12332", "#15479e"}, s.Color)
			}
			_, _, err := ws.ctrl.Engine.ApplyAt(snap.State, document.ApplyStyleSubsetCommand{PageIndex: snap.Project.CurrentPage, BoxID: document.BoxKey(b), Style: s})
			if err != nil {
				ws.statusMsg = err.Error()
			}
		}
		opts = append(opts, ws.gapBtnState(&buttons[i], label, active[i], locked || ((i == 3 || i == 4) && s.Vertical)))
	}
	row := func(options []layout.FlexChild) layout.FlexChild {
		return layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			return layout.Inset{Top: Space4}.Layout(gtx, func(gtx layout.Context) layout.Dimensions { return layout.Flex{}.Layout(gtx, options...) })
		})
	}
	return layout.Flex{Axis: layout.Vertical}.Layout(gtx, row(opts[:3]), row(opts[3:5]), row(opts[5:]))
}

type sizeDraft struct {
	base document.SaveState
	page int
	id   string
	size int
}

func (ws *Workstation) layoutFit(gtx layout.Context, s document.Snapshot, b domain.Box, locked bool) layout.Dimensions {
	t := &ws.controls
	if t.fitCancel.Clicked(gtx) {
		t.fitDraft = nil
	}
	if d := t.fitDraft; d != nil && (d.base != s.State || d.page != s.Project.CurrentPage || d.id != document.BoxKey(b)) {
		t.fitDraft = nil
	}
	if t.fit.Clicked(gtx) && !locked {
		if d := t.fitDraft; d != nil {
			_, _, err := ws.ctrl.Engine.ApplyAt(d.base, document.AdjustFontSizeCommand{PageIndex: d.page, BoxID: d.id, Delta: float64(d.size) - b.Size})
			if err != nil {
				ws.statusMsg = ws.t("work.stale")
			}
			t.fitDraft = nil
		} else if size, ok := render.FitText(ws.currentPage(s), b, 10, int(b.Size)); !ok {
			ws.statusMsg = ws.t("tool.cannotfit")
		} else if float64(size) == b.Size {
			ws.statusMsg = ws.t("work.noop")
		} else {
			t.fitDraft = &sizeDraft{s.State, s.Project.CurrentPage, document.BoxKey(b), size}
		}
	}
	return layout.Inset{Top: Space4}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
		if t.fitDraft == nil {
			return ws.uiButton(gtx, &t.fit, ws.t("tool.fit"), false, locked || b.Text == "")
		}
		return layout.Flex{}.Layout(gtx, ws.gapBtn(&t.fit, fmt.Sprintf("%s · %d px", ws.t("inspector.apply"), t.fitDraft.size), true), ws.gapBtn(&t.fitCancel, "×", false))
	})
}
