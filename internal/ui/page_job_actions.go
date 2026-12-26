package ui

import (
	"context"
	"errors"
	"fmt"
	"time"

	"gioui.org/layout"

	"github.com/wiothemilo-lang/Nixio/internal/appcore"
	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

func (ws *Workstation) routePageJobClicks(gtx layout.Context, snap document.Snapshot) {
	if ws.btnOCR.Clicked(gtx) {
		ws.actionRunOCR()
	}
	if ws.btnOCRAccept.Clicked(gtx) {
		ws.flushOCR()
		if n, err := ws.ctrl.AcceptSelectedOCR(); err != nil {
			ws.statusMsg = err.Error()
		} else {
			if n == 0 {
				ws.statusMsg = ws.t("work.noop")
			} else {
				ws.statusMsg = fmt.Sprintf(ws.t("work.accepted"), n)
			}
		}
	}
	if ws.btnOCRClear.Clicked(gtx) {
		ws.ctrl.ClearOCRInbox()
	}
	if ws.btnRedraw.Clicked(gtx) {
		ws.actionPreviewRedraw("redraw")
	}
	if ws.btnRedrawApply.Clicked(gtx) {
		if next, err := ws.ctrl.CommitRedrawPreview(); err != nil {
			ws.statusMsg = err.Error()
		} else {
			ws.canvas.Cache.Clear()
			if next.State.Revision == snap.State.Revision {
				ws.statusMsg = ws.t("work.noop")
			} else {
				ws.statusMsg = ws.t("redraw.apply")
			}
		}
	}
	if ws.btnRedrawCancel.Clicked(gtx) {
		ws.ctrl.ClearRedrawPreview()
	}
}

type pageEvent struct {
	id, operation string
	ticket        appcore.PageWork
	count         int
	err           error
}

func (ws *Workstation) actionRunOCR()                   { ws.submitPageJob("ocr") }
func (ws *Workstation) actionPreviewRedraw(mode string) { ws.submitPageJob(mode) }

func (ws *Workstation) submitPageJob(mode string) {
	snap := ws.ctrl.Snapshot()
	pg := ws.currentPage(snap)
	if pg == nil {
		return
	}
	var region *domain.Rect
	if mode == "redraw" {
		idx := ws.canvas.SelectedBoxIdx
		if idx < 0 || idx >= len(pg.Boxes) {
			ws.statusMsg = ws.t("work.region")
			return
		}
		r := pg.Boxes[idx].Rect
		region = &r
	}
	lang, psm := ws.ocrOptions()
	if mode == "ocr" && lang == "" {
		ws.statusMsg = ws.t("work.unavailable")
		return
	}
	ticket, err := ws.ctrl.BeginPageWork(snap, snap.Project.CurrentPage, mode == "ocr")
	if err != nil {
		ws.statusMsg = ws.t("work.stale")
		return
	}
	id := fmt.Sprintf("page-%d", time.Now().UnixNano())
	ws.latestPageJob = id
	ws.controls.running = false
	win := ws.win.Load()
	err = ws.ctrl.QueuePageWork(ws.runContext(), appcore.PageJobRequest{
		ID: id, Operation: mode, Ticket: ticket, Language: lang, Segmentation: psm, Region: region,
	}, func(result appcore.PageJobResult) {
		ws.asyncMu.Lock()
		ws.pageEvents = append(ws.pageEvents, pageEvent{id, mode, ticket, result.Count, result.Err})
		ws.asyncMu.Unlock()
		if win != nil {
			win.Invalidate()
		}
	})
	if err != nil {
		ws.statusMsg = fmt.Sprintf(ws.t("work.failed"), mode, err)
		return
	}
	ws.controls.running = true
	ws.statusMsg = fmt.Sprintf(ws.t("work.running"), mode)
}

func (ws *Workstation) finishPageJob(e pageEvent) {
	if e.id != ws.latestPageJob {
		return
	}
	ws.controls.running = false
	switch {
	case !ws.ctrl.PageWorkCurrent(e.ticket):
		ws.statusMsg = ws.t("work.stale")
	case errors.Is(e.err, context.Canceled):
		ws.statusMsg = ws.t("work.cancelled")
	case e.err != nil:
		ws.statusMsg = fmt.Sprintf(ws.t("work.failed"), e.operation, ws.t("work.unavailable"))
	case e.operation == "ocr" && e.count == 0:
		ws.statusMsg = ws.t("work.empty")
	case e.operation == "ocr":
		ws.statusMsg = fmt.Sprintf(ws.t("work.ocr"), e.count)
	default:
		ws.statusMsg = fmt.Sprintf(ws.t("work.redraw"), e.count)
	}
}
