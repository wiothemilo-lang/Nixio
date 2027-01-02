package appcore

import (
	"context"
	"errors"
	"path"
	"strings"

	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/storage"
)

var (
	ErrRecoveryChanged = errors.New("ERR_RECOVERY_CHANGED")
	ErrRecoveryQuota   = errors.New("ERR_RECOVERY_QUOTA")
)

const (
	RecoverySnapshotLimit = storage.MaxAutosaveSnapshots
	RecoverySnapshotBytes = storage.MaxAutosaveBytes
	RecoveryUpdateLimit   = storage.MaxUpdateSnapshots
	RecoveryUpdateBytes   = storage.MaxUpdateBytes
)

// RecoveryEntry contains only the data needed for navigation. The catalog
// resolves paths internally, including for saved files outside the profile.
type RecoveryEntry struct {
	ProjectID, SnapshotID, Title string
	UpdatedAt, Size              int64
	Original, PreUpdate, Pinned  bool
	catalog                      *storage.RecoveryCatalog
}

type RecoverySelection struct {
	PageCount, Version int
	Size, UpdatedAt    int64
	SHA256             string
	originalPath       string
	catalog            *storage.RecoveryCatalog
	ticket             storage.RecoveryPreview
}

func recoveryError(err error) error {
	switch {
	case err == nil:
		return nil
	case errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
		return context.Canceled
	case errors.Is(err, storage.ErrRecoveryChanged), errors.Is(err, storage.ErrRecoveryMismatch):
		return ErrRecoveryChanged
	case errors.Is(err, storage.ErrRecoveryQuotaExceeded):
		return ErrRecoveryQuota
	default:
		return ErrRecoveryUnavailable
	}
}

func (c *Controller) recoveryReady() bool {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return !c.closed && c.Catalog != nil
}

// ListRecovery returns the independently readable entries even if another
// catalog folder is damaged. A caller must show the accompanying warning.
func (c *Controller) ListRecovery(ctx context.Context) ([]RecoveryEntry, error) {
	if !c.recoveryReady() {
		return nil, ErrRecoveryUnavailable
	}
	projects, err := c.Catalog.ListContext(ctx)
	var out []RecoveryEntry
	for _, p := range projects {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		var title string
		if p.Saved || strings.EqualFold(path.Ext(p.Title), domain.ProjectExtension) {
			title = path.Base(strings.ReplaceAll(p.Title, `\`, "/"))
		}
		for _, s := range p.Snapshots {
			out = append(out, RecoveryEntry{ProjectID: p.ID, SnapshotID: s.ID, Title: title, UpdatedAt: s.UpdatedAt,
				Size: s.Size, PreUpdate: s.Kind == "update", Pinned: s.Pinned, catalog: c.Catalog})
		}
		if p.Saved {
			// Catalog.UpdatedAt may describe a newer snapshot. Only a file
			// preview can attest the modification time of the manual save.
			out = append(out, RecoveryEntry{ProjectID: p.ID, Title: title, Original: true, catalog: c.Catalog})
		}
	}
	return out, recoveryError(err)
}

func (c *Controller) PinRecovery(ctx context.Context, item RecoveryEntry, pin bool) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if !c.recoveryReady() || item.catalog != c.Catalog || item.Original || item.SnapshotID == "" {
		return ErrRecoveryUnavailable
	}
	return recoveryError(c.Catalog.SetPinned(item.ProjectID, item.SnapshotID, pin))
}

func (c *Controller) PreviewRecovery(ctx context.Context, item RecoveryEntry) (RecoverySelection, error) {
	if !c.recoveryReady() || item.catalog != c.Catalog || item.Original != (item.SnapshotID == "") {
		return RecoverySelection{}, ErrRecoveryUnavailable
	}
	var v storage.RecoveryPreview
	var source string
	var err error
	if item.Original {
		v, source, err = c.Catalog.PreviewOriginal(ctx, item.ProjectID)
	} else {
		v, err = c.Catalog.PreviewSnapshot(ctx, item.ProjectID, item.SnapshotID)
	}
	if err != nil {
		return RecoverySelection{}, recoveryError(err)
	}
	return RecoverySelection{PageCount: v.PageCount, Version: v.Version, Size: v.Size, UpdatedAt: v.UpdatedAt,
		SHA256: v.SHA256, originalPath: source, catalog: c.Catalog, ticket: v}, nil
}

// RequestRecovery keeps the verified ticket through Save/Discard/Cancel. Only
// an explicitly selected original may ever inherit a manual save path.
func (c *Controller) RequestRecovery(base document.SaveState, v RecoverySelection) (*ChapterLoad, error) {
	if !c.recoveryReady() || v.catalog != c.Catalog || v.ticket.ProjectID == "" {
		return nil, ErrRecoveryUnavailable
	}
	if v.SHA256 != v.ticket.SHA256 || v.Size != v.ticket.Size || v.UpdatedAt != v.ticket.UpdatedAt || v.PageCount != v.ticket.PageCount || v.Version != v.ticket.Version {
		return nil, ErrRecoveryChanged
	}
	read, kind := c.Catalog.OpenSnapshotCopy, "open_copy"
	if v.originalPath != "" {
		read, kind = c.Catalog.OpenOriginal, "open_file"
	}
	pt := &TransitionAction{base: base, Kind: kind, Path: v.originalPath, ProjectID: v.ticket.ProjectID, SnapshotID: v.ticket.SnapshotID}
	pt.readVerified = func(ctx context.Context) (domain.Project, error) {
		p, err := read(ctx, v.ticket)
		return p, recoveryError(err)
	}
	return c.requestChapter(pt)
}
