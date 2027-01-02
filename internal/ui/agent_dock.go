package ui

import (
	"errors"
	"fmt"
	"strconv"
	"strings"

	"gioui.org/layout"
	"gioui.org/unit"
	"gioui.org/widget"
	"gioui.org/widget/material"

	"github.com/wiothemilo-lang/Nixio/internal/agent"
	"github.com/wiothemilo-lang/Nixio/internal/agent/orchestrator"
	"github.com/wiothemilo-lang/Nixio/internal/appcore"
	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/provider"
)

func (ws *Workstation) permissionLabel(mode agent.PermissionMode) string {
	switch mode {
	case agent.ModeAskReadOnly:
		return ws.t("chat.perm_ask")
	case agent.ModePlan:
		return ws.t("chat.perm_plan")
	case agent.ModeApproved:
		return ws.t("chat.perm_apply")
	default:
		return ws.t("chat.perm_propose")
	}
}

func (ws *Workstation) crewPresetLabel(p orchestrator.CrewPreset) string {
	switch p {
	case orchestrator.PresetLetterAndProof:
		return ws.t("chat.preset_letter_proof")
	case orchestrator.PresetFullChapter:
		return ws.t("chat.preset_full_chapter")
	default:
		return ws.t("chat.preset_translate")
	}
}

const (
	chatLineLimit = 120
	chatByteLimit = 1 << 20
)

// Both sides of the frame boundary are bounded, including failed submissions
// that have no supervisor event to trigger a later trim.
func appendChat(log []string, lines ...string) []string {
	log = append(log, lines...)
	keep, size := len(log), 0
	for keep > 0 && len(log)-keep < chatLineLimit {
		// Account for the line breaks between displayed entries as well as
		// the UTF-8 payload, so the complete transcript fits the byte cap.
		next := size + len(log[keep-1])
		if keep < len(log) {
			next++
		}
		if next > chatByteLimit {
			break
		}
		keep--
		size = next
	}
	if keep > 0 {
		n := copy(log, log[keep:])
		clear(log[n:])
		log = log[:n]
	}
	return log
}

func (ws *Workstation) resetChatLog() {
	ws.asyncMu.Lock()
	ws.pendingChatLines = nil
	ws.pendingStatusMsg, ws.pendingStatusKey = "", ""
	ws.asyncMu.Unlock()
	ws.chatList.Position = layout.Position{}
	ws.chatLog = nil
}

// Recheck the run under the queue lock. A document switch clears this queue
// after retiring the run; a callback delayed past that reset cannot refill it.
func (ws *Workstation) pushAsyncChatLine(runID, line, status, statusKey string) {
	ws.asyncMu.Lock()
	if runID != ws.ctrl.ActiveRunID() || ws.runContext().Err() != nil {
		ws.asyncMu.Unlock()
		return
	}
	if line != "" {
		ws.pendingChatLines = appendChat(ws.pendingChatLines, appcore.ChatPreview(line))
	}
	if status != "" || statusKey != "" {
		ws.pendingStatusMsg = status
		ws.pendingStatusKey = statusKey
	}
	ws.asyncMu.Unlock()
	if win := ws.win.Load(); win != nil {
		win.Invalidate()
	}
}

// drainAsyncEvents merges background agent/job notifications cleanly on the Gio UI goroutine before layout.
func (ws *Workstation) drainAsyncEvents() {
	ws.asyncMu.Lock()
	events := ws.pageEvents
	ws.pageEvents = nil
	lines := ws.pendingChatLines
	ws.pendingChatLines = nil
	st, statusKey := ws.pendingStatusMsg, ws.pendingStatusKey
	ws.pendingStatusMsg, ws.pendingStatusKey = "", ""
	ws.asyncMu.Unlock()

	for _, e := range events {
		ws.finishPageJob(e)
	}
	if len(lines) > 0 {
		ws.chatLog = appendChat(ws.chatLog, lines...)
	}
	if statusKey != "" {
		ws.statusMsg = ws.t(statusKey)
	} else if st != "" {
		ws.statusMsg = st
	}
}

// layoutAgentDock renders the collapsible Harness v4 & Multi-Agent dock (CLOSED by default on first run; Section VIII).
func (ws *Workstation) layoutAgentDock(gtx layout.Context, snap document.Snapshot) layout.Dimensions {
	if !ws.showChat {
		return layout.Dimensions{}
	}
	cfg := ws.ctrl.AIConfig()
	provLabel := ws.t("provider.title")
	effLabel := ws.t("provider.effort." + cfg.Effort)
	demoLbl := ws.t("chat.demo_off")
	if cfg.DemoMode {
		demoLbl = ws.t("chat.demo_on")
	}
	crewLbl := ws.t("chat.crew_off")
	if cfg.CrewMode {
		crewLbl = ws.t("chat.crew_on")
	}

	runSnap, hasRun := ws.ctrl.ActiveRunSnapshot()
	runActive := hasRun && !runSnap.State.IsTerminal()
	batches := ws.ctrl.ReviewInboxBatches()
	legacyPending := ws.ctrl.PendingReview()
	recoverable := ws.ctrl.RecoverableRuns()

	return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
		layout.Rigid(ws.hairlineH),
		// Header with real tool count and active run status pill (real task counts, never fake percentage)
		layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			return layout.Inset{Top: Space8, Bottom: Space4}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
				activeTools, allTools := ws.ctrl.ToolCounts()
				title := fmt.Sprintf("%s (%d/%d)", ws.t("panel.chat"), activeTools, allTools)
				if hasRun {
					if runSnap.Metrics.TasksTotal > 0 {
						title = fmt.Sprintf("%s · %s (%d/%d)", title, runSnap.State, runSnap.Metrics.TasksCompleted, runSnap.Metrics.TasksTotal)
					} else {
						title = fmt.Sprintf("%s · %s", title, runSnap.State)
					}
				}
				return material.Body1(ws.theme, title).Layout(gtx)
			})
		}),
		// Honest key storage notice
		layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			vKey := "chat.vault_session"
			if ws.ctrl.CredentialStorageMode() == string(provider.VaultModeOSKeyring) {
				vKey = "chat.vault_keyring"
			}
			lbl := material.Caption(ws.theme, ws.t(vKey))
			lbl.Color = ws.palette.TextMuted
			return lbl.Layout(gtx)
		}),
		layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			text := string(cfg.Provider) + " · " + cfg.Model
			if cfg.Provider == "" {
				text = ws.t("provider.unavailable")
			}
			label := material.Caption(ws.theme, text)
			label.MaxLines = 1
			return label.Layout(gtx)
		}),
		layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			return layout.Inset{Top: Space4, Bottom: Space4}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
				return layout.Flex{Axis: layout.Horizontal}.Layout(gtx,
					ws.gapBtn(&ws.btnProvider, provLabel, false),
					ws.gapBtn(&ws.btnEffort, effLabel, false),
				)
			})
		}),
		layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			return layout.Inset{Bottom: Space4}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
				return layout.Flex{Axis: layout.Horizontal}.Layout(gtx,
					ws.gapBtn(&ws.btnPermMode, ws.permissionLabel(cfg.Permission), false),
					ws.gapBtn(&ws.btnCrewToggle, crewLbl, cfg.CrewMode),
				)
			})
		}),
		// Row 2: Demo mode + optional Crew preset & quick launch
		layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			return layout.Inset{Bottom: Space4}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
				if cfg.CrewMode {
					return layout.Flex{Axis: layout.Horizontal}.Layout(gtx,
						ws.gapBtn(&ws.btnCrewPreset, ws.crewPresetLabel(cfg.CrewPreset), false),
						ws.gapBtnState(&ws.btnRunCrew, ws.t("chat.run_crew"), true, runActive || snap.Project == nil || len(snap.Project.Pages) == 0),
					)
				}
				return ws.smallBtn(gtx, &ws.btnDemoToggle, demoLbl, cfg.DemoMode)
			})
		}),
		// Inline Approval Card (HIGH PRIORITY — never buried off-screen; M08/M17/Section VIII)
		layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			if !hasRun || len(runSnap.PendingApprovals) == 0 {
				return layout.Dimensions{}
			}
			ap := runSnap.PendingApprovals[0]
			return layout.Inset{Top: Space4, Bottom: Space8}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
				return widget.Border{Color: ws.palette.Warning, CornerRadius: unit.Dp(RadiusSm), Width: unit.Dp(1)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
					return layout.UniformInset(Space8).Layout(gtx, func(gtx layout.Context) layout.Dimensions {
						return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
							layout.Rigid(func(gtx layout.Context) layout.Dimensions {
								lbl := material.Body2(ws.theme, fmt.Sprintf("⚠ %s (%s)", ws.t("chat.approval_title"), ap.Risk))
								lbl.Color = ws.palette.Warning
								return lbl.Layout(gtx)
							}),
							layout.Rigid(func(gtx layout.Context) layout.Dimensions {
								info := fmt.Sprintf("%s · %s · #%s", ap.ToolName, ap.Scope, ap.ArgsDigest[:minIntUI(8, len(ap.ArgsDigest))])
								lbl := material.Caption(ws.theme, info)
								lbl.Color = ws.palette.TextMuted
								return lbl.Layout(gtx)
							}),
							layout.Rigid(func(gtx layout.Context) layout.Dimensions {
								return layout.Inset{Top: Space4}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
									return layout.Flex{Axis: layout.Horizontal}.Layout(gtx,
										ws.gapBtn(&ws.btnApprAllow, ws.t("chat.approval_allow"), true),
										ws.gapBtn(&ws.btnApprDeny, ws.t("chat.approval_deny"), false),
									)
								})
							}),
						)
					})
				})
			})
		}),
		// Compact live agent roster when a run has spawned agents (M12/Section VIII)
		layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			if !hasRun || len(runSnap.Agents) == 0 {
				return layout.Dimensions{}
			}
			rows := make([]layout.FlexChild, 0, minIntUI(4, len(runSnap.Agents)))
			for i, ag := range runSnap.Agents {
				if i >= 4 {
					break
				}
				line := fmt.Sprintf("• %s [%s]", ag.Role, ag.State)
				if ag.ErrorCode != "" {
					line += " (" + ag.ErrorCode + ")"
				}
				lbl := material.Caption(ws.theme, line)
				lbl.Color = ws.palette.TextMuted
				rows = append(rows, layout.Rigid(lbl.Layout))
			}
			return layout.Inset{Top: Space4, Bottom: Space4}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
				return layout.Flex{Axis: layout.Vertical}.Layout(gtx, rows...)
			})
		}),
		// Chat / Activity transcript
		layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
			return layout.Inset{Top: Space4, Bottom: Space8}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
				return material.List(ws.theme, &ws.chatList).Layout(gtx, len(ws.chatLog), func(gtx layout.Context, i int) layout.Dimensions {
					lbl := material.Caption(ws.theme, ws.chatLog[i])
					lbl.Color = ws.palette.TextMuted
					return layout.Inset{Bottom: Space4}.Layout(gtx, lbl.Layout)
				})
			})
		}),
		// H10 Versioned Review Inbox Card (or legacy fallback)
		layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			if len(batches) > 0 {
				b := batches[0]
				stale := b.BaseRevision != snap.State.Revision
				return layout.Inset{Bottom: Space8}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
					return widget.Border{Color: ws.palette.Border, CornerRadius: unit.Dp(RadiusSm), Width: unit.Dp(1)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
						return layout.UniformInset(Space8).Layout(gtx, func(gtx layout.Context) layout.Dimensions {
							summary := ws.reviewText("review.batch", 1, len(batches), b.Title)
							return layout.Flex{Axis: layout.Vertical}.Layout(gtx,
								layout.Rigid(func(gtx layout.Context) layout.Dimensions {
									lbl := material.Caption(ws.theme, summary)
									lbl.Color = ws.theme.Fg
									return lbl.Layout(gtx)
								}),
								layout.Rigid(func(gtx layout.Context) layout.Dimensions {
									if !stale {
										return layout.Dimensions{}
									}
									lbl := material.Caption(ws.theme, "⚠ "+ws.t("chat.review_stale"))
									lbl.Color = ws.palette.Warning
									return lbl.Layout(gtx)
								}),
								layout.Rigid(func(gtx layout.Context) layout.Dimensions {
									return layout.Inset{Top: Space4}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
										return layout.Flex{Axis: layout.Horizontal}.Layout(gtx,
											ws.gapBtn(&ws.btnOpenReview, ws.t("review.open"), true),
										)
									})
								}),
							)
						})
					})
				})
			}
			if len(legacyPending) > 0 {
				return layout.Inset{Bottom: Space8}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
					return layout.Flex{Axis: layout.Horizontal}.Layout(gtx,
						ws.gapBtn(&ws.btnApplyReview, ws.t("chat.apply_review"), true),
						ws.gapBtn(&ws.btnRejReview, ws.t("chat.reject_review"), false),
					)
				})
			}
			return layout.Dimensions{}
		}),
		// C12 AI Session Recovery strip (only when interrupted/saved checkpoints exist for this project)
		layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			if runActive || len(recoverable) == 0 {
				return layout.Dimensions{}
			}
			return layout.Inset{Bottom: Space4}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
				return layout.Flex{Axis: layout.Horizontal}.Layout(gtx,
					ws.gapBtn(&ws.btnRestoreRun, fmt.Sprintf("%s (%d)", ws.t("chat.recovery_restore"), len(recoverable)), false),
					ws.gapBtn(&ws.btnDiscardRun, ws.t("chat.recovery_discard"), false),
				)
			})
		}),
		// Single compact input row with Send / Stop / Pause-Resume (H07: Stop ALWAYS visible when active!)
		layout.Rigid(func(gtx layout.Context) layout.Dimensions {
			return layout.Flex{Axis: layout.Horizontal, Alignment: layout.Middle}.Layout(gtx,
				layout.Flexed(1, func(gtx layout.Context) layout.Dimensions {
					return widget.Border{Color: ws.palette.Border, CornerRadius: unit.Dp(RadiusSm), Width: unit.Dp(1)}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
						return layout.UniformInset(Space8).Layout(gtx, material.Editor(ws.theme, &ws.chatEditor, ws.t("chat.placeholder")).Layout)
					})
				}),
				layout.Rigid(func(gtx layout.Context) layout.Dimensions {
					return layout.Inset{Left: Space4}.Layout(gtx, func(gtx layout.Context) layout.Dimensions {
						if runActive {
							pauseLbl := ws.t("chat.pause")
							if runSnap.Paused {
								pauseLbl = ws.t("chat.resume")
							}
							return layout.Flex{Axis: layout.Horizontal}.Layout(gtx,
								ws.gapBtn(&ws.btnChatPause, pauseLbl, false),
								ws.gapBtn(&ws.btnChatStop, ws.t("chat.stop"), true),
							)
						}
						return ws.smallBtn(gtx, &ws.btnChatSend, ws.t("chat.send"), true)
					})
				}),
			)
		}),
	)
}

func minIntUI(a, b int) int {
	if a < b {
		return a
	}
	return b
}

func (ws *Workstation) chatAdmissionError(err error) {
	key := "chat.start_failed"
	switch {
	case errors.Is(err, agent.ErrProjectRequired):
		key = "chat.project_required"
	case errors.Is(err, provider.ErrInvalidModel):
		key = "provider.unknown_model"
	case errors.Is(err, provider.ErrInvalidOperation):
		key = "provider.unsupported_agent"
	case errors.Is(err, provider.ErrSelectionInvalid), errors.Is(err, provider.ErrInvalidEndpoint):
		key = "provider.invalid"
	case errors.Is(err, appcore.ErrAIDisabled):
		key = "provider.unavailable"
	case errors.Is(err, orchestrator.ErrInvalidTransition), errors.Is(err, orchestrator.ErrRunLimit):
		key = "chat.busy"
	case errors.Is(err, orchestrator.ErrAgentLimitReached):
		key = "chat.limit"
	case errors.Is(err, orchestrator.ErrStaleGeneration):
		key = "work.stale"
	}
	ws.statusMsg = ws.t(key)
	ws.chatLog = appendChat(ws.chatLog, ws.statusMsg)
}

// actionSendChatAsync launches a Harness v4 single-agent or opt-in Multi-Agent run asynchronously without blocking Gio (H07).
func (ws *Workstation) actionSendChatAsync() {
	q := strings.TrimSpace(ws.chatEditor.Text())
	if q == "" {
		ws.statusMsg = ws.t("chat.enter_request")
		return
	}
	snap := ws.ctrl.Snapshot()
	bid := ws.selectedBoxID(snap)

	runID, err := ws.ctrl.SendAIMessageAsync(ws.runContext(), q, bid)
	if err != nil {
		ws.chatAdmissionError(err)
		return
	}
	ws.chatEditor.SetText("")
	ws.chatLog = appendChat(ws.chatLog, appcore.ChatPreview(fmt.Sprintf(ws.t("chat.you"), q)))
	if runID == "demo" {
		sum := ws.ctrl.ActiveRunSummary()
		if sum.LastAnswer != "" {
			ws.chatLog = appendChat(ws.chatLog, appcore.ChatPreview(sum.LastAnswer))
		}
		return
	}
	ws.statusMsg = fmt.Sprintf(ws.t("chat.running"), runID[:minIntUI(10, len(runID))])
}

func (ws *Workstation) actionStartCrewAsync() {
	cfg := ws.ctrl.AIConfig()
	runID, err := ws.ctrl.StartCrewAsync(ws.runContext(), cfg.CrewPreset, nil)
	if err != nil {
		ws.chatAdmissionError(err)
		return
	}
	ws.statusMsg = fmt.Sprintf(ws.t("chat.running"), runID[:minIntUI(10, len(runID))])
	ws.chatLog = appendChat(ws.chatLog, ws.crewPresetLabel(cfg.CrewPreset)+" · "+ws.statusMsg)
}

func (ws *Workstation) actionApplyTopReviewBatch() {
	batches := ws.ctrl.PendingReviewBatches()
	if len(batches) > 0 {
		res, err := ws.ctrl.ApplyReviewBatch(batches[0].BatchID)
		if errors.Is(err, document.ErrNoOp) {
			ws.statusMsg = ws.t("chat.review_noop")
			return
		}
		if err != nil {
			ws.statusMsg = "Review apply error: " + err.Error()
			return
		}
		ws.statusMsg = ws.t("chat.review_applied", "count", strconv.Itoa(res.Applied))
		if res.Conflicted > 0 {
			ws.statusMsg += fmt.Sprintf(" · %d conflict(s) preserved", res.Conflicted)
		}
		return
	}
	// Backwards-compatible fallback for legacy staged ReviewChange slices
	ws.actionApplyLegacyReview()
}

func (ws *Workstation) actionApplyLegacyReview() {
	pending := ws.ctrl.PendingReview()
	if len(pending) > 0 {
		applied, conf, err := ws.ctrl.ApplyLegacyReview()
		if err != nil {
			ws.statusMsg = "Review apply error: " + err.Error()
			return
		}
		ws.statusMsg = fmt.Sprintf("AI Review applied: %d OK, %d conflicts preserved", applied, conf)
	}
}
