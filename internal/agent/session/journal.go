package session

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/wiothemilo-lang/Nixio/internal/agent/review"
)

const (
	CheckpointSchemaVersion = 1
	MaxCheckpointBytes      = 4 * 1024 * 1024
	MaxCheckpointEvents     = 200
	checkpointEnvelopeLimit = MaxCheckpointBytes + 1024
)

var (
	ErrCheckpointCorrupt  = errors.New("CHECKPOINT_CORRUPT")
	ErrCheckpointNotFound = errors.New("CHECKPOINT_NOT_FOUND")
	validRunIDRe          = regexp.MustCompile(`^[a-zA-Z0-9._-]{1,96}$`)
)

// RunCheckpoint captures safe, atomic, secret-free metadata and pending review patches for M11/C12 recovery.
// Raw page images and API credentials are NEVER serialized into checkpoints.
type RunCheckpoint struct {
	RunID             string           `json:"runId"`
	ProjectID         string           `json:"projectId"`
	ProjectGeneration int64            `json:"projectGeneration"`
	BaseRevision      int64            `json:"baseRevision"`
	DocumentHash      string           `json:"documentHash,omitempty"`
	Provider          string           `json:"provider"`
	Model             string           `json:"model"`
	State             string           `json:"state"`
	StopReason        string           `json:"stopReason,omitempty"`
	ResumeNote        string           `json:"resumeNote,omitempty"`
	CreatedAt         time.Time        `json:"createdAt"`
	UpdatedAt         time.Time        `json:"updatedAt"`
	PromptTokens      int              `json:"promptTokens"`
	OutputTokens      int              `json:"outputTokens"`
	UnknownUsageCalls int              `json:"unknownUsageCalls,omitempty"`
	CompletedTasks    []string         `json:"completedTasks,omitempty"`
	FailedTasks       []string         `json:"failedTasks,omitempty"`
	Events            []EventRecord    `json:"events,omitempty"`
	PendingPatchSet   *review.PatchSet `json:"pendingPatchSet,omitempty"`
}

// EventRecord is a bounded, secret-free observability entry persisted in the run journal (M18).
type EventRecord struct {
	Seq       int64     `json:"seq"`
	Timestamp time.Time `json:"ts"`
	RunID     string    `json:"runId"`
	AgentID   string    `json:"agentId,omitempty"`
	TaskID    string    `json:"taskId,omitempty"`
	Kind      string    `json:"kind"`
	State     string    `json:"state,omitempty"`
	Summary   string    `json:"summary,omitempty"`
	ErrorCode string    `json:"errorCode,omitempty"`
}

type checkpointEnvelope struct {
	SchemaVersion int             `json:"schemaVersion"`
	SHA256        string          `json:"sha256"`
	Payload       json.RawMessage `json:"payload"`
}

// JournalStore provides atomic, checksummed local run checkpoint persistence and recovery (M11 & C12).
type JournalStore struct {
	mu      sync.Mutex
	baseDir string
}

func NewJournalStore(userDataDir string) *JournalStore {
	return &JournalStore{baseDir: filepath.Join(userDataDir, "agent-runs")}
}

func ValidRunID(runID string) bool { return validRunIDRe.MatchString(runID) }

func (j *JournalStore) pathFor(runID string) (string, error) {
	if !ValidRunID(runID) {
		return "", ErrCheckpointCorrupt
	}
	return filepath.Join(j.baseDir, runID+".json"), nil
}

// SaveCheckpoint writes a checksummed checkpoint atomically (temp + fsync + rename) with 0600 permissions.
func (j *JournalStore) SaveCheckpoint(cp RunCheckpoint) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.saveLocked(cp)
}

func (j *JournalStore) saveLocked(cp RunCheckpoint) error {
	target, err := j.pathFor(cp.RunID)
	if err != nil {
		return err
	}
	if cp.UpdatedAt.IsZero() {
		cp.UpdatedAt = time.Now().UTC()
	}
	if cp.CreatedAt.IsZero() {
		cp.CreatedAt = cp.UpdatedAt
	}
	// Cap persisted event log to last 200 entries to keep checkpoints bounded.
	if len(cp.Events) > MaxCheckpointEvents {
		cp.Events = cp.Events[len(cp.Events)-MaxCheckpointEvents:]
	}
	payload, err := json.Marshal(cp)
	if err != nil || len(payload) > MaxCheckpointBytes {
		return ErrCheckpointCorrupt
	}
	sum := sha256.Sum256(payload)
	env := checkpointEnvelope{
		SchemaVersion: CheckpointSchemaVersion,
		SHA256:        hex.EncodeToString(sum[:]),
		Payload:       payload,
	}
	raw, err := json.Marshal(env)
	if err != nil {
		return err
	}

	if err := os.MkdirAll(j.baseDir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(j.baseDir, cp.RunID+".*.tmp")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	if _, err := tmp.Write(raw); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	if err := os.Rename(tmpPath, target); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return nil
}

// LoadCheckpoint reads and verifies schema version and SHA-256 integrity of a persisted run checkpoint.
func (j *JournalStore) LoadCheckpoint(runID string) (RunCheckpoint, error) {
	target, err := j.pathFor(runID)
	if err != nil {
		return RunCheckpoint{}, err
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.loadPathLocked(target)
}

func (j *JournalStore) loadPathLocked(target string) (RunCheckpoint, error) {
	info, err := os.Lstat(target)
	if err != nil {
		if os.IsNotExist(err) {
			return RunCheckpoint{}, ErrCheckpointNotFound
		}
		return RunCheckpoint{}, err
	}
	if !info.Mode().IsRegular() || info.Size() <= 0 || info.Size() > checkpointEnvelopeLimit {
		return RunCheckpoint{}, ErrCheckpointCorrupt
	}
	f, err := os.Open(target)
	if err != nil {
		return RunCheckpoint{}, err
	}
	defer f.Close()
	opened, err := f.Stat()
	if err != nil || !os.SameFile(info, opened) {
		return RunCheckpoint{}, ErrCheckpointCorrupt
	}
	raw := make([]byte, int(info.Size())+1)
	n, err := io.ReadFull(f, raw)
	if !errors.Is(err, io.ErrUnexpectedEOF) || int64(n) != info.Size() || !utf8.Valid(raw[:n]) {
		return RunCheckpoint{}, ErrCheckpointCorrupt
	}
	var env checkpointEnvelope
	if err := json.Unmarshal(raw[:n], &env); err != nil {
		return RunCheckpoint{}, ErrCheckpointCorrupt
	}
	if env.SchemaVersion != CheckpointSchemaVersion || len(env.Payload) == 0 || len(env.Payload) > MaxCheckpointBytes {
		return RunCheckpoint{}, ErrCheckpointCorrupt
	}
	sum := sha256.Sum256(env.Payload)
	if hex.EncodeToString(sum[:]) != env.SHA256 {
		return RunCheckpoint{}, ErrCheckpointCorrupt
	}
	var cp RunCheckpoint
	if err := json.Unmarshal(env.Payload, &cp); err != nil || !ValidRunID(cp.RunID) || cp.RunID+".json" != filepath.Base(target) {
		return RunCheckpoint{}, ErrCheckpointCorrupt
	}
	return cp, nil
}

// ResolvePending preserves the diagnostic summary while retiring the exact
// checkpoint the user decided. Never erase a replacement proposal on disk.
func (j *JournalStore) ResolvePending(runID, projectID, patchHash string, applied bool) error {
	target, err := j.pathFor(runID)
	if err != nil {
		return err
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	cp, err := j.loadPathLocked(target)
	if err != nil {
		return err
	}
	if cp.ProjectID != projectID || cp.PendingPatchSet == nil || cp.PendingPatchSet.CanonicalHash != patchHash {
		return ErrCheckpointCorrupt
	}
	cp.PendingPatchSet = nil
	cp.State, cp.StopReason, cp.ResumeNote = "completed", "review_discarded", ""
	if applied {
		cp.StopReason = "review_applied"
	}
	cp.UpdatedAt = time.Now().UTC()
	return j.saveLocked(cp)
}

// RecoverInterruptedRuns scans persisted checkpoints on startup and transitions any non-terminal
// active state ("running", "queued", "planning", "waiting_children", "waiting_approval") to "interrupted" (M11/C12).
func (j *JournalStore) RecoverInterruptedRuns() ([]RunCheckpoint, error) {
	return j.scan("", true, false)
}

// ListProjectRuns returns full verified checkpoints only for explicit reads.
func (j *JournalStore) ListProjectRuns(projectID string) ([]RunCheckpoint, error) {
	return j.scan(projectID, false, false)
}

// RecoveryIndex keeps only identity, time and state. Pending patches stay on
// disk until a user chooses one, even for a profile with many old projects.
func (j *JournalStore) RecoveryIndex(startup bool) ([]RunCheckpoint, error) {
	return j.scan("", startup, true)
}

func (j *JournalStore) scan(projectID string, startup, indexOnly bool) ([]RunCheckpoint, error) {
	entries, err := os.ReadDir(j.baseDir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	var out []RunCheckpoint
	for _, ent := range entries {
		if ent.IsDir() || !strings.HasSuffix(ent.Name(), ".json") {
			continue
		}
		runID := strings.TrimSuffix(ent.Name(), ".json")
		cp, lerr := j.scanEntry(runID, startup)
		if lerr != nil {
			if errors.Is(lerr, ErrCheckpointCorrupt) || errors.Is(lerr, ErrCheckpointNotFound) {
				continue
			}
			return nil, lerr
		}
		if projectID != "" && cp.ProjectID != projectID {
			continue
		}
		if indexOnly {
			if cp.State != "interrupted" && cp.PendingPatchSet == nil {
				continue
			}
			cp = RunCheckpoint{RunID: cp.RunID, ProjectID: cp.ProjectID, ProjectGeneration: cp.ProjectGeneration,
				BaseRevision: cp.BaseRevision, State: cp.State, CreatedAt: cp.CreatedAt, UpdatedAt: cp.UpdatedAt}
		}
		out = append(out, cp)
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].UpdatedAt.After(out[j].UpdatedAt) })
	return out, nil
}

func (j *JournalStore) scanEntry(runID string, startup bool) (RunCheckpoint, error) {
	target, err := j.pathFor(runID)
	if err != nil {
		return RunCheckpoint{}, err
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	cp, err := j.loadPathLocked(target)
	if err != nil || !startup {
		return cp, err
	}
	switch cp.State {
	case "created", "planning", "queued", "running", "paused", "waiting_children", "waiting_approval", "aggregating":
		cp.State, cp.StopReason = "interrupted", "app_restarted"
		cp.UpdatedAt = time.Now().UTC()
		err = j.saveLocked(cp)
	}
	return cp, err
}

// DiscardRun removes a checkpoint file without touching any user project files.
func (j *JournalStore) DiscardRun(runID string) error {
	target, err := j.pathFor(runID)
	if err != nil {
		return err
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	if err := os.Remove(target); err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}

// ExportRedactedDiagnostic produces a user-initiated JSON diagnostic report with zero dialogue text,
// zero local paths, and zero credentials (M18 & C12).
func (j *JournalStore) ExportRedactedDiagnostic(runID string) ([]byte, error) {
	cp, err := j.LoadCheckpoint(runID)
	if err != nil {
		return nil, err
	}
	patchOps := 0
	patchConflicts := 0
	patchHash := ""
	if cp.PendingPatchSet != nil {
		patchOps = len(cp.PendingPatchSet.Ops)
		patchConflicts = len(cp.PendingPatchSet.Conflicts)
		patchHash = shortHash(cp.PendingPatchSet.CanonicalHash)
	}
	redactedEvents := make([]map[string]any, 0, len(cp.Events))
	for _, ev := range cp.Events {
		redactedEvents = append(redactedEvents, map[string]any{
			"seq":       ev.Seq,
			"ts":        ev.Timestamp,
			"agentId":   shortHash(ev.AgentID),
			"taskId":    shortHash(ev.TaskID),
			"kind":      diagnosticLabel(ev.Kind),
			"state":     diagnosticLabel(ev.State),
			"errorCode": shortHash(ev.ErrorCode),
		})
	}
	diag := map[string]any{
		"schemaVersion":     CheckpointSchemaVersion,
		"redacted":          true,
		"runId":             shortHash(cp.RunID),
		"projectIdHash":     shortHash(cp.ProjectID),
		"provider":          shortHash(cp.Provider),
		"model":             shortHash(cp.Model),
		"state":             diagnosticLabel(cp.State),
		"stopReason":        diagnosticLabel(cp.StopReason),
		"promptTokens":      cp.PromptTokens,
		"outputTokens":      cp.OutputTokens,
		"unknownUsageCalls": cp.UnknownUsageCalls,
		"completedTasks":    len(cp.CompletedTasks),
		"failedTasks":       len(cp.FailedTasks),
		"pendingOps":        patchOps,
		"pendingConflicts":  patchConflicts,
		"patchHash":         patchHash,
		"events":            redactedEvents,
	}
	return json.MarshalIndent(diag, "", "  ")
}

// Even a checksummed legacy file can contain a caller-provided label or path.
func diagnosticLabel(v string) string {
	switch v {
	case "", "run_state", "agent_state", "task_state", "approval", "steer", "created", "planning", "queued", "running", "paused",
		"waiting_children", "waiting_approval", "aggregating", "awaiting_review", "interrupted", "returned", "skipped", "completed",
		"failed", "capped", "canceled", "stale", "user_stopped", "shutdown", "stale_generation", "project_switched", "document_closed",
		"all_tasks_failed", "proposal_limit", "app_restarted", "review_applied", "review_discarded":
		return v
	default:
		return shortHash(v)
	}
}

func shortHash(v string) string {
	if v == "" {
		return ""
	}
	sum := sha256.Sum256([]byte(v))
	return fmt.Sprintf("sha256:%s", hex.EncodeToString(sum[:8]))
}
