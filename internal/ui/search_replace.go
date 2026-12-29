package ui

import (
	"context"
	"errors"
	"fmt"

	"gioui.org/layout"
	"gioui.org/widget"
	"gioui.org/widget/material"

	"github.com/wiothemilo-lang/Nixio/internal/appcore"
	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

var searchScopes = [...]struct {
	scope document.SearchScope
	label string
}{
	{document.SearchTranslation, "search.translation"},
	{document.SearchSource, "search.source"},
	{document.SearchNotes, "search.notes"},
}

type searchDialog struct {
	find, replace         widget.Editor
	regex, matchCase      widget.Bool
	scopes                [len(searchScopes)]widget.Clickable
	preview, apply, close widget.Clickable
	scope                 document.SearchScope
	query                 document.SearchQuery
	plan                  *document.SearchPreview
	hits                  []document.SearchHit
	selected              []widget.Bool
	list                  widget.List
	message               string
}

func (ws *Workstation) openSearchDialog() {
	if ws.ctrl.DocKind() == appcore.DocNone || ws.ctrl.HasPendingTransition() || ws.showCloseDlg || ws.importer != nil || ws.search != nil {
		return
	}
	ws.search = &searchDialog{scope: document.SearchTranslation, list: widget.List{List: layout.List{Axis: layout.Vertical}}}
}

func (m *searchDialog) criteria() document.SearchQuery {
	return document.SearchQuery{Scope: m.scope, Pattern: m.find.Text(), Replacement: m.replace.Text(), Regex: m.regex.Value, CaseSensitive: m.matchCase.Value}
}

func (m *searchDialog) clearPreview() {
	m.plan, m.hits, m.selected = nil, nil, nil
	m.list.Position = layout.Position{}
}

func (m *searchDialog) countSelected() int {
	n := 0
	for i := range m.selected {
		if m.selected[i].Value {
			n++
		}
	}
	return n
}

func (ws *Workstation) searchError(err error) string {
	switch {
	case errors.Is(err, context.Canceled):
		return ws.t("work.cancelled")
	case errors.Is(err, domain.ErrStaleRevision):
		return ws.t("work.stale")
	case errors.Is(err, domain.ErrLayerLocked):
		return ws.t("search.locked")
	case errors.Is(err, document.ErrSearchPattern):
		return ws.t("search.invalid")
	case errors.Is(err, document.ErrSearchLimit):
		return ws.t("search.limit")
	case errors.Is(err, document.ErrSearchEncoding):
		return ws.t("search.invalid_text")
	case errors.Is(err, errDialogBusy):
		return ws.t("chapter.busy")
	default:
		return ws.t("search.failed")
	}
}

func (ws *Workstation) previewSearch(m *searchDialog) {
	m.clearPreview()
	m.message = ""
	base, query := ws.ctrl.DocumentState(), m.criteria()
	m.query = query
	startDialogTask(ws, func(ctx context.Context) (*document.SearchPreview, error) {
		return ws.ctrl.PreviewSearchReplace(ctx, base, query)
	}, func(plan *document.SearchPreview, err error) {
		if ws.search != m {
			return
		}
		if err == nil && !base.SameRevision(ws.ctrl.DocumentState()) {
			err = domain.ErrStaleRevision
		}
		if err != nil {
			m.message = ws.searchError(err)
			return
		}
		m.plan, m.hits = plan, plan.Hits()
		m.selected = make([]widget.Bool, len(m.hits))
		for i := range m.selected {
			m.selected[i].Value = true
		}
	})
}

func (ws *Workstation) applySearch(m *searchDialog) {
	var indices []int
	for i := range m.selected {
		if m.selected[i].Value {
			indices = append(indices, i)
		}
	}
	if len(indices) == 0 {
		return
	}
	token, err := ws.ctrl.ApplySearchReplace(ws.runContext(), m.plan, indices)
	if err != nil {
		m.clearPreview()
		m.message = ws.searchError(err)
		return
	}
	if token.ID != "" {
		ws.syncedBox = ""
		ws.statusMsg = ws.t("search.applied")
	} else {
		ws.statusMsg = ws.t("search.unchanged")
	}
	ws.dismissModal()
}

func (ws *Workstation) layoutSearchDialog(gtx layout.Context) {
	m := ws.search
	if m.close.Clicked(gtx) {
		ws.dismissModal()
		return
	}
	busy := ws.dialogTask != nil
	if !busy {
		// Consume editor and checkbox input before validating or applying a plan.
		for _, editor := range []*widget.Editor{&m.find, &m.replace} {
			for {
				if _, ok := editor.Update(gtx); !ok {
					break
				}
			}
		}
		for i, s := range searchScopes {
			if m.scopes[i].Clicked(gtx) {
				m.scope = s.scope
			}
		}
		m.regex.Update(gtx)
		m.matchCase.Update(gtx)
		for i := range m.selected {
			m.selected[i].Update(gtx)
		}
		criteria := m.criteria()
		switch {
		case m.plan != nil && !m.plan.Base().SameRevision(ws.ctrl.DocumentState()):
			m.clearPreview()
			m.message = ws.t("work.stale")
		case m.plan != nil && m.query != criteria:
			m.clearPreview()
			m.message = ws.t("search.refresh")
		case m.query != criteria:
			m.message = ""
		}
		m.query = criteria
		if m.preview.Clicked(gtx) {
			ws.previewSearch(m)
			busy = ws.dialogTask != nil
		} else if m.apply.Clicked(gtx) && m.plan != nil {
			ws.applySearch(m)
			if ws.search != m {
				return
			}
		}
	}
	ws.modal(gtx, ws.t("search.title"), 780, 610, func(gtx layout.Context) layout.Dimensions {
		if busy {
			gtx = gtx.Disabled()
		}
		return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				return ws.dialogField(gtx, &m.find, ws.t("search.find"))
			}),
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				return layout.Inset{Top: Space4}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
					return ws.dialogField(gtx, &m.replace, ws.t("search.replacement"))
				})
			}),
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				children := make([]layout.FlexChild, 0, len(searchScopes))
				for i, s := range searchScopes {
					children = append(children, ws.gapBtn(&m.scopes[i], ws.t(s.label), m.scope == s.scope))
				}
				return layout.Inset{Top: Space8}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
					return layout.Flex{}.Layout(gtx, children...)
				})
			}),
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				return layout.Flex{}.Layout(gtx,
					layout.Rigid(material.CheckBox(ws.theme, &m.regex, ws.t("search.regex")).Layout),
					layout.Rigid(material.CheckBox(ws.theme, &m.matchCase, ws.t("search.case")).Layout),
				)
			}),
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				text, warning := m.message, m.message != ""
				switch {
				case busy:
					text, warning = ws.t("chapter.busy"), false
				case text != "":
				case m.plan == nil:
					text = ws.t("search.help")
				case len(m.hits) == 0:
					text = ws.t("search.none")
				default:
					text = fmt.Sprintf(ws.t("search.count"), m.countSelected(), len(m.hits))
				}
				if m.plan != nil && m.plan.SkippedLocked() > 0 {
					text += " " + fmt.Sprintf(ws.t("search.locked_count"), m.plan.SkippedLocked())
				}
				return ws.dialogNote(gtx, text, warning)
			}),
			layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
				return material.List(ws.theme, &m.list).Layout(gtx, len(m.hits), func(gtx layout.Context, i int) layout.Dimensions {
					return ws.layoutSearchHit(gtx, m.hits[i], &m.selected[i])
				})
			}),
		)
	}, func(gtx layout.Context) layout.Dimensions {
		return layout.Flex{Alignment: layout.Middle}.Layout(gtx,
			ws.gapBtnState(&m.preview, ws.t("search.preview"), m.plan == nil, busy),
			layout.Flexed(1, layout.Spacer{}.Layout),
			ws.gapBtn(&m.close, ws.t("dialog.cancel"), false),
			ws.gapBtnState(&m.apply, ws.t("search.apply"), m.plan != nil, busy || m.plan == nil || m.countSelected() == 0),
		)
	})
}

func (ws *Workstation) layoutSearchHit(gtx layout.Context, hit document.SearchHit, selected *widget.Bool) layout.Dimensions {
	label := fmt.Sprintf(ws.t("search.row"), hit.PageIndex+1, hit.BoxIndex+1, hit.Matches)
	return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
		layout.Rigid(material.CheckBox(ws.theme, selected, label).Layout),
		layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			return ws.searchExcerpt(gtx, "search.before", hit.Before)
		}),
		layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			return ws.searchExcerpt(gtx, "search.after", hit.After)
		}),
		layout.Rigid(ws.hairlineH),
	)
}

func (ws *Workstation) searchExcerpt(gtx layout.Context, key, text string) layout.Dimensions {
	if text == "" {
		text = ws.t("search.empty")
	}
	label := material.Body2(ws.theme, fmt.Sprintf(ws.t(key), text))
	label.MaxLines = 3
	return layout.Inset{Left: Space16, Bottom: Space4}.Layout(gtx, label.Layout)
}
