package ui

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"gioui.org/layout"
	"gioui.org/unit"
	"gioui.org/widget"
	"gioui.org/widget/material"

	"github.com/wiothemilo-lang/Nixio/internal/appcore"
	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

type terminologyDialog struct {
	raw, query               widget.Editor
	preview, apply, close    widget.Clickable
	tabs                     [3]widget.Clickable
	tab                      int
	list                     widget.List
	plan                     *document.TerminologyPreview
	rows                     []document.TerminologyRow
	terms                    []domain.TerminologyTerm
	conflicts                []domain.TerminologyConflict
	drafts                   []widget.Editor
	selected                 []widget.Bool
	useMemory                []widget.Clickable
	saveGlossary             widget.Bool
	previewRaw, previewQuery string
	message                  string
}

func (ws *Workstation) openTerminology() {
	if ws.ctrl.DocKind() == appcore.DocNone || ws.ctrl.HasPendingTransition() || ws.showCloseDlg || ws.terminology != nil {
		return
	}
	m := &terminologyDialog{list: widget.List{List: layout.List{Axis: layout.Vertical}}}
	m.raw.MaxLen, m.query.MaxLen = domain.GlossaryMaxBytes, document.TerminologyMaxQueryBytes
	m.query.SingleLine = true
	m.raw.SetText(ws.ctrl.Snapshot().Project.Settings["translation-glossary"])
	ws.terminology = m
}

func (m *terminologyDialog) clearPreview() {
	m.plan, m.rows, m.drafts, m.selected, m.useMemory = nil, nil, nil, nil, nil
	m.terms, m.conflicts = nil, nil
	m.saveGlossary.Value = false
	m.list.Position = layout.Position{}
}

func (ws *Workstation) terminologyError(err error) string {
	switch {
	case errors.Is(err, context.Canceled):
		return ws.t("work.cancelled")
	case errors.Is(err, domain.ErrStaleRevision):
		return ws.t("work.stale")
	case errors.Is(err, domain.ErrInvalidGlossary):
		return ws.t("term.invalid")
	case errors.Is(err, domain.ErrTerminologyLimit), errors.Is(err, document.ErrSearchLimit):
		return ws.t("term.limit")
	case errors.Is(err, errDialogBusy):
		return ws.t("chapter.busy")
	default:
		return ws.t("term.failed")
	}
}

func (ws *Workstation) previewTerminology(m *terminologyDialog) {
	m.clearPreview()
	m.message = ""
	base, raw, query := ws.ctrl.DocumentState(), m.raw.Text(), m.query.Text()
	m.previewRaw, m.previewQuery = raw, query
	startDialogTask(ws, func(ctx context.Context) (*document.TerminologyPreview, error) {
		return ws.ctrl.PreviewTerminology(ctx, base, raw, query)
	}, func(plan *document.TerminologyPreview, err error) {
		if ws.terminology != m {
			return
		}
		if err == nil && (!base.SameRevision(ws.ctrl.DocumentState()) || m.raw.Text() != raw || m.query.Text() != query) {
			err = domain.ErrStaleRevision
		}
		if err != nil {
			m.message = ws.terminologyError(err)
			return
		}
		m.plan, m.rows = plan, plan.Rows()
		m.terms, m.conflicts = plan.Terms(query), plan.Conflicts()
		m.drafts = make([]widget.Editor, len(m.rows))
		m.selected = make([]widget.Bool, len(m.rows))
		m.useMemory = make([]widget.Clickable, len(m.rows))
		for i, row := range m.rows {
			m.drafts[i].MaxLen = document.TerminologyTextMaxRunes
			m.drafts[i].SetText(row.Text)
		}
	})
}

func (ws *Workstation) applyTerminology(m *terminologyDialog) {
	if m.plan == nil || m.raw.Text() != m.previewRaw || m.query.Text() != m.previewQuery {
		m.clearPreview()
		m.message = ws.t("term.refresh")
		return
	}
	var edits []document.TerminologyEdit
	for i := range m.rows {
		if m.selected[i].Value {
			edits = append(edits, document.TerminologyEdit{Index: i, Text: m.drafts[i].Text()})
		}
	}
	_, report, err := ws.ctrl.ApplyTerminology(ws.runContext(), m.plan, edits, m.saveGlossary.Value)
	if err != nil {
		m.message = ws.terminologyError(err)
		return
	}
	ws.syncedBox = ""
	ws.statusMsg = fmt.Sprintf(ws.t("term.applied"), report.Applied, report.Conflicts, report.Locked, report.Missing)
	if report.Conflicts+report.Locked+report.Missing > 0 {
		m.clearPreview()
		m.message = ws.statusMsg
		return
	}
	ws.dismissModal()
}

func (m *terminologyDialog) countSelected() int {
	n := 0
	for i := range m.selected {
		if m.selected[i].Value {
			n++
		}
	}
	return n
}

func updateTerminologyEditor(gtx layout.Context, editor *widget.Editor) {
	for {
		if _, ok := editor.Update(gtx); !ok {
			return
		}
	}
}

func (ws *Workstation) layoutTerminology(gtx layout.Context) {
	m := ws.terminology
	if m.close.Clicked(gtx) {
		ws.dismissModal()
		return
	}
	busy := ws.dialogTask != nil
	if !busy {
		updateTerminologyEditor(gtx, &m.raw)
		updateTerminologyEditor(gtx, &m.query)
		m.saveGlossary.Update(gtx)
		first, last := 0, 0
		if m.tab == 1 {
			first = min(len(m.rows), max(0, m.list.Position.First))
			last = min(len(m.rows), first+m.list.Position.Count+1)
		}
		for i := first; i < last; i++ {
			updateTerminologyEditor(gtx, &m.drafts[i])
			m.selected[i].Update(gtx)
			if m.useMemory[i].Clicked(gtx) && m.rows[i].Memory != nil && !m.rows[i].Locked {
				m.drafts[i].SetText(m.rows[i].Memory.Entry.Target)
				m.selected[i].Value = true
			}
		}
		if m.plan != nil {
			state, base := ws.ctrl.DocumentState(), m.plan.Base()
			switch {
			case state.ProjectID != base.ProjectID || state.Generation != base.Generation:
				m.clearPreview()
				m.message = ws.t("work.stale")
			case m.raw.Text() != m.previewRaw || m.query.Text() != m.previewQuery:
				m.clearPreview()
				m.message = ws.t("term.refresh")
			}
		}
		for i := range m.tabs {
			if m.tabs[i].Clicked(gtx) {
				m.tab, m.list.Position = i, layout.Position{}
			}
		}
		if m.preview.Clicked(gtx) {
			ws.previewTerminology(m)
			busy = ws.dialogTask != nil
		} else if m.apply.Clicked(gtx) && m.plan != nil {
			ws.applyTerminology(m)
			if ws.terminology != m {
				return
			}
		}
	}
	ws.modal(gtx, ws.t("term.title"), 900, 680, func(gtx layout.Context) layout.Dimensions {
		if busy {
			gtx = gtx.Disabled()
		}
		return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
			layout.Rigid(func(gtx layout.Context) layout.Dimensions { return ws.dialogField(gtx, &m.query, ws.t("term.query")) }),
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				return layout.Flex{}.Layout(gtx,
					ws.gapBtn(&m.tabs[0], ws.t("term.graph"), m.tab == 0),
					ws.gapBtn(&m.tabs[1], ws.t("term.review"), m.tab == 1),
					ws.gapBtn(&m.tabs[2], ws.t("term.conflicts"), m.tab == 2),
				)
			}),
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				text, warning := m.message, m.message != ""
				switch {
				case busy:
					text, warning = ws.t("chapter.busy"), false
				case text != "":
				case m.plan == nil:
					text = ws.t("term.help")
				default:
					scope := m.plan.Scope()
					text = fmt.Sprintf(ws.t("term.summary"), scope.SourceLanguage, scope.TargetLanguage, m.countSelected(), len(m.rows), len(m.conflicts))
				}
				return ws.dialogNote(gtx, text, warning)
			}),
			layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
				switch m.tab {
				case 1:
					if len(m.rows) == 0 {
						return ws.dialogNote(gtx, ws.t("term.empty"), false)
					}
					return material.List(ws.theme, &m.list).Layout(gtx, len(m.rows), func(gtx layout.Context, i int) layout.Dimensions {
						return ws.layoutTerminologyRow(gtx, m, i)
					})
				case 2:
					return ws.layoutTerminologyConflicts(gtx, m)
				default:
					return ws.layoutTerminologyGraph(gtx, m)
				}
			}),
		)
	}, func(gtx layout.Context) layout.Dimensions {
		return layout.Flex{Alignment: layout.Middle}.Layout(gtx,
			ws.gapBtnState(&m.preview, ws.t("search.preview"), m.plan == nil, busy),
			layout.Flexed(1, layout.Spacer{}.Layout),
			ws.gapBtn(&m.close, ws.t("dialog.cancel"), false),
			ws.gapBtnState(&m.apply, ws.t("term.apply"), m.plan != nil, busy || m.plan == nil || m.countSelected() == 0 && !m.saveGlossary.Value),
		)
	})
}

func (ws *Workstation) layoutTerminologyGraph(gtx layout.Context, m *terminologyDialog) layout.Dimensions {
	terms := m.terms
	return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
		layout.Rigid(func(gtx layout.Context) layout.Dimensions { return ws.dialogNote(gtx, ws.t("term.syntax"), false) }),
		layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			gtx.Constraints.Min.Y = min(gtx.Dp(unit.Dp(140)), gtx.Constraints.Max.Y)
			gtx.Constraints.Max.Y = gtx.Constraints.Min.Y
			return ws.terminologyEditor(gtx, &m.raw, "term.raw")
		}),
		layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			if m.plan == nil || !m.plan.GlossaryChanged() {
				gtx = gtx.Disabled()
			}
			return material.CheckBox(ws.theme, &m.saveGlossary, ws.t("term.save_graph")).Layout(gtx)
		}),
		layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
			return material.List(ws.theme, &m.list).Layout(gtx, len(terms), func(gtx layout.Context, i int) layout.Dimensions {
				t := terms[i]
				text := fmt.Sprintf(ws.t("term.pair"), t.Source, t.Target, ws.t("term.pos."+t.PartOfSpeech))
				for _, part := range []struct {
					key    string
					values []string
				}{
					{"term.alias", t.Aliases}, {"term.preferred", t.Preferred}, {"term.variants", t.Variants}, {"term.forbidden", t.Forbidden},
				} {
					if len(part.values) != 0 {
						text += "\n" + fmt.Sprintf(ws.t(part.key), strings.Join(part.values, ", "))
					}
				}
				for _, kind := range []string{"broader", "narrower", "related", "conflict"} {
					if links := t.Relations[kind]; len(links) != 0 {
						text += "\n" + fmt.Sprintf(ws.t("term.relation."+kind), strings.Join(links, ", "))
					}
				}
				if !t.Translate {
					text += "\n" + ws.t("term.keep")
				}
				return layout.Inset{Top: Space8, Bottom: Space8}.Layout(gtx, material.Body2(ws.theme, text).Layout)
			})
		}),
	)
}

func (ws *Workstation) layoutTerminologyRow(gtx layout.Context, m *terminologyDialog, i int) layout.Dimensions {
	row := m.rows[i]
	return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
		layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			if row.Locked {
				gtx = gtx.Disabled()
			}
			return material.CheckBox(ws.theme, &m.selected[i], fmt.Sprintf(ws.t("term.row"), row.PageIndex+1, row.BoxIndex+1, row.Speaker)).Layout(gtx)
		}),
		layout.Rigid(func(gtx layout.Context) layout.Dimensions { return ws.searchExcerpt(gtx, "term.source", row.Source) }),
		layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			if row.Locked {
				gtx = gtx.Disabled()
			}
			gtx.Constraints.Min.Y = min(gtx.Dp(unit.Dp(72)), gtx.Constraints.Max.Y)
			gtx.Constraints.Max.Y = gtx.Constraints.Min.Y
			return ws.terminologyEditor(gtx, &m.drafts[i], "term.draft")
		}),
		layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			var notes []string
			if row.Locked {
				notes = append(notes, ws.t("term.locked"))
			}
			for _, issue := range row.Issues {
				key := "term.unresolved"
				if issue.Kind == "forbidden" {
					key = "term.banned"
				}
				notes = append(notes, fmt.Sprintf(ws.t(key), issue.Source, issue.Target))
			}
			if row.Memory != nil {
				notes = append(notes, fmt.Sprintf(ws.t("term.memory"), row.Memory.Entry.Target, row.Memory.Score*100))
			}
			return ws.dialogNote(gtx, strings.Join(notes, "\n"), len(row.Issues) != 0)
		}),
		layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			if row.Memory == nil {
				return layout.Dimensions{}
			}
			if row.Locked {
				gtx = gtx.Disabled()
			}
			return ws.smallBtn(gtx, &m.useMemory[i], ws.t("term.use_memory"), false)
		}),
		layout.Rigid(ws.hairlineH),
	)
}

func (ws *Workstation) terminologyEditor(gtx layout.Context, editor *widget.Editor, hint string) layout.Dimensions {
	border := widget.Border{Color: ws.palette.Border, CornerRadius: unit.Dp(RadiusSm), Width: 1}
	if gtx.Focused(editor) {
		border.Color = ws.palette.Accent
	}
	return border.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
		return layout.UniformInset(Space8).Layout(gtx, material.Editor(ws.theme, editor, ws.t(hint)).Layout)
	})
}

func (ws *Workstation) layoutTerminologyConflicts(gtx layout.Context, m *terminologyDialog) layout.Dimensions {
	conflicts := m.conflicts
	if len(conflicts) == 0 {
		return ws.dialogNote(gtx, ws.t("term.no_conflicts"), false)
	}
	return material.List(ws.theme, &m.list).Layout(gtx, len(conflicts), func(gtx layout.Context, i int) layout.Dimensions {
		c := conflicts[i]
		return ws.dialogNote(gtx, fmt.Sprintf(ws.t("term.conflict"), c.Speaker, c.Source, c.Other), true)
	})
}
