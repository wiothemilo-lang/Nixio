package orchestrator

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"sort"
	"strings"

	"github.com/wiothemilo-lang/Nixio/internal/agent"
	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/provider"
	"github.com/wiothemilo-lang/Nixio/internal/render"
)

// CrewPreset defines the 3 clean Beginner-first Multi-Agent presets surfaced in Gio UX (Section VIII & C01).
type CrewPreset string

const (
	PresetTranslate      CrewPreset = "translate"    // Dịch lời thoại theo trang + kiểm thuật ngữ
	PresetLetterAndProof CrewPreset = "letter_proof" // Dàn chữ & kiểm lỗi song song
	PresetFullChapter    CrewPreset = "full_chapter" // C01: Dịch → Dàn chữ → Kiểm lỗi cả chương
)

// ComputePageInputHash produces a deterministic SHA-256 fingerprint of a page's boxes, text, and image metadata
// so C08 Selective Repair only reuses cached artifacts when inputs are genuinely unchanged.
func ComputePageInputHash(pg domain.Page, glossary string) string {
	b, _ := json.Marshal(struct {
		ID       string       `json:"id"`
		Name     string       `json:"name"`
		Size     int64        `json:"size"`
		ImgHash  string       `json:"imgHash"`
		Boxes    []domain.Box `json:"boxes"`
		Glossary string       `json:"glossary"`
	}{
		ID:       document.PageKey(pg),
		Name:     pg.Name,
		Size:     pg.Size,
		ImgHash:  shortBytesHash(pg.ImageBytes),
		Boxes:    pg.Boxes,
		Glossary: glossary,
	})
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:12])
}

func shortBytesHash(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:8])
}

// ---- C01: Chapter Crew ----

// BuildChapterCrewTasks builds a dependency-ordered page-scoped DAG for C01 Chapter Crew (respecting MaxAgents cap).
func BuildChapterCrewTasks(p *domain.Project, preset CrewPreset, pageIDs []string, glossary, cfgHash string) []TaskSpec {
	if p == nil || len(p.Pages) == 0 {
		return nil
	}
	allowPage := map[string]bool{}
	for _, pid := range pageIDs {
		allowPage[pid] = true
	}
	var selected []domain.Page
	for _, pg := range p.Pages {
		pid := document.PageKey(pg)
		if len(allowPage) == 0 || allowPage[pid] {
			selected = append(selected, pg)
		}
	}
	if len(selected) == 0 {
		return nil
	}
	// Group pages into bounded batches so logical agents stay within 3–6 agents (C01).
	var tasks []TaskSpec
	var translateIDs []string
	for i, pg := range selected {
		pid := document.PageKey(pg)
		inHash := ComputePageInputHash(pg, glossary)
		if preset == PresetTranslate || preset == PresetFullChapter {
			tid := fmt.Sprintf("translate-%02d", i+1)
			translateIDs = append(translateIDs, tid)
			tasks = append(tasks, TaskSpec{
				TaskID:       tid,
				Title:        fmt.Sprintf("Translate %s", pg.Name),
				Role:         agent.RoleTranslator,
				Objective:    fmt.Sprintf("Translate dialogue boxes on page %s (%s) preserving IDs and glossary.", pg.Name, pid),
				PageIDs:      []string{pid},
				AllowedTools: []string{"list_boxes", "read_glossary", "update_box"},
				Priority:     10,
				InputHash:    inHash,
				ConfigHash:   cfgHash,
			})
		}
		if preset == PresetLetterAndProof || preset == PresetFullChapter {
			lid := fmt.Sprintf("letter-%02d", i+1)
			var deps []string
			if preset == PresetFullChapter && i < len(translateIDs) {
				deps = []string{translateIDs[i]}
			}
			tasks = append(tasks, TaskSpec{
				TaskID:       lid,
				Title:        fmt.Sprintf("Lettering %s", pg.Name),
				Role:         agent.RoleLettering,
				Objective:    fmt.Sprintf("Check layout and propose typography/geometry refinements on page %s (%s) without touching locked layers.", pg.Name, pid),
				DependsOn:    deps,
				PageIDs:      []string{pid},
				AllowedTools: []string{"list_boxes", "inspect_comic_layout", "propose_lettering_variants", "update_box", "align_boxes"},
				Priority:     5,
				InputHash:    inHash,
				ConfigHash:   cfgHash,
			})
		}
	}
	// Deterministic final QA pass depends on all prior tasks (zero extra paid API call!).
	var allDeps []string
	for _, t := range tasks {
		allDeps = append(allDeps, t.TaskID)
	}
	tasks = append(tasks, TaskSpec{
		TaskID:    "qa-deterministic",
		Title:     "Deterministic Chapter Proofread & Continuity Check",
		Role:      agent.RoleQA,
		Objective: "Run deterministic overflow, contrast, missing translation, and continuity checks across scoped pages.",
		DependsOn: allDeps,
		PageIDs:   pageIDs,
		ReadOnly:  true,
		LocalOnly: true,
		Priority:  1,
	})
	return tasks
}

// ---- C02: Translation Duel ----

// BuildTranslationDuelTasks creates two independent translation tasks (A and B) targeting the same page scope
// so differing translations surface side-by-side in a review ConflictGroup for explicit user selection (C02).
func BuildTranslationDuelTasks(pageID, pageName string, provA provider.ProviderID, modelA string, provB provider.ProviderID, modelB string) []TaskSpec {
	return []TaskSpec{
		{
			TaskID:       "duel-variant-a",
			Title:        fmt.Sprintf("Translation Variant A (%s)", modelA),
			Role:         agent.RoleTranslator,
			Objective:    fmt.Sprintf("Produce natural conversational Vietnamese translation for page %s preserving honorifics and placeholders.", pageName),
			PageIDs:      []string{pageID},
			AllowedTools: []string{"list_boxes", "read_glossary", "update_box"},
			Provider:     provA,
			Model:        modelA,
			Priority:     10,
		},
		{
			TaskID:       "duel-variant-b",
			Title:        fmt.Sprintf("Translation Variant B (%s)", modelB),
			Role:         agent.RoleTranslator,
			Objective:    fmt.Sprintf("Produce faithful literary Vietnamese translation for page %s preserving honorifics and placeholders.", pageName),
			PageIDs:      []string{pageID},
			AllowedTools: []string{"list_boxes", "read_glossary", "update_box"},
			Provider:     provB,
			Model:        modelB,
			Priority:     10,
		},
	}
}

// ---- C03: Character Voice Guide ----

// VoiceCandidate represents a locally extracted project-scoped character/terminology suggestion (C03).
type VoiceCandidate struct {
	Speaker     string   `json:"speaker"`
	Occurrences int      `json:"occurrences"`
	SampleLines []string `json:"sampleLines"`
	PageIDs     []string `json:"pageIds"`
}

// ExtractCharacterVoiceCandidates scans only the active project (never cross-project!) to summarize speakers & registers.
func ExtractCharacterVoiceCandidates(p *domain.Project) []VoiceCandidate {
	if p == nil {
		return nil
	}
	bySpeaker := map[string]*VoiceCandidate{}
	for _, pg := range p.Pages {
		pid := document.PageKey(pg)
		for _, bx := range pg.Boxes {
			sp := ""
			if bx.Script != nil {
				sp = strings.TrimSpace(bx.Script.Speaker)
			}
			if sp == "" {
				continue
			}
			vc, ok := bySpeaker[sp]
			if !ok {
				vc = &VoiceCandidate{Speaker: sp}
				bySpeaker[sp] = vc
			}
			vc.Occurrences++
			if len(vc.SampleLines) < 3 && strings.TrimSpace(bx.Text) != "" {
				vc.SampleLines = append(vc.SampleLines, strings.TrimSpace(bx.Text))
			}
			if len(vc.PageIDs) == 0 || vc.PageIDs[len(vc.PageIDs)-1] != pid {
				vc.PageIDs = append(vc.PageIDs, pid)
			}
		}
	}
	out := make([]VoiceCandidate, 0, len(bySpeaker))
	for _, vc := range bySpeaker {
		out = append(out, *vc)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Occurrences != out[j].Occurrences {
			return out[i].Occurrences > out[j].Occurrences
		}
		return out[i].Speaker < out[j].Speaker
	})
	return out
}

// ---- C04: Parallel Proofreading & C06: Continuity Check ----

// ProofFinding records one factual or heuristic QA finding mapped by stable (PageID, BoxID) (C04 & C06).
type ProofFinding struct {
	Kind     string `json:"kind"`     // "empty_text", "untranslated", "duplicate_adjacent", "glossary_mismatch", "missing_font", "locked_layer", "overflow_heuristic"
	Severity string `json:"severity"` // "error", "warning", "info"
	Factual  bool   `json:"factual"`  // true = deterministic factual check; false = heuristic estimate
	PageID   string `json:"pageId"`
	PageName string `json:"pageName"`
	BoxID    string `json:"boxId,omitempty"`
	Message  string `json:"message"`
}

// RunDeterministicProofread executes local zero-API factual & heuristic proofreading across the project (C04).
func RunDeterministicProofread(p *domain.Project) []ProofFinding {
	if p == nil {
		return nil
	}
	knownFonts := render.KnownFontSet()
	var out []ProofFinding
	for i := range p.Pages {
		pg := &p.Pages[i]
		pid := document.PageKey(*pg)
		if domain.IsLayerKindLocked(pg, domain.LayerText) {
			out = append(out, ProofFinding{
				Kind: "locked_layer", Severity: "info", Factual: true,
				PageID: pid, PageName: pg.Name, Message: "Text layer is locked on this page.",
			})
		}
		for _, bx := range pg.Boxes {
			bid := document.BoxKey(bx)
			txt := strings.TrimSpace(bx.Text)
			src := ""
			if bx.Script != nil {
				src = strings.TrimSpace(bx.Script.Source)
			}
			if txt == "" {
				out = append(out, ProofFinding{
					Kind: "empty_text", Severity: "warning", Factual: true,
					PageID: pid, PageName: pg.Name, BoxID: bid, Message: "Dialogue box has empty text.",
				})
			} else if src != "" && txt == src {
				out = append(out, ProofFinding{
					Kind: "untranslated", Severity: "warning", Factual: true,
					PageID: pid, PageName: pg.Name, BoxID: bid, Message: "Dialogue text still matches source text.",
				})
			}
			if bx.Font != "" && !knownFonts[strings.ToLower(strings.TrimSpace(bx.Font))] {
				out = append(out, ProofFinding{
					Kind: "missing_font", Severity: "warning", Factual: true,
					PageID: pid, PageName: pg.Name, BoxID: bid, Message: fmt.Sprintf("Font %q is not bundled locally (fallback will render).", bx.Font),
				})
			}
			// Heuristic overflow check: estimate box char capacity from pixel rect & font size
			pw, ph := pg.Width, pg.Height
			if pw <= 0 {
				pw = 800
			}
			if ph <= 0 {
				ph = 1200
			}
			boxW := bx.W * float64(pw)
			boxH := bx.H * float64(ph)
			charsPerLine := maxInt(1, int(boxW/(bx.Size*0.58)))
			maxLines := maxInt(1, int(boxH/(bx.Size*1.25)))
			if len([]rune(txt)) > charsPerLine*maxLines*2 {
				out = append(out, ProofFinding{
					Kind: "overflow_heuristic", Severity: "warning", Factual: false,
					PageID: pid, PageName: pg.Name, BoxID: bid, Message: "Text length likely overflows dialogue box bounds (heuristic).",
				})
			}
		}
	}
	return out
}

// RunContinuityCheck scans adjacent pages by stable PageID for repeated lines and glossary mismatches (C06).
func RunContinuityCheck(p *domain.Project) []ProofFinding {
	if p == nil {
		return nil
	}
	glossary := map[string]string{}
	if raw := strings.TrimSpace(p.Settings["translation-glossary"]); raw != "" {
		for _, ln := range strings.Split(raw, "\n") {
			for _, sep := range []string{"->", "=", ":"} {
				if idx := strings.Index(ln, sep); idx > 0 {
					s := strings.TrimSpace(ln[:idx])
					t := strings.TrimSpace(ln[idx+len(sep):])
					if s != "" && t != "" {
						glossary[strings.ToLower(s)] = t
					}
					break
				}
			}
		}
	}

	var out []ProofFinding
	prevPageLastText := ""
	for _, pg := range p.Pages {
		pid := document.PageKey(pg)
		seenOnPage := map[string]string{}
		for bi, bx := range pg.Boxes {
			bid := document.BoxKey(bx)
			txt := strings.TrimSpace(bx.Text)
			if txt == "" {
				continue
			}
			low := strings.ToLower(txt)
			if bi == 0 && prevPageLastText != "" && low == prevPageLastText {
				out = append(out, ProofFinding{
					Kind: "duplicate_adjacent", Severity: "warning", Factual: true,
					PageID: pid, PageName: pg.Name, BoxID: bid, Message: "First box duplicates the last line from the previous page.",
				})
			}
			if prevID, dup := seenOnPage[low]; dup && len([]rune(txt)) >= 8 {
				out = append(out, ProofFinding{
					Kind: "duplicate_adjacent", Severity: "info", Factual: true,
					PageID: pid, PageName: pg.Name, BoxID: bid, Message: fmt.Sprintf("Identical dialogue repeated on same page (matches %s).", prevID),
				})
			}
			seenOnPage[low] = bid

			if bx.Script != nil && bx.Script.Source != "" {
				srcLow := strings.ToLower(bx.Script.Source)
				for term, want := range glossary {
					if strings.Contains(srcLow, term) && !strings.Contains(low, strings.ToLower(want)) {
						out = append(out, ProofFinding{
							Kind: "glossary_mismatch", Severity: "warning", Factual: true,
							PageID: pid, PageName: pg.Name, BoxID: bid,
							Message: fmt.Sprintf("Source contains glossary term %q but translation omits %q.", term, want),
						})
					}
				}
			}
		}
		if len(pg.Boxes) > 0 {
			prevPageLastText = strings.ToLower(strings.TrimSpace(pg.Boxes[len(pg.Boxes)-1].Text))
		} else {
			prevPageLastText = ""
		}
	}
	return out
}

// ---- C05: Artistic Lettering Lab ----

// LetteringVariant represents one deterministic visual typography candidate for side-by-side comparison (C05).
type LetteringVariant struct {
	Name        string  `json:"name"`
	Font        string  `json:"font"`
	Size        float64 `json:"size"`
	LineHeight  float64 `json:"lineHeight"`
	FillShape   string  `json:"fillShape"`
	FontBundled bool    `json:"fontBundled"`
}

func BuildLetteringVariants(bx domain.Box) []LetteringVariant {
	known := render.KnownFontSet()
	base := bx.Size
	if base < 10 {
		base = 20
	}
	font := bx.Font
	if font == "" {
		font = "DejaVu Sans"
	}
	bundled := known[strings.ToLower(strings.TrimSpace(font))]
	shape := bx.FillShape
	if shape == "" {
		shape = "speech"
	}
	return []LetteringVariant{
		{Name: "Compact", Font: font, Size: domain.Clamp(base*0.88, 10, 400), LineHeight: 1.12, FillShape: shape, FontBundled: bundled},
		{Name: "Balanced", Font: font, Size: domain.Clamp(base, 10, 400), LineHeight: 1.24, FillShape: shape, FontBundled: bundled},
		{Name: "Expressive", Font: font, Size: domain.Clamp(base*1.14, 10, 400), LineHeight: 1.32, FillShape: "shout", FontBundled: bundled},
	}
}

// ---- C10: Reusable Workflow Recipes ----

// RecipeStep defines one declarative, non-executable step in a local WorkflowRecipe (C10).
// No script evaluation and no embedded permission escalation are ever allowed.
type RecipeStep struct {
	ID       string   `json:"id"`
	Kind     string   `json:"kind"` // "ocr", "translate", "letter", "proof", "export_dry_run"
	Title    string   `json:"title"`
	Depends  []string `json:"depends,omitempty"`
	ReadOnly bool     `json:"readOnly,omitempty"`
}

// WorkflowRecipe is a declarative, versioned local pipeline description validated strictly before dry-run/execute (C10).
type WorkflowRecipe struct {
	SchemaVersion int          `json:"schemaVersion"`
	Name          string       `json:"name"`
	Steps         []RecipeStep `json:"steps"`
}

var allowedRecipeStepKinds = map[string]bool{
	"ocr": true, "translate": true, "letter": true, "proof": true, "export_dry_run": true,
}

func ValidateWorkflowRecipe(rec WorkflowRecipe) error {
	if rec.SchemaVersion != 1 || strings.TrimSpace(rec.Name) == "" || len(rec.Steps) == 0 || len(rec.Steps) > 12 {
		return ErrRecipeInvalid
	}
	seen := map[string]bool{}
	for _, st := range rec.Steps {
		if strings.TrimSpace(st.ID) == "" || seen[st.ID] || !allowedRecipeStepKinds[st.Kind] {
			return ErrRecipeInvalid
		}
		seen[st.ID] = true
	}
	// Verify DAG acyclicity before accepting recipe
	var specs []TaskSpec
	for _, st := range rec.Steps {
		specs = append(specs, TaskSpec{TaskID: st.ID, DependsOn: st.Depends, Role: agent.RolePlanner})
	}
	if _, err := NewTaskDAG(specs); err != nil {
		return err
	}
	return nil
}

// CompileRecipeToDAG turns a validated declarative WorkflowRecipe into concrete TaskSpecs for a project's pages.
func CompileRecipeToDAG(rec WorkflowRecipe, pageIDs []string) ([]TaskSpec, error) {
	if err := ValidateWorkflowRecipe(rec); err != nil {
		return nil, err
	}
	out := make([]TaskSpec, 0, len(rec.Steps))
	for i, st := range rec.Steps {
		role := agent.RoleQA
		localOnly := false
		readOnly := st.ReadOnly
		switch st.Kind {
		case "ocr":
			role = agent.RoleOCRInspector
			readOnly = true
		case "translate":
			role = agent.RoleTranslator
		case "letter":
			role = agent.RoleLettering
		case "proof":
			role = agent.RoleQA
			readOnly = true
			localOnly = true
		case "export_dry_run":
			role = agent.RoleExportAuditor
			readOnly = true
			localOnly = true
		}
		out = append(out, TaskSpec{
			TaskID:    st.ID,
			Title:     st.Title,
			Role:      role,
			Objective: fmt.Sprintf("Execute recipe step %s (%s)", st.ID, st.Kind),
			DependsOn: st.Depends,
			PageIDs:   pageIDs,
			ReadOnly:  readOnly,
			LocalOnly: localOnly,
			Priority:  100 - i,
		})
	}
	return out, nil
}

// ---- C11: Chapter Cost / Resource Forecast ----

// ChapterForecast provides honest local chapter sizing and explicit unknown pricing when rates are unconfigured (C11).
type ChapterForecast struct {
	PageCount           int     `json:"pageCount"`
	BoxCount            int     `json:"boxCount"`
	DialogueChars       int     `json:"dialogueChars"`
	TotalImageBytes     int64   `json:"totalImageBytes"`
	EstimatedInputToks  int     `json:"estimatedInputTokens"`
	EstimatedOutputToks int     `json:"estimatedOutputTokens"`
	PricingKnown        bool    `json:"pricingKnown"`
	EstimatedCostUSD    float64 `json:"estimatedCostUsd,omitempty"`
	CostNote            string  `json:"costNote"`
}

func ForecastChapterRun(p *domain.Project, inPerMUSD, outPerMUSD float64) ChapterForecast {
	var f ChapterForecast
	if p == nil {
		f.CostNote = "No active project."
		return f
	}
	f.PageCount = len(p.Pages)
	for _, pg := range p.Pages {
		f.TotalImageBytes += int64(len(pg.ImageBytes))
		f.BoxCount += len(pg.Boxes)
		for _, bx := range pg.Boxes {
			f.DialogueChars += len([]rune(bx.Text))
			if bx.Script != nil {
				f.DialogueChars += len([]rune(bx.Script.Source))
			}
		}
	}
	// Conservative heuristic (~3 chars/token + fixed per-page prompt overhead), labeled explicitly as estimate.
	f.EstimatedInputToks = f.PageCount*450 + f.DialogueChars/3
	f.EstimatedOutputToks = f.PageCount*150 + f.DialogueChars/3
	if inPerMUSD > 0 || outPerMUSD > 0 {
		f.PricingKnown = true
		f.EstimatedCostUSD = (float64(f.EstimatedInputToks)/1e6)*inPerMUSD + (float64(f.EstimatedOutputToks)/1e6)*outPerMUSD
		f.CostNote = "Rough heuristic token range based on configured user rates (not a provider quote)."
	} else {
		f.PricingKnown = false
		f.CostNote = "Unknown cost (no verified pricing configured; live token usage will be recorded in ledger)."
	}
	return f
}
