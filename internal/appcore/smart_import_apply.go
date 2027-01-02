package appcore

import (
	"archive/zip"
	"bytes"
	"context"
	"image"
	"io"
	"os"
	"slices"

	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/storage"
)

func BuildProjectFromImport(plan SmartImportPlan, direction string, reverseOrder bool) (domain.Project, error) {
	return BuildProjectFromImportContext(context.Background(), plan, direction, reverseOrder)
}

// BuildProjectFromImportContext stages only accepted pages. The caller owns the
// document transition; a failed or canceled import never returns a partial chapter.
func BuildProjectFromImportContext(ctx context.Context, plan SmartImportPlan, direction string, reverseOrder bool) (domain.Project, error) {
	if err := ctx.Err(); err != nil {
		return domain.Project{}, err
	}
	items, err := selectedImportItems(plan)
	if err != nil {
		return domain.Project{}, err
	}
	if reverseOrder {
		slices.Reverse(items)
	}
	pages := make([]domain.Page, len(items))
	err = materializeImport(ctx, items, func(i int, data []byte, _ image.Image) error {
		it := items[i]
		id := document.NewPageID()
		pages[i] = domain.Page{ID: id, ExchangeID: id, Name: it.Name, Type: it.MIME,
			Size: int64(len(data)), Width: it.Width, Height: it.Height, ImageBytes: data,
			Boxes: []domain.Box{}, Unplaced: []domain.UnplacedLine{},
		}
		return nil
	})
	if err != nil {
		return domain.Project{}, err
	}
	proj := *document.NewEmptyProject()
	if direction == "ltr" || direction == "rtl" {
		proj.Settings["direction"] = direction
	}
	proj.Pages = pages
	proj.CurrentPage = 0
	proj, err = domain.ValidateProject(proj, false)
	if err != nil {
		return domain.Project{}, err
	}
	if err := ctx.Err(); err != nil {
		return domain.Project{}, err
	}
	return proj, nil
}

func selectedImportItems(plan SmartImportPlan) ([]ImportCandidate, error) {
	if len(plan.Items) > defaultImportLimits().entries {
		return nil, ErrImportLimit
	}
	items := make([]ImportCandidate, 0, min(len(plan.Items), domain.ProjectPageLimit))
	for _, it := range plan.Items {
		if !it.Skip {
			if len(items) == domain.ProjectPageLimit {
				return nil, ErrImportPageLimit
			}
			items = append(items, it)
		}
	}
	if len(items) == 0 {
		return nil, ErrNoImportableImages
	}
	return items, nil
}

func (p SmartImportPlan) SelectedCount() int {
	n := 0
	for _, it := range p.Items {
		if !it.Skip {
			n++
		}
	}
	return n
}

func (p SmartImportPlan) ChapterCount() int {
	return (p.SelectedCount() + domain.ProjectPageLimit - 1) / domain.ProjectPageLimit
}

// Chapter is opt-in. The ordinary apply path always rejects an oversized
// selection instead of silently choosing the first part.
func (p SmartImportPlan) Chapter(index int) (SmartImportPlan, error) {
	if len(p.Items) > defaultImportLimits().entries {
		return SmartImportPlan{}, ErrImportLimit
	}
	count := p.ChapterCount()
	if count == 0 {
		return SmartImportPlan{}, ErrNoImportableImages
	}
	if index < 0 || index >= count {
		return SmartImportPlan{}, ErrImportPageLimit
	}
	left := index * domain.ProjectPageLimit
	var part SmartImportPlan
	for _, item := range p.Items {
		if item.Skip {
			continue
		}
		if left > 0 {
			left--
			continue
		}
		part.Items = append(part.Items, item)
		if len(part.Items) == domain.ProjectPageLimit {
			break
		}
	}
	return part, nil
}

const importPreviewEdge = 512

// PreviewImportCandidateContext accepts skipped duplicates as well. The returned
// thumbnail has its own pixels and does not retain a full-resolution subimage.
func PreviewImportCandidateContext(ctx context.Context, candidate ImportCandidate) (*image.NRGBA, error) {
	var thumb *image.NRGBA
	err := materializeImport(ctx, []ImportCandidate{candidate}, func(_ int, _ []byte, img image.Image) error {
		bounds := img.Bounds()
		w, h := bounds.Dx(), bounds.Dy()
		edge := max(w, h, importPreviewEdge)
		tw, th := max(1, w*importPreviewEdge/edge), max(1, h*importPreviewEdge/edge)
		thumb = image.NewNRGBA(image.Rect(0, 0, tw, th))
		for y := range th {
			if err := ctx.Err(); err != nil {
				return err
			}
			for x := range tw {
				thumb.Set(x, y, img.At(bounds.Min.X+x*w/tw, bounds.Min.Y+y*h/th))
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return thumb, nil
}

type importConsumer func(int, []byte, image.Image) error

func materializeImport(ctx context.Context, items []ImportCandidate, consume importConsumer) error {
	left := defaultImportLimits()
	groups := make(map[string][]int)
	var order []string
	for i, it := range items {
		if err := ctx.Err(); err != nil {
			return err
		}
		size := it.Size
		path := ""
		if it.source != nil {
			path = it.source.path
			if it.Hash != it.source.hash || it.Bytes != nil {
				return ErrImportSourceChanged
			}
		} else {
			if it.SourcePath != "" || len(it.Bytes) == 0 {
				return ErrImportSourceChanged
			}
			size = int64(len(it.Bytes))
		}
		if !domain.ValidRasterDimensions(it.Width, it.Height) || size <= 0 || size > left.imageBytes || size > left.expandedBytes {
			return ErrImportLimit
		}
		left.expandedBytes -= size
		left.pixels -= int64(it.Width) * int64(it.Height)
		if left.pixels < 0 {
			return ErrImportLimit
		}
		if _, ok := groups[path]; !ok {
			order = append(order, path)
			if it.source != nil {
				left.sourceBytes -= it.source.info.Size()
				if left.sourceBytes < 0 {
					return ErrImportLimit
				}
			}
		}
		groups[path] = append(groups[path], i)
	}
	// Group even interleaved pages by source. Each ZIP is indexed once, and
	// the consumer writes by selection index to preserve the user's order.
	for _, path := range order {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := materializeGroup(ctx, items, groups[path], consume); err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			return err
		}
	}
	return ctx.Err()
}

func materializeGroup(ctx context.Context, items []ImportCandidate, indices []int, consume importConsumer) error {
	var f *os.File
	var zr *zip.Reader
	first := items[indices[0]].source
	if first != nil {
		info, err := os.Lstat(first.path)
		if err != nil || !info.Mode().IsRegular() {
			return ErrImportSourceChanged
		}
		f, err = openImportFile(first.path, first.info)
		if err != nil {
			return err
		}
		defer f.Close()
		if first.member != "" {
			zr, err = storage.ImportZIP(ctx, f, first.info.Size(), defaultImportLimits().entries)
			if err != nil {
				return ErrImportSourceChanged
			}
		}
	}
	for _, i := range indices {
		if err := ctx.Err(); err != nil {
			return err
		}
		it := items[i]
		var data []byte
		if it.source == nil {
			data = bytes.Clone(it.Bytes)
		} else {
			var err error
			data, err = readImportBytes(ctx, f, zr, it)
			if err != nil {
				return err
			}
		}
		if it.Hash != "" && sha256Hex(data) != it.Hash {
			return ErrImportSourceChanged
		}
		img, err := decodeImport(ctx, it, data)
		if err != nil {
			return err
		}
		if err := consume(i, data, img); err != nil {
			return err
		}
	}
	return nil
}

func readImportBytes(ctx context.Context, f *os.File, zr *zip.Reader, it ImportCandidate) ([]byte, error) {
	src := it.source
	var r io.Reader
	if zr == nil {
		if src.member != "" || it.Size != src.info.Size() {
			return nil, ErrImportSourceChanged
		}
		// A fresh offset for repeated selections, including a growth probe.
		r = io.NewSectionReader(f, 0, it.Size+1)
	} else {
		if src.index >= len(zr.File) {
			return nil, ErrImportSourceChanged
		}
		entry := zr.File[src.index]
		if entry.Name != src.member || entry.UncompressedSize64 != uint64(it.Size) || entry.CompressedSize64 > uint64(defaultImportLimits().imageBytes) {
			return nil, ErrImportSourceChanged
		}
		rc, err := storage.OpenImportMember(entry)
		if err != nil {
			return nil, ErrImportSourceChanged
		}
		defer rc.Close()
		r = rc
	}
	// Read through EOF, including the ZIP data descriptor. io.ReadFull can
	// hide errors returned with the last bytes or conflate a bad descriptor
	// with a successful one-byte growth probe.
	buf := make([]byte, it.Size+1)
	reader := importReader{ctx, r}
	for n := 0; n < len(buf); {
		read, err := reader.Read(buf[n:])
		n += read
		if err == io.EOF && int64(n) == it.Size {
			return buf[:n:n], nil
		}
		if err != nil || read == 0 {
			break
		}
	}
	return nil, ErrImportSourceChanged
}

func decodeImport(ctx context.Context, it ImportCandidate, raw []byte) (image.Image, error) {
	r := bytes.NewReader(raw)
	cfg, format, err := image.DecodeConfig(importReader{ctx, r})
	if err != nil || cfg.Width != it.Width || cfg.Height != it.Height || "image/"+format != it.MIME || domain.ImportImageMIME("", it.MIME) == "" {
		return nil, ErrImportCorrupt
	}
	if !domain.ValidRasterFrame(format, raw, cfg.Width, cfg.Height) {
		return nil, ErrImportCorrupt
	}
	r.Reset(raw)
	img, _, err := image.Decode(importReader{ctx, r})
	if err != nil || img.Bounds().Dx() != it.Width || img.Bounds().Dy() != it.Height {
		return nil, ErrImportCorrupt
	}
	return img, ctx.Err()
}
