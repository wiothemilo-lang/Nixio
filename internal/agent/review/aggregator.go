package review

import (
	"fmt"
	"sort"
	"strings"
)

// AgentProposal bundles one agent's PatchSet together with its provenance for deterministic aggregation.
type AgentProposal struct {
	AgentID  string
	TaskID   string
	Role     string
	PatchSet PatchSet
}

// AggregateProposals merges proposals from multiple agents deterministically regardless of completion order (M06).
// - Identical after-values on the same (PageID, EntityID, Kind, Field) are deduplicated with combined provenance.
// - Disjoint fields on the same entity are merged cleanly.
// - Conflicting after-values on the same target are placed into an explicit ConflictGroup (NEVER last-writer-win).
func AggregateProposals(projectID string, baseRev int64, proposals []AgentProposal) PatchSet {
	type opKey struct {
		pageID   string
		entityID string
		kind     OpKind
		field    string
	}

	// Flatten all ops and sort canonically so output is 100% independent of agent completion order.
	var all []PatchOp
	for _, prop := range proposals {
		for _, op := range prop.PatchSet.Ops {
			cp := op
			if cp.Provenance.AgentID == "" {
				cp.Provenance.AgentID = prop.AgentID
			}
			if cp.Provenance.TaskID == "" {
				cp.Provenance.TaskID = prop.TaskID
			}
			if cp.Provenance.Role == "" {
				cp.Provenance.Role = prop.Role
			}
			all = append(all, cp)
		}
	}

	sort.Slice(all, func(i, j int) bool {
		a, b := all[i], all[j]
		if a.PageID != b.PageID {
			return a.PageID < b.PageID
		}
		if a.EntityID != b.EntityID {
			return a.EntityID < b.EntityID
		}
		if a.Kind != b.Kind {
			return a.Kind < b.Kind
		}
		if a.Field != b.Field {
			return a.Field < b.Field
		}
		if string(a.AfterJSON) != string(b.AfterJSON) {
			return string(a.AfterJSON) < string(b.AfterJSON)
		}
		if a.Provenance.AgentID != b.Provenance.AgentID {
			return a.Provenance.AgentID < b.Provenance.AgentID
		}
		return a.Provenance.TaskID < b.Provenance.TaskID
	})

	buckets := make(map[opKey][]PatchOp)
	var keys []opKey
	for _, op := range all {
		// Retouch strokes and distinct added boxes don't conflict by key unless same entityID.
		k := opKey{pageID: op.PageID, entityID: op.EntityID, kind: op.Kind, field: op.Field}
		if _, exists := buckets[k]; !exists {
			keys = append(keys, k)
		}
		buckets[k] = append(buckets[k], op)
	}

	out := PatchSet{
		ProjectID:    projectID,
		BaseRevision: baseRev,
	}
	opSeq := 0
	confSeq := 0

	for _, k := range keys {
		list := buckets[k]
		// Deduplicate by exact AfterJSON while preserving combined provenance.
		dedup := make([]PatchOp, 0, len(list))
		byAfter := make(map[string]int, len(list))
		for _, op := range list {
			sig := strings.TrimSpace(string(op.AfterJSON))
			if idx, exists := byAfter[sig]; exists {
				dedup[idx].MergedFrom = append(dedup[idx].MergedFrom, op.Provenance)
			} else {
				byAfter[sig] = len(dedup)
				cp := op
				cp.MergedFrom = []Provenance{op.Provenance}
				dedup = append(dedup, cp)
			}
		}

		if len(dedup) == 1 {
			opSeq++
			dedup[0].OpID = fmt.Sprintf("agg-%04d", opSeq)
			dedup[0].Accepted = true
			out.Ops = append(out.Ops, dedup[0])
		} else {
			confSeq++
			gid := fmt.Sprintf("conf-%04d", confSeq)
			for i := range dedup {
				opSeq++
				dedup[i].OpID = fmt.Sprintf("agg-%04d", opSeq)
				dedup[i].Accepted = false // Must be chosen explicitly by the user!
				dedup[i].Conflicted = true
				dedup[i].ConflictGroup = gid
				dedup[i].ConflictReason = "multiple agents proposed differing values"
			}
			out.Conflicts = append(out.Conflicts, ConflictGroup{
				GroupID:       gid,
				PageID:        k.pageID,
				EntityID:      k.entityID,
				Field:         k.field,
				Alternatives:  dedup,
				SelectedIndex: -1,
			})
		}
	}

	out.CanonicalHash = ComputeCanonicalHash(out.Ops, out.Conflicts)
	out.PatchRef = "patch-" + out.CanonicalHash[:12]
	return out
}
