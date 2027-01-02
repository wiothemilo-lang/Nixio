package chapterexport

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"hash/crc32"
	"image"
	"image/color"
	"image/png"
	"io"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

func TestExportPreservesActiveProjectBackup(t *testing.T) {
	primary := filepath.Join(t.TempDir(), "chapter.khungthoai")
	backup := primary + ".bak"
	if err := os.WriteFile(backup, []byte("older version"), 0600); err != nil {
		t.Fatal(err)
	}
	source := Source{ActivePath: primary, Pages: []domain.Page{tinyPage(t, "one.png", color.NRGBA{A: 128})}}
	w := &recordingWriter{}
	s := New(w)
	if _, _, err := s.PagePNG(source, 0, backup, true); !errors.Is(err, ErrSourceCollision) {
		t.Errorf("PNG backup collision: %v", err)
	}
	if _, err := s.ChapterZIP(t.Context(), source, backup, "", true, nil); !errors.Is(err, ErrSourceCollision) {
		t.Errorf("ZIP backup collision: %v", err)
	}
	if w.calls != 0 {
		t.Fatalf("writer reached the active backup %d times", w.calls)
	}
}

type cancelOnWrite struct{ cancel context.CancelFunc }

func (w cancelOnWrite) Write(p []byte) (int, error) {
	w.cancel()
	return len(p), nil
}

func TestChapterCancelDuringEncodingDoesNotPublishProgress(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	source := Source{Pages: []domain.Page{tinyPage(t, "one.png", color.NRGBA{A: 128})}}
	w := &recordingWriter{chapter: func(_ context.Context, _ string, _ []string, _ string, produce func(int, io.Writer) error) error {
		return produce(0, cancelOnWrite{cancel})
	}}
	progress := 0
	n, err := New(w).ChapterZIP(ctx, source, "", "", true, func(_, _ int) { progress++ })
	if n != 0 || !errors.Is(err, context.Canceled) || progress != 0 {
		t.Fatalf("canceled ZIP returned %d, %v, progress=%d", n, err, progress)
	}
}

type recordingWriter struct {
	png     func(string, []byte) (int, int, error)
	chapter func(context.Context, string, []string, string, func(int, io.Writer) error) error
	calls   int
}

func (w *recordingWriter) WritePNG(path string, data []byte) (int, int, error) {
	w.calls++
	if w.png == nil {
		return 0, 0, errors.New("unexpected PNG write")
	}
	return w.png(path, data)
}

func (w *recordingWriter) WriteChapterZIP(ctx context.Context, path string, names []string, profile string, produce func(int, io.Writer) error) error {
	w.calls++
	if w.chapter == nil {
		return errors.New("unexpected ZIP write")
	}
	return w.chapter(ctx, path, names, profile, produce)
}

func tinyPage(t *testing.T, name string, fill color.NRGBA) domain.Page {
	t.Helper()
	img := image.NewNRGBA(image.Rect(0, 0, 2, 3))
	img.SetNRGBA(1, 2, fill)
	var data bytes.Buffer
	if err := png.Encode(&data, img); err != nil {
		t.Fatal(err)
	}
	return domain.Page{Name: name, ImageBytes: data.Bytes()}
}

func TestExportValidatesBeforeArtifactWriter(t *testing.T) {
	canceled, cancel := context.WithCancel(t.Context())
	cancel()
	page := tinyPage(t, "page.png", color.NRGBA{A: 255})
	dest := filepath.Join(t.TempDir(), "chapter.khungthoai")
	source := Source{Pages: []domain.Page{page}, ActivePath: dest}
	for _, tc := range []struct {
		name string
		call func(Service) error
		want error
	}{
		{"no page for PNG", func(s Service) error {
			_, _, err := s.PagePNG(source, 1, dest, false)
			return err
		}, ErrNoActivePage},
		{"no pages for ZIP", func(s Service) error {
			_, err := s.ChapterZIP(t.Context(), Source{}, dest, "", false, nil)
			return err
		}, ErrNoActivePage},
		{"unsupported profile", func(s Service) error {
			_, err := s.ChapterZIP(t.Context(), source, "", "naver", false, nil)
			return err
		}, ErrUnsupportedProfile},
		{"previously canceled", func(s Service) error {
			_, err := s.ChapterZIP(canceled, source, dest, "", false, nil)
			return err
		}, context.Canceled},
		{"ZIP destination equals source", func(s Service) error {
			_, err := s.ChapterZIP(t.Context(), source, dest, "", false, nil)
			return err
		}, ErrSourceCollision},
		{"PNG destination equals source", func(s Service) error {
			_, _, err := s.PagePNG(source, 0, dest, false)
			return err
		}, ErrSourceCollision},
	} {
		t.Run(tc.name, func(t *testing.T) {
			writer := &recordingWriter{}
			if err := tc.call(New(writer)); !errors.Is(err, tc.want) || writer.calls != 0 {
				t.Fatalf("error = %v, want %v; writes = %d", err, tc.want, writer.calls)
			}
		})
	}
}

func TestChapterStreamsCapturedRasterAndProgressInPageOrder(t *testing.T) {
	dir := t.TempDir()
	first := color.NRGBA{R: 200, A: 255}
	second := color.NRGBA{G: 210, A: 255}
	source := Source{Pages: []domain.Page{tinyPage(t, "A.png", first), tinyPage(t, "B.png", second)}, OutputDir: dir}
	var progress [][2]int
	ctx := t.Context()
	writer := &recordingWriter{chapter: func(received context.Context, path string, names []string, profile string, produce func(int, io.Writer) error) error {
		if received != ctx || path != filepath.Join(dir, "nixio-chapter.zip") || profile != domain.DefaultExportProfileID || !slices.Equal(names, []string{"page-01.png", "page-02.png"}) {
			t.Fatalf("writer received unexpected export plan: %s, %v, %s", path, names, profile)
		}
		for i, want := range []color.NRGBA{first, second} {
			var buf bytes.Buffer
			if err := produce(i, &buf); err != nil {
				return err
			}
			raster, err := png.Decode(&buf)
			if err != nil {
				return err
			}
			if got := color.NRGBAModel.Convert(raster.At(1, 2)); got != want {
				t.Fatalf("page %d color = %v, want %v", i+1, got, want)
			}
			if len(progress) != i+1 || progress[i] != [2]int{i + 1, 2} {
				t.Fatalf("progress is not ordered: %v", progress)
			}
		}
		return nil
	}}
	n, err := New(writer).ChapterZIP(ctx, source, "", "", true, func(done, total int) {
		progress = append(progress, [2]int{done, total})
	})
	if err != nil || n != 2 || writer.calls != 1 {
		t.Fatalf("export = %d, %v; write calls = %d", n, err, writer.calls)
	}
}

func TestWriterFailuresCrossTheServiceBoundary(t *testing.T) {
	source := Source{
		Pages:     []domain.Page{tinyPage(t, "page.draw.png", color.NRGBA{R: 170, A: 255})},
		OutputDir: t.TempDir(),
	}
	writeErr := errors.New("writer failed")
	writer := &recordingWriter{
		png: func(path string, data []byte) (int, int, error) {
			if path != filepath.Join(source.OutputDir, "page.draw.png") {
				t.Fatalf("PNG destination: %q", path)
			}
			cfg, err := png.DecodeConfig(bytes.NewReader(data))
			if err != nil || cfg.Width != 2 || cfg.Height != 3 {
				t.Fatalf("bad raster passed to writer: %v, %v", cfg, err)
			}
			return 0, 0, writeErr
		},
		chapter: func(_ context.Context, _ string, _ []string, _ string, _ func(int, io.Writer) error) error {
			return writeErr
		},
	}
	s := New(writer)
	if w, h, err := s.PagePNG(source, 0, "", true); w != 0 || h != 0 || !errors.Is(err, writeErr) {
		t.Fatalf("PNG = %d×%d, %v", w, h, err)
	}
	if n, err := s.ChapterZIP(t.Context(), source, "", "", true, func(_, _ int) {
		t.Fatal("progress reported without producing an entry")
	}); n != 0 || !errors.Is(err, writeErr) || writer.calls != 2 {
		t.Fatalf("ZIP = %d, %v; write calls = %d", n, err, writer.calls)
	}
}

func TestChapterChecksRasterDimensionsBeforeEncoding(t *testing.T) {
	for _, tc := range []struct {
		name          string
		width, height uint32
	}{
		{name: "over width limit", width: 16385, height: 2},
		{name: "over height limit", width: 2, height: 16385},
		{name: "over area limit", width: 5001, height: 5000},
	} {
		t.Run(tc.name, func(t *testing.T) {
			page := tinyPage(t, "oversized.png", color.NRGBA{A: 255})
			// Rewrite only IHDR and its CRC to exercise limits without allocating pixels.
			binary.BigEndian.PutUint32(page.ImageBytes[16:20], tc.width)
			binary.BigEndian.PutUint32(page.ImageBytes[20:24], tc.height)
			binary.BigEndian.PutUint32(page.ImageBytes[29:33], crc32.ChecksumIEEE(page.ImageBytes[12:29]))
			var emitted bytes.Buffer
			writer := &recordingWriter{chapter: func(_ context.Context, _ string, _ []string, _ string, produce func(int, io.Writer) error) error {
				return produce(0, &emitted)
			}}
			n, err := New(writer).ChapterZIP(t.Context(), Source{Pages: []domain.Page{page}}, "", "", true, nil)
			if n != 0 || !errors.Is(err, ErrRasterLimit) || emitted.Len() != 0 {
				t.Fatalf("expected limit error before encoding, got count %d, error %v and %d bytes", n, err, emitted.Len())
			}
		})
	}
}
