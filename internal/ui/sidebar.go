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
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				if !ws.proMode {
					return layout.Dimensions{}
				}
				return layout.Inset{Bottom: Space8}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
					return ws.smallBtn(gtx, &ws.btnTabCreative, ws.t("tab.creative"), ws.leftTab == 3)
				})
			}),
			layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
				switch ws.leftTab {
				case 0:
					return ws.layoutPagesList(gtx, snap)
				case 1:
					return ws.layoutLayersList(gtx, snap)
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
			if _, err := ws.ctrl.Engine.SetCurrentPage(i); err == nil {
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
		ws.layerVisBtn = append(ws.layerVisBtn, widget.Clickable{})
		ws.layerLckBtn = append(ws.layerLckBtn, widget.Clickable{})
	}
	return material.List(ws.theme, &ws.leftList).Layout(gtx, len(layers), func(gtx layout.Context, i int) layout.Dimensions {
		l := layers[i]
		if ws.layerVisBtn[i].Clicked(gtx) {
			_, _, err := ws.ctrl.Engine.Apply(snap.State.Revision, document.ToggleLayerVisibilityCommand{
				PageIndex: snap.Project.CurrentPage, LayerIndex: i,
			})
			if err != nil {
				ws.statusMsg = err.Error()
			}
		}
		if ws.layerLckBtn[i].Clicked(gtx) {
			_, _, err := ws.ctrl.Engine.Apply(snap.State.Revision, document.ToggleLayerLockCommand{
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
				layout.Rigid(material.Body2(ws.theme, fmt.Sprintf("%s (%d%%)", l.Name, int(l.Opacity*100))).Layout),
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
		if len(items) >= 14 {
			break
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
