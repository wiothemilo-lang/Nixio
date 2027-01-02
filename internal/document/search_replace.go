package document

import (
	"context"
	"errors"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

type SearchScope string

const (
	SearchTranslation SearchScope = "translation"
	SearchSource      SearchScope = "source"
	SearchNotes       SearchScope = "notes"

	SearchMaxHits         = 1000
	SearchMaxPatternBytes = 4096
	SearchMaxCaptures     = 16
	SearchMaxBytes        = domain.ScriptMaxBytes
	// Mirror ValidateScript and ValidateScriptFields, including multi-byte text.
	searchTextRunes  = 16000
	searchNotesRunes = 1000
	searchFieldBytes = searchTextRunes * utf8.UTFMax
)

var (
	ErrSearchScope     = errors.New("SEARCH_INVALID_SCOPE")
	ErrSearchPattern   = errors.New("SEARCH_INVALID_PATTERN")
	ErrSearchEncoding  = errors.New("SEARCH_INVALID_UTF8")
	ErrSearchLimit     = errors.New("SEARCH_LIMIT_EXCEEDED")
	ErrSearchSelection = errors.New("SEARCH_INVALID_SELECTION")
)

// Regex controls the pattern only. Replacement is literal, including $ and backslashes.
type SearchQuery struct {
	Scope                SearchScope
	Pattern, Replacement string
	Regex, CaseSensitive bool
}

// SearchHit describes one frame, with all non-overlapping matches replaced.
type SearchHit struct {
	PageIndex, BoxIndex int
	PageID, BoxID       string
	Before, After       string
	Matches             int
}

// SearchPreview holds detached strings and coordinates only. Callers must pass
// Base() to Engine.ApplyAt, so a reopened document cannot reuse this plan.
type SearchPreview struct {
	base   SaveState
	scope  SearchScope
	hits   []SearchHit
	locked int
}

func (p *SearchPreview) Base() SaveState    { return p.base }
func (p *SearchPreview) Hits() []SearchHit  { return slices.Clone(p.hits) }
func (p *SearchPreview) SkippedLocked() int { return p.locked }

func (q SearchQuery) compile() (*regexp.Regexp, error) {
	switch q.Scope {
	case SearchTranslation, SearchSource, SearchNotes:
	default:
		return nil, ErrSearchScope
	}
	if len(q.Pattern) > SearchMaxPatternBytes || len(q.Replacement) > searchFieldBytes {
		return nil, ErrSearchLimit
	}
	if !utf8.ValidString(q.Pattern) || !utf8.ValidString(q.Replacement) {
		return nil, ErrSearchEncoding
	}
	if q.Pattern == "" {
		return nil, ErrSearchPattern
	}
	expr := q.Pattern
	if !q.Regex {
		expr = regexp.QuoteMeta(expr)
	}
	if !q.CaseSensitive {
		expr = "(?i)" + expr
	}
	re, err := regexp.Compile(expr)
	if err != nil {
		return nil, ErrSearchPattern
	}
	// Go's FindAll implementation can pad each match to the capture count,
	// including zero-width matches at every rune boundary.
	if re.NumSubexp() > SearchMaxCaptures {
		return nil, ErrSearchLimit
	}
	return re, nil
}

// Match ExtractScriptData's source precedence without editing provenance.
func searchField(b *domain.Box, scope SearchScope) string {
	switch scope {
	case SearchNotes:
		if b.Script == nil {
			return ""
		}
		return b.Script.Notes
	case SearchSource:
		if b.Script != nil {
			return b.Script.Source
		}
		if b.TranslationStamp != nil {
			return b.TranslationStamp.Source
		}
	}
	return b.Text
}

// Creating Script changes source precedence on the next script export. Keep
// the effective source and status even when only an empty notes field matched.
func replacedScript(b *domain.Box, scope SearchScope, after string) (*domain.ScriptFields, error) {
	var sf domain.ScriptFields
	if b.Script != nil {
		sf = *b.Script
	} else {
		sf.Source = searchField(b, SearchSource)
		sf.Status = "draft"
		if b.TranslationStamp != nil {
			sf.Status = "translated"
		}
	}
	if scope == SearchSource {
		sf.Source = after
	} else {
		sf.Notes = after
	}
	if len(sf.Source) > searchFieldBytes {
		return nil, ErrSearchLimit
	}
	if !utf8.ValidString(sf.Source) {
		return nil, ErrSearchEncoding
	}
	validated, err := domain.ValidateScriptFields(&sf)
	if err != nil {
		return nil, ErrSearchLimit
	}
	return validated, nil
}

func searchReplacement(before, replacement string, matches [][]int, scope SearchScope, remaining int) (string, error) {
	// Account for removed spans before multiplying. This also bounds zero-width
	// matches, without allocating a potentially huge ReplaceAll result first.
	unchanged := len(before)
	for _, m := range matches {
		unchanged -= m[1] - m[0]
	}
	limit := searchTextRunes
	if scope == SearchNotes {
		limit = searchNotesRunes
	}
	available := min(remaining, limit*utf8.UTFMax) - unchanged
	if available < 0 || len(replacement) > available/len(matches) {
		return "", ErrSearchLimit
	}
	var out strings.Builder
	out.Grow(unchanged + len(matches)*len(replacement))
	end := 0
	for _, m := range matches {
		out.WriteString(before[end:m[0]])
		out.WriteString(replacement)
		end = m[1]
	}
	out.WriteString(before[end:])
	if utf8.RuneCountInString(out.String()) > limit {
		return "", ErrSearchLimit
	}
	return out.String(), nil
}

// Check identities in linear time. Page and box keys together identify a frame;
// indices are also checked at execution, never used as fallback identities.
func checkSearchIDs(ctx context.Context, p *domain.Project) error {
	if len(p.Pages) > domain.ProjectPageLimit {
		return ErrSearchLimit
	}
	pages := make(map[string]bool)
	rows := 0
	for i := range p.Pages {
		pg := &p.Pages[i]
		if len(pg.Boxes) > domain.ScriptMaxRows-rows {
			return ErrSearchLimit
		}
		rows += len(pg.Boxes)
		if len(pg.Boxes) == 0 {
			continue
		}
		key := PageKey(*pg)
		if key == "" {
			return ErrPageNotFound
		}
		if pages[key] {
			return ErrDuplicateID
		}
		pages[key] = true
		boxes := make(map[string]bool, len(pg.Boxes))
		for j := range pg.Boxes {
			if err := ctx.Err(); err != nil {
				return err
			}
			id := BoxKey(pg.Boxes[j])
			if id == "" {
				return ErrBoxNotFound
			}
			if boxes[id] {
				return ErrDuplicateID
			}
			boxes[id] = true
		}
	}
	return nil
}

// PreviewSearchReplace scans placed boxes only. Limits reject the entire query;
// a truncated result must never look like a complete chapter-wide preview.
func PreviewSearchReplace(ctx context.Context, snap Snapshot, q SearchQuery) (*SearchPreview, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if snap.Project == nil || snap.State.ProjectID == "" || snap.Project.ProjectID != snap.State.ProjectID {
		return nil, domain.ErrStaleRevision
	}
	re, err := q.compile()
	if err != nil {
		return nil, err
	}
	if err := checkSearchIDs(ctx, snap.Project); err != nil {
		return nil, err
	}
	plan := &SearchPreview{base: snap.State, scope: q.Scope}
	plan.base.ProjectID = strings.Clone(plan.base.ProjectID)
	scan, remaining := SearchMaxBytes, SearchMaxBytes
	for pi := range snap.Project.Pages {
		pg := &snap.Project.Pages[pi]
		locked := domain.IsLayerKindLocked(pg, domain.LayerText)
		for bi := range pg.Boxes {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			b := &pg.Boxes[bi]
			before := searchField(b, q.Scope)
			if len(before) > min(scan, searchFieldBytes) {
				return nil, ErrSearchLimit
			}
			scan -= len(before)
			if !utf8.ValidString(before) {
				return nil, ErrSearchEncoding
			}
			if utf8.RuneCountInString(before) > searchTextRunes {
				return nil, ErrSearchLimit
			}
			if locked {
				if re.MatchString(before) {
					plan.locked++
				}
				continue
			}
			matches := re.FindAllStringIndex(before, searchTextRunes+1)
			if len(matches) == 0 {
				continue
			}
			if len(plan.hits) >= SearchMaxHits {
				return nil, ErrSearchLimit
			}
			pageID, boxID := PageKey(*pg), BoxKey(*b)
			remaining -= len(before) + len(pageID) + len(boxID)
			after, err := searchReplacement(before, q.Replacement, matches, q.Scope, remaining)
			if err != nil {
				return nil, err
			}
			if q.Scope != SearchTranslation && before != after {
				if _, err := replacedScript(b, q.Scope, after); err != nil {
					return nil, err
				}
			}
			remaining -= len(after)
			plan.hits = append(plan.hits, SearchHit{
				PageIndex: pi, BoxIndex: bi,
				PageID: strings.Clone(pageID), BoxID: strings.Clone(boxID),
				Before: strings.Clone(before), After: after, Matches: len(matches),
			})
		}
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return plan, nil
}

type searchCommand struct {
	ctx       context.Context
	projectID string
	scope     SearchScope
	hits      []SearchHit
}

// Command copies selected zero-based indices from the private plan, never from
// editable UI rows. Empty selections and identical replacements are no-ops.
func (p *SearchPreview) Command(ctx context.Context, selected []int) (Command, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if len(selected) > len(p.hits) {
		return nil, ErrSearchSelection
	}
	cmd := &searchCommand{ctx: ctx, projectID: p.base.ProjectID, scope: p.scope}
	seen := make(map[int]bool, len(selected))
	for _, i := range selected {
		if i < 0 || i >= len(p.hits) || seen[i] {
			return nil, ErrSearchSelection
		}
		seen[i] = true
		cmd.hits = append(cmd.hits, p.hits[i])
	}
	return cmd, nil
}

func (*searchCommand) Meta() HistoryMeta { return HistoryMeta{Kind: "text", Label: "search_replace"} }

func (c *searchCommand) Execute(p *domain.Project) error {
	if err := c.ctx.Err(); err != nil {
		return err
	}
	if p == nil || p.ProjectID != c.projectID {
		return domain.ErrStaleRevision
	}
	if err := checkSearchIDs(c.ctx, p); err != nil {
		return err
	}
	// Finish every fallible step before touching the first box, even for a
	// direct Execute call outside the engine's transaction.
	scripts := make([]*domain.ScriptFields, len(c.hits))
	for i, h := range c.hits {
		if err := c.ctx.Err(); err != nil {
			return err
		}
		if h.PageIndex >= len(p.Pages) {
			return domain.ErrStaleRevision
		}
		pg := &p.Pages[h.PageIndex]
		if PageKey(*pg) != h.PageID || h.BoxIndex >= len(pg.Boxes) {
			return domain.ErrStaleRevision
		}
		b := &pg.Boxes[h.BoxIndex]
		if BoxKey(*b) != h.BoxID || searchField(b, c.scope) != h.Before {
			return domain.ErrStaleRevision
		}
		if err := requireUnlockedLayer(pg, domain.LayerText); err != nil {
			return err
		}
		if c.scope != SearchTranslation && h.Before != h.After {
			sf, err := replacedScript(b, c.scope, h.After)
			if err != nil {
				return err
			}
			scripts[i] = sf
		}
	}
	if err := c.ctx.Err(); err != nil {
		return err
	}
	changed := false
	for i, h := range c.hits {
		if h.Before == h.After {
			continue
		}
		b := &p.Pages[h.PageIndex].Boxes[h.BoxIndex]
		changed = true
		if c.scope == SearchTranslation {
			b.Text = h.After
			continue
		}
		b.Script = scripts[i]
	}
	if !changed {
		return ErrNoOp
	}
	return nil
}
