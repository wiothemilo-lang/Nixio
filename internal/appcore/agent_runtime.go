package appcore

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/wiothemilo-lang/Nixio/internal/agent"
	"github.com/wiothemilo-lang/Nixio/internal/agent/orchestrator"
	"github.com/wiothemilo-lang/Nixio/internal/agent/policy"
	"github.com/wiothemilo-lang/Nixio/internal/agent/review"
	"github.com/wiothemilo-lang/Nixio/internal/agent/session"
	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/provider"
)

var ErrAIDisabled = errors.New("ERR_AI_DISABLED")

// initializeAgentRuntime owns optional AI composition. The manual editor can
// open, save and export chapters without creating runtime or journal services.
func (c *Controller) initializeAgentRuntime(vault provider.SecretVault) {
	if vault == nil {
		vault = provider.NewMemoryVault(true)
	}
	c.Vault = vault
	c.Registry = agent.NewRegistry()
	c.Transport = provider.NewTransport(vault)
	c.Ledger = provider.NewTokenLedger(0, 0)
	c.Journal = session.NewJournalStore(c.UserDataDir)
	c.recoverableRuns, _ = c.Journal.RecoverInterruptedRuns()
	c.Reviews = review.NewReviewQueue()
	c.Supervisor = orchestrator.NewSupervisor(orchestrator.SupervisorOptions{
		Transport: c.Transport, Registry: c.Registry, Journal: c.Journal, GlobalConcurrent: 4,
	})
	orchestrator.RegisterOrchestrationTools(c.Registry, c.Supervisor)
}

// AsyncRunSummary holds the last completed/active async run text output for UI rendering without racing.
type AsyncRunSummary struct {
	RunID      string
	LastAnswer string
	LastError  string
}

func (c *Controller) stageReviewIfFresh(projID string, gen, rev int64, runID, title string, ps review.PatchSet, legacyDiff []agent.ReviewChange) bool {
	cur := c.Engine.Snapshot().State
	if cur.ProjectID != projID || cur.Generation != gen {
		return false
	}
	if len(ps.Ops) > 0 || len(ps.Conflicts) > 0 {
		if ps.ProjectID == "" {
			ps.ProjectID = projID
		}
		if ps.BaseRevision == 0 {
			ps.BaseRevision = rev
		}
		c.Reviews.Enqueue(review.ReviewBatch{
			RunID:             runID,
			Title:             title,
			ProjectID:         projID,
			ProjectGeneration: gen,
			BaseRevision:      rev,
			PatchSet:          ps,
		})
	}
	if len(legacyDiff) > 0 {
		c.mu.Lock()
		// H10: Append rather than silently overwrite prior pending review items.
		c.pendingReview = append(c.pendingReview, legacyDiff...)
		c.mu.Unlock()
	}
	return true
}

func (c *Controller) buildRunPolicy(cfg AIConfig, snap document.Snapshot, allowSpawn bool) policy.EffectivePolicy {
	p := policy.FromMode(policy.Mode(cfg.Permission), false, cfg.Permission == agent.ModeApproved)
	if allowSpawn {
		p.MaxDepth = 1
	} else {
		p.MaxDepth = 0
	}
	return p
}

func (c *Controller) buildRunBudget(cfg AIConfig) orchestrator.RunBudget {
	b := orchestrator.DefaultRunBudget()
	if cfg.MaxAgents > 0 && cfg.MaxAgents <= 12 {
		b.MaxAgents = cfg.MaxAgents
	}
	if cfg.MaxConcurrent > 0 && cfg.MaxConcurrent <= 4 {
		b.MaxConcurrent = cfg.MaxConcurrent
	}
	if b.MaxConcurrent > b.MaxAgents {
		b.MaxConcurrent = b.MaxAgents
	}
	return b
}

func (c *Controller) configHash(cfg AIConfig) string {
	s := fmt.Sprintf("%s|%s|%s|%s|%v|%s", cfg.Provider, cfg.Model, cfg.Effort, cfg.Permission, cfg.CrewMode, cfg.CrewPreset)
	sum := sha256.Sum256([]byte(s))
	return hex.EncodeToString(sum[:8])
}

// SendAIMessageAsync starts a single-agent or opt-in Multi-Agent Crew run asynchronously via Supervisor (H07/M01).
// Returns immediately with a RunID so the Gio UI thread NEVER freezes during provider latency.
func (c *Controller) SendAIMessageAsync(ctx context.Context, prompt, selectedBoxID string) (string, error) {
	if c.Supervisor == nil {
		return "", ErrAIDisabled
	}
	q := strings.TrimSpace(prompt)
	if q == "" {
		return "", errors.New("BAD_ARGS: empty prompt")
	}
	cfg := c.AIConfig()
	snap := c.Engine.Snapshot()

	if cfg.DemoMode {
		res, err := c.SendAIMessage(ctx, q, selectedBoxID)
		if err != nil {
			c.mu.Lock()
			c.lastRunError = err.Error()
			c.mu.Unlock()
			return "", err
		}
		c.mu.Lock()
		c.lastRunAnswer = res.Answer
		c.lastRunError = ""
		c.mu.Unlock()
		c.notifyAgentEvent(orchestrator.RunEvent{
			Timestamp: time.Now().UTC(),
			RunID:     "demo",
			Kind:      "review_ready",
			State:     string(orchestrator.RunAwaitingReview),
			Summary:   res.Answer,
		})
		return "demo", nil
	}

	// H07: Explicit nil/empty project guard — never dereference snap.Project.Settings when no chapter is open.
	if snap.Project == nil || len(snap.Project.Pages) == 0 {
		return "", agent.ErrProjectRequired
	}

	// Prevent duplicate concurrent active run from rapid double-submit on the same controller.
	if curRun, ok := c.ActiveRunSnapshot(); ok && !curRun.State.IsTerminal() {
		return "", errors.New("INVALID_TRANSITION: an AI run is already active; stop it before starting a new run")
	}

	var tasks []orchestrator.TaskSpec
	title := "AI Assistant"
	if cfg.CrewMode {
		preset := cfg.CrewPreset
		if preset == "" {
			preset = orchestrator.PresetTranslate
		}
		title = fmt.Sprintf("Multi-Agent Crew (%s)", preset)
		tasks = orchestrator.BuildChapterCrewTasks(snap.Project, preset, nil, snap.Project.Settings["translation-glossary"], c.configHash(cfg))
		// Append the user's explicit instruction to every non-local task objective so user intent steers the crew.
		for i := range tasks {
			if !tasks[i].LocalOnly {
				tasks[i].Objective = tasks[i].Objective + " User instruction: " + q
			}
		}
	} else {
		var pageIDs []string
		if snap.Project.CurrentPage >= 0 && snap.Project.CurrentPage < len(snap.Project.Pages) {
			pageIDs = []string{document.PageKey(snap.Project.Pages[snap.Project.CurrentPage])}
		}
		obj := q
		if selectedBoxID != "" {
			obj = fmt.Sprintf("Focus box %s when relevant. %s", selectedBoxID, q)
		}
		tasks = []orchestrator.TaskSpec{{
			TaskID:    "main-turn",
			Title:     "Assistant Turn",
			Role:      agent.RoleCoordinator,
			Objective: obj,
			PageIDs:   pageIDs,
			Priority:  10,
		}}
	}
	return c.beginSupervisedRun(ctx, snap, cfg, title, tasks)
}

// StartCrewAsync launches an explicit C01 Chapter Crew preset asynchronously over the selected page IDs (or full chapter).
func (c *Controller) StartCrewAsync(ctx context.Context, preset orchestrator.CrewPreset, pageIDs []string) (string, error) {
	if c.Supervisor == nil {
		return "", ErrAIDisabled
	}
	snap := c.Engine.Snapshot()
	if snap.Project == nil || len(snap.Project.Pages) == 0 {
		return "", agent.ErrProjectRequired
	}
	if curRun, ok := c.ActiveRunSnapshot(); ok && !curRun.State.IsTerminal() {
		return "", errors.New("INVALID_TRANSITION: an AI run is already active")
	}
	cfg := c.AIConfig()
	cfg.CrewMode = true
	if preset == "" {
		preset = orchestrator.PresetTranslate
	}
	cfg.CrewPreset = preset
	tasks := orchestrator.BuildChapterCrewTasks(snap.Project, preset, pageIDs, snap.Project.Settings["translation-glossary"], c.configHash(cfg))
	if len(tasks) == 0 {
		return "", agent.ErrProjectRequired
	}
	return c.beginSupervisedRun(ctx, snap, cfg, fmt.Sprintf("Chapter Crew (%s)", preset), tasks)
}

// StartTranslationDuelAsync launches C02 side-by-side Translation Duel on a single page so differing variants
// surface cleanly in a Review ConflictGroup without silently picking a winner.
func (c *Controller) StartTranslationDuelAsync(ctx context.Context, pageIdx int, provA provider.ProviderID, modelA string, provB provider.ProviderID, modelB string) (string, error) {
	if c.Supervisor == nil {
		return "", ErrAIDisabled
	}
	snap := c.Engine.Snapshot()
	if snap.Project == nil || pageIdx < 0 || pageIdx >= len(snap.Project.Pages) {
		return "", ErrNoActivePage
	}
	if curRun, ok := c.ActiveRunSnapshot(); ok && !curRun.State.IsTerminal() {
		return "", errors.New("INVALID_TRANSITION: an AI run is already active")
	}
	pg := snap.Project.Pages[pageIdx]
	cfg := c.AIConfig()
	cfg.CrewMode = true
	tasks := orchestrator.BuildTranslationDuelTasks(document.PageKey(pg), pg.Name, provA, modelA, provB, modelB)
	return c.beginSupervisedRun(ctx, snap, cfg, "Translation Duel ("+pg.Name+")", tasks)
}

func (c *Controller) beginSupervisedRun(ctx context.Context, snap document.Snapshot, cfg AIConfig, title string, tasks []orchestrator.TaskSpec) (string, error) {
	startProjID := snap.State.ProjectID
	startGen := snap.State.Generation
	startRev := snap.State.Revision

	runCfg := orchestrator.RunConfig{
		Title:             title,
		ProjectID:         startProjID,
		ProjectGeneration: startGen,
		BaseRevision:      startRev,
		Provider:          cfg.Provider,
		Model:             cfg.Model,
		Endpoint:          cfg.Endpoint,
		Effort:            cfg.Effort,
		Policy:            c.buildRunPolicy(cfg, snap, cfg.CrewMode),
		Budget:            c.buildRunBudget(cfg),
		SourceLang:        snap.Project.Settings["source-language"],
		TargetLang:        snap.Project.Settings["target-language"],
		Direction:         snap.Project.Settings["direction"],
		Glossary:          snap.Project.Settings["translation-glossary"],
		IsStale: func() bool {
			cur := c.Engine.Snapshot().State
			return cur.ProjectID != startProjID || cur.Generation != startGen
		},
		OnEvent: func(ev orchestrator.RunEvent) {
			c.notifyAgentEvent(ev)
		},
	}

	runID, err := c.Supervisor.BeginRun(ctx, snap.Project, runCfg, tasks)
	if err != nil {
		return "", err
	}
	c.mu.Lock()
	c.activeRunID = runID
	c.lastRunAnswer = ""
	c.lastRunError = ""
	c.mu.Unlock()

	// Watch completion asynchronously (tracked by runWatchWG so Shutdown waits cleanly with 0 goroutine leak).
	c.runWatchWG.Add(1)
	go func() {
		defer c.runWatchWG.Done()
		finalSnap, werr := c.Supervisor.WaitRun(context.Background(), runID)
		if werr != nil {
			return
		}
		// H02: Verify project identity and generation STILL match before publishing answer or staging review batch!
		cur := c.Engine.Snapshot().State
		if cur.ProjectID != startProjID || cur.Generation != startGen {
			return
		}
		if len(finalSnap.AggregatedPatch.Ops) > 0 || len(finalSnap.AggregatedPatch.Conflicts) > 0 {
			c.stageReviewIfFresh(startProjID, startGen, startRev, runID, finalSnap.Title, finalSnap.AggregatedPatch, nil)
		}
		var ansParts []string
		var errParts []string
		for _, tr := range finalSnap.TaskResults {
			if tr.Answer != "" {
				ansParts = append(ansParts, tr.Answer)
			}
			if tr.ErrorMessage != "" {
				errParts = append(errParts, fmt.Sprintf("%s: %s", tr.TaskID, tr.ErrorMessage))
			}
		}
		if len(ansParts) == 0 && finalSnap.Summary != "" {
			ansParts = append(ansParts, finalSnap.Summary)
		}
		c.mu.Lock()
		if c.activeRunID == runID {
			c.lastRunAnswer = strings.Join(ansParts, "\n")
			if len(errParts) > 0 {
				c.lastRunError = strings.Join(errParts, "; ")
			} else if finalSnap.State == orchestrator.RunFailed || finalSnap.State == orchestrator.RunCapped {
				c.lastRunError = finalSnap.StopReason
			}
		}
		c.mu.Unlock()
		c.notifyAgentEvent(orchestrator.RunEvent{
			Timestamp: time.Now().UTC(),
			RunID:     runID,
			Kind:      "run_finished",
			State:     string(finalSnap.State),
			Summary:   finalSnap.Summary,
		})
	}()

	return runID, nil
}

func (c *Controller) notifyAgentEvent(ev orchestrator.RunEvent) {
	c.mu.RLock()
	cb := c.onAgentUpdate
	c.mu.RUnlock()
	if cb != nil {
		cb(ev)
	}
}

// ActiveRunID returns the currently tracked AI run ID (if any).
func (c *Controller) ActiveRunID() string {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return c.activeRunID
}

// ActiveRunSummary returns the latest non-stale summary/error of the active run.
func (c *Controller) ActiveRunSummary() AsyncRunSummary {
	c.mu.RLock()
	defer c.mu.RUnlock()
	return AsyncRunSummary{
		RunID:      c.activeRunID,
		LastAnswer: c.lastRunAnswer,
		LastError:  c.lastRunError,
	}
}

// ActiveRunSnapshot returns an immutable snapshot of the active supervised run, if any.
func (c *Controller) ActiveRunSnapshot() (orchestrator.RunSnapshot, bool) {
	id := c.ActiveRunID()
	if id == "" || c.Supervisor == nil {
		return orchestrator.RunSnapshot{}, false
	}
	return c.Supervisor.Snapshot(id)
}

// StopActiveRun immediately cancels the active supervised run and all its child agents/provider calls.
func (c *Controller) StopActiveRun() error {
	id := c.ActiveRunID()
	if id == "" || c.Supervisor == nil {
		return nil
	}
	return c.Supervisor.StopRun(id, "user_stopped")
}

// PauseActiveRun pauses scheduling of further tasks in the active run.
func (c *Controller) PauseActiveRun() error {
	id := c.ActiveRunID()
	if id == "" || c.Supervisor == nil {
		return nil
	}
	return c.Supervisor.PauseRun(id)
}

// ResumeActiveRun resumes a paused run.
func (c *Controller) ResumeActiveRun() error {
	id := c.ActiveRunID()
	if id == "" || c.Supervisor == nil {
		return nil
	}
	return c.Supervisor.ResumeRun(id)
}

// SteerActiveRun injects a non-destructive steering note into the active run.
func (c *Controller) SteerActiveRun(note string) error {
	id := c.ActiveRunID()
	if id == "" || c.Supervisor == nil {
		return nil
	}
	_, err := c.Supervisor.SteerRun(id, "coordinator", note)
	return err
}

// SubmitApproval records an explicit user-only decision (Allow Once / Deny) for a waiting ApprovalPrompt (M08/M17).
func (c *Controller) SubmitApproval(runID, approvalID string, allow bool) error {
	if c.Supervisor == nil {
		return errors.New("INVALID_TRANSITION")
	}
	if runID == "" {
		runID = c.ActiveRunID()
	}
	return c.Supervisor.SubmitApprovalDecision(runID, approvalID, allow, "user")
}

// ---- H10 Versioned Review Queue APIs ----

func (c *Controller) PendingReviewBatches() []review.ReviewBatch {
	if c.Reviews == nil {
		return nil
	}
	return c.Reviews.Pending()
}

func (c *Controller) ToggleReviewOp(batchID, opID string) bool {
	if c.Reviews == nil {
		return false
	}
	return c.Reviews.ToggleOp(batchID, opID)
}

func (c *Controller) SetReviewScopeAccepted(batchID, pageID string, accepted bool) int {
	if c.Reviews == nil {
		return 0
	}
	return c.Reviews.SetAllAccepted(batchID, pageID, accepted)
}

func (c *Controller) SelectReviewConflict(batchID, groupID string, altIdx int) bool {
	if c.Reviews == nil {
		return false
	}
	return c.Reviews.SelectConflict(batchID, groupID, altIdx)
}

// ApplyReviewBatch commits accepted operations in a queued ReviewBatch as ONE atomic Undo step
// with ProjectID + Generation fencing, locked-layer checks, and manual-edit conflict preservation (H01/H10/M07).
func (c *Controller) ApplyReviewBatch(batchID string) (review.ApplyResult, error) {
	if c.Reviews == nil {
		return review.ApplyResult{}, errors.New("INVALID_REVIEW_BATCH")
	}
	var batch *review.ReviewBatch
	if batchID == "" {
		batch = c.Reviews.Latest()
	} else {
		batch = c.Reviews.Get(batchID)
	}
	if batch == nil {
		return review.ApplyResult{}, document.ErrNoOp
	}
	snap := c.Engine.Snapshot()
	res, err := review.ApplyBatch(c.Engine, batch, snap.State.ProjectID, snap.State.Generation)
	if err != nil {
		return res, err
	}
	c.Reviews.Discard(batch.BatchID)
	if len(c.Reviews.Pending()) == 0 {
		c.ClearPendingReview()
	}
	return res, nil
}

func (c *Controller) DiscardReviewBatch(batchID string) {
	if c.Reviews != nil {
		c.Reviews.Discard(batchID)
	}
	if batchID == "" || (c.Reviews != nil && len(c.Reviews.Pending()) == 0) {
		c.ClearPendingReview()
	}
}

// ---- C12 AI Session Recovery, C11 Cost Forecast, C05/C06 Local Deterministic QA ----

// RecoverableRuns returns cached interrupted/saved checkpoints for the active project (zero disk I/O on UI frames).
func (c *Controller) RecoverableRuns() []session.RunCheckpoint {
	snap := c.Engine.Snapshot()
	pid := ""
	if snap.Project != nil {
		pid = snap.State.ProjectID
	}
	c.mu.RLock()
	defer c.mu.RUnlock()
	if len(c.recoverableRuns) == 0 {
		return nil
	}
	var out []session.RunCheckpoint
	for _, cp := range c.recoverableRuns {
		if pid == "" || cp.ProjectID == pid {
			out = append(out, cp)
		}
	}
	return out
}

// RefreshRecoverableRuns reloads persisted checkpoints from disk (call off the UI hot path).
func (c *Controller) RefreshRecoverableRuns() {
	if c.Journal == nil {
		return
	}
	list, err := c.Journal.ListProjectRuns("")
	if err != nil {
		return
	}
	c.mu.Lock()
	c.recoverableRuns = list
	c.mu.Unlock()
}

// RestoreCheckpointToReview loads a verified checkpoint's pending patch set into the active project's ReviewQueue (C12).
// Rejects foreign projects cleanly.
func (c *Controller) RestoreCheckpointToReview(runID string) (*review.ReviewBatch, error) {
	if c.Journal == nil || c.Reviews == nil {
		return nil, session.ErrCheckpointNotFound
	}
	cp, err := c.Journal.LoadCheckpoint(runID)
	if err != nil {
		return nil, err
	}
	snap := c.Engine.Snapshot()
	if snap.Project == nil {
		return nil, agent.ErrProjectRequired
	}
	if cp.ProjectID != "" && cp.ProjectID != snap.State.ProjectID {
		return nil, review.ErrForeignProject
	}
	if cp.PendingPatchSet == nil || (len(cp.PendingPatchSet.Ops) == 0 && len(cp.PendingPatchSet.Conflicts) == 0) {
		return nil, document.ErrNoOp
	}
	b := c.Reviews.Enqueue(review.ReviewBatch{
		RunID:             cp.RunID,
		Title:             "Khôi phục phiên AI (" + cp.RunID + ")",
		ProjectID:         snap.State.ProjectID,
		ProjectGeneration: snap.State.Generation,
		BaseRevision:      cp.BaseRevision,
		PatchSet:          *cp.PendingPatchSet,
	})
	return b, nil
}

func (c *Controller) DiscardCheckpoint(runID string) error {
	if c.Journal == nil {
		return nil
	}
	if err := c.Journal.DiscardRun(runID); err != nil {
		return err
	}
	c.mu.Lock()
	kept := c.recoverableRuns[:0]
	for _, cp := range c.recoverableRuns {
		if cp.RunID != runID {
			kept = append(kept, cp)
		}
	}
	c.recoverableRuns = kept
	c.mu.Unlock()
	return nil
}

func (c *Controller) ExportRunDiagnostic(runID string) ([]byte, error) {
	if c.Journal == nil {
		return nil, session.ErrCheckpointNotFound
	}
	return c.Journal.ExportRedactedDiagnostic(runID)
}

func (c *Controller) ForecastCrewRun(inPerMUSD, outPerMUSD float64) orchestrator.ChapterForecast {
	snap := c.Engine.Snapshot()
	return orchestrator.ForecastChapterRun(snap.Project, inPerMUSD, outPerMUSD)
}

func (c *Controller) RunLocalProofAndContinuity() ([]orchestrator.ProofFinding, []orchestrator.ProofFinding) {
	snap := c.Engine.Snapshot()
	return orchestrator.RunDeterministicProofread(snap.Project), orchestrator.RunContinuityCheck(snap.Project)
}
