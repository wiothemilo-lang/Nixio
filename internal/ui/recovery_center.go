package ui

import (
	"context"
	"errors"
	"fmt"
	"time"

	"gioui.org/io/key"
	"gioui.org/layout"
	"gioui.org/op"
	"gioui.org/widget"
	"gioui.org/widget/material"

	"github.com/wiothemilo-lang/Nixio/internal/appcore"
	"github.com/wiothemilo-lang/Nixio/internal/document"
)

type recoveryCenter struct {
	base                   document.SaveState
	rows                   []appcore.RecoveryEntry
	selected               int
	verified               *appcore.RecoverySelection
	message, warning       string
	list, details          widget.List
	buttons                map[int]*widget.Clickable
	close, reload, capture widget.Clickable
	verify, open, pin      widget.Clickable
}

func (ws *Workstation) openRecoveryCenter() {
	ws.showPalette = false
	m := &recoveryCenter{base: ws.ctrl.DocumentState()}
	m.list.Axis, m.details.Axis = layout.Vertical, layout.Vertical
	ws.recovery = m
	ws.refreshRecovery(m, "")
}

func (ws *Workstation) refreshRecovery(m *recoveryCenter, snapshotID string) {
	m.verified, m.message, m.warning = nil, "", ""
	startDialogTask(ws, ws.ctrl.ListRecovery, func(rows []appcore.RecoveryEntry, err error) {
		if ws.recovery != m {
			return
		}
		m.rows, m.buttons, m.selected = rows, make(map[int]*widget.Clickable), 0
		if err != nil {
			m.warning = ws.chapterError(err)
			if len(rows) != 0 {
				m.warning = ws.t("recovery.partial")
			}
		}
		for i, r := range rows {
			if snapshotID != "" && snapshotID == r.SnapshotID && r.ProjectID == m.base.ProjectID {
				m.selected = i
				break
			}
		}
		m.list.ScrollTo(m.selected)
		m.details.ScrollTo(0)
	})
}

func (m *recoveryCenter) selectRow(i int) {
	if i != m.selected && i >= 0 && i < len(m.rows) {
		m.selected, m.verified, m.message = i, nil, ""
		m.details.ScrollTo(0)
	}
}

func (ws *Workstation) routeRecovery(gtx layout.Context, m *recoveryCenter) {
	ctrl := ws.ctrl
	if m.reload.Clicked(gtx) {
		ws.refreshRecovery(m, "")
		return
	}
	if m.capture.Clicked(gtx) && ctrl.DocKind() != appcore.DocNone {
		base := m.base
		m.message = ""
		startDialogTask(ws, func(ctx context.Context) (string, error) {
			return ctrl.SaveRecoveryAt(ctx, base)
		}, func(id string, err error) {
			if err != nil {
				m.message = ws.chapterError(err)
			} else {
				ws.refreshRecovery(m, id)
			}
		})
		return
	}
	if len(m.rows) == 0 {
		return
	}
	for {
		ev, ok := gtx.Event(key.Filter{Name: key.NameUpArrow}, key.Filter{Name: key.NameDownArrow})
		if !ok {
			break
		}
		if k, ok := ev.(key.Event); ok && k.State == key.Press {
			delta := 1
			if k.Name == key.NameUpArrow {
				delta = -1
			}
			m.selectRow(m.selected + delta)
			m.list.ScrollTo(m.selected)
		}
	}
	item := m.rows[m.selected]
	switch {
	case m.pin.Clicked(gtx) && !item.Original:
		m.message = ""
		startDialogTask(ws, func(ctx context.Context) (bool, error) {
			return !item.Pinned, ctrl.PinRecovery(ctx, item, !item.Pinned)
		}, func(pinned bool, err error) {
			if err != nil {
				m.message = ws.chapterError(err)
			} else {
				m.rows[m.selected].Pinned = pinned
			}
		})
	case m.verify.Clicked(gtx):
		m.verified, m.message = nil, ""
		startDialogTask(ws, func(ctx context.Context) (appcore.RecoverySelection, error) {
			return ctrl.PreviewRecovery(ctx, item)
		}, func(v appcore.RecoverySelection, err error) {
			if err != nil {
				m.message = ws.chapterError(err)
			} else {
				m.verified = &v
				m.details.ScrollTo(0)
			}
		})
	case m.open.Clicked(gtx) && m.verified != nil:
		load, err := ctrl.RequestRecovery(m.base, *m.verified)
		switch {
		case errors.Is(err, appcore.ErrNeedsConfirmation):
			ws.transitionError = ""
		case err != nil:
			m.verified, m.message = nil, ws.chapterError(err)
		default:
			ws.loadChapter(load)
		}
	}
}

func (ws *Workstation) recoveryLabel(item appcore.RecoveryEntry) (string, string) {
	title := item.Title
	if title == "" {
		title = fmt.Sprintf(ws.t("recovery.untitled"), fmt.Sprintf("%.8s", item.ProjectID))
	}
	if item.Original {
		return title, ws.t("recovery.original")
	}
	kind := ws.t("recovery.snapshot")
	if item.PreUpdate {
		kind = ws.t("recovery.update")
	}
	if item.Pinned {
		kind += " · " + ws.t("recovery.pinned")
	}
	return title, kind + " · " + time.UnixMilli(item.UpdatedAt).Local().Format(time.DateTime)
}

func (ws *Workstation) recoveryRows(gtx layout.Context, m *recoveryCenter) layout.Dimensions {
	return material.List(ws.theme, &m.list).Layout(gtx, len(m.rows), func(gtx layout.Context, i int) layout.Dimensions {
		b := m.buttons[i]
		if b == nil {
			b = new(widget.Clickable)
			m.buttons[i] = b
		}
		if b.Clicked(gtx) && ws.dialogTask == nil {
			m.selectRow(i)
			gtx.Execute(op.InvalidateCmd{})
		}
		title, kind := ws.recoveryLabel(m.rows[i])
		return layout.Inset{Right: Space8, Bottom: Space4}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
			gtx.Constraints.Min.X = gtx.Constraints.Max.X
			return ws.smallBtn(gtx, b, fmt.Sprintf("%.42s\n%s", title, kind), i == m.selected)
		})
	})
}

func (ws *Workstation) recoveryDetails(gtx layout.Context, m *recoveryCenter) layout.Dimensions {
	item := m.rows[m.selected]
	title, kind := ws.recoveryLabel(item)
	hint := ws.t("recovery.copy_hint")
	if item.Original {
		hint = ws.t("recovery.file_hint")
	}
	lines := []string{title, kind}
	if v := m.verified; v != nil {
		if item.Original {
			lines = append(lines, time.UnixMilli(v.UpdatedAt).Local().Format(time.DateTime))
		}
		lines = append(lines, fmt.Sprintf(ws.t("recovery.details"), v.PageCount, v.Version, v.Size), "SHA-256\n"+v.SHA256)
	} else if !item.Original {
		lines = append(lines, fmt.Sprintf("%.2f MiB", float64(item.Size)/(1<<20)))
	}
	lines = append(lines, hint)
	return material.List(ws.theme, &m.details).Layout(gtx, len(lines), func(gtx layout.Context, i int) layout.Dimensions {
		return layout.Inset{Bottom: Space8}.Layout(gtx, material.Body2(ws.theme, lines[i]).Layout)
	})
}

func (ws *Workstation) layoutRecoveryCenter(gtx layout.Context, state document.SaveState) {
	m := ws.recovery
	if m.close.Clicked(gtx) {
		ws.dismissModal()
		return
	}
	if ws.dialogTask == nil {
		ws.routeRecovery(gtx, m)
	}
	busy, active := ws.dialogTask != nil, ws.ctrl.DocKind() != appcore.DocNone
	ws.modal(gtx, ws.t("recovery.title"), 810, 545, func(gtx layout.Context) layout.Dimensions {
		if busy {
			gtx = gtx.Disabled()
		}
		return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				if !active {
					return layout.Dimensions{}
				}
				manual := ws.t("status.dirty")
				if ws.ctrl.DocKind() == appcore.DocFile && !state.Dirty {
					manual = ws.t("status.saved")
				}
				return layout.Flex{Alignment: layout.Middle}.Layout(gtx,
					layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
						return ws.dialogNote(gtx, fmt.Sprintf(ws.t("recovery.manual"), manual, state.SavedRevision)+"\n"+
							fmt.Sprintf(ws.t("memory.recovery"), ws.t("recovery."+state.RecoveryStatus), state.RecoveredRevision), false)
					}),
					ws.gapBtnState(&m.capture, ws.t("recovery.create"), false, busy || !m.base.SameRevision(state)),
				)
			}),
			layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
				if len(m.rows) == 0 {
					if busy || m.warning != "" {
						return layout.Dimensions{}
					}
					return layout.Center.Layout(gtx, material.Body2(ws.theme, ws.t("recovery.empty")).Layout)
				}
				return layout.Flex{}.Layout(gtx,
					layout.Flexed(.45, func(gtx layout.Context) layout.Dimensions { return ws.recoveryRows(gtx, m) }),
					layout.Flexed(.55, func(gtx layout.Context) layout.Dimensions { return ws.recoveryDetails(gtx, m) }),
				)
			}),
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				return ws.dialogNote(gtx, fmt.Sprintf(ws.t("recovery.limits"), appcore.RecoverySnapshotLimit, appcore.RecoverySnapshotBytes>>20,
					appcore.RecoveryUpdateLimit, appcore.RecoveryUpdateBytes>>20), false)
			}),
			layout.Rigid(func(gtx layout.Context) layout.Dimensions {
				switch {
				case busy:
					return ws.dialogNote(gtx, ws.t("chapter.busy"), false)
				case m.message != "":
					return ws.dialogNote(gtx, m.message, true)
				case m.warning != "":
					return ws.dialogNote(gtx, m.warning, true)
				}
				return layout.Dimensions{}
			}),
		)
	}, func(gtx layout.Context) layout.Dimensions {
		buttons := []layout.FlexChild{ws.gapBtn(&m.close, ws.t("dialog.close"), false), ws.gapBtnState(&m.reload, ws.t("recovery.reload"), false, busy), layout.Flexed(1, layout.Spacer{}.Layout)}
		if len(m.rows) > 0 {
			item := m.rows[m.selected]
			open := ws.t("recovery.open")
			if !item.Original {
				open = ws.t("recovery.restore")
				pin := ws.t("recovery.pin")
				if item.Pinned {
					pin = ws.t("recovery.unpin")
				}
				buttons = append(buttons, ws.gapBtnState(&m.pin, pin, false, busy))
			}
			if m.verified == nil {
				buttons = append(buttons, ws.gapBtnState(&m.verify, ws.t("recovery.verify"), true, busy))
			} else {
				buttons = append(buttons, ws.gapBtnState(&m.open, open, true, busy))
			}
		}
		return layout.Flex{Alignment: layout.Middle}.Layout(gtx, buttons...)
	})
}
