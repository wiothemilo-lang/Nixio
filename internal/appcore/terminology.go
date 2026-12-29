package appcore

import (
	"context"

	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

func (c *Controller) terminologyAvailable() bool {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return !c.closed && c.pendingTransition == nil
}

// PreviewTerminology runs on the bounded dialog worker. Capture the chapter
// there so a queued task does not retain page buffers while it waits.
func (c *Controller) PreviewTerminology(ctx context.Context, base document.SaveState, raw, query string) (*document.TerminologyPreview, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if !c.terminologyAvailable() || !base.SameRevision(c.DocumentState()) {
		return nil, domain.ErrStaleRevision
	}
	snap := c.Snapshot()
	if !base.SameRevision(snap.State) {
		return nil, domain.ErrStaleRevision
	}
	plan, err := document.PreviewTerminology(ctx, snap, raw, query)
	if err != nil {
		return nil, err
	}
	if !c.terminologyAvailable() || !base.SameRevision(c.DocumentState()) {
		return nil, domain.ErrStaleRevision
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return plan, nil
}

// ApplyTerminology is the UI-loop commit point. Rebase selected text against
// one current revision while the command preserves current notes and metadata.
func (c *Controller) ApplyTerminology(ctx context.Context, plan *document.TerminologyPreview, edits []document.TerminologyEdit, glossary bool) (document.UndoToken, document.TerminologyResult, error) {
	var result document.TerminologyResult
	if err := ctx.Err(); err != nil {
		return document.UndoToken{}, result, err
	}
	if plan == nil {
		return document.UndoToken{}, result, document.ErrSearchSelection
	}
	current := c.DocumentState()
	base := plan.Base()
	if !c.terminologyAvailable() || base.ProjectID != current.ProjectID || base.Generation != current.Generation {
		return document.UndoToken{}, result, domain.ErrStaleRevision
	}
	cmd, report, err := plan.Command(ctx, edits, glossary)
	if err != nil {
		return document.UndoToken{}, result, err
	}
	token, _, err := c.ApplyEdit(current, cmd)
	result = *report
	if err != nil {
		result.Applied, result.GlossaryChanged = 0, false
	}
	return token, result, err
}
