package ui

import (
	"gioui.org/layout"

	"github.com/wiothemilo-lang/Nixio/internal/agent"
	"github.com/wiothemilo-lang/Nixio/internal/agent/orchestrator"
	"github.com/wiothemilo-lang/Nixio/internal/provider"
)

func (ws *Workstation) routeAgentClicks(gtx layout.Context) {
	if ws.btnProvider.Clicked(gtx) {
		cfg := ws.ctrl.AIConfig()
		cat := provider.ProviderCatalog
		nextIdx := 0
		for i, d := range cat {
			if d.ID == cfg.Provider {
				nextIdx = (i + 1) % len(cat)
				break
			}
		}
		cfg.Provider = cat[nextIdx].ID
		cfg.Model = cat[nextIdx].DefaultModel
		ws.ctrl.SetAIConfig(cfg)
	}
	if ws.btnEffort.Clicked(gtx) {
		cfg := ws.ctrl.AIConfig()
		cycle := []string{"", "low", "medium", "high"}
		next := cycle[0]
		for i, e := range cycle {
			if e == cfg.Effort {
				next = cycle[(i+1)%len(cycle)]
				break
			}
		}
		cfg.Effort = next
		ws.ctrl.SetAIConfig(cfg)
	}
	if ws.btnPermMode.Clicked(gtx) {
		cfg := ws.ctrl.AIConfig()
		cycle := []agent.PermissionMode{agent.ModeAskReadOnly, agent.ModePlan, agent.ModeProposeEdit, agent.ModeApproved}
		next := cycle[0]
		for i, m := range cycle {
			if m == cfg.Permission {
				next = cycle[(i+1)%len(cycle)]
				break
			}
		}
		cfg.Permission = next
		ws.ctrl.SetAIConfig(cfg)
	}
	if ws.btnCrewToggle.Clicked(gtx) {
		cfg := ws.ctrl.AIConfig()
		cfg.CrewMode = !cfg.CrewMode
		ws.ctrl.SetAIConfig(cfg)
	}
	if ws.btnCrewPreset.Clicked(gtx) {
		cfg := ws.ctrl.AIConfig()
		cycle := []orchestrator.CrewPreset{orchestrator.PresetTranslate, orchestrator.PresetLetterAndProof, orchestrator.PresetFullChapter}
		next := cycle[0]
		for i, p := range cycle {
			if p == cfg.CrewPreset {
				next = cycle[(i+1)%len(cycle)]
				break
			}
		}
		cfg.CrewPreset = next
		ws.ctrl.SetAIConfig(cfg)
	}
	if ws.btnRunCrew.Clicked(gtx) {
		ws.actionStartCrewAsync()
	}
	if ws.btnDemoToggle.Clicked(gtx) {
		cfg := ws.ctrl.AIConfig()
		cfg.DemoMode = !cfg.DemoMode
		ws.ctrl.SetAIConfig(cfg)
	}
	if ws.btnChatSend.Clicked(gtx) {
		ws.actionSendChatAsync()
	}
	if ws.btnChatStop.Clicked(gtx) {
		_ = ws.ctrl.StopActiveRun()
		ws.statusMsg = "AI stopped."
	}
	if ws.btnChatPause.Clicked(gtx) {
		if runSnap, ok := ws.ctrl.ActiveRunSnapshot(); ok {
			if runSnap.Paused {
				_ = ws.ctrl.ResumeActiveRun()
			} else {
				_ = ws.ctrl.PauseActiveRun()
			}
		}
	}
	if ws.btnApprAllow.Clicked(gtx) {
		if runSnap, ok := ws.ctrl.ActiveRunSnapshot(); ok && len(runSnap.PendingApprovals) > 0 {
			_ = ws.ctrl.SubmitApproval(runSnap.RunID, runSnap.PendingApprovals[0].ApprovalID, true)
		}
	}
	if ws.btnApprDeny.Clicked(gtx) {
		if runSnap, ok := ws.ctrl.ActiveRunSnapshot(); ok && len(runSnap.PendingApprovals) > 0 {
			_ = ws.ctrl.SubmitApproval(runSnap.RunID, runSnap.PendingApprovals[0].ApprovalID, false)
		}
	}
	if ws.btnApplyReview.Clicked(gtx) {
		ws.actionApplyTopReviewBatch()
	}
	if ws.btnRejReview.Clicked(gtx) {
		if batches := ws.ctrl.PendingReviewBatches(); len(batches) > 0 {
			ws.ctrl.DiscardReviewBatch(batches[0].BatchID)
		} else {
			ws.ctrl.ClearPendingReview()
		}
		ws.statusMsg = "AI proposal rejected"
	}
	if ws.btnRestoreRun.Clicked(gtx) {
		if list := ws.ctrl.RecoverableRuns(); len(list) > 0 {
			if _, err := ws.ctrl.RestoreCheckpointToReview(list[0].RunID); err != nil {
				ws.statusMsg = err.Error()
			} else {
				ws.statusMsg = "Restored AI draft to Review Inbox"
			}
		}
	}
	if ws.btnDiscardRun.Clicked(gtx) {
		for _, cp := range ws.ctrl.RecoverableRuns() {
			_ = ws.ctrl.DiscardCheckpoint(cp.RunID)
		}
		ws.statusMsg = "Cleared local AI run checkpoints"
	}
}
