package appcore

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

// ---- D05: Dialogue Import Wizard Helpers ----

// ExportScriptTemplate generates a canonical CSV or JSON script template from the active project.
func (c *Controller) ExportScriptTemplate(isCSV bool) (string, error) {
	snap := c.Engine.Snapshot()
	if snap.Project == nil {
		return "", domain.ErrInvalidProject
	}
	doc, err := domain.ExtractScriptData(snap.Project)
	if err != nil {
		return "", err
	}
	if isCSV {
		return domain.ExportScriptCSV(doc)
	}
	raw, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		return "", err
	}
	return string(raw), nil
}

// PreviewScriptFile reads a UTF-8 CSV or JSON script file (bounded by ScriptMaxBytes) and previews 3-way merge changes.
func (c *Controller) PreviewScriptFile(path string) ([]domain.ScriptChange, error) {
	path = strings.TrimSpace(path)
	if path == "" {
		return nil, domain.ErrInvalidScript
	}
	info, err := os.Stat(path)
	if err != nil {
		return nil, err
	}
	if info.IsDir() || info.Size() <= 0 || info.Size() > domain.ScriptMaxBytes {
		return nil, domain.ErrInvalidScript
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	isCSV := strings.EqualFold(filepath.Ext(path), ".csv")
	if !isCSV && !strings.EqualFold(filepath.Ext(path), ".json") {
		trimmed := strings.TrimSpace(string(raw))
		isCSV = !strings.HasPrefix(trimmed, "{")
	}
	return c.PreviewScriptImport(string(raw), isCSV)
}

// ---- D10: Dialogue Focus Mode (Distraction-Free Review + Glossary Hints + 1-Undo Commit) ----

// FocusItem represents one dialogue entry in D10 Dialogue Focus Mode.
type FocusItem struct {
	PageIndex    int
	PageName     string
	BoxID        string
	Source       string
	CurrentText  string
	DraftText    string
	Speaker      string
	Note         string
	Status       string // "unresolved", "accepted", "rejected"
	Locked       bool
	GlossaryHits []string
}

func extractGlossaryPairs(p *domain.Project) [][2]string {
	var pairs [][2]string
	seen := map[string]bool{}
	add := func(src, dst string) {
		src, dst = strings.TrimSpace(src), strings.TrimSpace(dst)
		if src == "" || dst == "" {
			return
		}
		k := strings.ToLower(src)
		if seen[k] {
			return
		}
		seen[k] = true
		pairs = append(pairs, [2]string{src, dst})
	}
	if p.TranslationMemory != nil {
		for _, e := range p.TranslationMemory.Entries {
			add(e.Source, e.Target)
		}
	}
	if raw := strings.TrimSpace(p.Settings["translation-glossary"]); raw != "" {
		for _, line := range strings.Split(raw, "\n") {
			line = strings.TrimSpace(line)
			if line == "" {
				continue
			}
			for _, sep := range []string{"->", "=", ":"} {
				if idx := strings.Index(line, sep); idx > 0 {
					add(line[:idx], line[idx+len(sep):])
					break
				}
			}
		}
	}
	return pairs
}

// BuildDialogueFocusItems constructs the full chapter review list for D10 Dialogue Focus Mode,
// linking source, current text, glossary hints, notes, and locked-layer status without mutating the project.
func (c *Controller) BuildDialogueFocusItems() []FocusItem {
	snap := c.Engine.Snapshot()
	if snap.Project == nil {
		return nil
	}
	glossary := extractGlossaryPairs(snap.Project)
	var items []FocusItem
	for pi := range snap.Project.Pages {
		pg := &snap.Project.Pages[pi]
		locked := domain.IsLayerKindLocked(pg, domain.LayerText)
		for _, bx := range pg.Boxes {
			src, speaker, note := "", "", ""
			if bx.TranslationStamp != nil {
				src = bx.TranslationStamp.Source
			}
			if bx.Script != nil {
				if bx.Script.Source != "" {
					src = bx.Script.Source
				}
				speaker = bx.Script.Speaker
				note = bx.Script.Notes
			}
			status := "accepted"
			if strings.TrimSpace(bx.Text) == "" || (strings.TrimSpace(src) != "" && strings.TrimSpace(bx.Text) == strings.TrimSpace(src)) {
				status = "unresolved"
			}
			hay := strings.ToLower(src + "\n" + bx.Text)
			var hits []string
			for _, gp := range glossary {
				if strings.Contains(hay, strings.ToLower(gp[0])) {
					hits = append(hits, fmt.Sprintf("%s -> %s", gp[0], gp[1]))
				}
			}
			items = append(items, FocusItem{
				PageIndex:    pi,
				PageName:     pg.Name,
				BoxID:        document.BoxKey(bx),
				Source:       src,
				CurrentText:  bx.Text,
				DraftText:    bx.Text,
				Speaker:      speaker,
				Note:         note,
				Status:       status,
				Locked:       locked,
				GlossaryHits: hits,
			})
		}
	}
	return items
}

// NextUnresolvedFocusIndex returns the next item index after `from` that is still "unresolved",
// wrapping around if necessary, or -1 if all items are resolved.
func NextUnresolvedFocusIndex(items []FocusItem, from int) int {
	n := len(items)
	if n == 0 {
		return -1
	}
	for step := 1; step <= n; step++ {
		idx := (from + step) % n
		if items[idx].Status == "unresolved" {
			return idx
		}
	}
	return -1
}

// CommitDialogueFocus commits all accepted modified FocusItems in ONE atomic revision (1 Undo),
// preserving locked layers and existing project revision semantics (D10).
func (c *Controller) CommitDialogueFocus(items []FocusItem) (applied int, skippedLocked int, err error) {
	snap := c.Engine.Snapshot()
	if snap.Project == nil {
		return 0, 0, domain.ErrInvalidProject
	}
	_, _, err = c.Engine.Apply(snap.State.Revision, document.FuncCommand{
		ActionMeta: document.HistoryMeta{Label: "Duyệt thoại (Focus Mode)", Kind: "focus"},
		Fn: func(p *domain.Project) error {
			for _, it := range items {
				if it.Status != "accepted" {
					continue
				}
				if it.PageIndex < 0 || it.PageIndex >= len(p.Pages) {
					continue
				}
				pg := &p.Pages[it.PageIndex]
				if domain.IsLayerKindLocked(pg, domain.LayerText) {
					if it.DraftText != it.CurrentText {
						skippedLocked++
					}
					continue
				}
				for bi := range pg.Boxes {
					if document.BoxKey(pg.Boxes[bi]) != it.BoxID {
						continue
					}
					changed := false
					if pg.Boxes[bi].Text != it.DraftText {
						pg.Boxes[bi].Text = it.DraftText
						changed = true
					}
					curNote := ""
					if pg.Boxes[bi].Script != nil {
						curNote = pg.Boxes[bi].Script.Notes
					}
					if strings.TrimSpace(it.Note) != strings.TrimSpace(curNote) {
						if pg.Boxes[bi].Script == nil {
							pg.Boxes[bi].Script = &domain.ScriptFields{Source: it.Source, Speaker: it.Speaker}
						}
						pg.Boxes[bi].Script.Notes = strings.TrimSpace(it.Note)
						pg.Boxes[bi].Script.Status = "reviewed"
						changed = true
					}
					if changed {
						applied++
					}
					break
				}
			}
			if applied == 0 {
				if skippedLocked > 0 {
					return domain.ErrLayerLocked
				}
				return document.ErrNoOp
			}
			return nil
		},
	})
	if errors.Is(err, document.ErrNoOp) {
		return 0, skippedLocked, nil
	}
	return applied, skippedLocked, err
}
