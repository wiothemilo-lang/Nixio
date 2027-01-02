package domain

import (
	"reflect"
	"strings"
	"testing"
)

func readinessPage() Page {
	return Page{
		ID: "local-page", ExchangeID: "stable-page", Size: 42, Width: 1000, Height: 1200,
		Boxes: []Box{{
			ID: "local-dialogue", ExchangeID: "stable-dialogue", Text: "đã dịch",
			Rect:  Rect{X: .1, Y: .1, W: .4, H: .3},
			Style: Style{Font: "Ink", Size: 16, Fill: true, FillShape: "speech"},
		}},
	}
}

func TestReadinessFindingsDeterminePageAndChapterStatus(t *testing.T) {
	for _, tc := range []struct {
		name                           string
		change                         func(*Project)
		level                          ReadinessLevel
		step, code                     string
		pageIndex, boxIndex            int
		warnings, blockers, unmeasured int
	}{
		{name: "healthy chapter", level: LevelReady},
		{"missing image blocks export", func(p *Project) { p.Pages[0].Size = 0 }, LevelBlocker, "source", "missing-image", 1, -1, 0, 1, 0},
		{"lazy image with unmeasured dimensions", func(p *Project) { p.Pages[0].Width = 0 }, LevelUnknown, "source", "dimensions-unmeasured", 1, -1, 0, 0, 1},
		{"no OCR or dialogue", func(p *Project) { p.Pages[0].Boxes = nil }, LevelUnknown, "ocr", "ocr-not-run", 1, -1, 0, 0, 1},
		{"unplaced line on page", func(p *Project) { p.Pages[0].Unplaced = []UnplacedLine{{Text: "chưa đặt"}} }, LevelWarning, "unplaced", "page-unplaced-lines", 1, -1, 1, 0, 0},
		{"unplaced chapter queue", func(p *Project) { p.Queue = []string{"chưa đặt"} }, LevelWarning, "unplaced", "chapter-queue-unplaced", 0, -1, 1, 0, 0},
		{"font fallback", func(p *Project) { p.Pages[0].Boxes[0].Font = "Unknown" }, LevelWarning, "fonts", "font-fallback", 1, 0, 1, 0, 0},
		{name: "font lookup ignores case and boundary spaces", change: func(p *Project) { p.Pages[0].Boxes[0].Font = " INK " }, level: LevelReady},
		{"long dialogue in a shallow balloon", func(p *Project) {
			p.Pages[0].Boxes[0].Text = strings.Repeat("猫", 200)
			p.Pages[0].Boxes[0].H = .02
		}, LevelWarning, "overflow", "text-overflow-risk", 1, 0, 1, 0, 0},
		{"cleanup lacks a mask or filled balloon", func(p *Project) {
			p.Pages[0].Boxes[0].Fill = false
			p.Pages[0].Boxes[0].Cleanup = true
		}, LevelWarning, "mask", "cleanup-unverified", 1, 0, 1, 0, 0},
		{name: "cleanup with explicit mask", change: func(p *Project) {
			box := &p.Pages[0].Boxes[0]
			box.Fill, box.Cleanup = false, true
			box.CleanupRect = &Rect{X: .1, Y: .1, W: .2, H: .1}
		}, level: LevelReady},
		{"overlapping dialogue boxes", func(p *Project) {
			second := p.Pages[0].Boxes[0]
			second.ExchangeID = "second-dialogue"
			second.X = .15
			p.Pages[0].Boxes = append(p.Pages[0].Boxes, second)
		}, LevelWarning, "order", "box-collision", 1, 1, 1, 0, 0},
		{"glossary mismatch is an export warning", func(p *Project) {
			p.Settings["translation-glossary"] = "花 = Hoa"
			p.Pages[0].Boxes[0].Script = &ScriptFields{Source: "花"}
		}, LevelWarning, "export", "glossary-mismatch", 1, 0, 1, 0, 0},
		{name: "glossary target matched without case sensitivity", change: func(p *Project) {
			p.Settings["translation-glossary"] = "花 = Hoa"
			p.Pages[0].Boxes[0].Script = &ScriptFields{Source: "花"}
			p.Pages[0].Boxes[0].Text = "HOA"
		}, level: LevelReady},
	} {
		t.Run(tc.name, func(t *testing.T) {
			project := Project{Pages: []Page{readinessPage()}, Settings: map[string]string{}}
			if tc.change != nil {
				tc.change(&project)
			}
			report := EvaluateChapterReadiness(&project, map[string]bool{"ink": true})
			if report.Overall != tc.level || report.Blockers != tc.blockers || report.Warnings != tc.warnings || report.Unknowns != tc.unmeasured {
				t.Errorf("chapter status %s (blockers=%d warnings=%d unknowns=%d), findings=%+v", report.Overall, report.Blockers, report.Warnings, report.Unknowns, report.Findings)
			}
			page := report.Pages[0]
			if page.PageIndex != 1 || page.PageID != "stable-page" {
				t.Fatalf("wrong page identity: %+v", page)
			}
			if tc.code == "" {
				if len(report.Findings) != 0 || page.Overall != LevelReady {
					t.Fatalf("healthy page produced warnings: %+v", report)
				}
				return
			}
			if len(report.Findings) != 1 {
				t.Fatalf("expected exactly one finding, got %+v", report.Findings)
			}
			f := report.Findings[0]
			if f.Code != tc.code || f.Step != tc.step || f.Level != tc.level || f.PageIndex != tc.pageIndex || f.BoxIndex != tc.boxIndex || f.ActionHint == "" {
				t.Fatalf("wrong finding or action target: %+v", f)
			}
			if tc.pageIndex == 0 {
				if len(page.Findings) != 0 || page.Overall != LevelReady {
					t.Fatal("chapter queue should not attach to an individual page")
				}
			} else if page.Overall != tc.level || page.Steps[tc.step] != tc.level || !reflect.DeepEqual(page.Findings, report.Findings) {
				t.Errorf("page status disagrees with its findings: %+v", page)
			}
		})
	}
}

func TestReadinessFindingPriorityAcrossPages(t *testing.T) {
	for _, tc := range []struct {
		name        string
		reverse     bool
		hasBlocker  bool
		wantOverall ReadinessLevel
	}{
		{"blocker after warning", false, true, LevelBlocker},
		{"blocker before warning", true, true, LevelBlocker},
		{"unknown after warning", false, false, LevelWarning},
		{"unknown before warning", true, false, LevelWarning},
	} {
		t.Run(tc.name, func(t *testing.T) {
			warn, other := readinessPage(), readinessPage()
			warn.Boxes[0].Font = "Unknown"
			other.ExchangeID = "second-page"
			other.Width = 0
			if tc.hasBlocker {
				other.Size = 0
			}
			pages := []Page{warn, other}
			if tc.reverse {
				pages[0], pages[1] = pages[1], pages[0]
			}
			got := EvaluateChapterReadiness(&Project{Pages: pages}, map[string]bool{"ink": true})
			if got.Overall != tc.wantOverall || len(got.Findings) != 2 || got.Warnings != 1 {
				t.Fatalf("incorrect aggregation: %+v", got)
			}
			for i, finding := range got.Findings {
				if finding.PageIndex != i+1 || finding.PageID != pages[i].ExchangeID {
					t.Fatalf("wrong destination for finding: %+v", finding)
				}
			}
		})
	}
}

func TestGlossaryFindingsUseStableOrderAndIDs(t *testing.T) {
	p := Project{Pages: []Page{readinessPage()}, Settings: map[string]string{"translation-glossary": "山 = Núi\n花 = Hoa\n川 = Sông"}}
	p.Pages[0].Boxes[0].Script = &ScriptFields{Source: "山花川"}
	got := EvaluateChapterReadiness(&p, nil)
	if len(got.Findings) != 3 {
		t.Fatalf("expected three missing terms, got %+v", got.Findings)
	}
	for i, want := range []string{"山 -> Núi", "川 -> Sông", "花 -> Hoa"} {
		if got.Findings[i].Detail != want || got.Findings[i].BoxID != "stable-dialogue" {
			t.Errorf("expected glossary term %q on the stable box identity, got %+v", want, got.Findings[i])
		}
	}
	// Repeated reports back the UI's selection by ID, so a map iteration must
	// never cause an ID to move to a different glossary finding.
	for i := 0; i < 16; i++ {
		repeat := EvaluateChapterReadiness(&p, nil)
		if !reflect.DeepEqual(got, repeat) {
			t.Fatal("recomputing the same QA report changed finding order or identity")
		}
	}
}

func TestGlossaryReadinessRecognizesAliasesKeepAndTargetVariants(t *testing.T) {
	p := Project{Pages: []Page{readinessPage()}, Settings: map[string]string{"translation-glossary": "先生 = Thầy\n@alias せんせい\n@variant Giáo viên\n海 = Sea\n@keep\n悟 -> Gojo\n@forbid Goyo"}}
	b := &p.Pages[0].Boxes[0]
	b.Script = &ScriptFields{Source: "先生 海 悟"}
	b.Text = "Giáo viên 海 Gojo"
	if got := EvaluateChapterReadiness(&p, nil); len(got.Findings) != 0 {
		t.Errorf("accepted variant incorrectly flagged: %+v", got.Findings)
	}
	b.Script.Source, b.Text = "せんせい 悟", "Goyo"
	got := EvaluateChapterReadiness(&p, nil)
	if len(got.Findings) != 2 || got.Findings[0].Detail != "先生 -> Thầy" || got.Findings[1].Detail != "悟 -> Gojo" {
		t.Errorf("missing alias or forbidden form: %+v", got.Findings)
	}
}
