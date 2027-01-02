package storage

import (
	"bytes"
	"crypto/rand"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"unicode/utf8"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

// BackupStatus matches native/ProjectStorage.cs commit semantics.
type BackupStatus string

const (
	BackupNone    BackupStatus = "none"
	BackupWritten BackupStatus = "written"
	BackupKept    BackupStatus = "kept"
)

// ProjectIdentity is the lightweight header/manifest metadata read without loading page images.
type ProjectIdentity struct {
	ProjectID string
	Version   int
	PageCount int
}

// WriteResult reports committed file size, version, and .bak publication status.
type WriteResult struct {
	Version int
	Bytes   int64
	Backup  BackupStatus
}

// ReadIdentity is also the recovery read-back gate. The lazy reader validates
// the manifest and exact payload extent without reading or decoding the images.
func ReadIdentity(path string) (*ProjectIdentity, error) {
	p, err := ReadProjectFile(path, true)
	if err != nil {
		return nil, err
	}
	id := p.ProjectID
	if !domain.IsUUID(id) {
		id = ""
	}
	return &ProjectIdentity{
		ProjectID: id,
		Version:   p.Version,
		PageCount: len(p.Pages),
	}, nil
}

// ReadProject reads and validates a .khungthoai container from an io.ReadSeeker.
// When lazyImages is true, Page.ImageOffset is populated and Page.ImageBytes stays nil so
// large 50-page chapters open without decoding every scan into RAM up front.
func ReadProject(r io.ReadSeeker, totalSize int64, lazyImages bool) (domain.Project, error) {
	if lazyImages {
		return readProject(r, totalSize, nil)
	}
	return readProject(r, totalSize, func(r io.Reader, n int64) ([]byte, error) {
		b := make([]byte, n)
		_, err := io.ReadFull(r, b)
		return b, err
	})
}

// A streaming consumer can verify every payload in wire order without
// retaining it. A nil reader is reserved for seekable, lazy file snapshots.
func readProject(r io.ReadSeeker, totalSize int64, readPayload func(io.Reader, int64) ([]byte, error)) (domain.Project, error) {
	if totalSize < int64(domain.ProjectHeaderSize) {
		return domain.Project{}, domain.ErrInvalidProject
	}
	if _, err := r.Seek(0, io.SeekStart); err != nil {
		return domain.Project{}, err
	}
	header := make([]byte, domain.ProjectHeaderSize)
	if _, err := io.ReadFull(r, header); err != nil {
		return domain.Project{}, domain.ErrInvalidProject
	}
	if string(header[:len(domain.ProjectMagic)]) != domain.ProjectMagic {
		return domain.Project{}, domain.ErrInvalidProject
	}
	manifestLen := binary.LittleEndian.Uint32(header[len(domain.ProjectMagic):])
	offset := int64(domain.ProjectHeaderSize) + int64(manifestLen)
	if manifestLen == 0 || manifestLen > domain.ManifestLimit || offset > totalSize {
		return domain.Project{}, domain.ErrInvalidProject
	}
	rawManifest := make([]byte, manifestLen)
	if _, err := io.ReadFull(r, rawManifest); err != nil {
		return domain.Project{}, domain.ErrInvalidProject
	}
	if !utf8.Valid(rawManifest) {
		return domain.Project{}, domain.ErrInvalidProject
	}

	var parsed domain.Project
	if err := json.Unmarshal(rawManifest, &parsed); err != nil {
		return domain.Project{}, domain.ErrInvalidProject
	}
	valid, err := domain.ValidateProject(parsed, true)
	if err != nil {
		return domain.Project{}, err
	}

	// Verify exact container size before allocating any page buffer (prevents malformed/bomb allocations).
	expected := offset
	for _, pg := range valid.Pages {
		if pg.Size <= 0 || expected > totalSize-pg.Size {
			return domain.Project{}, domain.ErrInvalidProject
		}
		expected += pg.Size
		if pg.ComicLayout != nil {
			for _, pn := range pg.ComicLayout.Panels {
				if pn.Artwork != nil {
					if pn.Artwork.Size <= 0 || expected > totalSize-pn.Artwork.Size {
						return domain.Project{}, domain.ErrInvalidProject
					}
					expected += pn.Artwork.Size
				}
			}
		}
	}
	if expected != totalSize {
		return domain.Project{}, domain.ErrInvalidProject
	}

	curOffset := offset
	for i := range valid.Pages {
		pg := &valid.Pages[i]
		pg.ImageOffset = curOffset
		if readPayload == nil {
			curOffset += pg.Size
			if _, err := r.Seek(curOffset, io.SeekStart); err != nil {
				return domain.Project{}, err
			}
		} else {
			buf, err := readPayload(r, pg.Size)
			if err != nil {
				return domain.Project{}, domain.ErrInvalidProject
			}
			pg.ImageBytes = buf
			curOffset += pg.Size
		}
		if pg.ComicLayout != nil {
			for j := range pg.ComicLayout.Panels {
				art := pg.ComicLayout.Panels[j].Artwork
				if art == nil {
					continue
				}
				if readPayload == nil {
					curOffset += art.Size
					if _, err := r.Seek(curOffset, io.SeekStart); err != nil {
						return domain.Project{}, err
					}
				} else {
					abuf, err := readPayload(r, art.Size)
					if err != nil {
						return domain.Project{}, domain.ErrInvalidProject
					}
					art.Payload = abuf
					curOffset += art.Size
				}
			}
		}
	}
	return valid, nil
}

// ReadProjectFile opens a .khungthoai file on disk (never modifying the source file).
func ReadProjectFile(path string, lazyImages bool) (domain.Project, error) {
	f, err := os.Open(path)
	if err != nil {
		return domain.Project{}, err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return domain.Project{}, err
	}
	if !info.Mode().IsRegular() {
		return domain.Project{}, domain.ErrInvalidProject
	}
	return ReadProject(f, info.Size(), lazyImages)
}

// ReadPageBytes reads a single page's raw image bytes lazily from an open .khungthoai file.
func ReadPageBytes(path string, offset, size int64) ([]byte, error) {
	if offset < int64(domain.ProjectHeaderSize) || size <= 0 {
		return nil, domain.ErrInvalidProject
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	buf := make([]byte, size)
	if _, err := f.ReadAt(buf, offset); err != nil {
		return nil, err
	}
	return buf, nil
}

// EncodeProjectToWriter streams a validated .khungthoai container (v2-v6 minimal version) to w.
// If a page has nil ImageBytes but a valid ImageOffset and srcFile != nil, streams directly from srcFile.
func EncodeProjectToWriter(w io.Writer, p domain.Project, srcFile *os.File) (int, int64, error) {
	// A by-value Project still aliases the caller's slices. Derive wire metadata
	// on private copies without cloning the immutable image payloads.
	if len(p.Pages) > domain.ProjectPageLimit {
		return 0, 0, domain.ErrInvalidProject
	}
	p.Pages = slices.Clone(p.Pages)
	for i := range p.Pages {
		pg := &p.Pages[i]
		if len(pg.ImageBytes) > 0 {
			pg.Size = int64(len(pg.ImageBytes))
		}
		if pg.ExchangeID == "" && domain.IsUUID(pg.ID) {
			pg.ExchangeID = pg.ID
		}
		copiedBoxes := false
		for j := range pg.Boxes {
			if pg.Boxes[j].ExchangeID == "" && domain.IsUUID(pg.Boxes[j].ID) {
				if !copiedBoxes {
					pg.Boxes = slices.Clone(pg.Boxes)
					copiedBoxes = true
				}
				pg.Boxes[j].ExchangeID = pg.Boxes[j].ID
			}
		}
		if original := pg.ComicLayout; original != nil {
			for j, panel := range original.Panels {
				art := panel.Artwork
				if art != nil && len(art.Payload) > 0 && art.Size != int64(len(art.Payload)) {
					if pg.ComicLayout == original {
						layout := *original
						layout.Panels = slices.Clone(original.Panels)
						pg.ComicLayout = &layout
					}
					copyArt := *art
					copyArt.Size = int64(len(art.Payload))
					pg.ComicLayout.Panels[j].Artwork = &copyArt
				}
			}
		}
	}

	valid, err := domain.ValidateProject(p, false)
	if err != nil {
		return 0, 0, err
	}

	// Compact default layer stacks on write (matching src/project.js writeProject).
	manifestObj := valid
	manifestObj.Pages = make([]domain.Page, len(valid.Pages))
	for i, pg := range valid.Pages {
		pgCopy := pg
		pgCopy.Layers = domain.SerializeLayers(pg.Layers)
		manifestObj.Pages[i] = pgCopy
	}
	manifestObj.Version = domain.ComputeVersion(&manifestObj)

	rawManifest, err := json.Marshal(manifestObj)
	if err != nil {
		return 0, 0, err
	}
	if len(rawManifest) > domain.ManifestLimit {
		return 0, 0, domain.ErrManifestTooLarge
	}

	var header [domain.ProjectHeaderSize]byte
	copy(header[:], domain.ProjectMagic)
	binary.LittleEndian.PutUint32(header[len(domain.ProjectMagic):], uint32(len(rawManifest)))

	var written int64
	n, err := w.Write(header[:])
	written += int64(n)
	if err != nil {
		return 0, written, err
	}
	n, err = w.Write(rawManifest)
	written += int64(n)
	if err != nil {
		return 0, written, err
	}

	for _, pg := range valid.Pages {
		if len(pg.ImageBytes) > 0 {
			nw, err := w.Write(pg.ImageBytes)
			written += int64(nw)
			if err != nil {
				return 0, written, err
			}
		} else if srcFile != nil && pg.ImageOffset >= int64(domain.ProjectHeaderSize) {
			sr := io.NewSectionReader(srcFile, pg.ImageOffset, pg.Size)
			// A source truncated after lazy open can end without an IO error.
			// Require the manifest's entire payload before publishing the save.
			nc, err := io.CopyN(w, sr, pg.Size)
			written += nc
			if err != nil {
				return 0, written, err
			}
		} else {
			return 0, written, fmt.Errorf("%w: missing image bytes for page %s", domain.ErrInvalidProject, pg.Name)
		}

		if pg.ComicLayout != nil {
			for _, pn := range pg.ComicLayout.Panels {
				if pn.Artwork == nil {
					continue
				}
				if len(pn.Artwork.Payload) != int(pn.Artwork.Size) {
					return 0, written, fmt.Errorf("%w: missing panel artwork bytes", domain.ErrInvalidProject)
				}
				nw, err := w.Write(pn.Artwork.Payload)
				written += int64(nw)
				if err != nil {
					return 0, written, err
				}
			}
		}
	}
	return manifestObj.Version, written, nil
}

// EncodeProjectBytes encodes a Project into an in-memory .khungthoai byte slice.
func EncodeProjectBytes(p domain.Project) ([]byte, int, error) {
	var buf bytes.Buffer
	ver, _, err := EncodeProjectToWriter(&buf, p, nil)
	if err != nil {
		return nil, 0, err
	}
	return buf.Bytes(), ver, nil
}

func randomHex8() string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

func copyFileAtomicStage(src, dst string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0600)
	if err != nil {
		return err
	}
	_, copyErr := io.Copy(out, in)
	syncErr := out.Sync()
	closeErr := out.Close()
	if copyErr != nil || syncErr != nil || closeErr != nil {
		_ = os.Remove(dst)
		if copyErr != nil {
			return copyErr
		}
		if syncErr != nil {
			return syncErr
		}
		return closeErr
	}
	return nil
}

// Keep IO per call so tests can observe backup decisions without global overrides.
type projectAtomicIO struct {
	stat        func(string) (os.FileInfo, error)
	stageBackup func(string, string) error
	rename      func(string, string) error
}

func projectAtomicFileIO() projectAtomicIO {
	return projectAtomicIO{
		stat:        os.Stat,
		stageBackup: copyFileAtomicStage,
		rename:      os.Rename,
	}
}

// WriteProjectAtomic writes a .khungthoai file via temp + fsync + rename in the same directory,
// optionally staging and publishing a .bak copy of the previous destination file after commit.
// Any failure before destination replacement leaves destination and previous .bak untouched.
func WriteProjectAtomic(destPath string, p domain.Project, srcPath string, withBackup bool) (WriteResult, error) {
	return writeProjectAtomicWithIO(destPath, p, srcPath, withBackup, projectAtomicFileIO())
}

func writeProjectAtomicWithIO(destPath string, p domain.Project, srcPath string, withBackup bool, fileIO projectAtomicIO) (WriteResult, error) {
	if destPath == "" {
		return WriteResult{}, errors.New("empty destination path")
	}
	dir := filepath.Dir(destPath)
	if err := os.MkdirAll(dir, 0755); err != nil {
		return WriteResult{}, err
	}

	// Refuse writing through a symlink target to protect against symlink redirection.
	if linfo, err := os.Lstat(destPath); err == nil {
		if linfo.Mode()&os.ModeSymlink != 0 {
			return WriteResult{}, errors.New("refusing to overwrite symlink target")
		}
	}

	var srcFile *os.File
	if srcPath != "" {
		var err error
		srcFile, err = os.Open(srcPath)
		if err != nil {
			return WriteResult{}, err
		}
		defer srcFile.Close()
	}

	tmpPath := fmt.Sprintf("%s.%s.tmp", destPath, randomHex8())
	f, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0644)
	if err != nil {
		return WriteResult{}, err
	}
	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			_ = os.Remove(tmpPath)
		}
	}()

	ver, nBytes, err := EncodeProjectToWriter(f, p, srcFile)
	if err != nil {
		_ = f.Close()
		return WriteResult{}, err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		return WriteResult{}, err
	}
	if err := f.Close(); err != nil {
		return WriteResult{}, err
	}

	// Stage backup of current destination before replacing it.
	backupStatus := BackupNone
	var stagedBak string
	if withBackup {
		if info, err := fileIO.stat(destPath); err != nil && !os.IsNotExist(err) {
			return WriteResult{}, err
		} else if err == nil {
			if !info.Mode().IsRegular() {
				// An existing destination must never bypass backup preparation.
				return WriteResult{}, errors.New("refusing to overwrite non-regular project destination")
			}
			stagedBak = fmt.Sprintf("%s.%s.bak.tmp", destPath, randomHex8())
			if err := fileIO.stageBackup(destPath, stagedBak); err != nil {
				// Only a post-commit publish error may yield BackupKept. The
				// staging helper owns cleanup of files it created exclusively.
				return WriteResult{}, fmt.Errorf("prepare project backup: %w", err)
			}
		}
	}

	// Close source file before Windows/Unix replace if srcPath == destPath.
	if srcFile != nil {
		_ = srcFile.Close()
		srcFile = nil
	}

	if err := fileIO.rename(tmpPath, destPath); err != nil {
		if stagedBak != "" {
			_ = os.Remove(stagedBak)
		}
		return WriteResult{}, err
	}
	cleanupTmp = false

	// Publish staged .bak only after destination replacement succeeded.
	if stagedBak != "" {
		if err := fileIO.rename(stagedBak, destPath+".bak"); err != nil {
			_ = os.Remove(stagedBak)
			if _, bakErr := fileIO.stat(destPath + ".bak"); bakErr == nil {
				backupStatus = BackupKept
			}
		} else {
			backupStatus = BackupWritten
		}
	}

	return WriteResult{Version: ver, Bytes: nBytes, Backup: backupStatus}, nil
}
