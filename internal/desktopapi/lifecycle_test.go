package desktopapi

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/wiothemilo-lang/Nixio/internal/appcore"
	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/ipc"
)

func TestPreviewEncoderChecksLimitBeforePublishAndRetainsNoPartialData(t *testing.T) {
	page := &domain.Page{ImageBytes: previewFixture(t, 128, 64)}
	data, w, h, err := encodePreview(t.Context(), page, true, MaxPreviewBytes)
	if err != nil || w != 128 || h != 64 || len(data) == 0 {
		t.Fatal("missing reference preview", err)
	}
	for _, budget := range []int{0, 1, len(data) - 1, len(data), len(data) + 1} {
		got, width, height, err := encodePreview(t.Context(), page, true, budget)
		if budget < len(data) {
			if !errors.Is(err, errPreviewLimit) || got != nil || width != 0 || height != 0 {
				t.Fatalf("budget %d: partial preview, err=%v len=%d", budget, err, len(got))
			}
		} else if err != nil || !bytes.Equal(got, data) || w != width || h != height {
			t.Fatalf("budget %d: changed valid preview", budget)
		}
	}
	ctx, cancel := context.WithCancel(t.Context())
	writer := previewWriter{ctx: ctx, remaining: 3}
	if n, err := writer.Write([]byte{1, 2}); n != 2 || err != nil {
		t.Fatal(n, err)
	}
	cancel()
	if n, err := writer.Write([]byte{3}); n != 0 || !errors.Is(err, context.Canceled) || writer.remaining != 1 {
		t.Fatal("canceled writer consumed bytes")
	}
}

func chapterService(t *testing.T) (*Service, string) {
	t.Helper()
	dir := t.TempDir()
	s := New(Options{UserDataDir: dir, DisableAI: true})
	t.Cleanup(s.ctrl.Shutdown)
	snap, err := s.ctrl.OpenSample(appcore.BuildOfflineSampleProject(), false)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "ページ 1.png")
	if err := os.WriteFile(path, snap.Project.Pages[0].ImageBytes, 0600); err != nil {
		t.Fatal(err)
	}
	return s, path
}

func TestCanceledImportAndPreviewDoNotPublish(t *testing.T) {
	for _, method := range []string{MethodImportPaths, MethodRenderPreview} {
		t.Run(method, func(t *testing.T) {
			s, path := chapterService(t)
			before := s.ctrl.Snapshot().State
			req := ipc.Request{ID: "cancel", Method: method, Generation: before.Generation, DocumentID: before.ProjectID}
			if method == MethodImportPaths {
				req.Args = args(t, importPathsArgs{Paths: []string{path}, Direction: "rtl"})
			} else {
				req.Args = args(t, renderPreviewArgs{})
			}
			ctx, cancel := context.WithCancel(t.Context())
			cancel()
			emitted := false
			res, err := s.Handle(ctx, req, func(ipc.Event) { emitted = true }, func(ipc.BinaryAttachment) { emitted = true })
			if res != nil || err == nil || emitted || s.AttachmentCount() != 0 || s.ctrl.Snapshot().State != before || s.ctrl.PendingTransition() != nil {
				t.Fatalf("canceled request published work: result=%T error=%v emitted=%t retained=%d", res, err, emitted, s.AttachmentCount())
			}
		})
	}
}

func TestDocumentCursorNeverAuthorizesDiscard(t *testing.T) {
	for _, method := range []string{MethodImportPaths, MethodNewProject} {
		t.Run(method, func(t *testing.T) {
			s, path := chapterService(t)
			snap := s.ctrl.Snapshot()
			id := document.BoxKey(snap.Project.Pages[0].Boxes[0])
			_, edited, err := s.ctrl.ApplyEdit(snap.State, document.UpdateBoxTextCommand{BoxID: id, Text: "keep me"})
			if err != nil || !edited.State.Dirty {
				t.Fatal("fixture has no pending edit", err)
			}
			req := ipc.Request{ID: "switch", Method: method, Generation: edited.State.Generation, DocumentID: edited.State.ProjectID, ExpectedRevision: edited.State.Revision}
			if method == MethodImportPaths {
				req.Args = args(t, importPathsArgs{Paths: []string{path}, Direction: "ltr"})
			}
			_, herr, _, _ := call(t, s, req)
			if herr == nil || herr.Code != ipc.CodeNeedsConfirm || s.ctrl.PendingTransition() == nil || s.ctrl.Snapshot().State != edited.State {
				t.Fatalf("a valid cursor discarded unsaved dialogue: %v", herr)
			}
			if _, herr, _, _ = call(t, s, ipc.Request{ID: "confirm", Method: MethodResolveTrans, Args: args(t, resolveTransitionArgs{})}); herr != nil {
				t.Fatal(herr)
			}
			after := s.ctrl.Snapshot()
			if after.State.Generation == edited.State.Generation || after.CanUndo || s.ctrl.ActivePath() != "" || s.ctrl.PendingTransition() != nil {
				t.Fatalf("bad post-confirmation state: %+v", after.State)
			}
			if method == MethodImportPaths && (len(after.Project.Pages) != 1 || after.Project.Settings["direction"] != "ltr") {
				t.Fatal("confirmation did not open the staged chapter")
			}
		})
	}
}

func TestAttachmentExpiresAndCannotSurviveAnOutOfBandEdit(t *testing.T) {
	s, _ := chapterService(t)
	snap := s.ctrl.Snapshot()
	preview := func() string {
		res, err, blobs, _ := call(t, s, ipc.Request{ID: "preview", Method: MethodRenderPreview, Args: args(t, renderPreviewArgs{})})
		if err != nil || len(blobs) != 1 {
			t.Fatalf("preview: payloads=%d err=%v", len(blobs), err)
		}
		return res.(PreviewResult).Token
	}
	lookup := func(id string) bool {
		_, ok := s.LookupAttachment(id, snap.State.ProjectID, snap.State.Generation, snap.State.Revision)
		return ok
	}
	old := preview()
	s.mu.Lock()
	s.releaseExpiredLocked(time.Now().Add(AttachmentTTL))
	s.mu.Unlock()
	if lookup(old) || s.AttachmentCount() != 0 {
		t.Fatal("expired preview still available")
	}
	current := preview()
	if _, _, err := s.ctrl.ApplyEdit(snap.State, document.UpdateBoxTextCommand{BoxID: document.BoxKey(snap.Project.Pages[0].Boxes[0]), Text: "edited"}); err != nil {
		t.Fatal(err)
	}
	if lookup(current) || s.AttachmentCount() != 0 {
		t.Fatal("old attachment retrieved with stale cursor after a document edit")
	}
}
