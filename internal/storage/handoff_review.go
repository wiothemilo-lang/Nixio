package storage

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

var ErrHandoffChanged = errors.New("HANDOFF_CHANGED")

// HandoffReview is a process-local receipt for the profile and the complete
// ordered set of names, sizes and digests. No ZIP handle, project, JSON or
// image survives the review. Display copies cannot change the receipt.
type HandoffReview struct {
	path     string
	manifest HandoffManifest
	pages    int
	load     HandoffAssetLoader
}

func (v HandoffReview) Manifest() HandoffManifest {
	m := v.manifest
	m.Records = slices.Clone(m.Records)
	return m
}

func (v HandoffReview) PageCount() int { return v.pages }

// Match inspectArtwork in the Electron reader. The rest of each scan still
// passes through readHandoffRecord's CRC and digest on this same stream.
func handoffImagePrefix(r io.Reader, size int64) ([]byte, error) {
	b := make([]byte, min(size, 12))
	if _, err := io.ReadFull(r, b); err != nil {
		return nil, err
	}
	_, err := io.CopyN(io.Discard, r, size-int64(len(b)))
	return b, err
}

func ReviewHandoff(ctx context.Context, path string, load HandoffAssetLoader) (HandoffReview, error) {
	if path == "" {
		return HandoffReview{}, ErrInvalidHandoff
	}
	abs, err := filepath.Abs(path)
	if err != nil {
		return HandoffReview{}, ErrInvalidHandoff
	}
	p, err := readHandoff(ctx, abs, load, nil, false)
	if err != nil {
		return HandoffReview{}, err
	}
	return HandoffReview{path: abs, manifest: p.Manifest, pages: len(p.Project.Pages), load: load}, nil
}

// ReadProject keeps the source UUID. Appcore assigns the new identity only
// after validating the complete package against the reviewed inventory.
func (v HandoffReview) ReadProject(ctx context.Context) (domain.Project, error) {
	if v.path == "" {
		return domain.Project{}, ErrHandoffChanged
	}
	p, err := readHandoff(ctx, v.path, v.load, &v.manifest, true)
	return p.Project, err
}

// SaveAs always takes a user-chosen destination. Never join a ZIP entry name
// to a directory. A project copy gets a new UUID; exchange JSON keeps its
// original IDs so it can be matched against the sender's project.
func (v HandoffReview) SaveAs(ctx context.Context, name, dest, newID string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if v.path == "" {
		return ErrHandoffChanged
	}
	if !slices.ContainsFunc(v.manifest.Records, func(r HandoffRecord) bool { return r.Name == name }) ||
		!strings.EqualFold(filepath.Ext(dest), filepath.Ext(name)) {
		return ErrInvalidHandoff
	}
	project := name == handoffProjectName
	if project && !domain.IsUUID(newID) {
		return ErrInvalidHandoff
	}
	var data []byte
	load := v.load
	if handoffAssetName(name) && v.load != nil {
		load = func(ctx context.Context, key string) ([]byte, error) {
			b, err := v.load(ctx, key)
			if key == name && err == nil && len(b) <= HandoffAssetLimit {
				data = bytes.Clone(b)
			}
			return b, err
		}
	}
	p, err := readHandoff(ctx, v.path, load, &v.manifest, project)
	if err != nil {
		return err
	}
	if project {
		if strings.EqualFold(p.Project.ProjectID, newID) {
			return ErrInvalidHandoff
		}
		p.Project.ProjectID = newID
	} else {
		if extra := p.Extras.entries()[name]; extra != nil {
			data = *extra
		}
		if len(data) == 0 {
			return ErrInvalidHandoff
		}
	}
	f, err := os.CreateTemp(filepath.Dir(dest), ".nixio-copy-*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	w := zipWriter(ctx, f, HandoffPackageLimit)
	if project {
		_, _, err = EncodeProjectToWriter(w, p.Project, nil)
	} else {
		_, err = w.Write(data)
	}
	if err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	return os.Link(f.Name(), dest)
}
