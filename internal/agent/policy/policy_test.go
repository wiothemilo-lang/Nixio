package policy

import (
	"testing"
	"time"
)

func TestPolicyPrivilegeIntersectionNeverEscalates(t *testing.T) {
	parentReadOnly := FromMode(ModeAsk, false, false)
	childWantWrite := EffectivePolicy{
		Mode:           ModeApply,
		AllowEdits:     true,
		AllowDirect:    true,
		AllowWebSearch: true,
		MaxDepth:       5,
		MaxToolCalls:   100,
	}
	eff := Intersect(parentReadOnly, childWantWrite)
	if eff.AllowEdits || eff.AllowDirect || eff.AllowWebSearch || eff.Mode != ModeAsk {
		t.Fatalf("read-only parent escalated child policy: %+v", eff)
	}
	if eff.CurrentDepth != 1 || eff.MaxDepth != 1 {
		t.Fatalf("depth limit escalated: current=%d max=%d", eff.CurrentDepth, eff.MaxDepth)
	}

	// Scope & allowlist intersection
	parentScoped := FromMode(ModePropose, false, false)
	parentScoped.AllowedTools = map[string]bool{"list_boxes": true, "update_box": true}
	parentScoped.ScopedPageIDs = map[string]bool{"p1": true, "p2": true}
	childReq := EffectivePolicy{
		Mode:          ModePropose,
		AllowEdits:    true,
		AllowedTools:  map[string]bool{"update_box": true, "delete_box": true},
		ScopedPageIDs: map[string]bool{"p2": true, "p3": true},
	}
	sub := Intersect(parentScoped, childReq)
	if !sub.AllowedTools["update_box"] || sub.AllowedTools["delete_box"] || sub.AllowedTools["list_boxes"] {
		t.Fatalf("unexpected tool allowlist intersection: %+v", sub.AllowedTools)
	}
	if !sub.ScopedPageIDs["p2"] || sub.ScopedPageIDs["p1"] || sub.ScopedPageIDs["p3"] {
		t.Fatalf("unexpected page scope intersection: %+v", sub.ScopedPageIDs)
	}
}

func TestSingleUseApprovalTokenArgsMutationExpiryAndDenial(t *testing.T) {
	store := NewApprovalStore()
	now := time.Date(2026, 12, 25, 12, 0, 0, 0, time.UTC)
	store.nowFn = func() time.Time { return now }

	args := map[string]any{"boxId": "b1", "text": "Hello"}
	digest := CanonicalArgsDigest(args)
	mutatedDigest := CanonicalArgsDigest(map[string]any{"boxId": "b1", "text": "Tampered"})

	// Child cannot self-approve
	if err := store.Grant(ApprovalToken{
		TokenID: "tok-bad", RunID: "r1", AgentID: "a1", ToolName: "delete_box",
		ArgsDigest: digest, BaseRevision: 3, ExpiresAt: now.Add(time.Minute), GrantedBy: "parent-agent",
	}); err != ErrPermissionDenied {
		t.Fatalf("expected ErrPermissionDenied for non-user approver, got %v", err)
	}

	// Valid user grant
	if err := store.Grant(ApprovalToken{
		TokenID: "tok-1", RunID: "r1", AgentID: "a1", ToolName: "delete_box",
		ArgsDigest: digest, BaseRevision: 3, ExpiresAt: now.Add(time.Minute), GrantedBy: "user",
	}); err != nil {
		t.Fatal(err)
	}

	eff := FromMode(ModeApply, false, true)
	// Mutated args MUST fail
	decMut := Evaluate(Request{
		RunID: "r1", AgentID: "a1", ToolName: "delete_box", Category: CatWrite,
		Implemented: true, RequiresProject: true, Destructive: true, HasProject: true,
		ArgsDigest: mutatedDigest, BaseRevision: 3, ApprovalTokenID: "tok-1", Approvals: store,
	}, eff)
	if decMut.Allowed || decMut.Code != CodeApprovalRejected {
		t.Fatalf("expected mutated args rejection, got %+v", decMut)
	}

	// Exact args succeed ONCE
	decOK := Evaluate(Request{
		RunID: "r1", AgentID: "a1", ToolName: "delete_box", Category: CatWrite,
		Implemented: true, RequiresProject: true, Destructive: true, HasProject: true,
		ArgsDigest: digest, BaseRevision: 3, ApprovalTokenID: "tok-1", Approvals: store,
	}, eff)
	if !decOK.Allowed {
		t.Fatalf("expected valid approval to succeed, got %+v", decOK)
	}

	// Replay MUST fail (single use)
	decReplay := Evaluate(Request{
		RunID: "r1", AgentID: "a1", ToolName: "delete_box", Category: CatWrite,
		Implemented: true, RequiresProject: true, Destructive: true, HasProject: true,
		ArgsDigest: digest, BaseRevision: 3, ApprovalTokenID: "tok-1", Approvals: store,
	}, eff)
	if decReplay.Allowed || decReplay.Code != CodeApprovalRejected {
		t.Fatalf("expected replay rejection, got %+v", decReplay)
	}

	// Expired token MUST fail with APPROVAL_EXPIRED
	_ = store.Grant(ApprovalToken{
		TokenID: "tok-exp", RunID: "r1", AgentID: "a1", ToolName: "delete_box",
		ArgsDigest: digest, BaseRevision: 3, ExpiresAt: now.Add(-time.Second), GrantedBy: "user",
	})
	decExp := Evaluate(Request{
		RunID: "r1", AgentID: "a1", ToolName: "delete_box", Category: CatWrite,
		Implemented: true, RequiresProject: true, Destructive: true, HasProject: true,
		ArgsDigest: digest, BaseRevision: 3, ApprovalTokenID: "tok-exp", Approvals: store,
	}, eff)
	if decExp.Allowed || decExp.Code != CodeApprovalExpired {
		t.Fatalf("expected expired approval rejection, got %+v", decExp)
	}

	// Denied action cannot be re-approved in loop
	store.RecordDenial("r1", "delete_box", digest)
	decDenied := Evaluate(Request{
		RunID: "r1", AgentID: "a1", ToolName: "delete_box", Category: CatWrite,
		Implemented: true, RequiresProject: true, Destructive: true, HasProject: true,
		ArgsDigest: digest, BaseRevision: 3, Approved: true, Approvals: store,
	}, eff)
	if decDenied.Allowed || decDenied.Code != CodeApprovalRejected {
		t.Fatalf("expected previously denied action to stay blocked, got %+v", decDenied)
	}
}
