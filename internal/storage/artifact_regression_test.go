package storage

import (
	"archive/zip"
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"hash/crc32"
	"image/png"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

func TestWriteVerifiedPNGRejectsInvalidArtifacts(t *testing.T) {
	valid := makeTestPNG(t, 4, 7, 25)
	for _, tc := range []struct {
		name string
		data []byte
		err  error
	}{
		{"empty file", nil, ErrInvalidPNGArtifact},
		{"wrong magic", []byte("not an image"), ErrInvalidPNGArtifact},
		{"missing IEND", valid[:len(valid)-12], ErrInvalidPNGArtifact},
		{"bad IEND checksum", flipByte(valid, len(valid)-1), ErrInvalidPNGArtifact},
		{"truncated IDAT", valid[:len(valid)-16], ErrInvalidPNGArtifact},
		{"excessive pixel count", pngWithDimensions(valid, 6000, 6000), ErrInvalidPNGArtifact},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := priorArtifact(t, "page.png")
			if _, _, err := WriteVerifiedPNG(path, tc.data); !errors.Is(err, tc.err) {
				t.Fatalf("expected %v, got %v", tc.err, err)
			}
			assertPriorArchive(t, path)
		})
	}
}

func flipByte(data []byte, offset int) []byte {
	out := bytes.Clone(data)
	out[offset] ^= 0xff
	return out
}

func pngWithDimensions(data []byte, width, height uint32) []byte {
	out := bytes.Clone(data)
	binary.BigEndian.PutUint32(out[16:20], width)
	binary.BigEndian.PutUint32(out[20:24], height)
	binary.BigEndian.PutUint32(out[29:33], crc32.ChecksumIEEE(out[12:29]))
	return out
}

func priorArtifact(t *testing.T, name string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), name)
	if err := os.WriteFile(path, []byte("old"), 0600); err != nil {
		t.Fatal(err)
	}
	return path
}

func TestWriteVerifiedPNGReplacesOnlyWithDecodableImage(t *testing.T) {
	path := priorArtifact(t, "page.png")
	want := makeTestPNG(t, 4, 7, 25)
	w, h, err := WriteVerifiedPNG(path, want)
	if err != nil || w != 4 || h != 7 {
		t.Fatalf("export returned %dx%d, %v", w, h, err)
	}
	data, err := os.ReadFile(path)
	if err != nil || !bytes.Equal(data, want) {
		t.Fatalf("published PNG changed, %v", err)
	}
	img, err := png.Decode(bytes.NewReader(data))
	if err != nil || img.Bounds().Dx() != w || img.Bounds().Dy() != h {
		t.Fatalf("published PNG cannot be decoded, %v", err)
	}
}

func TestZipValidatesNamesBeforeProducing(t *testing.T) {
	for _, name := range []string{"", ".", "..", "../lettering.png", "/tmp/page.png", "nested/page.png", `nested\page.png`, "C:page.png", "page\x00.png", "page..png", strings.Repeat("x", 129), "MANIFEST.JSON"} {
		t.Run(name, func(t *testing.T) {
			dest := priorArtifact(t, "chapter.zip")
			err := WriteZipStream(t.Context(), dest, []string{"first.png", name}, "web-default", false, func(int, io.Writer) error {
				t.Fatal("producer called before name validation finished")
				return nil
			})
			if !errors.Is(err, ErrUnsafeZipEntry) {
				t.Fatalf("expected unsafe name error, got %v", err)
			}
			assertPriorArchive(t, dest)
		})
	}
}

func TestZipPreservesDestinationOnProducerFailure(t *testing.T) {
	producerErr := errors.New("producer failed")
	for _, tc := range []struct {
		name  string
		fail  int
		write bool
	}{
		{"before first entry", 0, false},
		{"partial first entry", 0, true},
		{"after first entry", 1, false},
		{"partial second entry", 1, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := priorArtifact(t, "chapter.zip")
			calls := []int{}
			err := WriteZipStream(t.Context(), path, []string{"page-01.bin", "page-02.bin"}, "web-default", true, func(i int, w io.Writer) error {
				calls = append(calls, i)
				if tc.write || i != tc.fail {
					if _, err := io.WriteString(w, "chunk"); err != nil {
						return err
					}
				}
				if i == tc.fail {
					return producerErr
				}
				return nil
			})
			if !errors.Is(err, producerErr) || len(calls) != tc.fail+1 || calls[len(calls)-1] != tc.fail {
				t.Fatalf("calls=%v error=%v", calls, err)
			}
			assertPriorArchive(t, path)
		})
	}
}

func TestZipVerificationRejectsWrongManifest(t *testing.T) {
	for _, tc := range []struct {
		name, manifest string
	}{
		{"bad JSON", "{"},
		{"incorrect count", `{"count":1,"files":["page-01.bin","page-02.bin"]}`},
		{"incorrect file order", `{"count":2,"files":["page-02.bin","page-01.bin"]}`},
		{"incorrect file name", `{"count":2,"files":["page-01.bin","other.bin"]}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var archive bytes.Buffer
			writer := zip.NewWriter(&archive)
			names := []string{"page-01.bin", "page-02.bin"}
			for _, name := range append(append([]string(nil), names...), "manifest.json") {
				part, err := writer.Create(name)
				if err != nil {
					t.Fatal(err)
				}
				if name == "manifest.json" {
					if _, err := io.WriteString(part, tc.manifest); err != nil {
						t.Fatal(err)
					}
				}
			}
			if err := writer.Close(); err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(t.TempDir(), "chapter.zip")
			if err := os.WriteFile(path, archive.Bytes(), 0600); err != nil {
				t.Fatal(err)
			}
			if err := VerifyZipArchive(path, names, true); !errors.Is(err, ErrManifestMismatch) {
				t.Fatalf("expected manifest mismatch, got %v", err)
			}
		})
	}
}

func TestZipReproducibilityPreservesPayloadAndTimestamp(t *testing.T) {
	dir := t.TempDir()
	names := []string{"page-01.bin", "page-02.bin"}
	payloads := []string{"page one", "page two"}
	paths := []string{filepath.Join(dir, "a.zip"), filepath.Join(dir, "b.zip")}
	var output [][]byte
	for _, path := range paths {
		err := WriteZipStream(context.Background(), path, names, "web-default", true, func(i int, w io.Writer) error {
			_, err := io.WriteString(w, payloads[i])
			return err
		})
		if err != nil {
			t.Fatal(err)
		}
		raw, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		output = append(output, raw)
	}
	if !bytes.Equal(output[0], output[1]) {
		t.Fatal("identical inputs exported different ZIP bytes")
	}
	archive, err := zip.OpenReader(paths[0])
	if err != nil {
		t.Fatal(err)
	}
	defer archive.Close()
	var namesRead []string
	for i, entry := range archive.File {
		namesRead = append(namesRead, entry.Name)
		if !entry.Modified.Equal(FixedDOSEpoch) {
			t.Fatalf("timestamp for %s was %s", entry.Name, entry.Modified)
		}
		if i < len(payloads) {
			data, err := SafeReadZipEntry(entry, 128)
			if err != nil || string(data) != payloads[i] {
				t.Fatalf("entry %d: %q %v", i, data, err)
			}
		}
	}
	if !reflect.DeepEqual(namesRead, []string{names[0], names[1], "manifest.json"}) {
		t.Fatalf("unexpected archive order %v", namesRead)
	}
}
