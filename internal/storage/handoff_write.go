package storage

import (
	"archive/zip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"hash/crc32"
	"io"
	"os"
	"path/filepath"
	"slices"
	"sort"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

// HandoffOptions selects individual extras independently of the profile defaults.
// SourcePath is the backend's original .khungthoai for a lazy snapshot.
type HandoffOptions struct {
	Kind       string
	Extras     HandoffExtras
	AssetNames []string
	LoadAsset  HandoffAssetLoader
	SourcePath string
	CreateOnly bool // interactive exports must never replace an existing file
}

const handoffZipReserve = 24000 // same safe payload budget as buildHandoff

func prepareHandoffProject(ctx context.Context, p domain.Project, src *os.File, budget int64) (domain.Project, error) {
	// EncodeProjectToWriter fills derived sizes and IDs. Never edit the live
	// snapshot, and share only the immutable image payloads with the caller.
	if len(p.Pages) > domain.ProjectPageLimit {
		return domain.Project{}, ErrInvalidHandoff
	}
	p.Pages = slices.Clone(p.Pages)
	for i := range p.Pages {
		pg := &p.Pages[i]
		pg.TranslationJob, pg.TranslationContext = nil, nil
		pg.Boxes = slices.Clone(pg.Boxes)
		if len(pg.ImageBytes) > 0 {
			pg.Size = int64(len(pg.ImageBytes))
		}
		if pg.Size <= 0 || pg.Size > budget {
			return domain.Project{}, ErrInvalidHandoff
		}
		budget -= pg.Size
		if pg.ComicLayout != nil {
			if len(pg.ComicLayout.Panels) > domain.ComicPanelLimit {
				return domain.Project{}, ErrInvalidHandoff
			}
			layout := *pg.ComicLayout
			layout.Panels = slices.Clone(layout.Panels)
			for j, panel := range layout.Panels {
				if panel.Artwork == nil {
					continue
				}
				a := *panel.Artwork
				if len(a.Payload) > 0 {
					a.Size = int64(len(a.Payload))
				}
				if a.Size <= 0 || a.Size > budget {
					return domain.Project{}, ErrInvalidHandoff
				}
				budget -= a.Size
				layout.Panels[j].Artwork = &a
			}
			pg.ComicLayout = &layout
		}
	}
	valid, err := domain.ValidateProject(p, false)
	if err != nil {
		return domain.Project{}, ErrInvalidHandoff
	}
	if err := inspectHandoffMetadata(ctx, valid); err != nil {
		return domain.Project{}, err
	}
	var offsets map[int64]domain.Page
	if src != nil {
		info, err := src.Stat()
		if err != nil || !info.Mode().IsRegular() {
			return domain.Project{}, ErrInvalidHandoff
		}
		source, err := ReadProject(src, info.Size(), true)
		if err != nil || source.ProjectID != valid.ProjectID {
			return domain.Project{}, ErrInvalidHandoff
		}
		offsets = make(map[int64]domain.Page, len(source.Pages))
		for _, page := range source.Pages {
			offsets[page.ImageOffset] = page
		}
	}
	for i := range valid.Pages {
		if err := ctx.Err(); err != nil {
			return domain.Project{}, err
		}
		pg := &valid.Pages[i]
		original, ok := offsets[pg.ImageOffset]
		samePage := ok && pg.ExchangeID == original.ExchangeID
		if len(pg.ImageBytes) == 0 {
			if !samePage || original.Size != pg.Size || original.Type != pg.Type {
				return domain.Project{}, ErrInvalidHandoff
			}
			var head [12]byte
			b := head[:min(pg.Size, int64(len(head)))]
			if _, err := src.ReadAt(b, pg.ImageOffset); err != nil || !handoffImage(pg.Type, b) {
				return domain.Project{}, ErrInvalidHandoff
			}
		} else if !handoffImage(pg.Type, pg.ImageBytes) {
			return domain.Project{}, ErrInvalidHandoff
		}
		if pg.ComicLayout == nil {
			continue
		}
		// Lazy artwork has no independent offset. Resolve it against the original
		// page layout, never against possibly edited payload lengths.
		offset := original.ImageOffset + original.Size
		for j, panel := range pg.ComicLayout.Panels {
			var prior *domain.ArtworkMeta
			if samePage && original.ComicLayout != nil && j < len(original.ComicLayout.Panels) {
				prior = original.ComicLayout.Panels[j].Artwork
			}
			a := panel.Artwork
			if a != nil {
				if len(a.Payload) == 0 {
					if prior == nil || prior.Type != a.Type || prior.Size != a.Size || prior.Name != a.Name {
						return domain.Project{}, ErrInvalidHandoff
					}
					a.Payload = make([]byte, a.Size)
					r := &handoffStream{ctx: ctx, src: io.NewSectionReader(src, offset, a.Size)}
					if _, err := io.ReadFull(r, a.Payload); err != nil {
						return domain.Project{}, err
					}
				}
				if !handoffImage(a.Type, a.Payload) {
					return domain.Project{}, ErrInvalidHandoff
				}
			}
			if prior != nil {
				offset += prior.Size
			}
		}
	}
	return valid, nil
}

func handoffHeader(name string, size int, crc uint32) *zip.FileHeader {
	// CreateRaw expects DOS fields directly. Modified would cause extended
	// timestamps in CreateHeader, which legacy validateDirectory rejects.
	h := &zip.FileHeader{
		Name: name, Method: zip.Store, ReaderVersion: 10, CreatorVersion: 20,
		CRC32: crc, CompressedSize64: uint64(size), UncompressedSize64: uint64(size),
	}
	h.SetModTime(FixedDOSEpoch)
	return h
}

func writeHandoff(ctx context.Context, dst *os.File, p domain.Project, src *os.File, opts HandoffOptions, names []string) (HandoffManifest, error) {
	extras := opts.Extras.entries()
	manifest := HandoffManifest{Version: 1, Kind: opts.Kind}
	remaining := HandoffPackageLimit - handoffZipReserve
	zw := zip.NewWriter(zipWriter(ctx, dst, HandoffPackageLimit))
	for _, name := range names {
		if err := ctx.Err(); err != nil {
			return HandoffManifest{}, err
		}
		var b []byte
		if ptr := extras[name]; ptr != nil {
			b = *ptr
		} else if name != handoffProjectName {
			var err error
			b, err = loadHandoffAsset(ctx, opts.LoadAsset, name)
			if err != nil {
				return HandoffManifest{}, err
			}
		}
		// ZIP STORE needs CRC and length before the local header. The first pass
		// hashes without buffering a chapter; the second goes straight to the ZIP.
		emit := func(w io.Writer) error {
			if name == handoffProjectName {
				_, _, err := EncodeProjectToWriter(w, p, src)
				return err
			}
			_, err := w.Write(b)
			return err
		}
		crc, sha := crc32.NewIEEE(), sha256.New()
		counter := zipWriter(ctx, io.MultiWriter(crc, sha), remaining)
		if err := emit(counter); err != nil {
			return HandoffManifest{}, err
		}
		size := remaining - counter.remaining
		remaining = counter.remaining
		w, err := zw.CreateRaw(handoffHeader(name, size, crc.Sum32()))
		if err != nil {
			return HandoffManifest{}, err
		}
		if err := emit(w); err != nil {
			return HandoffManifest{}, err
		}
		manifest.Records = append(manifest.Records, HandoffRecord{Name: name, Size: size, SHA256: hex.EncodeToString(sha.Sum(nil))})
	}
	raw, err := json.Marshal(manifest)
	if err != nil || len(raw) > HandoffManifestLimit {
		return HandoffManifest{}, ErrInvalidHandoff
	}
	w, err := zw.CreateRaw(handoffHeader(HandoffManifestName, len(raw), crc32.ChecksumIEEE(raw)))
	if err != nil {
		return HandoffManifest{}, err
	}
	if _, err = w.Write(raw); err != nil {
		return HandoffManifest{}, err
	}
	if err = zw.Close(); err != nil {
		return HandoffManifest{}, err
	}
	return manifest, nil
}

func verifyWrittenHandoff(ctx context.Context, f *os.File, expected HandoffManifest) error {
	files, m, err := openHandoffIndex(f)
	if err != nil {
		return err
	}
	if m.Kind != expected.Kind || !slices.Equal(m.Records, expected.Records) {
		return ErrInvalidHandoff
	}
	for _, rec := range m.Records {
		err := readHandoffRecord(ctx, f, files[rec.Name], rec, func(r io.ReadSeeker) error { _, err := io.Copy(io.Discard, r); return err })
		if err != nil {
			return err
		}
	}
	return ctx.Err()
}

// WriteHandoffAtomic preserves the destination on cancellation, failed reads,
// malformed data or failed verification. Publication is the single commit point.
func WriteHandoffAtomic(ctx context.Context, dest string, p domain.Project, opts HandoffOptions) (HandoffManifest, error) {
	if err := ctx.Err(); err != nil {
		return HandoffManifest{}, err
	}
	if _, ok := HandoffProfiles[opts.Kind]; !ok || dest == "" || len(opts.AssetNames) > handoffMaxEntries-2 {
		return HandoffManifest{}, ErrInvalidHandoff
	}
	if err := validateHandoffExtras(ctx, opts.Extras, p); err != nil {
		return HandoffManifest{}, err
	}
	names := []string{handoffProjectName}
	budget := int64(HandoffPackageLimit - handoffZipReserve)
	for name, ptr := range opts.Extras.entries() {
		if *ptr != nil {
			names = append(names, name)
			budget -= int64(len(*ptr))
		}
	}
	if len(names)+len(opts.AssetNames)+1 > handoffMaxEntries {
		return HandoffManifest{}, ErrInvalidHandoff
	}
	for _, name := range opts.AssetNames {
		if !handoffAssetName(name) || opts.LoadAsset == nil || slices.Contains(names, name) ||
			!handoffLicensed(name, func(n string) bool { return slices.Contains(opts.AssetNames, n) }) {
			return HandoffManifest{}, ErrInvalidHandoff
		}
		names = append(names, name)
	}
	sort.Strings(names)
	existing, err := os.Lstat(dest)
	if err != nil && !os.IsNotExist(err) {
		return HandoffManifest{}, err
	}
	if existing != nil && !existing.Mode().IsRegular() {
		return HandoffManifest{}, ErrInvalidHandoff
	}
	if existing != nil && opts.CreateOnly {
		return HandoffManifest{}, os.ErrExist
	}
	var src *os.File
	var sourceInfo os.FileInfo
	if opts.SourcePath != "" {
		src, err = os.Open(opts.SourcePath)
		if err != nil {
			return HandoffManifest{}, err
		}
		defer src.Close()
		sourceInfo, err = src.Stat()
		if err != nil {
			return HandoffManifest{}, err
		}
		if existing != nil && os.SameFile(existing, sourceInfo) {
			return HandoffManifest{}, ErrInvalidHandoff
		}
	}
	portable, err := prepareHandoffProject(ctx, p, src, budget)
	if err != nil {
		return HandoffManifest{}, err
	}
	f, err := os.CreateTemp(filepath.Dir(dest), ".nixio-handoff-*.tmp")
	if err != nil {
		return HandoffManifest{}, err
	}
	path := f.Name()
	committed := false
	defer func() {
		if !committed {
			_ = f.Close()
			_ = os.Remove(path)
		}
	}()
	m, err := writeHandoff(ctx, f, portable, src, opts, names)
	if err == nil {
		err = ctx.Err()
	}
	if err == nil {
		err = f.Sync()
	}
	if err == nil {
		err = verifyWrittenHandoff(ctx, f, m)
	}
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return HandoffManifest{}, err
	}
	// A lazy source may be replaced while the user is exporting. The archive
	// checksums also detect in-place byte changes between the two passes.
	if sourceInfo != nil {
		current, err := os.Stat(opts.SourcePath)
		if err != nil {
			return HandoffManifest{}, err
		}
		if !os.SameFile(sourceInfo, current) || current.Size() != sourceInfo.Size() || !current.ModTime().Equal(sourceInfo.ModTime()) {
			return HandoffManifest{}, ErrInvalidHandoff
		}
	}
	if err = ctx.Err(); err != nil {
		return HandoffManifest{}, err
	}
	if opts.CreateOnly {
		// A link publishes the fully synced inode only if dest is still free.
		// The deferred cleanup removes the temporary name in either case.
		if err := os.Link(path, dest); err != nil {
			return HandoffManifest{}, err
		}
		return m, nil
	}
	if err = os.Rename(path, dest); err != nil {
		return HandoffManifest{}, err
	}
	committed = true
	return m, nil
}
