package ui

import (
	"fmt"
	"runtime/metrics"
	"time"

	"gioui.org/layout"
	"gioui.org/op"
	"gioui.org/widget"
	"gioui.org/widget/material"

	"github.com/wiothemilo-lang/Nixio/internal/appcore"
)

const mib = 1 << 20

type resourceMonitor struct {
	list                  widget.List
	low, medium, standard widget.Clickable
	next                  time.Time
	rss, heap             float64
}

func (m *resourceMonitor) sample(gtx layout.Context) {
	if m.next.IsZero() || !gtx.Now.Before(m.next) {
		values := []metrics.Sample{{Name: "/memory/classes/heap/objects:bytes"}}
		metrics.Read(values)
		m.heap = float64(values[0].Value.Uint64()) / mib
		m.rss = readProcessRssMiB()
		m.next = gtx.Now.Add(time.Second)
	}
	gtx.Execute(op.InvalidateCmd{At: m.next})
}

func (ws *Workstation) layoutHealthModal(gtx layout.Context) {
	m, c := &ws.monitor, ws.canvas.Cache
	if ws.btnHealthClose.Clicked(gtx) {
		ws.showHealthDlg = false
		return
	}
	if ws.btnClearCache.Clicked(gtx) {
		ws.canvas.purgeDerived()
		ws.statusMsg = ws.t("memory.cleared")
	}
	if m.low.Clicked(gtx) {
		c.setTarget(lowMemoryTarget)
	}
	if m.medium.Clicked(gtx) {
		c.setTarget(canvasBudget / 2)
	}
	if m.standard.Clicked(gtx) {
		c.setTarget(canvasBudget)
	}
	m.sample(gtx)
	report := ws.ctrl.Resources()
	d, h, r := report.Document, report.Document.History, report.Runs
	status := ws.t("status.saved")
	if d.State.Dirty || ws.ctrl.DocKind() != appcore.DocFile {
		status = ws.t("status.dirty")
	}
	if d.Pages == 0 {
		status = ws.t("memory.empty")
	}
	rss := ws.t("memory.unknown")
	if m.rss > 0 {
		rss = fmt.Sprintf("%.1f MiB", m.rss)
	}
	w := ws.ctrl.WorkerStatus()
	worker := ws.t("status.worker_probing")
	if w.Probed {
		worker = ws.t("status.worker_missing")
	}
	if w.Ready {
		worker = ws.t("status.worker_ready")
	}
	active, total := ws.ctrl.ToolCounts()
	vault := ws.ctrl.CredentialStorageMode()
	if vault == "" {
		vault = ws.t("memory.unknown")
	}
	rows := []string{
		fmt.Sprintf(ws.t("memory.document"), status, d.Pages, d.State.Revision),
		fmt.Sprintf(ws.t("memory.sources"), d.SourceImages, float64(d.SourceBytes)/mib),
		fmt.Sprintf(ws.t("memory.history"), h.Entries, h.EntryLimit, float64(h.Bytes)/mib, h.ByteLimit/mib),
		fmt.Sprintf(ws.t("memory.canvas"), c.ll.Len(), c.maxEntries, float64(c.used)/mib, c.target/mib),
		fmt.Sprintf(ws.t("memory.process"), m.heap, rss, ws.t("memory.unknown")),
		fmt.Sprintf(ws.t("memory.jobs"), report.Jobs, r.Active, r.Pending),
		fmt.Sprintf(ws.t("memory.archive"), r.Completed, r.CompletedLimit, float64(r.CompletedBytes)/mib),
		fmt.Sprintf(ws.t("memory.recovery"), ws.t("recovery."+d.State.RecoveryStatus), d.State.RecoveredRevision),
		fmt.Sprintf(ws.t("memory.worker"), worker, len(w.Operations), len(w.Languages)),
		fmt.Sprintf(ws.t("memory.ai"), active, total, vault),
	}
	warnings := len(rows)
	if h.Trims > 0 {
		rows = append(rows, fmt.Sprintf(ws.t("memory.trimmed"), h.Trims))
	}
	if ws.ctrl.CatalogWarning() {
		rows = append(rows, ws.t("memory.catalog_warning"))
	}
	m.list.Axis = layout.Vertical
	ws.modal(gtx, ws.t("menu.health"), 640, 530, func(gtx layout.Context) layout.Dimensions {
		return material.List(ws.theme, &m.list).Layout(gtx, len(rows), func(gtx layout.Context, i int) layout.Dimensions {
			lbl := material.Body2(ws.theme, rows[i])
			if i >= warnings {
				lbl.Color = ws.palette.Warning
			}
			return layout.Inset{Top: Space4, Bottom: Space4}.Layout(gtx, lbl.Layout)
		})
	}, func(gtx layout.Context) layout.Dimensions {
		return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				return layout.Flex{Alignment: layout.Middle}.Layout(gtx,
					ws.gapBtn(&m.low, ws.t("memory.low"), c.target == lowMemoryTarget),
					ws.gapBtn(&m.medium, fmt.Sprintf("%d MiB", canvasBudget/2/mib), c.target == canvasBudget/2),
					ws.gapBtn(&m.standard, fmt.Sprintf("%d MiB", canvasBudget/mib), c.target == canvasBudget),
				)
			}),
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				text := material.Caption(ws.theme, fmt.Sprintf(ws.t("memory.hint"), lowMemoryTarget/mib, canvasBudget/mib))
				text.Color = ws.palette.TextMuted
				return layout.Inset{Top: Space8, Bottom: Space8}.Layout(gtx, text.Layout)
			}),
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				return layout.Flex{Spacing: layout.SpaceBetween}.Layout(gtx,
					ws.gapBtn(&ws.btnClearCache, ws.t("memory.clear"), false),
					ws.gapBtn(&ws.btnHealthClose, ws.t("dialog.close"), true),
				)
			}),
		)
	})
}
