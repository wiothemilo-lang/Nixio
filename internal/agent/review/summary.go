package review

// BatchSummary deliberately omits the mutable hunks. Navigation, close and
// resource counters should not copy every proposal just to find its owner.
type BatchSummary struct {
	BatchID, RunID, ProjectID, Title, PatchHash string
	Generation, BaseRevision                    int64
	Ops, Accepted, Conflicts, Unresolved        int
}

func (b *ReviewBatch) Summary() BatchSummary {
	s := BatchSummary{BatchID: b.BatchID, RunID: b.RunID, ProjectID: b.ProjectID, Title: b.Title,
		PatchHash: b.PatchSet.CanonicalHash, Generation: b.ProjectGeneration, BaseRevision: b.BaseRevision,
		Ops: len(b.PatchSet.Ops), Conflicts: len(b.PatchSet.Conflicts)}
	for i := range b.PatchSet.Ops {
		if b.PatchSet.Ops[i].Accepted {
			s.Accepted++
		}
	}
	for i := range b.PatchSet.Conflicts {
		if b.PatchSet.Conflicts[i].SelectedIndex < 0 {
			s.Unresolved++
		} else {
			s.Accepted++
		}
	}
	return s
}

func (q *ReviewQueue) Summaries() []BatchSummary {
	q.mu.RLock()
	defer q.mu.RUnlock()
	var out []BatchSummary
	for _, b := range q.batches {
		if b.pending() {
			out = append(out, b.Summary())
		}
	}
	return out
}

func (q *ReviewQueue) HasRun(id string) bool {
	q.mu.RLock()
	defer q.mu.RUnlock()
	for _, b := range q.batches {
		if b.RunID == id {
			return true
		}
	}
	return false
}

// Reject claims each pending decision once. A concurrent ApplyAt owns its own
// result and is responsible for retiring its checkpoint after the commit.
func (q *ReviewQueue) Reject(batchID string) []BatchSummary {
	return q.remove(batchID, true)
}

// RejectSnapshot only retires the decision the user actually inspected.
func (q *ReviewQueue) RejectSnapshot(snapshot *ReviewBatch) (BatchSummary, bool) {
	q.mu.Lock()
	defer q.mu.Unlock()
	for i, b := range q.batches {
		if b.BatchID != snapshot.BatchID || b.decision != snapshot.decision ||
			!b.decision.CompareAndSwap(decisionPending, decisionSuperseded) {
			continue
		}
		copy(q.batches[i:], q.batches[i+1:])
		q.batches[len(q.batches)-1] = nil
		q.batches = q.batches[:len(q.batches)-1]
		return b.Summary(), true
	}
	return BatchSummary{}, false
}

// Reset drops references on a document transition. ApplyAt still checks the
// generation inside the document lock if a commit was already in flight.
func (q *ReviewQueue) Reset() []BatchSummary {
	return q.remove("", false)
}

func (q *ReviewQueue) remove(batchID string, pendingOnly bool) []BatchSummary {
	q.mu.Lock()
	defer q.mu.Unlock()
	var out []BatchSummary
	kept := q.batches[:0]
	for _, b := range q.batches {
		if batchID != "" && b.BatchID != batchID {
			kept = append(kept, b)
			continue
		}
		if !b.decision.CompareAndSwap(decisionPending, decisionSuperseded) {
			if pendingOnly {
				kept = append(kept, b)
				continue
			}
			b.decision.Store(decisionSuperseded)
		}
		out = append(out, b.Summary())
	}
	clear(q.batches[len(kept):])
	if len(kept) == 0 {
		kept = nil
	}
	q.batches = kept
	return out
}
