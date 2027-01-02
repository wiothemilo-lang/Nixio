package appcore

import (
	"context"
	"errors"

	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/jobs"
)

var (
	errDialogWork  = errors.New("CHAPTER_OPERATION_FAILED")
	ErrChapterSave = errors.New("CHAPTER_SAVE_FAILED")
)

// A load carries the exact transition the user requested. Prepare runs on a
// worker; only the event loop calls OpenPrepared and receives OnReset.
type ChapterLoad struct {
	owner                *Controller
	action               *TransitionAction
	confirmed, saveFirst bool
	saveDest             string
}

type PreparedChapter struct {
	load    *ChapterLoad
	project domain.Project
	kind    DocumentKind
}

func (c *Controller) RequestImport(base document.SaveState, plan SmartImportPlan, direction string, reverse bool) (*ChapterLoad, error) {
	pt, err := importAction(base, plan, direction, reverse)
	if err != nil {
		return nil, err
	}
	return c.requestChapter(pt)
}

func (c *Controller) requestChapter(pt *TransitionAction) (*ChapterLoad, error) {
	if !c.transitionMu.TryLock() {
		return nil, domain.ErrStaleRevision
	}
	defer c.transitionMu.Unlock()
	c.mu.Lock()
	defer c.mu.Unlock()
	if err := c.checkTransitionLocked(pt, false, false); err != nil {
		return nil, err
	}
	return &ChapterLoad{owner: c, action: pt}, nil
}

// ConfirmChapter captures the prompt on click, not when a worker dequeues it.
func (c *Controller) ConfirmChapter(saveFirst bool, dest string) (*ChapterLoad, error) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	if c.closed || c.pendingTransition == nil {
		return nil, domain.ErrStaleRevision
	}
	return &ChapterLoad{owner: c, action: c.pendingTransition, confirmed: true, saveFirst: saveFirst, saveDest: dest}, nil
}

func (l *ChapterLoad) Prepare(ctx context.Context) (*PreparedChapter, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if l == nil || l.owner == nil || l.action == nil {
		return nil, domain.ErrStaleRevision
	}
	c, pt := l.owner, l.action
	c.mu.Lock()
	err := c.checkTransitionLocked(pt, l.confirmed, l.confirmed)
	c.mu.Unlock()
	if err != nil {
		return nil, err
	}
	if l.saveFirst {
		if _, err := c.saveProjectAt(l.saveDest, pt.base); err != nil {
			if errors.Is(err, domain.ErrStaleRevision) || errors.Is(err, ErrSaveDestinationRequired) {
				return nil, err
			}
			return nil, ErrChapterSave
		}
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	project, kind, err := pt.materialize(ctx)
	if err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return &PreparedChapter{load: l, project: project, kind: kind}, nil
}

func (c *Controller) OpenPrepared(ctx context.Context, p *PreparedChapter) (document.Snapshot, error) {
	if p == nil || p.load == nil || p.load.owner != c {
		return document.Snapshot{}, domain.ErrStaleRevision
	}
	l := p.load
	return c.publishTransition(ctx, l.action, l.confirmed, l.confirmed, p)
}

// One interactive dialog at a time per controller. The returned channel is a
// publication fence for the result; the job log never receives file errors.
func (c *Controller) QueueDialogWork(ctx context.Context, work func(context.Context) error) (<-chan error, error) {
	if work == nil {
		return nil, jobs.ErrInvalidID
	}
	return c.Scheduler.Submit(ctx, jobs.Request{ID: "chapter-dialog", Operation: "chapter-dialog", Priority: jobs.PriorityInteractive, Work: func(ctx context.Context, _ func(int, string)) error {
		if err := work(ctx); err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			return errDialogWork
		}
		return nil
	}})
}
