package appcore

import (
	"errors"

	"github.com/wiothemilo-lang/Nixio/internal/agent/orchestrator"
	"github.com/wiothemilo-lang/Nixio/internal/agent/review"
	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

// ReviewDraft keeps the queue's original decision claim for the lifetime of a preview.
type ReviewDraft struct{ batch *review.ReviewBatch }

type (
	ReviewProposal = review.BatchSummary
	ReviewChanges  = review.PatchSet
	ReviewHunk     = review.PatchOp
	ReviewSource   = review.Provenance
)

const (
	ReviewUpdateBox        = review.OpUpdateBox
	ReviewAddBox           = review.OpAddBox
	ReviewDeleteBox        = review.OpDeleteBox
	ReviewUpdateLayer      = review.OpUpdateLayer
	ReviewSetSetting       = review.OpSetSetting
	ReviewRecordQA         = review.OpRecordQA
	ReviewAddRetouchStroke = review.OpAddRetouchStroke
)

func IsStaleReview(err error) bool {
	return errors.Is(err, domain.ErrStaleRevision) || errors.Is(err, review.ErrAlreadyApplied) ||
		errors.Is(err, review.ErrForeignProject) || errors.Is(err, review.ErrStaleGeneration)
}

func (c *Controller) ReviewInboxBatches() []ReviewProposal {
	if c.Reviews == nil {
		return nil
	}
	state := c.DocumentState()
	list := c.Reviews.Summaries()
	visible := list[:0]
	for _, b := range list {
		if b.ProjectID == state.ProjectID && b.Generation == state.Generation {
			visible = append(visible, b)
		}
	}
	return visible
}

func (c *Controller) OpenReviewDraft(batchID string) (*ReviewDraft, ReviewChanges, error) {
	if c.Reviews != nil && batchID != "" && !c.HasPendingTransition() {
		if b := c.Reviews.Get(batchID); b != nil && reviewDraftMatches(b, c.DocumentState()) {
			return &ReviewDraft{batch: b}, b.PatchSet.Clone(), nil
		}
	}
	return nil, ReviewChanges{}, domain.ErrStaleRevision
}

func reviewDraftMatches(b *review.ReviewBatch, state document.SaveState) bool {
	return b.ProjectID == state.ProjectID && b.ProjectGeneration == state.Generation
}

// AcceptReviewDraft applies only the explicitly selected hunks. A concurrent
// queue decision invalidates the claim; B3 checks fields, locks and CAS at commit.
func (c *Controller) AcceptReviewDraft(d *ReviewDraft, ops map[string]bool, alternatives map[string]int) (review.ApplyResult, error) {
	if d == nil || d.batch == nil || c.HasPendingTransition() || !reviewDraftMatches(d.batch, c.DocumentState()) {
		return review.ApplyResult{}, domain.ErrStaleRevision
	}
	b := *d.batch
	b.PatchSet = b.PatchSet.Clone()
	for i := range b.PatchSet.Ops {
		op := &b.PatchSet.Ops[i]
		op.Accepted = ops[op.OpID]
	}
	for i := range b.PatchSet.Conflicts {
		group := &b.PatchSet.Conflicts[i]
		group.SelectedIndex = -1
		if index, ok := alternatives[group.GroupID]; ok && index >= 0 && index < len(group.Alternatives) {
			group.SelectedIndex = index
		}
	}
	return c.applyReviewBatchSnapshot(&b)
}

func (c *Controller) RejectReviewDraft(d *ReviewDraft) bool {
	if c.Reviews == nil || d == nil || d.batch == nil || c.HasPendingTransition() || !reviewDraftMatches(d.batch, c.DocumentState()) {
		return false
	}
	c.checkpointMu.Lock()
	defer c.checkpointMu.Unlock()
	b, ok := c.Reviews.RejectSnapshot(d.batch)
	if ok {
		c.resolveReview(b, orchestrator.ReviewDiscarded)
	}
	return ok
}
