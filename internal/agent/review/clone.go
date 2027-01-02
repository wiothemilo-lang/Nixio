package review

import "slices"

// Clone isolates both ordinary hunks and conflicting alternatives. RawMessage
// is a byte slice; copying only PatchOp would let an observer rewrite a draft.
func (ps PatchSet) Clone() PatchSet {
	ps.Ops = cloneOps(ps.Ops)
	ps.Conflicts = slices.Clone(ps.Conflicts)
	for i := range ps.Conflicts {
		ps.Conflicts[i].Alternatives = cloneOps(ps.Conflicts[i].Alternatives)
	}
	return ps
}

func cloneOps(ops []PatchOp) []PatchOp {
	ops = slices.Clone(ops)
	for i := range ops {
		op := &ops[i]
		op.BeforeJSON = slices.Clone(op.BeforeJSON)
		op.AfterJSON = slices.Clone(op.AfterJSON)
		op.MergedFrom = slices.Clone(op.MergedFrom)
	}
	return ops
}
