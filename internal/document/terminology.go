package document

import (
	"context"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

const (
	TerminologyPreviewMaxBytes = domain.ScriptMaxBytes
	TerminologyMaxQueryBytes   = SearchMaxPatternBytes
	TerminologyMaxConflicts    = SearchMaxHits
	TerminologyTextMaxRunes    = searchTextRunes
	// Bound substring work as well as retained results for large legacy chapters.
	TerminologyPreviewMaxWork = 256 << 20
)

type TerminologyRow struct {
	PageIndex, BoxIndex          int
	PageID, BoxID, PageName      string
	Source, Speaker, Text, Style string
	Locked                       bool
	Issues                       []domain.TermMatch
	Memory                       *domain.TranslationMatch
}

type TerminologyEdit struct {
	Index int
	Text  string
}

type TerminologyResult struct {
	Applied, Conflicts, Locked, Missing, NoOp int
	GlossaryChanged                           bool
}

// A review retains text and a bounded graph only. Translation-memory indexes,
// project snapshots and image buffers expire when PreviewTerminology returns.
type TerminologyPreview struct {
	base                  SaveState
	scope                 domain.TerminologyScope
	originalScope         domain.TerminologyScope
	originalRaw, draftRaw string
	graph                 *domain.TerminologyIndex
	rows                  []TerminologyRow
	conflicts             []domain.TerminologyConflict
}

func (p *TerminologyPreview) Base() SaveState                { return p.base }
func (p *TerminologyPreview) Scope() domain.TerminologyScope { return p.scope }
func (p *TerminologyPreview) GlossaryChanged() bool          { return p.originalRaw != p.draftRaw }
func (p *TerminologyPreview) Conflicts() []domain.TerminologyConflict {
	return slices.Clone(p.conflicts)
}

func cloneTermMatches(in []domain.TermMatch) []domain.TermMatch {
	out := slices.Clone(in)
	for i := range out {
		if in[i].Relations == nil {
			continue
		}
		out[i].Relations = make(map[string][]string, len(in[i].Relations))
		for k, v := range in[i].Relations {
			out[i].Relations[k] = slices.Clone(v)
		}
	}
	return out
}

func (p *TerminologyPreview) Rows() []TerminologyRow {
	out := slices.Clone(p.rows)
	for i := range out {
		out[i].Issues = cloneTermMatches(out[i].Issues)
		if out[i].Memory != nil {
			match := *out[i].Memory
			out[i].Memory = &match
		}
	}
	return out
}

func (p *TerminologyPreview) Terms(query string) []domain.TerminologyTerm {
	if len(query) > TerminologyMaxQueryBytes || !utf8.ValidString(query) {
		return nil
	}
	matched := p.graph.SearchTerms(p.scope, query)
	return slices.DeleteFunc(p.graph.Terms(p.scope), func(t domain.TerminologyTerm) bool {
		_, ok := matched[t.Source]
		return !ok
	})
}

func terminologyIssueBytes(issues []domain.TermMatch) int {
	n := 0
	for _, hit := range issues {
		n += len(hit.Source) + len(hit.Target) + len(hit.Matched) + len(hit.Kind) + len(hit.PartOfSpeech)
		for k, links := range hit.Relations {
			n += len(k)
			for _, v := range links {
				n += len(v)
			}
		}
	}
	return n
}

func detachedTerminologyRow(row TerminologyRow) TerminologyRow {
	row.PageID, row.BoxID, row.PageName = strings.Clone(row.PageID), strings.Clone(row.BoxID), strings.Clone(row.PageName)
	row.Source, row.Text, row.Speaker, row.Style = strings.Clone(row.Source), strings.Clone(row.Text), strings.Clone(row.Speaker), strings.Clone(row.Style)
	if row.Memory != nil {
		e := &row.Memory.Entry
		e.ID, e.Source, e.Target = strings.Clone(e.ID), strings.Clone(e.Source), strings.Clone(e.Target)
		e.SourceLanguage, e.TargetLanguage, e.GlossaryKey = strings.Clone(e.SourceLanguage), strings.Clone(e.TargetLanguage), strings.Clone(e.GlossaryKey)
		e.Page, e.Style = strings.Clone(e.Page), strings.Clone(e.Style)
	}
	return row
}

func terminologyRowMatches(graph *domain.TerminologyIndex, scope domain.TerminologyScope, row TerminologyRow, query string, terms map[string]string) bool {
	if query == "" || strings.Contains(strings.ToLower(row.Source+"\n"+row.Text+"\n"+row.Speaker), query) {
		return true
	}
	for _, hit := range graph.Resolve(domain.TerminologyQuery{Scope: scope, Text: row.Source + "\n" + row.Text}) {
		if _, ok := terms[hit.Source]; ok {
			return true
		}
	}
	return false
}

// PreviewTerminology does not apply substitutions or mark TM pairs reviewed.
// Limits reject the whole preview, so a partial chapter never appears complete.
func PreviewTerminology(ctx context.Context, snap Snapshot, raw, query string) (*TerminologyPreview, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if snap.Project == nil || snap.State.ProjectID == "" || snap.State.ProjectID != snap.Project.ProjectID {
		return nil, domain.ErrStaleRevision
	}
	if len(query) > TerminologyMaxQueryBytes || !utf8.ValidString(query) {
		return nil, domain.ErrTerminologyLimit
	}
	if err := checkSearchIDs(ctx, snap.Project); err != nil {
		return nil, err
	}
	settings := snap.Project.Settings
	originalRaw := settings["translation-glossary"]
	if raw != originalRaw {
		if err := domain.ValidateGlossaryDraft(raw); err != nil {
			return nil, err
		}
	}
	originalScope, err := domain.TranslationScope(settings["source-language"], settings["target-language"], originalRaw, "", "")
	if err != nil {
		return nil, err
	}
	scope, err := domain.TranslationScope(settings["source-language"], settings["target-language"], raw, "", "")
	if err != nil {
		return nil, err
	}
	graph := domain.NewTerminologyIndex(snap.State.Revision, scope, raw, nil)
	plan := &TerminologyPreview{base: snap.State, scope: scope, originalScope: originalScope,
		originalRaw: strings.Clone(originalRaw), draftRaw: strings.Clone(raw), graph: graph}
	plan.base.ProjectID = strings.Clone(plan.base.ProjectID)
	query = strings.ToLower(strings.TrimSpace(query))
	terms := graph.SearchTerms(scope, query)
	remaining, scan, work := TerminologyPreviewMaxBytes, TerminologyPreviewMaxBytes, TerminologyPreviewMaxWork
	var voices []domain.ScriptRow
	surfaces := max(1, strings.Count(raw, "\n")+1)
	for pi := range snap.Project.Pages {
		pg := &snap.Project.Pages[pi]
		for bi := range pg.Boxes {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			b := &pg.Boxes[bi]
			source := domain.RecordedSource(*b)
			bytes := len(source) + len(b.Text)
			if bytes > scan || bytes > work/surfaces {
				return nil, domain.ErrTerminologyLimit
			}
			scan -= bytes
			work -= bytes * surfaces
			if !validTerminologyText(source) || !validTerminologyText(b.Text) {
				return nil, domain.ErrTerminologyLimit
			}
			row := TerminologyRow{PageIndex: pi, BoxIndex: bi, PageID: PageKey(*pg), BoxID: BoxKey(*b), PageName: pg.Name,
				Source: source, Text: b.Text, Style: domain.TranslationStyle(b.Style), Locked: domain.IsLayerKindLocked(pg, domain.LayerText)}
			if b.Script != nil {
				row.Speaker = b.Script.Speaker
			}
			metadataBytes := len(row.PageID) + len(row.BoxID) + len(row.PageName) + len(row.Speaker) + len(row.Style)
			if metadataBytes > scan {
				return nil, domain.ErrTerminologyLimit
			}
			scan -= metadataBytes
			// Include declared source references in the voice-conflict preview,
			// even while their candidate translation remains unresolved.
			voices = append(voices, domain.ScriptRow{ID: row.PageID + "/" + row.BoxID, Speaker: row.Speaker, Text: source + "\n" + row.Text})
			if !terminologyRowMatches(graph, scope, row, query, terms) {
				continue
			}
			row.Issues = graph.Issues(scope, domain.ScriptRow{Source: source, Text: b.Text})
			remaining -= bytes + len(row.PageID) + len(row.BoxID) + len(row.PageName) + len(row.Speaker) + len(row.Style) + terminologyIssueBytes(row.Issues)
			if remaining < 0 {
				return nil, domain.ErrTerminologyLimit
			}
			plan.rows = append(plan.rows, detachedTerminologyRow(row))
		}
	}
	// Fuzzy TM comparison is potentially chapter rows × stored source bytes.
	// Fence that work before the first lookup, retaining no partial review.
	memoryBytes := 0
	if memory := snap.Project.TranslationMemory; memory != nil {
		for _, entry := range memory.Entries {
			if entry.SourceLanguage == scope.SourceLanguage && entry.TargetLanguage == scope.TargetLanguage {
				memoryBytes += len(entry.Source)
			}
		}
	}
	if len(plan.rows) > 0 && memoryBytes > TerminologyPreviewMaxWork/len(plan.rows) {
		return nil, domain.ErrTerminologyLimit
	}
	memory := domain.NewTerminologyIndex(snap.State.Revision, scope, "", snap.Project.TranslationMemory)
	for i := range plan.rows {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		row := &plan.rows[i]
		if match, ok := memory.Lookup(domain.TerminologyQuery{Scope: scope, Text: row.Source, Page: row.PageName, Style: row.Style}); ok {
			row.Memory = &match
			remaining -= len(match.Entry.Source) + len(match.Entry.Target) + len(match.Entry.ID) + len(match.Entry.Page) + len(match.Entry.Style) + len(match.Entry.GlossaryKey)
			if remaining < 0 {
				return nil, domain.ErrTerminologyLimit
			}
			*row = detachedTerminologyRow(*row)
		}
	}
	plan.conflicts, err = graph.InspectConflicts(ctx, scope, voices, TerminologyMaxConflicts)
	if err != nil {
		return nil, err
	}
	for i := range plan.conflicts {
		conflict := &plan.conflicts[i]
		remaining -= len(conflict.Speaker) + len(conflict.Source) + len(conflict.Other) + len(conflict.RowID) + len(conflict.OtherRowID)
		if remaining < 0 {
			return nil, domain.ErrTerminologyLimit
		}
		conflict.Speaker = strings.Clone(conflict.Speaker)
		conflict.RowID, conflict.OtherRowID = strings.Clone(conflict.RowID), strings.Clone(conflict.OtherRowID)
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return plan, nil
}

func validTerminologyText(s string) bool {
	return len(s) <= searchFieldBytes && utf8.ValidString(s) && utf8.RuneCountInString(s) <= searchTextRunes
}

type terminologyChange struct {
	row  TerminologyRow
	text string
}

type terminologyCommand struct {
	ctx      context.Context
	plan     *TerminologyPreview
	changes  []terminologyChange
	glossary bool
	result   *TerminologyResult
}

func (p *TerminologyPreview) Command(ctx context.Context, edits []TerminologyEdit, glossary bool) (Command, *TerminologyResult, error) {
	if err := ctx.Err(); err != nil {
		return nil, nil, err
	}
	if len(edits) > len(p.rows) {
		return nil, nil, ErrSearchSelection
	}
	result := &TerminologyResult{}
	cmd := &terminologyCommand{ctx: ctx, plan: p, glossary: glossary, result: result}
	seen := make(map[int]bool, len(edits))
	bytes := TerminologyPreviewMaxBytes
	for _, edit := range edits {
		if edit.Index < 0 || edit.Index >= len(p.rows) || seen[edit.Index] || !validTerminologyText(edit.Text) {
			return nil, nil, ErrSearchSelection
		}
		seen[edit.Index] = true
		bytes -= len(edit.Text)
		if bytes < 0 {
			return nil, nil, domain.ErrTerminologyLimit
		}
		cmd.changes = append(cmd.changes, terminologyChange{row: p.rows[edit.Index], text: strings.Clone(edit.Text)})
	}
	return cmd, result, nil
}

func (*terminologyCommand) Meta() HistoryMeta {
	return HistoryMeta{Kind: "text", Label: "terminology_review"}
}

func (c *terminologyCommand) Execute(p *domain.Project) error {
	if err := c.ctx.Err(); err != nil {
		return err
	}
	*c.result = TerminologyResult{}
	if p == nil || p.ProjectID != c.plan.base.ProjectID || p.Settings["translation-glossary"] != c.plan.originalRaw ||
		p.Settings["source-language"] != c.plan.originalScope.SourceLanguage || p.Settings["target-language"] != c.plan.originalScope.TargetLanguage {
		return domain.ErrStaleRevision
	}
	if err := checkSearchIDs(c.ctx, p); err != nil {
		return err
	}
	type target struct{ page, box int }
	type rowKey struct{ page, box string }
	targets := make(map[rowKey]target)
	for pi := range p.Pages {
		pg := &p.Pages[pi]
		for bi := range pg.Boxes {
			targets[rowKey{PageKey(*pg), BoxKey(pg.Boxes[bi])}] = target{pi, bi}
		}
	}
	type accepted struct {
		target
		text string
	}
	var apply []accepted
	for _, change := range c.changes {
		if err := c.ctx.Err(); err != nil {
			return err
		}
		r := change.row
		t, ok := targets[rowKey{r.PageID, r.BoxID}]
		if !ok {
			c.result.Missing++
			continue
		}
		pg := &p.Pages[t.page]
		b := &pg.Boxes[t.box]
		if domain.IsLayerKindLocked(pg, domain.LayerText) {
			c.result.Locked++
			continue
		}
		speaker := ""
		if b.Script != nil {
			speaker = b.Script.Speaker
		}
		if domain.RecordedSource(*b) != r.Source || speaker != r.Speaker || domain.TranslationStyle(b.Style) != r.Style || pg.Name != r.PageName {
			c.result.Conflicts++
			continue
		}
		switch domain.ClassifyThreeWay(r.Text, b.Text, change.text) {
		case domain.DiffIncoming:
			apply = append(apply, accepted{t, change.text})
		case domain.DiffConcurrent:
			c.result.Conflicts++
		default:
			c.result.NoOp++
		}
	}
	if err := c.ctx.Err(); err != nil {
		return err
	}
	for _, a := range apply {
		p.Pages[a.page].Boxes[a.box].Text = a.text
	}
	c.result.Applied = len(apply)
	if c.glossary && c.plan.GlossaryChanged() {
		p.Settings["translation-glossary"] = c.plan.draftRaw
		c.result.GlossaryChanged = true
	}
	if c.result.Applied == 0 && !c.result.GlossaryChanged {
		return ErrNoOp
	}
	return nil
}
