package ui

import (
	"errors"
	"fmt"
	"strings"

	"gioui.org/layout"
	"gioui.org/widget"
	"gioui.org/widget/material"

	"github.com/wiothemilo-lang/Nixio/internal/appcore"
	"github.com/wiothemilo-lang/Nixio/internal/document"
)

type reviewInbox struct {
	state                                  document.SaveState
	batches                                []appcore.ReviewProposal
	index                                  int
	draft                                  *appcore.ReviewDraft
	filter                                 widget.Editor
	list                                   widget.List
	groups                                 []*reviewTarget
	visible                                []reviewRow
	query                                  string
	filterReady                            bool
	alternatives                           map[string]int
	previous, next, accept, reject, cancel widget.Clickable
}

type reviewTarget struct {
	label  string
	choose widget.Bool
	hunks  []*reviewHunk
}

type reviewHunk struct {
	opID, conflictID                     string
	option                               int
	label, before, after, source, search string
	choose                               widget.Bool
}

type reviewRow struct {
	target *reviewTarget
	hunk   *reviewHunk
}

func (ws *Workstation) openReviewInbox() {
	ws.openReviewForRun("")
}

// The list can change between drawing a session button and receiving its
// click. A missing run must never fall through to another user's decision.
func (ws *Workstation) openReviewForRun(id string) bool {
	m := &reviewInbox{state: ws.ctrl.DocumentState(), batches: ws.ctrl.ReviewInboxBatches()}
	if id != "" {
		for m.index < len(m.batches) && m.batches[m.index].RunID != id {
			m.index++
		}
		if m.index == len(m.batches) {
			return false
		}
	}
	m.filter.SingleLine = true
	m.list.Axis = layout.Vertical
	if len(m.batches) != 0 {
		ws.loadReviewProposal(m, m.index)
	}
	ws.reviewInbox = m
	return true
}

func (ws *Workstation) loadReviewProposal(m *reviewInbox, index int) {
	m.index = index
	m.groups, m.visible = nil, nil
	m.alternatives = make(map[string]int)
	m.filterReady = false
	draft, patch, err := ws.ctrl.OpenReviewDraft(m.batches[index].BatchID)
	m.draft = draft
	if err != nil {
		return
	}

	type targetKey struct{ page, entity string }
	type targetLocation struct{ page, frame int }
	locations := make(map[targetKey]targetLocation)
	pages := make(map[string]int)
	for pi, page := range ws.ctrl.Snapshot().Project.Pages {
		pid := document.PageKey(page)
		pages[pid] = pi + 1
		for bi, box := range page.Boxes {
			locations[targetKey{pid, document.BoxKey(box)}] = targetLocation{pi + 1, bi + 1}
		}
	}
	byTarget := make(map[targetKey]*reviewTarget)
	add := func(op appcore.ReviewHunk, conflict string, option int, selected bool) {
		key := targetKey{op.PageID, op.EntityID}
		if op.EntityID == "" {
			key.entity = op.Field
		}
		group := byTarget[key]
		if group == nil {
			var label string
			switch pos, ok := locations[key]; {
			case ok:
				label = ws.reviewText("review.frame", pos.page, pos.frame)
			case op.PageID == "":
				label = ws.reviewText("review.chapter", key.entity)
			case pages[op.PageID] > 0:
				label = ws.reviewText("review.page", pages[op.PageID], key.entity)
			default:
				label = ws.reviewText("review.target", key.entity)
			}
			group = &reviewTarget{label: label}
			byTarget[key] = group
			m.groups = append(m.groups, group)
		}
		label := ws.reviewOpLabel(op)
		if conflict != "" {
			label = ws.reviewText("review.option", option+1) + " · " + label
		}
		before, after := op.BeforeText, op.AfterText
		if len(op.BeforeJSON) == 0 {
			before = ws.t("review.absent")
		}
		if len(op.AfterJSON) == 0 {
			after = ws.t("review.absent")
		}
		source := ws.reviewSource(op)
		h := &reviewHunk{opID: op.OpID, conflictID: conflict, option: option, label: label,
			before: ws.reviewText("review.before", before), after: ws.reviewText("review.after", after), source: source,
			search: foldText(strings.Join([]string{group.label, key.entity, op.PageID, op.Field, string(op.Kind), label, before, after, source}, " "))}
		h.choose.Value = selected
		group.hunks = append(group.hunks, h)
	}
	for _, op := range patch.Ops {
		add(op, "", 0, op.Accepted)
	}
	for _, conflict := range patch.Conflicts {
		if conflict.SelectedIndex >= 0 {
			m.alternatives[conflict.GroupID] = conflict.SelectedIndex
		}
		for i, op := range conflict.Alternatives {
			add(op, conflict.GroupID, i, i == conflict.SelectedIndex)
		}
	}
}

func (ws *Workstation) reviewText(key string, args ...any) string {
	return fmt.Sprintf(ws.t(key), args...)
}

func (ws *Workstation) reviewSource(op appcore.ReviewHunk) string {
	sources := op.MergedFrom
	if len(sources) == 0 {
		sources = []appcore.ReviewSource{op.Provenance}
	}
	labels := make([]string, 0, len(sources))
	seen := make(map[string]bool)
	value := func(s string) string {
		if s != "" {
			return s
		}
		return ws.t("review.unknown")
	}
	for _, p := range sources {
		stage := value(p.Stage)
		switch p.Stage {
		case "ocr", "translate", "letter", "proof", "export_dry_run":
			stage = ws.t("review.stage." + p.Stage)
		}
		label := ws.reviewText("review.source", stage, value(p.AgentID), value(p.TaskID), value(p.Role))
		if !seen[label] {
			labels = append(labels, label)
			seen[label] = true
		}
	}
	return strings.Join(labels, "\n")
}

func (ws *Workstation) reviewOpLabel(op appcore.ReviewHunk) string {
	var key string
	switch op.Kind {
	case appcore.ReviewUpdateBox:
		key = "review.update_box"
		if op.Field == "text" {
			return ws.t("review.text")
		}
	case appcore.ReviewAddBox:
		return ws.t("review.add_box")
	case appcore.ReviewDeleteBox:
		return ws.t("review.delete_box")
	case appcore.ReviewUpdateLayer:
		key = "review.layer"
	case appcore.ReviewSetSetting:
		key = "review.setting"
	case appcore.ReviewRecordQA:
		return ws.t("review.qa")
	case appcore.ReviewAddRetouchStroke:
		return ws.t("review.retouch")
	default:
		key = "review.change"
	}
	if op.Field == "" {
		return ws.t(key)
	}
	return ws.t(key) + " · " + op.Field
}

func (m *reviewInbox) filterRows() {
	query := foldText(strings.TrimSpace(m.filter.Text()))
	if m.filterReady && m.query == query {
		return
	}
	m.filterReady, m.query = true, query
	m.list.Position = layout.Position{}
	m.visible = m.visible[:0]
	for _, group := range m.groups {
		start := len(m.visible)
		for _, h := range group.hunks {
			if strings.Contains(h.search, query) {
				if len(m.visible) == start {
					m.visible = append(m.visible, reviewRow{target: group})
				}
				m.visible = append(m.visible, reviewRow{target: group, hunk: h})
			}
		}
	}
}

func (m *reviewInbox) selection() map[string]bool {
	ops := make(map[string]bool)
	for _, group := range m.groups {
		for _, h := range group.hunks {
			if h.conflictID == "" && h.choose.Value {
				ops[h.opID] = true
			}
		}
	}
	return ops
}

func (m *reviewInbox) updateSelection(gtx layout.Context) {
	for _, group := range m.groups {
		if group.choose.Update(gtx) {
			for _, h := range group.hunks {
				if h.conflictID == "" {
					h.choose.Value = group.choose.Value
				}
				if h.conflictID != "" && !group.choose.Value {
					delete(m.alternatives, h.conflictID)
				}
			}
		}
		for _, h := range group.hunks {
			if h.choose.Update(gtx) && h.conflictID != "" {
				if h.choose.Value {
					m.alternatives[h.conflictID] = h.option
				} else {
					delete(m.alternatives, h.conflictID)
				}
			}
		}
		all, hasOrdinary := true, false
		for _, h := range group.hunks {
			if h.conflictID != "" {
				option, chosen := m.alternatives[h.conflictID]
				h.choose.Value = chosen && option == h.option
			} else {
				hasOrdinary, all = true, all && h.choose.Value
			}
		}
		group.choose.Value = hasOrdinary && all
	}
}

func (ws *Workstation) layoutReviewInbox(gtx layout.Context, state document.SaveState) {
	m := ws.reviewInbox
	if m.cancel.Clicked(gtx) {
		ws.reviewInbox = nil
		return
	}
	if m.previous.Clicked(gtx) && m.index > 0 {
		ws.loadReviewProposal(m, m.index-1)
	}
	if m.next.Clicked(gtx) && m.index+1 < len(m.batches) {
		ws.loadReviewProposal(m, m.index+1)
	}
	m.updateSelection(gtx)
	ops := m.selection()
	count := len(ops) + len(m.alternatives)
	if m.draft != nil && m.accept.Clicked(gtx) && count != 0 {
		res, err := ws.ctrl.AcceptReviewDraft(m.draft, ops, m.alternatives)
		switch {
		case err == nil || (errors.Is(err, document.ErrNoOp) && res.Conflicted > 0):
			ws.statusMsg = ws.reviewText("review.result", res.Applied, res.Conflicted)
		case errors.Is(err, document.ErrNoOp):
			ws.statusMsg = ws.t("review.no_change")
		case appcore.IsStaleReview(err):
			ws.statusMsg = ws.t("review.stale")
		default:
			ws.statusMsg = ws.t("review.failed")
		}
		ws.reviewInbox = nil
		return
	}
	if m.draft != nil && m.reject.Clicked(gtx) {
		ws.statusMsg = ws.t("review.stale")
		if ws.ctrl.RejectReviewDraft(m.draft) {
			ws.statusMsg = ws.t("review.rejected")
		}
		ws.reviewInbox = nil
		return
	}
	m.filterRows()
	ws.modal(gtx, ws.t("review.title"), 790, 660, func(gtx layout.Context) layout.Dimensions {
		if len(m.batches) == 0 {
			return ws.dialogNote(gtx, ws.t("review.empty"), false)
		}
		b := m.batches[m.index]
		return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
			layout.Rigid(material.Body1(ws.theme, ws.reviewText("review.batch", m.index+1, len(m.batches), b.Title)).Layout),
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				if len(m.batches) < 2 {
					return layout.Dimensions{}
				}
				return layout.Flex{}.Layout(gtx, ws.gapBtnState(&m.previous, ws.t("review.previous"), false, m.index == 0),
					ws.gapBtnState(&m.next, ws.t("review.next"), false, m.index+1 == len(m.batches)))
			}),
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				if m.draft == nil {
					return ws.dialogNote(gtx, ws.t("review.stale"), true)
				}
				if state.Revision != b.BaseRevision {
					return ws.dialogNote(gtx, ws.t("review.revised"), true)
				}
				return layout.Dimensions{}
			}),
			layout.Rigid(ws.reviewFilter(m)),
			layout.Rigid(material.Caption(ws.theme, ws.reviewText("review.selected", count)).Layout),
			layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
				if m.draft == nil {
					return layout.Dimensions{}
				}
				if len(m.visible) == 0 {
					return ws.dialogNote(gtx, ws.t("review.no_match"), false)
				}
				return material.List(ws.theme, &m.list).Layout(gtx, len(m.visible), func(gtx layout.Context, index int) layout.Dimensions {
					return ws.layoutReviewRow(gtx, m.visible[index])
				})
			}),
		)
	}, func(gtx layout.Context) layout.Dimensions {
		return layout.Flex{}.Layout(gtx, ws.gapBtnState(&m.accept, ws.t("review.accept"), true, m.draft == nil || count == 0),
			ws.gapBtnState(&m.reject, ws.t("review.reject"), false, m.draft == nil), ws.gapBtn(&m.cancel, ws.t("dialog.cancel"), false))
	})
}

func (ws *Workstation) reviewFilter(m *reviewInbox) layout.Widget {
	return func(gtx layout.Context) layout.Dimensions {
		if m.draft == nil {
			return layout.Dimensions{}
		}
		return layout.UniformInset(Space8).Layout(gtx, material.Editor(ws.theme, &m.filter, ws.t("review.filter")).Layout)
	}
}

func (ws *Workstation) layoutReviewRow(gtx layout.Context, row reviewRow) layout.Dimensions {
	if row.hunk == nil {
		for _, h := range row.target.hunks {
			if h.conflictID == "" {
				return material.CheckBox(ws.theme, &row.target.choose, row.target.label).Layout(gtx)
			}
		}
		return material.Body1(ws.theme, row.target.label).Layout(gtx)
	}
	h := row.hunk
	return layout.Inset{Left: Space16, Bottom: Space8}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
		return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
			layout.Rigid(material.CheckBox(ws.theme, &h.choose, h.label).Layout),
			layout.Rigid(material.Caption(ws.theme, h.before).Layout),
			layout.Rigid(material.Caption(ws.theme, h.after).Layout),
			layout.Rigid(material.Caption(ws.theme, h.source).Layout),
		)
	})
}
