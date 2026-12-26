package appcore

import (
	"encoding/json"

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
	snap := c.Engine.Snapshot()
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
	return previewScriptAt(snap, string(raw), isCSV)
}

func previewScriptAt(snap document.Snapshot, rawText string, isCSV bool) ([]domain.ScriptChange, error) {
	if snap.Project == nil {
		return nil, domain.ErrInvalidProject
	}
	doc, err := domain.ParseScript(rawText, isCSV)
	if err != nil {
		return nil, err
	}
	changes, err := domain.CompareScript(snap.Project, doc)
	if err != nil {
		return nil, err
	}
	preview := domain.ScriptPreview{ProjectID: snap.State.ProjectID, Generation: snap.State.Generation, Revision: snap.State.Revision}
	for i := range changes {
		changes[i].Preview = preview
	}
	return changes, nil
}

// ---- D10: Dialogue Focus Mode (Distraction-Free Review + Glossary Hints + 1-Undo Commit) ----

// FocusItem represents one dialogue entry in D10 Dialogue Focus Mode.
type FocusItem struct {
	projectID, pageID, originalNote string
	generation                      int64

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
				projectID:    snap.State.ProjectID,
				generation:   snap.State.Generation,
				pageID:       document.PageKey(*pg),
				originalNote: note,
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

// FocusResult counts rows. A conflict on one field does not block an
// independent edit on the other field, so Applied may overlap Conflicts.
type FocusResult struct {
	Applied, Locked, Missing, Rejected, NoOp int
	Conflicts                                []FocusConflict
}

type FocusConflict struct {
	Index      int
	Text, Note bool
}

// CommitDialogueFocus retains the compact API for callers that do not
// display field-level review. Return the actual applied count even on conflict.
func (c *Controller) CommitDialogueFocus(items []FocusItem) (int, int, error) {
	r, err := c.CommitDialogueFocusDetailed(items)
	if err == nil && (len(r.Conflicts) > 0 || r.Missing > 0) {
		err = domain.ErrStaleRevision
	}
	return r.Applied, r.Locked, err
}

// CommitDialogueFocusDetailed rebases changed fields against one fresh
// snapshot. ApplyAt fences the interval between reading and committing.
func (c *Controller) CommitDialogueFocusDetailed(items []FocusItem) (FocusResult, error) {
	var result FocusResult
	snap := c.Engine.Snapshot()
	if snap.Project == nil {
		return result, domain.ErrInvalidProject
	}
	for _, it := range items {
		if it.generation != snap.State.Generation || it.projectID != snap.State.ProjectID {
			return result, domain.ErrStaleRevision
		}
	}
	_, _, err := c.Engine.ApplyAt(snap.State, document.FuncCommand{
		ActionMeta: document.HistoryMeta{Label: "Duyệt thoại (Focus Mode)", Kind: "focus"},
		Fn: func(p *domain.Project) error {
			type key struct{ page, box string }
			type target struct {
				page *domain.Page
				box  *domain.Box
			}
			targets := make(map[key]target, len(items))
			for pi := range p.Pages {
				pg := &p.Pages[pi]
				for bi := range pg.Boxes {
					bx := &pg.Boxes[bi]
					k := key{document.PageKey(*pg), document.BoxKey(*bx)}
					if k.page == "" || k.box == "" {
						continue
					}
					if _, ok := targets[k]; ok {
						return document.ErrDuplicateID
					}
					targets[k] = target{pg, bx}
				}
			}
			for i, it := range items {
				if it.Status != "accepted" {
					if it.Status == "rejected" {
						result.Rejected++
					}
					continue
				}
				k := key{it.pageID, it.BoxID}
				dest, ok := targets[k]
				if !ok {
					result.Missing++
					continue
				}
				if dest.box == nil {
					return document.ErrDuplicateID
				}
				targets[k] = target{}
				b := dest.box
				note := ""
				if b.Script != nil {
					note = b.Script.Notes
				}
				textDiff := domain.ClassifyThreeWay(it.CurrentText, b.Text, it.DraftText)
				noteDiff := domain.ClassifyThreeWay(it.originalNote, note, it.Note)
				conflict := FocusConflict{i, textDiff == domain.DiffConcurrent, noteDiff == domain.DiffConcurrent}
				if conflict.Text || conflict.Note {
					result.Conflicts = append(result.Conflicts, conflict)
				}
				if textDiff != domain.DiffIncoming && noteDiff != domain.DiffIncoming {
					if !conflict.Text && !conflict.Note {
						result.NoOp++
					}
					continue
				}
				if domain.IsLayerKindLocked(dest.page, domain.LayerText) {
					result.Locked++
					continue
				}
				if textDiff == domain.DiffIncoming {
					b.Text = it.DraftText
				}
				if noteDiff == domain.DiffIncoming {
					if b.Script == nil {
						b.Script = &domain.ScriptFields{}
					}
					b.Script.Notes = it.Note
				}
				result.Applied++
			}
			if result.Applied == 0 {
				if result.Locked > 0 {
					return domain.ErrLayerLocked
				}
				return document.ErrNoOp
			}
			return nil
		},
	})
	if err != nil {
		result.Applied = 0
	}
	return result, err
}
