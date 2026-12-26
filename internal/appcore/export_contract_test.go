package appcore

import (
	"archive/zip"
	"bytes"
	"context"
	"errors"
	"image/color"
	"image/png"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/storage"
)

func TestChapterExportUsesCapturedPagesAfterProjectSwitch(t *testing.T) {
	dir := t.TempDir()
	c := NewController(Options{UserDataDir: dir})
	t.Cleanup(c.Shutdown)

	chapter := makeProjectFixture(t, "captured chapter")
	second := chapter.Pages[0]
	second.ID = document.NewPageID()
	second.ExchangeID = second.ID
	second.Name = "second.png"
	second.Boxes = []domain.Box{}
	wantCorner := color.NRGBA{R: 31, G: 46, B: 63, A: 255}
	second.ImageBytes = makePNGBytes(t, 128, 128, wantCorner)
	second.Size = int64(len(second.ImageBytes))
	chapter.Pages = append(chapter.Pages, second)
	if _, err := c.OpenNewProject(chapter, false); err != nil {
		t.Fatal(err)
	}

	dest := filepath.Join(dir, "captured.zip")
	var switched document.Snapshot
	var progress []int
	n, err := c.ExportChapterZIP(t.Context(), dest, "", true, func(done, total int) {
		if total != 2 {
			t.Fatalf("total changed to %d", total)
		}
		progress = append(progress, done)
		if done == 1 {
			other := makeProjectFixture(t, "other chapter")
			if _, err := c.OpenNewProject(other, false); err != nil {
				t.Fatal(err)
			}
			switched = editFirstDialogue(t, c, "keep this new edit")
		}
	})
	if err != nil || n != 2 || !slices.Equal(progress, []int{1, 2}) {
		t.Fatalf("export = %d, %v, progress = %v", n, err, progress)
	}
	if current := c.Engine.Snapshot(); !reflect.DeepEqual(current, switched) {
		t.Fatal("export changed the new chapter or its history")
	}

	entries := readExportedChapter(t, dest, "page-01.png", "page-02.png")
	exp, err := png.Decode(bytes.NewReader(entries["page-02.png"]))
	if err != nil {
		t.Fatal(err)
	}
	if got := color.NRGBAModel.Convert(exp.At(0, 0)); got != wantCorner {
		t.Fatalf("page 2 used pixels from the wrong chapter: %v", got)
	}
}

func TestChapterExportFailurePreservesDocumentAndPriorArtifact(t *testing.T) {
	dir := t.TempDir()
	c := NewController(Options{UserDataDir: dir})
	t.Cleanup(c.Shutdown)

	chapter := makeProjectFixture(t, "valid first page")
	broken := chapter.Pages[0]
	broken.ID = document.NewPageID()
	broken.ExchangeID = broken.ID
	broken.Name = "bad-scan.png"
	broken.Boxes = []domain.Box{}
	broken.ImageBytes = []byte("scan bytes have been damaged")
	broken.Size = int64(len(broken.ImageBytes))
	chapter.Pages = append(chapter.Pages, broken)
	if _, err := c.OpenNewProject(chapter, false); err != nil {
		t.Fatal(err)
	}
	before := editFirstDialogue(t, c, "unsaved draft")
	out := t.TempDir()
	dest := filepath.Join(out, "prior.zip")
	old := []byte("prior artifact")
	if err := os.WriteFile(dest, old, 0600); err != nil {
		t.Fatal(err)
	}

	var progress []int
	n, err := c.ExportChapterZIP(context.Background(), dest, "", true, func(done, _ int) {
		progress = append(progress, done)
	})
	if n != 0 || err == nil || !slices.Equal(progress, []int{1}) {
		t.Fatalf("expected failure after rendering page 1, got %d, %v, progress %v", n, err, progress)
	}
	if got := readProjectFixtureFile(t, dest); !bytes.Equal(got, old) {
		t.Fatal("failed export overwrote prior output")
	}
	if files, err := os.ReadDir(out); err != nil || len(files) != 1 {
		t.Fatalf("failed export left staging files: %v, %v", files, err)
	}
	if after := c.Engine.Snapshot(); !reflect.DeepEqual(before, after) {
		t.Fatal("failed export changed the open chapter or its dirty flag")
	}
}

func TestManualSaveAndExportRemainAvailableWithoutWorkerOrProvider(t *testing.T) {
	dir := t.TempDir()
	c := NewController(Options{DisableAI: true, UserDataDir: filepath.Join(dir, "data"), WorkerPath: filepath.Join(dir, "missing-worker")})
	t.Cleanup(c.Shutdown)
	if c.Supervisor != nil || c.Registry != nil || c.Transport != nil || c.Journal != nil || c.Vault != nil {
		t.Fatal("manual composition initialized the AI runtime")
	}
	if _, err := c.SendAIMessageAsync(t.Context(), "test", ""); !errors.Is(err, ErrAIDisabled) {
		t.Fatalf("disabled runtime should reject a send, got %v", err)
	}
	chapter := makeProjectFixture(t, "original line")
	if _, err := c.OpenNewProject(chapter, false); err != nil {
		t.Fatal(err)
	}
	if _, err := c.RunPageOCR(t.Context(), 0, "eng", 0, nil); !errors.Is(err, ErrWorkerUnavailable) {
		t.Fatalf("OCR should report the missing worker, got %v", err)
	}
	editFirstDialogue(t, c, "manually edited")
	path := filepath.Join(dir, "chapter.khungthoai")
	if _, err := c.SaveProject(path); err != nil {
		t.Fatal(err)
	}
	saved := c.Engine.Snapshot()
	if w, h, err := c.ExportPagePNG(0, "", true); err != nil || w != 128 || h != 128 {
		t.Fatalf("manual PNG export = %d×%d, %v", w, h, err)
	}
	if n, err := c.ExportChapterZIP(t.Context(), "", "", true, nil); err != nil || n != 1 {
		t.Fatalf("manual ZIP export = %d, %v", n, err)
	}

	out := filepath.Join(c.UserDataDir, "exports")
	entries := readExportedChapter(t, filepath.Join(out, "nixio-chapter.zip"), "page-01.png")
	pngBytes := readProjectFixtureFile(t, filepath.Join(out, "page-01.png"))
	if !bytes.Equal(entries["page-01.png"], pngBytes) {
		t.Fatal("manual PNG and ZIP export disagree")
	}
	reopened, err := storage.ReadProjectFile(path, false)
	if err != nil || len(reopened.Pages) != 1 || reopened.Pages[0].Boxes[0].Text != "manually edited" {
		t.Fatalf("manual save lost the annotation: %v", err)
	}
	if after := c.Engine.Snapshot(); !reflect.DeepEqual(saved, after) || after.State.Dirty {
		t.Fatal("export changed the saved document or its history")
	}
}

func readExportedChapter(t *testing.T, path string, names ...string) map[string][]byte {
	t.Helper()
	if err := storage.VerifyZipArchive(path, names, true); err != nil {
		t.Fatal(err)
	}
	z, err := zip.OpenReader(path)
	if err != nil {
		t.Fatal(err)
	}
	defer z.Close()
	entries := make(map[string][]byte, len(names))
	for _, name := range names {
		f, err := z.Open(name)
		if err != nil {
			t.Fatal(err)
		}
		b, err := io.ReadAll(f)
		f.Close()
		if err != nil {
			t.Fatal(err)
		}
		entries[name] = b
	}
	return entries
}
