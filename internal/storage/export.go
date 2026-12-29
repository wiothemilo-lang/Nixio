package storage

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"hash"
	"hash/crc32"
	"image/png"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

// Fixed DOSEpoch guarantees reproducible ZIP archives (matching AGENTS.md invariant #7).
var FixedDOSEpoch = time.Date(1980, 1, 1, 0, 0, 0, 0, time.UTC)

var (
	ErrUnsafeZipEntry      = errors.New("UNSAFE_ZIP_ENTRY")
	ErrZipLimitExceeded    = errors.New("ZIP_LIMIT_EXCEEDED")
	ErrManifestMismatch    = errors.New("ZIP_MANIFEST_MISMATCH")
	ErrInvalidPNGArtifact  = errors.New("INVALID_PNG_ARTIFACT")
	ErrPSDNotSupportedYet  = errors.New("PSD_EDITABLE_EXPORT_BLOCKED_IN_GO")
	safeFlatEntryNameRegex = regexp.MustCompile(`^[A-Za-z0-9._-]{1,128}$`)
)

const (
	MaxZipEntries           = 65534
	MaxUncompressedEntryCap = 128 * 1024 * 1024 // 128 MiB bomb guard per entry
)

type ZipExportEntry struct {
	Name string
	Data []byte
}

type ZipExportManifest struct {
	Profile string   `json:"profile"`
	Count   int      `json:"count"`
	Files   []string `json:"files"`
}

// ValidateSafeEntryName prevents ZIP slip, nested path separators, and control chars.
func ValidateSafeEntryName(name string) error {
	if !safeFlatEntryNameRegex.MatchString(name) || name == "." || name == ".." ||
		strings.Contains(name, "..") || strings.ContainsAny(name, `/\`) {
		return ErrUnsafeZipEntry
	}
	return nil
}

// WriteVerifiedPNG atomically publishes a PNG only after fully decoding the staged file.
func WriteVerifiedPNG(destPath string, pngBytes []byte) (int, int, error) {
	cfg, err := png.DecodeConfig(bytes.NewReader(pngBytes))
	if err != nil || !domain.ValidRasterDimensions(cfg.Width, cfg.Height) {
		return 0, 0, ErrInvalidPNGArtifact
	}
	dir := filepath.Dir(destPath)
	if err := os.MkdirAll(dir, 0755); err != nil {
		return 0, 0, err
	}
	tmp := fmt.Sprintf("%s.%s.tmp", destPath, randomHex8())
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0644)
	if err != nil {
		return 0, 0, err
	}
	if _, err := f.Write(pngBytes); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return 0, 0, err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		_ = os.Remove(tmp)
		return 0, 0, err
	}
	if err := f.Close(); err != nil {
		_ = os.Remove(tmp)
		return 0, 0, err
	}

	// Independent decode verification from disk before publishing.
	rf, err := os.Open(tmp)
	if err != nil {
		_ = os.Remove(tmp)
		return 0, 0, err
	}
	verified, verr := png.Decode(rf)
	_ = rf.Close()
	if verr != nil || verified.Bounds().Dx() != cfg.Width || verified.Bounds().Dy() != cfg.Height {
		_ = os.Remove(tmp)
		return 0, 0, ErrInvalidPNGArtifact
	}
	if err := os.Rename(tmp, destPath); err != nil {
		_ = os.Remove(tmp)
		return 0, 0, err
	}
	return cfg.Width, cfg.Height, nil
}

// WriteDeterministicZip writes a deterministic ZIP (1980-01-01 timestamps, optional manifest.json),
// verifies the resulting archive with archive/zip.OpenReader, and atomically renames it into place.
func WriteDeterministicZip(destPath string, entries []ZipExportEntry, profile string, includeManifest bool) error {
	names := make([]string, len(entries))
	for i, entry := range entries {
		names[i] = entry.Name
	}
	return WriteZipStream(context.Background(), destPath, names, profile, includeManifest, func(i int, w io.Writer) error {
		_, err := w.Write(entries[i].Data)
		return err
	})
}

// boundedWriter checks cancellation between chunks even for producers that
// hand us an entire large image in a single Write.
type boundedWriter struct {
	ctx       context.Context
	dst       io.Writer
	remaining int
	limitErr  error
	err       error
}

func zipWriter(ctx context.Context, dst io.Writer, limit int) *boundedWriter {
	return &boundedWriter{ctx: ctx, dst: dst, remaining: limit, limitErr: ErrZipLimitExceeded}
}

func (w *boundedWriter) Write(p []byte) (int, error) {
	// A producer may drop a Write error. Never commit a verified prefix as
	// the complete entry, even if the producer subsequently returns success.
	if w.err != nil {
		return 0, w.err
	}
	n, err := w.write(p)
	w.err = err
	return n, err
}

func (w *boundedWriter) write(p []byte) (int, error) {
	if len(p) > w.remaining {
		return 0, w.limitErr
	}
	written := 0
	for len(p) > 0 {
		if err := w.ctx.Err(); err != nil {
			return written, err
		}
		chunk := p[:min(32*1024, len(p))]
		n, err := w.dst.Write(chunk)
		written += n
		w.remaining -= n
		if err != nil {
			return written, err
		}
		if n != len(chunk) {
			return written, io.ErrShortWrite
		}
		p = p[n:]
	}
	return written, nil
}

func validateExportNames(names []string) error {
	if len(names) == 0 || len(names) > MaxZipEntries {
		return ErrZipLimitExceeded
	}
	seen := map[string]bool{"manifest.json": true}
	for _, name := range names {
		key := strings.ToLower(name)
		if ValidateSafeEntryName(name) != nil || seen[key] {
			return ErrUnsafeZipEntry
		}
		seen[key] = true
	}
	return nil
}

// WriteZipStream requests one entry at a time. The producer must finish
// writing before returning. Only names and digests survive between entries.
func WriteZipStream(ctx context.Context, destPath string, names []string, profile string, includeManifest bool, produce func(int, io.Writer) error) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := validateExportNames(names); err != nil {
		return err
	}
	names = append([]string(nil), names...)
	dir := filepath.Dir(destPath)
	if err := os.MkdirAll(dir, 0755); err != nil {
		return err
	}
	tmp := fmt.Sprintf("%s.%s.tmp", destPath, randomHex8())
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0644)
	if err != nil {
		return err
	}
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmp)
		}
	}()

	defer f.Close()
	zw := zip.NewWriter(f)
	digests := make([][]byte, 0, len(names)+1)
	writeEntry := func(name string, emit func(io.Writer) error) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		w, err := zw.CreateHeader(&zip.FileHeader{Name: name, Method: zip.Deflate, Modified: FixedDOSEpoch})
		if err != nil {
			return err
		}
		hash := sha256.New()
		entry := zipWriter(ctx, io.MultiWriter(w, hash), MaxUncompressedEntryCap)
		if err := emit(entry); err != nil {
			return err
		}
		if entry.err != nil {
			return entry.err
		}
		digests = append(digests, hash.Sum(nil))
		return ctx.Err()
	}
	for i, name := range names {
		if err := writeEntry(name, func(w io.Writer) error { return produce(i, w) }); err != nil {
			return err
		}
	}
	if includeManifest {
		if err := writeEntry("manifest.json", func(w io.Writer) error {
			data, err := json.MarshalIndent(ZipExportManifest{Profile: profile, Count: len(names), Files: names}, "", "  ")
			if err != nil {
				return err
			}
			_, err = w.Write(data)
			return err
		}); err != nil {
			return err
		}
	}
	if err := zw.Close(); err != nil {
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}

	// Independent ZIP verification before atomic commit.
	if err := verifyZip(ctx, tmp, names, includeManifest, digests); err != nil {
		return err
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := os.Rename(tmp, destPath); err != nil {
		return err
	}
	cleanup = false
	return nil
}

// VerifyZipArchive independently opens a ZIP and checks entry names, order, and manifest consistency.
func VerifyZipArchive(zipPath string, expectedNames []string, expectManifest bool) error {
	if err := validateExportNames(expectedNames); err != nil {
		return err
	}
	return verifyZip(context.Background(), zipPath, expectedNames, expectManifest, nil)
}

type zipContextReader struct {
	ctx context.Context
	src io.Reader
}

func (r zipContextReader) Read(buf []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.src.Read(buf)
}

func verifyZip(ctx context.Context, path string, names []string, manifest bool, digests [][]byte) error {
	zr, err := zip.OpenReader(path)
	if err != nil {
		return err
	}
	defer zr.Close()
	count := len(names)
	if manifest {
		count++
	}
	if len(zr.File) != count {
		return ErrManifestMismatch
	}
	for i, file := range zr.File {
		if err := ctx.Err(); err != nil {
			return err
		}
		isManifest := i == len(names)
		want := "manifest.json"
		if !isManifest {
			want = names[i]
		}
		if file.Name != want {
			return ErrManifestMismatch
		}
		if !file.Mode().IsRegular() {
			return ErrUnsafeZipEntry
		}
		if file.UncompressedSize64 > MaxUncompressedEntryCap {
			return ErrZipLimitExceeded
		}
		rc, err := file.Open()
		if err != nil {
			return err
		}
		digest := sha256.New()
		reader := io.TeeReader(zipContextReader{ctx, rc}, digest)
		// archive/zip treats zero as an absent CRC without a data descriptor.
		// Zero is also a valid checksum, so compare it to the actual payload.
		var crc hash.Hash32
		if file.CRC32 == 0 {
			crc = crc32.NewIEEE()
			reader = io.TeeReader(reader, crc)
		}
		err = verifyEntry(reader, want, names, isManifest)
		rc.Close()
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err != nil {
			return err
		}
		if crc != nil && crc.Sum32() != file.CRC32 {
			return zip.ErrChecksum
		}
		if digests != nil && !bytes.Equal(digest.Sum(nil), digests[i]) {
			return ErrManifestMismatch
		}
	}
	return ctx.Err()
}

func verifyEntry(r io.Reader, name string, names []string, manifest bool) error {
	if manifest {
		data, err := io.ReadAll(io.LimitReader(r, 16*1024*1024+1))
		var mf ZipExportManifest
		if err != nil || len(data) > 16*1024*1024 || json.Unmarshal(data, &mf) != nil || mf.Count != len(names) || len(mf.Files) != len(names) {
			return ErrManifestMismatch
		}
		for i, want := range names {
			if mf.Files[i] != want {
				return ErrManifestMismatch
			}
		}
		return nil
	}
	if strings.HasSuffix(strings.ToLower(name), ".png") {
		// Reject oversized rasters before allocating, matching src/webtoon.js.
		// Reopen the buffered header for a full decode including IEND.
		var header bytes.Buffer
		cfg, err := png.DecodeConfig(io.TeeReader(io.LimitReader(r, 1<<20), &header))
		if err != nil || cfg.Width <= 0 || cfg.Height <= 0 {
			return ErrInvalidPNGArtifact
		}
		if !domain.ValidRasterDimensions(cfg.Width, cfg.Height) {
			return ErrZipLimitExceeded
		}
		r = io.MultiReader(&header, r)
		if _, err := png.Decode(r); err != nil {
			return ErrInvalidPNGArtifact
		}
	}
	// Read to EOF to exercise the ZIP checksum, even after a successful decode.
	_, err := io.Copy(io.Discard, r)
	return err
}

// SafeReadZipEntry reads a ZIP entry with path-traversal and decompression-bomb guards.
func SafeReadZipEntry(zf *zip.File, maxBytes int64) ([]byte, error) {
	if zf == nil {
		return nil, ErrUnsafeZipEntry
	}
	if maxBytes <= 0 || maxBytes > MaxUncompressedEntryCap {
		maxBytes = MaxUncompressedEntryCap
	}
	if zf.Mode()&os.ModeSymlink != 0 {
		return nil, ErrUnsafeZipEntry
	}
	clean := filepath.Clean(zf.Name)
	if filepath.IsAbs(zf.Name) || strings.HasPrefix(clean, "..") || strings.Contains(zf.Name, "..") {
		return nil, ErrUnsafeZipEntry
	}
	if int64(zf.UncompressedSize64) > maxBytes {
		return nil, ErrZipLimitExceeded
	}
	rc, err := zf.Open()
	if err != nil {
		return nil, err
	}
	defer rc.Close()
	data, err := io.ReadAll(io.LimitReader(rc, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		return nil, ErrZipLimitExceeded
	}
	return data, nil
}

// ExportEditablePSD explicitly signals the PSD cutover blocker rather than silently rasterizing text layers.
func ExportEditablePSD(_ string) error {
	return ErrPSDNotSupportedYet
}
