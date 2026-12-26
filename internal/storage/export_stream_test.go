package storage

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"testing"
)

func TestZipRejectsIncompletePNGAndCaseCollisions(t *testing.T) {
	dir := t.TempDir()
	dest := filepath.Join(dir, "chapter.zip")
	if err := os.WriteFile(dest, []byte("old"), 0600); err != nil {
		t.Fatal(err)
	}
	png := makeTestPNG(t, 40, 60, 7)
	for _, tc := range []struct {
		entries []ZipExportEntry
		want    error
	}{
		{[]ZipExportEntry{{"page.png", png[:len(png)-12]}}, ErrInvalidPNGArtifact},
		{[]ZipExportEntry{{"page.png", png}, {"PAGE.png", png}}, ErrUnsafeZipEntry},
		{[]ZipExportEntry{{"Manifest.json", nil}}, ErrUnsafeZipEntry},
		{[]ZipExportEntry{{"ページ.png", png}}, ErrUnsafeZipEntry},
	} {
		if err := WriteDeterministicZip(dest, tc.entries, "web-default", true); !errors.Is(err, tc.want) {
			t.Errorf("wanted %v got %v", tc.want, err)
		}
	}
	assertPriorArchive(t, dest)
}

func assertPriorArchive(t *testing.T, dest string) {
	t.Helper()
	b, err := os.ReadFile(dest)
	if err != nil || string(b) != "old" {
		t.Fatal("destination changed")
	}
	files, err := os.ReadDir(filepath.Dir(dest))
	if err != nil || len(files) != 1 {
		t.Fatalf("temporary file leaked: %v %v", files, err)
	}
}

// Cancel after payload emission, when verification starts reading from disk.
type cancelOnRead struct {
	context.Context
	cancel    context.CancelFunc
	remaining int
}

func (c *cancelOnRead) Err() error {
	if c.remaining > 0 {
		c.remaining--
		if c.remaining == 0 {
			c.cancel()
		}
	}
	return c.Context.Err()
}

func TestZipCancelPreservesDestination(t *testing.T) {
	for _, phase := range []string{"write", "verify"} {
		t.Run(phase, func(t *testing.T) {
			dir := t.TempDir()
			dest := filepath.Join(dir, "chapter.zip")
			if err := os.WriteFile(dest, []byte("old"), 0600); err != nil {
				t.Fatal(err)
			}
			base, cancel := context.WithCancel(context.Background())
			defer cancel()
			ctx := &cancelOnRead{Context: base, cancel: cancel}
			err := WriteZipStream(ctx, dest, []string{"page.bin"}, "", false, func(_ int, w io.Writer) error {
				if phase == "write" {
					ctx.remaining = 2
				}
				n, err := w.Write(make([]byte, 128*1024))
				if phase == "write" && (n == 0 || n == 128*1024) {
					t.Fatal("did not interrupt write")
				}
				if phase == "verify" {
					// One check after emission, one before opening, then checks on reads.
					ctx.remaining = 4
				}
				return err
			})
			if !errors.Is(err, context.Canceled) {
				t.Fatal(err)
			}
			assertPriorArchive(t, dest)
		})
	}
}

func TestZipStreamCountAndOrder(t *testing.T) {
	for _, count := range []int{99, 100, 101} {
		names := make([]string, count)
		for i := range names {
			names[i] = fmt.Sprintf("page-%03d.png", i+1)
		}
		path := filepath.Join(t.TempDir(), "chapter.zip")
		data := makeTestPNG(t, 2, 2, 7)
		if err := WriteZipStream(context.Background(), path, names, "web-default", true, func(i int, w io.Writer) error {
			_, err := w.Write(data)
			return err
		}); err != nil {
			t.Fatal(err)
		}
		if err := VerifyZipArchive(path, names, true); err != nil {
			t.Fatal(err)
		}
	}
}
