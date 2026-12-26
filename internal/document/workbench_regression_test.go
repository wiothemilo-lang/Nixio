package document

import (
	"errors"
	"math"
	"reflect"
	"sync"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

func TestApplyAtRejectsStaleScopes(t *testing.T) {
	for _, name := range []string{"wrong project", "wrong generation", "future revision", "negative revision", "reopened same document", "undo returns same content"} {
		t.Run(name, func(t *testing.T) {
			engine := NewEngine()
			base, err := engine.Open(sampleProject())
			if err != nil {
				t.Fatal(err)
			}
			expected := base.State
			switch name {
			case "wrong project":
				expected.ProjectID = NewPageID()
			case "wrong generation":
				expected.Generation++
			case "future revision":
				expected.Revision++
			case "negative revision":
				expected.Revision = -1
			case "reopened same document":
				if _, err := engine.Open(*base.Project); err != nil {
					t.Fatal(err)
				}
			case "undo returns same content":
				_, _, err := engine.ApplyAt(expected, UpdateBoxTextCommand{PageIndex: 0, BoxID: "b1", Text: "temp"})
				if err != nil {
					t.Fatal(err)
				}
				if _, ok := engine.Undo(); !ok {
					t.Fatal("undo rejected")
				}
			}
			before := engine.Snapshot()
			cmd := FuncCommand{Fn: func(*domain.Project) error {
				t.Fatal("stale operation reached Execute")
				return nil
			}}
			if _, _, err := engine.ApplyAt(expected, cmd); !errors.Is(err, domain.ErrStaleRevision) {
				t.Fatalf("expected stale revision, got %v", err)
			}
			if after := engine.Snapshot(); !reflect.DeepEqual(before, after) {
				t.Fatal("rejected command changed document or history")
			}
		})
	}
}

func TestApplyAtConcurrentWriters(t *testing.T) {
	engine := NewEngine()
	base, err := engine.Open(sampleProject())
	if err != nil {
		t.Fatal(err)
	}
	start := make(chan struct{})
	results := make(chan error, 2)
	var writers sync.WaitGroup
	for _, line := range []string{"editor", "worker"} {
		writers.Add(1)
		go func() {
			defer writers.Done()
			<-start
			_, _, err := engine.ApplyAt(base.State, UpdateBoxTextCommand{PageIndex: 0, BoxID: "b1", Text: line})
			results <- err
		}()
	}
	close(start)
	writers.Wait()
	close(results)
	successes, stale := 0, 0
	for err := range results {
		switch {
		case err == nil:
			successes++
		case errors.Is(err, domain.ErrStaleRevision):
			stale++
		default:
			t.Fatal(err)
		}
	}
	if current := engine.Snapshot(); successes != 1 || stale != 1 || current.State.Revision != base.State.Revision+1 {
		t.Fatalf("successes=%d stale=%d revision=%d", successes, stale, current.State.Revision)
	}
	if undone, ok := engine.Undo(); !ok || undone.CanUndo || undone.State.Dirty || !reflect.DeepEqual(undone.Project, base.Project) {
		t.Fatal("undo did not restore the only committed edit")
	}
}

func TestEditorRejectsInvalidGeometryAndOpacity(t *testing.T) {
	for _, tc := range []struct {
		name string
		cmd  Command
	}{
		{"NaN x", MoveResizeBoxCommand{PageIndex: 0, BoxID: "b1", Rect: domain.Rect{X: math.NaN(), W: .2, H: .2}}},
		{"infinite width", MoveResizeBoxCommand{PageIndex: 0, BoxID: "b1", Rect: domain.Rect{W: math.Inf(1), H: .2}}},
		{"zero height", MoveResizeBoxCommand{PageIndex: 0, BoxID: "b1", Rect: domain.Rect{W: .2}}},
		{"right overflow", MoveResizeBoxCommand{PageIndex: 0, BoxID: "b1", Rect: domain.Rect{X: .9, W: .2, H: .2}}},
		{"bottom overflow", MoveResizeBoxCommand{PageIndex: 0, BoxID: "b1", Rect: domain.Rect{Y: .9, W: .2, H: .2}}},
		{"NaN angle", RotateBoxCommand{PageIndex: 0, BoxID: "b1", Rotation: math.NaN()}},
		{"positive infinite angle", RotateBoxCommand{PageIndex: 0, BoxID: "b1", Rotation: math.Inf(1)}},
		{"negative infinite angle", RotateBoxCommand{PageIndex: 0, BoxID: "b1", Rotation: math.Inf(-1)}},
		{"NaN opacity", SetLayerOpacityCommand{PageIndex: 0, LayerIndex: 2, Opacity: math.NaN()}},
		{"negative infinite opacity", SetLayerOpacityCommand{PageIndex: 0, LayerIndex: 2, Opacity: math.Inf(-1)}},
		{"positive infinite opacity", SetLayerOpacityCommand{PageIndex: 0, LayerIndex: 2, Opacity: math.Inf(1)}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			engine := NewEngine()
			base, err := engine.Open(sampleProject())
			if err != nil {
				t.Fatal(err)
			}
			if _, _, err := engine.ApplyAt(base.State, tc.cmd); err == nil {
				t.Fatal("accepted invalid numeric input")
			}
			if after := engine.Snapshot(); !reflect.DeepEqual(after, base) {
				t.Fatal("rejected input dirtied the document")
			}
		})
	}
}

func TestPageMoveKeepsActivePageAndContent(t *testing.T) {
	for _, tc := range []struct {
		name              string
		from, to, current int
		order             string
	}{
		{"move selected first to last", 0, 2, 0, "bca"},
		{"move selected last to first", 2, 0, 2, "cab"},
		{"shift active page left", 0, 2, 1, "bca"},
		{"shift active page right", 2, 0, 1, "cab"},
		{"active before range", 1, 2, 0, "acb"},
		{"active after range", 1, 0, 2, "bac"},
		{"same index", 1, 1, 1, "abc"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			engine := NewEngine()
			project := sampleProject()
			example := project.Pages[0]
			project.Pages = nil
			for _, id := range []string{"a", "b", "c"} {
				page := example
				page.ID = id
				page.Boxes = append([]domain.Box(nil), example.Boxes...)
				page.Boxes[0].ID, page.Boxes[0].Text = "box-"+id, "text-"+id
				project.Pages = append(project.Pages, page)
			}
			project.CurrentPage = tc.current
			base, err := engine.Open(project)
			if err != nil {
				t.Fatal(err)
			}
			moving := base.Project.Pages[tc.from].ID
			_, after, err := engine.ApplyAt(base.State, MovePageCommand{From: tc.from, To: tc.to, PageID: moving})
			if err != nil {
				t.Fatal(err)
			}
			for i, id := range tc.order {
				page := after.Project.Pages[i]
				if page.ID != string(id) || page.Boxes[0].Text != "text-"+string(id) {
					t.Fatalf("page %d lost order or content: %+v", i, page)
				}
			}
			if after.Project.Pages[after.Project.CurrentPage].ID != base.Project.Pages[tc.current].ID {
				t.Fatal("view switched to a different page")
			}
			if tc.from == tc.to {
				if after.State != base.State || after.CanUndo {
					t.Fatal("no-op created history")
				}
				return
			}
			if undone, ok := engine.Undo(); !ok || undone.State.Dirty || !reflect.DeepEqual(undone.Project, base.Project) {
				t.Fatal("undo did not restore page order and selection")
			}
			if redone, ok := engine.Redo(); !ok || !redone.State.Dirty || !reflect.DeepEqual(redone.Project, after.Project) {
				t.Fatal("redo did not restore the move")
			}
		})
	}
}
