package domain

import (
	"cmp"
	"context"
	"math"
	"slices"
	"strings"
)

type TerminologyConflict struct{ Speaker, Source, Other, RowID, OtherRowID string }

const TerminologyConflictMaxMentions = 16 * 1024

// Unresolved checks only source references against the current translation.
// Rendering a term in the source itself cannot satisfy this check.
func (idx *TerminologyIndex) Unresolved(scope TerminologyScope, row ScriptRow) []TermMatch {
	if scope != idx.scope || row.Source == "" || len(idx.terms) == 0 {
		return nil
	}
	hits := idx.resolve(foldTermLine(row.Source), foldTermLine(row.Text), false)
	var missing []TermMatch
	for _, hit := range hits {
		if hit.Translate && !hit.Rendered {
			missing = append(missing, hit)
		}
	}
	return missing
}

// Issues keeps at most one finding per term. A forbidden rendering is still
// actionable if the same balloon also contains the preferred wording.
func (idx *TerminologyIndex) Issues(scope TerminologyScope, row ScriptRow) []TermMatch {
	if scope != idx.scope || len(idx.terms) == 0 {
		return nil
	}
	line := foldTermLine(row.Text)
	var out []TermMatch
	if row.Source != "" {
		for _, hit := range idx.resolve(foldTermLine(row.Source), line, false) {
			if hit.Translate && !hit.Rendered {
				out = append(out, hit)
			}
		}
	}
	for _, term := range idx.terms {
		for _, s := range term.surfaces {
			if s.rank != forbiddenRank {
				continue
			}
			start, end := line.locate(s)
			if start < 0 {
				continue
			}
			out = append(out, TermMatch{Source: term.source, Target: term.target, PartOfSpeech: term.pos, Kind: "forbidden",
				Index: start, Matched: string(line.original[start:end]), Translate: term.translate, Relations: term.copyRelations()})
			break
		}
	}
	slices.SortFunc(out, func(a, b TermMatch) int {
		return cmp.Or(cmp.Compare(a.Source, b.Source), cmp.Compare(issuePriority(a), issuePriority(b)))
	})
	return slices.CompactFunc(out, func(a, b TermMatch) bool { return a.Source == b.Source })
}

func issuePriority(hit TermMatch) int {
	if hit.Kind == "forbidden" {
		return 0
	}
	return 1
}

// RecordedSource is deliberately empty when no source was recorded. QA must
// not treat the displayed translation as evidence of the original wording.
func RecordedSource(b Box) string {
	if b.Script != nil && strings.TrimSpace(b.Script.Source) != "" {
		return b.Script.Source
	}
	if b.TranslationStamp != nil {
		return b.TranslationStamp.Source
	}
	return ""
}

// Conflicts reports each declared conflict once per speaker, in reading order.
// Anonymous lines have independent voices. No replacement is inferred.
func (idx *TerminologyIndex) Conflicts(scope TerminologyScope, rows []ScriptRow) []TerminologyConflict {
	out, _ := idx.InspectConflicts(context.Background(), scope, rows, math.MaxInt)
	return out
}

// InspectConflicts bounds chapter-wide fan-out before allocating each finding.
// Overflow rejects the review instead of presenting a partial conflict list.
func (idx *TerminologyIndex) InspectConflicts(ctx context.Context, scope TerminologyScope, rows []ScriptRow, limit int) ([]TerminologyConflict, error) {
	if idx.scope != scope {
		return nil, nil
	}
	type voice struct {
		speaker   string
		anonymous int
	}
	type mention struct {
		voice
		source string
	}
	first := map[mention]string{}
	var out []TerminologyConflict
	for i, row := range rows {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		v := voice{speaker: termExact(row.Speaker)}
		seen := first
		if v.speaker == "" {
			v.anonymous = i + 1
			// An anonymous row cannot conflict with another row. Release its
			// mentions after this iteration while preserving named speakers.
			seen = make(map[mention]string)
		}
		hits := idx.Resolve(TerminologyQuery{Scope: scope, Text: row.Text})
		for _, h := range hits {
			if h.Kind == "forbidden" || len(h.Relations["conflict"]) == 0 {
				continue
			}
			key := mention{v, h.Source}
			if _, ok := seen[key]; ok {
				continue
			}
			mentions := len(first)
			if v.anonymous != 0 {
				mentions += len(seen)
			}
			if mentions >= TerminologyConflictMaxMentions {
				return nil, ErrTerminologyLimit
			}
			seen[key] = row.ID
			for _, other := range h.Relations["conflict"] {
				prior, ok := seen[mention{v, other}]
				if !ok {
					continue
				}
				if len(out) >= limit {
					return nil, ErrTerminologyLimit
				}
				out = append(out, TerminologyConflict{row.Speaker, other, h.Source, prior, row.ID})
			}
		}
	}
	return out, ctx.Err()
}

// MergeTerminologyRow previews a text-only proposal against three snapshots.
// Notes, status and revision always belong to the current row.
func MergeTerminologyRow(base, current, incoming ScriptRow) (ScriptRow, ScriptDiffKind) {
	for _, r := range []ScriptRow{current, incoming} {
		if base.ID == "" || r.ID != base.ID || r.Page != base.Page || r.Source != base.Source || r.Speaker != base.Speaker {
			return current, DiffConcurrent
		}
	}
	kind := ClassifyThreeWay(base.Text, current.Text, incoming.Text)
	if kind == DiffIncoming {
		current.Text = incoming.Text
	}
	return current, kind
}
