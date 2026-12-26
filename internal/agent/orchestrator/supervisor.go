package orchestrator

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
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
	globalSem    chan struct{} // Global desktop concurrency bound (8GB safe)
	closed       bool
}

type managedRun struct {
	mu           sync.Mutex
	cfg          RunConfig
	base         *domain.Project // Immutable base snapshot (ImageBytes shared, NEVER copied per child; M05)
	dag          *TaskDAG
	mailbox      *Mailbox
	ledger       *provider.TokenLedger
	approvals    *policy.ApprovalStore
	state        RunState
	stopReason   string
	partial      bool
	paused       bool
	pauseCond    *sync.Cond
	ctx          context.Context
	cancel       context.CancelFunc
	cancelAt     time.Time
	doneCh       chan struct{}
	eventSeq     atomic.Int64
	events       []session.EventRecord
	agents       map[string]*AgentRecord
	agentCancels map[string]context.CancelFunc
	pendingAppr  map[string]*pendingApproval
	patchSet     review.PatchSet
	metrics      RunMetrics
	summary      string
	wg           sync.WaitGroup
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
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return "", ErrRunCanceled
	}
	s.mu.Unlock()

	if cfg.Budget.MaxAgents <= 0 {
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
	}
	if cfg.ProjectID == "" && live != nil {
		cfg.ProjectID = live.ProjectID
	}

	var runCtx context.Context
	var cancel context.CancelFunc
	if cfg.Budget.MaxWallTime > 0 {
		runCtx, cancel = context.WithTimeout(parentCtx, cfg.Budget.MaxWallTime)
	} else {
		runCtx, cancel = context.WithCancel(parentCtx)
	}

	ledger := provider.NewTokenLedger(0, 0)
	ledger.SetLimits(cfg.Budget.MaxTotalTokens, cfg.Budget.MaxProviderCall)

	mr := &managedRun{
		cfg:          cfg,
		base:         live, // Shared immutable read-only base; each child clones editable fields without copying ImageBytes!
		dag:          dag,
		mailbox:      NewMailbox(cfg.RunID, 32, 10*time.Minute),
		ledger:       ledger,
		approvals:    policy.NewApprovalStore(),
		state:        RunQueued,
		ctx:          runCtx,
		cancel:       cancel,
		doneCh:       make(chan struct{}),
		agents:       make(map[string]*AgentRecord),
		agentCancels: make(map[string]context.CancelFunc),
		pendingAppr:  make(map[string]*pendingApproval),
		metrics: RunMetrics{
			StartedAt:  time.Now().UTC(),
			TasksTotal: len(tasks),
		},
	}
	mr.pauseCond = sync.NewCond(&mr.mu)

	s.mu.Lock()
	s.runs[cfg.RunID] = mr
	s.mu.Unlock()

	s.emitEvent(mr, "", "", "run_state", string(RunQueued), "Run queued", "")

	go s.executeRun(mr)
	return cfg.RunID, nil
}

// WaitRun blocks until runID completes or ctx is canceled (event-driven, zero busy polling; M01).
func (s *Supervisor) WaitRun(ctx context.Context, runID string) (RunSnapshot, error) {
	mr, ok := s.getRun(runID)
	if !ok {
		return RunSnapshot{}, ErrForeignRun
	}
	select {
	case <-mr.doneCh:
		return s.snapshotRun(mr), nil
	case <-ctx.Done():
		return s.snapshotRun(mr), ctx.Err()
	}
}

// StopRun cancels the run and all child agents, unblocks pending approvals, and waits bounded drain without leaking goroutines (M01/M12).
func (s *Supervisor) StopRun(runID string, reason string) error {
	mr, ok := s.getRun(runID)
	if !ok {
		return ErrForeignRun
	}
	mr.mu.Lock()
	if mr.state.IsTerminal() {
		mr.mu.Unlock()
		return nil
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
	mr.pauseCond.Broadcast()
	mr.mu.Unlock()

	<-mr.doneCh
	return nil
}

// CancelAgent cancels a single active agent inside runID (M12 / cancel_agent tool).
func (s *Supervisor) CancelAgent(runID, agentID, reason string) (bool, error) {
	mr, ok := s.getRun(runID)
	if !ok {
		return false, ErrForeignRun
	}
	mr.mu.Lock()
	defer mr.mu.Unlock()
	ag, exists := mr.agents[agentID]
	if !exists {
		return false, ErrForeignRun
	}
	if ag.State == AgentCompleted || ag.State == AgentFailed || ag.State == AgentCanceled {
		return false, nil
	}
	if cfn, ok := mr.agentCancels[agentID]; ok {
		cfn()
	}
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
	mr.mu.Lock()
	defer mr.mu.Unlock()
	if mr.state.IsTerminal() {
		return ErrInvalidTransition
	}
	mr.paused = true
	mr.state = RunPaused
	return nil
}

// ResumeRun lifts pause and wakes the run scheduler (M12).
func (s *Supervisor) ResumeRun(runID string) error {
	mr, ok := s.getRun(runID)
	if !ok {
		return ErrForeignRun
	}
	mr.mu.Lock()
	defer mr.mu.Unlock()
	if mr.state.IsTerminal() {
		return ErrInvalidTransition
	}
	mr.paused = false
	mr.state = RunRunning
	mr.pauseCond.Broadcast()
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
	msg, err := mr.mailbox.Send(runID, "user", targetAgentID, MsgSteer, message)
	if err != nil {
		return AgentMessage{}, err
	}
	mr.mu.Lock()
	state := mr.state
	mr.mu.Unlock()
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
	if !exists {
		mr.mu.Unlock()
		return ErrInvalidTransition
	}
	delete(mr.pendingAppr, approvalID)
	prompt := pa.prompt
	mr.mu.Unlock()

	if allow {
		_ = mr.approvals.Grant(policy.ApprovalToken{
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
	case pa.ch <- allow:
	default:
	}
	return nil
}

// Snapshot returns an immutable view of runID.
func (s *Supervisor) Snapshot(runID string) (RunSnapshot, bool) {
	mr, ok := s.getRun(runID)
	if !ok {
		return RunSnapshot{}, false
	}
	return s.snapshotRun(mr), true
}

// ActiveRunIDs lists all tracked run IDs in reverse chronological order.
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
	sort.Slice(items, func(i, j int) bool { return items[i].at.After(items[j].at) })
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
	ids := make([]string, 0, len(s.runs))
	for id := range s.runs {
		ids = append(ids, id)
	}
	s.mu.Unlock()
	for _, id := range ids {
		_ = s.StopRun(id, "shutdown")
	}
}

func (s *Supervisor) getRun(runID string) (*managedRun, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	mr, ok := s.runs[runID]
	return mr, ok
}

func (s *Supervisor) executeRun(mr *managedRun) {
	defer close(mr.doneCh)
	defer mr.cancel()

	s.setRunState(mr, RunRunning, "")
	s.persistCheckpoint(mr)
	runSem := make(chan struct{}, maxInt(1, mr.cfg.Budget.MaxConcurrent))
	wakeCh := make(chan struct{}, 16)
	signalWake := func() {
		select {
		case wakeCh <- struct{}{}:
		default:
		}
	}

	spawnedCount := 0
	var activeWorkers atomic.Int32

	for {
		// Check pause state cleanly without busy spinning
		mr.mu.Lock()
		for mr.paused && mr.ctx.Err() == nil {
			mr.pauseCond.Wait()
		}
		mr.mu.Unlock()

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

		// Claim ready tasks while concurrency & agent budget allow
		for {
			task, ok := mr.dag.ClaimNextReady()
			if !ok {
				break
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

			if spawnedCount >= mr.cfg.Budget.MaxAgents {
				mr.dag.MarkFailed(TaskResult{
					TaskID: task.TaskID, Role: task.Role, State: TaskFailed,
					ErrorCode: policy.CodeBudgetExceeded, ErrorMessage: ErrAgentLimitReached.Error(),
				})
				continue
			}

			// Acquire per-run slot + global desktop slot (cancellable)
			select {
			case runSem <- struct{}{}:
			case <-mr.ctx.Done():
				mr.dag.CancelRemaining()
				goto drain
			}
			select {
			case s.globalSem <- struct{}{}:
			case <-mr.ctx.Done():
				<-runSem
				mr.dag.CancelRemaining()
				goto drain
			}

			spawnedCount++
			agentID := OpaqueID("ag")
			agCtx, agCancel := context.WithCancel(mr.ctx)
			if task.Deadline > 0 {
				agCtx, agCancel = context.WithTimeout(mr.ctx, task.Deadline)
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
			mr.mu.Lock()
			mr.agents[agentID] = rec
			mr.agentCancels[agentID] = agCancel
			mr.metrics.AgentsSpawned = len(mr.agents)
			mr.mu.Unlock()
			mr.mailbox.RegisterAgent(agentID)
			mr.dag.MarkExecuting(task.TaskID)
			s.emitEvent(mr, agentID, task.TaskID, "agent_state", string(AgentRunning), task.Title, "")

			activeWorkers.Add(1)
			mr.wg.Add(1)
			go func(tSpec TaskSpec, aID string, aCtx context.Context, aCancel context.CancelFunc) {
				defer mr.wg.Done()
				defer aCancel()
				defer func() { <-s.globalSem }()
				defer func() { <-runSem }()
				defer func() {
					activeWorkers.Add(-1)
					signalWake()
				}()
				s.runSingleTask(mr, tSpec, aID, aCtx)
			}(task, agentID, agCtx, agCancel)
		}

		if mr.dag.AllTerminal() && activeWorkers.Load() == 0 {
			break
		}
		if activeWorkers.Load() == 0 {
			// No active workers and no ready tasks -> remaining tasks are blocked/done.
			break
		}

		select {
		case <-wakeCh:
		case <-mr.ctx.Done():
		}
	}

drain:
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

		// Drain any steer messages addressed to this agent or coordinator at safe boundary (M12)
		userMsg := task.Objective
		if msgs, _ := mr.mailbox.Drain(mr.cfg.RunID, agentID); len(msgs) > 0 {
			var extras []string
			for _, m := range msgs {
				extras = append(extras, m.Body)
			}
			userMsg += "\n" + strings.Join(extras, "\n")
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

		turnRes, turnErr := agent.RunTurn(ctx, s.transport, exec, mr.base, agent.TurnConfig{
			RunID:          mr.cfg.RunID,
			AgentID:        agentID,
			TaskID:         task.TaskID,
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
			UserMessage:    userMsg,
			IsStale:        mr.cfg.IsStale,
			Approvals:      mr.approvals,
			Ledger:         mr.ledger,
			ApproveTool: func(tc agent.ToolCall) bool {
				return s.waitForUserApproval(ctx, mr, agentID, task.TaskID, tc)
			},
		})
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
	mr.mu.Unlock()
	mr.dag.MarkCompleted(res)
	s.emitEvent(mr, agentID, task.TaskID, "task_state", string(TaskReturned), ag.Summary, "")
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
	mr.pendingAppr[apprID] = pa
	if ag, ok := mr.agents[agentID]; ok {
		ag.State = AgentWaitingApproval
	}
	mr.state = RunWaitingApproval
	mr.mu.Unlock()

	s.emitEvent(mr, agentID, taskID, "approval", string(RunWaitingApproval), pa.prompt.Question, "")

	select {
	case allow := <-pa.ch:
		mr.mu.Lock()
		if ag, ok := mr.agents[agentID]; ok && ag.State == AgentWaitingApproval {
			ag.State = AgentRunning
		}
		if mr.state == RunWaitingApproval {
			mr.state = RunRunning
		}
		mr.mu.Unlock()
		return allow
	case <-ctx.Done():
		mr.mu.Lock()
		delete(mr.pendingAppr, apprID)
		mr.mu.Unlock()
		return false
	}
}

func (s *Supervisor) finalizeRun(mr *managedRun) {
	_, results := mr.dag.Snapshot()
	var proposals []review.AgentProposal
	completed, failed, skipped, canceled := 0, 0, 0, 0
	var answers []string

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
			if r.Answer != "" {
				answers = append(answers, fmt.Sprintf("[%s] %s", r.Role, r.Answer))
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
	if !stale && mr.ctx.Err() == nil && len(proposals) > 0 {
		s.setRunState(mr, RunAggregating, "")
		agg = review.AggregateProposals(mr.cfg.ProjectID, mr.cfg.BaseRevision, proposals)
	}

	mr.mu.Lock()
	mr.patchSet = agg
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
		mr.patchSet = review.PatchSet{} // Never publish stale proposals!
	} else if mr.ctx.Err() != nil {
		mr.state = RunCanceled
		if mr.stopReason == "" {
			mr.stopReason = "canceled"
		}
	} else if failed > 0 && completed == 0 {
		mr.state = RunFailed
		mr.stopReason = "all_tasks_failed"
	} else {
		if failed > 0 || skipped > 0 {
			mr.partial = true
		}
		if len(agg.Ops) > 0 || len(agg.Conflicts) > 0 {
			mr.state = RunAwaitingReview
		} else {
			mr.state = RunCompleted
		}
	}

	if len(answers) > 0 {
		mr.summary = strings.Join(answers, "\n")
	} else {
		mr.summary = fmt.Sprintf("Tasks: %d done, %d failed, %d skipped · Proposed ops: %d, conflicts: %d",
			completed, failed, skipped, len(agg.Ops), len(agg.Conflicts))
	}
	finalState, summary, stopReason := mr.state, mr.summary, mr.stopReason
	mr.mu.Unlock()

	s.emitEvent(mr, "", "", "run_state", string(finalState), summary, stopReason)
	s.persistCheckpoint(mr)
}

func (s *Supervisor) setRunState(mr *managedRun, st RunState, reason string) {
	mr.mu.Lock()
	if !mr.state.IsTerminal() {
		mr.state = st
		if reason != "" {
			mr.stopReason = reason
		}
	}
	mr.mu.Unlock()
	s.emitEvent(mr, "", "", "run_state", string(st), reason, "")
}

func (s *Supervisor) emitEvent(mr *managedRun, agentID, taskID, kind, state, summary, errCode string) {
	seq := mr.eventSeq.Add(1)
	now := time.Now().UTC()
	rec := session.EventRecord{
		Seq: seq, Timestamp: now, RunID: mr.cfg.RunID,
		AgentID: agentID, TaskID: taskID, Kind: kind, State: state,
		Summary: summary, ErrorCode: errCode,
	}
	mr.mu.Lock()
	mr.events = append(mr.events, rec)
	if len(mr.events) > 200 {
		mr.events = mr.events[len(mr.events)-200:]
	}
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

func (s *Supervisor) persistCheckpoint(mr *managedRun) {
	if s.journal == nil {
		return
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
	_ = s.journal.SaveCheckpoint(session.RunCheckpoint{
		RunID:             snap.RunID,
		ProjectID:         snap.ProjectID,
		ProjectGeneration: snap.ProjectGeneration,
		BaseRevision:      snap.BaseRevision,
		DocumentHash:      mr.cfg.DocumentHash,
		Provider:          string(mr.cfg.Provider),
		Model:             mr.cfg.Model,
		State:             string(snap.State),
		StopReason:        snap.StopReason,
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
}

func (s *Supervisor) snapshotRun(mr *managedRun) RunSnapshot {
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
		AggregatedPatch:   mr.patchSet,
		Usage:             mr.ledger.Snapshot(),
		Metrics:           mr.metrics,
		Summary:           mr.summary,
	}
	mr.mu.Unlock()

	_, results := mr.dag.Snapshot()
	snap.TaskResults = results
	return snap
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}
