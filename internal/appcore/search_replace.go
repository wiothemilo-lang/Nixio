package appcore

import (
	"context"

	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

// PreviewSearchReplace runs on the dialog worker. Capture the snapshot there
// so a queued task never pins a chapter while waiting for a worker slot.
func (c *Controller) PreviewSearchReplace(ctx context.Context, base document.SaveState, query document.SearchQuery) (*document.SearchPreview, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if !base.SameRevision(c.DocumentState()) {
		return nil, domain.ErrStaleRevision
	}
	snap := c.Snapshot()
	if !base.SameRevision(snap.State) {
		return nil, domain.ErrStaleRevision
	}
	plan, err := document.PreviewSearchReplace(ctx, snap, query)
	if err != nil {
		return nil, err
	}
	if !base.SameRevision(c.DocumentState()) {
		return nil, domain.ErrStaleRevision
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return plan, nil
}

// ApplySearchReplace is the selected replacement's sole commit point. The
// caller invokes it on the UI loop, never in the preview task's work function.
func (c *Controller) ApplySearchReplace(ctx context.Context, plan *document.SearchPreview, selected []int) (document.UndoToken, error) {
	if plan == nil {
		return document.UndoToken{}, document.ErrSearchSelection
	}
	cmd, err := plan.Command(ctx, selected)
	if err != nil {
		return document.UndoToken{}, err
	}
	c.mu.RLock()
	unavailable := c.closed || c.pendingTransition != nil
	c.mu.RUnlock()
	if unavailable {
		return document.UndoToken{}, domain.ErrStaleRevision
	}
	token, _, err := c.ApplyEdit(plan.Base(), cmd)
	return token, err
}
