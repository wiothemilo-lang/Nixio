package storage

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"image/png"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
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

// WriteVerifiedPNG writes a PNG atomically and verifies the committed output with image/png.DecodeConfig.
func WriteVerifiedPNG(destPath string, pngBytes []byte) (int, int, error) {
	cfg, err := png.DecodeConfig(bytes.NewReader(pngBytes))
	if err != nil || cfg.Width <= 0 || cfg.Height <= 0 {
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
	_ = f.Close()

	// Independent decode verification from disk before publishing.
	rf, err := os.Open(tmp)
	if err != nil {
		_ = os.Remove(tmp)
		return 0, 0, err
	}
	vcfg, verr := png.DecodeConfig(rf)
	_ = rf.Close()
	if verr != nil || vcfg.Width != cfg.Width || vcfg.Height != cfg.Height {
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
	if len(entries) == 0 || len(entries) > MaxZipEntries {
		return ErrZipLimitExceeded
	}
	seen := make(map[string]bool, len(entries))
	names := make([]string, 0, len(entries))
	for _, e := range entries {
		if err := ValidateSafeEntryName(e.Name); err != nil {
			return err
		}
		if e.Name == "manifest.json" || seen[e.Name] {
			return ErrUnsafeZipEntry
		}
		seen[e.Name] = true
		names = append(names, e.Name)
	}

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

	zw := zip.NewWriter(f)
	writeEntry := func(name string, payload []byte) error {
		hdr := &zip.FileHeader{
			Name:     name,
			Method:   zip.Deflate,
			Modified: FixedDOSEpoch,
		}
		w, err := zw.CreateHeader(hdr)
		if err != nil {
			return err
		}
		_, err = w.Write(payload)
		return err
	}
	for _, e := range entries {
		if err := writeEntry(e.Name, e.Data); err != nil {
			_ = zw.Close()
			_ = f.Close()
			return err
		}
	}
	if includeManifest {
		mfBytes, err := json.MarshalIndent(ZipExportManifest{
			Profile: profile,
			Count:   len(names),
			Files:   names,
		}, "", "  ")
		if err != nil {
			_ = zw.Close()
			_ = f.Close()
			return err
		}
		if err := writeEntry("manifest.json", mfBytes); err != nil {
			_ = zw.Close()
			_ = f.Close()
			return err
		}
	}
	if err := zw.Close(); err != nil {
		_ = f.Close()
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
	if err := VerifyZipArchive(tmp, names, includeManifest); err != nil {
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
	zr, err := zip.OpenReader(zipPath)
	if err != nil {
		return err
	}
	defer zr.Close()
	wantCount := len(expectedNames)
	if expectManifest {
		wantCount++
	}
	if len(zr.File) != wantCount {
		return ErrManifestMismatch
	}
	for i, want := range expectedNames {
		zf := zr.File[i]
		if zf.Name != want {
			return ErrManifestMismatch
		}
		if strings.HasSuffix(strings.ToLower(want), ".png") {
			rc, err := zf.Open()
			if err != nil {
				return err
			}
			cfg, derr := png.DecodeConfig(io.LimitReader(rc, MaxUncompressedEntryCap))
			_ = rc.Close()
			if derr != nil || cfg.Width <= 0 || cfg.Height <= 0 {
				return ErrInvalidPNGArtifact
			}
		}
	}
	if expectManifest {
		mfFile := zr.File[len(expectedNames)]
		if mfFile.Name != "manifest.json" {
			return ErrManifestMismatch
		}
		rc, err := mfFile.Open()
		if err != nil {
			return err
		}
		data, err := io.ReadAll(io.LimitReader(rc, 16*1024*1024+1))
		_ = rc.Close()
		if err != nil || len(data) > 16*1024*1024 {
			return ErrManifestMismatch
		}
		var mf ZipExportManifest
		if err := json.Unmarshal(data, &mf); err != nil || mf.Count != len(expectedNames) || len(mf.Files) != len(expectedNames) {
			return ErrManifestMismatch
		}
		for i, want := range expectedNames {
			if mf.Files[i] != want {
				return ErrManifestMismatch
			}
		}
	}
	return nil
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
