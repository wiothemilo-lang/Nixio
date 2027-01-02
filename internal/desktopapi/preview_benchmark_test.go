package desktopapi

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"image"
	"image/png"
	"math/rand/v2"
	"runtime"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/ipc"
)

// The alpha channel and high entropy force the PNG across the attachment cap.
// Use a fresh process per sample to separate peak working set from retained bytes.
func BenchmarkPreviewOwnership(b *testing.B) {
	for _, tc := range []struct {
		name      string
		w, h      int
		oversized bool
	}{{"Alpha", 1024, 768, false}, {"Oversized", 3072, 2160, true}} {
		b.Run(tc.name, func(b *testing.B) {
			s := New(Options{UserDataDir: b.TempDir(), DisableAI: true})
			b.Cleanup(s.Controller().Shutdown)
			raw := previewFixture(b, tc.w, tc.h)
			p := document.NewEmptyProject()
			p.CurrentPage = 0
			p.Pages = []domain.Page{{Name: "preview.png", Type: "image/png", Width: tc.w, Height: tc.h, ImageBytes: raw, Size: int64(len(raw)), Boxes: []domain.Box{}, Unplaced: []domain.UnplacedLine{}}}
			if _, err := s.ctrl.OpenNewProject(*p, false); err != nil {
				b.Fatal(err)
			}
			b.Logf(`{"width":%d,"height":%d,"codec":"PNG","sourceBytes":%d,"sha256":"%x"}`, tc.w, tc.h, len(raw), sha256.Sum256(raw))
			req := ipc.Request{ID: "preview", Method: MethodRenderPreview, Args: json.RawMessage(`{"pageIndex":0}`)}
			runtime.GC()
			b.ReportAllocs()
			var emitted int
			for b.Loop() {
				emitted = 0
				res, err := s.Handle(b.Context(), req, func(ipc.Event) {}, func(a ipc.BinaryAttachment) { emitted += len(a.Data) })
				if tc.oversized {
					if err == nil || err.Code != ipc.CodeTooLarge || emitted != 0 || res != nil || s.AttachmentCount() != 0 {
						b.Fatalf("oversized render leaked: err=%v bytes=%d retained=%d", err, emitted, s.AttachmentCount())
					}
				} else if err != nil || emitted == 0 || emitted > MaxPreviewBytes || s.AttachmentCount() != 1 {
					b.Fatalf("valid preview failed: %v, emitted=%d", err, emitted)
				}
			}
			b.ReportMetric(float64(emitted), "emitted-B/op")
		})
	}
}

func previewFixture(t testing.TB, w, h int) []byte {
	t.Helper()
	m := image.NewNRGBA(image.Rect(0, 0, w, h))
	rng := rand.NewPCG(28, 12)
	for i := range m.Pix {
		m.Pix[i] = byte(rng.Uint64())
	}
	var buf bytes.Buffer
	buf.Grow(len(m.Pix) + h + 64*1024)
	enc := png.Encoder{CompressionLevel: png.NoCompression}
	if err := enc.Encode(&buf, m); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}
