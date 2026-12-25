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
	"github.com/wiothemilo-lang/Nixio/internal/provider"
)

// layoutRightPanel renders the contextual Inspector (default), plus active OCR Inbox (D04),
// Clean Page Studio (D06), and collapsible AI Dock (D12/D13 — OFF by default on first run).
func (ws *Workstation) layoutRightPanel(gtx layout.Context, snap document.Snapshot) layout.Dimensions {
	paint.FillShape(gtx.Ops, ws.palette.PanelBg, clip.Rect{Max: gtx.Constraints.Max}.Op())
	pg := ws.currentPage(snap)
	locked := pg != nil && domain.IsLayerKindLocked(pg, domain.LayerText)

	return layout.UniformInset(Space12).Layout(gtx, func(gtx layout.Context) layout.Dimensions {
		return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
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
				if len(inbox) == 0 {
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
							rows := make([]layout.FlexChild, 0, len(inbox))
							for i, r := range inbox {
								if i >= 5 {
									break
								}
								tag := fmt.Sprintf("%.0f%%", r.Confidence)
								if r.LowConfidence {
									tag = "⚠ " + tag
								}
								lbl := material.Caption(ws.theme, fmt.Sprintf("[%s] %s", tag, r.Text))
								lbl.Color = ws.palette.TextMuted
								rows = append(rows, layout.Rigid(lbl.Layout))
							}
							return layout.Flex{Axis: layout.Vertical}.Layout(gtx, rows...)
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
				if prev == nil {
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

			// 4. D12/D13 Collapsible AI Assistant Dock (CLOSED by default on first run!)
			layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
				if !ws.showChat {
					return layout.Dimensions{}
				}
				cfg := ws.ctrl.AIConfig()
				provLabel := string(cfg.Provider)
				for _, d := range provider.ProviderCatalog {
					if d.ID == cfg.Provider {
						provLabel = d.Label
						break
					}
				}
				effLabel := cfg.Effort
				if effLabel == "" {
					effLabel = "Default"
				}
				demoLbl := ws.t("chat.demo_off")
				if cfg.DemoMode {
					demoLbl = ws.t("chat.demo_on")
				}
				pending := ws.ctrl.PendingReview()

				return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
					layout.Rigid(ws.hairlineH),
					layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						return layout.Inset{Top: Space8, Bottom: Space4}.Layout(gtx,
							material.Body1(ws.theme, fmt.Sprintf("%s (%d/%d tools)", ws.t("panel.chat"), ws.ctrl.Registry.ActiveCount(), ws.ctrl.Registry.Count())).Layout,
						)
					}),
					layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						vKey := "chat.vault_session"
						if ws.ctrl.Vault.Mode() == provider.VaultModeOSKeyring {
							vKey = "chat.vault_keyring"
						}
						lbl := material.Caption(ws.theme, ws.t(vKey))
						lbl.Color = ws.palette.TextMuted
						return lbl.Layout(gtx)
					}),
					layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						return layout.Inset{Top: Space4, Bottom: Space4}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
							return layout.Flex{Axis: layout.Horizontal}.Layout(gtx,
								ws.gapBtn(&ws.btnProvider, provLabel, false),
								ws.gapBtn(&ws.btnEffort, effLabel, false),
							)
						})
					}),
					layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						return ws.smallBtn(gtx, &ws.btnDemoToggle, demoLbl, cfg.DemoMode)
					}),
					layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
						return layout.Inset{Top: Space8, Bottom: Space8}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
							return material.List(ws.theme, &ws.chatList).Layout(gtx, len(ws.chatLog), func(gtx layout.Context, i int) layout.Dimensions {
								lbl := material.Caption(ws.theme, ws.chatLog[i])
								lbl.Color = ws.palette.TextMuted
								return layout.Inset{Bottom: Space4}.Layout(gtx, lbl.Layout)
							})
						})
					}),
					// D13 AI Review Inbox card when staged draft changes exist
					layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						if len(pending) == 0 {
							return layout.Dimensions{}
						}
						return layout.Inset{Bottom: Space8}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
							return layout.Flex{Axis: layout.Horizontal}.Layout(gtx,
								ws.gapBtn(&ws.btnApplyReview, ws.t("chat.apply_review"), true),
								ws.gapBtn(&ws.btnRejReview, ws.t("chat.reject_review"), false),
							)
						})
					}),
					layout.Rigid(func(gtx layout.Context) layout.Dimensions {
						return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
							layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
								return widget.Border{Color: ws.palette.Border, CornerRadius: unit.Dp(RadiusSm), Width: unit.Dp(1)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
									return layout.UniformInset(Space8).Layout(gtx, material.Editor(ws.theme, &ws.chatEditor, ws.t("chat.placeholder")).Layout)
								})
							}),
							layout.Rigid(func(gtx layout.Context) layout.Dimensions {
								return layout.Inset{Left: Space4}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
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
