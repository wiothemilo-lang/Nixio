package orchestrator

import (
	"crypto/rand"
	"encoding/hex"
	"errors"
	"time"

	"github.com/wiothemilo-lang/Nixio/internal/agent"
	"github.com/wiothemilo-lang/Nixio/internal/agent/policy"
	"github.com/wiothemilo-lang/Nixio/internal/agent/review"
	"github.com/wiothemilo-lang/Nixio/internal/provider"
)

var (
	ErrTaskCycle         = errors.New("TASK_CYCLE")
	ErrForeignRun        = errors.New("FOREIGN_RUN")
	ErrRunExpired        = errors.New("RUN_EXPIRED")
	ErrDuplicateRun      = errors.New("DUPLICATE_RUN_ID")
	ErrRunLimit          = errors.New("BUDGET_EXCEEDED: finish or review an existing run")
	ErrCheckpointFailed  = errors.New("CHECKPOINT_FAILED")
	ErrInvalidTransition = errors.New("INVALID_TRANSITION")
	ErrAgentLimitReached = errors.New("BUDGET_EXCEEDED: max total agents reached")
	ErrDepthExceeded     = errors.New("PERMISSION_DENIED: max subagent depth exceeded")
	ErrRunCanceled       = errors.New("RUN_CANCELED")
	ErrStaleGeneration   = errors.New("STALE_GENERATION")
	ErrMailboxFull       = errors.New("OUTPUT_LIMIT: agent mailbox full")
	ErrApprovalPending   = errors.New("APPROVAL_REQUIRED")
	ErrCapabilityUnsup   = errors.New("CAPABILITY_UNSUPPORTED")
	ErrRecipeInvalid     = errors.New("BAD_ARGS: invalid workflow recipe")
)

// RunState tracks the authoritative multi-agent run lifecycle (Section III).
type RunState string

const (
	RunCreated         RunState = "created"
	RunPlanning        RunState = "planning"
	RunQueued          RunState = "queued"
	RunRunning         RunState = "running"
	RunPaused          RunState = "paused"
	RunWaitingChildren RunState = "waiting_children"
	RunWaitingApproval RunState = "waiting_approval"
	RunAggregating     RunState = "aggregating"
	RunAwaitingReview  RunState = "awaiting_review"
	RunCompleted       RunState = "completed"
	RunFailed          RunState = "failed"
	RunCapped          RunState = "capped"
	RunCanceled        RunState = "canceled"
	RunStale           RunState = "stale"
	RunInterrupted     RunState = "interrupted"
)

func (s RunState) IsTerminal() bool {
	switch s {
	case RunCompleted, RunAwaitingReview, RunFailed, RunCapped, RunCanceled, RunStale, RunInterrupted:
		return true
	default:
		return false
	}
}

// AgentState tracks individual agent lifecycle inside a run.
type AgentState string

const (
	AgentSpawned           AgentState = "spawned"
	AgentQueued            AgentState = "queued"
	AgentRunning           AgentState = "running"
	AgentWaitingTool       AgentState = "waiting_tool"
	AgentWaitingApproval   AgentState = "waiting_approval"
	AgentWaitingDependency AgentState = "waiting_dependency"
	AgentCompleted         AgentState = "completed"
	AgentFailed            AgentState = "failed"
	AgentCanceled          AgentState = "canceled"
	AgentCapped            AgentState = "capped"
	AgentInterrupted       AgentState = "interrupted"
)

// TaskState tracks individual DAG task lifecycle.
type TaskState string

const (
	TaskPending   TaskState = "pending"
	TaskReady     TaskState = "ready"
	TaskClaimed   TaskState = "claimed"
	TaskExecuting TaskState = "executing"
	TaskVerified  TaskState = "verified"
	TaskReturned  TaskState = "returned"
	TaskFailed    TaskState = "failed"
	TaskSkipped   TaskState = "skipped"
	TaskCanceled  TaskState = "canceled"
)

// RunBudget sets hard global resource caps shared across parent and all child agents (M09).
type RunBudget struct {
	MaxAgents       int           `json:"maxAgents"`       // Default 6
	MaxConcurrent   int           `json:"maxConcurrent"`   // Default 2 (8GB desktop friendly)
	MaxDepth        int           `json:"maxDepth"`        // Default 1 (root + direct children); opt-in max 2
	MaxTotalTokens  int           `json:"maxTotalTokens"`  // 0 = unlimited unless user sets cap
	MaxProviderCall int           `json:"maxProviderCall"` // Default 40
	MaxStepsPerAg   int           `json:"maxStepsPerAg"`   // Default 8
	MaxWallTime     time.Duration `json:"maxWallTime"`     // Default 5m
}

func DefaultRunBudget() RunBudget {
	return RunBudget{
		MaxAgents:       6,
		MaxConcurrent:   2,
		MaxDepth:        1,
		MaxProviderCall: 40,
		MaxStepsPerAg:   8,
		MaxWallTime:     5 * time.Minute,
	}
}

// TaskSpec defines one unit of work in a run's DAG with explicit scope, dependencies, and deliverable.
type TaskSpec struct {
	TaskID       string              `json:"taskId"`
	Stage        string              `json:"stage,omitempty"`
	ParentTaskID string              `json:"parentTaskId,omitempty"`
	Title        string              `json:"title"`
	Role         agent.RoleName      `json:"role"`
	Objective    string              `json:"objective"`
	DependsOn    []string            `json:"dependsOn,omitempty"`
	PageIDs      []string            `json:"pageIds,omitempty"`
	AllowedTools []string            `json:"allowedTools,omitempty"`
	Priority     int                 `json:"priority"` // Higher executes earlier within ready queue
	Provider     provider.ProviderID `json:"provider,omitempty"`
	Model        string              `json:"model,omitempty"`
	Endpoint     string              `json:"endpoint,omitempty"`
	Effort       string              `json:"effort,omitempty"`
	ReadOnly     bool                `json:"readOnly"`
	MaxSteps     int                 `json:"maxSteps,omitempty"`
	MaxToolCalls int                 `json:"maxToolCalls,omitempty"`
	Deadline     time.Duration       `json:"deadline,omitempty"`
	InputHash    string              `json:"inputHash,omitempty"`  // For C08 selective repair reuse
	ConfigHash   string              `json:"configHash,omitempty"` // For C08 selective repair reuse
	LocalOnly    bool                `json:"localOnly,omitempty"`  // Deterministic local execution (zero API calls)
}

// TaskResult records verified execution outcome, evidence, proposed patch set, and usage for one task.
type TaskResult struct {
	TaskID       string                `json:"taskId"`
	AgentID      string                `json:"agentId"`
	Role         agent.RoleName        `json:"role"`
	State        TaskState             `json:"state"`
	Answer       string                `json:"answer,omitempty"`
	Evidence     []string              `json:"evidence,omitempty"`
	PatchSet     review.PatchSet       `json:"patchSet,omitempty"`
	Usage        provider.UsageMetrics `json:"usage"`
	UnknownUsage bool                  `json:"unknownUsage,omitempty"`
	ErrorCode    string                `json:"errorCode,omitempty"`
	ErrorMessage string                `json:"errorMessage,omitempty"`
	Partial      bool                  `json:"partial,omitempty"`
	ReusedCache  bool                  `json:"reusedCache,omitempty"`
	InputHash    string                `json:"inputHash,omitempty"`
	ConfigHash   string                `json:"configHash,omitempty"`
	StartedAt    time.Time             `json:"startedAt,omitempty"`
	CompletedAt  time.Time             `json:"completedAt,omitempty"`
	DurationMs   int64                 `json:"durationMs,omitempty"`
}

// AgentRecord is the safe read-only view of one spawned agent exposed to UI & inspection tools.
type AgentRecord struct {
	AgentID       string         `json:"agentId"`
	ParentAgentID string         `json:"parentAgentId,omitempty"`
	RunID         string         `json:"runId"`
	TaskID        string         `json:"taskId"`
	Role          agent.RoleName `json:"role"`
	Depth         int            `json:"depth"`
	State         AgentState     `json:"state"`
	PageIDs       []string       `json:"pageIds,omitempty"`
	Summary       string         `json:"summary,omitempty"`
	ErrorCode     string         `json:"errorCode,omitempty"`
	StartedAt     time.Time      `json:"startedAt,omitempty"`
	CompletedAt   time.Time      `json:"completedAt,omitempty"`
}

// ApprovalPrompt surfaces an explicit, immutable user decision card when a risky/destructive/tainted action waits (M08/M17).
type ApprovalPrompt struct {
	ApprovalID   string    `json:"approvalId"`
	RunID        string    `json:"runId"`
	AgentID      string    `json:"agentId"`
	TaskID       string    `json:"taskId"`
	ToolName     string    `json:"toolName"`
	ArgsDigest   string    `json:"argsDigest"`
	Scope        string    `json:"scope"`
	Question     string    `json:"question"`
	Risk         string    `json:"risk"` // "write", "destructive", "network"
	BaseRevision int64     `json:"baseRevision"`
	CreatedAt    time.Time `json:"createdAt"`
	ExpiresAt    time.Time `json:"expiresAt"`
}

// RunMetrics captures concrete observability latency & counts (M18).
type RunMetrics struct {
	StartedAt        time.Time `json:"startedAt"`
	CompletedAt      time.Time `json:"completedAt,omitempty"`
	TotalDurationMs  int64     `json:"totalDurationMs"`
	CancelLatencyMs  int64     `json:"cancelLatencyMs,omitempty"`
	TasksTotal       int       `json:"tasksTotal"`
	TasksCompleted   int       `json:"tasksCompleted"`
	TasksFailed      int       `json:"tasksFailed"`
	TasksSkipped     int       `json:"tasksSkipped"`
	AgentsSpawned    int       `json:"agentsSpawned"`
	PatchOpsProposed int       `json:"patchOpsProposed"`
	ConflictsFound   int       `json:"conflictsFound"`
}

// RunConfig configures a supervised multi-agent or single-agent run.
type RunConfig struct {
	RunID             string
	Title             string
	ProjectID         string
	ProjectGeneration int64
	BaseRevision      int64
	DocumentHash      string
	Provider          provider.ProviderID
	Model             string
	Endpoint          string
	Effort            string
	Stream            bool
	Policy            policy.EffectivePolicy
	Budget            RunBudget
	SourceLang        string
	TargetLang        string
	Direction         string
	Glossary          string
	IsStale           func() bool
	OnEvent           func(RunEvent)
	CachedResults     map[string]TaskResult // Optional verified prior outputs for C08 selective repair
	InteractiveSteps  bool                  // Explicit inference retry decisions from the live session UI
}

// RunEvent is a monotonic, UI-safe progress/state event emitted by Supervisor.
type RunEvent struct {
	Seq       int64     `json:"seq"`
	Timestamp time.Time `json:"ts"`
	RunID     string    `json:"runId"`
	AgentID   string    `json:"agentId,omitempty"`
	TaskID    string    `json:"taskId,omitempty"`
	Kind      string    `json:"kind"` // "run_state", "agent_state", "task_state", "delta", "approval", "review_ready", "steer"
	State     string    `json:"state,omitempty"`
	Summary   string    `json:"summary,omitempty"`
	ErrorCode string    `json:"errorCode,omitempty"`
}

// RunSnapshot is an immutable UI/API snapshot of a supervised run.
type RunSnapshot struct {
	RunID             string                  `json:"runId"`
	Title             string                  `json:"title"`
	ProjectID         string                  `json:"projectId"`
	ProjectGeneration int64                   `json:"projectGeneration"`
	BaseRevision      int64                   `json:"baseRevision"`
	State             RunState                `json:"state"`
	StopReason        string                  `json:"stopReason,omitempty"`
	Partial           bool                    `json:"partial,omitempty"`
	Paused            bool                    `json:"paused,omitempty"`
	Agents            []AgentRecord           `json:"agents"`
	TaskResults       map[string]TaskResult   `json:"taskResults"`
	TaskOrder         []string                `json:"taskOrder,omitempty"`
	TaskStates        map[string]TaskState    `json:"taskStates,omitempty"`
	PendingApprovals  []ApprovalPrompt        `json:"pendingApprovals,omitempty"`
	AggregatedPatch   review.PatchSet         `json:"aggregatedPatch,omitempty"`
	Usage             provider.LedgerSnapshot `json:"usage"`
	Metrics           RunMetrics              `json:"metrics"`
	Summary           string                  `json:"summary,omitempty"`
	SummaryTruncated  bool                    `json:"summaryTruncated,omitempty"`
	CheckpointFailed  bool                    `json:"checkpointFailed,omitempty"`
	sessionGraph      []sessionStageSpec
	sessionBudget     RunBudget
}

// OpaqueID generates an unguessable opaque identifier across trust boundaries (Section III).
func OpaqueID(prefix string) string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return prefix + "-" + hex.EncodeToString(b[:])
}
