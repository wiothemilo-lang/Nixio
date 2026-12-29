package appcore

import (
	"context"

	"github.com/wiothemilo-lang/Nixio/internal/agent"
	"github.com/wiothemilo-lang/Nixio/internal/agent/orchestrator"
	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/jobs"
)

// Snapshot returns the active chapter view without exposing the document engine.
func (c *Controller) Snapshot() document.Snapshot { return c.Engine.Snapshot() }

// DocumentState captures a cursor without copying the chapter's editable data.
func (c *Controller) DocumentState() document.SaveState { return c.Engine.ProbePage(-1).State }

// ApplyEdit applies a command only to the captured document revision and generation.
func (c *Controller) ApplyEdit(base document.SaveState, cmd document.Command) (document.UndoToken, document.Snapshot, error) {
	return c.Engine.ApplyAt(base, cmd)
}

func (c *Controller) UndoEdit() (document.Snapshot, bool) {
	next, ok := c.Engine.Undo()
	if ok {
		c.ClearPendingReview()
	}
	return next, ok
}

func (c *Controller) RedoEdit() (document.Snapshot, bool) {
	next, ok := c.Engine.Redo()
	if ok {
		c.ClearPendingReview()
	}
	return next, ok
}

func (c *Controller) SelectPage(index int) (document.Snapshot, error) {
	return c.Engine.SetCurrentPage(index)
}

func (c *Controller) JumpHistory(boundary string) (document.Snapshot, bool) {
	return c.Engine.Jump(boundary)
}

func (c *Controller) HistoryEntries(query string) []document.HistoryDescriptor {
	return c.Engine.HistoryEntries(query)
}

func (c *Controller) HistoryUsage() document.HistoryUsage { return c.Engine.HistoryUsage() }

type ResourceReport struct {
	Document document.ResourceUsage
	Jobs     int
	Runs     orchestrator.RunUsage
}

// Owners take independent short locks. Monitoring never waits for a task to
// finish and does not copy the chapter, the review queue or the event log.
func (c *Controller) Resources() ResourceReport {
	report := ResourceReport{Document: c.Engine.ResourceUsage(), Jobs: c.Scheduler.ActiveCount()}
	if c.Supervisor != nil {
		report.Runs = c.Supervisor.Usage()
	}
	return report
}

func (c *Controller) ExportPlan(format string) []document.ExportPlanEntry {
	return c.Engine.ExportPlan(format)
}

func (c *Controller) ToolCounts() (active, total int) {
	if c.Registry == nil {
		return 0, 0
	}
	return c.Registry.ActiveCount(), c.Registry.Count()
}

func (c *Controller) CredentialStorageMode() string {
	if c.Vault == nil {
		return ""
	}
	return string(c.Vault.Mode())
}

func (c *Controller) WorkerAvailable() bool { return c.Worker != nil && c.Worker.Available() }

// ApplyLegacyReview keeps the compatibility path for flat review proposals.
func (c *Controller) ApplyLegacyReview() (applied, conflicts int, err error) {
	applied, conflicts, _, err = agent.ApplyAcceptedChanges(c.Engine, c.PendingReview())
	if err == nil {
		c.ClearPendingReview()
	}
	return applied, conflicts, err
}

type PageJobRequest struct {
	ID, Operation string
	Ticket        PageWork
	Language      string
	Segmentation  int
	Region        *domain.Rect
}

type PageJobResult struct {
	Count int
	Err   error
}

// QueuePageWork schedules a captured ticket. Completion runs off the UI thread.
// The caller can enqueue completion for rendering without accessing the scheduler.
func (c *Controller) QueuePageWork(ctx context.Context, req PageJobRequest, complete func(PageJobResult)) error {
	if req.Region != nil {
		region := *req.Region
		req.Region = &region
	}
	count := 0
	done, err := c.Scheduler.Submit(ctx, jobs.Request{
		ID: req.ID, Operation: req.Operation, Priority: jobs.PriorityInteractive,
		Work: func(ctx context.Context, report func(int, string)) error {
			progress := func(p float64, stage string) { report(int(p), stage) }
			if req.Operation == "ocr" {
				rows, err := c.RunPageOCRWork(ctx, req.Ticket, req.Language, req.Segmentation, progress)
				count = len(rows)
				return err
			}
			preview, err := c.PreviewPageRedrawWork(ctx, req.Ticket, req.Operation, req.Region, progress)
			if err == nil {
				count = preview.ChangedPx
			}
			return err
		},
	})
	if err != nil {
		return err
	}
	go func() {
		err := <-done
		complete(PageJobResult{Count: count, Err: err})
	}()
	return nil
}

func (c *Controller) CancelPageWork(id string) { c.Scheduler.Cancel(id) }
