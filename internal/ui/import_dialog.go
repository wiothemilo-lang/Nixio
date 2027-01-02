package ui

import (
	"context"
	"errors"
	"fmt"
	"image"
	"slices"
	"strings"

	"gioui.org/layout"
	"gioui.org/op/paint"
	"gioui.org/widget"
	"gioui.org/widget/material"

	"github.com/wiothemilo-lang/Nixio/internal/appcore"
	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

type importDialog struct {
	base                                                      document.SaveState
	path                                                      widget.Editor
	list                                                      widget.List
	rows                                                      []widget.Clickable
	plan                                                      appcore.SmartImportPlan
	preview                                                   *paint.ImageOp
	selected, chapter                                         int
	scanned, message                                          string
	ltr                                                       bool
	choose, scan, include, earlier, later, reverse, direction widget.Clickable
	part, apply, close                                        widget.Clickable
}

func (ws *Workstation) openImportDialog(path string) {
	m := &importDialog{base: ws.ctrl.DocumentState(), selected: -1, chapter: -1}
	m.list.Axis = layout.Vertical
	m.path.SingleLine = true
	m.path.SetText(path)
	ws.importer = m
	ws.showPalette = false
	if path != "" {
		ws.scanChapter(m, []string{path})
	}
}

func (ws *Workstation) scanChapter(m *importDialog, paths []string) {
	m.message = ""
	m.plan = appcore.SmartImportPlan{}
	m.preview, m.rows = nil, nil
	m.selected, m.chapter = -1, -1
	m.list.Position = layout.Position{}
	if len(paths) == 0 || paths[0] == "" {
		m.message = ws.t("import.hint")
		return
	}
	m.scanned = m.path.Text()
	startDialogTask(ws, func(ctx context.Context) (appcore.SmartImportPlan, error) {
		return appcore.PlanSmartImportContext(ctx, paths)
	}, func(plan appcore.SmartImportPlan, err error) {
		if ws.importer != m {
			return
		}
		if err != nil {
			m.message = ws.chapterError(err)
			return
		}
		m.plan = plan
		m.rows = make([]widget.Clickable, len(plan.Items))
		if len(m.rows) == 0 {
			m.message = ws.t("import.empty")
			return
		}
		ws.previewImport(m, 0)
	})
}

func (ws *Workstation) previewImport(m *importDialog, index int) {
	m.preview, m.selected, m.message = nil, index, ""
	item := m.plan.Items[index]
	startDialogTask(ws, func(ctx context.Context) (*image.NRGBA, error) {
		return appcore.PreviewImportCandidateContext(ctx, item)
	}, func(thumb *image.NRGBA, err error) {
		if ws.importer != m || m.selected != index {
			return
		}
		if err != nil {
			m.message = ws.chapterError(err)
			return
		}
		op := paint.NewImageOp(thumb)
		m.preview = &op
	})
}

func (ws *Workstation) acceptImport(m *importDialog) {
	if m.scanned != m.path.Text() {
		m.message = ws.t("import.rescan")
		return
	}
	plan := m.plan
	if m.chapter >= 0 {
		part, err := plan.Chapter(m.chapter)
		if err != nil {
			m.message = ws.chapterError(err)
			return
		}
		plan = part
	}
	direction := "rtl"
	if m.ltr {
		direction = "ltr"
	}
	load, err := ws.ctrl.RequestImport(m.base, plan, direction, false)
	if errors.Is(err, appcore.ErrNeedsConfirmation) {
		ws.transitionError = ""
		return
	}
	if err != nil {
		m.message = ws.chapterError(err)
		return
	}
	ws.loadChapter(load)
}

func (ws *Workstation) routeImport(gtx layout.Context, m *importDialog) {
	if m.choose.Clicked(gtx) && ws.nativeOwner != 0 {
		ws.browse(fileDialogOptions{title: ws.t("import.choose"), pattern: "*.zip;*.jpg;*.jpeg;*.png;*.webp", multiple: true}, func(paths []string) {
			if ws.importer != m {
				return
			}
			if len(paths) == 1 {
				m.path.SetText(paths[0])
			} else {
				m.path.SetText("")
			}
			ws.scanChapter(m, paths)
		}, func(msg string) { m.message = msg })
		return
	}
	if m.scan.Clicked(gtx) {
		ws.scanChapter(m, []string{strings.TrimSpace(m.path.Text())})
		return
	}
	if m.direction.Clicked(gtx) {
		m.ltr = !m.ltr
	}
	if m.selected < 0 {
		return
	}
	items, i := m.plan.Items, m.selected
	switch {
	case m.include.Clicked(gtx):
		items[i].Skip = !items[i].Skip
		m.chapter = -1
	case m.earlier.Clicked(gtx) && i > 0:
		items[i], items[i-1] = items[i-1], items[i]
		m.selected--
		m.chapter = -1
	case m.later.Clicked(gtx) && i+1 < len(items):
		items[i], items[i+1] = items[i+1], items[i]
		m.selected++
		m.chapter = -1
	case m.reverse.Clicked(gtx):
		slices.Reverse(items)
		m.selected = len(items) - 1 - i
		m.chapter = -1
	case m.part.Clicked(gtx) && m.plan.ChapterCount() > 1:
		m.chapter = (m.chapter + 1) % m.plan.ChapterCount()
		remaining := m.chapter * domain.ProjectPageLimit
		for idx, it := range items {
			if it.Skip {
				continue
			}
			if remaining == 0 {
				ws.previewImport(m, idx)
				break
			}
			remaining--
		}
	case m.apply.Clicked(gtx):
		ws.acceptImport(m)
		return
	default:
		return
	}
	m.list.ScrollTo(m.selected)
}

func (ws *Workstation) layoutImportDialog(gtx layout.Context) {
	m := ws.importer
	if m.close.Clicked(gtx) {
		ws.dismissModal()
		return
	}
	if ws.dialogTask == nil {
		ws.routeImport(gtx, m)
	}
	busy := ws.dialogTask != nil
	ws.modal(gtx, ws.t("import.title"), 840, 600, func(gtx layout.Context) layout.Dimensions {
		if busy {
			gtx = gtx.Disabled()
		}
		return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				children := []layout.FlexChild{layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
					return layout.Inset{Right: Space8}.Layout(gtx, func(gtx layout.Context) layout.Dimensions { return ws.dialogField(gtx, &m.path, ws.t("import.hint")) })
				})}
				if ws.nativeOwner != 0 {
					children = append(children, ws.gapBtn(&m.choose, ws.t("chapter.browse"), false))
				}
				children = append(children, ws.gapBtn(&m.scan, ws.t("import.scan"), false))
				return layout.Flex{Alignment: layout.Middle}.Layout(gtx, children...)
			}),
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				text, warning := m.message, m.message != ""
				switch {
				case busy:
					text, warning = ws.t("chapter.busy"), false
				case len(m.plan.Items) > 0 && m.scanned != m.path.Text():
					text, warning = ws.t("import.rescan"), true
				case text == "" && m.plan.ChapterCount() > 1 && m.chapter < 0:
					text, warning = fmt.Sprintf(ws.t("import.split"), domain.ProjectPageLimit), true
				case text == "" && m.selected < 0:
					text = ws.t("import.help")
				case text == "":
					text = fmt.Sprintf(ws.t("import.count"), m.plan.SelectedCount(), len(m.plan.Items), len(m.plan.Warnings))
				}
				return ws.dialogNote(gtx, text, warning)
			}),
			layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
				return layout.Flex{}.Layout(gtx,
					layout.Flexed(.58, func(gtx layout.Context) layout.Dimensions { return ws.importList(gtx, m) }),
					layout.Flexed(.42, func(gtx layout.Context) layout.Dimensions {
						return layout.Inset{Left: Space12}.Layout(gtx, func(gtx layout.Context) layout.Dimensions { return ws.importPreview(gtx, m) })
					}),
				)
			}),
		)
	}, func(gtx layout.Context) layout.Dimensions {
		count, parts := m.plan.SelectedCount(), m.plan.ChapterCount()
		partLabel := fmt.Sprintf(ws.t("import.select_part"), parts)
		if m.chapter >= 0 {
			partLabel = fmt.Sprintf(ws.t("import.part"), m.chapter+1, parts)
		}
		dir := ws.t("import.rtl")
		if m.ltr {
			dir = ws.t("import.ltr")
		}
		buttons := []layout.FlexChild{ws.gapBtnState(&m.direction, dir, false, busy), ws.gapBtnState(&m.reverse, ws.t("import.reverse"), false, busy || len(m.rows) < 2)}
		if parts > 1 {
			buttons = append(buttons, ws.gapBtnState(&m.part, partLabel, true, busy))
		}
		buttons = append(buttons, layout.Flexed(1, layout.Spacer{}.Layout), ws.gapBtn(&m.close, ws.t("dialog.cancel"), false), ws.gapBtnState(&m.apply, ws.t("import.create"), true, busy || count == 0 || (parts > 1 && m.chapter < 0) || m.scanned != m.path.Text()))
		return layout.Flex{Alignment: layout.Middle}.Layout(gtx, buttons...)
	})
}

func (ws *Workstation) importList(gtx layout.Context, m *importDialog) layout.Dimensions {
	return material.List(ws.theme, &m.list).Layout(gtx, len(m.rows)+len(m.plan.Warnings), func(gtx layout.Context, i int) layout.Dimensions {
		if i >= len(m.rows) {
			k := i - len(m.rows)
			text := ws.t(m.plan.Warnings[k])
			if m.plan.Warnings[k] == appcore.ImportSplit {
				text = fmt.Sprintf(text, domain.ProjectPageLimit)
			}
			if name := m.plan.WarningNames[k]; name != "" {
				text = name + " · " + text
			}
			return ws.dialogNote(gtx, text, true)
		}
		if m.rows[i].Clicked(gtx) && ws.dialogTask == nil {
			ws.previewImport(m, i)
		}
		it := m.plan.Items[i]
		name := fmt.Sprintf("%d · %s", i+1, it.Name)
		if it.Skip {
			name += " · " + ws.t("import.skipped")
		}
		if it.DuplicateOf != "" {
			name += " · " + ws.t(appcore.ImportDuplicate)
		}
		return layout.Inset{Bottom: Space4}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
			gtx.Constraints.Min.X = gtx.Constraints.Max.X
			return ws.smallBtn(gtx, &m.rows[i], name, i == m.selected)
		})
	})
}

func (ws *Workstation) importPreview(gtx layout.Context, m *importDialog) layout.Dimensions {
	if m.selected < 0 {
		return layout.Dimensions{}
	}
	it := m.plan.Items[m.selected]
	button := ws.t("import.skip")
	if it.Skip {
		button = ws.t("import.keep")
	}
	return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
		layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
			if m.preview == nil {
				return layout.Dimensions{}
			}
			return widget.Image{Src: *m.preview, Fit: widget.Contain, Position: layout.Center}.Layout(gtx)
		}),
		layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			name := material.Body2(ws.theme, it.Name)
			name.MaxLines = 1
			return name.Layout(gtx)
		}),
		layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			label := fmt.Sprintf("%d × %d · %s · %.1f KiB", it.Width, it.Height, it.MIME, float64(it.Size)/1024)
			if it.DuplicateOf != "" {
				label += "\n" + ws.t("import.duplicate") + " · " + it.DuplicateOf
			}
			lbl := material.Caption(ws.theme, label)
			lbl.MaxLines = 2
			return layout.Inset{Top: Space4, Bottom: Space8}.Layout(gtx, lbl.Layout)
		}),
		layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			return layout.Flex{}.Layout(gtx,
				ws.gapBtn(&m.include, button, it.Skip),
				ws.gapBtnState(&m.earlier, ws.t("import.earlier"), false, m.selected == 0),
				ws.gapBtnState(&m.later, ws.t("import.later"), false, m.selected+1 == len(m.rows)),
			)
		}),
	)
}
