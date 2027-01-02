package ui

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"gioui.org/layout"
	"gioui.org/op"
	"gioui.org/widget"
	"gioui.org/widget/material"
	"github.com/wiothemilo-lang/Nixio/internal/appcore"
)

type sessionManagerDialog struct {
	scope       appcore.SessionScope
	selected    string
	list        widget.List
	buttons     map[string]*widget.Clickable
	close, back widget.Clickable
	journal     []appcore.SessionJournalEvent
	journalOpen bool
	resetScroll bool
	message     string
	direction   widget.Editor
}

func sessionManagerCommand() CommandEntry {
	return CommandEntry{ID: "view.agent_sessions", LabelKey: "sessions.title",
		Aliases: []string{"session manager", "phien tac nhan", "エージェントセッション"},
		Enabled: func(ws *Workstation) (bool, string) {
			return ws.ctrl.SessionScope().ProjectID != "", ws.t("sessions.project")
		},
		Run: func(ws *Workstation) {
			ws.showPalette = false
			ws.sessionManager = &sessionManagerDialog{scope: ws.ctrl.SessionScope()}
		}}
}

func (m *sessionManagerDialog) resetList() {
	m.list = widget.List{}
	m.buttons = nil
	m.message = ""
	m.direction.SetText("")
}

func (ws *Workstation) sessionButton(gtx layout.Context, m *sessionManagerDialog, id, label string, action func()) layout.Dimensions {
	if m.buttons == nil {
		m.buttons = make(map[string]*widget.Clickable)
	}
	b := m.buttons[id]
	if b == nil {
		b = new(widget.Clickable)
		m.buttons[id] = b
	}
	if b.Clicked(gtx) {
		action()
		gtx.Execute(op.InvalidateCmd{})
	}
	return material.Button(ws.theme, b, label).Layout(gtx)
}

func (ws *Workstation) layoutSessionManager(gtx layout.Context) {
	m := ws.sessionManager
	if m.scope != ws.ctrl.SessionScope() || m.close.Clicked(gtx) {
		ws.dismissModal()
		return
	}
	if m.resetScroll {
		m.resetScroll = false
		m.resetList()
	}
	if m.back.Clicked(gtx) {
		ws.cancelDialogTask()
		if m.journalOpen {
			m.journalOpen, m.journal = false, nil
		} else {
			m.selected = ""
		}
		m.resetList()
	}
	m.direction.MaxLen = appcore.SessionDirectionLimit
	for {
		if _, ok := m.direction.Update(gtx); !ok {
			break
		}
	}
	rows := ws.ctrl.AgentSessions(m.scope)
	if len(rows.Live) > 0 {
		gtx.Execute(op.InvalidateCmd{At: gtx.Now.Add(time.Second)})
	}
	var body []layout.Widget
	var seen = make(map[string]bool)
	text := func(line string) { body = append(body, material.Body2(ws.theme, line).Layout) }
	button := func(id, label string, action func()) {
		seen[id] = true
		body = append(body, func(gtx layout.Context) layout.Dimensions { return ws.sessionButton(gtx, m, id, label, action) })
	}
	groups := []struct {
		key  string
		runs []appcore.AgentSession
	}{
		{"live", rows.Live}, {"review", rows.Review}, {"archive", rows.Archived},
	}
	for _, group := range groups {
		if m.selected == "" && len(group.runs) > 0 {
			text(ws.t("sessions." + group.key))
		}
		for _, run := range group.runs {
			if m.selected == "" {
				button(run.RunID, fmt.Sprintf(ws.t("sessions.item"), run.RunID, ws.t("sessions.state."+string(run.State))), func() { m.selected, m.resetScroll = run.RunID, true })
				continue
			}
			if m.selected != run.RunID {
				continue
			}
			text(fmt.Sprintf(ws.t("sessions.item"), run.RunID, ws.t("sessions.state."+string(run.State))))
			if m.journalOpen {
				break
			}
			if group.key == "review" {
				button("review:"+run.RunID, ws.t("review.open"), func() {
					if !ws.openReviewForRun(run.RunID) {
						m.message = "review.stale"
						return
					}
					ws.cancelDialogTask()
					ws.sessionManager = nil
				})
			}
			text(fmt.Sprintf(ws.t("sessions.timing"), ws.sessionElapsed(gtx.Now, run.StartedAt, run.CompletedAt)))
			b := run.Budget
			tokens := fmt.Sprint(b.MaxTotalTokens)
			if b.MaxTotalTokens == 0 {
				tokens = ws.t("sessions.unlimited")
			}
			text(fmt.Sprintf(ws.t("sessions.capacity"), b.MaxAgents, b.MaxConcurrent, run.GlobalConcurrency, b.MaxDepth))
			text(fmt.Sprintf(ws.t("sessions.budget"), b.MaxProviderCall, tokens, b.MaxStepsPerAg, b.MaxWallTime))
			control := func(key string, action appcore.AgentSessionAction, agentID string) {
				button(key+":"+agentID, ws.t("sessions."+key), func() {
					m.message = ""
					if err := ws.ctrl.ControlAgentSession(m.scope, run.RunID, action, agentID, ""); err != nil {
						m.message = "sessions.action_error"
					}
				})
			}
			if run.CanControl {
				if run.Paused {
					control("resume", appcore.SessionResume, "")
				} else {
					control("pause", appcore.SessionPause, "")
				}
				control("cancel", appcore.SessionCancel, "")
			}
			text(ws.t("sessions.stages"))
			for _, stage := range run.Stages {
				if stage.CanSteer {
					text(ws.t("sessions.direction_hint"))
					body = append(body, func(gtx layout.Context) layout.Dimensions {
						return ws.dialogField(gtx, &m.direction, ws.t("sessions.direction"))
					})
					break
				}
			}
			for _, stage := range run.Stages {
				text(fmt.Sprintf(ws.t("sessions.stage"), stage.ID, ws.t("sessions.state."+string(stage.State)), ws.sessionElapsed(gtx.Now, stage.StartedAt, stage.CompletedAt)))
				if len(stage.DependsOn) > 0 {
					text(fmt.Sprintf(ws.t("sessions.depends"), strings.Join(stage.DependsOn, ", ")))
				}
				if stage.CanCancel {
					control("cancel_agent", appcore.SessionCancelAgent, stage.AgentID)
				}
				if stage.CanSteer {
					button("steer:"+stage.AgentID, ws.t("sessions.steer"), func() {
						m.message = "sessions.action_error"
						if err := ws.ctrl.ControlAgentSession(m.scope, run.RunID, appcore.SessionSteer, stage.AgentID, m.direction.Text()); err == nil {
							m.direction.SetText("")
							m.message = "sessions.direction_queued"
						}
					})
				}
				if stage.RetryToken != "" {
					text(ws.t("sessions.retry_hint"))
					button("retry:"+stage.RetryToken, ws.t("sessions.retry"), func() {
						m.message = ""
						if err := ws.ctrl.ControlAgentSession(m.scope, run.RunID, appcore.SessionRetry, stage.AgentID, stage.RetryToken); err != nil {
							m.message = "sessions.action_error"
						}
					})
				}
			}
			ws.sessionJournalButton(m, run.RunID, button)
		}
	}
	if m.selected == "" && len(rows.Recovery) > 0 {
		text(ws.t("sessions.recovery"))
	}
	for _, row := range rows.Recovery {
		if m.selected == "" {
			button(row.RunID, fmt.Sprintf(ws.t("sessions.item"), row.RunID, ws.t("sessions.state."+row.State)), func() { m.selected, m.resetScroll = row.RunID, true })
		} else if row.RunID == m.selected {
			text(fmt.Sprintf(ws.t("sessions.item"), row.RunID, ws.t("sessions.state."+row.State)))
			text(fmt.Sprintf(ws.t("sessions.updated"), row.UpdatedAt.Local().Format(time.DateTime)))
			if !m.journalOpen {
				ws.sessionJournalButton(m, row.RunID, button)
			}
		}
	}
	if m.journalOpen {
		if len(m.journal) == 0 {
			text(ws.t("sessions.no_events"))
		}
		for _, e := range m.journal {
			text(fmt.Sprintf(ws.t("sessions.event"), e.Seq, e.At.Local().Format(time.DateTime), ws.t("sessions.event."+e.Kind), ws.t("sessions.state."+e.State)))
		}
	}
	if len(body) == 0 {
		if m.selected == "" {
			text(ws.t("sessions.empty"))
		} else {
			text(ws.t("sessions.action_error"))
		}
	}
	for id := range m.buttons {
		if !seen[id] {
			delete(m.buttons, id)
		}
	}
	m.list.Axis = layout.Vertical
	ws.modal(gtx, ws.t("sessions.title"), 690, 580, func(gtx layout.Context) layout.Dimensions {
		return material.List(ws.theme, &m.list).Layout(gtx, len(body), func(gtx layout.Context, i int) layout.Dimensions {
			return layout.Inset{Top: Space4, Bottom: Space4}.Layout(gtx, body[i])
		})
	}, func(gtx layout.Context) layout.Dimensions {
		var items []layout.FlexChild
		if m.message != "" {
			items = append(items, layout.Rigid(material.Body2(ws.theme, ws.t(m.message)).Layout))
		}
		if m.selected != "" {
			items = append(items, layout.Rigid(material.Button(ws.theme, &m.back, ws.t("sessions.back")).Layout))
		}
		items = append(items, layout.Rigid(material.Button(ws.theme, &m.close, ws.t("dialog.close")).Layout))
		return layout.Flex{Axis: layout.Vertical}.Layout(gtx, items...)
	})
}

func (ws *Workstation) sessionJournalButton(m *sessionManagerDialog, id string, button func(string, string, func())) {
	button("journal:"+id, ws.t("sessions.journal"), func() {
		ctrl, scope := ws.ctrl, m.scope
		m.message = "sessions.loading"
		startDialogTask(ws, func(ctx context.Context) ([]appcore.SessionJournalEvent, error) {
			return ctrl.AgentSessionJournal(ctx, scope, id)
		}, func(events []appcore.SessionJournalEvent, err error) {
			if ws.sessionManager != m || m.selected != id || scope != ws.ctrl.SessionScope() {
				return
			}
			m.message = ""
			if err != nil {
				m.message = "sessions.journal_error"
				if errors.Is(err, appcore.ErrSessionStale) {
					m.message = "sessions.action_error"
				}
				return
			}
			m.resetList()
			m.journal, m.journalOpen = events, true
		})
	})
}

func (ws *Workstation) sessionElapsed(now, started, completed time.Time) string {
	if started.IsZero() {
		return ws.t("sessions.state.unknown")
	}
	if completed.IsZero() {
		completed = now
	}
	return max(0, completed.Sub(started)).Round(time.Millisecond).String()
}
