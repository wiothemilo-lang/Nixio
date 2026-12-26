package document

import (
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"sync"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

// SaveState explicitly separates manual file saves from recovery autosave snapshots
// so a successful recovery snapshot NEVER clears the dirty flag of an unsaved file.
type SaveState struct {
	ProjectID         string
	Generation        int64
	Revision          int64
	SavedRevision     int64
	RecoveredRevision int64
	RecoveryStatus    string // "idle", "pending", "running", "verified", "failed"
	Dirty             bool
}

// Snapshot is an immutable read-only view of the active document + state metadata.
type Snapshot struct {
	Project *domain.Project
	State   SaveState
	CanUndo bool
	CanRedo bool
}

// Command mutates a cloned Project inside an atomic transaction.
// Returning an error rolls back the entire transaction without touching live state or history.
type Command interface {
	Meta() HistoryMeta
	Execute(p *domain.Project) error
}

// Engine is the single-writer owner of the active Nixio document.
// UI and Agent layers send typed Commands and read immutable Snapshots.
type Engine struct {
	mu                sync.RWMutex
	project           *domain.Project
	history           *EditHistory
	generation        int64
	savedBoundary     string
	savedRevision     int64
	recoveredRevision int64
	recoveryStatus    string
	listeners         []func(Snapshot)
}

func NewEngine() *Engine {
	e := &Engine{
		project:        NewEmptyProject(),
		history:        NewEditHistory(domain.HistoryDefaultLimit),
		generation:     1,
		recoveryStatus: "idle",
	}
	return e
}

func newUUIDv4() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	hx := hex.EncodeToString(b[:])
	return fmt.Sprintf("%s-%s-%s-%s-%s", hx[0:8], hx[8:12], hx[12:16], hx[16:20], hx[20:32])
}

// NewPageID creates a persistable exchange identity at import time.
func NewPageID() string { return newUUIDv4() }

func NewEmptyProject() *domain.Project {
	settings := make(map[string]string, len(domain.ProjectSettingIDs))
	for _, id := range domain.ProjectSettingIDs {
		settings[id] = ""
	}
	settings["direction"] = "rtl"
	settings["source-language"] = "Japanese"
	settings["target-language"] = "Vietnamese"
	settings["export-profile"] = domain.DefaultExportProfileID
	return &domain.Project{
		Version:     2,
		ProjectID:   newUUIDv4(),
		Pages:       []domain.Page{},
		Queue:       []string{},
		Settings:    settings,
		CurrentPage: -1,
		Fit:         true,
		DefaultFont: domain.DefaultFontFamily,
		Presets:     []domain.Preset{},
	}
}

func (e *Engine) saveStateLocked() SaveState {
	rev := e.history.Revision()
	return SaveState{
		ProjectID:         e.project.ProjectID,
		Generation:        e.generation,
		Revision:          rev,
		SavedRevision:     e.savedRevision,
		RecoveredRevision: e.recoveredRevision,
		RecoveryStatus:    e.recoveryStatus,
		Dirty:             e.history.boundaryID() != e.savedBoundary,
	}
}

func (e *Engine) snapshotLocked() Snapshot {
	return Snapshot{
		Project: CloneProjectEditable(e.project),
		State:   e.saveStateLocked(),
		CanUndo: e.history.CanUndo(),
		CanRedo: e.history.CanRedo(),
	}
}

func (e *Engine) Subscribe(fn func(Snapshot)) {
	e.mu.Lock()
	e.listeners = append(e.listeners, fn)
	e.mu.Unlock()
}

func (e *Engine) notify(snap Snapshot) {
	e.mu.RLock()
	ls := make([]func(Snapshot), len(e.listeners))
	copy(ls, e.listeners)
	e.mu.RUnlock()
	for _, fn := range ls {
		fn(snap)
	}
}

// Snapshot returns a race-free, immutable copy of the current document state.
func (e *Engine) Snapshot() Snapshot {
	e.mu.RLock()
	defer e.mu.RUnlock()
	return e.snapshotLocked()
}

// Open replaces the active document, increments generation, clears history, and resets save state.
func (e *Engine) Open(p domain.Project) (Snapshot, error) {
	valid, err := domain.ValidateProject(p, false)
	if err != nil {
		return Snapshot{}, err
	}
	if valid.ProjectID == "" {
		valid.ProjectID = newUUIDv4()
	}
	e.mu.Lock()
	e.project = &valid
	e.history = NewEditHistory(domain.HistoryDefaultLimit)
	e.generation++
	e.savedRevision = e.history.Revision()
	e.savedBoundary = e.history.boundaryID()
	e.recoveredRevision = e.savedRevision
	e.recoveryStatus = "idle"
	snap := e.snapshotLocked()
	e.mu.Unlock()
	e.notify(snap)
	return snap, nil
}

// ErrNoOp indicates a command made no state change and should not create an empty Undo entry.
var ErrNoOp = fmt.Errorf("NO_OP")

// SetCurrentPage changes the active viewing page without dirtying the document or pushing Undo history.
func (e *Engine) SetCurrentPage(pageIdx int) (Snapshot, error) {
	e.mu.Lock()
	if len(e.project.Pages) == 0 {
		e.mu.Unlock()
		return Snapshot{}, domain.ErrInvalidProject
	}
	if pageIdx < 0 || pageIdx >= len(e.project.Pages) {
		e.mu.Unlock()
		return Snapshot{}, fmt.Errorf("page index %d out of range", pageIdx)
	}
	if e.project.CurrentPage == pageIdx {
		snap := e.snapshotLocked()
		e.mu.Unlock()
		return snap, nil
	}
	e.project.CurrentPage = pageIdx
	snap := e.snapshotLocked()
	e.mu.Unlock()
	e.notify(snap)
	return snap, nil
}

// Apply runs a Command atomically against a staged copy.
// If expectedRevision >= 0 and does not match the current revision, rejects with ErrStaleRevision.
// If cmd.Execute returns ErrNoOp, returns the current snapshot without recording history.
func (e *Engine) Apply(expectedRevision int64, cmd Command) (UndoToken, Snapshot, error) {
	return e.apply(SaveState{Revision: expectedRevision}, false, cmd)
}

// ApplyAt checks document identity and revision under the same lock as Execute.
func (e *Engine) ApplyAt(expected SaveState, cmd Command) (UndoToken, Snapshot, error) {
	return e.apply(expected, true, cmd)
}

func (e *Engine) apply(expected SaveState, scoped bool, cmd Command) (UndoToken, Snapshot, error) {
	e.mu.Lock()
	if (scoped && (e.generation != expected.Generation || e.project.ProjectID != expected.ProjectID || expected.Revision < 0)) || (expected.Revision >= 0 && e.history.Revision() != expected.Revision) {
		e.mu.Unlock()
		return UndoToken{}, Snapshot{}, domain.ErrStaleRevision
	}
	staged := CloneProjectEditable(e.project)
	if err := cmd.Execute(staged); err != nil {
		if err == ErrNoOp {
			snap := e.snapshotLocked()
			e.mu.Unlock()
			return UndoToken{}, snap, nil
		}
		e.mu.Unlock()
		return UndoToken{}, Snapshot{}, err
	}
	validated, err := domain.ValidateProject(*staged, false)
	if err != nil {
		e.mu.Unlock()
		return UndoToken{}, Snapshot{}, err
	}
	tok := e.history.Record(e.project, cmd.Meta())
	e.project = &validated
	snap := e.snapshotLocked()
	e.mu.Unlock()
	e.notify(snap)
	return tok, snap, nil
}

func (e *Engine) Undo() (Snapshot, bool) {
	e.mu.Lock()
	prev := e.history.Undo(e.project)
	if prev == nil {
		e.mu.Unlock()
		return Snapshot{}, false
	}
	e.project = prev
	snap := e.snapshotLocked()
	e.mu.Unlock()
	e.notify(snap)
	return snap, true
}

func (e *Engine) Redo() (Snapshot, bool) {
	e.mu.Lock()
	next := e.history.Redo(e.project)
	if next == nil {
		e.mu.Unlock()
		return Snapshot{}, false
	}
	e.project = next
	snap := e.snapshotLocked()
	e.mu.Unlock()
	e.notify(snap)
	return snap, true
}

// UndoWithToken performs a strict one-click undo only when the token still points to the head action.
func (e *Engine) UndoWithToken(tok UndoToken, busy, gesturing, pending bool) (UndoCheckResult, Snapshot) {
	e.mu.Lock()
	chk := CheckUndoToken(e.history, tok, busy, gesturing, pending)
	if !chk.OK {
		e.mu.Unlock()
		return chk, Snapshot{}
	}
	prev := e.history.Undo(e.project)
	if prev == nil {
		e.mu.Unlock()
		return UndoCheckResult{OK: false, Reason: "missing"}, Snapshot{}
	}
	e.project = prev
	snap := e.snapshotLocked()
	e.mu.Unlock()
	e.notify(snap)
	return chk, snap
}

func (e *Engine) Jump(targetID string) (Snapshot, bool) {
	e.mu.Lock()
	target, ok := e.history.Jump(targetID, e.project)
	if !ok {
		e.mu.Unlock()
		return Snapshot{}, false
	}
	e.project = target
	snap := e.snapshotLocked()
	e.mu.Unlock()
	e.notify(snap)
	return snap, true
}

func (e *Engine) HistoryEntries(query string) []HistoryDescriptor {
	e.mu.RLock()
	defer e.mu.RUnlock()
	return e.history.Entries(query)
}

// MarkSaved marks an explicit user file save verified only if identity and revision still match.
func (e *Engine) MarkSaved(projectID string, generation, revision int64) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.project.ProjectID != projectID || e.generation != generation || e.history.Revision() != revision {
		return false
	}
	e.history.openGroup = ""
	e.savedBoundary = e.history.boundaryID()
	e.savedRevision = revision
	return true
}

// MarkRecovery updates recovery autosave status without touching SavedRevision/Dirty.
func (e *Engine) MarkRecovery(projectID string, generation, revision int64, status string) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.project.ProjectID != projectID || e.generation != generation {
		return false
	}
	e.recoveryStatus = status
	if status == "verified" {
		e.recoveredRevision = revision
	}
	return true
}

// Built-in typed commands for vertical slice operations.

type FuncCommand struct {
	ActionMeta HistoryMeta
	Fn         func(p *domain.Project) error
}

func (c FuncCommand) Meta() HistoryMeta               { return c.ActionMeta }
func (c FuncCommand) Execute(p *domain.Project) error { return c.Fn(p) }

// ExportPlanEntry describes one planned output file for preflight & deterministic export.
type ExportPlanEntry struct {
	PageIndex int    `json:"pageIndex"`
	Filename  string `json:"filename"`
	Width     int    `json:"width"`
	Height    int    `json:"height"`
	Format    string `json:"format"`
	BoxCount  int    `json:"boxCount"`
}

// ExportPlan computes deterministic output filenames (>99 pages zero-padded cleanly).
func (e *Engine) ExportPlan(format string) []ExportPlanEntry {
	if format == "" {
		format = "png"
	}
	snap := e.Snapshot()
	n := len(snap.Project.Pages)
	pad := 2
	if n >= 100 {
		pad = 3
	}
	plan := make([]ExportPlanEntry, 0, n)
	for i, pg := range snap.Project.Pages {
		plan = append(plan, ExportPlanEntry{
			PageIndex: i + 1,
			Filename:  fmt.Sprintf("page-%0*d.%s", pad, i+1, format),
			Width:     pg.Width,
			Height:    pg.Height,
			Format:    format,
			BoxCount:  len(pg.Boxes),
		})
	}
	return plan
}
