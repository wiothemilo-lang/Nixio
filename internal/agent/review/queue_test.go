package review

import (
	"errors"
	"sync"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

func TestReviewQueueOwnsInputAndReturnsIsolatedSnapshots(t *testing.T) {
	q := NewReviewQueue()
	op := PatchOp{OpID: "op", BeforeJSON: mustJSON("a"), MergedFrom: []Provenance{{AgentID: "a"}}}
	in := ReviewBatch{PatchSet: PatchSet{Ops: []PatchOp{op}, Conflicts: []ConflictGroup{{GroupID: "g", SelectedIndex: -1, Alternatives: []PatchOp{op}}}}}
	b := q.Enqueue(in)
	id := b.BatchID
	pending := q.Pending()
	for _, view := range []*ReviewBatch{&in, b, q.Get(id), q.Latest(), &pending[0]} {
		view.PatchSet.Ops[0].Accepted = true
		view.PatchSet.Ops[0].BeforeJSON[1] = 'x'
		view.PatchSet.Conflicts[0].Alternatives[0].MergedFrom[0].AgentID = "other"
		stored := q.Get(id)
		if stored.PatchSet.Ops[0].Accepted || string(stored.PatchSet.Ops[0].BeforeJSON) != `"a"` || stored.PatchSet.Conflicts[0].Alternatives[0].MergedFrom[0].AgentID != "a" {
			t.Fatal("snapshot escaped the queue")
		}
	}
}

func TestReviewQueueDiscardClearsBackingSlot(t *testing.T) {
	q := NewReviewQueue()
	b := q.Enqueue(ReviewBatch{})
	last := q.Enqueue(ReviewBatch{})
	backing := q.batches
	q.Discard(b.BatchID)
	if q.Latest().BatchID != last.BatchID || backing[1] != nil {
		t.Fatal("discard retained a hidden pointer or reordered pending batches")
	}
	q.Discard(last.BatchID)
	if backing[0] != nil {
		t.Fatal("last discarded batch still reachable")
	}
}

func TestReviewBatchRejectsReopenedSameProjectAtSameRevision(t *testing.T) {
	eng := document.NewEngine()
	s, err := eng.Open(makeReviewProject())
	if err != nil {
		t.Fatal(err)
	}
	draft := document.CloneProjectEditable(s.Project)
	draft.Pages[0].Boxes[0].Text = "proposal"
	b := &ReviewBatch{ProjectID: s.State.ProjectID, ProjectGeneration: s.State.Generation, PatchSet: BuildPatchSet(s.Project, draft, s.State.Revision, Provenance{})}
	reopened, err := eng.Open(*s.Project)
	if err != nil {
		t.Fatal(err)
	}
	if reopened.State.Generation == s.State.Generation || reopened.State.Revision != s.State.Revision {
		t.Fatal("fixture must reuse the same revision across generations")
	}
	if _, err := ApplyBatch(eng, b, s.State.ProjectID, s.State.Generation); !errors.Is(err, ErrStaleGeneration) {
		t.Fatalf("stale apply: %v", err)
	}
	// Simulate a switch after the outer fence, before the write lock.
	if _, err := applyBatchAt(eng, b, s.State); !errors.Is(err, domain.ErrStaleRevision) {
		t.Fatalf("unfenced commit: %v", err)
	}
	if got := eng.Snapshot(); got.State != reopened.State || got.Project.Pages[0].Boxes[0].Text == "proposal" {
		t.Fatal("reopened project was modified")
	}
}

func TestReviewQueueApplyRequiresCurrentUserDecisions(t *testing.T) {
	eng := document.NewEngine()
	s, err := eng.Open(makeReviewProject())
	if err != nil {
		t.Fatal(err)
	}
	draft := document.CloneProjectEditable(s.Project)
	draft.Pages[0].Boxes[0].Text = "proposal"
	q := NewReviewQueue()
	b := q.Enqueue(ReviewBatch{ProjectID: s.State.ProjectID, ProjectGeneration: s.State.Generation, PatchSet: BuildPatchSet(s.Project, draft, s.State.Revision, Provenance{})})
	op := b.PatchSet.Ops[0].OpID
	stale := q.Get(b.BatchID)
	if !q.ToggleOp(b.BatchID, op) {
		t.Fatal("reject failed")
	}
	if _, err := ApplyBatch(eng, stale, s.State.ProjectID, s.State.Generation); err == nil || eng.Snapshot().State != s.State {
		t.Fatal("a stale selection must not apply")
	}
	if !q.ToggleOp(b.BatchID, op) {
		t.Fatal("accept failed")
	}
	current := q.Get(b.BatchID)
	duplicate := q.Get(b.BatchID)
	eng.Subscribe(func(document.Snapshot) {
		if q.ToggleOp(b.BatchID, op) || q.SetAllAccepted(b.BatchID, "", false) != 0 {
			t.Error("decision accepted while applying")
		}
		if _, err := ApplyBatch(eng, duplicate, s.State.ProjectID, s.State.Generation); err == nil {
			t.Error("duplicate apply accepted")
		}
	})
	if res, err := ApplyBatch(eng, current, s.State.ProjectID, s.State.Generation); err != nil || res.Applied != 1 {
		t.Fatalf("apply: %+v %v", res, err)
	}
	if len(q.Pending()) != 0 || q.Latest() != nil || q.ToggleOp(b.BatchID, op) {
		t.Fatal("applied batch remains editable")
	}
}

func TestReviewQueueConcurrentDecisionAndApplyHaveOneWinner(t *testing.T) {
	for range 20 {
		eng := document.NewEngine()
		s, err := eng.Open(makeReviewProject())
		if err != nil {
			t.Fatal(err)
		}
		draft := document.CloneProjectEditable(s.Project)
		draft.Pages[0].Boxes[0].Text = "proposal"
		q := NewReviewQueue()
		b := q.Enqueue(ReviewBatch{ProjectID: s.State.ProjectID, ProjectGeneration: s.State.Generation, PatchSet: BuildPatchSet(s.Project, draft, s.State.Revision, Provenance{})})
		view := q.Get(b.BatchID)
		var toggled bool
		var applyErr error
		start := make(chan struct{})
		var wg sync.WaitGroup
		wg.Add(3)
		go func() { defer wg.Done(); <-start; toggled = q.ToggleOp(b.BatchID, b.PatchSet.Ops[0].OpID) }()
		go func() {
			defer wg.Done()
			<-start
			_, applyErr = ApplyBatch(eng, view, s.State.ProjectID, s.State.Generation)
		}()
		go func() { defer wg.Done(); <-start; q.Get(b.BatchID); q.Pending(); q.Latest() }()
		close(start)
		wg.Wait()
		got := eng.Snapshot()
		if toggled {
			retained := q.Get(b.BatchID)
			if !errors.Is(applyErr, domain.ErrStaleRevision) || got.State != s.State || retained == nil || retained.PatchSet.Ops[0].Accepted {
				t.Fatal("rejected decision was lost")
			}
		} else if applyErr != nil || got.Project.Pages[0].Boxes[0].Text != "proposal" || q.Get(b.BatchID) != nil {
			t.Fatalf("apply winner was not committed: %v", applyErr)
		}
	}
}

func TestReviewBatchNoOpAndMalformedTextCannotCreateHistory(t *testing.T) {
	for _, after := range []string{`"Orig 1"`, `null`, `{bad`} {
		eng := document.NewEngine()
		s, err := eng.Open(makeReviewProject())
		if err != nil {
			t.Fatal(err)
		}
		draft := document.CloneProjectEditable(s.Project)
		draft.Pages[0].Boxes[0].Text = "proposal"
		ps := BuildPatchSet(s.Project, draft, s.State.Revision, Provenance{})
		ps.Ops[0].AfterJSON = []byte(after)
		batch := &ReviewBatch{ProjectID: s.State.ProjectID, ProjectGeneration: s.State.Generation, PatchSet: ps}
		res, err := ApplyBatch(eng, batch, s.State.ProjectID, s.State.Generation)
		if !errors.Is(err, document.ErrNoOp) || res.Applied != 0 || eng.Snapshot().State != s.State || batch.Applied {
			t.Errorf("%q: no-op or invalid proposal committed: %+v %v", after, res, err)
		}
	}
}
