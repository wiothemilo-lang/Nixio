package appcore

import (
	"context"
	"crypto/sha256"
	"sync/atomic"

	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

// PageWork is captured before enqueue. A new request supersedes only its own kind.
type PageWork struct {
	invalid *atomic.Bool
	base    document.SaveState
	index   int
	pageID  string
	digest  [32]byte
	epoch   uint64
	ocr     bool
}

func (c *Controller) BeginPageWork(s document.Snapshot, index int, ocr bool) (PageWork, error) {
	if s.Project == nil || index < 0 || index >= len(s.Project.Pages) {
		return PageWork{}, ErrNoActivePage
	}
	p := s.Project.Pages[index]
	w := PageWork{invalid: new(atomic.Bool), base: s.State, index: index, pageID: document.PageKey(p), digest: sha256.Sum256(p.ImageBytes), ocr: ocr}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed || !w.matches(c.Engine.Snapshot()) {
		return PageWork{}, domain.ErrStaleRevision
	}
	if ocr {
		c.ocrWork.invalidate()
		w.epoch = c.ocrWork.epoch + 1
		c.ocrWork = w
		c.ocrInbox = nil
	} else {
		c.redrawWork.invalidate()
		w.epoch = c.redrawWork.epoch + 1
		c.redrawWork = w
		c.redrawPreview = nil
	}
	return w, nil
}
func (w PageWork) matches(s document.Snapshot) bool {
	return w.invalid != nil && !w.invalid.Load() && s.Project != nil && s.State.Generation == w.base.Generation && s.State.ProjectID == w.base.ProjectID && s.State.Revision == w.base.Revision && w.index >= 0 && w.index < len(s.Project.Pages) && document.PageKey(s.Project.Pages[w.index]) == w.pageID
}
func (c *Controller) currentLocked(w PageWork) bool {
	if w.epoch == 0 {
		return false
	}
	if w.ocr {
		return c.ocrWork == w
	}
	return c.redrawWork == w
}
func (c *Controller) PageWorkCurrent(w PageWork) bool {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.currentLocked(w) && w.matches(c.Engine.Snapshot())
}
func (c *Controller) workPage(ctx context.Context, w PageWork, ocr bool) (domain.Page, error) {
	if err := ctx.Err(); err != nil {
		return domain.Page{}, err
	}
	s := c.Engine.Snapshot()
	if w.ocr != ocr || !w.matches(s) || !c.PageWorkCurrent(w) || sha256.Sum256(s.Project.Pages[w.index].ImageBytes) != w.digest {
		return domain.Page{}, domain.ErrStaleRevision
	}
	return s.Project.Pages[w.index], nil
}

// EditOCRRow compares the row the editor displayed before changing the inbox.
func (c *Controller) EditOCRRow(i int, expected OCRReviewRow, text string, selected bool) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if i < 0 || i >= len(c.ocrInbox) || c.ocrInbox[i] != expected || !c.ocrWork.matches(c.Engine.Snapshot()) {
		return false
	}
	c.ocrInbox[i].Text = text
	c.ocrInbox[i].Selected = selected
	return true
}

func (w PageWork) invalidate() {
	if w.invalid != nil {
		w.invalid.Store(true)
	}
}

// Check the operation epoch and the exact source under the engine's write
// lock. Do not acquire controller locks inside the command.
func (w PageWork) guard(cmd document.Command) document.Command {
	return document.FuncCommand{ActionMeta: cmd.Meta(), Fn: func(p *domain.Project) error {
		if w.invalid == nil || w.invalid.Load() || w.index < 0 || w.index >= len(p.Pages) {
			return domain.ErrStaleRevision
		}
		pg := p.Pages[w.index]
		if document.PageKey(pg) != w.pageID || sha256.Sum256(pg.ImageBytes) != w.digest {
			return domain.ErrStaleRevision
		}
		return cmd.Execute(p)
	}}
}
