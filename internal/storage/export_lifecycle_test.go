package storage

import (
	"archive/zip"
	"bytes"
	"context"
	"errors"
	"hash/crc32"
	"io"
	"os"
	"path/filepath"
	"testing"
)

func TestExportLifecyclePNGEdge(t *testing.T) {
	for _, size := range [][2]int{{16385, 1}, {1, 16385}} {
		data := makeTestPNG(t, size[0], size[1], 7)
		path := priorArtifact(t, "page.png")
		if _, _, err := WriteVerifiedPNG(path, data); !errors.Is(err, ErrInvalidPNGArtifact) {
			t.Errorf("standalone %v: %v", size, err)
		} else {
			assertPriorArchive(t, path)
		}
		archive := priorArtifact(t, "chapter.zip")
		if err := WriteDeterministicZip(archive, []ZipExportEntry{{"page.png", data}}, "", false); !errors.Is(err, ErrZipLimitExceeded) {
			t.Fatalf("archived %v: %v", size, err)
		}
		assertPriorArchive(t, archive)
	}
	if _, _, err := WriteVerifiedPNG(priorArtifact(t, "edge.png"), makeTestPNG(t, 16384, 1, 7)); err != nil {
		t.Fatal(err)
	}
}

func TestExportLifecycleIgnoredQuotaError(t *testing.T) {
	path := priorArtifact(t, "chapter.zip")
	err := WriteZipStream(t.Context(), path, []string{"one.bin", "two.bin"}, "", true, func(i int, w io.Writer) error {
		if i != 0 {
			t.Error("requested another entry after quota failure")
			return nil
		}
		// Exercise the real writer with a tiny budget instead of compressing 128 MiB.
		entry := w.(*boundedWriter)
		if entry.remaining != MaxUncompressedEntryCap {
			t.Fatal("wrong initial entry quota")
		}
		entry.remaining = 3
		if n, err := w.Write([]byte("abc")); n != 3 || err != nil {
			t.Fatalf("exact quota: %d, %v", n, err)
		}
		if n, err := w.Write([]byte("d")); n != 0 || !errors.Is(err, ErrZipLimitExceeded) {
			t.Fatalf("over quota: %d, %v", n, err)
		}
		return nil // A producer can accidentally discard the final Write error.
	})
	if !errors.Is(err, ErrZipLimitExceeded) {
		t.Errorf("quota failure returned %v", err)
	}
	assertPriorArchive(t, path)
}

func TestExportLifecycleCancelAfterLastPNG(t *testing.T) {
	path := priorArtifact(t, "chapter.zip")
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	data := makeTestPNG(t, 3, 5, 4)
	err := WriteZipStream(ctx, path, []string{"page.png"}, "", true, func(_ int, w io.Writer) error {
		if _, err := w.Write(data); err != nil {
			t.Fatal(err)
		}
		cancel()
		return nil
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	assertPriorArchive(t, path)
}

func TestExportLifecycleIndependentVerification(t *testing.T) {
	for _, tc := range []struct {
		name   string
		names  []string
		mode   os.FileMode
		badCRC bool
		want   error
	}{
		{"no entries", nil, 0600, false, ErrZipLimitExceeded},
		{"duplicate", []string{"one.bin", "ONE.bin"}, 0600, false, ErrUnsafeZipEntry},
		{"symlink", []string{"one.bin"}, os.ModeSymlink | 0777, false, ErrUnsafeZipEntry},
		{"zero CRC", []string{"one.bin"}, 0600, true, zip.ErrChecksum},
		{"valid zero CRC", []string{"empty.bin"}, 0600, false, nil},
		{"regular", []string{"one.bin"}, 0600, false, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var buf bytes.Buffer
			zw := zip.NewWriter(&buf)
			data := []byte("page.bin")
			for _, name := range tc.names {
				if name == "empty.bin" {
					data = nil
				}
				h := &zip.FileHeader{Name: name, Method: zip.Store, CompressedSize64: uint64(len(data)), UncompressedSize64: uint64(len(data))}
				h.SetMode(tc.mode)
				if !tc.badCRC {
					h.CRC32 = crc32.ChecksumIEEE(data)
				}
				w, err := zw.CreateRaw(h)
				if err != nil {
					t.Fatal(err)
				}
				if _, err := w.Write(data); err != nil {
					t.Fatal(err)
				}
			}
			if err := zw.Close(); err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(t.TempDir(), "chapter.zip")
			if err := os.WriteFile(path, buf.Bytes(), 0600); err != nil {
				t.Fatal(err)
			}
			if err := VerifyZipArchive(path, tc.names, false); !errors.Is(err, tc.want) {
				t.Fatalf("verification: got %v, want %v", err, tc.want)
			}
		})
	}
}
