package ui

import (
	"fmt"
	"slices"

	"gioui.org/layout"
	"gioui.org/widget"
	"gioui.org/widget/material"
	"github.com/wiothemilo-lang/Nixio/internal/appcore"
)

type toolControls struct {
	running                             bool
	stop                                widget.Clickable
	fit, fitCancel                      widget.Clickable
	fitDraft                            *sizeDraft
	split                               widget.Float
	timeline                            widget.Clickable
	steps                               []widget.Clickable
	style                               [7]widget.Clickable
	move                                [2]widget.Clickable
	layerAlpha, qa                      []widget.Clickable
	tools                               [4]widget.Clickable
	size, opacity, color, language, psm widget.Clickable
	lang                                string
	seg                                 int
	row                                 int
	next, prev, accept                  widget.Clickable
	editor                              widget.Editor
	loaded                              appcore.OCRReviewRow
	preview                             *byte
}

func cycle[T comparable](values []T, current T) T {
	return values[(slices.Index(values, current)+1)%len(values)]
}

func (ws *Workstation) ocrOptions() (string, int) {
	t := &ws.controls
	langs := ws.ctrl.WorkerStatus().Languages
	if len(langs) == 0 {
		return "", 11
	}
	if !slices.Contains(langs, t.lang) {
		t.lang = langs[0]
		if slices.Contains(langs, "eng") {
			t.lang = "eng"
		}
	}
	if t.seg == 0 {
		t.seg = 11
	}
	return t.lang, t.seg
}

func (ws *Workstation) layoutTools(gtx layout.Context) layout.Dimensions {
	t, cv := &ws.controls, ws.canvas
	modes := []string{"", "text", "paint", "erase"}
	names := []string{"select", "text", "paint", "erase"}
	var buttons []layout.FlexChild
	for i, mode := range modes {
		if t.tools[i].Clicked(gtx) {
			ws.ExecuteCommandByID("tool." + names[i])
		}
		buttons = append(buttons, ws.gapBtn(&t.tools[i], ws.t("tool."+names[i]), mode == cv.Tool))
	}
	row := func(children ...layout.FlexChild) layout.FlexChild {
		return layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			return layout.Inset{Bottom: Space4}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
				return layout.Flex{Alignment: layout.Middle}.Layout(gtx, children...)
			})
		})
	}
	rows := []layout.FlexChild{row(buttons[:2]...), row(buttons[2:]...)}
	if t.running {
		if t.stop.Clicked(gtx) {
			ws.ctrl.Scheduler.Cancel(ws.latestPageJob)
		}
		rows = append(rows, row(ws.gapBtn(&t.stop, ws.t("redraw.cancel"), false)))
	}
	if cv.Tool == "paint" || cv.Tool == "erase" {
		if t.size.Clicked(gtx) {
			cv.BrushSize = cycle([]float64{3, 6, 12, 24, 48, 96}, cv.BrushSize)
		}
		if t.opacity.Clicked(gtx) {
			cv.BrushOpacity = cycle([]float64{.25, .5, .75, 1}, cv.BrushOpacity)
		}
		if t.color.Clicked(gtx) {
			cv.BrushColor = cycle([]string{"#ffffff", "#000000", "#808080", "#d32f2f", "#2463eb"}, cv.BrushColor)
		}
		opts := []layout.FlexChild{ws.gapBtn(&t.size, fmt.Sprintf("%.0f px", cv.BrushSize), false), ws.gapBtn(&t.opacity, fmt.Sprintf("%.0f%%", cv.BrushOpacity*100), false)}
		if cv.Tool == "paint" {
			opts = append(opts, ws.gapBtn(&t.color, cv.BrushColor, false))
		}
		rows = append(rows, row(opts...))
	} else if lang, psm := ws.ocrOptions(); lang != "" {
		if t.language.Clicked(gtx) {
			if langs := ws.ctrl.WorkerStatus().Languages; len(langs) > 0 {
				t.lang = cycle(langs, lang)
			}
		}
		if t.psm.Clicked(gtx) {
			t.seg = cycle([]int{11, 3, 5, 6}, psm)
		}
		rows = append(rows, row(ws.gapBtn(&t.language, "OCR "+t.lang, false), ws.gapBtn(&t.psm, fmt.Sprintf("PSM %d", t.seg), false)))
	}
	return layout.Flex{Axis: layout.Vertical}.Layout(gtx, rows...)
}

func (ws *Workstation) layoutOCRRow(gtx layout.Context, inbox []appcore.OCRReviewRow) layout.Dimensions {
	t := &ws.controls
	if t.next.Clicked(gtx) {
		ws.flushOCR()
		t.row++
	}
	if t.prev.Clicked(gtx) {
		ws.flushOCR()
		t.row--
	}
	t.row = (t.row + len(inbox)) % len(inbox)
	r := inbox[t.row]
	if t.loaded != r {
		t.editor.SingleLine = true
		t.editor.SetText(r.Text)
		t.loaded = r
	}
	if t.accept.Clicked(gtx) {
		r.Selected = !r.Selected
	}
	if t.editor.Text() != r.Text || r.Selected != t.loaded.Selected {
		r.Text = t.editor.Text()
		if ws.ctrl.EditOCRRow(t.row, t.loaded, r.Text, r.Selected) {
			t.loaded = r
		}
	}
	return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
		layout.Rigid(material.Editor(ws.theme, &t.editor, ws.t("tool.text")).Layout),
		layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			return layout.Flex{Alignment: layout.Middle}.Layout(gtx,
				ws.gapBtn(&t.prev, "‹", false),
				ws.gapBtn(&t.accept, fmt.Sprintf("%d · %.0f%%", t.row+1, r.Confidence), r.Selected),
				ws.gapBtn(&t.next, "›", false))
		}))
}

func (ws *Workstation) flushOCR() {
	t := &ws.controls
	if t.loaded.ID != "" && t.loaded.Text != t.editor.Text() {
		ws.ctrl.EditOCRRow(t.row, t.loaded, t.editor.Text(), t.loaded.Selected)
	}
}
