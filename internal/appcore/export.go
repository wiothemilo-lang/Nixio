package appcore

import (
	"context"
	"errors"
	"io"
	"path/filepath"

	"github.com/wiothemilo-lang/Nixio/internal/appcore/internal/chapterexport"
	"github.com/wiothemilo-lang/Nixio/internal/storage"
)

var (
	ErrNoActivePage          = chapterexport.ErrNoActivePage
	ErrExportSourceCollision = chapterexport.ErrSourceCollision
)

type atomicExportWriter struct{}

func (atomicExportWriter) WritePNG(path string, data []byte) (int, int, error) {
	return storage.WriteVerifiedPNG(path, data)
}

func (atomicExportWriter) WriteChapterZIP(ctx context.Context, path string, names []string, profile string, produce func(int, io.Writer) error) error {
	return storage.WriteZipStream(ctx, path, names, profile, true, produce)
}

func (c *Controller) captureExportSource() chapterexport.Source {
	snap := c.Engine.Snapshot()
	source := chapterexport.Source{
		ActivePath: c.ActivePath(),
		OutputDir:  filepath.Join(c.UserDataDir, "exports"),
	}
	if snap.Project != nil {
		source.Pages = snap.Project.Pages
	}
	return source
}

// ExportPagePNG composites the page through the shared scene renderer and writes a verified PNG (P0-A2, D07).
func (c *Controller) ExportPagePNG(pageIdx int, dest string, strict bool) (int, int, error) {
	return chapterexport.New(atomicExportWriter{}).PagePNG(c.captureExportSource(), pageIdx, dest, strict)
}

// ExportChapterZIP composites every page in the chapter and writes a verified deterministic ZIP (P0-A2, D07).
func (c *Controller) ExportChapterZIP(ctx context.Context, dest string, profile string, strict bool, onProgress func(done, total int)) (int, error) {
	n, err := chapterexport.New(atomicExportWriter{}).ChapterZIP(ctx, c.captureExportSource(), dest, profile, strict, onProgress)
	if errors.Is(err, chapterexport.ErrRasterLimit) {
		return 0, storage.ErrZipLimitExceeded
	}
	return n, err
}
