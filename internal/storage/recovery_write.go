package storage

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

// SaveSnapshot never rotates a good copy on the strength of a manifest alone.
// Verify the exact staged bytes, including all scans, before the publication
// point. Catalog readers and pin changes can proceed during the expensive IO.
func (c *RecoveryCatalog) SaveSnapshot(ctx context.Context, p domain.Project, title, source string) (result string, err error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if !domain.IsUUID(p.ProjectID) || len(p.Pages) == 0 {
		return "", domain.ErrInvalidProject
	}
	id, dest, err := c.Prepare(p.ProjectID, false)
	if err != nil {
		return "", err
	}
	dir, err := c.projectDir(p.ProjectID, false)
	if err != nil {
		return "", err
	}
	defer dir.Close()
	tmp := id + ".tmp"
	f, err := dir.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0600)
	if err != nil {
		return "", err
	}
	committed := false
	defer func() {
		if !committed {
			err = errors.Join(err, dir.Remove(tmp))
		}
	}()
	verified, writeErr := stageSnapshot(ctx, f, p, min(c.autosaveBytes, recoveryCopyLimit))
	if err := errors.Join(writeErr, f.Close()); err != nil {
		return "", err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	meta, err := readCatalogMetadata(dir, p.ProjectID)
	if err != nil {
		return "", err
	}
	snaps, err := catalogSnapshots(dir)
	if err != nil {
		return "", err
	}
	stamp, _, _ := strings.Cut(id, "-")
	ts, err := strconv.ParseInt(stamp, 10, 64)
	if err != nil || (len(snaps) != 0 && snaps[0].UpdatedAt >= ts) {
		return "", ErrRecoveryChanged
	}
	// Include the incoming file before reserving protected entries. Pinned
	// copies alone can leave insufficient space, even for a small new file.
	incoming := catalogSnapshot{SnapshotInfo: SnapshotInfo{ID: id, Size: verified.Size()}}
	slots, budget, _ := reserveSnapshots(dir, append([]catalogSnapshot{incoming}, snaps...), false, MaxAutosaveSnapshots, c.autosaveBytes, meta.Path)
	if slots < 0 || budget < 0 {
		return "", ErrRecoveryQuotaExceeded
	}
	current, err := dir.Lstat(tmp)
	if err != nil || !sameRecoveryFile(verified, current) || !dir.stillCurrent() {
		return "", ErrRecoveryChanged
	}
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if err := os.Rename(filepath.Join(dir.path, tmp), dest); err != nil {
		return "", err
	}
	committed = true
	// Cancellation after rename cannot roll back an already published save.
	// Finish the index before reporting success or a maintenance error.
	actual, err := snapshotFile(dir, id)
	if err != nil || !sameRecoveryFile(verified, actual) {
		return "", ErrRecoveryChanged
	}
	if err := c.committedLocked(p.ProjectID, title, source, false); err != nil {
		return "", err
	}
	return id, nil
}

func stageSnapshot(ctx context.Context, f *os.File, p domain.Project, limit int64) (os.FileInfo, error) {
	h := sha256.New()
	w := &boundedWriter{ctx: ctx, dst: io.MultiWriter(f, h), remaining: int(limit), limitErr: ErrRecoveryQuotaExceeded}
	version, size, err := EncodeProjectToWriter(w, p, nil)
	if err != nil {
		return nil, err
	}
	if err := f.Sync(); err != nil {
		return nil, err
	}
	got, digest, err := verifyRecoveryBody(ctx, f, size, p.ProjectID, false)
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if err != nil {
		return nil, err
	}
	info, err := f.Stat()
	if err != nil || info.Size() != size || got.Version != version || len(got.Pages) != len(p.Pages) || digest != hex.EncodeToString(h.Sum(nil)) {
		return nil, ErrRecoveryChanged
	}
	return info, nil
}
