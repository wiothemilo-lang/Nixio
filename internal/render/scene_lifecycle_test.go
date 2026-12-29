package render

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"image"
	"image/png"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

func TestRenderChecksWebPFrameBeforeDecoding(t *testing.T) {
	// The outer canvas declares one pixel. The inner header claims two and
	// is truncated right before its compressed data. Reject before decoding.
	pixel, err := base64.StdEncoding.DecodeString("UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==")
	if err != nil {
		t.Fatal(err)
	}
	raw := append(bytes.Clone(pixel[:12]), []byte("VP8X\x0a\x00\x00\x00")...)
	raw = append(raw, make([]byte, 10)...)
	raw = append(raw, pixel[12:26]...)
	binary.LittleEndian.PutUint32(raw[4:], uint32(len(raw)-8))
	binary.LittleEndian.PutUint32(raw[34:], 5)
	raw[39] = 1
	if _, err := RenderPageImage(&domain.Page{ImageBytes: raw}, RenderOptions{SourceOnly: true}); !errors.Is(err, ErrImageLimit) {
		t.Fatalf("decoded inconsistent frame: %v", err)
	}
}

func TestRenderRejectsLongEdgeBeforeReadingPixelData(t *testing.T) {
	for _, size := range []image.Point{{X: domain.RasterDimensionLimit + 1, Y: 1}, {X: 1, Y: domain.RasterDimensionLimit + 1}} {
		var buf bytes.Buffer
		if err := png.Encode(&buf, image.NewNRGBA(image.Rectangle{Max: size})); err != nil {
			t.Fatal(err)
		}
		// Keep IHDR but omit IDAT. A decode error would indicate that the
		// expensive decoder was entered before checking the dimensions.
		page := &domain.Page{ImageBytes: buf.Bytes()[:33]}
		if _, err := RenderPageImage(page, RenderOptions{}); !errors.Is(err, ErrImageLimit) {
			t.Fatalf("%v got %v", size, err)
		}
	}
}

func TestRenderPreservesSourceAlphaAndHonorsCancelWhileReading(t *testing.T) {
	m := image.NewNRGBA(image.Rect(0, 0, 256, 256))
	for i := range m.Pix {
		m.Pix[i] = byte((i*17 + i/4) & 255)
	}
	var buf bytes.Buffer
	enc := png.Encoder{CompressionLevel: png.NoCompression}
	if err := enc.Encode(&buf, m); err != nil {
		t.Fatal(err)
	}
	page := &domain.Page{ImageBytes: buf.Bytes()}
	copyOfInput := bytes.Clone(page.ImageBytes)
	got, err := RenderPageImage(page, RenderOptions{})
	if err != nil || !bytes.Equal(got.Pix, m.Pix) || !bytes.Equal(page.ImageBytes, copyOfInput) {
		t.Fatalf("source-only pixel or input mutation: %v", err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	cut := &cancelAfterReads{Context: ctx, cancel: cancel, remaining: 5}
	if img, err := RenderPageImageContext(cut, page, RenderOptions{}); !errors.Is(err, context.Canceled) || img != nil {
		t.Fatalf("canceled decode produced an image=%t err=%v", img != nil, err)
	}
}

type cancelAfterReads struct {
	context.Context
	cancel    context.CancelFunc
	remaining int
}

func (c *cancelAfterReads) Err() error {
	c.remaining--
	if c.remaining == 0 {
		c.cancel()
	}
	return c.Context.Err()
}
