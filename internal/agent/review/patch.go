package review

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"sort"
	"sync"
	"sync/atomic"

	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

var (
	ErrStaleGeneration = errors.New("STALE_GENERATION")
	ErrAlreadyApplied  = errors.New("INVALID_TRANSITION: review batch already applied")
	ErrForeignProject  = errors.New("FOREIGN_RUN: review batch belongs to another project")
	ErrUnresolvedConf  = errors.New("REVISION_CONFLICT: unresolved conflict group")
)

// OpKind identifies the typed mutation performed by a PatchOp.
type OpKind string

const (
	OpUpdateBox        OpKind = "update_box"
	OpAddBox           OpKind = "add_box"
	OpDeleteBox        OpKind = "delete_box"
	OpAddRetouchStroke OpKind = "add_retouch_stroke"
	OpUpdateLayer      OpKind = "update_layer"
	OpRecordQA         OpKind = "record_qa"
	OpSetSetting       OpKind = "set_setting"
)

// Provenance identifies which run/agent/task/call produced a proposed patch operation.
type Provenance struct {
	Stage   string `json:"stage,omitempty"`
	RunID   string `json:"runId,omitempty"`
	AgentID string `json:"agentId,omitempty"`
	TaskID  string `json:"taskId,omitempty"`
	CallID  string `json:"callId,omitempty"`
	Role    string `json:"role,omitempty"`
}

// PatchOp is a single typed, precision-preserving draft mutation with stable entity identity.
type PatchOp struct {
	OpID           string          `json:"opId"`
	Kind           OpKind          `json:"kind"`
	PageID         string          `json:"pageId,omitempty"`
	PageIndex      int             `json:"pageIndex"` // Advisory display index; apply always resolves by PageID first.
	EntityID       string          `json:"entityId"`
	Field          string          `json:"field,omitempty"`
	BeforeJSON     json.RawMessage `json:"before,omitempty"`
	AfterJSON      json.RawMessage `json:"after,omitempty"`
	BeforeText     string          `json:"beforeText,omitempty"` // Human-readable preview
	AfterText      string          `json:"afterText,omitempty"`  // Human-readable preview
	Provenance     Provenance      `json:"provenance"`
	MergedFrom     []Provenance    `json:"mergedFrom,omitempty"`
	Accepted       bool            `json:"accepted"`
	Conflicted     bool            `json:"conflicted"`
	ConflictReason string          `json:"conflictReason,omitempty"`
	ConflictGroup  string          `json:"conflictGroup,omitempty"`
}

// ConflictGroup groups mutually incompatible proposals targeting the exact same (PageID, EntityID, Kind, Field).
type ConflictGroup struct {
	GroupID       string    `json:"groupId"`
	PageID        string    `json:"pageId"`
	EntityID      string    `json:"entityId"`
	Field         string    `json:"field"`
	Alternatives  []PatchOp `json:"alternatives"`
	SelectedIndex int       `json:"selectedIndex"` // -1 = unresolved (blocks auto-apply)
}

// PatchSet is a canonical, content-hashed collection of typed patch operations and conflict groups.
type PatchSet struct {
	PatchRef      string          `json:"patchRef"`
	ProjectID     string          `json:"projectId"`
	BaseRevision  int64           `json:"baseRevision"`
	Ops           []PatchOp       `json:"ops"`
	Conflicts     []ConflictGroup `json:"conflicts,omitempty"`
	CanonicalHash string          `json:"canonicalHash"`
}

func mustJSON(v any) json.RawMessage {
	b, _ := json.Marshal(v)
	return b
}

func previewValue(v any) string {
	switch x := v.(type) {
	case string:
		return x
	case float64:
		return fmt.Sprintf("%g", x)
	case *float64:
		if x == nil {
			return "<nil>"
		}
		return fmt.Sprintf("%g", *x)
	case bool:
		if x {
			return "true"
		}
		return "false"
	default:
		b, _ := json.Marshal(v)
		return string(b)
	}
}

func floatPtrEqual(a, b *float64) bool {
	if a == nil && b == nil {
		return true
	}
	if a == nil || b == nil {
		return false
	}
	return math.Abs(*a-*b) <= 1e-9
}

// CanonicalHash computes a deterministic SHA-256 over the sorted operations & conflicts in a PatchSet.
func ComputeCanonicalHash(ops []PatchOp, conflicts []ConflictGroup) string {
	type normOp struct {
		Kind       OpKind          `json:"k"`
		PageID     string          `json:"p"`
		EntityID   string          `json:"e"`
		Field      string          `json:"f"`
		BeforeJSON json.RawMessage `json:"b"`
		AfterJSON  json.RawMessage `json:"a"`
	}
	norm := make([]normOp, 0, len(ops))
	for _, op := range ops {
		norm = append(norm, normOp{
			Kind: op.Kind, PageID: op.PageID, EntityID: op.EntityID,
			Field: op.Field, BeforeJSON: op.BeforeJSON, AfterJSON: op.AfterJSON,
		})
	}
	sort.Slice(norm, func(i, j int) bool {
		if norm[i].PageID != norm[j].PageID {
			return norm[i].PageID < norm[j].PageID
		}
		if norm[i].EntityID != norm[j].EntityID {
			return norm[i].EntityID < norm[j].EntityID
		}
		if norm[i].Kind != norm[j].Kind {
			return norm[i].Kind < norm[j].Kind
		}
		if norm[i].Field != norm[j].Field {
			return norm[i].Field < norm[j].Field
		}
		return string(norm[i].AfterJSON) < string(norm[j].AfterJSON)
	})
	raw, _ := json.Marshal(struct {
		Ops       []normOp        `json:"ops"`
		Conflicts []ConflictGroup `json:"conflicts"`
	}{Ops: norm, Conflicts: conflicts})
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

// BuildPatchSet computes a complete, precision-preserving typed PatchSet between live and draft projects
// using stable PageID and BoxID identity (fixes H01: covers geometry, add/delete, style, retouch, layers, QA, settings).
func BuildPatchSet(live, draft *domain.Project, baseRev int64, prov Provenance) PatchSet {
	ps := PatchSet{BaseRevision: baseRev}
	if live == nil || draft == nil {
		return ps
	}
	ps.ProjectID = live.ProjectID
	seq := 0
	nextID := func() string {
		seq++
		return fmt.Sprintf("op-%04d", seq)
	}

	livePagesByID := make(map[string]int, len(live.Pages))
	for i, pg := range live.Pages {
		livePagesByID[document.PageKey(pg)] = i
	}
	draftPagesByID := make(map[string]int, len(draft.Pages))
	for i, pg := range draft.Pages {
		draftPagesByID[document.PageKey(pg)] = i
	}

	// Sort page IDs canonically for deterministic patch output.
	pageIDs := make([]string, 0, len(livePagesByID))
	for pid := range livePagesByID {
		pageIDs = append(pageIDs, pid)
	}
	sort.Strings(pageIDs)

	for _, pid := range pageIDs {
		li := livePagesByID[pid]
		di, ok := draftPagesByID[pid]
		if !ok {
			continue
		}
		lpg := live.Pages[li]
		dpg := draft.Pages[di]

		liveBoxes := make(map[string]domain.Box, len(lpg.Boxes))
		for _, b := range lpg.Boxes {
			liveBoxes[document.BoxKey(b)] = b
		}
		draftBoxes := make(map[string]domain.Box, len(dpg.Boxes))
		for _, b := range dpg.Boxes {
			draftBoxes[document.BoxKey(b)] = b
		}

		// 1. Deleted or updated boxes
		lBoxIDs := make([]string, 0, len(liveBoxes))
		for id := range liveBoxes {
			lBoxIDs = append(lBoxIDs, id)
		}
		sort.Strings(lBoxIDs)
		for _, bid := range lBoxIDs {
			lb := liveBoxes[bid]
			db, exists := draftBoxes[bid]
			if !exists {
				ps.Ops = append(ps.Ops, PatchOp{
					OpID: nextID(), Kind: OpDeleteBox, PageID: pid, PageIndex: li, EntityID: bid,
					BeforeJSON: mustJSON(lb), BeforeText: lb.Text, AfterText: "<deleted>",
					Provenance: prov, Accepted: true,
				})
				continue
			}
			emitField := func(field string, before, after any) {
				ps.Ops = append(ps.Ops, PatchOp{
					OpID: nextID(), Kind: OpUpdateBox, PageID: pid, PageIndex: li, EntityID: bid, Field: field,
					BeforeJSON: mustJSON(before), AfterJSON: mustJSON(after),
					BeforeText: previewValue(before), AfterText: previewValue(after),
					Provenance: prov, Accepted: true,
				})
			}
			if lb.Text != db.Text {
				emitField("text", lb.Text, db.Text)
			}
			if math.Abs(lb.X-db.X) > 1e-9 {
				emitField("x", lb.X, db.X)
			}
			if math.Abs(lb.Y-db.Y) > 1e-9 {
				emitField("y", lb.Y, db.Y)
			}
			if math.Abs(lb.W-db.W) > 1e-9 {
				emitField("w", lb.W, db.W)
			}
			if math.Abs(lb.H-db.H) > 1e-9 {
				emitField("h", lb.H, db.H)
			}
			if math.Abs(lb.Size-db.Size) > 1e-9 {
				emitField("size", lb.Size, db.Size)
			}
			if lb.Font != db.Font {
				emitField("font", lb.Font, db.Font)
			}
			if lb.Color != db.Color {
				emitField("color", lb.Color, db.Color)
			}
			if lb.Align != db.Align {
				emitField("align", lb.Align, db.Align)
			}
			if math.Abs(lb.Rotation-db.Rotation) > 1e-9 {
				emitField("rotation", lb.Rotation, db.Rotation)
			}
			if lb.Fill != db.Fill {
				emitField("fill", lb.Fill, db.Fill)
			}
			if lb.FillColor != db.FillColor {
				emitField("fillColor", lb.FillColor, db.FillColor)
			}
			if lb.FillShape != db.FillShape {
				emitField("fillShape", lb.FillShape, db.FillShape)
			}
			if lb.Bold != db.Bold {
				emitField("bold", lb.Bold, db.Bold)
			}
			if lb.Italic != db.Italic {
				emitField("italic", lb.Italic, db.Italic)
			}
			if lb.Uppercase != db.Uppercase {
				emitField("uppercase", lb.Uppercase, db.Uppercase)
			}
			if lb.Vertical != db.Vertical {
				emitField("vertical", lb.Vertical, db.Vertical)
			}
			if lb.BubbleFit != db.BubbleFit {
				emitField("bubbleFit", lb.BubbleFit, db.BubbleFit)
			}
			if math.Abs(lb.StrokeWidth-db.StrokeWidth) > 1e-9 {
				emitField("strokeWidth", lb.StrokeWidth, db.StrokeWidth)
			}
			if lb.StrokeColor != db.StrokeColor {
				emitField("strokeColor", lb.StrokeColor, db.StrokeColor)
			}
			if math.Abs(lb.ShadowBlur-db.ShadowBlur) > 1e-9 {
				emitField("shadowBlur", lb.ShadowBlur, db.ShadowBlur)
			}
			if lb.ShadowColor != db.ShadowColor {
				emitField("shadowColor", lb.ShadowColor, db.ShadowColor)
			}
			if !floatPtrEqual(lb.LineHeight, db.LineHeight) {
				emitField("lineHeight", lb.LineHeight, db.LineHeight)
			}
			if !floatPtrEqual(lb.TailX, db.TailX) {
				emitField("tailX", lb.TailX, db.TailX)
			}
			if !floatPtrEqual(lb.TailY, db.TailY) {
				emitField("tailY", lb.TailY, db.TailY)
			}
		}

		// 2. Added boxes
		dBoxIDs := make([]string, 0, len(draftBoxes))
		for id := range draftBoxes {
			if _, existed := liveBoxes[id]; !existed {
				dBoxIDs = append(dBoxIDs, id)
			}
		}
		sort.Strings(dBoxIDs)
		for _, bid := range dBoxIDs {
			db := draftBoxes[bid]
			ps.Ops = append(ps.Ops, PatchOp{
				OpID: nextID(), Kind: OpAddBox, PageID: pid, PageIndex: li, EntityID: bid,
				AfterJSON: mustJSON(db), BeforeText: "<new>", AfterText: db.Text,
				Provenance: prov, Accepted: true,
			})
		}

		// 3. Added retouch strokes
		if len(dpg.RetouchStrokes) > len(lpg.RetouchStrokes) {
			for si := len(lpg.RetouchStrokes); si < len(dpg.RetouchStrokes); si++ {
				st := dpg.RetouchStrokes[si]
				ps.Ops = append(ps.Ops, PatchOp{
					OpID: nextID(), Kind: OpAddRetouchStroke, PageID: pid, PageIndex: li,
					EntityID:  fmt.Sprintf("retouch-%d", si),
					AfterJSON: mustJSON(st), BeforeText: "<none>", AfterText: fmt.Sprintf("%s stroke (%d pts)", st.Mode, len(st.Points)),
					Provenance: prov, Accepted: true,
				})
			}
		}

		// 4. Layer visibility/opacity changes (note: unlocking a locked layer is NEVER allowed via patch!)
		lLayers := lpg.Layers
		if len(lLayers) == 0 {
			lLayers = domain.DefaultLayers()
		}
		dLayers := dpg.Layers
		if len(dLayers) == 0 {
			dLayers = domain.DefaultLayers()
		}
		lMap := make(map[string]domain.Layer, len(lLayers))
		for _, l := range lLayers {
			lMap[l.ID] = l
		}
		for _, dl := range dLayers {
			ll, ok := lMap[dl.ID]
			if !ok {
				continue
			}
			if ll.Visible != dl.Visible {
				ps.Ops = append(ps.Ops, PatchOp{
					OpID: nextID(), Kind: OpUpdateLayer, PageID: pid, PageIndex: li, EntityID: dl.ID, Field: "visible",
					BeforeJSON: mustJSON(ll.Visible), AfterJSON: mustJSON(dl.Visible),
					BeforeText: previewValue(ll.Visible), AfterText: previewValue(dl.Visible),
					Provenance: prov, Accepted: true,
				})
			}
			if math.Abs(ll.Opacity-dl.Opacity) > 1e-9 {
				ps.Ops = append(ps.Ops, PatchOp{
					OpID: nextID(), Kind: OpUpdateLayer, PageID: pid, PageIndex: li, EntityID: dl.ID, Field: "opacity",
					BeforeJSON: mustJSON(ll.Opacity), AfterJSON: mustJSON(dl.Opacity),
					BeforeText: previewValue(ll.Opacity), AfterText: previewValue(dl.Opacity),
					Provenance: prov, Accepted: true,
				})
			}
		}
	}

	// 5. Project settings changes (safe allowlist only)
	safeSettings := []string{"translation-glossary", "translation-notes", "direction", "source-language", "target-language"}
	for _, key := range safeSettings {
		lv := live.Settings[key]
		dv := draft.Settings[key]
		if lv != dv {
			ps.Ops = append(ps.Ops, PatchOp{
				OpID: nextID(), Kind: OpSetSetting, PageIndex: -1, EntityID: key, Field: key,
				BeforeJSON: mustJSON(lv), AfterJSON: mustJSON(dv),
				BeforeText: lv, AfterText: dv,
				Provenance: prov, Accepted: true,
			})
		}
	}

	// 6. New/updated QA decisions
	liveQA := map[string]domain.QAReviewEntry{}
	if live.QAReview != nil {
		for _, e := range live.QAReview.Entries {
			liveQA[e.ID] = e
		}
	}
	if draft.QAReview != nil {
		for _, e := range draft.QAReview.Entries {
			prev, ok := liveQA[e.ID]
			if !ok || prev.State != e.State || prev.Note != e.Note {
				ps.Ops = append(ps.Ops, PatchOp{
					OpID: nextID(), Kind: OpRecordQA, PageIndex: -1, EntityID: e.ID, Field: "qa",
					BeforeJSON: mustJSON(prev), AfterJSON: mustJSON(e),
					BeforeText: prev.State, AfterText: e.State,
					Provenance: prov, Accepted: true,
				})
			}
		}
	}

	ps.CanonicalHash = ComputeCanonicalHash(ps.Ops, ps.Conflicts)
	ps.PatchRef = "patch-" + ps.CanonicalHash[:12]
	return ps
}

// ReviewBatch represents a versioned, fenced pending review queued for explicit user approval.
type ReviewBatch struct {
	BatchID           string   `json:"batchId"`
	RunID             string   `json:"runId"`
	Title             string   `json:"title"`
	ProjectID         string   `json:"projectId"`
	ProjectGeneration int64    `json:"projectGeneration"`
	BaseRevision      int64    `json:"baseRevision"`
	PatchSet          PatchSet `json:"patchSet"`
	Applied           bool     `json:"applied"`
	decision          *atomic.Uint32
}

// A snapshot shares only this small claim with its queue entry. Replacing a
// decision invalidates outstanding snapshots without retaining the queue. The
// engine may call back into the queue synchronously, so never hold q.mu during ApplyAt.
const (
	decisionPending uint32 = iota
	decisionApplying
	decisionCommitted
	decisionSuperseded
)

func (b ReviewBatch) snapshot() *ReviewBatch {
	b.PatchSet = b.PatchSet.Clone()
	return &b
}

// Called under the queue write lock, before changing any decision.
func (b *ReviewBatch) revise() bool {
	if !b.decision.CompareAndSwap(decisionPending, decisionSuperseded) {
		return false
	}
	b.decision = new(atomic.Uint32)
	return true
}

func (b *ReviewBatch) pending() bool {
	return !b.Applied && b.decision.Load() == decisionPending
}

// ApplyResult summarizes an atomic review commit.
type ApplyResult struct {
	Applied         int                `json:"applied"`
	Conflicted      int                `json:"conflicted"`
	SkippedRejected int                `json:"skippedRejected"`
	UndoToken       document.UndoToken `json:"undoToken"`
}

// ReviewQueue holds versioned pending review batches without overwriting existing unreviewed batches (H10).
type ReviewQueue struct {
	mu      sync.RWMutex
	batches []*ReviewBatch
	seq     int
}

func NewReviewQueue() *ReviewQueue {
	return &ReviewQueue{}
}

// Enqueue adds a new review batch while preserving any previously staged pending batches.
func (q *ReviewQueue) Enqueue(b ReviewBatch) *ReviewBatch {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.seq++
	if b.BatchID == "" {
		b.BatchID = fmt.Sprintf("rev-%04d", q.seq)
	}
	b.decision = new(atomic.Uint32)
	q.batches = append(q.batches, b.snapshot())
	return b.snapshot()
}

// Pending returns copies of all unapplied review batches in FIFO order.
func (q *ReviewQueue) Pending() []ReviewBatch {
	q.mu.RLock()
	defer q.mu.RUnlock()
	var out []ReviewBatch
	for _, b := range q.batches {
		if b.pending() {
			out = append(out, *b.snapshot())
		}
	}
	return out
}

// Latest returns the most recently queued pending batch, if any.
func (q *ReviewQueue) Latest() *ReviewBatch {
	q.mu.RLock()
	defer q.mu.RUnlock()
	for i := len(q.batches) - 1; i >= 0; i-- {
		if q.batches[i].pending() {
			return q.batches[i].snapshot()
		}
	}
	return nil
}

// Discard removes a specific pending batch (or all if batchID=="") without modifying the project.
func (q *ReviewQueue) Discard(batchID string) {
	q.remove(batchID, false)
}

// Get returns an isolated snapshot of the current pending decision.
func (q *ReviewQueue) Get(batchID string) *ReviewBatch {
	q.mu.RLock()
	defer q.mu.RUnlock()
	for _, b := range q.batches {
		if b.BatchID == batchID && b.pending() {
			return b.snapshot()
		}
	}
	return nil
}

// ToggleOp flips Accepted on a single operation in an unapplied batch, preserving all other decisions.
func (q *ReviewQueue) ToggleOp(batchID, opID string) bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	for _, b := range q.batches {
		if b.BatchID == batchID && !b.Applied {
			for i := range b.PatchSet.Ops {
				if b.PatchSet.Ops[i].OpID == opID {
					if !b.revise() {
						return false
					}
					b.PatchSet.Ops[i].Accepted = !b.PatchSet.Ops[i].Accepted
					return true
				}
			}
		}
	}
	return false
}

// SetAllAccepted sets Accepted for all ops in a specific page scope (or all ops if pageID=="") in an unapplied batch.
func (q *ReviewQueue) SetAllAccepted(batchID, pageID string, accepted bool) int {
	q.mu.Lock()
	defer q.mu.Unlock()
	n := 0
	for _, b := range q.batches {
		if b.BatchID == batchID && !b.Applied {
			for i := range b.PatchSet.Ops {
				if pageID == "" || b.PatchSet.Ops[i].PageID == pageID {
					if n == 0 && !b.revise() {
						return 0
					}
					b.PatchSet.Ops[i].Accepted = accepted
					n++
				}
			}
		}
	}
	return n
}

// SelectConflict chooses an alternative index (-1 to clear) for a conflict group in an unapplied batch.
func (q *ReviewQueue) SelectConflict(batchID, groupID string, altIdx int) bool {
	q.mu.Lock()
	defer q.mu.Unlock()
	for _, b := range q.batches {
		if b.BatchID == batchID && !b.Applied {
			for i := range b.PatchSet.Conflicts {
				if b.PatchSet.Conflicts[i].GroupID == groupID {
					if altIdx < -1 || altIdx >= len(b.PatchSet.Conflicts[i].Alternatives) {
						return false
					}
					if !b.revise() {
						return false
					}
					b.PatchSet.Conflicts[i].SelectedIndex = altIdx
					return true
				}
			}
		}
	}
	return false
}

// ApplyBatch validates ProjectID + Generation fencing, resolves pages by stable PageID, enforces locked layers
// and base-value conflict preservation, and commits ALL accepted ops in ONE atomic Undo transaction (H01/H10/M07).
func ApplyBatch(eng *document.Engine, batch *ReviewBatch, expectedProjectID string, expectedGen int64) (ApplyResult, error) {
	if eng == nil || batch == nil {
		return ApplyResult{}, errors.New("INVALID_REVIEW_BATCH")
	}
	if batch.decision != nil {
		if !batch.decision.CompareAndSwap(decisionPending, decisionApplying) {
			if batch.decision.Load() == decisionCommitted {
				return ApplyResult{}, ErrAlreadyApplied
			}
			return ApplyResult{}, domain.ErrStaleRevision
		}
		defer func() {
			if batch.Applied {
				batch.decision.Store(decisionCommitted)
			} else {
				batch.decision.CompareAndSwap(decisionApplying, decisionPending)
			}
		}()
	}
	if batch.Applied {
		return ApplyResult{}, ErrAlreadyApplied
	}
	state := eng.ProbePage(-1).State
	if expectedProjectID != "" && state.ProjectID != expectedProjectID ||
		batch.ProjectID != "" && batch.ProjectID != state.ProjectID ||
		batch.PatchSet.ProjectID != "" && batch.PatchSet.ProjectID != state.ProjectID {
		return ApplyResult{}, ErrForeignProject
	}
	if expectedGen > 0 && state.Generation != expectedGen || batch.ProjectGeneration > 0 && batch.ProjectGeneration != state.Generation {
		return ApplyResult{}, ErrStaleGeneration
	}
	return applyBatchAt(eng, batch, state)
}

// Fields may rebase onto unrelated edits. The checked document identity and
// revision must still match when the engine acquires its write lock.
func applyBatchAt(eng *document.Engine, batch *ReviewBatch, state document.SaveState) (ApplyResult, error) {
	// Collect effective operations: accepted non-conflicting ops + explicitly selected conflict alternatives.
	ops := make([]*PatchOp, 0, len(batch.PatchSet.Ops)+len(batch.PatchSet.Conflicts))
	for i := range batch.PatchSet.Ops {
		ops = append(ops, &batch.PatchSet.Ops[i])
	}
	for ci := range batch.PatchSet.Conflicts {
		cg := &batch.PatchSet.Conflicts[ci]
		if cg.SelectedIndex >= 0 && cg.SelectedIndex < len(cg.Alternatives) {
			alt := &cg.Alternatives[cg.SelectedIndex]
			alt.Accepted = true
			ops = append(ops, alt)
		}
	}

	var res ApplyResult
	tok, _, err := eng.ApplyAt(state, document.FuncCommand{
		ActionMeta: document.HistoryMeta{Label: "Áp dụng đề xuất AI", Kind: "agent"},
		Fn: func(p *domain.Project) error {
			pageByID := make(map[string]int, len(p.Pages))
			for i, pg := range p.Pages {
				pageByID[document.PageKey(pg)] = i
			}

			for _, op := range ops {
				if !op.Accepted {
					res.SkippedRejected++
					continue
				}
				op.Conflicted, op.ConflictReason = false, ""
				switch op.Kind {
				case OpSetSetting:
					var before, after string
					_ = json.Unmarshal(op.BeforeJSON, &before)
					_ = json.Unmarshal(op.AfterJSON, &after)
					if p.Settings[op.Field] != before {
						op.Conflicted = true
						op.ConflictReason = "setting modified manually"
						res.Conflicted++
						continue
					}
					if p.Settings == nil {
						p.Settings = map[string]string{}
					}
					p.Settings[op.Field] = after
					res.Applied++

				case OpRecordQA:
					var entry domain.QAReviewEntry
					if jErr := json.Unmarshal(op.AfterJSON, &entry); jErr != nil || entry.ID == "" {
						op.Conflicted = true
						op.ConflictReason = "invalid QA entry"
						res.Conflicted++
						continue
					}
					if p.QAReview == nil {
						p.QAReview = &domain.QAReview{Version: domain.QAReviewVersion, Entries: []domain.QAReviewEntry{}}
					}
					updated := false
					for i := range p.QAReview.Entries {
						if p.QAReview.Entries[i].ID == entry.ID {
							p.QAReview.Entries[i] = entry
							updated = true
							break
						}
					}
					if !updated {
						p.QAReview.Entries = append(p.QAReview.Entries, entry)
					}
					res.Applied++

				default:
					pi, ok := pageByID[op.PageID]
					if !ok {
						op.Conflicted = true
						op.ConflictReason = "target page missing"
						res.Conflicted++
						continue
					}
					pg := &p.Pages[pi]
					if applyPageOp(pg, op) {
						res.Applied++
					} else {
						res.Conflicted++
					}
				}
			}

			if res.Applied == 0 {
				return document.ErrNoOp
			}
			return nil
		},
	})
	if errors.Is(err, document.ErrNoOp) || (err == nil && res.Applied == 0) {
		return res, document.ErrNoOp
	}
	if err != nil {
		// Validation or a stale CAS aborts the entire staged transaction.
		res.Applied = 0
		return res, err
	}
	batch.Applied = true
	res.UndoToken = tok
	return res, nil
}

func applyPageOp(pg *domain.Page, op *PatchOp) bool {
	switch op.Kind {
	case OpAddBox:
		if domain.IsLayerKindLocked(pg, domain.LayerText) {
			op.Conflicted = true
			op.ConflictReason = "text layer locked"
			return false
		}
		var bx domain.Box
		if err := json.Unmarshal(op.AfterJSON, &bx); err != nil {
			op.Conflicted = true
			op.ConflictReason = "invalid box payload"
			return false
		}
		if bx.ID == "" && bx.ExchangeID == "" {
			bx.ID = op.EntityID
		}
		if bx.Align == "" {
			bx.Align = "center"
		}
		if bx.FillColor == "" {
			bx.FillColor = domain.DefaultFillColor
		}
		if bx.FillShape == "" {
			bx.FillShape = "rect"
		}
		for _, ex := range pg.Boxes {
			if document.BoxKey(ex) == document.BoxKey(bx) {
				op.Conflicted = true
				op.ConflictReason = "box id already exists"
				return false
			}
		}
		pg.Boxes = append(pg.Boxes, bx)
		return true

	case OpDeleteBox:
		if domain.IsLayerKindLocked(pg, domain.LayerText) {
			op.Conflicted = true
			op.ConflictReason = "text layer locked"
			return false
		}
		var orig domain.Box
		_ = json.Unmarshal(op.BeforeJSON, &orig)
		for i, ex := range pg.Boxes {
			if document.BoxKey(ex) == op.EntityID {
				if ex.Text != orig.Text {
					op.Conflicted = true
					op.ConflictReason = "box edited manually since draft"
					return false
				}
				pg.Boxes = append(pg.Boxes[:i], pg.Boxes[i+1:]...)
				return true
			}
		}
		op.Conflicted = true
		op.ConflictReason = "box already removed"
		return false

	case OpUpdateBox:
		if domain.IsLayerKindLocked(pg, domain.LayerText) {
			op.Conflicted = true
			op.ConflictReason = "text layer locked"
			return false
		}
		for i := range pg.Boxes {
			if document.BoxKey(pg.Boxes[i]) == op.EntityID {
				return applyBoxFieldOp(&pg.Boxes[i], op)
			}
		}
		op.Conflicted = true
		op.ConflictReason = "target box missing"
		return false

	case OpAddRetouchStroke:
		if domain.IsLayerKindLocked(pg, domain.LayerRetouch) {
			op.Conflicted = true
			op.ConflictReason = "retouch layer locked"
			return false
		}
		var st domain.RetouchStroke
		if err := json.Unmarshal(op.AfterJSON, &st); err != nil {
			op.Conflicted = true
			op.ConflictReason = "invalid retouch stroke"
			return false
		}
		pg.RetouchStrokes = append(pg.RetouchStrokes, st)
		return true

	case OpUpdateLayer:
		if len(pg.Layers) == 0 {
			pg.Layers = domain.DefaultLayers()
		}
		for i := range pg.Layers {
			if pg.Layers[i].ID == op.EntityID {
				if pg.Layers[i].Locked {
					op.Conflicted = true
					op.ConflictReason = "layer locked"
					return false
				}
				if op.Field == "visible" {
					var before, after bool
					_ = json.Unmarshal(op.BeforeJSON, &before)
					_ = json.Unmarshal(op.AfterJSON, &after)
					if pg.Layers[i].Visible != before {
						op.Conflicted = true
						op.ConflictReason = "layer visibility changed manually"
						return false
					}
					pg.Layers[i].Visible = after
					return true
				}
				if op.Field == "opacity" {
					var before, after float64
					_ = json.Unmarshal(op.BeforeJSON, &before)
					_ = json.Unmarshal(op.AfterJSON, &after)
					if math.Abs(pg.Layers[i].Opacity-before) > 1e-6 {
						op.Conflicted = true
						op.ConflictReason = "layer opacity changed manually"
						return false
					}
					pg.Layers[i].Opacity = domain.Clamp(after, 0, 1)
					return true
				}
			}
		}
		op.Conflicted = true
		op.ConflictReason = "layer missing"
		return false
	}
	op.Conflicted = true
	op.ConflictReason = "unsupported op kind"
	return false
}

func applyBoxFieldOp(bx *domain.Box, op *PatchOp) bool {
	fail := func(why string) bool {
		op.Conflicted = true
		op.ConflictReason = why
		return false
	}
	switch op.Field {
	case "text":
		var before, after *string
		if json.Unmarshal(op.BeforeJSON, &before) != nil || before == nil || json.Unmarshal(op.AfterJSON, &after) != nil || after == nil {
			return fail("invalid text payload")
		}
		if bx.Text != *before {
			return fail("text edited manually")
		}
		if *before == *after {
			return fail("text unchanged")
		}
		bx.Text = *after
	case "x":
		var b, a float64
		_ = json.Unmarshal(op.BeforeJSON, &b)
		_ = json.Unmarshal(op.AfterJSON, &a)
		if math.Abs(bx.X-b) > 1e-6 {
			return fail("x edited manually")
		}
		bx.X = domain.Clamp(a, 0, 1-bx.W)
	case "y":
		var b, a float64
		_ = json.Unmarshal(op.BeforeJSON, &b)
		_ = json.Unmarshal(op.AfterJSON, &a)
		if math.Abs(bx.Y-b) > 1e-6 {
			return fail("y edited manually")
		}
		bx.Y = domain.Clamp(a, 0, 1-bx.H)
	case "w":
		var b, a float64
		_ = json.Unmarshal(op.BeforeJSON, &b)
		_ = json.Unmarshal(op.AfterJSON, &a)
		if math.Abs(bx.W-b) > 1e-6 {
			return fail("w edited manually")
		}
		bx.W = domain.Clamp(a, 0.01, 1-bx.X)
	case "h":
		var b, a float64
		_ = json.Unmarshal(op.BeforeJSON, &b)
		_ = json.Unmarshal(op.AfterJSON, &a)
		if math.Abs(bx.H-b) > 1e-6 {
			return fail("h edited manually")
		}
		bx.H = domain.Clamp(a, 0.01, 1-bx.Y)
	case "size":
		var b, a float64
		_ = json.Unmarshal(op.BeforeJSON, &b)
		_ = json.Unmarshal(op.AfterJSON, &a)
		if math.Abs(bx.Size-b) > 1e-6 {
			return fail("size edited manually")
		}
		bx.Size = domain.Clamp(a, 8, 400)
	case "font":
		var b, a string
		_ = json.Unmarshal(op.BeforeJSON, &b)
		_ = json.Unmarshal(op.AfterJSON, &a)
		if bx.Font != b {
			return fail("font edited manually")
		}
		bx.Font = a
	case "color":
		var b, a string
		_ = json.Unmarshal(op.BeforeJSON, &b)
		_ = json.Unmarshal(op.AfterJSON, &a)
		if bx.Color != b {
			return fail("color edited manually")
		}
		bx.Color = a
	case "align":
		var b, a string
		_ = json.Unmarshal(op.BeforeJSON, &b)
		_ = json.Unmarshal(op.AfterJSON, &a)
		if bx.Align != b {
			return fail("align edited manually")
		}
		bx.Align = a
	case "rotation":
		var b, a float64
		_ = json.Unmarshal(op.BeforeJSON, &b)
		_ = json.Unmarshal(op.AfterJSON, &a)
		if math.Abs(bx.Rotation-b) > 1e-6 {
			return fail("rotation edited manually")
		}
		bx.Rotation = domain.Clamp(a, -180, 180)
	case "fill":
		var b, a bool
		_ = json.Unmarshal(op.BeforeJSON, &b)
		_ = json.Unmarshal(op.AfterJSON, &a)
		if bx.Fill != b {
			return fail("fill edited manually")
		}
		bx.Fill = a
	case "fillColor":
		var b, a string
		_ = json.Unmarshal(op.BeforeJSON, &b)
		_ = json.Unmarshal(op.AfterJSON, &a)
		if bx.FillColor != b {
			return fail("fillColor edited manually")
		}
		bx.FillColor = a
	case "fillShape":
		var b, a string
		_ = json.Unmarshal(op.BeforeJSON, &b)
		_ = json.Unmarshal(op.AfterJSON, &a)
		if bx.FillShape != b {
			return fail("fillShape edited manually")
		}
		if !domain.IsValidFillShape(a) {
			return fail("invalid fillShape")
		}
		bx.FillShape = a
	case "bold":
		var b, a bool
		_ = json.Unmarshal(op.BeforeJSON, &b)
		_ = json.Unmarshal(op.AfterJSON, &a)
		if bx.Bold != b {
			return fail("bold edited manually")
		}
		bx.Bold = a
	case "italic":
		var b, a bool
		_ = json.Unmarshal(op.BeforeJSON, &b)
		_ = json.Unmarshal(op.AfterJSON, &a)
		if bx.Italic != b {
			return fail("italic edited manually")
		}
		bx.Italic = a
	case "uppercase":
		var b, a bool
		_ = json.Unmarshal(op.BeforeJSON, &b)
		_ = json.Unmarshal(op.AfterJSON, &a)
		if bx.Uppercase != b {
			return fail("uppercase edited manually")
		}
		bx.Uppercase = a
	case "vertical":
		var b, a bool
		_ = json.Unmarshal(op.BeforeJSON, &b)
		_ = json.Unmarshal(op.AfterJSON, &a)
		if bx.Vertical != b {
			return fail("vertical edited manually")
		}
		bx.Vertical = a
	case "bubbleFit":
		var b, a bool
		_ = json.Unmarshal(op.BeforeJSON, &b)
		_ = json.Unmarshal(op.AfterJSON, &a)
		if bx.BubbleFit != b {
			return fail("bubbleFit edited manually")
		}
		bx.BubbleFit = a
	case "strokeWidth":
		var b, a float64
		_ = json.Unmarshal(op.BeforeJSON, &b)
		_ = json.Unmarshal(op.AfterJSON, &a)
		if math.Abs(bx.StrokeWidth-b) > 1e-6 {
			return fail("strokeWidth edited manually")
		}
		bx.StrokeWidth = domain.Clamp(a, 0, 24)
	case "strokeColor":
		var b, a string
		_ = json.Unmarshal(op.BeforeJSON, &b)
		_ = json.Unmarshal(op.AfterJSON, &a)
		if bx.StrokeColor != b {
			return fail("strokeColor edited manually")
		}
		bx.StrokeColor = a
	case "shadowBlur":
		var b, a float64
		_ = json.Unmarshal(op.BeforeJSON, &b)
		_ = json.Unmarshal(op.AfterJSON, &a)
		if math.Abs(bx.ShadowBlur-b) > 1e-6 {
			return fail("shadowBlur edited manually")
		}
		bx.ShadowBlur = domain.Clamp(a, 0, 24)
	case "shadowColor":
		var b, a string
		_ = json.Unmarshal(op.BeforeJSON, &b)
		_ = json.Unmarshal(op.AfterJSON, &a)
		if bx.ShadowColor != b {
			return fail("shadowColor edited manually")
		}
		bx.ShadowColor = a
	case "lineHeight":
		var b, a *float64
		_ = json.Unmarshal(op.BeforeJSON, &b)
		_ = json.Unmarshal(op.AfterJSON, &a)
		if !floatPtrEqual(bx.LineHeight, b) {
			return fail("lineHeight edited manually")
		}
		bx.LineHeight = a
	case "tailX":
		var b, a *float64
		_ = json.Unmarshal(op.BeforeJSON, &b)
		_ = json.Unmarshal(op.AfterJSON, &a)
		if !floatPtrEqual(bx.TailX, b) {
			return fail("tailX edited manually")
		}
		bx.TailX = a
	case "tailY":
		var b, a *float64
		_ = json.Unmarshal(op.BeforeJSON, &b)
		_ = json.Unmarshal(op.AfterJSON, &a)
		if !floatPtrEqual(bx.TailY, b) {
			return fail("tailY edited manually")
		}
		bx.TailY = a
	default:
		return fail("unsupported box field")
	}
	return true
}
