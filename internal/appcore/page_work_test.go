package appcore

import (
	"bytes"
	"context"
	"errors"
	"image/color"
	"math"
	"sync"
	"sync/atomic"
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

func TestOCRRejectsMalformedRowsAndKeepsBoundaryRows(t *testing.T) {
	for _, tc := range []struct {
		name  string
		field string
		value any
	}{
		{"blank text", "text", " \t"},
		{"non-string text", "text", 19.},
		{"negative confidence", "confidence", -0.01},
		{"confidence over 100", "confidence", 100.01},
		{"non-finite confidence", "confidence", math.NaN()},
		{"non-numeric confidence", "confidence", "90"},
		{"short box", "box", []any{0., 0., 1000.}},
		{"inverted box", "box", []any{900., 0., 800., 1000.}},
		{"zero area", "box", []any{0., 0., 0., 1000.}},
		{"outside page", "box", []any{0., 0., 1001., 1000.}},
		{"negative coordinate", "box", []any{-1., 0., 1000., 1000.}},
		{"fractional coordinate", "box", []any{1.25, 0., 1000., 1000.}},
		{"non-finite coordinate", "box", []any{math.NaN(), 0., 1000., 1000.}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctrl := pageFixture(t, func([]byte) imagebridge.Reply {
				row := map[string]any{"text": "malformed", "confidence": 99., "box": []any{0., 0., 1000., 1000.}}
				row[tc.field] = tc.value
				atThreshold := map[string]any{"text": "accepted", "confidence": 65., "box": []any{0., 0., 1000., 1000.}}
				belowThreshold := map[string]any{"text": "inspect", "confidence": 64.99, "box": []any{0., 0., 10., 10.}}
				return imagebridge.Reply{Meta: map[string]any{"lines": []any{row, atThreshold, belowThreshold}}}
			})
			before := ctrl.Engine.Snapshot()
			rows, err := ctrl.RunPageOCR(t.Context(), 0, "eng", 11, nil)
			if err != nil || len(rows) != 2 || rows[0].Text != "accepted" || rows[1].Text != "inspect" {
				t.Fatalf("unexpected review rows: %+v, %v", rows, err)
			}
			if rows[0].Box != [4]int{0, 0, 1000, 1000} || !rows[0].Selected || rows[0].LowConfidence || rows[1].Selected || !rows[1].LowConfidence {
				t.Fatalf("boundary or confidence handling failed: %+v", rows)
			}
			if current := ctrl.Engine.Snapshot(); current.State != before.State || current.CanUndo {
				t.Fatal("OCR preview mutated the document")
			}
		})
	}
}

func TestOCRLateReplyCannotReplaceNewInbox(t *testing.T) {
	for _, reason := range []string{"new OCR request", "manual text edit", "canceled context"} {
		t.Run(reason, func(t *testing.T) {
			var calls atomic.Int32
			started, release := make(chan struct{}), make(chan struct{})
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			var releaseOnce sync.Once
			finish := func() { releaseOnce.Do(func() { close(release) }) }
			defer finish()
			ctrl := pageFixture(t, func([]byte) imagebridge.Reply {
				if calls.Add(1) == 1 {
					close(started)
					<-release
				}
				return lines()
			})
			done := make(chan error, 1)
			go func() {
				_, err := ctrl.RunPageOCR(ctx, 0, "eng", 11, nil)
				done <- err
			}()
			<-started
			wantErr := domain.ErrStaleRevision
			switch reason {
			case "new OCR request":
				latest, err := ctrl.RunPageOCR(t.Context(), 0, "eng", 11, nil)
				if err != nil || len(latest) != 1 || !ctrl.EditOCRRow(0, latest[0], "new inbox", true) {
					t.Fatalf("could not publish new inbox: %v, %v", latest, err)
				}
			case "manual text edit":
				item := ctrl.BuildDialogueFocusItems()[0]
				_, _, err := ctrl.Engine.ApplyAt(ctrl.Engine.Snapshot().State, document.UpdateBoxTextCommand{PageIndex: 0, BoxID: item.BoxID, Text: "manual edit"})
				if err != nil {
					t.Fatal(err)
				}
			case "canceled context":
				cancel()
				wantErr = context.Canceled
			}
			before := ctrl.Engine.Snapshot()
			finish()
			if err := <-done; !errors.Is(err, wantErr) {
				t.Fatalf("expected %v, got %v", wantErr, err)
			}
			inbox := ctrl.OCRInbox()
			if reason == "new OCR request" {
				if len(inbox) != 1 || inbox[0].Text != "new inbox" {
					t.Fatalf("late request replaced the new row: %v", inbox)
				}
			} else if len(inbox) != 0 {
				t.Fatalf("late OCR published review rows: %v", inbox)
			}
			if after := ctrl.Engine.Snapshot(); after.State != before.State || after.Project.Pages[0].Boxes[0].Text != before.Project.Pages[0].Boxes[0].Text {
				t.Fatal("late OCR modified document")
			}
		})
	}
}

func TestOCREditRequiresExpectedRowAndRevision(t *testing.T) {
	ctrl := pageFixture(t, func([]byte) imagebridge.Reply { return lines() })
	rows, err := ctrl.RunPageOCR(t.Context(), 0, "eng", 11, nil)
	if err != nil || len(rows) != 1 || !ctrl.EditOCRRow(0, rows[0], "first edit", true) {
		t.Fatalf("failed to edit active row: %v", err)
	}
	if ctrl.EditOCRRow(0, rows[0], "late edit", true) {
		t.Fatal("overwrote a newer review edit")
	}
	current := ctrl.OCRInbox()[0]
	active := ctrl.Engine.Snapshot()
	if _, _, err = ctrl.Engine.ApplyAt(active.State, document.RotateBoxCommand{PageIndex: 0, BoxID: document.BoxKey(active.Project.Pages[0].Boxes[0]), Rotation: 12}); err != nil {
		t.Fatal(err)
	}
	if ctrl.EditOCRRow(0, current, "stale edit", true) {
		t.Fatal("accepted edit from an older revision")
	}
	if count, err := ctrl.AcceptSelectedOCR(); count != 0 || !errors.Is(err, domain.ErrStaleRevision) {
		t.Fatalf("accepted stale inbox: %d, %v", count, err)
	}
}
