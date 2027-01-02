package document

import (
	"fmt"
	"strings"
	"sync/atomic"
	"time"
	"unicode"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

const (
	DefaultActionLabel = "Chỉnh sửa"
	HistoryHead        = "head"
	HistoryStart       = "start"
)

var historySessionCounter atomic.Int64

// HistoryMeta describes a recorded action on the timeline.
type HistoryMeta struct {
	Label string
	Kind  string
	At    int64
	Group string
}

// UndoToken identifies one exact recorded action for safe one-click undo.
type UndoToken struct {
	ID       string
	Label    string
	Kind     string
	At       int64
	Revision int64
	Session  int64
}

// HistoryDescriptor is a lightweight timeline row without carrying any snapshot or asset refs.
type HistoryDescriptor struct {
	ID      string `json:"id"`
	Label   string `json:"label"`
	Kind    string `json:"kind"`
	At      int64  `json:"at"`
	Index   int    `json:"index"`
	Applied bool   `json:"applied"`
}

// UndoCheckResult reports whether a one-click UndoToken may safely undo the head action.
type UndoCheckResult struct {
	OK      bool
	Reason  string
	Message string
}

type historyEntry struct {
	ID            string
	Label         string
	Kind          string
	At            int64
	Group         string
	Snapshot      *domain.Project
	snapshotBytes int64
}

// CloneProjectEditable deep-copies editable project data while sharing immutable Page.ImageBytes
// and ComicPanel artwork Payload slices so Undo/Redo never duplicates manga bitmaps.
func CloneProjectEditable(p *domain.Project) *domain.Project {
	if p == nil {
		return nil
	}
	cp := *p
	if p.Queue != nil {
		cp.Queue = make([]string, len(p.Queue))
		copy(cp.Queue, p.Queue)
	}
	if p.Settings != nil {
		cp.Settings = make(map[string]string, len(p.Settings))
		for k, v := range p.Settings {
			cp.Settings[k] = v
		}
	}
	if p.Presets != nil {
		cp.Presets = make([]domain.Preset, len(p.Presets))
		for i, pr := range p.Presets {
			cp.Presets[i] = domain.Preset{Name: pr.Name, Style: cloneStyle(pr.Style)}
		}
	}
	if p.TranslationMemory != nil {
		tm := *p.TranslationMemory
		tm.Entries = append([]domain.TMEntry(nil), p.TranslationMemory.Entries...)
		cp.TranslationMemory = &tm
	}
	if p.StyleGuide != nil {
		sg := *p.StyleGuide
		cp.StyleGuide = &sg
	}
	if p.QAReview != nil {
		qa := *p.QAReview
		qa.Entries = append([]domain.QAReviewEntry(nil), p.QAReview.Entries...)
		cp.QAReview = &qa
	}
	if p.Pages != nil {
		cp.Pages = make([]domain.Page, len(p.Pages))
		for i, pg := range p.Pages {
			cp.Pages[i] = clonePageEditable(pg)
		}
	}
	return &cp
}

func cloneFloatPtr(f *float64) *float64 {
	if f == nil {
		return nil
	}
	v := *f
	return &v
}

func cloneStyle(s domain.Style) domain.Style {
	s.WarpAmount = cloneFloatPtr(s.WarpAmount)
	s.LineHeight = cloneFloatPtr(s.LineHeight)
	s.TailX = cloneFloatPtr(s.TailX)
	s.TailY = cloneFloatPtr(s.TailY)
	return s
}

func clonePageEditable(pg domain.Page) domain.Page {
	// ImageBytes slice header is intentionally shared (immutable source scan bytes).
	out := pg
	if pg.Layers != nil {
		out.Layers = append([]domain.Layer(nil), pg.Layers...)
	}
	if pg.Boxes != nil {
		out.Boxes = make([]domain.Box, len(pg.Boxes))
		for i, bx := range pg.Boxes {
			b := bx
			b.Style = cloneStyle(bx.Style)
			if bx.Script != nil {
				sf := *bx.Script
				b.Script = &sf
			}
			if bx.OriginalBox != nil {
				r := *bx.OriginalBox
				b.OriginalBox = &r
			}
			if bx.CleanupRect != nil {
				r := *bx.CleanupRect
				b.CleanupRect = &r
			}
			if bx.CleanupStrokes != nil {
				b.CleanupStrokes = make([]domain.CleanupStroke, len(bx.CleanupStrokes))
				for j, cs := range bx.CleanupStrokes {
					c := cs
					c.Points = append([]domain.Point2D(nil), cs.Points...)
					if cs.Wand != nil {
						w := *cs.Wand
						c.Wand = &w
					}
					b.CleanupStrokes[j] = c
				}
			}
			if bx.TranslationStamp != nil {
				ts := *bx.TranslationStamp
				ts.Terms = append([][2]string(nil), bx.TranslationStamp.Terms...)
				b.TranslationStamp = &ts
			}
			out.Boxes[i] = b
		}
	}
	if pg.Unplaced != nil {
		out.Unplaced = make([]domain.UnplacedLine, len(pg.Unplaced))
		for i, ln := range pg.Unplaced {
			l := ln
			if ln.Box != nil {
				bx := *ln.Box
				l.Box = &bx
			}
			if ln.Script != nil {
				sf := *ln.Script
				l.Script = &sf
			}
			out.Unplaced[i] = l
		}
	}
	if pg.RetouchStrokes != nil {
		out.RetouchStrokes = make([]domain.RetouchStroke, len(pg.RetouchStrokes))
		for i, rs := range pg.RetouchStrokes {
			r := rs
			r.Opacity = cloneFloatPtr(rs.Opacity)
			r.OffsetX = cloneFloatPtr(rs.OffsetX)
			r.OffsetY = cloneFloatPtr(rs.OffsetY)
			r.Points = append([]domain.Point2D(nil), rs.Points...)
			out.RetouchStrokes[i] = r
		}
	}
	if pg.ComicLayout != nil {
		cl := *pg.ComicLayout
		cl.Panels = make([]domain.ComicPanel, len(pg.ComicLayout.Panels))
		for i, pn := range pg.ComicLayout.Panels {
			p := pn
			p.PanX = cloneFloatPtr(pn.PanX)
			p.PanY = cloneFloatPtr(pn.PanY)
			p.Zoom = cloneFloatPtr(pn.Zoom)
			if pn.Artwork != nil {
				// Share immutable artwork Payload bytes, copy metadata struct.
				a := *pn.Artwork
				p.Artwork = &a
			}
			cl.Panels[i] = p
		}
		out.ComicLayout = &cl
	}
	if pg.TranslationContext != nil {
		tc := *pg.TranslationContext
		tc.Lines = append([]domain.ContextLine(nil), pg.TranslationContext.Lines...)
		out.TranslationContext = &tc
	}
	if pg.TranslationJob != nil {
		tj := *pg.TranslationJob
		out.TranslationJob = &tj
	}
	return out
}

// EditHistory implements the bounded playhead contract from src/history.js.
type EditHistory struct {
	usage     HistoryUsage
	assets    historyAssets
	limit     int
	past      []historyEntry
	future    []historyEntry
	revision  int64
	sessionID int64
	actionSeq int64
	baseID    string
	openGroup string
	now       func() int64
}

func NewEditHistory(limit int) *EditHistory {
	if limit <= 0 {
		limit = domain.HistoryDefaultLimit
	}
	return &EditHistory{
		usage:     HistoryUsage{EntryLimit: limit, ByteLimit: DefaultHistoryByteLimit},
		limit:     limit,
		sessionID: historySessionCounter.Add(1),
		now:       func() int64 { return time.Now().UnixMilli() },
	}
}

func (h *EditHistory) Revision() int64  { return h.revision }
func (h *EditHistory) SessionID() int64 { return h.sessionID }
func (h *EditHistory) Size() int        { return len(h.past) + len(h.future) }
func (h *EditHistory) CanUndo() bool    { return len(h.past) > 0 }
func (h *EditHistory) CanRedo() bool    { return len(h.future) > 0 }

func (h *EditHistory) makeEntry(proj *domain.Project, meta HistoryMeta) historyEntry {
	h.actionSeq++
	id := fmt.Sprintf("edit_%d", h.actionSeq)
	label := strings.TrimSpace(meta.Label)
	if label == "" {
		label = DefaultActionLabel
	}
	at := meta.At
	if at <= 0 {
		at = h.now()
	}
	return historyEntry{
		ID:            id,
		Label:         label,
		Kind:          meta.Kind,
		At:            at,
		Group:         meta.Group,
		Snapshot:      CloneProjectEditable(proj),
		snapshotBytes: projectMetadataBytes(proj),
	}
}

func (h *EditHistory) token(e historyEntry) UndoToken {
	return UndoToken{
		ID:       e.ID,
		Label:    e.Label,
		Kind:     e.Kind,
		At:       e.At,
		Revision: h.revision,
		Session:  h.sessionID,
	}
}

// Record stores the pre-action snapshot and advances the revision.
func (h *EditHistory) Record(before *domain.Project, meta HistoryMeta) UndoToken {
	return h.record(before, nil, meta)
}

func (h *EditHistory) record(before, after *domain.Project, meta HistoryMeta) UndoToken {
	if meta.Group != "" && meta.Group == h.openGroup && len(h.past) > 0 {
		head := &h.past[len(h.past)-1]
		oldCost := head.metadataBytes()
		if lbl := strings.TrimSpace(meta.Label); lbl != "" {
			head.Label = lbl
		}
		if meta.Kind != "" {
			head.Kind = meta.Kind
		}
		h.usage.MetadataBytes += head.metadataBytes() - oldCost
		h.revision++
		tok := h.token(*head)
		h.enforceBudget(after)
		return tok
	}
	entry := h.makeEntry(before, meta)
	for i := range h.future {
		h.account(&h.future[i], -1)
	}
	h.account(&entry, 1)
	h.past = append(h.past, entry)
	h.future = nil
	h.openGroup = meta.Group
	h.revision++
	h.enforceBudget(after)
	return h.token(entry)
}

func (h *EditHistory) Undo(live *domain.Project) *domain.Project {
	if len(h.past) == 0 {
		return nil
	}
	return h.move(live, &h.past, &h.future, 1)
}

func (h *EditHistory) Redo(live *domain.Project) *domain.Project {
	if len(h.future) == 0 {
		return nil
	}
	return h.move(live, &h.future, &h.past, 1)
}

// Jump moves the playhead to HistoryStart, HistoryHead, or the boundary before actionID.
func (h *EditHistory) Jump(targetID string, live *domain.Project) (*domain.Project, bool) {
	target := -1
	switch targetID {
	case HistoryHead:
		target = h.Size()
	case HistoryStart:
		target = 0
	default:
		target = h.indexOf(targetID)
	}
	if target < 0 || target == len(h.past) {
		return nil, false
	}
	if target < len(h.past) {
		return h.move(live, &h.past, &h.future, len(h.past)-target), true
	}
	return h.move(live, &h.future, &h.past, target-len(h.past)), true
}

// Rotate snapshots and their cached costs together. A multi-step jump has one
// revision and one budget check; intermediate playheads must not evict its target.
func (h *EditHistory) move(live *domain.Project, from, to *[]historyEntry, steps int) *domain.Project {
	current := CloneProjectEditable(live)
	cost := projectMetadataBytes(current)
	start := len(*from) - steps
	// Only the two endpoints change ownership. Intermediate snapshots merely
	// rotate between actions, even on a jump across the entire timeline.
	h.assets.update((*from)[start].Snapshot, -1)
	h.assets.update(current, 1)
	h.usage.MetadataBytes += cost - (*from)[start].snapshotBytes
	for i := len(*from) - 1; i >= start; i-- {
		e := (*from)[i]
		e.Snapshot, current = current, e.Snapshot
		e.snapshotBytes, cost = cost, e.snapshotBytes
		*to = append(*to, e)
	}
	clear((*from)[start:])
	*from = (*from)[:start]
	h.openGroup = ""
	h.revision++
	h.enforceBudget(current)
	return current
}

func (h *EditHistory) Clear() {
	h.baseID = h.boundaryID()
	h.past = nil
	h.future = nil
	h.assets = historyAssets{}
	h.usage.MetadataBytes = 0
	h.enforceBudget(nil)
	h.openGroup = ""
	h.revision++
}

func (h *EditHistory) action(idx int) *historyEntry {
	if idx < 0 || idx >= h.Size() {
		return nil
	}
	if idx < len(h.past) {
		return &h.past[idx]
	}
	return &h.future[len(h.future)-1-(idx-len(h.past))]
}

func (h *EditHistory) indexOf(id string) int {
	if id == "" {
		return -1
	}
	for i := 0; i < h.Size(); i++ {
		if e := h.action(i); e != nil && e.ID == id {
			return i
		}
	}
	return -1
}

// foldVietnamese normalizes Vietnamese diacritics for timeline search parity.
func foldVietnamese(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range strings.ToLower(s) {
		switch r {
		case 'đ':
			b.WriteByte('d')
		case 'à', 'á', 'ả', 'ã', 'ạ', 'ă', 'ằ', 'ắ', 'ẳ', 'ẵ', 'ặ', 'â', 'ầ', 'ấ', 'ẩ', 'ẫ', 'ậ':
			b.WriteByte('a')
		case 'è', 'é', 'ẻ', 'ẽ', 'ẹ', 'ê', 'ề', 'ế', 'ể', 'ễ', 'ệ':
			b.WriteByte('e')
		case 'ì', 'í', 'ỉ', 'ĩ', 'ị':
			b.WriteByte('i')
		case 'ò', 'ó', 'ỏ', 'õ', 'ọ', 'ô', 'ồ', 'ố', 'ổ', 'ỗ', 'ộ', 'ơ', 'ờ', 'ớ', 'ở', 'ỡ', 'ợ':
			b.WriteByte('o')
		case 'ù', 'ú', 'ủ', 'ũ', 'ụ', 'ư', 'ừ', 'ứ', 'ử', 'ữ', 'ự':
			b.WriteByte('u')
		case 'ỳ', 'ý', 'ỷ', 'ỹ', 'ỵ':
			b.WriteByte('y')
		default:
			if !unicode.Is(unicode.Mn, r) {
				b.WriteRune(r)
			}
		}
	}
	return b.String()
}

func (h *EditHistory) Entries(query string) []HistoryDescriptor {
	needle := foldVietnamese(strings.TrimSpace(query))
	out := make([]HistoryDescriptor, 0, h.Size())
	for i := 0; i < h.Size(); i++ {
		e := h.action(i)
		if needle != "" && !strings.Contains(foldVietnamese(e.Label+"\n"+e.Kind), needle) {
			continue
		}
		out = append(out, HistoryDescriptor{
			ID:      e.ID,
			Label:   e.Label,
			Kind:    e.Kind,
			At:      e.At,
			Index:   i,
			Applied: i < len(h.past),
		})
	}
	return out
}

// CheckUndoToken enforces the strict one-click AI/cleanup undo safety contract from src/history.js.
func CheckUndoToken(h *EditHistory, tok UndoToken, busy, gesturing, pending bool) UndoCheckResult {
	if tok.ID == "" || tok.Session != h.sessionID {
		return UndoCheckResult{OK: false, Reason: "missing", Message: "Không còn thao tác này trong lịch sử hoàn tác."}
	}
	if busy {
		return UndoCheckResult{OK: false, Reason: "busy", Message: "Chưa thể hoàn tác vì đang có tác vụ khác chạy."}
	}
	if gesturing {
		return UndoCheckResult{OK: false, Reason: "gesturing", Message: "Chưa thể hoàn tác khi đang kéo/thao tác trên ảnh."}
	}
	if pending {
		return UndoCheckResult{OK: false, Reason: "pending", Message: "Chưa thể hoàn tác khi còn chỉnh sửa chưa lưu."}
	}
	idx := h.indexOf(tok.ID)
	if idx < 0 {
		return UndoCheckResult{OK: false, Reason: "missing", Message: "Không còn thao tác này trong lịch sử hoàn tác."}
	}
	if idx >= len(h.past) {
		return UndoCheckResult{OK: false, Reason: "undone", Message: "Thao tác này đã được hoàn tác rồi."}
	}
	if idx != len(h.past)-1 {
		return UndoCheckResult{OK: false, Reason: "superseded", Message: "Đã có chỉnh sửa khác sau thao tác này."}
	}
	if h.revision != tok.Revision {
		return UndoCheckResult{OK: false, Reason: "rewound", Message: "Lịch sử đã thay đổi sau thao tác này."}
	}
	return UndoCheckResult{OK: true}
}

// boundaryID is stable across Undo/Redo and unique across divergent branches.
// Evicting the oldest edit moves the start of the retained timeline.
func (h *EditHistory) boundaryID() string {
	if len(h.past) == 0 {
		return h.baseID
	}
	return h.past[len(h.past)-1].ID
}
