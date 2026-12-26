// Package chapterexport renders pages from one captured document and delegates
// artifact publication to the application storage adapter.
package chapterexport

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"image"
	"image/png"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/render"
)

var (
	ErrNoActivePage       = errors.New("ERR_NO_ACTIVE_PAGE")
	ErrSourceCollision    = errors.New("EXPORT_SOURCE_COLLISION")
	ErrUnsupportedProfile = errors.New("UNSUPPORTED_ZIP_PROFILE")
	ErrRasterLimit        = errors.New("export raster limit exceeded")
)

// Source contains only the immutable pages and paths needed for one export.
// The caller captures it before rendering and never changes its page contents.
type Source struct {
	Pages      []domain.Page
	ActivePath string
	OutputDir  string
}

// ArtifactWriter publishes verified exports atomically. The chapter writer
// consumes the producer synchronously in page order and includes the manifest.
type ArtifactWriter interface {
	WritePNG(path string, pngBytes []byte) (width, height int, err error)
	WriteChapterZIP(ctx context.Context, path string, names []string, profile string, produce func(int, io.Writer) error) error
}

type Service struct {
	writer ArtifactWriter
}

func New(writer ArtifactWriter) Service {
	return Service{writer: writer}
}

// The same file may be reachable through a different hard link or path alias.
func checkDestination(source, dest string) error {
	if source == "" {
		return nil
	}
	if filepath.Clean(source) == filepath.Clean(dest) {
		return ErrSourceCollision
	}
	sourceInfo, sourceErr := os.Stat(source)
	destInfo, destErr := os.Stat(dest)
	if sourceErr == nil && destErr == nil && os.SameFile(sourceInfo, destInfo) {
		return ErrSourceCollision
	}
	return nil
}

// PagePNG renders one page through the shared renderer and publishes a verified PNG.
func (s Service) PagePNG(source Source, pageIndex int, dest string, strict bool) (int, int, error) {
	if pageIndex < 0 || pageIndex >= len(source.Pages) {
		return 0, 0, ErrNoActivePage
	}
	pg := source.Pages[pageIndex]
	if dest == "" {
		base := strings.TrimSuffix(filepath.Base(pg.Name), filepath.Ext(pg.Name))
		if base == "" {
			base = fmt.Sprintf("page-%02d", pageIndex+1)
		}
		dest = filepath.Join(source.OutputDir, base+".png")
	}
	if err := checkDestination(source.ActivePath, dest); err != nil {
		return 0, 0, err
	}
	pngBytes, err := render.CompositePagePNG(&pg, render.RenderOptions{StrictUnsupported: strict})
	if err != nil {
		return 0, 0, err
	}
	return s.writer.WritePNG(dest, pngBytes)
}

// ChapterZIP streams verified PNG entries without retaining the encoded chapter.
func (s Service) ChapterZIP(ctx context.Context, source Source, dest, profile string, strict bool, onProgress func(done, total int)) (int, error) {
	if len(source.Pages) == 0 {
		return 0, ErrNoActivePage
	}
	if profile == "" {
		profile = domain.DefaultExportProfileID
	}
	if dest == "" {
		dest = filepath.Join(source.OutputDir, "nixio-chapter.zip")
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	if profile != domain.DefaultExportProfileID {
		return 0, ErrUnsupportedProfile
	}
	if err := checkDestination(source.ActivePath, dest); err != nil {
		return 0, err
	}

	total := len(source.Pages)
	pad := 2
	if total >= 100 {
		pad = 3
	}
	names := make([]string, total)
	for i := range names {
		names[i] = fmt.Sprintf("page-%0*d.png", pad, i+1)
	}
	err := s.writer.WriteChapterZIP(ctx, dest, names, profile, func(i int, w io.Writer) error {
		pg := &source.Pages[i]
		cfg, _, err := image.DecodeConfig(bytes.NewReader(pg.ImageBytes))
		if err != nil {
			return fmt.Errorf("page %d: %w", i+1, err)
		}
		if cfg.Width <= 0 || cfg.Height <= 0 || cfg.Width > 16384 || cfg.Height > 16384 || cfg.Width > 25_000_000/cfg.Height {
			return ErrRasterLimit
		}
		img, err := render.RenderPageImage(pg, render.RenderOptions{StrictUnsupported: strict})
		if err != nil {
			return fmt.Errorf("page %d (%s): %w", i+1, pg.Name, err)
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := png.Encode(w, img); err != nil {
			return err
		}
		if onProgress != nil {
			onProgress(i+1, total)
		}
		return ctx.Err()
	})
	if err != nil {
		return 0, err
	}
	return total, nil
}
