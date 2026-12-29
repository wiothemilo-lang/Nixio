package orchestrator

import (
	"maps"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/wiothemilo-lang/Nixio/internal/agent/review"
	"github.com/wiothemilo-lang/Nixio/internal/agent/session"
)

const (
	completedRunLimit  = 64
	completedByteLimit = 2 << 20
	completedTTL       = 30 * time.Minute
	maxUnresolvedRuns  = 32
	maxSummaryBytes    = 64 << 10
	maxAnswerPreview   = 4 << 10
	maxLabelBytes      = 512
	maxIdentityBytes   = 96
	// Conservative charges for fixed fields, map buckets and slice headers.
	// Variable text and page identities are charged separately below.
	runHeaderCharge = 1024
	taskCharge      = 768
	agentCharge     = 320
	stageCharge     = 96
	stringCharge    = 16
)

// RunUsage separates evictable summary storage from outstanding user decisions.
// Bytes are accounting charges, not a measurement of the process working set.
type RunUsage struct {
	Active, Completed, Pending                              int
	CompletedBytes, CompletedLimit, ByteLimit, PendingBytes int
	Evictions                                               uint64
}

// runRecord has no path back to a managedRun, a project, a callback, or a
// context. Published records are immutable, including while a waiter wakes up.
type runRecord struct {
	view               RunSnapshot
	charge, patchBytes int
	expires            time.Time
}

// All mutations of the archive and the transition from runs to archive share
// Supervisor.mu. No journal IO or callbacks occur under that lock.
type runArchive struct {
	completed, pending  map[string]*runRecord
	order, expired      []string
	bytes, pendingBytes int
	limit, byteLimit    int
	ttl                 time.Duration
	now                 func() time.Time
	evictions           uint64
}

func newRunArchive() runArchive {
	return runArchive{
		completed: make(map[string]*runRecord), pending: make(map[string]*runRecord),
		limit: completedRunLimit, byteLimit: completedByteLimit, ttl: completedTTL, now: time.Now,
	}
}

func (r *runRecord) snapshot(includePatch bool) RunSnapshot {
	v := r.view
	v.Agents = slices.Clone(v.Agents)
	for i := range v.Agents {
		v.Agents[i].PageIDs = slices.Clone(v.Agents[i].PageIDs)
	}
	v.TaskOrder = slices.Clone(v.TaskOrder)
	v.TaskStates = maps.Clone(v.TaskStates)
	// The archived task views contain only scalars and patch references.
	v.TaskResults = maps.Clone(v.TaskResults)
	if includePatch {
		v.AggregatedPatch = v.AggregatedPatch.Clone()
	} else {
		v.AggregatedPatch = review.PatchSet{}
	}
	return v
}

// A short substring can keep an entire model response alive, so owned strings
// are cloned even if the source already fits the display limit.
func compactRun(v RunSnapshot, patchBytes int) *runRecord {
	charge := runHeaderCharge + len(v.Agents)*agentCharge + len(v.TaskResults)*taskCharge
	own := func(s string, limit int) string {
		s = strings.Clone(session.TruncateUTF8Safely(s, limit))
		charge += len(s)
		return s
	}
	v.RunID = own(v.RunID, len(v.RunID))
	v.ProjectID = own(v.ProjectID, len(v.ProjectID))
	v.Title = own(v.Title, maxLabelBytes)
	v.StopReason = own(v.StopReason, maxLabelBytes)
	v.Summary = own(v.Summary, maxSummaryBytes)
	v.PendingApprovals = nil
	for i := range v.sessionGraph {
		stage := &v.sessionGraph[i]
		charge += stageCharge + stringCharge*len(stage.deps)
		stage.id = own(stage.id, len(stage.id))
		stage.role = own(stage.role, maxIdentityBytes)
		for j, dep := range stage.deps {
			stage.deps[j] = own(dep, len(dep))
		}
	}
	for i := range v.Agents {
		a := &v.Agents[i]
		a.RunID = v.RunID
		a.TaskID = own(a.TaskID, len(a.TaskID))
		a.Summary = own(a.Summary, maxLabelBytes)
		a.ErrorCode = own(a.ErrorCode, maxIdentityBytes)
		charge += len(a.AgentID) + len(a.Role) + stringCharge*len(a.PageIDs)
		for j, id := range a.PageIDs {
			a.PageIDs[j] = own(id, len(id))
		}
	}
	states := make(map[string]TaskState, len(v.TaskOrder))
	results := make(map[string]TaskResult, len(v.TaskResults))
	for i, id := range v.TaskOrder {
		key := own(id, len(id))
		v.TaskOrder[i] = key
		states[key] = v.TaskStates[id]
		tr, ok := v.TaskResults[id]
		if !ok {
			continue
		}
		tr.TaskID = key
		tr.AgentID = own(tr.AgentID, maxIdentityBytes)
		tr.Evidence = nil
		tr.Answer = own(tr.Answer, maxAnswerPreview)
		tr.ErrorMessage = own(tr.ErrorMessage, maxLabelBytes)
		tr.ErrorCode = own(tr.ErrorCode, maxIdentityBytes)
		tr.InputHash = own(tr.InputHash, maxIdentityBytes)
		tr.ConfigHash = own(tr.ConfigHash, maxIdentityBytes)
		tr.PatchSet = review.PatchSet{PatchRef: own(tr.PatchSet.PatchRef, maxIdentityBytes), CanonicalHash: own(tr.PatchSet.CanonicalHash, maxIdentityBytes)}
		charge += len(tr.Role)
		results[key] = tr
	}
	v.TaskStates, v.TaskResults = states, results
	return &runRecord{view: v, charge: charge, patchBytes: patchBytes}
}

func (a *runArchive) prune(now time.Time) {
	for len(a.order) > 0 {
		id := a.order[0]
		old := a.completed[id]
		if len(a.order) <= a.limit && a.bytes <= a.byteLimit && now.Before(old.expires) {
			return
		}
		delete(a.completed, id)
		a.bytes -= old.charge
		a.order[0] = ""
		a.order = a.order[1:]
		a.evictions++
		// Remember only recent expirations. Older IDs fail as unknown instead
		// of turning the tombstones into another unbounded registry.
		a.expired = append(a.expired, id)
		if len(a.expired) > completedRunLimit*2 {
			a.expired[0] = ""
			a.expired = a.expired[1:]
		}
	}
}

func (a *runArchive) add(r *runRecord) {
	id := r.view.RunID
	if r.view.State == RunAwaitingReview {
		a.pending[id] = r
		a.pendingBytes += r.charge + r.patchBytes
		return
	}
	now := a.now()
	r.expires = now.Add(a.ttl)
	a.completed[id] = r
	a.bytes += r.charge
	a.order = append(a.order, id)
	a.prune(now)
}

func (s *Supervisor) lookup(id string) (*managedRun, *runRecord, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if mr := s.runs[id]; mr != nil {
		return mr, nil, nil
	}
	a := &s.archive
	a.prune(a.now())
	if r := a.pending[id]; r != nil {
		return nil, r, nil
	}
	if r := a.completed[id]; r != nil {
		return nil, r, nil
	}
	if slices.Contains(a.expired, id) {
		return nil, nil, ErrRunExpired
	}
	return nil, nil, ErrForeignRun
}

func (s *Supervisor) Usage() RunUsage {
	s.mu.Lock()
	defer s.mu.Unlock()
	a := &s.archive
	a.prune(a.now())
	return RunUsage{Active: len(s.runs), Completed: len(a.completed), Pending: len(a.pending), CompletedBytes: a.bytes,
		CompletedLimit: a.limit, ByteLimit: a.byteLimit, PendingBytes: a.pendingBytes, Evictions: a.evictions}
}

// ArchivedRuns is scoped to the open instance; inspecting an older chapter's
// checkpoint is a separate user action. List views never copy pending hunks.
func (s *Supervisor) ArchivedRuns(projectID string, generation int64) []RunSnapshot {
	s.mu.Lock()
	a := &s.archive
	a.prune(a.now())
	var records []*runRecord
	for _, group := range []map[string]*runRecord{a.pending, a.completed} {
		for _, r := range group {
			if r.view.ProjectID == projectID && r.view.ProjectGeneration == generation {
				records = append(records, r)
			}
		}
	}
	s.mu.Unlock()
	sort.Slice(records, func(i, j int) bool {
		x, y := records[i].view, records[j].view
		if x.Metrics.CompletedAt.Equal(y.Metrics.CompletedAt) {
			return x.RunID < y.RunID
		}
		return x.Metrics.CompletedAt.After(y.Metrics.CompletedAt)
	})
	out := make([]RunSnapshot, len(records))
	for i, r := range records {
		out[i] = r.snapshot(false)
	}
	return out
}

type ReviewDecision string

const (
	ReviewApplied   ReviewDecision = "review_applied"
	ReviewDiscarded ReviewDecision = "review_discarded"
	ReviewStale     ReviewDecision = "stale_generation"
)

// ResolveReview releases only the matching generation's pending proposal.
// A waiter which observed completion before the decision keeps its own view.
func (s *Supervisor) ResolveReview(id, projectID string, generation int64, decision ReviewDecision) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	a := &s.archive
	r := a.pending[id]
	if r == nil || r.view.ProjectID != projectID || r.view.ProjectGeneration != generation {
		return ErrForeignRun
	}
	next := *r
	switch decision {
	case ReviewApplied, ReviewDiscarded:
		next.view.State = RunCompleted
	case ReviewStale:
		next.view.State = RunStale
	default:
		return ErrInvalidTransition
	}
	next.view.StopReason = string(decision)
	next.charge += len(decision)
	next.view.AggregatedPatch = review.PatchSet{}
	next.patchBytes = 0
	delete(a.pending, id)
	a.pendingBytes -= r.charge + r.patchBytes
	a.add(&next)
	return nil
}
