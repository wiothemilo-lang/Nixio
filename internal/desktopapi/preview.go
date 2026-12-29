package desktopapi

import (
	"bytes"
	"context"
	"errors"
	"image/png"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/render"
)

var errPreviewLimit = errors.New("PREVIEW_LIMIT")

// A growing bytes.Buffer may double past the attachment budget before the
// first length check. Keep bounded chunks, joining only a successful stream.
type previewWriter struct {
	ctx       context.Context
	remaining int
	chunks    [][]byte
}

func (w *previewWriter) Write(p []byte) (int, error) {
	if err := w.ctx.Err(); err != nil {
		return 0, err
	}
	if len(p) > w.remaining {
		return 0, errPreviewLimit
	}
	if len(p) != 0 {
		w.chunks = append(w.chunks, bytes.Clone(p))
		w.remaining -= len(p)
	}
	return len(p), nil
}

func encodePreview(ctx context.Context, page *domain.Page, strict bool, limit int) ([]byte, int, int, error) {
	img, err := render.RenderPageImageContext(ctx, page, render.RenderOptions{StrictUnsupported: strict})
	if err != nil {
		return nil, 0, 0, err
	}
	b := img.Bounds()
	w := previewWriter{ctx: ctx, remaining: limit}
	if err := png.Encode(&w, img); err != nil {
		return nil, 0, 0, err
	}
	if err := ctx.Err(); err != nil {
		return nil, 0, 0, err
	}
	return bytes.Join(w.chunks, nil), b.Dx(), b.Dy(), nil
}
