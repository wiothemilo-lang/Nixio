package storage

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"hash/crc32"
	"io"
	"os"
	"slices"
	"strings"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

// HandoffAssetLoader returns a trusted bundled resource by allowlisted basename.
// It is never consulted for a font inventory or a project without packaged assets.
type HandoffAssetLoader func(context.Context, string) ([]byte, error)

// HandoffPackage contains verified data only. Consumers opening a copy must assign
// a fresh project ID and retain the source ID for any script reconciliation.
type HandoffPackage struct {
	Manifest HandoffManifest
	Project  domain.Project
	Extras   HandoffExtras
}

func handoffLicensed(name string, has func(string) bool) bool {
	if !handoffFontAsset.MatchString(name) {
		return true
	}
	// The optional -2 in baloo-2 is part of its family, not the weight.
	family := strings.Split(name, "-")
	for i, part := range family {
		if len(part) == 3 && part[0] >= '0' && part[0] <= '9' {
			return has(strings.Join(family[:i], "") + "-OFL.txt")
		}
	}
	return false
}

func loadHandoffAsset(ctx context.Context, load HandoffAssetLoader, name string) ([]byte, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if load == nil || !handoffAssetName(name) {
		return nil, ErrInvalidHandoff
	}
	b, err := load(ctx, name)
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if err != nil || len(b) == 0 || len(b) > HandoffAssetLimit {
		return nil, ErrInvalidHandoff
	}
	return b, nil
}

func handoffImage(mime string, b []byte) bool {
	switch mime {
	case "image/png":
		return bytes.HasPrefix(b, []byte("\x89PNG\r\n\x1a\n"))
	case "image/jpeg":
		return bytes.HasPrefix(b, []byte("\xff\xd8\xff"))
	case "image/webp":
		return len(b) >= 12 && string(b[:4]) == "RIFF" && string(b[8:12]) == "WEBP"
	}
	return false
}

func checkHandoffProject(ctx context.Context, p domain.Project) error {
	for _, page := range p.Pages {
		if page.TranslationContext != nil || page.TranslationJob != nil || !handoffImage(page.Type, page.ImageBytes) {
			return ErrInvalidHandoff
		}
		if page.ComicLayout != nil {
			for _, panel := range page.ComicLayout.Panels {
				if a := panel.Artwork; a != nil && !handoffImage(a.Type, a.Payload) {
					return ErrInvalidHandoff
				}
			}
		}
	}
	return inspectHandoffMetadata(ctx, p)
}

func inspectHandoffMetadata(ctx context.Context, p domain.Project) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	raw, err := json.Marshal(p)
	if err != nil {
		return ErrInvalidHandoff
	}
	return inspectHandoffJSON(ctx, raw)
}

// The eager project parser seeks only to the start. Keeping the digest in the
// same read path avoids checking one version of a file and opening another.
type handoffStream struct {
	ctx      context.Context
	src      io.Reader
	consumed int64
}

func (s *handoffStream) Seek(off int64, whence int) (int64, error) {
	if off == 0 && whence == io.SeekStart && s.consumed == 0 {
		return 0, nil
	}
	return 0, ErrInvalidHandoff
}

func (s *handoffStream) Read(p []byte) (int, error) {
	if err := s.ctx.Err(); err != nil {
		return 0, err
	}
	n, err := s.src.Read(p[:min(len(p), 32*1024)])
	s.consumed += int64(n)
	return n, err
}

func readHandoffRecord(ctx context.Context, f *os.File, e handoffEntry, rec HandoffRecord, consume func(io.ReadSeeker) error) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if e.size == 0 || e.size != int64(rec.Size) {
		return ErrInvalidHandoff
	}
	crc, sum := crc32.NewIEEE(), sha256.New()
	r := &handoffStream{ctx: ctx, src: io.TeeReader(io.NewSectionReader(f, e.offset, e.size), io.MultiWriter(crc, sum))}
	err := consume(r)
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if err != nil || r.consumed != e.size || crc.Sum32() != e.crc || hex.EncodeToString(sum.Sum(nil)) != rec.SHA256 {
		return ErrInvalidHandoff
	}
	return nil
}

func openHandoffIndex(f *os.File) (map[string]handoffEntry, HandoffManifest, error) {
	info, err := f.Stat()
	if err != nil {
		return nil, HandoffManifest{}, err
	}
	if !info.Mode().IsRegular() {
		return nil, HandoffManifest{}, ErrInvalidHandoff
	}
	files, err := indexHandoff(f, info.Size())
	if err != nil {
		return nil, HandoffManifest{}, err
	}
	entry := files[HandoffManifestName]
	raw := make([]byte, entry.size)
	if _, err := f.ReadAt(raw, entry.offset); err != nil || crc32.ChecksumIEEE(raw) != entry.crc {
		return nil, HandoffManifest{}, ErrInvalidHandoff
	}
	m, err := decodeHandoffManifest(raw, len(files))
	if err != nil {
		return nil, HandoffManifest{}, err
	}
	for _, rec := range m.Records {
		if files[rec.Name].size != int64(rec.Size) || !handoffLicensed(rec.Name, func(n string) bool { return files[n].size > 0 }) {
			return nil, HandoffManifest{}, ErrInvalidHandoff
		}
	}
	return files, m, nil
}

// ReadHandoff reads a local stored ZIP without extraction or an archive-sized
// buffer. Only the project and selected JSON data outlive the open file.
func ReadHandoff(ctx context.Context, path string, load HandoffAssetLoader) (HandoffPackage, error) {
	return readHandoff(ctx, path, load, nil, true)
}

func readHandoff(ctx context.Context, path string, load HandoffAssetLoader, expected *HandoffManifest, keep bool) (HandoffPackage, error) {
	if err := ctx.Err(); err != nil {
		return HandoffPackage{}, err
	}
	info, err := os.Lstat(path)
	if err != nil {
		return HandoffPackage{}, err
	}
	if !info.Mode().IsRegular() {
		return HandoffPackage{}, ErrInvalidHandoff
	}
	f, err := os.Open(path)
	if err != nil {
		return HandoffPackage{}, err
	}
	defer f.Close()
	opened, err := f.Stat()
	if err != nil || !os.SameFile(info, opened) {
		return HandoffPackage{}, ErrHandoffChanged
	}
	files, m, err := openHandoffIndex(f)
	if err != nil {
		return HandoffPackage{}, err
	}
	if expected != nil && (m.Version != expected.Version || m.Kind != expected.Kind || !slices.Equal(m.Records, expected.Records)) {
		return HandoffPackage{}, ErrHandoffChanged
	}
	out := HandoffPackage{Manifest: m}
	extras := out.Extras.entries()
	for _, rec := range m.Records {
		err := readHandoffRecord(ctx, f, files[rec.Name], rec, func(r io.ReadSeeker) error {
			if rec.Name == handoffProjectName {
				var err error
				if keep {
					out.Project, err = ReadProject(r, int64(rec.Size), false)
				} else {
					out.Project, err = readProject(r, int64(rec.Size), handoffImagePrefix)
				}
				return err
			}
			if ptr := extras[rec.Name]; ptr != nil {
				*ptr = make([]byte, rec.Size)
				_, err := io.ReadFull(r, *ptr)
				return err
			}
			_, err := io.Copy(io.Discard, r)
			return err
		})
		if err != nil {
			return HandoffPackage{}, err
		}
		if handoffAssetName(rec.Name) {
			b, err := loadHandoffAsset(ctx, load, rec.Name)
			if err != nil {
				return HandoffPackage{}, err
			}
			digest := sha256.Sum256(b)
			if hex.EncodeToString(digest[:]) != rec.SHA256 {
				return HandoffPackage{}, ErrInvalidHandoff
			}
		}
	}
	if err := checkHandoffProject(ctx, out.Project); err != nil {
		return HandoffPackage{}, err
	}
	if err := validateHandoffExtras(ctx, out.Extras, out.Project); err != nil {
		return HandoffPackage{}, err
	}
	current, err := os.Lstat(path)
	if err != nil || !os.SameFile(opened, current) || opened.Size() != current.Size() || !opened.ModTime().Equal(current.ModTime()) {
		return HandoffPackage{}, ErrHandoffChanged
	}
	return out, nil
}
