package document

import (
	"fmt"
	"reflect"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

func TestTimelineJumpMatchesSingleStepUndoAndRedo(t *testing.T) {
	// Each case starts at a known playhead position and follows Jump with
	// individual Undo/Redo operations, checking the remaining timeline too.
	for _, tc := range []struct {
		name  string
		start int
		end   int
		id    string
	}{
		{"head to initial boundary", 4, 0, HistoryStart},
		{"head to first retained edit", 4, 1, ""},
		{"head to middle edit", 4, 2, ""},
		{"head to previous edit", 4, 3, ""},
		{"middle to initial boundary with redo available", 2, 0, HistoryStart},
		{"middle one step back", 2, 1, ""},
		{"initial boundary to head", 0, 4, HistoryHead},
		{"initial boundary into redo", 0, 2, ""},
		{"middle to head", 2, 4, HistoryHead},
		{"middle one step forward", 2, 3, ""},
		{"same initial boundary", 0, 0, HistoryStart},
		{"same middle boundary", 2, 2, ""},
		{"same head boundary", 4, 4, HistoryHead},
		{"missing action", 2, 2, "missing-action"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := NewEngine()
			base, err := e.Open(sampleProject())
			if err != nil {
				t.Fatal(err)
			}
			names := []string{base.Project.Pages[0].Boxes[0].Text, "one", "two", "three", "four"}
			var ids []string
			for _, name := range names[1:] {
				token, _, err := e.ApplyAt(e.Snapshot().State, UpdateBoxTextCommand{PageIndex: 0, BoxID: "b1", Text: name})
				if err != nil {
					t.Fatal(err)
				}
				ids = append(ids, token.ID)
			}
			for pos := 4; pos > tc.start; pos-- {
				if _, ok := e.Undo(); !ok {
					t.Fatal("could not set initial playhead")
				}
			}
			target := tc.id
			if target == "" {
				target = ids[tc.end]
			}
			before := e.Snapshot()
			_, moved := e.Jump(target)
			if moved != (tc.start != tc.end) {
				t.Fatalf("Jump(%q) reported moved=%t", target, moved)
			}
			current := e.Snapshot()
			wantRevision := before.State.Revision
			if moved {
				wantRevision++
			}
			if current.State.Revision != wantRevision {
				t.Errorf("jump revision %d, expected %d", current.State.Revision, wantRevision)
			}
			check := func(position int) {
				t.Helper()
				s := e.Snapshot()
				gotText := s.Project.Pages[0].Boxes[0].Text
				if gotText != names[position] || s.CanUndo != (position > 0) || s.CanRedo != (position < 4) || s.State.Dirty != (position > 0) {
					t.Fatalf("position %d, text=%q undo=%t redo=%t dirty=%t", position, gotText, s.CanUndo, s.CanRedo, s.State.Dirty)
				}
			}
			check(tc.end)
			for pos := tc.end - 1; pos >= 0; pos-- {
				if _, ok := e.Undo(); !ok {
					t.Fatalf("could not undo to %d", pos)
				}
				check(pos)
			}
			for pos := 1; pos <= 4; pos++ {
				if _, ok := e.Redo(); !ok {
					t.Fatalf("could not redo to %d", pos)
				}
				check(pos)
			}
		})
	}
}

func TestOneClickUndoRejectsStaleTokensWithoutMutatingTimeline(t *testing.T) {
	for _, tc := range []struct {
		name                   string
		prep                   string
		busy, gesture, pending bool
		want                   string
	}{
		{name: "head token succeeds"},
		{name: "worker busy", busy: true, want: "busy"},
		{name: "gesture active", gesture: true, want: "gesturing"},
		{name: "uncommitted text", pending: true, want: "pending"},
		{name: "foreign document generation", prep: "reopen", want: "missing"},
		{name: "token not present", prep: "missing", want: "missing"},
		{name: "already undone", prep: "undo", want: "undone"},
		{name: "superseded by another action", prep: "edit", want: "superseded"},
		{name: "same action after undo and redo", prep: "rewind", want: "rewound"},
		{name: "subsequent grouped keystroke", prep: "group", want: "rewound"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := NewEngine()
			base, err := e.Open(sampleProject())
			if err != nil {
				t.Fatal(err)
			}
			write := func(text, group string) UndoToken {
				t.Helper()
				token, _, err := e.ApplyAt(e.Snapshot().State, UpdateBoxTextCommand{PageIndex: 0, BoxID: "b1", Text: text, Group: group})
				if err != nil {
					t.Fatal(err)
				}
				return token
			}
			token := write("draft", "typing")
			switch tc.prep {
			case "reopen":
				if _, err := e.Open(*base.Project); err != nil {
					t.Fatal(err)
				}
				write("second session", "")
			case "missing":
				token.ID = "absent"
			case "undo":
				if _, ok := e.Undo(); !ok {
					t.Fatal("setup undo failed")
				}
			case "edit":
				write("new edit", "")
			case "rewind":
				if _, ok := e.Undo(); !ok {
					t.Fatal("setup undo failed")
				}
				if _, ok := e.Redo(); !ok {
					t.Fatal("setup redo failed")
				}
			case "group":
				newToken := write("draft extended", "typing")
				if newToken.ID != token.ID {
					t.Fatal("typing did not coalesce")
				}
			}
			before := e.Snapshot()
			list := e.HistoryEntries("")
			result, after := e.UndoWithToken(token, tc.busy, tc.gesture, tc.pending)
			if result.OK != (tc.want == "") || result.Reason != tc.want {
				t.Fatalf("undo status %+v, want %q", result, tc.want)
			}
			if tc.want == "" {
				if !reflect.DeepEqual(after.Project, base.Project) || after.State.Dirty || after.CanUndo || !after.CanRedo {
					t.Fatal("accepted undo did not restore the clean prior state")
				}
			} else if !reflect.DeepEqual(before, e.Snapshot()) || !reflect.DeepEqual(list, e.HistoryEntries("")) {
				t.Fatal("rejected token changed document or timeline")
			}
		})
	}
}

func TestEvictedHistoryStartRetainsCorrectSavedBoundary(t *testing.T) {
	for _, saved := range []int{0, 1, 2, 3, 4} {
		t.Run(fmt.Sprintf("saved at edit %d", saved), func(t *testing.T) {
			e := NewEngine()
			if _, err := e.Open(sampleProject()); err != nil {
				t.Fatal(err)
			}
			e.history = NewEditHistory(2)
			for i := 0; i <= 4; i++ {
				if i > 0 {
					_, _, err := e.ApplyAt(e.Snapshot().State, UpdateBoxTextCommand{PageIndex: 0, BoxID: "b1", Text: fmt.Sprint(i)})
					if err != nil {
						t.Fatal(err)
					}
				}
				if i == saved {
					s := e.Snapshot().State
					if !e.MarkSaved(s.ProjectID, s.Generation, s.Revision) {
						t.Fatal("failed to mark save")
					}
				}
			}
			start, ok := e.Jump(HistoryStart)
			if !ok || start.Project.Pages[0].Boxes[0].Text != "2" || start.State.Dirty != (saved != 2) || start.CanUndo || !start.CanRedo {
				t.Fatalf("wrong earliest retained state: %+v", start)
			}
			head, ok := e.Jump(HistoryHead)
			if !ok || head.Project.Pages[0].Boxes[0].Text != "4" || head.State.Dirty != (saved != 4) || !head.CanUndo || head.CanRedo {
				t.Fatalf("wrong retained head: %+v", head)
			}
		})
	}
}

func TestSnapshotMetadataDoesNotAliasLiveState(t *testing.T) {
	// The renderer may share immutable scan bytes, but every field edited
	// in a document command must be private to each snapshot.
	for _, tc := range []struct {
		name string
		edit func(*domain.Project)
	}{
		{"pending dialogue", func(p *domain.Project) { p.Queue[0] = "new queue" }},
		{"settings map", func(p *domain.Project) { p.Settings["direction"] = "ltr" }},
		{"outline note", func(p *domain.Project) { p.Pages[0].Boxes[0].Script.Notes = "new note" }},
		{"balloon tail", func(p *domain.Project) { *p.Pages[0].Boxes[0].TailX = 18 }},
		{"mask rectangle", func(p *domain.Project) { p.Pages[0].Boxes[0].CleanupRect.W = .2 }},
		{"brush path", func(p *domain.Project) { p.Pages[0].RetouchStrokes[0].Points[0].X = .8 }},
		{"brush opacity", func(p *domain.Project) { *p.Pages[0].RetouchStrokes[0].Opacity = .5 }},
		{"OCR bounds", func(p *domain.Project) { p.Pages[0].Unplaced[0].Box[0] = 5 }},
		{"OCR note", func(p *domain.Project) { p.Pages[0].Unplaced[0].Script.Notes = "new OCR note" }},
		{"panel pan", func(p *domain.Project) { *p.Pages[0].ComicLayout.Panels[0].PanX = .9 }},
		{"embedded artwork name", func(p *domain.Project) { p.Pages[0].ComicLayout.Panels[0].Artwork.Name = "replacement.png" }},
		{"translation job", func(p *domain.Project) { p.Pages[0].TranslationJob.State = "done" }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p := sampleProject()
			p.Queue = []string{"queue"}
			page := &p.Pages[0]
			box := &page.Boxes[0]
			box.FillShape = "speech"
			box.Script = &domain.ScriptFields{Source: "原文", Notes: "original note"}
			box.CleanupRect = &domain.Rect{X: .1, Y: .1, W: .3, H: .2}
			opacity := .75
			page.RetouchStrokes = []domain.RetouchStroke{{Mode: "paint", Size: .02, Color: "#ffffff", Opacity: &opacity, Points: []domain.Point2D{{X: .2, Y: .3}}}}
			page.Unplaced = []domain.UnplacedLine{{ID: "ocr-1", Text: "text", Box: &[4]int{1, 2, 300, 400}, Script: &domain.ScriptFields{Notes: "original OCR note"}}}
			page.TranslationJob = &domain.TranslationJob{Kind: "translate", Signature: "fixture", State: "pending"}
			page.ComicLayout = &domain.ComicLayout{Width: 1200, Height: 1800, Panels: []domain.ComicPanel{{
				Width: 600, Height: 600, Artwork: &domain.ArtworkMeta{Name: "art.png", Type: "image/png", Size: 10},
			}}}
			e := NewEngine()
			if _, err := e.Open(p); err != nil {
				t.Fatal(err)
			}
			s := e.Snapshot()
			baseline := CloneProjectEditable(s.Project)
			tc.edit(s.Project)
			if reflect.DeepEqual(s.Project, baseline) {
				t.Fatal("test edit did not change its snapshot")
			}
			if live := e.Snapshot(); live.State != s.State || !reflect.DeepEqual(live.Project, baseline) {
				t.Fatal("editing a returned snapshot mutated the active document")
			}
		})
	}
}
