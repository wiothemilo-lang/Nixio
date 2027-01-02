package appcore

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"hash"
	"image"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/storage"
)

var (
	ErrImportLimit         = errors.New("IMPORT_LIMIT")
	ErrImportPageLimit     = errors.New("IMPORT_PAGE_LIMIT")
	ErrImportSourceChanged = errors.New("IMPORT_SOURCE_CHANGED")
	ErrImportCorrupt       = errors.New("IMPORT_CORRUPT")
	ErrNoImportableImages  = errors.New("NO_IMPORTABLE_IMAGES")
)

// Localization keys only. Names are untrusted data and never part of a key.
const (
	ImportUnreadable  = "import.unreadable"
	ImportUnsupported = "import.unsupported"
	ImportOversized   = "import.oversized"
	ImportInvalidZIP  = "import.invalid_zip"
	ImportUnsafe      = "import.unsafe"
	ImportCorrupt     = "import.corrupt"
	ImportDuplicate   = "import.duplicate"
	ImportSplit       = "import.split"
)

type ImportCandidate struct {
	Name          string
	SourcePath    string // Display compatibility only. Never parse '#' to reopen a ZIP.
	MIME          string
	Width, Height int
	Size          int64
	Hash          string
	Bytes         []byte // For existing in-memory callers only; file plans leave this nil.
	DuplicateOf   string
	Warning       string
	Skip          bool
	source        *importSource
}

type importSource struct {
	path   string
	info   os.FileInfo
	member string
	index  int
	hash   string
}

type SmartImportPlan struct {
	Items        []ImportCandidate
	Warnings     []string
	WarningNames []string // Basenames parallel to Warnings; empty for chapter-level issues.
}

type importLimits struct {
	entries                                        int
	imageBytes, sourceBytes, expandedBytes, pixels int64
}

func defaultImportLimits() importLimits {
	return importLimits{entries: 4096, imageBytes: 32 << 20, sourceBytes: 512 << 20, expandedBytes: 512 << 20, pixels: 500_000_000}
}

const (
	importChunk          = 32 << 10
	importDirectoryBatch = 64
)

type importPlanner struct {
	ctx    context.Context
	left   importLimits
	plan   SmartImportPlan
	buffer []byte
	reader *bufio.Reader
	digest hash.Hash
}

func (p *importPlanner) warn(code, name string) {
	p.plan.Warnings = append(p.plan.Warnings, code)
	p.plan.WarningNames = append(p.plan.WarningNames, name)
}

func PlanSmartImport(paths []string) (SmartImportPlan, error) {
	return PlanSmartImportContext(context.Background(), paths)
}

// PlanSmartImportContext owns no handles, scratch files or image bytes after return.
func PlanSmartImportContext(ctx context.Context, paths []string) (SmartImportPlan, error) {
	return planSmartImport(ctx, paths, defaultImportLimits())
}

func planSmartImport(ctx context.Context, paths []string, limits importLimits) (SmartImportPlan, error) {
	p := importPlanner{ctx: ctx, left: limits}
	for _, path := range paths {
		if err := p.visit(path, true); err != nil {
			return SmartImportPlan{}, err
		}
	}
	items := p.plan.Items
	sort.SliceStable(items, func(i, j int) bool { return naturalLess(items[i].Name, items[j].Name) })
	// Select the first copy in the order the user sees, independent of ZIP order.
	seen := make(map[string]string)
	for i := range items {
		it := &items[i]
		if first, ok := seen[it.Hash]; ok {
			it.DuplicateOf, it.Warning, it.Skip = first, ImportDuplicate, true
		} else {
			seen[it.Hash] = it.Name
		}
	}
	if len(seen) > domain.ProjectPageLimit {
		p.warn(ImportSplit, "")
	}
	if err := ctx.Err(); err != nil {
		return SmartImportPlan{}, err
	}
	return p.plan, nil
}

func (p *importPlanner) visit(path string, allowDir bool) error {
	if err := p.ctx.Err(); err != nil {
		return err
	}
	if p.left.entries <= 0 {
		return ErrImportLimit
	}
	p.left.entries--
	name := filepath.Base(path)
	info, err := os.Lstat(path)
	if err != nil {
		p.warn(ImportUnreadable, name)
		return nil
	}
	if info.IsDir() && !allowDir {
		return nil
	}
	if (!info.IsDir() && !info.Mode().IsRegular()) || !utf8.ValidString(name) || strings.IndexFunc(name, unicode.IsControl) >= 0 {
		p.warn(ImportUnsafe, "")
		return nil
	}
	isZIP := strings.EqualFold(filepath.Ext(name), ".zip")
	if !info.IsDir() && !isZIP {
		if domain.ImportImageMIME(name, "") == "" {
			p.warn(ImportUnsupported, name)
			return nil
		}
		if info.Size() <= 0 || info.Size() > p.left.imageBytes {
			p.warn(ImportOversized, name)
			return nil
		}
	}
	if !info.IsDir() {
		if info.Size() > p.left.sourceBytes {
			return ErrImportLimit
		}
		p.left.sourceBytes -= info.Size()
	}
	f, err := openImportFile(path, info)
	if err != nil {
		p.warn(ImportUnreadable, name)
		return nil
	}
	defer f.Close()
	if info.IsDir() {
		for {
			entries, err := f.ReadDir(importDirectoryBatch)
			for _, e := range entries {
				if err := p.visit(filepath.Join(path, e.Name()), false); err != nil {
					return err
				}
			}
			if err == io.EOF {
				return nil
			}
			if err != nil {
				p.warn(ImportUnreadable, name)
				return nil
			}
		}
	}
	if isZIP {
		return p.archive(f, info)
	}
	if info.Size() > p.left.expandedBytes {
		return ErrImportLimit
	}
	p.left.expandedBytes -= info.Size()
	return p.inspect(importSource{path: path, info: info}, name, info.Size(), f)
}

func openImportFile(path string, info os.FileInfo) (*os.File, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, ErrImportSourceChanged
	}
	actual, err := f.Stat()
	if err != nil || !os.SameFile(info, actual) || actual.Size() != info.Size() || !actual.ModTime().Equal(info.ModTime()) {
		f.Close()
		return nil, ErrImportSourceChanged
	}
	return f, nil
}

func (p *importPlanner) archive(f *os.File, info os.FileInfo) error {
	zr, err := storage.ImportZIP(p.ctx, f, info.Size(), p.left.entries)
	if errors.Is(err, storage.ErrZipLimitExceeded) {
		return ErrImportLimit
	}
	if err != nil {
		p.warn(ImportInvalidZIP, info.Name())
		return p.ctx.Err()
	}
	p.left.entries -= len(zr.File)
	// Charge all declared members before opening any, including unsafe and
	// unsupported entries. Overlapping members cannot inflate the read budget.
	compressed := info.Size()
	names := make(map[string]int, len(zr.File))
	for _, member := range zr.File {
		if member.CompressedSize64 > uint64(compressed) || member.UncompressedSize64 > uint64(p.left.expandedBytes) {
			return ErrImportLimit
		}
		compressed -= int64(member.CompressedSize64)
		p.left.expandedBytes -= int64(member.UncompressedSize64)
		names[strings.ToLower(member.Name)]++
	}
	for index, member := range zr.File {
		if err := p.ctx.Err(); err != nil {
			return err
		}
		if member.FileInfo().IsDir() {
			continue
		}
		if !storage.SafeImportMember(member) || names[strings.ToLower(member.Name)] != 1 {
			p.warn(ImportUnsafe, info.Name())
			continue
		}
		name := filepath.Base(member.Name)
		if domain.ImportImageMIME(name, "") == "" {
			p.warn(ImportUnsupported, name)
			continue
		}
		size := int64(member.UncompressedSize64)
		if size <= 0 || size > p.left.imageBytes || member.CompressedSize64 > uint64(p.left.imageBytes) {
			p.warn(ImportOversized, name)
			continue
		}
		r, err := storage.OpenImportMember(member)
		if err != nil {
			p.warn(ImportCorrupt, name)
			continue
		}
		source := importSource{path: f.Name(), info: info, member: member.Name, index: index}
		err = p.inspect(source, name, size, r)
		r.Close()
		if err != nil {
			return err
		}
	}
	return nil
}

type importReader struct {
	ctx context.Context
	r   io.Reader
}

func (r importReader) Read(b []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.r.Read(b[:min(len(b), importChunk)])
}

func (p *importPlanner) inspect(src importSource, name string, size int64, raw io.Reader) error {
	if p.buffer == nil {
		p.buffer = make([]byte, importChunk)
		p.reader = bufio.NewReader(nil)
		p.digest = sha256.New()
	}
	p.digest.Reset()
	limited := &io.LimitedReader{R: importReader{p.ctx, raw}, N: size + 1}
	p.reader.Reset(io.TeeReader(limited, p.digest))
	cfg, format, err := image.DecodeConfig(p.reader)
	if err != nil || domain.ImportImageMIME("", "image/"+format) == "" {
		p.warn(ImportCorrupt, name)
		return p.ctx.Err()
	}
	if !domain.ValidRasterDimensions(cfg.Width, cfg.Height) {
		p.warn(ImportOversized, name)
		return nil
	}
	pixels := int64(cfg.Width) * int64(cfg.Height)
	if pixels > p.left.pixels {
		return ErrImportLimit
	}
	p.left.pixels -= pixels
	// Drain buffered data first: a CRC failure can arrive with the very last
	// header read. Reaching EOF also proves that the source did not grow.
	for {
		_, err = p.reader.Read(p.buffer)
		if err != nil {
			break
		}
	}
	if err != io.EOF || limited.N != 1 {
		p.warn(ImportCorrupt, name)
		return p.ctx.Err()
	}
	src.hash = hex.EncodeToString(p.digest.Sum(nil))
	sourcePath := src.path
	if src.member != "" {
		sourcePath += "#" + src.member
	}
	p.plan.Items = append(p.plan.Items, ImportCandidate{
		Name: name, SourcePath: sourcePath, MIME: "image/" + format, Width: cfg.Width, Height: cfg.Height,
		Size: size, Hash: src.hash, source: &src,
	})
	return nil
}

// Compare decimal runs by significant length, avoiding integer overflow and
// preserving the natural order of full-width chapter numbers.
func naturalLess(a, b string) bool {
	extA, extB := filepath.Ext(a), filepath.Ext(b)
	stem := func(s, ext string) string {
		return strings.Map(func(r rune) rune {
			if r >= '０' && r <= '９' {
				return '0' + r - '０'
			}
			return unicode.ToLower(r)
		}, strings.TrimSuffix(s, ext))
	}
	x, y := stem(a, extA), stem(b, extB)
	digits := func(s string) int {
		i := 0
		for i < len(s) && '0' <= s[i] && s[i] <= '9' {
			i++
		}
		return i
	}
	for len(x) != 0 && len(y) != 0 {
		i, j := digits(x), digits(y)
		if i != 0 && j != 0 {
			n, m := strings.TrimLeft(x[:i], "0"), strings.TrimLeft(y[:j], "0")
			if len(n) != len(m) {
				return len(n) < len(m)
			}
			if n != m {
				return n < m
			}
			if i != j {
				return i < j
			}
			x, y = x[i:], y[j:]
		} else {
			if x[0] != y[0] {
				return x[0] < y[0]
			}
			x, y = x[1:], y[1:]
		}
	}
	if x != y {
		return x < y
	}
	if strings.ToLower(extA) != strings.ToLower(extB) {
		return strings.ToLower(extA) < strings.ToLower(extB)
	}
	return a < b
}
