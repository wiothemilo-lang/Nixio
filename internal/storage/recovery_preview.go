package storage

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"io"
	"os"
	"strconv"
	"strings"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

var (
	ErrRecoveryUnavailable = errors.New("RECOVERY_UNAVAILABLE")
	ErrRecoveryChanged     = errors.New("RECOVERY_CHANGED")
	ErrRecoveryMismatch    = errors.New("RECOVERY_PROJECT_MISMATCH")
)

// Retention budgets cover multiple files. A detached copy also needs a bound
// on the compressed images it keeps in memory and on each individual scan.
const (
	recoveryCopyLimit = 512 << 20
	recoveryScanLimit = 32 << 20
)

// RecoveryPreview contains display data and a process-local confirmation
// ticket. Keep the original value in appcore; JSON cannot authorize a copy.
type RecoveryPreview struct {
	ProjectID  string `json:"projectId"`
	SnapshotID string `json:"snapshotId"`
	UpdatedAt  int64  `json:"updatedAt"`
	Kind       string `json:"kind,omitempty"`
	Size       int64  `json:"size"`
	Version    int    `json:"version"`
	PageCount  int    `json:"pageCount"`
	SHA256     string `json:"sha256"`
	ticket     *recoveryTicket
}

type recoveryTicket struct {
	preview RecoveryPreview
	file    os.FileInfo
	path    string // Only a verified original can become the manual save destination.
}

// PreviewSnapshot verifies only the explicitly selected snapshot. It never
// resolves an empty ID to the saved original or touches catalog sidecars.
func (c *RecoveryCatalog) PreviewSnapshot(ctx context.Context, projectID, snapshotID string) (RecoveryPreview, error) {
	v, _, err := c.readRecovery(ctx, projectID, snapshotID, nil)
	return v, err
}

// OpenSnapshotCopy rechecks the selected bytes after user confirmation. The
// caller must apply its dirty guard and open the result as a new unsaved file.
func (c *RecoveryCatalog) OpenSnapshotCopy(ctx context.Context, preview RecoveryPreview) (domain.Project, error) {
	if err := ctx.Err(); err != nil {
		return domain.Project{}, err
	}
	ticket := preview.ticket
	preview.ticket = nil
	if ticket == nil || ticket.path != "" || ticket.preview != preview {
		return domain.Project{}, ErrRecoveryChanged
	}
	_, p, err := c.readRecovery(ctx, preview.ProjectID, preview.SnapshotID, ticket)
	if err != nil {
		return domain.Project{}, err
	}
	p.ProjectID = newCatalogUUID()
	return p, nil
}

// PreviewOriginal returns the path separately for trusted appcore IO. An
// original can have a user-chosen name outside the snapshot directory.
func (c *RecoveryCatalog) PreviewOriginal(ctx context.Context, pid string) (RecoveryPreview, string, error) {
	v, _, err := c.readOriginal(ctx, pid, nil)
	if err != nil {
		return RecoveryPreview{}, "", err
	}
	return v, v.ticket.path, nil
}

func (c *RecoveryCatalog) OpenOriginal(ctx context.Context, v RecoveryPreview) (domain.Project, error) {
	ticket := v.ticket
	v.ticket = nil
	if ticket == nil || ticket.path == "" || ticket.preview != v {
		return domain.Project{}, ErrRecoveryChanged
	}
	_, p, err := c.readOriginal(ctx, v.ProjectID, ticket)
	return p, err
}

func (c *RecoveryCatalog) readOriginal(ctx context.Context, pid string, ticket *recoveryTicket) (RecoveryPreview, domain.Project, error) {
	var empty RecoveryPreview
	var none domain.Project
	if err := ctx.Err(); err != nil {
		return empty, none, err
	}
	if !domain.IsUUID(pid) {
		return empty, none, ErrRecoveryUnsafePath
	}
	path, err := c.Resolve(pid, "", false)
	if err != nil {
		return empty, none, recoveryAccessError(err)
	}
	before, err := os.Lstat(path)
	if err != nil || !before.Mode().IsRegular() || (ticket != nil && (ticket.path != path || !sameRecoveryFile(ticket.file, before))) {
		return empty, none, ErrRecoveryChanged
	}
	if before.Size() > recoveryCopyLimit {
		return empty, none, ErrRecoveryQuotaExceeded
	}
	f, err := os.Open(path)
	if err != nil {
		return empty, none, ErrRecoveryUnavailable
	}
	defer f.Close()
	opened, err := f.Stat()
	if err != nil || !sameRecoveryFile(before, opened) {
		return empty, none, ErrRecoveryChanged
	}
	p, digest, err := verifyRecoveryBody(ctx, f, opened.Size(), pid, ticket != nil)
	if ctx.Err() != nil {
		return empty, none, ctx.Err()
	}
	if err != nil {
		return empty, none, err
	}
	current, err := c.Resolve(pid, "", false)
	if err != nil || current != path {
		return empty, none, ErrRecoveryChanged
	}
	after, err := os.Lstat(path)
	if err != nil || !sameRecoveryFile(opened, after) {
		return empty, none, ErrRecoveryChanged
	}
	v := RecoveryPreview{ProjectID: pid, UpdatedAt: opened.ModTime().UnixMilli(), Kind: "original",
		Size: opened.Size(), Version: p.Version, PageCount: len(p.Pages), SHA256: digest}
	if ticket == nil {
		v.ticket = &recoveryTicket{preview: v, file: opened, path: path}
		return v, none, nil
	}
	if ticket.preview != v {
		return empty, none, ErrRecoveryChanged
	}
	return v, p, nil
}

func recoveryAccessError(err error) error {
	if errors.Is(err, ErrRecoveryUnsafePath) {
		return ErrRecoveryUnsafePath
	}
	return ErrRecoveryUnavailable
}

func sameRecoveryFile(a, b os.FileInfo) bool {
	return b.Mode().IsRegular() && os.SameFile(a, b) && a.Size() == b.Size() && a.ModTime().Equal(b.ModTime())
}

func (c *RecoveryCatalog) readRecovery(ctx context.Context, pid, id string, ticket *recoveryTicket) (RecoveryPreview, domain.Project, error) {
	var empty RecoveryPreview
	var none domain.Project
	if err := ctx.Err(); err != nil {
		return empty, none, err
	}
	if !domain.IsUUID(pid) || !ValidSnapshotID(id) {
		return empty, none, ErrRecoveryUnsafePath
	}
	base, update := strings.CutPrefix(strings.TrimSuffix(id, domain.ProjectExtension), "update-")
	stamp, uuid, _ := strings.Cut(base, "-")
	ts, err := strconv.ParseInt(stamp, 10, 64)
	if err != nil || ts <= 0 || !domain.IsUUID(uuid) {
		return empty, none, ErrRecoveryUnsafePath
	}
	v := RecoveryPreview{ProjectID: pid, SnapshotID: id, UpdatedAt: ts}
	budget := c.autosaveBytes
	if update {
		v.Kind = "update"
		budget = c.updateBytes
	}
	// Reuse Resolve's handle-relative checks rather than reopening a raw path.
	dir, err := c.projectDir(pid, false)
	if err != nil {
		return empty, none, recoveryAccessError(err)
	}
	defer dir.Close()
	before, err := snapshotFile(dir, id)
	if err != nil {
		return empty, none, recoveryAccessError(err)
	}
	v.Size = before.Size()
	if v.Size > min(budget, recoveryCopyLimit) {
		return empty, none, ErrRecoveryQuotaExceeded
	}
	f, err := dir.Open(id)
	if err != nil {
		return empty, none, ErrRecoveryUnavailable
	}
	defer f.Close()
	opened, err := f.Stat()
	if err != nil || !sameRecoveryFile(before, opened) || (ticket != nil && !sameRecoveryFile(ticket.file, opened)) {
		return empty, none, ErrRecoveryChanged
	}
	p, digest, err := verifyRecoveryBody(ctx, f, v.Size, pid, ticket != nil)
	if ctx.Err() != nil {
		return empty, none, ctx.Err()
	}
	if err != nil {
		return empty, none, err
	}
	v.PageCount, v.Version, v.SHA256 = len(p.Pages), p.Version, digest
	if ticket != nil && ticket.preview != v {
		return empty, none, ErrRecoveryChanged
	}
	// A directory can be replaced while decoding. Resolve again from the
	// trusted anchor instead of checking only the old directory handle.
	current, err := c.projectDir(pid, false)
	if err != nil {
		return empty, none, ErrRecoveryChanged
	}
	defer current.Close()
	after, err := snapshotFile(current, id)
	if err != nil || !sameRecoveryFile(opened, after) {
		return empty, none, ErrRecoveryChanged
	}
	if err := ctx.Err(); err != nil {
		return empty, none, err
	}
	if ticket == nil {
		v.ticket = &recoveryTicket{preview: v, file: opened}
		return v, none, nil
	}
	return v, p, nil
}

// The lazy codec reads the header and manifest, then seeks past the payloads.
// Hash those exact reads, then feed the same hash each validated image in wire
// order. Never hash a second, possibly different, version of the file.
type recoveryStream struct {
	io.Reader
	io.Seeker
}

// Bound the interval between cancellation checks even for a large manifest.
func (r recoveryStream) Read(b []byte) (int, error) {
	return r.Reader.Read(b[:min(len(b), 32<<10)])
}

func verifyRecoveryBody(ctx context.Context, f *os.File, size int64, pid string, keep bool) (domain.Project, string, error) {
	var none domain.Project
	h := sha256.New()
	section := io.NewSectionReader(f, 0, size)
	r := recoveryStream{Reader: io.TeeReader(zipContextReader{ctx, section}, h), Seeker: section}
	p, err := ReadProject(r, size, true)
	if errors.Is(err, domain.ErrUnsupportedVersion) {
		return none, "", domain.ErrUnsupportedVersion
	}
	if err != nil {
		return none, "", domain.ErrInvalidProject
	}
	if p.ProjectID != pid {
		return none, "", ErrRecoveryMismatch
	}
	if len(p.Pages) > 0 {
		if _, err := r.Seek(p.Pages[0].ImageOffset, io.SeekStart); err != nil {
			return none, "", ErrRecoveryUnavailable
		}
	}
	for i := range p.Pages {
		pg := &p.Pages[i]
		pg.ImageBytes, err = readRecoveryImage(ctx, r, pg.Type, pg.Size, keep)
		if err != nil {
			return none, "", err
		}
		pg.ImageOffset = 0
		if pg.ComicLayout == nil {
			continue
		}
		for _, panel := range pg.ComicLayout.Panels {
			if art := panel.Artwork; art != nil {
				art.Payload, err = readRecoveryImage(ctx, r, art.Type, art.Size, keep)
				if err != nil {
					return none, "", err
				}
			}
		}
	}
	if pos, err := section.Seek(0, io.SeekCurrent); err != nil || pos != size {
		return none, "", domain.ErrInvalidProject
	}
	return p, hex.EncodeToString(h.Sum(nil)), nil
}

func readRecoveryImage(ctx context.Context, r io.Reader, mime string, size int64, keep bool) ([]byte, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if size > recoveryScanLimit {
		return nil, ErrRecoveryQuotaExceeded
	}
	// Keep only one bounded encoded image for preview. Check dimensions and
	// decode from identical bytes even if another process edits the snapshot.
	b := make([]byte, size)
	if _, err := io.ReadFull(r, b); err != nil {
		return nil, domain.ErrInvalidProject
	}
	// Render registers WebP for the desktop and headless consumers. A reader
	// without that codec must fail verification rather than trust the header.
	cfg, format, err := image.DecodeConfig(bytes.NewReader(b))
	if err != nil || "image/"+format != mime {
		return nil, domain.ErrInvalidProject
	}
	if !domain.ValidRasterDimensions(cfg.Width, cfg.Height) {
		return nil, ErrRecoveryQuotaExceeded
	}
	if format == "webp" {
		if err := checkRecoveryWebP(b, cfg.Width, cfg.Height); err != nil {
			return nil, err
		}
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	// Account for read-ahead: image.Decode wraps a plain reader in its own
	// buffer, which would hide the GIF trailer and any surplus PNG bytes.
	src := bytes.NewReader(b)
	buffered := bufio.NewReader(zipContextReader{ctx, src})
	img, _, err := image.Decode(buffered)
	if err != nil || img.Bounds().Dx() != cfg.Width || img.Bounds().Dy() != cfg.Height {
		return nil, domain.ErrInvalidProject
	}
	// GIF's single-image decoder stops before the trailer. Reject extra frames
	// rather than treating unchecked data as verified or decoding all frames.
	remaining := src.Len() + buffered.Buffered()
	switch format {
	case "gif":
		if remaining != 1 || b[len(b)-1] != 0x3b {
			return nil, domain.ErrInvalidProject
		}
	case "png":
		if remaining != 0 {
			return nil, domain.ErrInvalidProject
		}
	}
	if !keep {
		return nil, nil
	}
	return b, nil
}

// WebP DecodeConfig can return the VP8X canvas before reading the actual
// frame. Check the inner dimensions too, before allocating decoded pixels.
func checkRecoveryWebP(b []byte, width, height int) error {
	w, h, valid := domain.WebPFrameSize(b)
	if !valid {
		return domain.ErrInvalidProject
	}
	if !domain.ValidRasterDimensions(w, h) {
		return ErrRecoveryQuotaExceeded
	}
	if w != width || h != height {
		return domain.ErrInvalidProject
	}
	return nil
}
