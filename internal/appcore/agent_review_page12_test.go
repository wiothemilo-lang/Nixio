package appcore

import (
	"errors"
	"fmt"
	"reflect"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/agent"
	"github.com/wiothemilo-lang/Nixio/internal/agent/review"
	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

// Native adaptation of ArturLauche's page-12 fixture in test/agent-acceptance-page12.test.js (#258).
const page12Index = 11

func stagePage12Review(t *testing.T) (*Controller, review.ReviewBatch) {
	t.Helper()
	p := makeProjectFixture(t, "")
	page := p.Pages[0]
	template := page.Boxes[0]
	p.Pages = nil
	for n := 1; n <= 13; n++ {
		pg := page
		pg.ID = fmt.Sprintf("p%d", n)
		pg.ExchangeID = fmt.Sprintf("11111111-1111-4111-8111-%012d", n)
		pg.Name = fmt.Sprintf("%02d.png", n)
		pg.Boxes = []domain.Box{}
		p.Pages = append(p.Pages, pg)
	}
	p.CurrentPage = page12Index
	for i, x := range []struct {
		id, text, font, color, align string
		size, pos                    float64
	}{
		{"b1", "お前はもう逃げられないぞ、覚悟しろよ", "Noto Sans JP", "#111111", "center", 28, .05},
		{"b2", "俺は絶対に諦めない、必ず勝つんだからな", "Noto Serif JP", "#222222", "left", 24, .35},
		{"b3", "本当にそれでいいのか、よく考えてみろよ", "Noto Sans JP", "#333333", "right", 32, .65},
		{"b4", "私のせりふは選択されていないからそのままにして", "Noto Serif JP", "#444444", "center", 20, .2},
		{"p13-box", "次のページのせりふは絶対に変わらない", "Noto Sans JP", "#000000", "center", 26, .1},
	} {
		b := template
		b.ID, b.ExchangeID = x.id, fmt.Sprintf("22222222-2222-4222-8222-%012d", i+1)
		b.Text, b.Font, b.Color, b.Align, b.Size = x.text, x.font, x.color, x.align, x.size
		b.Rect = domain.Rect{X: x.pos, Y: .1, W: .2, H: .07}
		pg := &p.Pages[page12Index]
		if x.id == "p13-box" {
			pg = &p.Pages[page12Index+1]
		}
		pg.Boxes = append(pg.Boxes, b)
	}
	c := NewController(Options{UserDataDir: t.TempDir()})
	t.Cleanup(c.Shutdown)
	s, err := c.OpenNewProject(p, true)
	if err != nil {
		t.Fatal(err)
	}
	draft := document.CloneProjectEditable(s.Project)
	exec := agent.RegistryExecutor{Reg: c.Registry, ScopedPageIDs: map[string]bool{document.PageKey(draft.Pages[page12Index]): true}, AllowedTools: map[string]bool{"update_box": true}}
	for i, text := range []string{"お前、覚悟しろ", "俺は諦めない", "それでいいのか？"} {
		box := draft.Pages[page12Index].Boxes[i]
		call := agent.ToolCall{Name: "update_box", Args: map[string]any{"boxId": document.BoxKey(box), "text": text, "size": box.Size}}
		if _, code, err := exec.Execute(t.Context(), draft, call, true, false, false, false, false); err != nil {
			t.Fatalf("shorten %s: %s %v", box.ID, code, err)
		}
	}
	prov := review.Provenance{RunID: "page12", AgentID: "translator", TaskID: "shorten"}
	ps := review.BuildPatchSet(s.Project, draft, s.State.Revision, prov)
	if !c.stageReviewIfFresh(s.State.ProjectID, s.State.Generation, s.State.Revision, prov.RunID, "Shorten dialogue", ps, nil) {
		t.Fatal("failed to stage page 12")
	}
	pending := c.PendingReviewBatches()
	if len(pending) != 1 || len(pending[0].PatchSet.Ops) != 3 {
		t.Fatalf("expected one batch of three edits: %+v", pending)
	}
	for _, op := range pending[0].PatchSet.Ops {
		if op.PageID != document.PageKey(s.Project.Pages[page12Index]) || op.Field != "text" || op.Provenance != prov {
			t.Fatalf("wrong target or provenance: %+v", op)
		}
	}
	return c, pending[0]
}

func TestPage12ReviewAcceptTwoRejectOneSwitchPageAndUndoOnce(t *testing.T) {
	c, b := stagePage12Review(t)
	initial := c.Snapshot()
	for _, op := range b.PatchSet.Ops {
		if op.EntityID == document.BoxKey(initial.Project.Pages[page12Index].Boxes[2]) && !c.ToggleReviewOp(b.BatchID, op.OpID) {
			t.Fatal("cannot reject b3")
		}
	}
	if !reflect.DeepEqual(initial.Project, c.Snapshot().Project) {
		t.Fatal("selecting rows changed live text")
	}
	before, err := c.SelectPage(page12Index + 1)
	if err != nil {
		t.Fatal(err)
	}
	res, err := c.ApplyReviewBatch(b.BatchID)
	if err != nil || res.Applied != 2 || res.SkippedRejected != 1 || res.Conflicted != 0 {
		t.Fatalf("apply: %+v %v", res, err)
	}
	want := document.CloneProjectEditable(before.Project)
	want.Pages[page12Index].Boxes[0].Text = "お前、覚悟しろ"
	want.Pages[page12Index].Boxes[1].Text = "俺は諦めない"
	after := c.Snapshot()
	if !reflect.DeepEqual(after.Project, want) || after.State.Revision != before.State.Revision+1 {
		t.Fatal("commit changed unrelated content, formatting, selection or revision")
	}
	if _, err := c.ApplyReviewBatch(b.BatchID); !errors.Is(err, document.ErrNoOp) {
		t.Fatalf("replay: %v", err)
	}
	if undone, ok := c.UndoEdit(); !ok || !reflect.DeepEqual(undone.Project, before.Project) {
		t.Fatal("one Undo must restore both accepted boxes")
	}
	if _, ok := c.UndoEdit(); ok {
		t.Fatal("unexpected extra undo entry")
	}
}

func TestPage12ReviewPreservesManualLockedAndReplacedDocuments(t *testing.T) {
	for _, scenario := range []string{"manual", "locked", "rejected", "new-project", "reopen"} {
		t.Run(scenario, func(t *testing.T) {
			c, b := stagePage12Review(t)
			start := c.Snapshot()
			switch scenario {
			case "manual", "locked":
				if scenario == "manual" {
					c.SetReviewScopeAccepted(b.BatchID, "", false)
					for _, op := range b.PatchSet.Ops {
						if op.EntityID == document.BoxKey(start.Project.Pages[page12Index].Boxes[0]) {
							c.ToggleReviewOp(b.BatchID, op.OpID)
						}
					}
				}
				_, _, err := c.ApplyEdit(start.State, document.FuncCommand{Fn: func(p *domain.Project) error {
					pg := &p.Pages[page12Index]
					if scenario == "manual" {
						pg.Boxes[0].Text = "手動編集"
					} else {
						pg.Layers = domain.DefaultLayers()
						for i := range pg.Layers {
							if pg.Layers[i].Kind == domain.LayerText {
								pg.Layers[i].Locked = true
							}
						}
					}
					return nil
				}})
				if err != nil {
					t.Fatal(err)
				}
			case "rejected":
				if c.SetReviewScopeAccepted(b.BatchID, "", false) != 3 {
					t.Fatal("expected three rejected rows")
				}
			default:
				replacement := document.CloneProjectEditable(start.Project)
				if scenario == "new-project" {
					replacement.ProjectID = "99999999-9999-4999-8999-999999999999"
				}
				if _, err := c.OpenNewProject(*replacement, true); err != nil {
					t.Fatal(err)
				}
			}
			before := c.Snapshot()
			history := c.HistoryEntries("")
			res, err := c.ApplyReviewBatch(b.BatchID)
			if !errors.Is(err, document.ErrNoOp) || res.Applied != 0 {
				t.Fatalf("unexpected apply result: %+v, %v", res, err)
			}
			if scenario == "manual" && res.Conflicted != 1 || scenario == "locked" && res.Conflicted != 3 || scenario == "rejected" && res.SkippedRejected != 3 {
				t.Fatalf("wrong disposition: %+v", res)
			}
			after := c.Snapshot()
			if !reflect.DeepEqual(before, after) || !reflect.DeepEqual(history, c.HistoryEntries("")) {
				t.Fatal("blocked apply changed the document or history")
			}
		})
	}
}
