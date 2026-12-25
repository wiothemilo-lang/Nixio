package policy

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"sort"
	"strings"
	"sync"
	"time"
)

// Canonical error codes matching Nixio's unified error vocabulary.
const (
	CodeToolUnknown         = "TOOL_UNKNOWN"
	CodeToolUnavailable     = "ERR_TOOL_UNAVAILABLE"
	CodeToolDisabled        = "TOOL_DISABLED"
	CodeBadArgs             = "BAD_ARGS"
	CodePermissionDenied    = "PERMISSION_DENIED"
	CodeApprovalRequired    = "APPROVAL_REQUIRED"
	CodeApprovalRejected    = "TOOL_APPROVAL_REJECTED"
	CodeApprovalUnavailable = "TOOL_APPROVAL_UNAVAILABLE"
	CodeApprovalExpired     = "APPROVAL_EXPIRED"
	CodeProjectRequired     = "PROJECT_REQUIRED"
	CodeScopeViolation      = "PERMISSION_DENIED"
	CodeBudgetExceeded      = "BUDGET_EXCEEDED"
	CodeForeignRun          = "FOREIGN_RUN"
	CodeDepthExceeded       = "PERMISSION_DENIED"
	CodeCapabilityUnsup     = "CAPABILITY_UNSUPPORTED"
)

var (
	ErrPermissionDenied = errors.New(CodePermissionDenied)
	ErrApprovalInvalid  = errors.New(CodeApprovalRejected)
	ErrApprovalExpired  = errors.New(CodeApprovalExpired)
)

// Mode represents the 4 canonical user-facing permission modes backed by policy enforcement.
type Mode string

const (
	ModeAsk     Mode = "ask"     // Read-only Q&A; zero draft/direct/network mutations.
	ModePlan    Mode = "plan"    // Read + planning tools; zero draft/direct mutations.
	ModePropose Mode = "propose" // Draft edits staged for explicit user review; direct/destructive need approval.
	ModeApply   Mode = "apply"   // Draft edits + explicit per-action approval for risky/destructive/direct ops.
)

// Category classifies tool effect boundaries explicitly (never inferred from name prefixes).
type Category string

const (
	CatRead    Category = "read"
	CatPlan    Category = "plan"
	CatWrite   Category = "write"
	CatDirect  Category = "direct"
	CatNetwork Category = "network"
	CatCoord   Category = "coord"
)

// EffectivePolicy defines the immutable capability envelope for a run or spawned child agent.
// Child policies are ALWAYS computed via Intersect(parent, requested) so privileges can never escalate.
type EffectivePolicy struct {
	Mode               Mode            `json:"mode"`
	AllowEdits         bool            `json:"allowEdits"`
	AllowDirect        bool            `json:"allowDirect"`
	AllowWebSearch     bool            `json:"allowWebSearch"`
	AllowImageUpload   bool            `json:"allowImageUpload"`
	PlanMode           bool            `json:"planMode"`
	ForceWriteApproval bool            `json:"forceWriteApproval"`
	MaxDepth           int             `json:"maxDepth"`
	CurrentDepth       int             `json:"currentDepth"`
	MaxToolCalls       int             `json:"maxToolCalls"`
	AllowedTools       map[string]bool `json:"allowedTools,omitempty"` // nil = all tools permitted by mode
	DisabledTools      map[string]bool `json:"disabledTools,omitempty"`
	ScopedPageIDs      map[string]bool `json:"scopedPageIds,omitempty"` // nil = full project scope
}

// FromMode constructs a safe baseline EffectivePolicy from one of the 4 canonical permission modes.
func FromMode(mode Mode, allowWeb, allowDirect bool) EffectivePolicy {
	p := EffectivePolicy{
		Mode:           mode,
		AllowWebSearch: allowWeb,
		AllowDirect:    allowDirect && (mode == ModeApply),
		MaxDepth:       1,
		MaxToolCalls:   40,
	}
	switch mode {
	case ModePlan:
		p.PlanMode = true
	case ModePropose:
		p.AllowEdits = true
	case ModeApply:
		p.AllowEdits = true
	default:
		p.Mode = ModeAsk
	}
	return p
}

// Intersect computes the strict privilege intersection between a parent policy and a requested child policy.
// A child can NEVER gain write, direct, network, image upload, depth, or tool permissions absent in the parent.
func Intersect(parent, req EffectivePolicy) EffectivePolicy {
	out := EffectivePolicy{
		Mode:               parent.Mode,
		AllowEdits:         parent.AllowEdits && req.AllowEdits && !parent.PlanMode && !req.PlanMode,
		AllowDirect:        parent.AllowDirect && req.AllowDirect && !parent.PlanMode && !req.PlanMode,
		AllowWebSearch:     parent.AllowWebSearch && req.AllowWebSearch,
		AllowImageUpload:   parent.AllowImageUpload && req.AllowImageUpload,
		PlanMode:           parent.PlanMode || req.PlanMode,
		ForceWriteApproval: parent.ForceWriteApproval || req.ForceWriteApproval,
		MaxDepth:           parent.MaxDepth,
		CurrentDepth:       parent.CurrentDepth + 1,
		MaxToolCalls:       parent.MaxToolCalls,
	}
	if req.MaxToolCalls > 0 && (out.MaxToolCalls <= 0 || req.MaxToolCalls < out.MaxToolCalls) {
		out.MaxToolCalls = req.MaxToolCalls
	}
	if req.MaxDepth > 0 && req.MaxDepth < out.MaxDepth {
		out.MaxDepth = req.MaxDepth
	}
	// Restrict mode downward if child requests a narrower mode.
	if req.Mode == ModeAsk || (!out.AllowEdits && !out.PlanMode) {
		out.Mode = ModeAsk
	} else if out.PlanMode {
		out.Mode = ModePlan
	} else if req.Mode == ModePropose {
		out.Mode = ModePropose
		out.AllowDirect = false
	}

	// Tool allowlist intersection
	if parent.AllowedTools != nil || req.AllowedTools != nil {
		out.AllowedTools = make(map[string]bool)
		if parent.AllowedTools != nil && req.AllowedTools != nil {
			for k, ok := range req.AllowedTools {
				if ok && parent.AllowedTools[k] {
					out.AllowedTools[k] = true
				}
			}
		} else if parent.AllowedTools != nil {
			for k, ok := range parent.AllowedTools {
				if ok {
					out.AllowedTools[k] = true
				}
			}
		} else {
			for k, ok := range req.AllowedTools {
				if ok {
					out.AllowedTools[k] = true
				}
			}
		}
	}

	// Disabled tools union
	if len(parent.DisabledTools) > 0 || len(req.DisabledTools) > 0 {
		out.DisabledTools = make(map[string]bool)
		for k, ok := range parent.DisabledTools {
			if ok {
				out.DisabledTools[k] = true
			}
		}
		for k, ok := range req.DisabledTools {
			if ok {
				out.DisabledTools[k] = true
			}
		}
	}

	// Page scope intersection
	if parent.ScopedPageIDs != nil || req.ScopedPageIDs != nil {
		out.ScopedPageIDs = make(map[string]bool)
		if parent.ScopedPageIDs != nil && req.ScopedPageIDs != nil {
			for k, ok := range req.ScopedPageIDs {
				if ok && parent.ScopedPageIDs[k] {
					out.ScopedPageIDs[k] = true
				}
			}
		} else if parent.ScopedPageIDs != nil {
			for k, ok := range parent.ScopedPageIDs {
				if ok {
					out.ScopedPageIDs[k] = true
				}
			}
		} else {
			for k, ok := range req.ScopedPageIDs {
				if ok {
					out.ScopedPageIDs[k] = true
				}
			}
		}
	}

	return out
}

// CanonicalArgsDigest produces a deterministic SHA-256 hex digest of normalized JSON arguments
// so approvals are cryptographically bound to exact arguments (mutating args invalidates approval).
func CanonicalArgsDigest(args map[string]any) string {
	if args == nil {
		args = map[string]any{}
	}
	raw, _ := json.Marshal(canonicalizeValue(args))
	sum := sha256.Sum256(raw)
	return hex.EncodeToString(sum[:])
}

func canonicalizeValue(v any) any {
	switch x := v.(type) {
	case map[string]any:
		keys := make([]string, 0, len(x))
		for k := range x {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		out := make(map[string]any, len(x))
		for _, k := range keys {
			out[k] = canonicalizeValue(x[k])
		}
		return out
	case []any:
		out := make([]any, len(x))
		for i, item := range x {
			out[i] = canonicalizeValue(item)
		}
		return out
	default:
		return v
	}
}

// ApprovalToken binds a single user approval decision to exact (RunID, AgentID, ToolName, ArgsDigest, BaseRevision, Expiry).
type ApprovalToken struct {
	TokenID      string    `json:"tokenId"`
	RunID        string    `json:"runId"`
	AgentID      string    `json:"agentId"`
	ToolName     string    `json:"toolName"`
	ArgsDigest   string    `json:"argsDigest"`
	Scope        string    `json:"scope"`
	BaseRevision int64     `json:"baseRevision"`
	ExpiresAt    time.Time `json:"expiresAt"`
	GrantedBy    string    `json:"grantedBy"` // must be "user"; child/agent cannot self-approve
}

// ApprovalStore manages single-use user approvals and tracks explicitly denied actions
// so a parent/child agent cannot replay an approval, mutate args, or repeatedly re-ask a denied action.
type ApprovalStore struct {
	mu       sync.Mutex
	tokens   map[string]*ApprovalToken
	consumed map[string]bool
	denied   map[string]bool // key: runID|toolName|argsDigest
	nowFn    func() time.Time
}

func NewApprovalStore() *ApprovalStore {
	return &ApprovalStore{
		tokens:   make(map[string]*ApprovalToken),
		consumed: make(map[string]bool),
		denied:   make(map[string]bool),
		nowFn:    time.Now,
	}
}

func (s *ApprovalStore) denyKey(runID, toolName, argsDigest string) string {
	return runID + "|" + toolName + "|" + argsDigest
}

// Grant registers a single-use user-granted approval token.
func (s *ApprovalStore) Grant(tok ApprovalToken) error {
	if tok.TokenID == "" || tok.RunID == "" || tok.ToolName == "" || tok.ArgsDigest == "" {
		return ErrApprovalInvalid
	}
	if tok.GrantedBy != "user" {
		// Parent/child agents may NEVER self-approve or approve sibling agents.
		return ErrPermissionDenied
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	cp := tok
	s.tokens[tok.TokenID] = &cp
	return nil
}

// RecordDenial records that the user explicitly denied this exact action in the run.
func (s *ApprovalStore) RecordDenial(runID, toolName, argsDigest string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.denied[s.denyKey(runID, toolName, argsDigest)] = true
}

// IsDenied returns true if the user previously denied this exact action in the same run.
func (s *ApprovalStore) IsDenied(runID, toolName, argsDigest string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.denied[s.denyKey(runID, toolName, argsDigest)]
}

// Consume validates and consumes a single-use approval token atomically.
func (s *ApprovalStore) Consume(tokenID, runID, agentID, toolName, argsDigest string, baseRev int64) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.consumed[tokenID] {
		return CodeApprovalRejected, ErrApprovalInvalid
	}
	tok, ok := s.tokens[tokenID]
	if !ok {
		return CodeApprovalRejected, ErrApprovalInvalid
	}
	if !tok.ExpiresAt.IsZero() && s.nowFn().After(tok.ExpiresAt) {
		return CodeApprovalExpired, ErrApprovalExpired
	}
	if tok.GrantedBy != "user" || tok.RunID != runID || tok.ToolName != toolName || tok.ArgsDigest != argsDigest {
		return CodeApprovalRejected, ErrApprovalInvalid
	}
	if tok.AgentID != "" && agentID != "" && tok.AgentID != agentID {
		return CodeApprovalRejected, ErrApprovalInvalid
	}
	if tok.BaseRevision > 0 && baseRev > 0 && tok.BaseRevision != baseRev {
		return CodeApprovalRejected, ErrApprovalInvalid
	}
	s.consumed[tokenID] = true
	return "", nil
}

// Request captures all inputs for a single centralized policy decision.
type Request struct {
	RunID            string
	AgentID          string
	ToolName         string
	Category         Category
	Implemented      bool
	RequiresProject  bool
	RequiresApproval bool
	Destructive      bool
	HasProject       bool
	TargetPageID     string
	ArgsDigest       string
	BaseRevision     int64
	DispatchedCalls  int
	WebTainted       bool
	Approved         bool   // Direct boolean approval (legacy single-turn callback compatibility)
	ApprovalTokenID  string // Cryptographically bound single-use user token
	Approvals        *ApprovalStore
}

// Decision is the single authoritative output of policy.Evaluate.
type Decision struct {
	Allowed       bool   `json:"allowed"`
	NeedsApproval bool   `json:"needsApproval"`
	Code          string `json:"code,omitempty"`
	Reason        string `json:"reason,omitempty"`
}

// Evaluate is the single policy decision point shared by Session, RegistryExecutor, RunTurn,
// Demo mode, and Multi-Agent Orchestrator (H08 & M08).
func Evaluate(req Request, eff EffectivePolicy) Decision {
	name := strings.TrimSpace(req.ToolName)
	if name == "" {
		return Decision{Code: CodeToolUnknown, Reason: "empty tool name"}
	}
	if !req.Implemented {
		return Decision{Code: CodeToolUnavailable, Reason: "tool not implemented in Go native"}
	}
	if eff.DisabledTools != nil && eff.DisabledTools[name] {
		return Decision{Code: CodeToolDisabled, Reason: "tool disabled by policy"}
	}
	if eff.AllowedTools != nil && !eff.AllowedTools[name] {
		return Decision{Code: CodePermissionDenied, Reason: "tool not in agent allowlist"}
	}
	if eff.MaxToolCalls > 0 && req.DispatchedCalls >= eff.MaxToolCalls {
		return Decision{Code: CodeBudgetExceeded, Reason: "tool call budget exhausted"}
	}
	if req.RequiresProject && !req.HasProject {
		return Decision{Code: CodeProjectRequired, Reason: "active project required"}
	}

	// Category authorization checks (never inferred from tool name prefixes)
	switch req.Category {
	case CatNetwork, Category("web"):
		if !eff.AllowWebSearch {
			return Decision{Code: CodePermissionDenied, Reason: "network tools disabled by policy"}
		}
	case CatWrite:
		if !eff.AllowEdits || eff.PlanMode {
			return Decision{Code: CodePermissionDenied, Reason: "write tools require propose or apply mode"}
		}
	case CatDirect:
		// Direct tools require explicit AllowDirect (or AllowEdits in legacy single-turn mode when non-destructive)
		if !eff.AllowDirect && (!eff.AllowEdits || eff.PlanMode || req.Destructive) {
			return Decision{Code: CodePermissionDenied, Reason: "direct tool requires explicit permission"}
		}
	case CatCoord:
		if eff.CurrentDepth >= eff.MaxDepth && name == "spawn_agent" {
			return Decision{Code: CodeDepthExceeded, Reason: "subagent spawn depth limit reached"}
		}
	}

	// Page scope containment (for scoped subagents)
	if req.TargetPageID != "" && eff.ScopedPageIDs != nil && !eff.ScopedPageIDs[req.TargetPageID] {
		return Decision{Code: CodeScopeViolation, Reason: "target page outside agent scope"}
	}

	// Approval enforcement (web-tainted writes, destructive tools, explicit RequiresApproval)
	needsApproval := req.RequiresApproval || req.Destructive ||
		((eff.ForceWriteApproval || req.WebTainted) && (req.Category == CatWrite || req.Category == CatDirect))

	if needsApproval {
		// Prevent re-asking an action explicitly denied by the user in this run (M17).
		if req.Approvals != nil && req.RunID != "" && req.ArgsDigest != "" && req.Approvals.IsDenied(req.RunID, name, req.ArgsDigest) {
			return Decision{Code: CodeApprovalRejected, Reason: "action was previously denied by user in this run"}
		}
		if req.ApprovalTokenID != "" && req.Approvals != nil {
			if code, err := req.Approvals.Consume(req.ApprovalTokenID, req.RunID, req.AgentID, name, req.ArgsDigest, req.BaseRevision); err != nil {
				return Decision{Code: code, Reason: err.Error()}
			}
			return Decision{Allowed: true}
		}
		if !req.Approved {
			return Decision{Allowed: false, NeedsApproval: true, Code: CodeApprovalRejected, Reason: "explicit user approval required"}
		}
	}

	return Decision{Allowed: true}
}
