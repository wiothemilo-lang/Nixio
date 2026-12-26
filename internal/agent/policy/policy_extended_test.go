package policy

import (
	"errors"
	"testing"
	"time"
)

func TestPolicyModeMatrixExhaustive(t *testing.T) {
	modes := []Mode{ModeAsk, ModePlan, ModePropose, ModeApply}
	for _, m := range modes {
		eff := FromMode(m, false, m == ModeApply)
		readDec := Evaluate(Request{Implemented: true, ToolName: "list_boxes", Category: CatRead, HasProject: true, RequiresProject: true}, eff)
		if !readDec.Allowed {
			t.Fatalf("mode %s should allow read tool, got %+v", m, readDec)
		}
		writeDec := Evaluate(Request{Implemented: true, ToolName: "update_box", Category: CatWrite, HasProject: true, RequiresProject: true}, eff)
		switch m {
		case ModeAsk, ModePlan:
			if writeDec.Allowed {
				t.Fatalf("mode %s must deny write tool", m)
			}
		case ModePropose, ModeApply:
			if !writeDec.Allowed {
				t.Fatalf("mode %s must allow non-destructive write tool, got %+v", m, writeDec)
			}
		}
	}
}

func TestPolicyIntersectNeverEscalatesAllowEdits(t *testing.T) {
	parent := FromMode(ModeAsk, false, false)
	childReq := FromMode(ModeApply, true, true)
	eff := Intersect(parent, childReq)
	if eff.AllowEdits || eff.AllowDirect || eff.AllowWebSearch || eff.AllowImageUpload {
		t.Fatalf("child escalated privileges from read-only parent: %+v", eff)
	}
	if eff.CurrentDepth != parent.CurrentDepth+1 {
		t.Fatalf("expected depth increment, got %d", eff.CurrentDepth)
	}
}

func TestPolicyIntersectNeverEscalatesAllowDirectOrNetwork(t *testing.T) {
	parent := FromMode(ModePropose, false, false)
	childReq := EffectivePolicy{
		Mode:             ModeApply,
		AllowEdits:       true,
		AllowDirect:      true,
		AllowWebSearch:   true,
		AllowImageUpload: true,
	}
	eff := Intersect(parent, childReq)
	if !eff.AllowEdits {
		t.Fatalf("propose parent + edit child should retain AllowEdits")
	}
	if eff.AllowDirect || eff.AllowWebSearch || eff.AllowImageUpload {
		t.Fatalf("child escalated direct/web/imageUpload beyond parent: %+v", eff)
	}
}

func TestPolicyIntersectToolAllowlistStrictSubset(t *testing.T) {
	parent := FromMode(ModePropose, false, false)
	parent.AllowedTools = map[string]bool{"list_boxes": true, "update_box": true}
	childReq := EffectivePolicy{
		AllowEdits:   true,
		AllowedTools: map[string]bool{"update_box": true, "delete_box": true},
	}
	eff := Intersect(parent, childReq)
	if !eff.AllowedTools["update_box"] {
		t.Fatalf("expected shared tool update_box to remain allowed")
	}
	if eff.AllowedTools["delete_box"] || eff.AllowedTools["list_boxes"] {
		t.Fatalf("expected strict intersection {update_box}, got %+v", eff.AllowedTools)
	}
	dec := Evaluate(Request{Implemented: true, ToolName: "delete_box", Category: CatWrite, HasProject: true}, eff)
	if dec.Allowed || dec.Code != CodePermissionDenied {
		t.Fatalf("expected delete_box denied outside intersection, got %+v", dec)
	}
}

func TestPolicyIntersectPageScopeStrictSubset(t *testing.T) {
	parent := FromMode(ModePropose, false, false)
	parent.ScopedPageIDs = map[string]bool{"p1": true, "p2": true}
	childReq := EffectivePolicy{
		AllowEdits:    true,
		ScopedPageIDs: map[string]bool{"p2": true, "p3": true},
	}
	eff := Intersect(parent, childReq)
	if !eff.ScopedPageIDs["p2"] || eff.ScopedPageIDs["p1"] || eff.ScopedPageIDs["p3"] {
		t.Fatalf("expected strict page scope intersection {p2}, got %+v", eff.ScopedPageIDs)
	}
	dAllow := Evaluate(Request{Implemented: true, ToolName: "update_box", Category: CatWrite, TargetPageID: "p2"}, eff)
	if !dAllow.Allowed {
		t.Fatalf("expected p2 allowed, got %+v", dAllow)
	}
	dDeny := Evaluate(Request{Implemented: true, ToolName: "update_box", Category: CatWrite, TargetPageID: "p3"}, eff)
	if dDeny.Allowed {
		t.Fatalf("expected out-of-scope page p3 denied")
	}
}

func TestPolicyIntersectDisabledToolsUnion(t *testing.T) {
	parent := FromMode(ModePropose, false, false)
	parent.DisabledTools = map[string]bool{"delete_box": true}
	childReq := EffectivePolicy{
		AllowEdits:    true,
		DisabledTools: map[string]bool{"remove_layer": true},
	}
	eff := Intersect(parent, childReq)
	if !eff.DisabledTools["delete_box"] || !eff.DisabledTools["remove_layer"] {
		t.Fatalf("expected union of disabled tools, got %+v", eff.DisabledTools)
	}
}

func TestPolicyIntersectMaxDepthAndMaxToolCallsTakeMinimum(t *testing.T) {
	parent := FromMode(ModePropose, false, false)
	parent.MaxDepth = 2
	parent.MaxToolCalls = 30
	childReq := EffectivePolicy{
		AllowEdits:   true,
		MaxDepth:     5,
		MaxToolCalls: 10,
	}
	eff := Intersect(parent, childReq)
	if eff.MaxDepth != 2 {
		t.Fatalf("child must not raise MaxDepth above parent 2, got %d", eff.MaxDepth)
	}
	if eff.MaxToolCalls != 10 {
		t.Fatalf("expected tighter child MaxToolCalls 10, got %d", eff.MaxToolCalls)
	}
}

func TestPolicyApprovalStoreRejectsNonUserApprover(t *testing.T) {
	store := NewApprovalStore()
	for _, actor := range []string{"", "agent", "coordinator", "child-1", "system"} {
		err := store.Grant(ApprovalToken{
			TokenID:    "tok-" + actor,
			RunID:      "run-1",
			AgentID:    "ag-1",
			ToolName:   "delete_box",
			ArgsDigest: CanonicalArgsDigest(map[string]any{"boxId": "b1"}),
			ExpiresAt:  time.Now().Add(time.Minute),
			GrantedBy:  actor,
		})
		if err == nil {
			t.Fatalf("expected non-user GrantedBy=%q to be rejected", actor)
		}
	}
}

func TestPolicyApprovalStoreRejectsMutatedArgsDigest(t *testing.T) {
	store := NewApprovalStore()
	origDigest := CanonicalArgsDigest(map[string]any{"boxId": "b1"})
	mutDigest := CanonicalArgsDigest(map[string]any{"boxId": "b2"})
	if err := store.Grant(ApprovalToken{
		TokenID:      "tok-mut",
		RunID:        "run-1",
		AgentID:      "ag-1",
		ToolName:     "delete_box",
		ArgsDigest:   origDigest,
		BaseRevision: 3,
		ExpiresAt:    time.Now().Add(time.Minute),
		GrantedBy:    "user",
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := store.Consume("tok-mut", "run-1", "ag-1", "delete_box", mutDigest, 3); err == nil {
		t.Fatalf("expected mutated args digest to be rejected")
	}
}

func TestPolicyApprovalStoreRejectsExpiredAndReplayToken(t *testing.T) {
	store := NewApprovalStore()
	dig := CanonicalArgsDigest(map[string]any{"boxId": "b1"})
	// Expired token
	_ = store.Grant(ApprovalToken{
		TokenID:    "tok-exp",
		RunID:      "run-1",
		AgentID:    "ag-1",
		ToolName:   "delete_box",
		ArgsDigest: dig,
		ExpiresAt:  time.Now().Add(-time.Second),
		GrantedBy:  "user",
	})
	if _, err := store.Consume("tok-exp", "run-1", "ag-1", "delete_box", dig, 1); !errors.Is(err, ErrApprovalExpired) {
		t.Fatalf("expected ErrApprovalExpired, got %v", err)
	}

	// Single-use replay rejection
	_ = store.Grant(ApprovalToken{
		TokenID:    "tok-once",
		RunID:      "run-1",
		AgentID:    "ag-1",
		ToolName:   "delete_box",
		ArgsDigest: dig,
		ExpiresAt:  time.Now().Add(time.Minute),
		GrantedBy:  "user",
	})
	if _, err := store.Consume("tok-once", "run-1", "ag-1", "delete_box", dig, 1); err != nil {
		t.Fatalf("first consume should succeed: %v", err)
	}
	if _, err := store.Consume("tok-once", "run-1", "ag-1", "delete_box", dig, 1); err == nil {
		t.Fatalf("second consume (replay) must fail")
	}
}

func TestPolicyApprovalStoreDenialBlocksReAsking(t *testing.T) {
	store := NewApprovalStore()
	dig := CanonicalArgsDigest(map[string]any{"boxId": "b1"})
	store.RecordDenial("run-1", "delete_box", dig)
	if !store.IsDenied("run-1", "delete_box", dig) {
		t.Fatalf("expected denial to be recorded")
	}
	if store.IsDenied("run-2", "delete_box", dig) {
		t.Fatalf("denial must remain scoped to run-1")
	}
}

func TestPolicyWebTaintedWriteRequiresApprovalEvenInProposeMode(t *testing.T) {
	eff := FromMode(ModePropose, true, false)
	dec := Evaluate(Request{
		Implemented: true,
		ToolName:    "update_box",
		Category:    CatWrite,
		HasProject:  true,
		WebTainted:  true,
	}, eff)
	if dec.Allowed || !dec.NeedsApproval || dec.Code != CodeApprovalRejected {
		t.Fatalf("expected web-tainted write to require explicit approval, got %+v", dec)
	}
}
