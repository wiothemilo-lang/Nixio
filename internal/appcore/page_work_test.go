package appcore

import (
	"bytes"
	"context"
	"errors"
	"image/color"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/imagebridge"
)

type testPageWorker func([]byte) imagebridge.Reply

func (testPageWorker) Available() bool { return true }
func (f testPageWorker) Call(_ context.Context, _ string, _ map[string]any, data []byte, _ imagebridge.ProgressCallback) (imagebridge.Reply, error) {
	return f(data), nil
}

func pageFixture(t *testing.T, f testPageWorker) *Controller {
	c := &Controller{Engine: document.NewEngine(), previewWorker: f}
	if _, err := c.Engine.Open(makeProjectFixture(t, "base")); err != nil {
		t.Fatal(err)
	}
	return c
}
func lines() imagebridge.Reply {
	row := map[string]any{"id": "L1", "box": []any{950., 960., 1000., 1000.}, "text": "test", "confidence": 90.}
	return imagebridge.Reply{Meta: map[string]any{"lines": []any{row, row, map[string]any{"text": "invalid", "confidence": 101.}}}}
}
func TestPageWorkReopen(t *testing.T) {
	started, finish := make(chan struct{}), make(chan struct{})
	c := pageFixture(t, func([]byte) imagebridge.Reply { close(started); <-finish; return lines() })
	done := make(chan error)
	go func() { _, err := c.RunPageOCR(context.Background(), 0, "eng", 11, nil); done <- err }()
	<-started
	if _, err := c.Engine.Open(*c.Engine.Snapshot().Project); err != nil {
		t.Fatal(err)
	}
	close(finish)
	if err := <-done; !errors.Is(err, domain.ErrStaleRevision) || len(c.OCRInbox()) != 0 {
		t.Fatalf("late OCR published: %v", err)
	}
}
func TestPageWorkROI(t *testing.T) {
	for _, alpha := range []bool{true, false} {
		c := pageFixture(t, func(data []byte) imagebridge.Reply {
			out := bytes.Clone(data)
			for i := 0; i < len(out); i += 4 {
				out[i+3] = 42
				if !alpha {
					out[i] = 0
				}
			}
			return imagebridge.Reply{Data: out}
		})
		p, err := c.PreviewPageRedraw(context.Background(), 0, "redraw", &domain.Rect{X: .25, Y: .25, W: .25, H: .25}, nil)
		if err != nil {
			t.Fatal(err)
		}
		if p.ChangedPx != 1024 {
			t.Errorf("alpha-only=%t got %d", alpha, p.ChangedPx)
		}
		img, _, _, _ := decodeImageToNRGBA(p.PreviewPNG)
		if img.Pix[3] != 255 {
			t.Error("padding changed")
		}
	}
}
func TestPageWorkNoOp(t *testing.T) {
	c := pageFixture(t, func(data []byte) imagebridge.Reply { return imagebridge.Reply{Data: data} })
	if _, err := c.PreviewPageRedraw(context.Background(), 0, "tone", nil, nil); err != nil {
		t.Fatal(err)
	}
	s, err := c.CommitRedrawPreview()
	if err != nil || s.CanUndo || s.State.Dirty {
		t.Fatalf("noop dirty: %v %v", s.State, err)
	}
}

func TestPageWorkEpochAndAccept(t *testing.T) {
	c := pageFixture(t, func([]byte) imagebridge.Reply { return lines() })
	base := c.Engine.Snapshot()
	old, _ := c.BeginPageWork(base, 0, true)
	for run := 0; run < 2; run++ {
		rows, err := c.RunPageOCR(t.Context(), 0, "eng", 11, nil)
		if err != nil || len(rows) != 1 {
			t.Fatalf("rows: %v %v", rows, err)
		}
		if _, err = c.RunPageOCRWork(t.Context(), old, "eng", 11, nil); !errors.Is(err, domain.ErrStaleRevision) {
			t.Fatal("queued stale ticket was dispatched")
		}
		if !c.EditOCRRow(0, rows[0], "corrected", true) {
			t.Fatal("edit")
		}
		n, err := c.AcceptSelectedOCR()
		if err != nil || n != 1-run {
			t.Fatalf("accept %d: %v", n, err)
		}
	}
	snap := c.Engine.Snapshot()
	b := snap.Project.Pages[0].Boxes[1]
	if !domain.IsUUID(b.ExchangeID) || b.Text != "corrected" || b.X+b.W > 1 || b.Y+b.H > 1 || snap.State.Revision != base.State.Revision+1 {
		t.Fatalf("bad box or duplicate: %+v", b)
	}
}
func TestPageWorkStaleApply(t *testing.T) {
	c := pageFixture(t, func(data []byte) imagebridge.Reply {
		out := bytes.Clone(data)
		out[3] = 0
		return imagebridge.Reply{Data: out}
	})
	if _, err := c.PreviewPageRedraw(t.Context(), 0, "tone", nil, nil); err != nil {
		t.Fatal(err)
	}
	if _, err := c.Engine.Open(*c.Engine.Snapshot().Project); err != nil {
		t.Fatal(err)
	}
	if _, err := c.CommitRedrawPreview(); !errors.Is(err, domain.ErrStaleRevision) || c.Engine.Snapshot().CanUndo {
		t.Fatalf("stale apply: %v", err)
	}
}

func TestPageWorkTileEdgesAndInvalidLength(t *testing.T) {
	calls := 0
	c := pageFixture(t, func(data []byte) imagebridge.Reply {
		calls++
		if len(data) > 1600000*4 {
			t.Fatal("worker pixel ceiling exceeded")
		}
		return imagebridge.Reply{Data: make([]byte, len(data))}
	})
	p := c.Engine.Snapshot().Project
	pg := &p.Pages[0]
	pg.Width, pg.Height = 1025, 128
	pg.ImageBytes = makePNGBytes(t, 1025, 128, color.NRGBA{A: 255})
	pg.Size = int64(len(pg.ImageBytes))
	if _, err := c.Engine.Open(*p); err != nil {
		t.Fatal(err)
	}
	region := &domain.Rect{W: 1, H: 1}
	got, err := c.PreviewPageRedraw(t.Context(), 0, "redraw", region, nil)
	if err != nil || calls != 2 || got.ChangedPx != 1025*128 {
		t.Fatalf("tile seam or invalid remainder %v %d", err, calls)
	}
	c.previewWorker = testPageWorker(func([]byte) imagebridge.Reply { return imagebridge.Reply{Data: []byte{1}} })
	if _, err := c.PreviewPageRedraw(t.Context(), 0, "redraw", region, nil); err == nil || c.CurrentRedrawPreview() != nil || c.Engine.Snapshot().State.Dirty {
		t.Fatal("invalid reply published")
	}
}
