package review

import (
	"reflect"
	"testing"
)

func TestReviewPatchSetCloneOwnsEveryNestedSlice(t *testing.T) {
	op := PatchOp{OpID: "op", BeforeJSON: mustJSON("before"), AfterJSON: mustJSON("after"), MergedFrom: []Provenance{{AgentID: "a"}}}
	ps := PatchSet{PatchRef: "ref", CanonicalHash: "hash", Ops: []PatchOp{op}, Conflicts: []ConflictGroup{{GroupID: "g", SelectedIndex: -1, Alternatives: []PatchOp{op}}}}
	cp := ps.Clone()
	if !reflect.DeepEqual(ps, cp) {
		t.Fatal("clone changed the patch")
	}
	cp.Conflicts[0].SelectedIndex = 0
	for _, p := range []*PatchOp{&cp.Ops[0], &cp.Conflicts[0].Alternatives[0]} {
		if string(p.BeforeJSON) != `"before"` || p.MergedFrom[0].AgentID != "a" {
			t.Fatal("clone aliases its own alternatives")
		}
		p.Accepted = true
		p.BeforeJSON[1] = 'x'
		p.AfterJSON[1] = 'y'
		p.MergedFrom[0].AgentID = "changed"
	}
	if ps.Conflicts[0].SelectedIndex != -1 {
		t.Fatal("conflict selection leaked")
	}
	for _, p := range []PatchOp{ps.Ops[0], ps.Conflicts[0].Alternatives[0]} {
		if p.Accepted || string(p.BeforeJSON) != `"before"` || string(p.AfterJSON) != `"after"` || p.MergedFrom[0].AgentID != "a" {
			t.Fatalf("source changed: %+v", p)
		}
	}
	for _, empty := range []PatchSet{{}, {Ops: []PatchOp{}, Conflicts: []ConflictGroup{}}} {
		if !reflect.DeepEqual(empty, empty.Clone()) {
			t.Fatal("nil and empty slices must remain distinct on the wire")
		}
	}
}
