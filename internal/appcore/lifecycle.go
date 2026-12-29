package appcore

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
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
	"github.com/wiothemilo-lang/Nixio/internal/storage"
)

var (
	ErrNeedsConfirmation       = errors.New("ERR_NEEDS_UNSAVED_CONFIRMATION")
	ErrSaveDestinationRequired = errors.New("ERR_SAVE_DESTINATION_REQUIRED")
	ErrWorkerUnavailable       = errors.New("ERR_NATIVE_WORKER_UNAVAILABLE")
	ErrNoRedrawPreview         = errors.New("ERR_NO_REDRAW_PREVIEW")
	ErrRecoveryUnavailable     = errors.New("ERR_RECOVERY_UNAVAILABLE")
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
	Kind         string // "open_file", "open_sample", "new_project", "import_pages", "recover", "close", "quit"
	Path         string
	Project      *domain.Project
	SnapshotID   string
	ProjectID    string
	Description  string
	base         document.SaveState
	staged       *stagedImport
	readVerified func(context.Context) (domain.Project, error)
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
	transitionMu        sync.Mutex // serializes path changes and manual file writes
	transitionCancel    context.CancelFunc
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
	checkpointMu        sync.Mutex // serializes recovery actions, never held by a run callback
	checkpointFailed    bool
	catalogFailed       bool
	closed              bool
	shutdownDone        chan struct{}
}

type Options struct {
	DisableAI     bool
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
	c := &Controller{
		Engine:        document.NewEngine(),
		Catalog:       storage.NewRecoveryCatalog(opts.UserDataDir),
		Worker:        imagebridge.NewWorkerClient(opts.WorkerPath, imagebridge.WorkerOptions{Isolated: true}),
		UserDataDir:   opts.UserDataDir,
		docKind:       DocNone,
		pinnedPaths:   make(map[string]bool),
		viewByProject: make(map[string]ViewState),
		onStateReset:  opts.OnReset,
		onJobUpdate:   opts.OnJobUpdate,
		onAgentUpdate: opts.OnAgentUpdate,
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
	if !opts.DisableAI {
		c.restoreProviderSettings()
		c.initializeAgentRuntime(opts.Vault)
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
	// A status read cannot mutate the staged chapter or retain import handles.
	cp.Project = document.CloneProjectEditable(cp.Project)
	cp.staged = nil
	if cp.readVerified != nil {
		cp.Path = ""
		cp.readVerified = nil
	}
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
	if len(c.ocrInbox) == 0 || !c.ocrWork.matches(c.Engine.ProbePage(c.ocrWork.index)) {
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
	if c.redrawPreview == nil || !c.redrawWork.matches(c.Engine.ProbePage(c.redrawWork.index)) {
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
		done := c.shutdownDone
		c.mu.Unlock()
		if done != nil {
			<-done
		}
		return
	}
	c.closed = true
	if c.transitionCancel != nil {
		c.transitionCancel()
	}
	c.shutdownDone = make(chan struct{})
	defer close(c.shutdownDone)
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
	c.mu.Lock()
	c.resetSessionTransientLocked()
	c.mu.Unlock()
}

func (c *Controller) resetSessionTransientLocked() string {
	oldRun := c.activeRunID
	c.activeRunID = ""
	c.lastRunAnswer = ""
	c.lastRunError = ""
	c.pendingReview = nil
	if c.Reviews != nil {
		for _, b := range c.Reviews.Reset() {
			// Release only the in-process draft. The verified journal remains
			// available for explicit recovery when the chapter is reopened.
			if c.Supervisor != nil && b.RunID != "" && b.RunID != "demo" {
				c.Supervisor.ResolveReview(b.RunID, b.ProjectID, b.Generation, orchestrator.ReviewStale)
			}
		}
	}
	c.ocrWork.invalidate()
	c.ocrInbox = nil
	c.redrawWork.invalidate()
	c.redrawPreview = nil
	c.pendingTransition = nil
	c.catalogFailed = false
	return oldRun
}

func (c *Controller) stopRunIfAny(runID, reason string) {
	if runID != "" && c.Supervisor != nil {
		_ = c.Supervisor.CancelRun(runID, reason)
	}
}

// OpenFile transitions safely to a .khungthoai file on disk (P0-A1).
// Validates the file BEFORE mutating current document; prompts if current document is dirty.
func (c *Controller) OpenFile(path string, force bool) (document.Snapshot, error) {
	return c.transition(context.Background(), &TransitionAction{base: c.DocumentState(), Kind: "open_file", Path: path, Description: filepath.Base(path)}, force, false)
}

// OpenSample transitions safely to an offline practice sample (P0-A1).
// ALWAYS clears activePath and sets docKind=DocSamplePractice so Save can NEVER overwrite previous project A!
func (c *Controller) OpenSample(sample domain.Project, force bool) (document.Snapshot, error) {
	return c.transition(context.Background(), &TransitionAction{base: c.DocumentState(), Kind: "open_sample", Project: &sample, Description: "Offline sample"}, force, false)
}

// OpenNewProject transitions safely to a newly created chapter project (unsaved until explicit SaveAs).
func (c *Controller) OpenNewProject(proj domain.Project, force bool) (document.Snapshot, error) {
	return c.transition(context.Background(), &TransitionAction{base: c.DocumentState(), Kind: "new_project", Project: &proj, Description: "New chapter"}, force, false)
}

// CloseDocument returns to the clean Home screen after guarding unsaved edits (P0-A1).
func (c *Controller) CloseDocument(force bool) (document.Snapshot, error) {
	return c.transition(context.Background(), &TransitionAction{base: c.DocumentState(), Kind: "close", Description: "Close chapter"}, force, false)
}

// CancelTransition aborts a pending Save/Discard/Cancel prompt, preserving active document & edits completely.
func (c *Controller) CancelTransition() {
	c.mu.Lock()
	if c.transitionCancel != nil {
		c.transitionCancel()
	}
	c.pendingTransition = nil
	c.mu.Unlock()
}

// ResolveTransition executes a pending transition after the user chooses "discard" or "save" (with optional saveDest).
func (c *Controller) ResolveTransition(saveFirst bool, saveDest string) (document.Snapshot, error) {
	return c.ResolveTransitionContext(context.Background(), saveFirst, saveDest)
}

func (c *Controller) ResolveTransitionContext(ctx context.Context, saveFirst bool, saveDest string) (document.Snapshot, error) {
	c.mu.RLock()
	pt := c.pendingTransition
	c.mu.RUnlock()
	if pt == nil {
		return c.Engine.Snapshot(), nil
	}
	if err := ctx.Err(); err != nil {
		return document.Snapshot{}, err
	}
	if saveFirst {
		if _, err := c.saveProjectAt(saveDest, pt.base); err != nil {
			return document.Snapshot{}, err
		}
	}
	return c.transition(ctx, pt, true, true)
}

// SaveProject atomically writes the active document and marks it saved ONLY if {ProjectID, Generation, Revision} still match (P0-A1).
// Refuses implicit save without an explicit destination when docKind is DocSamplePractice or DocNewUnsaved.
func (c *Controller) SaveProject(dest string) (storage.WriteResult, error) {
	return c.saveProjectAt(dest, c.DocumentState())
}

func (c *Controller) saveProjectAt(dest string, base document.SaveState) (storage.WriteResult, error) {
	if !c.transitionMu.TryLock() {
		return storage.WriteResult{}, domain.ErrStaleRevision
	}
	defer c.transitionMu.Unlock()
	snap := c.Engine.Snapshot()
	if !base.SameRevision(snap.State) {
		return storage.WriteResult{}, domain.ErrStaleRevision
	}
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

	// The file commit succeeded independently of secondary catalog maintenance.
	// A warning must not encourage a retry that overwrites the previous backup.
	if domain.IsUUID(snap.State.ProjectID) {
		c.recordCatalogResult(c.Catalog == nil || c.Catalog.Committed(snap.State.ProjectID, filepath.Base(dest), dest, false) != nil)
	}
	return res, nil
}

func (c *Controller) recordCatalogResult(failed bool) {
	c.mu.Lock()
	c.catalogFailed = failed
	c.mu.Unlock()
}

func (c *Controller) CatalogWarning() bool {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.catalogFailed
}

// SaveRecoverySnapshot writes a separate verified recovery snapshot without clearing Dirty (D02).
func (c *Controller) SaveRecoverySnapshot() (string, error) {
	return c.SaveRecoveryAt(context.Background(), c.DocumentState())
}

// SaveRecoveryAt binds a queued save to the chapter that was on screen when
// it was requested. A successful snapshot cannot advance the save boundary.
func (c *Controller) SaveRecoveryAt(ctx context.Context, base document.SaveState) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	if !c.transitionMu.TryLock() {
		return "", domain.ErrStaleRevision
	}
	defer c.transitionMu.Unlock()
	c.mu.RLock()
	closed, source, kind := c.closed, c.activePath, c.docKind
	c.mu.RUnlock()
	if closed || c.Catalog == nil {
		return "", ErrRecoveryUnavailable
	}
	snap := c.Engine.Snapshot()
	if !snap.State.SameRevision(base) {
		return "", domain.ErrStaleRevision
	}
	if snap.Project == nil || len(snap.Project.Pages) == 0 {
		return "", ErrNoActivePage
	}
	pid := snap.State.ProjectID
	if !domain.IsUUID(pid) {
		return "", domain.ErrInvalidProject
	}
	mark := func(status string) bool {
		return c.Engine.MarkRecovery(pid, snap.State.Generation, snap.State.Revision, status)
	}
	if !mark("running") {
		return "", domain.ErrStaleRevision
	}
	title := "Unsaved chapter"
	if source != "" {
		title = filepath.Base(source)
	} else if kind == DocSamplePractice {
		title = "Offline sample (practice)"
	}
	snapID, err := c.Catalog.SaveSnapshot(ctx, *snap.Project, title, source)
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		mark(snap.State.RecoveryStatus)
		return "", ctx.Err()
	}
	c.recordCatalogResult(err != nil)
	if err != nil {
		mark("failed")
		return "", recoveryError(err)
	}
	if !mark("verified") {
		return "", domain.ErrStaleRevision
	}
	return snapID, nil
}

func sha256Hex(b []byte) string {
	s := sha256.Sum256(b)
	return hex.EncodeToString(s[:])
}
