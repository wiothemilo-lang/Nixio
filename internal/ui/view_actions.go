package ui

import (
	"gioui.org/app"
	"gioui.org/layout"

	"github.com/wiothemilo-lang/Nixio/internal/i18n"
)

func (ws *Workstation) routeViewClicks(gtx layout.Context, w *app.Window) {
	if ws.btnCompare.Clicked(gtx) {
		ws.canvas.CompareOriginal = !ws.canvas.CompareOriginal
	}
	if ws.btnZoomIn.Clicked(gtx) {
		ws.canvas.ZoomBy(1.15)
	}
	if ws.btnZoomOut.Clicked(gtx) {
		ws.canvas.ZoomBy(0.85)
	}
	if ws.btnZoomFit.Clicked(gtx) {
		ws.canvas.ResetFit()
	}
	if ws.btnTheme.Clicked(gtx) {
		if ws.palette.Name == "dark" {
			ws.palette = LightPalette
		} else {
			ws.palette = DarkPalette
		}
		ws.theme = NewTheme(ws.palette, ws.shaper)
	}
	if ws.btnLocale.Clicked(gtx) {
		switch ws.locale {
		case i18n.LocaleVI:
			ws.locale = i18n.LocaleEN
		case i18n.LocaleEN:
			ws.locale = i18n.LocaleJA
		default:
			ws.locale = i18n.LocaleVI
		}
		if w != nil {
			w.Option(app.Title(ws.t("app.title")))
		}
	}
	if ws.btnModeToggle.Clicked(gtx) {
		ws.proMode = !ws.proMode
	}
	if ws.btnChatToggle.Clicked(gtx) {
		ws.showChat = !ws.showChat
	}
	if ws.btnPalette.Clicked(gtx) {
		ws.showPalette = !ws.showPalette
	}
	if ws.btnToggleLeft.Clicked(gtx) {
		ws.leftCollapsed = !ws.leftCollapsed
	}
	if ws.btnHealth.Clicked(gtx) {
		ws.showHealthDlg = !ws.showHealthDlg
	}
	if ws.btnQA.Clicked(gtx) {
		ws.leftTab = 2
		ws.leftCollapsed = false
		ws.flowStep = 3
	}
	for i := range ws.btnFlowSteps {
		if ws.btnFlowSteps[i].Clicked(gtx) {
			ws.flowStep = i
			switch i {
			case 0:
				ws.leftTab = 0
				ws.leftCollapsed = false
			case 3:
				ws.leftTab = 2
				ws.leftCollapsed = false
			case 4:
				ws.showExportDlg = true
			}
		}
	}
	if ws.btnTabPages.Clicked(gtx) {
		ws.leftTab = 0
	}
	if ws.btnTabLayers.Clicked(gtx) {
		ws.leftTab = 1
	}
	if ws.btnTabReady.Clicked(gtx) {
		ws.leftTab = 2
	}
	if ws.controls.timeline.Clicked(gtx) {
		ws.leftTab = 4
	}
	if ws.btnTabCreative.Clicked(gtx) {
		ws.leftTab = 3
	}
}
