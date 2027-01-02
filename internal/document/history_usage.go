package document

import (
	"unsafe"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

const DefaultHistoryByteLimit int64 = 256 << 20

// HistoryUsage describes the incremental cost of undo and redo, excluding
// immutable images also owned by the live project. Bytes is an estimate of
// AssetBytes + MetadataBytes, not process RSS. Trims counts actions evicted for
// either limit since Open; deliberate branch cuts and Clear do not count.
type HistoryUsage struct {
	Entries, EntryLimit, AssetCount int
	AssetBytes, MetadataBytes       int64
	Bytes, ByteLimit, Trims         int64
}

// HistoryUsage reads cached counters without cloning a project or walking images.
func (e *Engine) HistoryUsage() HistoryUsage {
	e.mu.RLock()
	defer e.mu.RUnlock()
	return e.history.usage
}

// ResourceUsage is a point-in-time count of owned source buffers, including
// panel artwork. It carries no references to pages or their undo snapshots.
type ResourceUsage struct {
	State               SaveState
	Pages, SourceImages int
	SourceBytes         int64
	History             HistoryUsage
}

func (e *Engine) ResourceUsage() ResourceUsage {
	e.mu.RLock()
	defer e.mu.RUnlock()
	var live historyAssets
	live.update(e.project, 1)
	return ResourceUsage{State: e.saveStateLocked(), Pages: len(e.project.Pages), SourceImages: len(live.index), SourceBytes: live.bytes, History: e.history.usage}
}

// COW preserves whole slice headers. Count capacities by backing address, not
// content: two identical scans in separate allocations occupy memory twice.
// Keys exist exactly while a snapshot owns them. Live-only assets are never
// inserted, and the last removal must delete the pointer synchronously.
type historyAsset struct {
	refs     int
	capacity int
	liveAt   int64
	mixed    bool
}

type historyAssets struct {
	index       map[*byte]historyAsset
	bytes       int64
	revision    int64
	sharedCount int
	sharedBytes int64
	refresh     bool
}

// A zero delta marks the intersection with the current live project once per
// address. Repeated references in pages and panels still count for removal.
func (a *historyAssets) update(p *domain.Project, delta int) {
	if p == nil {
		return
	}
	visit := func(b []byte) {
		if cap(b) == 0 {
			return
		}
		key := &b[:cap(b)][0]
		asset := a.index[key]
		if delta == 0 {
			if asset.refs != 0 && asset.liveAt != a.revision {
				asset.liveAt = a.revision
				a.index[key] = asset
				a.sharedBytes += int64(asset.capacity)
				a.sharedCount++
			}
			return
		}
		asset.refs += delta
		if asset.refs == 0 {
			delete(a.index, key)
			a.bytes -= int64(asset.capacity)
			if asset.liveAt == a.revision && a.revision != 0 {
				a.sharedCount--
				a.sharedBytes -= int64(asset.capacity)
			}
			return
		}
		if a.index == nil {
			a.index = make(map[*byte]historyAsset)
		}
		if asset.capacity != 0 && asset.capacity != cap(b) {
			asset.mixed = true
		}
		if cap(b) > asset.capacity {
			a.bytes += int64(cap(b) - asset.capacity)
			asset.capacity = cap(b)
		}
		if delta < 0 && asset.mixed && cap(b) == asset.capacity {
			a.refresh = true
		}
		a.index[key] = asset
	}
	for i := range p.Pages {
		page := &p.Pages[i]
		visit(page.ImageBytes)
		if layout := page.ComicLayout; layout != nil {
			for i := range layout.Panels {
				if artwork := layout.Panels[i].Artwork; artwork != nil {
					visit(artwork.Payload)
				}
			}
		}
	}
}

func (e *historyEntry) metadataBytes() int64 {
	return objectBytes(e) + int64(len(e.ID)+len(e.Label)+len(e.Kind)+len(e.Group)) + e.snapshotBytes
}

func (h *EditHistory) account(e *historyEntry, delta int) {
	h.assets.update(e.Snapshot, delta)
	h.usage.MetadataBytes += int64(delta) * e.metadataBytes()
}

func (h *EditHistory) enforceBudget(live *domain.Project) {
	a := &h.assets
	// Non-COW callers may supply different capacity views of one address.
	// Preserve the maximum through a trim, then refresh on the next check
	// only if the maximum view was removed while a smaller view survived.
	if a.refresh {
		*a = historyAssets{}
		for i := range h.Size() {
			a.update(h.action(i).Snapshot, 1)
		}
	}
	a.revision, a.sharedCount, a.sharedBytes = h.revision, 0, 0
	a.update(live, 0)
	u := &h.usage
	// Trim only the far ends, preserving a contiguous timeline around the
	// playhead. Even an oversized single action must not bypass the byte cap.
	for h.Size() > h.limit || a.bytes-a.sharedBytes+u.MetadataBytes > u.ByteLimit {
		stack := &h.future
		if len(h.past) >= len(h.future) {
			stack = &h.past
			h.baseID = h.past[0].ID
		}
		h.account(&(*stack)[0], -1)
		(*stack)[0] = historyEntry{}
		*stack = (*stack)[1:]
		u.Trims++
	}
	u.Entries = h.Size()
	u.AssetCount = len(a.index) - a.sharedCount
	u.AssetBytes = a.bytes - a.sharedBytes
	u.Bytes = u.AssetBytes + u.MetadataBytes
}

// Estimate the acyclic domain DTO once per new snapshot. Count struct headers,
// allocated elements and UTF-8 payloads, including nested strokes and scripts.
// Shared strings are charged per occurrence; allocator rounding, unused slice
// capacity and map bucket overhead are omitted. Never marshal or scan bitmaps.
func projectMetadataBytes(p *domain.Project) int64 {
	if p == nil {
		return 0
	}
	n := objectBytes(p) + sliceBytes(p.Pages) + sliceBytes(p.Queue) + sliceBytes(p.Presets)
	n += int64(len(p.ProjectID) + len(p.TemplateID) + len(p.DefaultFont))
	for _, s := range p.Queue {
		n += int64(len(s))
	}
	for k, v := range p.Settings {
		n += int64(2*unsafe.Sizeof("")) + int64(len(k)+len(v))
	}
	for i := range p.Presets {
		n += int64(len(p.Presets[i].Name)) + styleBytes(&p.Presets[i].Style)
	}
	if tm := p.TranslationMemory; tm != nil {
		n += objectBytes(tm) + sliceBytes(tm.Entries)
		for i := range tm.Entries {
			e := &tm.Entries[i]
			n += int64(len(e.ID) + len(e.Source) + len(e.Target) + len(e.SourceLanguage) + len(e.TargetLanguage) + len(e.GlossaryKey) + len(e.Page) + len(e.Style))
		}
	}
	if qa := p.QAReview; qa != nil {
		n += objectBytes(qa) + sliceBytes(qa.Entries)
		for i := range qa.Entries {
			e := &qa.Entries[i]
			n += int64(len(e.ID) + len(e.State) + len(e.Note) + len(e.BoxStamp))
		}
	}
	if g := p.StyleGuide; g != nil {
		n += objectBytes(g) + int64(len(g.Register)+len(g.Pronouns)+len(g.Quotes)+len(g.Casing)+len(g.SFX)+len(g.Notes))
	}
	for i := range p.Pages {
		n += pageMetadataBytes(&p.Pages[i])
	}
	return n
}

// Numeric paths are charged in constant time even for long brush strokes.
func sliceBytes[T any](v []T) int64 {
	var element T
	return int64(len(v)) * int64(unsafe.Sizeof(element))
}

func objectBytes[T any](v *T) int64 {
	if v == nil {
		return 0
	}
	// Sizeof uses the target's type layout without dereferencing v.
	return int64(unsafe.Sizeof(*v))
}

func styleBytes(s *domain.Style) int64 {
	return int64(len(s.Font)+len(s.Color)+len(s.Align)+len(s.Warp)+len(s.StrokeColor)+len(s.ShadowColor)+len(s.FillColor)+len(s.FillShape)) +
		objectBytes(s.WarpAmount) + objectBytes(s.LineHeight) + objectBytes(s.TailX) + objectBytes(s.TailY)
}

func scriptBytes(s *domain.ScriptFields) int64 {
	if s == nil {
		return 0
	}
	return objectBytes(s) + int64(len(s.Speaker)+len(s.Status)+len(s.Notes)+len(s.Source))
}

func pageMetadataBytes(p *domain.Page) int64 {
	n := int64(len(p.ID) + len(p.ExchangeID) + len(p.Name) + len(p.Type))
	n += sliceBytes(p.Boxes) + sliceBytes(p.Unplaced) + sliceBytes(p.Layers) + sliceBytes(p.RetouchStrokes)
	for i := range p.Boxes {
		b := &p.Boxes[i]
		n += int64(len(b.ID)+len(b.ExchangeID)+len(b.Text)+len(b.CleanupMode)) + styleBytes(&b.Style) + scriptBytes(b.Script)
		n += objectBytes(b.OriginalBox) + objectBytes(b.CleanupRect) + sliceBytes(b.CleanupStrokes)
		for _, s := range b.CleanupStrokes {
			n += int64(len(s.Mode)) + sliceBytes(s.Points) + objectBytes(s.Wand)
		}
		if ts := b.TranslationStamp; ts != nil {
			n += objectBytes(ts) + int64(len(ts.Hash)+len(ts.Source)+len(ts.Output)) + sliceBytes(ts.Terms)
			for _, term := range ts.Terms {
				n += int64(len(term[0]) + len(term[1]))
			}
		}
	}
	for _, l := range p.Unplaced {
		n += int64(len(l.ID)+len(l.Text)+len(l.Source)+len(l.ExchangeID)) + objectBytes(l.Box) + scriptBytes(l.Script)
	}
	for _, l := range p.Layers {
		n += int64(len(l.ID) + len(l.Kind) + len(l.Name))
	}
	for _, s := range p.RetouchStrokes {
		n += int64(len(s.Mode)+len(s.Color)+len(s.LayerID)) + sliceBytes(s.Points) + objectBytes(s.Opacity) + objectBytes(s.OffsetX) + objectBytes(s.OffsetY)
	}
	if c := p.ComicLayout; c != nil {
		n += objectBytes(c) + sliceBytes(c.Panels)
		for _, panel := range c.Panels {
			n += objectBytes(panel.PanX) + objectBytes(panel.PanY) + objectBytes(panel.Zoom)
			if a := panel.Artwork; a != nil {
				n += objectBytes(a) + int64(len(a.Name)+len(a.Type))
			}
		}
	}
	if c := p.TranslationContext; c != nil {
		n += objectBytes(c) + int64(len(c.Signature)) + sliceBytes(c.Lines)
		for _, l := range c.Lines {
			n += int64(len(l.Source) + len(l.Text))
		}
	}
	if j := p.TranslationJob; j != nil {
		n += objectBytes(j) + int64(len(j.Kind)+len(j.Signature)+len(j.State)+len(j.Error))
	}
	return n
}
