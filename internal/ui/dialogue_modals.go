package ui

import (
	"context"
	"errors"
	"fmt"
	"image"
	"image/color"
	"os"
	"path/filepath"
	"strings"

	"gioui.org/layout"
	"gioui.org/op/clip"
	"gioui.org/op/paint"
	"gioui.org/unit"
	"gioui.org/widget"
	"gioui.org/widget/material"

	"github.com/wiothemilo-lang/Nixio/internal/appcore"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

// openScriptWizard prepares the D05 Dialogue Import Wizard state without mutating the document.
func (ws *Workstation) openScriptWizard() {
	ws.closeFocusMode()
	ws.showScriptDlg = true
	ws.showPalette = false
	ws.scriptChanges = nil
	ws.scriptSelected = nil
	ws.scriptSummary = ""
}

// openFocusMode builds the D10 Dialogue Focus Mode review list from the live project snapshot.
func (ws *Workstation) openFocusMode() {
	ws.statusMsg = ""
	base, rows := ws.ctrl.DialogueFocusRows()
	ws.focusItems = rows
	ws.focusIdx = 0
	if next := appcore.NextUnresolvedFocusIndex(ws.focusItems, len(ws.focusItems)-1); next >= 0 {
		ws.focusIdx = next
	}
	ws.syncFocusEditors()
	ws.showFocusDlg = true
	ws.showScriptDlg = false
	ws.showPalette = false
	if len(rows) == 0 {
		return
	}
	startDialogTask(ws, func(ctx context.Context) ([]appcore.FocusItem, error) {
		return ws.ctrl.PrepareDialogueFocusHints(ctx, base)
	}, func(hints []appcore.FocusItem, err error) {
		if !ws.showFocusDlg || len(ws.focusItems) != len(rows) || &ws.focusItems[0] != &rows[0] {
			return
		}
		if err == nil && !base.SameRevision(ws.ctrl.DocumentState()) {
			err = domain.ErrStaleRevision
		}
		if err != nil {
			for i := range ws.focusItems {
				ws.focusItems[i].GlossaryUnavailable = true
			}
			ws.statusMsg = ws.terminologyError(err)
			return
		}
		for i := range hints {
			ws.focusItems[i].GlossaryHits = hints[i].GlossaryHits
			ws.focusItems[i].GlossaryUnavailable = hints[i].GlossaryUnavailable
		}
	})
}

func (ws *Workstation) closeFocusMode() {
	if ws.showFocusDlg {
		ws.cancelDialogTask()
	}
	ws.showFocusDlg = false
	ws.focusItems = nil
	ws.focusIdx = 0
	ws.focusTextEd.SetText("")
	ws.focusNoteEd.SetText("")
}

func (ws *Workstation) syncFocusEditors() {
	if ws.focusIdx < 0 || ws.focusIdx >= len(ws.focusItems) {
		ws.focusTextEd.SetText("")
		ws.focusNoteEd.SetText("")
		return
	}
	it := ws.focusItems[ws.focusIdx]
	ws.focusTextEd.SetText(it.DraftText)
	ws.focusNoteEd.SetText(it.Note)
}

func (ws *Workstation) saveCurrentFocusEdits() {
	if ws.focusIdx < 0 || ws.focusIdx >= len(ws.focusItems) {
		return
	}
	ws.focusItems[ws.focusIdx].DraftText = ws.focusTextEd.Text()
	ws.focusItems[ws.focusIdx].Note = ws.focusNoteEd.Text()
}

func (ws *Workstation) actionPreviewScript(rawText string, isCSV bool) error {
	changes, err := ws.ctrl.PreviewScriptImport(rawText, isCSV)
	if err != nil {
		ws.scriptSummary = "Preview failed: " + err.Error()
		ws.statusMsg = ws.scriptSummary
		return err
	}
	ws.scriptChanges = changes
	ws.scriptSelected = make([]bool, len(changes))
	incoming, added, conflicts := 0, 0, 0
	for i, ch := range changes {
		switch ch.Kind {
		case domain.DiffIncoming:
			incoming++
			ws.scriptSelected[i] = true
		case domain.DiffAdded:
			added++
			ws.scriptSelected[i] = true
		case domain.DiffConcurrent:
			conflicts++
			// Concurrent conflicts require explicit user opt-in (never auto-overwrite manual edits).
			ws.scriptSelected[i] = false
		}
	}
	ws.scriptSummary = fmt.Sprintf("Rows: %d · Incoming: %d · Added: %d · Conflicts (review): %d", len(changes), incoming, added, conflicts)
	return nil
}

func (ws *Workstation) actionApplyScriptSelection() (int, error) {
	if len(ws.scriptChanges) == 0 {
		return 0, nil
	}
	toApply := make([]domain.ScriptChange, len(ws.scriptChanges))
	for i, ch := range ws.scriptChanges {
		cp := ch
		if i < len(ws.scriptSelected) && ws.scriptSelected[i] {
			txt := cp.Row.Text
			cp.Resolution = &txt
		} else {
			cp.Resolution = nil
		}
		toApply[i] = cp
	}
	n, err := ws.ctrl.ApplyScriptImport(toApply)
	if err != nil {
		ws.statusMsg = "Script import failed: " + err.Error()
		return 0, err
	}
	ws.syncedBox = ""
	ws.showScriptDlg = false
	ws.statusMsg = fmt.Sprintf("Imported %d dialogue rows (1 Undo)", n)
	return n, nil
}

func (ws *Workstation) actionCommitFocusMode() (int, int, error) {
	ws.saveCurrentFocusEdits()
	r, err := ws.ctrl.CommitDialogueFocusDetailed(ws.focusItems)
	if err != nil {
		ws.statusMsg = ws.t("focus.failed")
		if errors.Is(err, domain.ErrStaleRevision) {
			ws.statusMsg = ws.t("work.stale")
		}
		if errors.Is(err, domain.ErrLayerLocked) {
			ws.statusMsg = ws.t("inspector.locked_notice")
		}
		return 0, r.Locked, err
	}
	ws.syncedBox = ""
	ws.statusMsg = fmt.Sprintf(ws.t("focus.result"), r.Applied, r.Locked, r.Missing, len(r.Conflicts), r.Rejected, r.NoOp)
	// Keep drafts accessible so the reviewer can copy or reject a conflict.
	if len(r.Conflicts) > 0 {
		first := r.Conflicts[0]
		ws.focusIdx = first.Index
		ws.syncFocusEditors()
		if first.Text {
			ws.statusMsg += " · " + ws.t("focus.text_conflict")
		}
		if first.Note {
			ws.statusMsg += " · " + ws.t("focus.note_conflict")
		}
	} else if r.Locked == 0 && r.Missing == 0 {
		ws.closeFocusMode()
	}
	return r.Applied, r.Locked, nil
}

// layoutScriptModal renders the D05 Dialogue Import Wizard with CSV/JSON load, template export,
// 3-way diff preview, per-row accept/reject toggles, and atomic 1-Undo apply.
func (ws *Workstation) layoutScriptModal(gtx layout.Context) {
	if ws.btnScriptClose.Clicked(gtx) {
		ws.showScriptDlg = false
	}
	if ws.btnScriptTpl.Clicked(gtx) {
		tpl, err := ws.ctrl.ExportScriptTemplate(true)
		if err != nil {
			ws.scriptSummary = "Template error: " + err.Error()
		} else {
			ws.scriptBodyEd.SetText(tpl)
			// Also save template file into user data exports for easy external editing.
			outDir := filepath.Join(ws.ctrl.UserDataDir, "scripts")
			if mkErr := os.MkdirAll(outDir, 0o700); mkErr == nil {
				outPath := filepath.Join(outDir, "dialogue-template.csv")
				if wErr := os.WriteFile(outPath, []byte(tpl), 0o600); wErr == nil {
					ws.scriptPathEd.SetText(outPath)
				}
			}
			ws.scriptSummary = "Exported canonical CSV template into editor."
		}
	}
	if ws.btnScriptLoad.Clicked(gtx) {
		p := strings.TrimSpace(ws.scriptPathEd.Text())
		if p != "" {
			if raw, err := os.ReadFile(p); err != nil {
				ws.scriptSummary = "Load failed: " + err.Error()
			} else {
				ws.scriptBodyEd.SetText(string(raw))
				isCSV := !strings.HasPrefix(strings.TrimSpace(string(raw)), "{")
				_ = ws.actionPreviewScript(string(raw), isCSV)
			}
		}
	}
	if ws.btnScriptPreview.Clicked(gtx) {
		body := strings.TrimSpace(ws.scriptBodyEd.Text())
		if body != "" {
			isCSV := !strings.HasPrefix(body, "{")
			_ = ws.actionPreviewScript(body, isCSV)
		} else if p := strings.TrimSpace(ws.scriptPathEd.Text()); p != "" {
			changes, err := ws.ctrl.PreviewScriptFile(p)
			if err != nil {
				ws.scriptSummary = "Preview failed: " + err.Error()
			} else {
				ws.scriptChanges = changes
				ws.scriptSelected = make([]bool, len(changes))
				for i, ch := range changes {
					ws.scriptSelected[i] = ch.Kind == domain.DiffIncoming || ch.Kind == domain.DiffAdded
				}
				ws.scriptSummary = fmt.Sprintf("Loaded %d rows from file.", len(changes))
			}
		}
	}
	if ws.btnScriptApply.Clicked(gtx) {
		_, _ = ws.actionApplyScriptSelection()
	}

	for len(ws.scriptRowClicks) < len(ws.scriptChanges) {
		ws.scriptRowClicks = append(ws.scriptRowClicks, widget.Clickable{})
	}

	paint.Fill(gtx.Ops, color.NRGBA{A: 155})
	layout.Center.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
		gtx.Constraints.Max.X = 640
		gtx.Constraints.Max.Y = 520
		return layout.Stack{}.Layout(gtx,
			layout.Expanded(func(gtx layout.Context) layout.Dimensions {
				rr := clip.RRect{Rect: image.Rect(0, 0, gtx.Constraints.Min.X, gtx.Constraints.Min.Y), NE: RadiusMd, NW: RadiusMd, SE: RadiusMd, SW: RadiusMd}
				paint.FillShape(gtx.Ops, ws.palette.SurfaceBg, rr.Op(gtx.Ops))
				return layout.Dimensions{Size: gtx.Constraints.Min}
			}),
			layout.Stacked(func(gtx layout.Context) layout.Dimensions {
				return layout.UniformInset(Space16).Layout(gtx, func(gtx layout.Context) layout.Dimensions {
					return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
						layout.Rigid(material.H6(ws.theme, ws.t("script.title")).Layout),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							return layout.Inset{Top: Space8, Bottom: Space8}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
								return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
									layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
										return widget.Border{Color: ws.palette.Border, CornerRadius: unit.Dp(RadiusSm), Width: unit.Dp(1)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
											return layout.UniformInset(Space8).Layout(gtx, material.Editor(ws.theme, &ws.scriptPathEd, ws.t("script.path_hint")).Layout)
										})
									}),
									ws.gapBtn(&ws.btnScriptLoad, ws.t("script.load_file"), false),
									ws.gapBtn(&ws.btnScriptTpl, ws.t("script.export_tpl"), false),
								)
							})
						}),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							gtx.Constraints.Min.Y = 88
							gtx.Constraints.Max.Y = 108
							return widget.Border{Color: ws.palette.Border, CornerRadius: unit.Dp(RadiusSm), Width: unit.Dp(1)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
								return layout.UniformInset(Space8).Layout(gtx, material.Editor(ws.theme, &ws.scriptBodyEd, "CSV / JSON...").Layout)
							})
						}),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							return layout.Inset{Top: Space8, Bottom: Space8}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
								return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
									ws.gapBtn(&ws.btnScriptPreview, ws.t("script.preview"), true),
									layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
										lbl := material.Caption(ws.theme, ws.scriptSummary)
										lbl.Color = ws.palette.TextMuted
										return lbl.Layout(gtx)
									}),
								)
							})
						}),
						layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
							return material.List(ws.theme, &ws.scriptList).Layout(gtx, len(ws.scriptChanges), func(gtx layout.Context, i int) layout.Dimensions {
								ch := ws.scriptChanges[i]
								selectable := ch.Kind == domain.DiffIncoming || ch.Kind == domain.DiffAdded || ch.Kind == domain.DiffConcurrent
								if ws.scriptRowClicks[i].Clicked(gtx) && selectable {
									ws.scriptSelected[i] = !ws.scriptSelected[i]
								}
								mark := "[ ]"
								if i < len(ws.scriptSelected) && ws.scriptSelected[i] {
									mark = "[x]"
								}
								label := fmt.Sprintf("%s [%s] %s: %s", mark, ch.Kind, ch.Row.ID, ch.Row.Text)
								return layout.Inset{Bottom: Space4}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
									return ws.uiButton(gtx, &ws.scriptRowClicks[i], label, i < len(ws.scriptSelected) && ws.scriptSelected[i], !selectable)
								})
							})
						}),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							return layout.Inset{Top: Space8}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
								return layout.Flex{Axis: layout.Horizontal}.Layout(gtx,
									ws.gapBtnState(&ws.btnScriptApply, ws.t("script.apply"), true, len(ws.scriptChanges) == 0),
									ws.gapBtn(&ws.btnScriptClose, ws.t("dialog.cancel"), false),
								)
							})
						}),
					)
				})
			}),
		)
	})
}

// layoutFocusModal renders the D10 Dialogue Focus Mode distraction-free review overlay
// linking source/current/translation, glossary hints, notes, Next Unresolved, and 1-Undo commit.
func (ws *Workstation) layoutFocusModal(gtx layout.Context) {
	if ws.btnFocusCancel.Clicked(gtx) {
		ws.closeFocusMode()
		return
	}
	if ws.btnFocusPrev.Clicked(gtx) && len(ws.focusItems) > 0 {
		ws.saveCurrentFocusEdits()
		ws.focusIdx = (ws.focusIdx - 1 + len(ws.focusItems)) % len(ws.focusItems)
		ws.syncFocusEditors()
	}
	if ws.btnFocusNext.Clicked(gtx) && len(ws.focusItems) > 0 {
		ws.saveCurrentFocusEdits()
		if next := appcore.NextUnresolvedFocusIndex(ws.focusItems, ws.focusIdx); next >= 0 {
			ws.focusIdx = next
		} else {
			ws.focusIdx = (ws.focusIdx + 1) % len(ws.focusItems)
		}
		ws.syncFocusEditors()
	}
	if ws.btnFocusAccept.Clicked(gtx) && ws.focusIdx >= 0 && ws.focusIdx < len(ws.focusItems) {
		ws.saveCurrentFocusEdits()
		if !ws.focusItems[ws.focusIdx].Locked {
			ws.focusItems[ws.focusIdx].Status = "accepted"
			if next := appcore.NextUnresolvedFocusIndex(ws.focusItems, ws.focusIdx); next >= 0 {
				ws.focusIdx = next
				ws.syncFocusEditors()
			}
		}
	}
	if ws.btnFocusReject.Clicked(gtx) && ws.focusIdx >= 0 && ws.focusIdx < len(ws.focusItems) {
		ws.saveCurrentFocusEdits()
		ws.focusItems[ws.focusIdx].Status = "rejected"
		ws.focusItems[ws.focusIdx].DraftText = ws.focusItems[ws.focusIdx].CurrentText
		if next := appcore.NextUnresolvedFocusIndex(ws.focusItems, ws.focusIdx); next >= 0 {
			ws.focusIdx = next
		}
		ws.syncFocusEditors()
	}
	if ws.btnFocusCommit.Clicked(gtx) {
		_, _, _ = ws.actionCommitFocusMode()
	}

	unresolved := 0
	for _, it := range ws.focusItems {
		if it.Status == "unresolved" {
			unresolved++
		}
	}

	paint.Fill(gtx.Ops, color.NRGBA{A: 165})
	layout.Center.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
		gtx.Constraints.Max.X = 620
		gtx.Constraints.Max.Y = 480
		return layout.Stack{}.Layout(gtx,
			layout.Expanded(func(gtx layout.Context) layout.Dimensions {
				rr := clip.RRect{Rect: image.Rect(0, 0, gtx.Constraints.Min.X, gtx.Constraints.Min.Y), NE: RadiusMd, NW: RadiusMd, SE: RadiusMd, SW: RadiusMd}
				paint.FillShape(gtx.Ops, ws.palette.SurfaceBg, rr.Op(gtx.Ops))
				return layout.Dimensions{Size: gtx.Constraints.Min}
			}),
			layout.Stacked(func(gtx layout.Context) layout.Dimensions {
				return layout.UniformInset(Space16).Layout(gtx, func(gtx layout.Context) layout.Dimensions {
					if len(ws.focusItems) == 0 {
						return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
							layout.Rigid(material.H6(ws.theme, ws.t("focus.title")).Layout),
							layout.Rigid(func(gtx layout.Context) layout.Dimensions {
								return layout.Inset{Top: Space12, Bottom: Space16}.Layout(gtx, material.Body2(ws.theme, ws.t("inspector.no_selection")).Layout)
							}),
							layout.Rigid(func(gtx layout.Context) layout.Dimensions {
								return ws.smallBtn(gtx, &ws.btnFocusCancel, ws.t("dialog.cancel"), false)
							}),
						)
					}
					it := ws.focusItems[ws.focusIdx]
					header := fmt.Sprintf("%s — %d/%d (Unresolved: %d) · %s [%s]", ws.t("focus.title"), ws.focusIdx+1, len(ws.focusItems), unresolved, it.PageName, it.Status)
					srcLine := "Source: " + it.Source
					if strings.TrimSpace(it.Source) == "" {
						srcLine = "Current: " + it.CurrentText
					}
					glossLine := ""
					if len(it.GlossaryHits) > 0 {
						glossLine = "Glossary: " + strings.Join(it.GlossaryHits, " · ")
					}
					if it.GlossaryUnavailable {
						glossLine = ws.t("term.limit")
					}
					return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
						layout.Rigid(material.H6(ws.theme, header).Layout),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							if ws.statusMsg == "" {
								return layout.Dimensions{}
							}
							return material.Caption(ws.theme, ws.statusMsg).Layout(gtx)
						}),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							lbl := material.Body2(ws.theme, srcLine)
							lbl.Color = ws.palette.TextMuted
							return layout.Inset{Top: Space8, Bottom: Space4}.Layout(gtx, lbl.Layout)
						}),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							if glossLine == "" {
								return layout.Dimensions{}
							}
							lbl := material.Caption(ws.theme, glossLine)
							lbl.Color = ws.palette.Accent
							return layout.Inset{Bottom: Space8}.Layout(gtx, lbl.Layout)
						}),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							if !it.Locked {
								return layout.Dimensions{}
							}
							lbl := material.Caption(ws.theme, ws.t("inspector.locked_notice"))
							lbl.Color = ws.palette.Warning
							return layout.Inset{Bottom: Space8}.Layout(gtx, lbl.Layout)
						}),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							gtx.Constraints.Min.Y = 90
							gtx.Constraints.Max.Y = 120
							return widget.Border{Color: ws.palette.Border, CornerRadius: unit.Dp(RadiusSm), Width: unit.Dp(1)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
								return layout.UniformInset(Space8).Layout(gtx, material.Editor(ws.theme, &ws.focusTextEd, ws.t("inspector.text")).Layout)
							})
						}),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							return layout.Inset{Top: Space8, Bottom: Space12}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
								return widget.Border{Color: ws.palette.Border, CornerRadius: unit.Dp(RadiusSm), Width: unit.Dp(1)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
									return layout.UniformInset(Space8).Layout(gtx, material.Editor(ws.theme, &ws.focusNoteEd, ws.t("focus.note_hint")).Layout)
								})
							})
						}),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							return layout.Inset{Bottom: Space12}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
								return layout.Flex{Axis: layout.Horizontal}.Layout(gtx,
									ws.gapBtn(&ws.btnFocusPrev, ws.t("focus.prev"), false),
									ws.gapBtn(&ws.btnFocusNext, ws.t("focus.next_unresolved"), false),
									ws.gapBtnState(&ws.btnFocusAccept, ws.t("focus.accept"), true, it.Locked),
									ws.gapBtn(&ws.btnFocusReject, ws.t("focus.reject"), false),
								)
							})
						}),
						layout.Rigid(func(gtx layout.Context) layout.Dimensions {
							return layout.Flex{Axis: layout.Horizontal}.Layout(gtx,
								ws.gapBtn(&ws.btnFocusCommit, ws.t("focus.commit"), true),
								ws.gapBtn(&ws.btnFocusCancel, ws.t("dialog.cancel"), false),
							)
						}),
					)
				})
			}),
		)
	})
}
