package ui

import (
	"fmt"

	"gioui.org/layout"

	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

func (ws *Workstation) routeHistoryClicks(gtx layout.Context) {
	if ws.btnUndo.Clicked(gtx) {
		ws.actionUndo()
	}
	if ws.btnRedo.Clicked(gtx) {
		ws.actionRedo()
	}
}

func (ws *Workstation) routeLetteringClicks(gtx layout.Context, snap document.Snapshot) {
	if ws.btnAddBox.Clicked(gtx) || ws.btnAddBoxRight.Clicked(gtx) {
		ws.actionAddBox()
	}
	if ws.btnApplyBox.Clicked(gtx) {
		ws.actionApplyBoxText()
	}
	if ws.btnDeleteBox.Clicked(gtx) {
		ws.actionDeleteBox()
	}
	if ws.btnFontUp.Clicked(gtx) {
		ws.actionAdjustFont(2.0)
	}
	if ws.btnFontDown.Clicked(gtx) {
		ws.actionAdjustFont(-2.0)
	}
	if ws.btnCycleShape.Clicked(gtx) {
		ws.actionCycleShape()
	}
	if ws.btnSaveStyle.Clicked(gtx) {
		if bid := ws.selectedBoxID(snap); bid != "" {
			if err := ws.ctrl.CaptureStyleCard("Default Style", snap.Project.CurrentPage, bid); err != nil {
				ws.statusMsg = err.Error()
			} else {
				ws.statusMsg = "Saved reusable style card."
			}
		}
	}
	if ws.btnApplyStyle.Clicked(gtx) {
		if bid := ws.selectedBoxID(snap); bid != "" {
			if err := ws.ctrl.ApplyStyleCard("Default Style", snap.Project.CurrentPage, bid); err != nil {
				ws.statusMsg = err.Error()
			} else {
				ws.statusMsg = "Applied style card (text preserved)."
			}
		}
	}
}

func (ws *Workstation) actionUndo() {
	if _, ok := ws.ctrl.UndoEdit(); ok {
		ws.syncedBox = ""
	}
}

func (ws *Workstation) actionRedo() {
	if _, ok := ws.ctrl.RedoEdit(); ok {
		ws.syncedBox = ""
	}
}

func (ws *Workstation) actionAddBox() {
	snap := ws.ctrl.Snapshot()
	if ws.currentPage(snap) == nil {
		return
	}
	_, next, err := ws.ctrl.ApplyEdit(snap.State, document.AddBoxCommand{
		PageIndex: snap.Project.CurrentPage,
		Box: domain.Box{
			Rect:  domain.Rect{X: 0.25, Y: 0.35, W: 0.35, H: 0.14},
			Style: domain.Style{Size: 22, Font: "DejaVu Sans", Color: "#171717", Align: "center", Fill: true, FillShape: "speech"},
			Text:  "Lời thoại mới",
		},
	})
	if err != nil {
		ws.statusMsg = err.Error()
		return
	}
	ws.canvas.SelectedBoxIdx = len(next.Project.Pages[snap.Project.CurrentPage].Boxes) - 1
	ws.syncedBox = ""
}

func (ws *Workstation) actionApplyBoxText() {
	snap := ws.ctrl.Snapshot()
	bid := ws.selectedBoxID(snap)
	if bid == "" {
		return
	}
	_, _, err := ws.ctrl.ApplyEdit(snap.State, document.UpdateBoxTextCommand{
		PageIndex: snap.Project.CurrentPage, BoxID: bid, Text: ws.boxEditor.Text(),
	})
	if err != nil {
		ws.statusMsg = err.Error()
	}
}

func (ws *Workstation) actionDeleteBox() {
	snap := ws.ctrl.Snapshot()
	bid := ws.selectedBoxID(snap)
	if bid == "" {
		return
	}
	_, next, err := ws.ctrl.ApplyEdit(snap.State, document.DeleteBoxCommand{
		PageIndex: snap.Project.CurrentPage, BoxID: bid,
	})
	if err != nil {
		// P0-A6: Do NOT mutate SelectedBoxIdx when Apply rejects!
		ws.statusMsg = err.Error()
		return
	}
	pg := ws.currentPage(next)
	if pg == nil || len(pg.Boxes) == 0 {
		ws.canvas.SelectedBoxIdx = -1
	} else if ws.canvas.SelectedBoxIdx >= len(pg.Boxes) {
		ws.canvas.SelectedBoxIdx = len(pg.Boxes) - 1
	}
	ws.syncedBox = ""
}

func (ws *Workstation) actionAdjustFont(delta float64) {
	snap := ws.ctrl.Snapshot()
	bid := ws.selectedBoxID(snap)
	if bid == "" {
		return
	}
	_, _, err := ws.ctrl.ApplyEdit(snap.State, document.AdjustFontSizeCommand{
		PageIndex: snap.Project.CurrentPage, BoxID: bid, Delta: delta,
	})
	if err != nil {
		ws.statusMsg = err.Error()
	}
}

func (ws *Workstation) actionCycleShape() {
	snap := ws.ctrl.Snapshot()
	bid := ws.selectedBoxID(snap)
	if bid == "" {
		return
	}
	_, _, err := ws.ctrl.ApplyEdit(snap.State, document.CycleBalloonShapeCommand{
		PageIndex: snap.Project.CurrentPage, BoxID: bid,
	})
	if err != nil {
		ws.statusMsg = err.Error()
	}
}

func (ws *Workstation) currentPage(snap document.Snapshot) *domain.Page {
	if snap.Project == nil || snap.Project.CurrentPage < 0 || snap.Project.CurrentPage >= len(snap.Project.Pages) {
		return nil
	}
	return &snap.Project.Pages[snap.Project.CurrentPage]
}

func (ws *Workstation) selectedBoxID(snap document.Snapshot) string {
	pg := ws.currentPage(snap)
	if pg == nil || ws.canvas.SelectedBoxIdx < 0 || ws.canvas.SelectedBoxIdx >= len(pg.Boxes) {
		return ""
	}
	return document.BoxKey(pg.Boxes[ws.canvas.SelectedBoxIdx])
}

func (ws *Workstation) selectFirstBoxIfAny() {
	snap := ws.ctrl.Snapshot()
	pg := ws.currentPage(snap)
	if pg != nil && len(pg.Boxes) > 0 {
		ws.canvas.SelectedBoxIdx = 0
	} else {
		ws.canvas.SelectedBoxIdx = -1
	}
}

func (ws *Workstation) syncInspectorFromSelection(snap document.Snapshot) {
	pg := ws.currentPage(snap)
	if pg == nil || ws.canvas.SelectedBoxIdx < 0 || ws.canvas.SelectedBoxIdx >= len(pg.Boxes) {
		ws.syncedBox = ""
		return
	}
	bx := pg.Boxes[ws.canvas.SelectedBoxIdx]
	sig := fmt.Sprintf("%d:%d:%s:%s", snap.State.Generation, snap.Project.CurrentPage, document.BoxKey(bx), bx.Text)
	if ws.syncedBox != sig {
		ws.boxEditor.SetText(bx.Text)
		ws.syncedBox = sig
	}
}

func (ws *Workstation) layoutEditorCanvas(gtx layout.Context, snap document.Snapshot, async bool) layout.Dimensions {
	pg := ws.currentPage(snap)
	ws.canvas.bind(snap)
	ws.canvas.async = async
	draft := ws.controls.fitDraft
	if draft != nil && (draft.base != snap.State || draft.page != snap.Project.CurrentPage || draft.id != ws.selectedBoxID(snap)) {
		ws.controls.fitDraft = nil
		draft = nil
	}
	if ws.canvas.activeFit != draft {
		ws.canvas.lastKey = ""
		ws.canvas.activeFit = draft
	}
	if draft != nil {
		copyPage := *pg
		copyPage.Boxes = append([]domain.Box(nil), pg.Boxes...)
		copyPage.Boxes[ws.canvas.SelectedBoxIdx].Size = float64(draft.size)
		pg = &copyPage
	}
	var preview *byte
	ws.canvas.beforeCleanup = nil
	if prev := ws.ctrl.CurrentRedrawPreview(); prev != nil && prev.PageIndex == snap.Project.CurrentPage && len(prev.PreviewPNG) > 0 {
		ws.canvas.beforeCleanup = pg.ImageBytes
		copyPage := *pg
		copyPage.ImageBytes = prev.PreviewPNG
		pg = &copyPage
		preview = &prev.PreviewPNG[0]
	}
	if ws.controls.preview != preview {
		ws.controls.split.Value = .5
		ws.canvas.cancelGesture()
		ws.controls.preview = preview
		ws.canvas.lastKey = ""
	}
	ws.canvas.cleanupSplit = ws.controls.split.Value
	return ws.canvas.Layout(gtx, ws.theme, ws.palette, pg, func(idx int) {
		ws.syncedBox = ""
	})
}
