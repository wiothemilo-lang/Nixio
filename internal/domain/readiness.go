package domain

import (
	"fmt"
	"maps"
	"math"
	"slices"
	"strings"
)

type ReadinessLevel string

const (
	LevelReady   ReadinessLevel = "ready"
	LevelWarning ReadinessLevel = "warning"
	LevelBlocker ReadinessLevel = "blocker"
	LevelUnknown ReadinessLevel = "unknown"
)

var ReadinessSteps = []string{"source", "ocr", "unplaced", "fonts", "overflow", "order", "mask", "export"}

type ReadinessFinding struct {
	ID         string         `json:"id"`
	PageID     string         `json:"pageId,omitempty"`
	PageIndex  int            `json:"pageIndex"`
	BoxID      string         `json:"boxId,omitempty"`
	BoxIndex   int            `json:"boxIndex"`
	Step       string         `json:"step"`
	Level      ReadinessLevel `json:"level"`
	Code       string         `json:"code"`
	Detail     string         `json:"detail,omitempty"`
	ActionHint string         `json:"actionHint,omitempty"`
}

type PageReadinessSummary struct {
	PageID    string                    `json:"pageId"`
	PageIndex int                       `json:"pageIndex"`
	Overall   ReadinessLevel            `json:"overall"`
	Steps     map[string]ReadinessLevel `json:"steps"`
	Findings  []ReadinessFinding        `json:"findings"`
}

type ChapterReadinessReport struct {
	Overall  ReadinessLevel         `json:"overall"`
	Pages    []PageReadinessSummary `json:"pages"`
	Findings []ReadinessFinding     `json:"findings"`
	Blockers int                    `json:"blockers"`
	Warnings int                    `json:"warnings"`
	Unknowns int                    `json:"unknowns"`
}

func worstLevel(levels ...ReadinessLevel) ReadinessLevel {
	best := LevelReady
	for _, l := range levels {
		switch l {
		case LevelBlocker:
			return LevelBlocker
		case LevelWarning:
			if best != LevelBlocker {
				best = LevelWarning
			}
		case LevelUnknown:
			if best == LevelReady {
				best = LevelUnknown
			}
		}
	}
	return best
}

// EvaluateChapterReadiness implements E01 readiness evaluation: unmeasured checks report
// LevelUnknown rather than silently reporting LevelReady.
func EvaluateChapterReadiness(p *Project, knownFonts map[string]bool) ChapterReadinessReport {
	report := ChapterReadinessReport{Overall: LevelReady}
	if p == nil {
		report.Overall = LevelUnknown
		return report
	}
	seq := 0
	addFinding := func(f ReadinessFinding) ReadinessFinding {
		seq++
		pid := f.PageID
		if pid == "" {
			pid = "chapter"
		}
		bid := f.BoxID
		if bid == "" {
			bid = "-"
		}
		f.ID = fmt.Sprintf("ready:%s:%s:%s:%s:%d", pid, bid, f.Step, f.Code, seq)
		report.Findings = append(report.Findings, f)
		report.Overall = worstLevel(report.Overall, f.Level)
		switch f.Level {
		case LevelBlocker:
			report.Blockers++
		case LevelWarning:
			report.Warnings++
		case LevelUnknown:
			report.Unknowns++
		}
		return f
	}

	if len(p.Queue) > 0 {
		addFinding(ReadinessFinding{
			BoxIndex:   -1,
			Step:       "unplaced",
			Level:      LevelWarning,
			Code:       "chapter-queue-unplaced",
			Detail:     fmt.Sprintf("%d", len(p.Queue)),
			ActionHint: "place-unplaced",
		})
	}

	glossary := ParseGlossary(p.Settings["translation-glossary"])
	glossaryTerms := slices.Sorted(maps.Keys(glossary))

	for idx, pg := range p.Pages {
		pIndex := idx + 1
		pid := pg.ExchangeID
		if pid == "" {
			pid = pg.ID
		}
		steps := make(map[string]ReadinessLevel, len(ReadinessSteps))
		var pageFindings []ReadinessFinding
		rec := func(f ReadinessFinding) {
			f.PageID = pid
			f.PageIndex = pIndex
			pageFindings = append(pageFindings, addFinding(f))
		}

		// 1. Source integrity
		if pg.Size <= 0 && len(pg.ImageBytes) == 0 {
			steps["source"] = LevelBlocker
			rec(ReadinessFinding{BoxIndex: -1, Step: "source", Level: LevelBlocker, Code: "missing-image", ActionHint: "reimport-source"})
		} else if pg.Width <= 0 || pg.Height <= 0 {
			steps["source"] = LevelUnknown
			rec(ReadinessFinding{BoxIndex: -1, Step: "source", Level: LevelUnknown, Code: "dimensions-unmeasured", ActionHint: "inspect-source"})
		} else {
			steps["source"] = LevelReady
		}

		// 2. OCR
		steps["ocr"] = LevelReady
		if len(pg.Boxes) == 0 && len(pg.Unplaced) == 0 {
			steps["ocr"] = LevelUnknown
			rec(ReadinessFinding{BoxIndex: -1, Step: "ocr", Level: LevelUnknown, Code: "ocr-not-run", ActionHint: "run-ocr"})
		}

		// 3. Unplaced
		if len(pg.Unplaced) > 0 {
			steps["unplaced"] = LevelWarning
			rec(ReadinessFinding{BoxIndex: -1, Step: "unplaced", Level: LevelWarning, Code: "page-unplaced-lines", Detail: fmt.Sprintf("%d", len(pg.Unplaced)), ActionHint: "place-unplaced"})
		} else {
			steps["unplaced"] = LevelReady
		}

		// 4. Fonts & 5. Overflow & 6. Order & 7. Mask & Glossary
		fontLvl := LevelReady
		overflowLvl := LevelReady
		orderLvl := LevelReady
		maskLvl := LevelReady
		glossaryLvl := LevelReady

		for bi, bx := range pg.Boxes {
			bid := bx.ExchangeID
			if bid == "" {
				bid = bx.ID
			}
			if knownFonts != nil && bx.Font != "" && !knownFonts[strings.ToLower(strings.TrimSpace(bx.Font))] {
				fontLvl = worstLevel(fontLvl, LevelWarning)
				rec(ReadinessFinding{BoxID: bid, BoxIndex: bi, Step: "fonts", Level: LevelWarning, Code: "font-fallback", Detail: bx.Font, ActionHint: "check-fonts"})
			}
			// Heuristic overflow estimation when pixel dimensions are known.
			if pg.Width > 0 && pg.Height > 0 && strings.TrimSpace(bx.Text) != "" {
				boxW := bx.W * float64(pg.Width) * BalloonTextScale(bx.FillShape)
				boxH := bx.H * float64(pg.Height) * BalloonTextScale(bx.FillShape)
				charsPerLine := math.Max(1, math.Floor(boxW/math.Max(1, bx.Size*0.58)))
				linesNeeded := math.Ceil(float64(len([]rune(bx.Text))) / charsPerLine)
				lh := DefaultLineHeight
				if bx.LineHeight != nil {
					lh = *bx.LineHeight
				}
				if linesNeeded*bx.Size*lh > boxH*1.12 {
					overflowLvl = worstLevel(overflowLvl, LevelWarning)
					rec(ReadinessFinding{BoxID: bid, BoxIndex: bi, Step: "overflow", Level: LevelWarning, Code: "text-overflow-risk", ActionHint: "autofit-box"})
				}
			}
			if bx.Cleanup && bx.CleanupRect == nil && len(bx.CleanupStrokes) == 0 && !bx.Fill {
				maskLvl = worstLevel(maskLvl, LevelWarning)
				rec(ReadinessFinding{BoxID: bid, BoxIndex: bi, Step: "mask", Level: LevelWarning, Code: "cleanup-unverified", ActionHint: "review-cleanup"})
			}
			// Glossary compliance check
			if bx.Script != nil && bx.Script.Source != "" {
				for _, srcTerm := range glossaryTerms {
					tgtTerm := glossary[srcTerm]
					if strings.Contains(bx.Script.Source, srcTerm) && !strings.Contains(strings.ToLower(bx.Text), strings.ToLower(tgtTerm)) {
						glossaryLvl = LevelWarning
						rec(ReadinessFinding{BoxID: bid, BoxIndex: bi, Step: "export", Level: LevelWarning, Code: "glossary-mismatch", Detail: srcTerm + " -> " + tgtTerm, ActionHint: "fix-glossary"})
					}
				}
			}
		}

		// Pairwise box collision check (order/overlap)
		for i := 0; i < len(pg.Boxes); i++ {
			for j := i + 1; j < len(pg.Boxes); j++ {
				if RectsIntersect(pg.Boxes[i].Rect, pg.Boxes[j].Rect) {
					orderLvl = worstLevel(orderLvl, LevelWarning)
					rec(ReadinessFinding{BoxIndex: j, Step: "order", Level: LevelWarning, Code: "box-collision", ActionHint: "adjust-boxes"})
					break
				}
			}
		}

		steps["fonts"] = fontLvl
		steps["overflow"] = overflowLvl
		steps["order"] = orderLvl
		steps["mask"] = maskLvl
		steps["export"] = worstLevel(steps["source"], fontLvl, overflowLvl, maskLvl, glossaryLvl)

		pageOverall := LevelReady
		for _, s := range ReadinessSteps {
			pageOverall = worstLevel(pageOverall, steps[s])
		}
		report.Pages = append(report.Pages, PageReadinessSummary{
			PageID:    pid,
			PageIndex: pIndex,
			Overall:   pageOverall,
			Steps:     steps,
			Findings:  pageFindings,
		})
		report.Overall = worstLevel(report.Overall, pageOverall)
	}
	return report
}

// ParseGlossary parses "source = target" lines (ignoring # comments and blanks).
func ParseGlossary(raw string) map[string]string {
	out := make(map[string]string)
	for _, line := range strings.Split(raw, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		parts := strings.SplitN(trimmed, "=", 2)
		if len(parts) != 2 {
			continue
		}
		k := strings.TrimSpace(parts[0])
		v := strings.TrimSpace(parts[1])
		if k != "" && v != "" {
			out[k] = v
		}
	}
	return out
}

// ReadingRhythmEntry summarizes pacing density per page (N02).
type ReadingRhythmEntry struct {
	PageIndex  int     `json:"pageIndex"`
	BoxCount   int     `json:"boxCount"`
	WordCount  int     `json:"wordCount"`
	CharCount  int     `json:"charCount"`
	PaceStatus string  `json:"paceStatus"`
	Coverage   float64 `json:"coverage"`
}

func ComputeReadingRhythm(p *Project) []ReadingRhythmEntry {
	if p == nil {
		return nil
	}
	res := make([]ReadingRhythmEntry, 0, len(p.Pages))
	for i, pg := range p.Pages {
		words, chars := 0, 0
		area := 0.0
		for _, bx := range pg.Boxes {
			words += len(strings.Fields(bx.Text))
			chars += len([]rune(strings.TrimSpace(bx.Text)))
			area += bx.W * bx.H
		}
		status := "balanced"
		switch {
		case len(pg.Boxes) == 0:
			status = "silent"
		case chars > 450 || area > 0.35:
			status = "dense"
		case chars < 40:
			status = "light"
		}
		res = append(res, ReadingRhythmEntry{
			PageIndex:  i + 1,
			BoxCount:   len(pg.Boxes),
			WordCount:  words,
			CharCount:  chars,
			PaceStatus: status,
			Coverage:   math.Round(area*1000) / 1000,
		})
	}
	return res
}
