package ui

import (
	"fmt"
	"strings"

	"gioui.org/layout"
	"gioui.org/op/clip"
	"gioui.org/op/paint"
	"gioui.org/widget"
	"gioui.org/widget/material"

	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

// layoutLeftSidebar renders the collapsible left rail (Pages default; Layers & QA when requested; Rhythm in Pro mode).
func (ws *Workstation) layoutLeftSidebar(gtx layout.Context, snap document.Snapshot) layout.Dimensions {
	paint.FillShape(gtx.Ops, ws.palette.PanelBg, clip.Rect{Max: gtx.Constraints.Max}.Op())
	return layout.UniformInset(Space8).Layout(gtx, func(gtx layout.Context) layout.Dimensions {
		tabs := []layout.FlexChild{
			ws.gapBtn(&ws.btnTabPages, ws.t("tab.pages"), ws.leftTab == 0),
			ws.gapBtn(&ws.btnTabLayers, ws.t("tab.layers"), ws.leftTab == 1),
		}
		if ws.proMode || ws.leftTab == 2 {
			tabs = append(tabs, ws.gapBtn(&ws.btnTabReady, ws.t("tab.readiness"), ws.leftTab == 2))
		}
		return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				return layout.Inset{Bottom: Space8}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
					return layout.Flex{Axis: layout.Horizontal}.Layout(gtx, tabs...)
				})
			}),
			ws.gapBtn(&ws.controls.timeline, ws.t("tool.history"), ws.leftTab == 4),
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				if !ws.proMode {
					return layout.Dimensions{}
				}
				return layout.Inset{Bottom: Space8}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
					return ws.smallBtn(gtx, &ws.btnTabCreative, ws.t("tab.creative"), ws.leftTab == 3)
				})
			}),
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				if ws.leftTab != 0 || len(snap.Project.Pages) < 2 {
					return layout.Dimensions{}
				}
				from := snap.Project.CurrentPage
				for i := range ws.controls.move {
					if ws.controls.move[i].Clicked(gtx) {
						to := from + 2*i - 1
						_, _, err := ws.ctrl.ApplyEdit(snap.State, document.MovePageCommand{From: from, To: to, PageID: document.PageKey(snap.Project.Pages[from])})
						if err != nil {
							ws.statusMsg = err.Error()
						}
					}
				}
				return layout.Inset{Bottom: Space8}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
					return layout.Flex{Alignment: layout.Middle}.Layout(gtx, ws.gapBtnState(&ws.controls.move[0], "↑", false, from == 0), ws.gapBtnState(&ws.controls.move[1], "↓", false, from == len(snap.Project.Pages)-1), layout.Rigid(material.Caption(ws.theme, fmt.Sprintf("%d / %d", from+1, len(snap.Project.Pages))).Layout))
				})
			}),
			layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
				switch ws.leftTab {
				case 0:
					return ws.layoutPagesList(gtx, snap)
				case 1:
					return ws.layoutLayersList(gtx, snap)
				case 4:
					return ws.layoutTimeline(gtx)
				case 2:
					return ws.layoutQAReadinessTab(gtx, snap)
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
			if _, err := ws.ctrl.SelectPage(i); err == nil {
				ws.selectFirstBoxIfAny()
				ws.syncedBox = ""
			}
		}
		pg := pages[i]
		lockMark := ""
		if domain.IsLayerKindLocked(&pg, domain.LayerText) {
			lockMark = " [🔒]"
		}
		label := fmt.Sprintf("%02d. %s (%d)%s", i+1, pg.Name, len(pg.Boxes), lockMark)
		return layout.Inset{Bottom: Space4}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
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
		ws.controls.layerAlpha = append(ws.controls.layerAlpha, widget.Clickable{})
		ws.layerVisBtn = append(ws.layerVisBtn, widget.Clickable{})
		ws.layerLckBtn = append(ws.layerLckBtn, widget.Clickable{})
	}
	return material.List(ws.theme, &ws.leftList).Layout(gtx, len(layers), func(gtx layout.Context, i int) layout.Dimensions {
		l := layers[i]
		if ws.controls.layerAlpha[i].Clicked(gtx) && l.Kind != domain.LayerCleanup {
			_, _, err := ws.ctrl.ApplyEdit(snap.State, document.SetLayerOpacityCommand{PageIndex: snap.Project.CurrentPage, LayerIndex: i, Opacity: cycle([]float64{0, .25, .5, .75, 1}, l.Opacity)})
			if err != nil {
				ws.statusMsg = err.Error()
			}
		}
		if ws.layerVisBtn[i].Clicked(gtx) {
			_, _, err := ws.ctrl.ApplyEdit(snap.State, document.ToggleLayerVisibilityCommand{
				PageIndex: snap.Project.CurrentPage, LayerIndex: i,
			})
			if err != nil {
				ws.statusMsg = err.Error()
			}
		}
		if ws.layerLckBtn[i].Clicked(gtx) {
			_, _, err := ws.ctrl.ApplyEdit(snap.State, document.ToggleLayerLockCommand{
				PageIndex: snap.Project.CurrentPage, LayerIndex: i,
			})
			if err != nil {
				ws.statusMsg = err.Error()
			}
		}
		visTxt := ws.t("layer.visible")
		if !l.Visible {
			visTxt = ws.t("layer.hidden")
		}
		lckTxt := ws.t("layer.unlocked")
		if l.Locked {
			lckTxt = ws.t("layer.locked")
		}
		return layout.Inset{Bottom: Space8}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
			return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
				ws.gapBtnState(&ws.controls.layerAlpha[i], fmt.Sprintf("%s (%d%%)", l.Name, int(l.Opacity*100)), false, l.Locked || l.Kind == domain.LayerCleanup),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return layout.Inset{Top: Space4}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
						return layout.Flex{Axis: layout.Horizontal}.Layout(gtx,
							ws.gapBtnState(&ws.layerVisBtn[i], visTxt, l.Visible, l.Locked),
							ws.gapBtn(&ws.layerLckBtn[i], lckTxt, l.Locked),
						)
					})
				}),
			)
		})
	})
}

// layoutQAReadinessTab renders D09 Quick Chapter QA + D15 Mobile Proof warnings.
func (ws *Workstation) layoutQAReadinessTab(gtx layout.Context, snap document.Snapshot) layout.Dimensions {
	rep := ws.ctrl.RunChapterQA()
	proofWarns, _ := ws.ctrl.InspectMobileProof(snap.Project.CurrentPage)
	items := []string{
		fmt.Sprintf("Overall: %s", strings.ToUpper(string(rep.Overall))),
		ws.t("readiness.blockers", "count", fmt.Sprintf("%d", rep.Blockers)),
		ws.t("readiness.warnings", "count", fmt.Sprintf("%d", rep.Warnings)),
		ws.t("readiness.unknowns", "count", fmt.Sprintf("%d", rep.Unknowns)),
		fmt.Sprintf("Mobile Proof (390px): %d warning(s)", len(proofWarns)),
	}
	for _, f := range rep.Findings {
		if len(ws.controls.qa) < len(rep.Findings) {
			ws.controls.qa = append(ws.controls.qa, widget.Clickable{})
		}
		items = append(items, fmt.Sprintf("• P%d [%s] %s", f.PageIndex, f.Level, f.Code))
	}
	for _, w := range proofWarns {
		if len(items) >= 18 {
			break
		}
		items = append(items, fmt.Sprintf("• [mobile] %s", w.Message))
	}
	return material.List(ws.theme, &ws.leftList).Layout(gtx, len(items), func(gtx layout.Context, i int) layout.Dimensions {
		if k := i - 5; k >= 0 && k < len(rep.Findings) && rep.Findings[k].PageIndex > 0 {
			f := rep.Findings[k]
			if ws.controls.qa[k].Clicked(gtx) {
				pi := f.PageIndex - 1
				if pi < len(snap.Project.Pages) && document.PageKey(snap.Project.Pages[pi]) == f.PageID {
					if _, err := ws.ctrl.SelectPage(pi); err == nil {
						ws.canvas.SelectedBoxIdx = -1
						boxes := snap.Project.Pages[pi].Boxes
						if f.BoxIndex >= 0 && f.BoxIndex < len(boxes) && document.BoxKey(boxes[f.BoxIndex]) == f.BoxID {
							ws.canvas.SelectedBoxIdx = f.BoxIndex
						}
						ws.canvas.ResetFit()
						ws.syncedBox = ""
					}
				}
			}
			return ws.smallBtn(gtx, &ws.controls.qa[k], items[i], false)
		}
		lbl := material.Caption(ws.theme, items[i])
		if i == 0 {
			lbl.Color = ws.palette.TextPrimary
		} else {
			lbl.Color = ws.palette.TextMuted
		}
		return layout.Inset{Bottom: Space4}.Layout(gtx, lbl.Layout)
	})
}

func (ws *Workstation) layoutCreativeTab(gtx layout.Context, snap document.Snapshot) layout.Dimensions {
	rhythm := domain.ComputeReadingRhythm(snap.Project)
	return material.List(ws.theme, &ws.leftList).Layout(gtx, len(rhythm), func(gtx layout.Context, i int) layout.Dimensions {
		r := rhythm[i]
		return layout.Inset{Bottom: Space4}.Layout(gtx,
			material.Caption(ws.theme, fmt.Sprintf("P%02d · %d boxes · %d words · %s", r.PageIndex, r.BoxCount, r.WordCount, r.PaceStatus)).Layout,
		)
	})
}

// History.Jump takes the boundary *before* an action. Rows show the
// resulting state, so select the next action or the head for the last row.
func (ws *Workstation) layoutTimeline(gtx layout.Context) layout.Dimensions {
	rows := ws.ctrl.HistoryEntries("")
	for len(ws.controls.steps) <= len(rows) {
		ws.controls.steps = append(ws.controls.steps, widget.Clickable{})
	}
	return material.List(ws.theme, &ws.leftList).Layout(gtx, len(rows)+1, func(gtx layout.Context, i int) layout.Dimensions {
		label := ws.t("tool.initial")
		if i > 0 {
			action := rows[i-1].Label
			if action == "search_replace" {
				action = ws.t("search.title")
			} else if action == "terminology_review" {
				action = ws.t("term.title")
			}
			label = fmt.Sprintf("%d · %s", i, action)
		}
		current := (i == 0 || rows[i-1].Applied) && (i == len(rows) || !rows[i].Applied)
		if ws.controls.steps[i].Clicked(gtx) && !current {
			target := document.HistoryHead
			if i < len(rows) {
				target = rows[i].ID
			}
			if _, ok := ws.ctrl.JumpHistory(target); ok {
				ws.syncedBox = ""
				ws.selectFirstBoxIfAny()
				ws.canvas.cancelGesture()
			}
		}
		return layout.Inset{Top: Space4}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
			return ws.smallBtn(gtx, &ws.controls.steps[i], label, current)
		})
	})
}
