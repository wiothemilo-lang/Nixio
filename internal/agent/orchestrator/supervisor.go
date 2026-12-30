package orchestrator

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/wiothemilo-lang/Nixio/internal/agent"
	"github.com/wiothemilo-lang/Nixio/internal/agent/policy"
	"github.com/wiothemilo-lang/Nixio/internal/agent/review"
	"github.com/wiothemilo-lang/Nixio/internal/agent/session"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/provider"
)

// LocalTaskHandler optionally executes deterministic local-only tasks (zero API calls; C04/C05/C06/C07).
type LocalTaskHandler func(ctx context.Context, base *domain.Project, task TaskSpec) (TaskResult, error)

// Supervisor manages concurrent supervised multi-agent runs with strict cancellation trees,
// global resource caps, approval gates, shared COW snapshots, and durable checkpoints (M01–M18).
type Supervisor struct {
	mu           sync.RWMutex
	transport    *provider.Transport
	registry     *agent.Registry
	journal      *session.JournalStore
	localHandler LocalTaskHandler
	runs         map[string]*managedRun
	archive      runArchive
	globalSem    chan struct{} // Global desktop concurrency bound (8GB safe)
	closed       bool
}

type managedRun struct {
	mu               sync.Mutex
	cfg              RunConfig
	base             *domain.Project // Immutable base snapshot (ImageBytes shared, NEVER copied per child; M05)
	dag              *TaskDAG
	mailbox          *Mailbox
	ledger           *provider.TokenLedger
	approvals        *policy.ApprovalStore
	state            RunState
	stopReason       string
	partial          bool
	paused           bool
	resume           chan struct{}
	ctx              context.Context
	cancel           context.CancelFunc
	cancelAt         time.Time
	doneCh           chan struct{}
	published        *runRecord // immutable after doneCh closes, even after cache eviction
	checkpointMu     sync.Mutex
	checkpointFailed bool
	eventSeq         int64
	events           []session.EventRecord
	agents           map[string]*AgentRecord
	agentCancels     map[string]context.CancelFunc
	agentControls    map[string]*sessionStepControl
	pendingAppr      map[string]*pendingApproval
	patchSet         review.PatchSet
	metrics          RunMetrics
	summary          string
	summaryTruncated bool
	wg               sync.WaitGroup
}

type pendingApproval struct {
	prompt ApprovalPrompt
	ch     chan bool
}

// SupervisorOptions configures a Supervisor instance.
type SupervisorOptions struct {
	Transport        *provider.Transport
	Registry         *agent.Registry
	Journal          *session.JournalStore
	LocalHandler     LocalTaskHandler
	GlobalConcurrent int // Default 4 across all runs
}

func NewSupervisor(opts SupervisorOptions) *Supervisor {
	gc := opts.GlobalConcurrent
	if gc <= 0 {
		gc = 4
	}
	reg := opts.Registry
	if reg == nil {
		reg = agent.NewRegistry()
	}
	lh := opts.LocalHandler
	if lh == nil {
		lh = defaultLocalTaskHandler
	}
	return &Supervisor{
		transport:    opts.Transport,
		registry:     reg,
		journal:      opts.Journal,
		localHandler: lh,
		runs:         make(map[string]*managedRun),
		archive:      newRunArchive(),
		globalSem:    make(chan struct{}, gc),
	}
}

func defaultLocalTaskHandler(ctx context.Context, base *domain.Project, task TaskSpec) (TaskResult, error) {
	if ctx.Err() != nil {
		return TaskResult{}, ctx.Err()
	}
	proof := RunDeterministicProofread(base)
	cont := RunContinuityCheck(base)
	var ev []string
	for _, f := range proof {
		ev = append(ev, fmt.Sprintf("[%s] %s (%s): %s", f.Severity, f.Kind, f.PageName, f.Message))
	}
	for _, f := range cont {
		ev = append(ev, fmt.Sprintf("[%s] %s (%s): %s", f.Severity, f.Kind, f.PageName, f.Message))
	}
	return TaskResult{
		Answer:   fmt.Sprintf("Deterministic local check complete: %d proof findings, %d continuity findings (0 paid API calls).", len(proof), len(cont)),
		Evidence: ev,
	}, nil
}

func (s *Supervisor) Journal() *session.JournalStore { return s.journal }
func (s *Supervisor) Registry() *agent.Registry      { return s.registry }

// BeginRun validates the DAG & budget, registers the run, and starts asynchronous execution immediately.
// Returns RunID without blocking the caller or UI event loop (M01/H07).
func (s *Supervisor) BeginRun(parentCtx context.Context, live *domain.Project, cfg RunConfig, tasks []TaskSpec) (string, error) {
	if live == nil {
		return "", agent.ErrProjectRequired
	}
	if cfg.ProjectID != "" && cfg.ProjectID != live.ProjectID {
		return "", ErrForeignRun
	}
	def := DefaultRunBudget()
	if cfg.Budget.MaxAgents <= 0 {
		cfg.Budget.MaxAgents = def.MaxAgents
	}
	if cfg.Budget.MaxConcurrent <= 0 {
		cfg.Budget.MaxConcurrent = def.MaxConcurrent
	}
	if cfg.Budget.MaxDepth <= 0 {
		cfg.Budget.MaxDepth = def.MaxDepth
	}
	if cfg.Budget.MaxProviderCall <= 0 {
		cfg.Budget.MaxProviderCall = def.MaxProviderCall
	}
	if cfg.Budget.MaxStepsPerAg <= 0 {
		cfg.Budget.MaxStepsPerAg = def.MaxStepsPerAg
	}
	if cfg.Budget.MaxWallTime <= 0 {
		cfg.Budget.MaxWallTime = def.MaxWallTime
	}
	if cfg.Budget.MaxDepth > 2 {
		cfg.Budget.MaxDepth = 2 // Hard opt-in ceiling per M02
	}
	if cfg.Budget.MaxConcurrent > cfg.Budget.MaxAgents {
		cfg.Budget.MaxConcurrent = cfg.Budget.MaxAgents
	}
	if len(tasks) > cfg.Budget.MaxAgents {
		return "", ErrAgentLimitReached
	}

	dag, err := NewTaskDAG(tasks)
	if err != nil {
		return "", err
	}
	if cfg.RunID == "" {
		cfg.RunID = OpaqueID("run")
	} else if !session.ValidRunID(cfg.RunID) {
		return "", ErrInvalidTransition
	}
	cfg.ProjectID = live.ProjectID
	cfg.Policy.AllowedTools = maps.Clone(cfg.Policy.AllowedTools)
	cfg.Policy.DisabledTools = maps.Clone(cfg.Policy.DisabledTools)
	cfg.Policy.ScopedPageIDs = maps.Clone(cfg.Policy.ScopedPageIDs)
	if cfg.CachedResults != nil {
		owned := make(map[string]TaskResult)
		for _, task := range tasks {
			if cached, ok := cfg.CachedResults[task.TaskID]; ok && cached.TaskID == task.TaskID {
				owned[task.TaskID] = cached.clone()
			}
		}
		cfg.CachedResults = owned
	}
	runCtx, cancel := context.WithTimeout(parentCtx, cfg.Budget.MaxWallTime)

	ledger := provider.NewTokenLedger(0, 0)
	ledger.SetLimits(cfg.Budget.MaxTotalTokens, cfg.Budget.MaxProviderCall)

	mr := &managedRun{
		cfg:           cfg,
		base:          live, // Shared immutable read-only base; each child clones editable fields without copying ImageBytes!
		dag:           dag,
		mailbox:       NewMailbox(cfg.RunID, 32, 10*time.Minute),
		ledger:        ledger,
		approvals:     policy.NewApprovalStore(),
		state:         RunQueued,
		ctx:           runCtx,
		cancel:        cancel,
		doneCh:        make(chan struct{}),
		agents:        make(map[string]*AgentRecord),
		agentCancels:  make(map[string]context.CancelFunc),
		agentControls: make(map[string]*sessionStepControl),
		pendingAppr:   make(map[string]*pendingApproval),
		metrics: RunMetrics{
			StartedAt:  time.Now().UTC(),
			TasksTotal: len(tasks),
		},
	}
	// Admission, duplicate detection and closing share one linearization point.
	// Reserve room for a potential review instead of evicting a user's work.
	s.mu.Lock()
	a := &s.archive
	a.prune(a.now())
	switch {
	case s.closed:
		err = ErrRunCanceled
	case s.runs[cfg.RunID] != nil || a.completed[cfg.RunID] != nil || a.pending[cfg.RunID] != nil || slices.Contains(a.expired, cfg.RunID):
		err = ErrDuplicateRun
	case len(s.runs)+len(a.pending) >= maxUnresolvedRuns:
		err = ErrRunLimit
	}
	if err != nil {
		s.mu.Unlock()
		cancel()
		return "", err
	}
	s.runs[cfg.RunID] = mr
	s.mu.Unlock()

	go s.executeRun(mr)
	return cfg.RunID, nil
}

// WaitRun blocks until runID completes or ctx is canceled (event-driven, zero busy polling; M01).
func (s *Supervisor) WaitRun(ctx context.Context, runID string) (RunSnapshot, error) {
	mr, saved, err := s.lookup(runID)
	if err != nil {
		return RunSnapshot{}, err
	}
	if saved != nil {
		return saved.snapshot(true), nil
	}
	select {
	case <-mr.doneCh:
		return mr.published.snapshot(true), nil
	case <-ctx.Done():
		return s.snapshotRun(mr), ctx.Err()
	}
}

// StopRun waits for cooperative cancellation. Event handlers can use CancelRun
// to request a stop without waiting for their own callback to return.
func (s *Supervisor) StopRun(runID string, reason string) error {
	mr, _, err := s.lookup(runID)
	if mr == nil {
		return err
	}
	mr.requestStop(reason)
	<-mr.doneCh
	return nil
}

func (s *Supervisor) CancelRun(runID string, reason string) error {
	mr, _, err := s.lookup(runID)
	if mr != nil {
		mr.requestStop(reason)
	}
	return err
}

func (mr *managedRun) requestStop(reason string) bool {
	mr.mu.Lock()
	defer mr.mu.Unlock()
	if mr.state.IsTerminal() || !mr.cancelAt.IsZero() {
		return false
	}
	mr.cancelAt = time.Now()
	mr.paused = false
	mr.stopReason = reason
	if mr.stopReason == "" {
		mr.stopReason = "user_stopped"
	}
	// Publish cancellation to the run before a child can reach finalization.
	mr.cancel()
	// Deny/unblock every pending approval immediately so no goroutine hangs.
	for id, pa := range mr.pendingAppr {
		select {
		case pa.ch <- false:
		default:
		}
		delete(mr.pendingAppr, id)
	}
	for _, ac := range mr.agentCancels {
		ac()
	}
	return true
}

// CancelAgent cancels a single active agent inside runID (M12 / cancel_agent tool).
func (s *Supervisor) CancelAgent(runID, agentID, reason string) (bool, error) {
	mr, ok := s.getRun(runID)
	if !ok {
		return false, ErrForeignRun
	}
	return mr.cancelAgent(agentID, reason)
}

func (mr *managedRun) cancelAgent(agentID, reason string) (bool, error) {
	mr.mu.Lock()
	defer mr.mu.Unlock()
	ag, exists := mr.agents[agentID]
	if !exists {
		return false, ErrForeignRun
	}
	if mr.state.IsTerminal() || mr.ctx.Err() != nil || ag.State == AgentCompleted || ag.State == AgentFailed || ag.State == AgentCanceled || ag.State == AgentCapped || ag.State == AgentInterrupted {
		return false, nil
	}
	cfn := mr.agentCancels[agentID]
	if cfn == nil {
		return false, nil
	}
	cfn()
	ag.State = AgentCanceled
	ag.ErrorCode = "RUN_CANCELED"
	ag.Summary = reason
	return true, nil
}

// PauseRun prevents scheduling new tasks until ResumeRun or StopRun is called (M12).
func (s *Supervisor) PauseRun(runID string) error {
	mr, ok := s.getRun(runID)
	if !ok {
		return ErrForeignRun
	}
	return mr.setSessionPaused(true)
}

// ResumeRun lifts pause and wakes the run scheduler (M12).
func (s *Supervisor) ResumeRun(runID string) error {
	mr, ok := s.getRun(runID)
	if !ok {
		return ErrForeignRun
	}
	return mr.setSessionPaused(false)
}

func (mr *managedRun) setSessionPaused(paused bool) error {
	mr.mu.Lock()
	defer mr.mu.Unlock()
	if mr.state.IsTerminal() || mr.ctx.Err() != nil {
		return ErrInvalidTransition
	}
	if paused == mr.paused {
		return nil
	}
	if paused {
		mr.paused = true
		mr.resume = make(chan struct{})
		mr.state = RunPaused
	} else {
		mr.paused = false
		close(mr.resume)
		mr.resume = nil
		mr.state = RunRunning
		if len(mr.pendingAppr) > 0 {
			mr.state = RunWaitingApproval
		}
	}
	return nil
}

// SteerRun delivers a versioned user redirection message to an agent or coordinator at the next safe boundary (M12).
func (s *Supervisor) SteerRun(runID, targetAgentID, message string) (AgentMessage, error) {
	mr, ok := s.getRun(runID)
	if !ok {
		return AgentMessage{}, ErrForeignRun
	}
	if targetAgentID == "" {
		targetAgentID = "coordinator"
	}
	mr.mu.Lock()
	if mr.state.IsTerminal() || mr.ctx.Err() != nil {
		mr.mu.Unlock()
		return AgentMessage{}, ErrInvalidTransition
	}
	state := mr.state
	msg, err := mr.mailbox.Send(runID, "user", targetAgentID, MsgSteer, message)
	mr.mu.Unlock()
	if err != nil {
		return AgentMessage{}, err
	}
	s.emitEvent(mr, targetAgentID, "", "steer", string(state), "User steer queued", "")
	return msg, nil
}

// SubmitApprovalDecision records an explicit USER approval or denial for a waiting ApprovalPrompt (M08/M17).
// Strictly rejects non-user approvers so parent/child agents can NEVER self-approve!
func (s *Supervisor) SubmitApprovalDecision(runID, approvalID string, allow bool, grantedBy string) error {
	if grantedBy != "user" {
		return policy.ErrPermissionDenied
	}
	mr, ok := s.getRun(runID)
	if !ok {
		return ErrForeignRun
	}
	mr.mu.Lock()
	pa, exists := mr.pendingAppr[approvalID]
	if !exists || mr.ctx.Err() != nil {
		mr.mu.Unlock()
		return ErrInvalidTransition
	}
	delete(mr.pendingAppr, approvalID)
	prompt := pa.prompt
	mr.mu.Unlock()

	var err error
	if allow {
		err = mr.approvals.Grant(policy.ApprovalToken{
			TokenID:      approvalID,
			RunID:        runID,
			AgentID:      prompt.AgentID,
			ToolName:     prompt.ToolName,
			ArgsDigest:   prompt.ArgsDigest,
			Scope:        prompt.Scope,
			BaseRevision: prompt.BaseRevision,
			ExpiresAt:    prompt.ExpiresAt,
			GrantedBy:    "user",
		})
	} else {
		mr.approvals.RecordDenial(runID, prompt.ToolName, prompt.ArgsDigest)
	}

	select {
	case pa.ch <- allow && err == nil:
	default:
	}
	return err
}

// Snapshot returns an immutable view of runID.
func (s *Supervisor) Snapshot(runID string) (RunSnapshot, bool) {
	mr, saved, err := s.lookup(runID)
	if err != nil {
		return RunSnapshot{}, false
	}
	if saved != nil {
		return saved.snapshot(true), true
	}
	return s.snapshotRun(mr), true
}

// ActiveRunIDs lists running or draining work in reverse chronological order.
func (s *Supervisor) ActiveRunIDs() []string {
	s.mu.RLock()
	defer s.mu.RUnlock()
	type item struct {
		id string
		at time.Time
	}
	items := make([]item, 0, len(s.runs))
	for id, mr := range s.runs {
		items = append(items, item{id: id, at: mr.metrics.StartedAt})
	}
	sort.Slice(items, func(i, j int) bool {
		if items[i].at.Equal(items[j].at) {
			return items[i].id < items[j].id
		}
		return items[i].at.After(items[j].at)
	})
	out := make([]string, len(items))
	for i, it := range items {
		out[i] = it.id
	}
	return out
}

// Shutdown cancels every active run and waits cleanly for all worker goroutines to exit (zero leak; M01).
func (s *Supervisor) Shutdown() {
	s.mu.Lock()
	s.closed = true
	runs := make([]*managedRun, 0, len(s.runs))
	for _, mr := range s.runs {
		runs = append(runs, mr)
	}
	s.mu.Unlock()
	for _, mr := range runs {
		mr.requestStop("shutdown")
	}
	for _, mr := range runs {
		<-mr.doneCh
	}
}

func (s *Supervisor) getRun(runID string) (*managedRun, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	mr, ok := s.runs[runID]
	return mr, ok
}

// IsActive reports admission through final publication, including child drain.
func (s *Supervisor) IsActive(runID string) bool {
	_, ok := s.getRun(runID)
	return ok
}

func (s *Supervisor) executeRun(mr *managedRun) {
	// Registration must return without synchronously calling back into its owner.
	s.emitEvent(mr, "", "", "run_state", string(RunQueued), "Run queued", "")
	s.setRunState(mr, RunRunning, "")
	s.persistCheckpoint(mr)
	// The scheduler owns the in-flight count. Every child sends exactly one
	// completion, including after cancellation, and can always finish draining.
	finished := make(chan struct{}, min(mr.cfg.Budget.MaxConcurrent, mr.metrics.TasksTotal))
	running := 0
	for !mr.dag.AllTerminal() {
		mr.mu.Lock()
		resume := mr.resume
		mr.mu.Unlock()
		if resume != nil {
			select {
			case <-finished:
				running--
				continue
			case <-resume:
				continue
			case <-mr.ctx.Done():
			}
		}

		// Check cancellation or stale document fencing (H02)
		if mr.ctx.Err() != nil {
			mr.dag.CancelRemaining()
			break
		}
		if mr.cfg.IsStale != nil && mr.cfg.IsStale() {
			mr.dag.CancelRemaining()
			mr.mu.Lock()
			mr.stopReason = "stale_generation"
			mr.mu.Unlock()
			mr.cancel()
			break
		}

		var task TaskSpec
		var ok bool
		if running < cap(finished) {
			task, ok = mr.dag.ClaimNextReady()
		}
		if !ok {
			select {
			case <-finished:
				running--
			case <-mr.ctx.Done():
			}
			continue
		}
		// C08 Selective Repair: reuse verified cached result if exact input+config hash matches!
		if cached, hit := mr.cfg.CachedResults[task.TaskID]; hit &&
			cached.State == TaskReturned &&
			task.InputHash != "" && cached.InputHash == task.InputHash &&
			cached.ConfigHash == task.ConfigHash {
			reused := cached
			reused.ReusedCache = true
			mr.dag.MarkCompleted(reused)
			s.emitEvent(mr, reused.AgentID, task.TaskID, "task_state", string(TaskReturned), "Reused verified cache (C08)", "")
			continue
		}

		// The validated DAG cannot exceed MaxAgents and each task runs once.
		select {
		case s.globalSem <- struct{}{}:
		case <-mr.ctx.Done():
			mr.dag.CancelRemaining()
			continue
		}

		mr.mu.Lock()
		if mr.paused || mr.ctx.Err() != nil {
			mr.mu.Unlock()
			<-s.globalSem
			mr.dag.releaseClaim(task.TaskID)
			continue
		}
		agentID := OpaqueID("ag")
		var agCtx context.Context
		var agCancel context.CancelFunc
		if task.Deadline > 0 {
			agCtx, agCancel = context.WithTimeout(mr.ctx, task.Deadline)
		} else {
			agCtx, agCancel = context.WithCancel(mr.ctx)
		}
		rec := &AgentRecord{
			AgentID:       agentID,
			ParentAgentID: "coordinator",
			RunID:         mr.cfg.RunID,
			TaskID:        task.TaskID,
			Role:          task.Role,
			Depth:         1,
			State:         AgentRunning,
			PageIDs:       append([]string(nil), task.PageIDs...),
			StartedAt:     time.Now().UTC(),
		}
		mr.agents[agentID] = rec
		mr.agentCancels[agentID] = agCancel
		mr.metrics.AgentsSpawned = len(mr.agents)
		mr.mu.Unlock()
		mr.mailbox.RegisterAgent(agentID)
		mr.dag.MarkExecuting(task.TaskID)
		s.emitEvent(mr, agentID, task.TaskID, "agent_state", string(AgentRunning), task.Title, "")

		running++
		mr.wg.Add(1)
		go func(tSpec TaskSpec, aID string, aCtx context.Context, aCancel context.CancelFunc) {
			defer mr.wg.Done()
			defer aCancel()
			defer func() {
				<-s.globalSem
				finished <- struct{}{}
			}()
			s.runSingleTask(mr, tSpec, aID, aCtx)
		}(task, agentID, agCtx, agCancel)
	}
	mr.wg.Wait()
	s.finalizeRun(mr)
}

func (s *Supervisor) runSingleTask(mr *managedRun, task TaskSpec, agentID string, ctx context.Context) {
	tStart := time.Now()
	var res TaskResult
	var err error

	// Check local deterministic task path first (zero API calls; M16/C04/C05/C06/C07)
	if task.LocalOnly && s.localHandler != nil {
		res, err = s.localHandler(ctx, mr.base, task)
		res.TaskID = task.TaskID
		res.AgentID = agentID
		res.Role = task.Role
		res.InputHash = task.InputHash
		res.ConfigHash = task.ConfigHash
	} else {
		// Compute strict privilege intersection between parent run policy and child task request (M02/M08)
		reqPol := policy.EffectivePolicy{
			Mode:           mr.cfg.Policy.Mode,
			AllowEdits:     !task.ReadOnly && mr.cfg.Policy.AllowEdits,
			AllowDirect:    false, // Child tasks propose draft patches only; never direct live mutate!
			AllowWebSearch: mr.cfg.Policy.AllowWebSearch,
			PlanMode:       task.ReadOnly || mr.cfg.Policy.PlanMode,
			MaxDepth:       mr.cfg.Budget.MaxDepth,
			MaxToolCalls:   task.MaxToolCalls,
		}
		if len(task.AllowedTools) > 0 {
			reqPol.AllowedTools = make(map[string]bool, len(task.AllowedTools))
			for _, tn := range task.AllowedTools {
				reqPol.AllowedTools[tn] = true
			}
		}
		if len(task.PageIDs) > 0 {
			reqPol.ScopedPageIDs = make(map[string]bool, len(task.PageIDs))
			for _, pid := range task.PageIDs {
				reqPol.ScopedPageIDs[pid] = true
			}
		}
		childPol := policy.Intersect(mr.cfg.Policy, reqPol)

		prov := task.Provider
		if prov == "" {
			prov = mr.cfg.Provider
		}
		model := task.Model
		if model == "" {
			model = mr.cfg.Model
		}
		endpoint := task.Endpoint
		if endpoint == "" {
			endpoint = mr.cfg.Endpoint
		}
		effort := task.Effort
		if effort == "" {
			effort = mr.cfg.Effort
		}
		maxSteps := task.MaxSteps
		if maxSteps <= 0 {
			maxSteps = mr.cfg.Budget.MaxStepsPerAg
		}
		maxCalls := task.MaxToolCalls
		if maxCalls <= 0 {
			maxCalls = 20
		}

		permMode := agent.ModeAskReadOnly
		if childPol.PlanMode {
			permMode = agent.ModePlan
		} else if childPol.AllowEdits {
			permMode = agent.ModeProposeEdit
		}

		exec := agent.RegistryExecutor{
			Reg:           s.registry,
			AllowedTools:  childPol.AllowedTools,
			ScopedPageIDs: childPol.ScopedPageIDs,
			Approvals:     mr.approvals,
			BaseRevision:  mr.cfg.BaseRevision,
		}

		mr.mu.Lock()
		mr.agentControls[agentID] = &sessionStepControl{ctx: ctx}
		mr.mu.Unlock()
		defer mr.retireSessionControl(agentID)
		var retryStep func(context.Context) bool
		if mr.cfg.InteractiveSteps {
			retryStep = func(ctx context.Context) bool { return s.waitSessionRetry(ctx, mr, agentID, task.TaskID) }
		}
		turnRes, turnErr := agent.RunTurn(ctx, s.transport, exec, mr.base, agent.TurnConfig{
			RunID:          mr.cfg.RunID,
			AgentID:        agentID,
			TaskID:         task.TaskID,
			Stage:          task.Stage,
			Role:           task.Role,
			Objective:      task.Objective,
			IsChild:        true,
			BaseRevision:   mr.cfg.BaseRevision,
			Provider:       prov,
			Model:          model,
			Endpoint:       endpoint,
			Effort:         effort,
			Permission:     permMode,
			AllowWebSearch: childPol.AllowWebSearch,
			AllowedTools:   childPol.AllowedTools,
			ScopedPageIDs:  childPol.ScopedPageIDs,
			Stream:         mr.cfg.Stream,
			MaxSteps:       maxSteps,
			MaxToolCalls:   maxCalls,
			SourceLang:     mr.cfg.SourceLang,
			TargetLang:     mr.cfg.TargetLang,
			Direction:      mr.cfg.Direction,
			Glossary:       mr.cfg.Glossary,
			UserMessage:    task.Objective,
			BeforeStep: func() []string {
				messages, _ := mr.mailbox.Drain(mr.cfg.RunID, agentID)
				out := make([]string, 0, len(messages))
				for _, m := range messages {
					out = append(out, m.Body)
				}
				return out
			},
			RetryStep: retryStep,
			IsStale:   mr.cfg.IsStale,
			Approvals: mr.approvals,
			Ledger:    mr.ledger,
			ApproveTool: func(tc agent.ToolCall) bool {
				return s.waitForUserApproval(ctx, mr, agentID, task.TaskID, tc)
			},
		})
		mr.retireSessionControl(agentID)
		res = TaskResult{
			TaskID:       task.TaskID,
			AgentID:      agentID,
			Role:         task.Role,
			Answer:       turnRes.Answer,
			PatchSet:     turnRes.PatchSet,
			Usage:        turnRes.Usage,
			UnknownUsage: turnRes.UnknownUsage,
			InputHash:    task.InputHash,
			ConfigHash:   task.ConfigHash,
		}
		for _, tr := range turnRes.ToolRecords {
			if tr.OK {
				res.Evidence = append(res.Evidence, fmt.Sprintf("%s(%s): ok", tr.Name, tr.CallID))
			}
		}
		if turnErr != nil {
			err = turnErr
			res.ErrorCode = turnRes.StopReason
			res.ErrorMessage = turnErr.Error()
		} else if turnRes.Status == "capped" || turnRes.Status == "stalled" {
			res.Partial = true
			res.ErrorCode = turnRes.StopReason
			res.ErrorMessage = "Agent stopped early: " + turnRes.StopReason
			err = errors.New(turnRes.Status)
		}
	}

	res.StartedAt = tStart
	res.CompletedAt = time.Now()
	res.DurationMs = res.CompletedAt.Sub(tStart).Milliseconds()

	mr.mu.Lock()
	ag := mr.agents[agentID]
	delete(mr.agentCancels, agentID)
	// A provider or local operation can return success after observing a
	// cancellation. It no longer owns a result eligible for aggregation.
	if ctx.Err() != nil {
		err = ctx.Err()
		res.Answer, res.Evidence, res.PatchSet = "", nil, review.PatchSet{}
		res.ErrorCode, res.ErrorMessage = "RUN_CANCELED", ""
	}
	if err != nil {
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			res.State = TaskFailed
			res.ErrorCode = "DEADLINE_EXCEEDED"
			res.ErrorMessage = "Agent task exceeded deadline"
			if ag != nil {
				ag.State = AgentFailed
				ag.ErrorCode = "DEADLINE_EXCEEDED"
			}
		} else if ctx.Err() != nil {
			res.State = TaskCanceled
			if ag != nil {
				ag.State = AgentCanceled
				ag.ErrorCode = "RUN_CANCELED"
			}
		} else if res.Partial {
			res.State = TaskFailed
			if ag != nil {
				ag.State = AgentCapped
				ag.ErrorCode = res.ErrorCode
			}
		} else {
			res.State = TaskFailed
			if ag != nil {
				ag.State = AgentFailed
				ag.ErrorCode = res.ErrorCode
			}
		}
		if ag != nil {
			ag.Summary = res.ErrorMessage
			ag.CompletedAt = res.CompletedAt
		}
		mr.mu.Unlock()
		mr.dag.MarkFailed(res)
		s.emitEvent(mr, agentID, task.TaskID, "task_state", string(res.State), res.ErrorMessage, res.ErrorCode)
		return
	}

	if ag != nil {
		ag.State = AgentCompleted
		ag.Summary = res.Answer
		if ag.Summary == "" {
			ag.Summary = fmt.Sprintf("Proposed %d patch op(s)", len(res.PatchSet.Ops))
		}
		ag.CompletedAt = res.CompletedAt
	}
	summary := ag.Summary
	mr.mu.Unlock()
	mr.dag.MarkCompleted(res)
	s.emitEvent(mr, agentID, task.TaskID, "task_state", string(TaskReturned), summary, "")
}

func (s *Supervisor) waitForUserApproval(ctx context.Context, mr *managedRun, agentID, taskID string, tc agent.ToolCall) bool {
	digest := policy.CanonicalArgsDigest(tc.Args)
	if mr.approvals.IsDenied(mr.cfg.RunID, tc.Name, digest) {
		return false
	}
	apprID := OpaqueID("appr")
	pa := &pendingApproval{
		prompt: ApprovalPrompt{
			ApprovalID:   apprID,
			RunID:        mr.cfg.RunID,
			AgentID:      agentID,
			TaskID:       taskID,
			ToolName:     tc.Name,
			ArgsDigest:   digest,
			Question:     fmt.Sprintf("Allow %s (agent %s)?", tc.Name, agentID),
			Risk:         "write",
			BaseRevision: mr.cfg.BaseRevision,
			CreatedAt:    time.Now().UTC(),
			ExpiresAt:    time.Now().UTC().Add(5 * time.Minute),
		},
		ch: make(chan bool, 1),
	}

	mr.mu.Lock()
	if ctx.Err() != nil || mr.ctx.Err() != nil || mr.state.IsTerminal() {
		mr.mu.Unlock()
		return false
	}
	mr.pendingAppr[apprID] = pa
	if ag, ok := mr.agents[agentID]; ok {
		ag.State = AgentWaitingApproval
	}
	if !mr.paused {
		mr.state = RunWaitingApproval
	}
	mr.mu.Unlock()

	s.emitEvent(mr, agentID, taskID, "approval", string(RunWaitingApproval), pa.prompt.Question, "")

	select {
	case allow := <-pa.ch:
		mr.mu.Lock()
		if ag, ok := mr.agents[agentID]; ok && ag.State == AgentWaitingApproval {
			ag.State = AgentRunning
		}
		if mr.state == RunWaitingApproval && len(mr.pendingAppr) == 0 {
			mr.state = RunRunning
		}
		mr.mu.Unlock()
		return allow && ctx.Err() == nil
	case <-ctx.Done():
		mr.mu.Lock()
		delete(mr.pendingAppr, apprID)
		if mr.state == RunWaitingApproval && len(mr.pendingAppr) == 0 {
			mr.state = RunRunning
		}
		mr.mu.Unlock()
		return false
	}
}

func (s *Supervisor) finalizeRun(mr *managedRun) {
	_, results := mr.dag.snapshot(false)
	var proposals []review.AgentProposal
	completed, failed, skipped, canceled := 0, 0, 0, 0
	var answers strings.Builder
	truncated := false

	// Sort task IDs for deterministic summary & aggregation input
	ids := make([]string, 0, len(results))
	for id := range results {
		ids = append(ids, id)
	}
	sort.Strings(ids)

	for _, id := range ids {
		r := results[id]
		switch r.State {
		case TaskReturned:
			completed++
			if r.Answer != "" && !truncated {
				for _, part := range []string{"[", string(r.Role), "] ", r.Answer, "\n"} {
					text := session.TruncateUTF8Safely(part, maxSummaryBytes-answers.Len())
					answers.WriteString(text)
					if len(text) != len(part) {
						truncated = true
						break
					}
				}
			}
			if len(r.PatchSet.Ops) > 0 {
				proposals = append(proposals, review.AgentProposal{
					AgentID: r.AgentID, TaskID: r.TaskID, Role: string(r.Role), PatchSet: r.PatchSet,
				})
			}
		case TaskFailed:
			failed++
		case TaskSkipped:
			skipped++
		case TaskCanceled:
			canceled++
		}
	}

	stale := mr.cfg.IsStale != nil && mr.cfg.IsStale()
	var agg review.PatchSet
	var patchBytes int
	var overBudget bool
	if !stale && mr.ctx.Err() == nil && len(proposals) > 0 {
		s.setRunState(mr, RunAggregating, "")
		agg = review.AggregateProposals(mr.cfg.ProjectID, mr.cfg.BaseRevision, proposals)
		raw, err := json.Marshal(agg)
		patchBytes = len(raw)
		overBudget = err != nil || patchBytes > session.MaxCheckpointBytes
		stale = mr.cfg.IsStale != nil && mr.cfg.IsStale()
	}

	mr.mu.Lock()
	mr.paused = false
	mr.resume = nil
	mr.metrics.CompletedAt = time.Now().UTC()
	mr.metrics.TotalDurationMs = mr.metrics.CompletedAt.Sub(mr.metrics.StartedAt).Milliseconds()
	if !mr.cancelAt.IsZero() {
		mr.metrics.CancelLatencyMs = time.Since(mr.cancelAt).Milliseconds()
	}
	mr.metrics.TasksCompleted = completed
	mr.metrics.TasksFailed = failed
	mr.metrics.TasksSkipped = skipped
	mr.metrics.PatchOpsProposed = len(agg.Ops)
	mr.metrics.ConflictsFound = len(agg.Conflicts)

	if stale || mr.stopReason == "stale_generation" {
		mr.state = RunStale
		mr.stopReason = "stale_generation"
	} else if mr.ctx.Err() != nil || (canceled > 0 && completed == 0 && failed == 0) {
		mr.state = RunCanceled
		if mr.stopReason == "" {
			mr.stopReason = "canceled"
		}
	} else if overBudget {
		mr.state, mr.stopReason = RunCapped, "proposal_limit"
	} else if failed > 0 && completed == 0 {
		mr.state = RunFailed
		mr.stopReason = "all_tasks_failed"
	} else {
		if failed > 0 || skipped > 0 || canceled > 0 {
			mr.partial = true
		}
		if len(agg.Ops) > 0 || len(agg.Conflicts) > 0 {
			mr.state = RunAwaitingReview
			mr.patchSet = agg
		} else {
			mr.state = RunCompleted
		}
	}
	if mr.state != RunAwaitingReview {
		mr.metrics.PatchOpsProposed = 0
		mr.metrics.ConflictsFound = 0
		patchBytes = 0
	}

	if answers.Len() > 0 && mr.state != RunStale && mr.state != RunCanceled {
		mr.summary = strings.TrimSuffix(answers.String(), "\n")
		mr.summaryTruncated = truncated
	} else {
		mr.summary = fmt.Sprintf("Tasks: %d done, %d failed, %d skipped · Proposed ops: %d, conflicts: %d",
			completed, failed, skipped, mr.metrics.PatchOpsProposed, mr.metrics.ConflictsFound)
	}
	finalState, summary, stopReason := mr.state, mr.summary, mr.stopReason
	mr.mu.Unlock()

	s.emitEvent(mr, "", "", "run_state", string(finalState), summary, stopReason)
	s.persistCheckpoint(mr)
	mr.cancel()
	saved := compactRun(s.snapshotRun(mr), patchBytes)
	// No work remains that may read base. Removing the only registry reference
	// releases the entire execution tree (including closures and mailboxes).
	// Publish and signal in the same critical section so a late WaitRun cannot
	// observe a gap or pin the live project on an archive hit.
	s.mu.Lock()
	mr.base = nil
	mr.published = saved
	s.archive.add(saved)
	delete(s.runs, mr.cfg.RunID)
	close(mr.doneCh)
	s.mu.Unlock()
}

func (s *Supervisor) setRunState(mr *managedRun, st RunState, reason string) {
	mr.mu.Lock()
	if !mr.state.IsTerminal() && !mr.paused {
		mr.state = st
		if reason != "" {
			mr.stopReason = reason
		}
	} else {
		st = mr.state
	}
	mr.mu.Unlock()
	s.emitEvent(mr, "", "", "run_state", string(st), reason, "")
}

func (s *Supervisor) emitEvent(mr *managedRun, agentID, taskID, kind, state, summary, errCode string) {
	mr.mu.Lock()
	if mr.state.IsTerminal() && kind != "run_state" {
		mr.mu.Unlock()
		return
	}
	mr.eventSeq++
	seq := mr.eventSeq
	now := time.Now().UTC()
	// Free text, task titles, provider errors and user stop reasons belong to
	// the live UI only. The durable event log is a structured state trace.
	rec := session.EventRecord{
		Seq: seq, Timestamp: now, RunID: mr.cfg.RunID,
		AgentID: agentID, TaskID: taskID, Kind: kind, State: state,
	}
	if len(mr.events) == session.MaxCheckpointEvents {
		mr.events[0] = session.EventRecord{}
		mr.events = mr.events[1:]
	}
	mr.events = append(mr.events, rec)
	cb := mr.cfg.OnEvent
	mr.mu.Unlock()
	if cb != nil {
		cb(RunEvent{
			Seq: seq, Timestamp: now, RunID: mr.cfg.RunID,
			AgentID: agentID, TaskID: taskID, Kind: kind, State: state,
			Summary: summary, ErrorCode: errCode,
		})
	}
}

func (s *Supervisor) persistCheckpoint(mr *managedRun) error {
	if s.journal == nil {
		return ErrCapabilityUnsup
	}
	// A manual checkpoint must never overwrite a more recent terminal one.
	mr.checkpointMu.Lock()
	defer mr.checkpointMu.Unlock()
	select {
	case <-mr.doneCh:
		return ErrInvalidTransition
	default:
	}
	snap := s.snapshotRun(mr)
	var done, failed []string
	for id, r := range snap.TaskResults {
		if r.State == TaskReturned {
			done = append(done, id)
		} else if r.State == TaskFailed {
			failed = append(failed, id)
		}
	}
	sort.Strings(done)
	sort.Strings(failed)
	var ps *review.PatchSet
	if len(snap.AggregatedPatch.Ops) > 0 || len(snap.AggregatedPatch.Conflicts) > 0 {
		cp := snap.AggregatedPatch
		ps = &cp
	}
	mr.mu.Lock()
	evs := append([]session.EventRecord(nil), mr.events...)
	mr.mu.Unlock()
	reason := snap.StopReason
	switch reason {
	case "", "canceled", "user_stopped", "shutdown", "stale_generation", "project_switched", "document_closed", "all_tasks_failed", "proposal_limit":
	default:
		reason = string(snap.State)
	}
	err := s.journal.SaveCheckpoint(session.RunCheckpoint{
		RunID:             snap.RunID,
		ProjectID:         snap.ProjectID,
		ProjectGeneration: snap.ProjectGeneration,
		BaseRevision:      snap.BaseRevision,
		DocumentHash:      mr.cfg.DocumentHash,
		Provider:          string(mr.cfg.Provider),
		Model:             mr.cfg.Model,
		State:             string(snap.State),
		StopReason:        reason,
		CreatedAt:         snap.Metrics.StartedAt,
		UpdatedAt:         time.Now().UTC(),
		PromptTokens:      snap.Usage.PromptTokens,
		OutputTokens:      snap.Usage.OutputTokens,
		UnknownUsageCalls: snap.Usage.UnknownUsageCalls,
		CompletedTasks:    done,
		FailedTasks:       failed,
		Events:            evs,
		PendingPatchSet:   ps,
	})
	mr.mu.Lock()
	mr.checkpointFailed = err != nil
	mr.mu.Unlock()
	if err != nil {
		return ErrCheckpointFailed
	}
	return nil
}

func (s *Supervisor) snapshotRun(mr *managedRun) RunSnapshot {
	select {
	case <-mr.doneCh:
		return mr.published.snapshot(true)
	default:
	}
	mr.mu.Lock()
	agents := make([]AgentRecord, 0, len(mr.agents))
	for _, a := range mr.agents {
		cp := *a
		cp.PageIDs = append([]string(nil), a.PageIDs...)
		agents = append(agents, cp)
	}
	sort.Slice(agents, func(i, j int) bool { return agents[i].AgentID < agents[j].AgentID })

	apprs := make([]ApprovalPrompt, 0, len(mr.pendingAppr))
	for _, pa := range mr.pendingAppr {
		apprs = append(apprs, pa.prompt)
	}
	sort.Slice(apprs, func(i, j int) bool { return apprs[i].ApprovalID < apprs[j].ApprovalID })

	snap := RunSnapshot{
		RunID:             mr.cfg.RunID,
		Title:             mr.cfg.Title,
		ProjectID:         mr.cfg.ProjectID,
		ProjectGeneration: mr.cfg.ProjectGeneration,
		BaseRevision:      mr.cfg.BaseRevision,
		State:             mr.state,
		StopReason:        mr.stopReason,
		Partial:           mr.partial,
		Paused:            mr.paused,
		Agents:            agents,
		PendingApprovals:  apprs,
		AggregatedPatch:   mr.patchSet.Clone(),
		Usage:             mr.ledger.Snapshot(),
		Metrics:           mr.metrics,
		Summary:           mr.summary,
		SummaryTruncated:  mr.summaryTruncated,
		CheckpointFailed:  mr.checkpointFailed,
	}
	mr.mu.Unlock()

	snap.TaskOrder = mr.dag.TopoOrder()
	if snap.State.IsTerminal() {
		snap.sessionGraph = mr.dag.sessionGraph()
		snap.sessionBudget = mr.cfg.Budget
	}
	snap.TaskStates, snap.TaskResults = mr.dag.snapshot(!snap.State.IsTerminal())
	if snap.State.IsTerminal() {
		for key, tr := range snap.TaskResults {
			tr.Evidence = nil
			tr.PatchSet.Ops, tr.PatchSet.Conflicts = nil, nil
			if snap.State == RunStale || snap.State == RunCanceled {
				tr.Answer = ""
			}
			snap.TaskResults[key] = tr
		}
	}
	return snap
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}
