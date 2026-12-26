package appcore

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"image"
	"image/png"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/wiothemilo-lang/Nixio/internal/agent"
	"github.com/wiothemilo-lang/Nixio/internal/agent/orchestrator"
	"github.com/wiothemilo-lang/Nixio/internal/agent/review"
	"github.com/wiothemilo-lang/Nixio/internal/agent/session"
	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/imagebridge"
	"github.com/wiothemilo-lang/Nixio/internal/jobs"
	"github.com/wiothemilo-lang/Nixio/internal/provider"
	"github.com/wiothemilo-lang/Nixio/internal/render"
	"github.com/wiothemilo-lang/Nixio/internal/storage"
)

var (
	ErrNeedsConfirmation       = errors.New("ERR_NEEDS_UNSAVED_CONFIRMATION")
	ErrSaveDestinationRequired = errors.New("ERR_SAVE_DESTINATION_REQUIRED")
	ErrWorkerUnavailable       = errors.New("ERR_NATIVE_WORKER_UNAVAILABLE")
	ErrNoActivePage            = errors.New("ERR_NO_ACTIVE_PAGE")
	ErrNoRedrawPreview         = errors.New("ERR_NO_REDRAW_PREVIEW")
)

// DocumentKind distinguishes real files on disk from unsaved chapters and offline practice samples.
type DocumentKind string

const (
	DocNone           DocumentKind = "none"
	DocFile           DocumentKind = "file"
	DocNewUnsaved     DocumentKind = "new"
	DocSamplePractice DocumentKind = "sample"
)

// TransitionAction describes a pending document-switching action waiting for Save/Discard/Cancel.
type TransitionAction struct {
	Kind        string // "open_file", "open_sample", "new_project", "import_pages", "recover", "close", "quit"
	Path        string
	Project     *domain.Project
	SnapshotID  string
	ProjectID   string
	Description string
}

// WorkerCapabilities summarizes probed KTR1 native worker status (separated from user actions).
type WorkerCapabilities struct {
	Probed     bool     `json:"probed"`
	Ready      bool     `json:"ready"`
	Operations []string `json:"operations,omitempty"`
	Languages  []string `json:"languages,omitempty"`
	OCRError   string   `json:"ocrError,omitempty"`
	ProbeError string   `json:"probeError,omitempty"`
}

// AIConfig holds canonical provider/model/endpoint/effort/permission/multi-agent state (never secrets).
type AIConfig struct {
	Provider      provider.ProviderID
	Model         string
	Endpoint      string
	Effort        string
	Permission    agent.PermissionMode
	DemoMode      bool
	CrewMode      bool
	CrewPreset    orchestrator.CrewPreset
	MaxAgents     int
	MaxConcurrent int
}

// ViewState persists UI navigation/zoom per project without marking the document dirty (D16).
type ViewState struct {
	PageIndex int
	Zoom      float32
	ShowChat  bool
	ProMode   bool
}

// OCRReviewRow holds one OCR line staged in the OCR Review Inbox before explicit user acceptance (D04).
type OCRReviewRow struct {
	ID            string  `json:"id"`
	PageIndex     int     `json:"pageIndex"`
	Text          string  `json:"text"`
	Confidence    float64 `json:"confidence"`
	LowConfidence bool    `json:"lowConfidence"`
	Box           [4]int  `json:"box"` // normalized 0..1000 [left,top,right,bottom]
	Selected      bool    `json:"selected"`
	Rejected      bool    `json:"rejected"`
}

// RedrawPreview holds a non-destructive before/after preview buffer from C# KTR1 (D06).
type RedrawPreview struct {
	PageIndex   int
	Operation   string
	OriginalPNG []byte
	PreviewPNG  []byte
	Width       int
	Height      int
	ChangedPx   int
	Region      *domain.Rect
}

// Controller is the UI-agnostic application service owning document lifecycle, storage, export,
// KTR1 worker workflows, and real Harness v4 / multi-agent sessions.
type Controller struct {
	mu            sync.RWMutex
	Engine        *document.Engine
	Catalog       *storage.RecoveryCatalog
	Scheduler     *jobs.Scheduler
	Worker        *imagebridge.WorkerClient
	previewWorker pageWorker
	Vault         provider.SecretVault
	Transport     *provider.Transport
	Registry      *agent.Registry
	Ledger        *provider.TokenLedger
	Journal       *session.JournalStore
	Reviews       *review.ReviewQueue
	Supervisor    *orchestrator.Supervisor
	UserDataDir   string
	LastDir       string

	activePath          string
	docKind             DocumentKind
	pendingTransition   *TransitionAction
	workerCaps          WorkerCapabilities
	aiCfg               AIConfig
	pendingReview       []agent.ReviewChange
	activeRunID         string
	lastRunAnswer       string
	lastRunError        string
	recoverableRuns     []session.RunCheckpoint
	ocrInbox            []OCRReviewRow
	ocrWork, redrawWork PageWork
	redrawPreview       *RedrawPreview
	recentPaths         []string
	pinnedPaths         map[string]bool
	viewByProject       map[string]ViewState
	jobLog              []jobs.ProgressUpdate
	onStateReset        func()
	onJobUpdate         func(jobs.ProgressUpdate)
	onAgentUpdate       func(orchestrator.RunEvent)
	runWatchWG          sync.WaitGroup
	closed              bool
}

type Options struct {
	UserDataDir   string
	WorkerPath    string
	Vault         provider.SecretVault
	OnReset       func()
	OnJobUpdate   func(jobs.ProgressUpdate)
	OnAgentUpdate func(orchestrator.RunEvent)
}

func NewController(opts Options) *Controller {
	if opts.UserDataDir == "" {
		home, _ := os.UserHomeDir()
		opts.UserDataDir = filepath.Join(home, ".config", "nixio-go")
	}
	vault := opts.Vault
	if vault == nil {
		// Honest session-only vault (never writes plaintext to disk)
		vault = provider.NewMemoryVault(true)
	}
	reg := agent.NewRegistry()
	transport := provider.NewTransport(vault)
	journal := session.NewJournalStore(opts.UserDataDir)
	recoveredStartup, _ := journal.RecoverInterruptedRuns() // Mark prior unclean crashes as interrupted on startup (M11/C12).
	sup := orchestrator.NewSupervisor(orchestrator.SupervisorOptions{
		Transport:        transport,
		Registry:         reg,
		Journal:          journal,
		GlobalConcurrent: 4,
	})
	orchestrator.RegisterOrchestrationTools(reg, sup)

	c := &Controller{
		Engine:          document.NewEngine(),
		Catalog:         storage.NewRecoveryCatalog(opts.UserDataDir),
		Worker:          imagebridge.NewWorkerClient(opts.WorkerPath, imagebridge.WorkerOptions{Isolated: true}),
		Vault:           vault,
		Transport:       transport,
		Registry:        reg,
		Ledger:          provider.NewTokenLedger(0, 0),
		Journal:         journal,
		Reviews:         review.NewReviewQueue(),
		Supervisor:      sup,
		UserDataDir:     opts.UserDataDir,
		docKind:         DocNone,
		recoverableRuns: recoveredStartup,
		pinnedPaths:     make(map[string]bool),
		viewByProject:   make(map[string]ViewState),
		onStateReset:    opts.OnReset,
		onJobUpdate:     opts.OnJobUpdate,
		onAgentUpdate:   opts.OnAgentUpdate,
		aiCfg: AIConfig{
			Provider:      provider.ProviderGemini,
			Model:         "gemini-3.1-flash-lite",
			Endpoint:      "http://localhost:11434/v1",
			Effort:        "",
			Permission:    agent.ModeProposeEdit,
			DemoMode:      false,
			CrewMode:      false, // Single-agent default; Multi-Agent opt-in (Section VIII)
			CrewPreset:    orchestrator.PresetTranslate,
			MaxAgents:     4,
			MaxConcurrent: 2,
		},
	}
	c.Scheduler = jobs.NewScheduler(2, 32, func(u jobs.ProgressUpdate) {
		c.mu.Lock()
		c.jobLog = append(c.jobLog, u)
		if len(c.jobLog) > 50 {
			c.jobLog = c.jobLog[len(c.jobLog)-50:]
		}
		cb := c.onJobUpdate
		c.mu.Unlock()
		if cb != nil {
			cb(u)
		}
	})
	return c
}

func (c *Controller) ActivePath() string {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.activePath
}

func (c *Controller) DocKind() DocumentKind {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.docKind
}

func (c *Controller) PendingTransition() *TransitionAction {
	c.mu.RLock()
	defer c.mu.RUnlock()
	if c.pendingTransition == nil {
		return nil
	}
	cp := *c.pendingTransition
	return &cp
}

func (c *Controller) WorkerStatus() WorkerCapabilities {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.workerCaps
}

func (c *Controller) AIConfig() AIConfig {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.aiCfg
}

func (c *Controller) SetAIConfig(cfg AIConfig) {
	c.mu.Lock()
	c.aiCfg = cfg
	c.mu.Unlock()
}

func (c *Controller) PendingReview() []agent.ReviewChange {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return append([]agent.ReviewChange(nil), c.pendingReview...)
}

func (c *Controller) SetPendingReview(changes []agent.ReviewChange) {
	c.mu.Lock()
	c.pendingReview = append([]agent.ReviewChange(nil), changes...)
	c.mu.Unlock()
}

func (c *Controller) ClearPendingReview() {
	c.mu.Lock()
	c.pendingReview = nil
	c.mu.Unlock()
}

func (c *Controller) OCRInbox() []OCRReviewRow {
	c.mu.RLock()
	defer c.mu.RUnlock()
	if len(c.ocrInbox) == 0 || !c.ocrWork.matches(c.Engine.Snapshot()) {
		return nil
	}
	return append([]OCRReviewRow(nil), c.ocrInbox...)
}

func (c *Controller) ClearOCRInbox() {
	c.mu.Lock()
	c.ocrWork.invalidate()
	c.ocrInbox = nil
	c.mu.Unlock()
}

func (c *Controller) CurrentRedrawPreview() *RedrawPreview {
	c.mu.RLock()
	defer c.mu.RUnlock()
	if c.redrawPreview == nil || !c.redrawWork.matches(c.Engine.Snapshot()) {
		return nil
	}
	cp := *c.redrawPreview
	return &cp
}

func (c *Controller) ClearRedrawPreview() {
	c.mu.Lock()
	c.redrawWork.invalidate()
	c.redrawPreview = nil
	c.mu.Unlock()
}

func (c *Controller) RecentJobs() []jobs.ProgressUpdate {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return append([]jobs.ProgressUpdate(nil), c.jobLog...)
}

func (c *Controller) RecentPaths() []string {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return append([]string(nil), c.recentPaths...)
}

func (c *Controller) TogglePinRecent(path string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.pinnedPaths[path] {
		delete(c.pinnedPaths, path)
	} else if path != "" {
		c.pinnedPaths[path] = true
	}
}

func (c *Controller) IsPinned(path string) bool {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.pinnedPaths[path]
}

// SaveViewState persists UI zoom/page/layout per project ID without touching document dirty state (D16).
func (c *Controller) SaveViewState(projectID string, st ViewState) {
	if projectID == "" {
		return
	}
	c.mu.Lock()
	c.viewByProject[projectID] = st
	c.mu.Unlock()
}

func (c *Controller) LoadViewState(projectID string) (ViewState, bool) {
	c.mu.RLock()
	defer c.mu.RUnlock()
	st, ok := c.viewByProject[projectID]
	return st, ok
}

func (c *Controller) recordRecentLocked(path string) {
	if path == "" {
		return
	}
	c.LastDir = filepath.Dir(path)
	next := []string{path}
	for _, p := range c.recentPaths {
		if p != path {
			next = append(next, p)
		}
	}
	if len(next) > 12 {
		next = next[:12]
	}
	c.recentPaths = next
}

// ProbeWorkerAsync queries KTR1 capabilities on the background scheduler with a bounded timeout (P1-A8).
func (c *Controller) ProbeWorkerAsync(parent context.Context) (<-chan error, error) {
	if parent == nil {
		parent = context.Background()
	}
	return c.Scheduler.Submit(parent, jobs.Request{
		ID:        fmt.Sprintf("worker-probe-%d", time.Now().UnixNano()),
		Operation: "worker-capabilities",
		Priority:  jobs.PriorityInteractive,
		Work: func(ctx context.Context, report func(int, string)) error {
			report(10, "Probing C# KTR1 worker")
			caps := WorkerCapabilities{Probed: true}
			if !c.Worker.Available() {
				caps.ProbeError = "NATIVE_WORKER_UNAVAILABLE"
				c.mu.Lock()
				c.workerCaps = caps
				c.mu.Unlock()
				return nil
			}
			probeCtx, cancel := context.WithTimeout(ctx, 8*time.Second)
			defer cancel()
			reply, err := c.Worker.Call(probeCtx, "capabilities", nil, nil, nil)
			if err != nil {
				caps.ProbeError = err.Error()
				c.mu.Lock()
				c.workerCaps = caps
				c.mu.Unlock()
				return err
			}
			caps.Ready = true
			if ops, ok := reply.Meta["operations"].([]any); ok {
				for _, o := range ops {
					if s, ok := o.(string); ok {
						caps.Operations = append(caps.Operations, s)
					}
				}
			}
			if langs, ok := reply.Meta["languages"].([]any); ok {
				for _, l := range langs {
					if s, ok := l.(string); ok {
						caps.Languages = append(caps.Languages, s)
					}
				}
			}
			if oe, ok := reply.Meta["ocrError"].(string); ok {
				caps.OCRError = oe
			}
			c.mu.Lock()
			c.workerCaps = caps
			c.mu.Unlock()
			report(100, "Worker ready")
			return nil
		},
	})
}

// Shutdown gracefully stops all active AI runs, background jobs, and the C# worker process tree (P1-A8/M01).
func (c *Controller) Shutdown() {
	c.mu.Lock()
	if c.closed {
		c.mu.Unlock()
		return
	}
	c.closed = true
	c.ocrWork.invalidate()
	c.redrawWork.invalidate()
	c.mu.Unlock()

	if c.Supervisor != nil {
		c.Supervisor.Shutdown()
	}
	c.runWatchWG.Wait()
	if c.Scheduler != nil {
		c.Scheduler.Shutdown()
	}
	if c.Worker != nil {
		c.Worker.Close()
	}
}

func (c *Controller) resetSessionTransientLocked() string {
	oldRun := c.activeRunID
	c.activeRunID = ""
	c.lastRunAnswer = ""
	c.lastRunError = ""
	c.pendingReview = nil
	if c.Reviews != nil {
		c.Reviews.Discard("")
	}
	c.ocrWork.invalidate()
	c.ocrInbox = nil
	c.redrawWork.invalidate()
	c.redrawPreview = nil
	c.pendingTransition = nil
	return oldRun
}

func (c *Controller) stopRunIfAny(runID, reason string) {
	if runID != "" && c.Supervisor != nil {
		_ = c.Supervisor.StopRun(runID, reason)
	}
}

func (c *Controller) needsDirtyGuard(force bool) bool {
	if force {
		return false
	}
	snap := c.Engine.Snapshot()
	return snap.State.Dirty
}

// OpenFile transitions safely to a .khungthoai file on disk (P0-A1).
// Validates the file BEFORE mutating current document; prompts if current document is dirty.
func (c *Controller) OpenFile(path string, force bool) (document.Snapshot, error) {
	if c.needsDirtyGuard(force) {
		c.mu.Lock()
		c.pendingTransition = &TransitionAction{Kind: "open_file", Path: path, Description: filepath.Base(path)}
		c.mu.Unlock()
		return document.Snapshot{}, ErrNeedsConfirmation
	}
	// Read & validate BEFORE replacing current document so corrupt files NEVER destroy project A!
	proj, err := storage.ReadProjectFile(path, false)
	if err != nil {
		return document.Snapshot{}, err
	}
	snap, err := c.Engine.Open(proj)
	if err != nil {
		return document.Snapshot{}, err
	}
	c.mu.Lock()
	c.activePath = path
	c.docKind = DocFile
	c.recordRecentLocked(path)
	oldRun := c.resetSessionTransientLocked()
	cb := c.onStateReset
	c.mu.Unlock()
	c.stopRunIfAny(oldRun, "project_switched")
	if cb != nil {
		cb()
	}
	return snap, nil
}

// OpenSample transitions safely to an offline practice sample (P0-A1).
// ALWAYS clears activePath and sets docKind=DocSamplePractice so Save can NEVER overwrite previous project A!
func (c *Controller) OpenSample(sample domain.Project, force bool) (document.Snapshot, error) {
	if c.needsDirtyGuard(force) {
		cp := sample
		c.mu.Lock()
		c.pendingTransition = &TransitionAction{Kind: "open_sample", Project: &cp, Description: "Offline sample"}
		c.mu.Unlock()
		return document.Snapshot{}, ErrNeedsConfirmation
	}
	snap, err := c.Engine.Open(sample)
	if err != nil {
		return document.Snapshot{}, err
	}
	c.mu.Lock()
	c.activePath = "" // CRITICAL P0-A1 invariant: sample never inherits prior project path!
	c.docKind = DocSamplePractice
	oldRun := c.resetSessionTransientLocked()
	cb := c.onStateReset
	c.mu.Unlock()
	c.stopRunIfAny(oldRun, "project_switched")
	if cb != nil {
		cb()
	}
	return snap, nil
}

// OpenNewProject transitions safely to a newly created chapter project (unsaved until explicit SaveAs).
func (c *Controller) OpenNewProject(proj domain.Project, force bool) (document.Snapshot, error) {
	if c.needsDirtyGuard(force) {
		cp := proj
		c.mu.Lock()
		c.pendingTransition = &TransitionAction{Kind: "new_project", Project: &cp, Description: "New chapter"}
		c.mu.Unlock()
		return document.Snapshot{}, ErrNeedsConfirmation
	}
	snap, err := c.Engine.Open(proj)
	if err != nil {
		return document.Snapshot{}, err
	}
	c.mu.Lock()
	c.activePath = ""
	c.docKind = DocNewUnsaved
	oldRun := c.resetSessionTransientLocked()
	cb := c.onStateReset
	c.mu.Unlock()
	c.stopRunIfAny(oldRun, "project_switched")
	if cb != nil {
		cb()
	}
	return snap, nil
}

// CloseDocument returns to the clean Home screen after guarding unsaved edits (P0-A1).
func (c *Controller) CloseDocument(force bool) (document.Snapshot, error) {
	if c.needsDirtyGuard(force) {
		c.mu.Lock()
		c.pendingTransition = &TransitionAction{Kind: "close", Description: "Close chapter"}
		c.mu.Unlock()
		return document.Snapshot{}, ErrNeedsConfirmation
	}
	snap, err := c.Engine.Open(*document.NewEmptyProject())
	if err != nil {
		return document.Snapshot{}, err
	}
	c.mu.Lock()
	c.activePath = ""
	c.docKind = DocNone
	oldRun := c.resetSessionTransientLocked()
	cb := c.onStateReset
	c.mu.Unlock()
	c.stopRunIfAny(oldRun, "document_closed")
	if cb != nil {
		cb()
	}
	return snap, nil
}

// CancelTransition aborts a pending Save/Discard/Cancel prompt, preserving active document & edits completely.
func (c *Controller) CancelTransition() {
	c.mu.Lock()
	c.pendingTransition = nil
	c.mu.Unlock()
}

// ResolveTransition executes a pending transition after the user chooses "discard" or "save" (with optional saveDest).
func (c *Controller) ResolveTransition(saveFirst bool, saveDest string) (document.Snapshot, error) {
	c.mu.RLock()
	pt := c.pendingTransition
	c.mu.RUnlock()
	if pt == nil {
		return c.Engine.Snapshot(), nil
	}
	if saveFirst {
		if _, err := c.SaveProject(saveDest); err != nil {
			// Save failed: DO NOT clear active document or transition state!
			return document.Snapshot{}, err
		}
	}
	switch pt.Kind {
	case "open_file":
		return c.OpenFile(pt.Path, true)
	case "open_sample":
		if pt.Project == nil {
			return document.Snapshot{}, domain.ErrInvalidProject
		}
		return c.OpenSample(*pt.Project, true)
	case "new_project":
		if pt.Project == nil {
			return document.Snapshot{}, domain.ErrInvalidProject
		}
		return c.OpenNewProject(*pt.Project, true)
	case "close":
		return c.CloseDocument(true)
	default:
		c.CancelTransition()
		return c.Engine.Snapshot(), nil
	}
}

// SaveProject atomically writes the active document and marks it saved ONLY if {ProjectID, Generation, Revision} still match (P0-A1).
// Refuses implicit save without an explicit destination when docKind is DocSamplePractice or DocNewUnsaved.
func (c *Controller) SaveProject(dest string) (storage.WriteResult, error) {
	snap := c.Engine.Snapshot()
	c.mu.RLock()
	curPath := c.activePath
	kind := c.docKind
	c.mu.RUnlock()

	if dest == "" {
		if kind == DocSamplePractice || kind == DocNewUnsaved || curPath == "" {
			return storage.WriteResult{}, ErrSaveDestinationRequired
		}
		dest = curPath
	}

	sourcePath := ""
	if curPath != "" && dest == curPath {
		sourcePath = curPath
	}
	res, err := storage.WriteProjectAtomic(dest, *snap.Project, sourcePath, true)
	if err != nil {
		return storage.WriteResult{}, err
	}

	// Verify generation still matches before updating activePath / marking saved!
	if !c.Engine.MarkSaved(snap.State.ProjectID, snap.State.Generation, snap.State.Revision) {
		return res, domain.ErrStaleRevision
	}

	c.mu.Lock()
	c.activePath = dest
	c.docKind = DocFile
	c.recordRecentLocked(dest)
	c.mu.Unlock()

	if c.Catalog != nil && domain.IsUUID(snap.State.ProjectID) {
		_ = c.Catalog.Committed(snap.State.ProjectID, filepath.Base(dest), dest, false)
	}
	return res, nil
}

// SaveRecoverySnapshot writes a separate verified recovery snapshot without clearing Dirty (D02).
func (c *Controller) SaveRecoverySnapshot() (string, error) {
	snap := c.Engine.Snapshot()
	if snap.Project == nil || len(snap.Project.Pages) == 0 {
		return "", ErrNoActivePage
	}
	pid := snap.State.ProjectID
	if !domain.IsUUID(pid) {
		return "", domain.ErrInvalidProject
	}
	c.Engine.MarkRecovery(pid, snap.State.Generation, snap.State.Revision, "running")
	snapID, targetPath, err := c.Catalog.Prepare(pid, false)
	if err != nil {
		c.Engine.MarkRecovery(pid, snap.State.Generation, snap.State.Revision, "failed")
		return "", err
	}
	if _, err := storage.WriteProjectAtomic(targetPath, *snap.Project, "", false); err != nil {
		c.Engine.MarkRecovery(pid, snap.State.Generation, snap.State.Revision, "failed")
		return "", err
	}
	// Verify recovery file reads cleanly before reporting verified!
	if _, err := storage.ReadIdentity(targetPath); err != nil {
		c.Engine.MarkRecovery(pid, snap.State.Generation, snap.State.Revision, "failed")
		return "", err
	}
	title := "Unsaved chapter"
	if p := c.ActivePath(); p != "" {
		title = filepath.Base(p)
	} else if c.DocKind() == DocSamplePractice {
		title = "Offline sample (practice)"
	}
	_ = c.Catalog.Committed(pid, title, c.ActivePath(), false)
	c.Engine.MarkRecovery(pid, snap.State.Generation, snap.State.Revision, "verified")
	return snapID, nil
}

var ErrExportSourceCollision = errors.New("EXPORT_SOURCE_COLLISION")

// The same file may be reachable through a different hard link or path alias.
func (c *Controller) checkExportDestination(dest string) error {
	if src := c.ActivePath(); src != "" {
		source, srcErr := os.Stat(src)
		target, destErr := os.Stat(dest)
		if filepath.Clean(src) == filepath.Clean(dest) || (srcErr == nil && destErr == nil && os.SameFile(source, target)) {
			return ErrExportSourceCollision
		}
	}
	return nil
}

// ExportPagePNG composites the page through the shared scene renderer and writes a verified PNG (P0-A2, D07).
func (c *Controller) ExportPagePNG(pageIdx int, dest string, strict bool) (int, int, error) {
	snap := c.Engine.Snapshot()
	if snap.Project == nil || pageIdx < 0 || pageIdx >= len(snap.Project.Pages) {
		return 0, 0, ErrNoActivePage
	}
	pg := snap.Project.Pages[pageIdx]
	if dest == "" {
		base := strings.TrimSuffix(filepath.Base(pg.Name), filepath.Ext(pg.Name))
		if base == "" {
			base = fmt.Sprintf("page-%02d", pageIdx+1)
		}
		dest = filepath.Join(c.UserDataDir, "exports", base+".png")
	}
	if err := c.checkExportDestination(dest); err != nil {
		return 0, 0, err
	}
	pngBytes, err := render.CompositePagePNG(&pg, render.RenderOptions{StrictUnsupported: strict})
	if err != nil {
		return 0, 0, err
	}
	return storage.WriteVerifiedPNG(dest, pngBytes)
}

// ExportChapterZIP composites every page in the chapter and writes a verified deterministic ZIP (P0-A2, D07).
func (c *Controller) ExportChapterZIP(ctx context.Context, dest string, profile string, strict bool, onProgress func(done, total int)) (int, error) {
	snap := c.Engine.Snapshot()
	if snap.Project == nil || len(snap.Project.Pages) == 0 {
		return 0, ErrNoActivePage
	}
	if profile == "" {
		profile = domain.DefaultExportProfileID
	}
	if dest == "" {
		dest = filepath.Join(c.UserDataDir, "exports", "nixio-chapter.zip")
	}
	total := len(snap.Project.Pages)
	pad := 2
	if total >= 100 {
		pad = 3
	}
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	if profile != domain.DefaultExportProfileID {
		return 0, errors.New("UNSUPPORTED_ZIP_PROFILE")
	}
	if err := c.checkExportDestination(dest); err != nil {
		return 0, err
	}
	names := make([]string, total)
	for i := range names {
		names[i] = fmt.Sprintf("page-%0*d.png", pad, i+1)
	}
	err := storage.WriteZipStream(ctx, dest, names, profile, true, func(i int, w io.Writer) error {
		pg := &snap.Project.Pages[i]
		cfg, _, err := image.DecodeConfig(bytes.NewReader(pg.ImageBytes))
		if err != nil {
			return fmt.Errorf("page %d: %w", i+1, err)
		}
		if cfg.Width <= 0 || cfg.Height <= 0 || cfg.Width > 16384 || cfg.Height > 16384 || cfg.Width > 25_000_000/cfg.Height {
			return storage.ErrZipLimitExceeded
		}
		img, err := render.RenderPageImage(pg, render.RenderOptions{StrictUnsupported: strict})
		if err != nil {
			return fmt.Errorf("page %d (%s): %w", i+1, pg.Name, err)
		}
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := png.Encode(w, img); err != nil {
			return err
		}
		if onProgress != nil {
			onProgress(i+1, total)
		}
		return ctx.Err()
	})
	if err != nil {
		return 0, err
	}
	return total, nil
}

func sha256Hex(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}
