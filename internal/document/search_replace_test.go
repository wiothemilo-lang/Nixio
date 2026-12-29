package document

import (
	"context"
	"errors"
	"strconv"
	"strings"
	"testing"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

func searchFixture(t *testing.T) (*Engine, Snapshot) {
	t.Helper()
	p := sampleProject()
	for i := range 3 {
		pg := p.Pages[0]
		pg.ID = "page-" + strconv.Itoa(i)
		b := pg.Boxes[0]
		b.ID = "box-" + strconv.Itoa(i)
		b.Text = "MÈO. mèo. 猫"
		b.Script = &domain.ScriptFields{Source: "猫と猫", Notes: "猫?", Speaker: "A", Status: "draft"}
		pg.Boxes = []domain.Box{b}
		if i == 2 {
			pg.Layers = domain.DefaultLayers()
			pg.Layers[2].Locked = true
		}
		p.Pages = append(p.Pages, pg)
	}
	p.Pages = p.Pages[1:]
	e := NewEngine()
	s, err := e.Open(p)
	if err != nil {
		t.Fatal(err)
	}
	return e, s
}

func searchPlan(t *testing.T, s Snapshot, q SearchQuery) *SearchPreview {
	t.Helper()
	plan, err := PreviewSearchReplace(t.Context(), s, q)
	if err != nil {
		t.Fatal(err)
	}
	return plan
}

func TestSearchReplaceSelectedUnicodeAndHistory(t *testing.T) {
	e, s := searchFixture(t)
	q := SearchQuery{Scope: SearchTranslation, Pattern: "mèo.", Replacement: "$1"}
	plan := searchPlan(t, s, q)
	h := plan.Hits()
	if len(h) != 2 || plan.SkippedLocked() != 1 || h[0].Matches != 2 || h[0].After != "$1 $1 猫" || h[1].PageIndex != 1 || h[1].BoxID != "box-1" {
		t.Fatalf("unexpected preview: %+v", h)
	}
	q.CaseSensitive = true
	if got := searchPlan(t, s, q).Hits()[0].After; got != "MÈO. $1 猫" {
		t.Fatal(got)
	}
	h[0].After, h[0].BoxID = "tampered", "box-1"
	selected := []int{0, 1}
	cmd, err := plan.Command(t.Context(), selected)
	if err != nil {
		t.Fatal(err)
	}
	selected[0] = 1
	if _, err := e.SetCurrentPage(2); err != nil {
		t.Fatal(err)
	}
	_, after, err := e.ApplyAt(plan.Base(), cmd)
	if err != nil || after.State.Revision != s.State.Revision+1 {
		t.Fatalf("apply: %v %+v", err, after.State)
	}
	check := func(snap Snapshot, changed bool) {
		t.Helper()
		for i, pg := range snap.Project.Pages {
			want := "MÈO. mèo. 猫"
			if changed && i < 2 {
				want = "$1 $1 猫"
			}
			if pg.Boxes[0].Text != want || *pg.Boxes[0].Script != *s.Project.Pages[i].Boxes[0].Script {
				t.Fatalf("page %d: %+v", i, pg.Boxes[0])
			}
		}
	}
	check(after, true)
	if _, _, err := e.ApplyAt(plan.Base(), cmd); !errors.Is(err, domain.ErrStaleRevision) {
		t.Fatalf("replay: %v", err)
	}
	u, ok := e.Undo()
	if !ok || u.CanUndo {
		t.Fatal("expected one undo")
	}
	check(u, false)
	r, ok := e.Redo()
	if !ok || r.CanRedo {
		t.Fatal("expected one redo")
	}
	check(r, true)
	if _, err := e.Open(*s.Project); err != nil {
		t.Fatal(err)
	}
	if _, _, err := e.ApplyAt(plan.Base(), cmd); !errors.Is(err, domain.ErrStaleRevision) {
		t.Fatalf("reopened generation: %v", err)
	}
}

func TestSearchReplaceScriptScopeAndSubset(t *testing.T) {
	for _, scope := range []SearchScope{SearchSource, SearchNotes} {
		e, s := searchFixture(t)
		plan := searchPlan(t, s, SearchQuery{Scope: scope, Regex: true, Pattern: `猫[?]?`, Replacement: "犬"})
		cmd, err := plan.Command(t.Context(), []int{1})
		if err != nil {
			t.Fatal(err)
		}
		_, out, err := e.ApplyAt(plan.Base(), cmd)
		if err != nil {
			t.Fatal(err)
		}
		for i, pg := range out.Project.Pages {
			want := *s.Project.Pages[i].Boxes[0].Script
			if i == 1 && scope == SearchSource {
				want.Source = "犬と犬"
			} else if i == 1 {
				want.Notes = "犬"
			}
			if *pg.Boxes[0].Script != want || pg.Boxes[0].Text != "MÈO. mèo. 猫" {
				t.Fatalf("scope %s leaked on page %d", scope, i)
			}
		}
	}
}

func TestSearchReplaceMissingScriptPreservesEffectiveSource(t *testing.T) {
	_, s := searchFixture(t)
	s.Project.Pages[0].Boxes[0].Script = nil
	b := &s.Project.Pages[1].Boxes[0]
	b.Script = nil
	b.TranslationStamp = &domain.TranslationStamp{Hash: "12345678", Source: "原文", Output: b.Text, Terms: [][2]string{}}
	for _, scope := range []SearchScope{SearchNotes, SearchSource} {
		p := CloneProjectEditable(s.Project)
		plan := searchPlan(t, s, SearchQuery{Scope: scope, Pattern: `^`, Regex: true, Replacement: "注"})
		cmd, err := plan.Command(t.Context(), []int{0, 1})
		if err != nil {
			t.Fatal(err)
		}
		if err := cmd.Execute(p); err != nil {
			t.Fatal(err)
		}
		for i, src := range []string{"MÈO. mèo. 猫", "原文"} {
			box := p.Pages[i].Boxes[0]
			want := domain.ScriptFields{Source: src, Status: "draft"}
			if i == 1 {
				want.Status = "translated"
			}
			if scope == SearchNotes {
				want.Notes = "注"
			} else {
				want.Source = "注" + src
			}
			if box.Script == nil || *box.Script != want || box.Text != b.Text || (i == 1 && box.TranslationStamp.Source != "原文") {
				t.Fatalf("%s page %d: got %+v want %+v", scope, i, box.Script, want)
			}
		}
	}
}

func TestSearchReplaceRejectsRetargetAndPartialWrites(t *testing.T) {
	_, s := searchFixture(t)
	plan := searchPlan(t, s, SearchQuery{Scope: SearchTranslation, Pattern: "猫", Replacement: "犬"})
	cmd, err := plan.Command(t.Context(), []int{0, 1})
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		change func(*domain.Page)
		want   error
	}{
		{func(pg *domain.Page) { pg.ID = "replaced" }, domain.ErrStaleRevision},
		{func(pg *domain.Page) { pg.Boxes[0].ID = "replaced" }, domain.ErrStaleRevision},
		{func(pg *domain.Page) { pg.Boxes[0].Text += "!" }, domain.ErrStaleRevision},
		{func(pg *domain.Page) { pg.Boxes = append(pg.Boxes, pg.Boxes[0]) }, ErrDuplicateID},
		{func(pg *domain.Page) { pg.Layers = domain.DefaultLayers(); pg.Layers[2].Locked = true }, domain.ErrLayerLocked},
	} {
		p := CloneProjectEditable(s.Project)
		tc.change(&p.Pages[1])
		if err := cmd.Execute(p); !errors.Is(err, tc.want) || p.Pages[0].Boxes[0].Text != "MÈO. mèo. 猫" {
			t.Fatalf("expected atomic failure %v, got %v", tc.want, err)
		}
	}
}

func TestSearchReplaceCancelAndNoOp(t *testing.T) {
	e, s := searchFixture(t)
	q := SearchQuery{Scope: SearchTranslation, Pattern: "猫", Replacement: "猫"}
	ctx, cancel := context.WithCancel(t.Context())
	plan := searchPlan(t, s, q)
	for _, ids := range [][]int{{-1}, {2}, {0, 0}} {
		if _, err := plan.Command(ctx, ids); !errors.Is(err, ErrSearchSelection) {
			t.Fatalf("selection %v: %v", ids, err)
		}
	}
	for _, ids := range [][]int{nil, {1}} {
		cmd, err := plan.Command(ctx, ids)
		if err != nil {
			t.Fatal(err)
		}
		if _, out, err := e.ApplyAt(plan.Base(), cmd); err != nil || out.State != s.State || out.CanUndo {
			t.Fatalf("no-op: %v %+v", err, out.State)
		}
	}
	q.Replacement = "犬"
	cmd, err := searchPlan(t, s, q).Command(ctx, []int{0})
	if err != nil {
		t.Fatal(err)
	}
	cancel()
	if _, err := PreviewSearchReplace(ctx, s, q); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
	if _, _, err := e.ApplyAt(s.State, cmd); !errors.Is(err, context.Canceled) || e.Snapshot().State != s.State {
		t.Fatal(err)
	}
}

func TestSearchReplaceLimitsAndInvalidPatterns(t *testing.T) {
	_, s := searchFixture(t)
	for _, tc := range []struct {
		q    SearchQuery
		want error
	}{
		{SearchQuery{Pattern: "猫"}, ErrSearchScope},
		{SearchQuery{Scope: SearchNotes}, ErrSearchPattern},
		{SearchQuery{Scope: SearchSource, Pattern: "(?=猫)", Regex: true}, ErrSearchPattern},
		{SearchQuery{Scope: SearchNotes, Pattern: "猫", Replacement: strings.Repeat("日", 1000)}, ErrSearchLimit},
		{SearchQuery{Scope: SearchTranslation, Pattern: "猫", Replacement: "\xff"}, ErrSearchEncoding},
	} {
		if plan, err := PreviewSearchReplace(t.Context(), s, tc.q); !errors.Is(err, tc.want) || plan != nil {
			t.Fatalf("want %v, got %v", tc.want, err)
		}
	}
	q := SearchQuery{Scope: SearchTranslation, Pattern: "猫", Replacement: strings.Repeat("日", 16000)}
	s.Project.Pages[0].Boxes[0].Text = strings.Repeat("猫", 16000)
	if _, err := PreviewSearchReplace(t.Context(), s, q); !errors.Is(err, ErrSearchLimit) {
		t.Fatal(err)
	}
	q.Replacement = "x"
	s.Project.Pages = s.Project.Pages[:1]
	pg := &s.Project.Pages[0]
	pg.Boxes[0].Text = "猫"
	for i := 1; i < SearchMaxHits; i++ {
		b := pg.Boxes[0]
		b.ID = strconv.Itoa(i)
		pg.Boxes = append(pg.Boxes, b)
	}
	if got := len(searchPlan(t, s, q).Hits()); got != SearchMaxHits {
		t.Fatal(got)
	}
	pg.Boxes = append(pg.Boxes, domain.Box{ID: "extra", Text: "猫"})
	if plan, err := PreviewSearchReplace(t.Context(), s, q); !errors.Is(err, ErrSearchLimit) || plan != nil {
		t.Fatal(err)
	}
	s.Project.Pages = make([]domain.Page, domain.ProjectPageLimit+1)
	if _, err := PreviewSearchReplace(t.Context(), s, q); !errors.Is(err, ErrSearchLimit) {
		t.Fatal(err)
	}
}

func TestSearchReplaceBoundedPreviewAndZeroWidth(t *testing.T) {
	_, s := searchFixture(t)
	s.Project.Pages = s.Project.Pages[:1]
	pg := &s.Project.Pages[0]
	pg.Boxes[0].Text = "猫ế"
	q := SearchQuery{Scope: SearchTranslation, Pattern: `(?:)`, Regex: true, Replacement: "!"}
	if h := searchPlan(t, s, q).Hits(); len(h) != 1 || h[0].After != "!猫!ế!" || h[0].Matches != 3 {
		t.Fatalf("zero width: %+v", h)
	}
	q.Pattern = strings.Repeat("x", SearchMaxPatternBytes+1)
	if _, err := PreviewSearchReplace(t.Context(), s, q); !errors.Is(err, ErrSearchLimit) {
		t.Fatal(err)
	}
	q.Pattern = strings.Repeat("()", 17)
	if _, err := PreviewSearchReplace(t.Context(), s, q); !errors.Is(err, ErrSearchLimit) {
		t.Fatalf("capture-heavy empty matches accepted: %v", err)
	}
	q.Pattern = "^"
	q.Replacement = strings.Repeat("𠮷", 16000)
	pg.Boxes[0].Text = ""
	if got := searchPlan(t, s, q).Hits()[0].After; got != q.Replacement {
		t.Fatal("valid maximum replacement rejected")
	}
	for i := 1; i <= SearchMaxBytes/len(q.Replacement); i++ {
		pg.Boxes = append(pg.Boxes, domain.Box{ID: strconv.Itoa(i)})
	}
	if plan, err := PreviewSearchReplace(t.Context(), s, q); plan != nil || !errors.Is(err, ErrSearchLimit) {
		t.Fatalf("partial preview or missing byte limit: %v", err)
	}
	q.Pattern = "absent"
	q.Replacement = ""
	for i := range pg.Boxes {
		pg.Boxes[i].Text = strings.Repeat("𠮷", 16000)
	}
	if _, err := PreviewSearchReplace(t.Context(), s, q); !errors.Is(err, ErrSearchLimit) {
		t.Fatalf("unbounded scan: %v", err)
	}
}
