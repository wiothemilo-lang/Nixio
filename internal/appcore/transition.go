package appcore

import (
	"context"

	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/storage"
)

type stagedImport struct {
	plan      SmartImportPlan
	direction string
	reverse   bool
}

// ImportPages keeps only the plan while the user decides whether to save the
// previous chapter. Each accepted source is verified again after confirmation.
func (c *Controller) ImportPages(ctx context.Context, base document.SaveState, plan SmartImportPlan, direction string, reverse bool) (document.Snapshot, error) {
	pt, err := importAction(base, plan, direction, reverse)
	if err != nil {
		return document.Snapshot{}, err
	}
	return c.transition(ctx, pt, false, false)
}

func importAction(base document.SaveState, plan SmartImportPlan, direction string, reverse bool) (*TransitionAction, error) {
	items, err := selectedImportItems(plan)
	if err != nil {
		return nil, err
	}
	staged := &stagedImport{SmartImportPlan{Items: items}, direction, reverse}
	return &TransitionAction{base: base, Kind: "import_pages", staged: staged}, nil
}

// OpenNewProjectAt is the commit point for work prepared off the UI thread.
// A captured cursor never authorizes discarding a user's unsaved changes.
func (c *Controller) OpenNewProjectAt(ctx context.Context, base document.SaveState, p domain.Project) (document.Snapshot, error) {
	return c.transition(ctx, &TransitionAction{base: base, Kind: "new_project", Project: &p}, false, false)
}

func (c *Controller) HasPendingTransition() bool {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.pendingTransition != nil
}

// Manual writes and replacement of the active path are mutually exclusive.
// TryLock also makes a synchronous engine listener fail closed on reentry.
// Neither a controller mutex nor the transition gate is held during UI reset.
func (c *Controller) transition(ctx context.Context, pt *TransitionAction, force, resolving bool) (document.Snapshot, error) {
	return c.publishTransition(ctx, pt, force, resolving, nil)
}

func (c *Controller) publishTransition(ctx context.Context, pt *TransitionAction, force, resolving bool, prepared *PreparedChapter) (document.Snapshot, error) {
	if !c.transitionMu.TryLock() {
		return document.Snapshot{}, domain.ErrStaleRevision
	}
	snap, oldRun, reset, err := c.replaceDocument(ctx, pt, force, resolving, prepared)
	c.transitionMu.Unlock()
	if err != nil {
		return document.Snapshot{}, err
	}
	reason := "project_switched"
	if pt.Kind == "close" {
		reason = "document_closed"
	}
	c.stopRunIfAny(oldRun, reason)
	if reset != nil {
		reset()
	}
	return snap, nil
}

func (c *Controller) checkTransitionLocked(pt *TransitionAction, force, resolving bool) error {
	cur := c.DocumentState()
	if c.closed || !cur.SameRevision(pt.base) || (resolving && c.pendingTransition != pt) || (!force && c.pendingTransition != nil) {
		if c.pendingTransition == pt {
			c.pendingTransition = nil
		}
		return domain.ErrStaleRevision
	}
	if cur.Dirty && !force {
		pt.Project = document.CloneProjectEditable(pt.Project)
		c.pendingTransition = pt
		return ErrNeedsConfirmation
	}
	return nil
}

func (c *Controller) replaceDocument(ctx context.Context, pt *TransitionAction, force, resolving bool, prepared *PreparedChapter) (document.Snapshot, string, func(), error) {
	if err := ctx.Err(); err != nil {
		return document.Snapshot{}, "", nil, err
	}
	c.mu.Lock()
	if err := c.checkTransitionLocked(pt, force, resolving); err != nil {
		c.mu.Unlock()
		return document.Snapshot{}, "", nil, err
	}
	ctx, cancel := context.WithCancel(ctx)
	c.transitionCancel = cancel
	c.mu.Unlock()
	defer func() {
		cancel()
		c.mu.Lock()
		c.transitionCancel = nil
		c.mu.Unlock()
	}()

	// File reads, decoding and validation may be slow. Edits made during this
	// interval are protected by the final CAS inside Engine.OpenAt.
	if prepared == nil {
		project, kind, err := pt.materialize(ctx)
		if err != nil {
			return document.Snapshot{}, "", nil, err
		}
		prepared = &PreparedChapter{project: project, kind: kind}
	}
	snap, err := c.Engine.OpenAt(ctx, pt.base, prepared.project)
	if err != nil {
		return document.Snapshot{}, "", nil, err
	}
	c.mu.Lock()
	c.activePath, c.docKind = "", prepared.kind
	if prepared.kind == DocFile {
		c.activePath = pt.Path
		c.recordRecentLocked(pt.Path)
	}
	oldRun := c.resetSessionTransientLocked()
	cb := c.onStateReset
	c.mu.Unlock()
	return snap, oldRun, cb, nil
}

func (pt *TransitionAction) materialize(ctx context.Context) (domain.Project, DocumentKind, error) {
	switch pt.Kind {
	case "open_file":
		if pt.readVerified != nil {
			p, err := pt.readVerified(ctx)
			return p, DocFile, err
		}
		p, err := storage.ReadProjectFile(pt.Path, false)
		return p, DocFile, err
	case "open_sample", "new_project":
		if pt.Project != nil {
			kind := DocNewUnsaved
			if pt.Kind == "open_sample" {
				kind = DocSamplePractice
			}
			return *pt.Project, kind, nil
		}
	case "import_pages":
		if st := pt.staged; st != nil {
			p, err := BuildProjectFromImportContext(ctx, st.plan, st.direction, st.reverse)
			return p, DocNewUnsaved, err
		}
	case "open_copy":
		if pt.readVerified != nil {
			p, err := pt.readVerified(ctx)
			return p, DocNewUnsaved, err
		}
	case "close":
		return *document.NewEmptyProject(), DocNone, nil
	}
	return domain.Project{}, DocNone, domain.ErrInvalidProject
}
