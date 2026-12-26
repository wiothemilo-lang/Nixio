package ui

import (
	"context"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/ui/internal/smoke"
)

// E2ESmokeReport is the compatibility type for the CLI smoke JSON.
type E2ESmokeReport = smoke.Report

func (ws *Workstation) executeNativeE2ESmoke(firstFrameMs float64) (E2ESmokeReport, error) {
	ops := smoke.Operations{
		Chapter: ws.ctrl,
		Export:  ws.ctrl,
		RSSMiB:  readProcessRssMiB,
		Demo: func(ctx context.Context, boxID string) (int, int, error) {
			cfg := ws.ctrl.AIConfig()
			cfg.DemoMode = true
			ws.ctrl.SetAIConfig(cfg)
			if _, err := ws.ctrl.SendAIMessage(ctx, "demo polish", boxID); err != nil {
				return 0, 0, err
			}
			return ws.ctrl.ApplyLegacyReview()
		},
	}
	if ws.ctrl.WorkerAvailable() {
		ops.Redraw = func(ctx context.Context) (bool, error) {
			preview, err := ws.ctrl.PreviewPageRedraw(ctx, 0, "redraw", &domain.Rect{X: 0.40, Y: 0.45, W: 0.20, H: 0.12}, nil)
			if err != nil {
				return false, err
			}
			ws.ctrl.ClearRedrawPreview()
			return preview.ChangedPx > 0, nil
		}
	}
	return smoke.Run(ws.runContext(), ws.cfg.E2ESmokeDir, BuildOfflineSampleProject(), firstFrameMs, ops)
}
