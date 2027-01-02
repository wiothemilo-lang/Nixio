package agent

import (
	"context"
	"errors"

	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

func queryTerminology(ctx context.Context, draft *domain.Project, args map[string]any) (map[string]any, error) {
	idx, scope, err := domain.ProjectTerminology(0, draft.Settings, nil)
	if err != nil {
		return nil, err
	}
	terms := idx.SearchTerms(scope, strArg(args, "query"))
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	return map[string]any{"terms": terms, "count": len(terms)}, nil
}

// Keep the intermediate result bounded before runner-level wire truncation.
const glossaryCoverageLimit = 256

func inspectGlossaryCoverage(ctx context.Context, draft *domain.Project, _ map[string]any) (map[string]any, error) {
	idx, scope, err := domain.ProjectTerminology(0, draft.Settings, nil)
	if err != nil {
		return nil, err
	}
	var mismatches []map[string]any
	count, remaining := 0, domain.GlossaryMaxBytes
	for pi, pg := range draft.Pages {
		for _, bx := range pg.Boxes {
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			row := domain.ScriptRow{Source: domain.RecordedSource(bx), Text: bx.Text}
			for _, hit := range idx.Issues(scope, row) {
				count++
				remaining -= len(hit.Source) + len(hit.Target) + len(document.BoxKey(bx))
				if count <= glossaryCoverageLimit && remaining >= 0 {
					mismatches = append(mismatches, map[string]any{
						"pageIndex": pi + 1, "boxId": document.BoxKey(bx), "sourceTerm": hit.Source, "expectedTarget": hit.Target, "kind": hit.Kind,
					})
				}
			}
		}
	}
	return map[string]any{"termCount": idx.TermCount(), "mismatches": mismatches, "mismatchCount": count, "truncated": count != len(mismatches)}, nil
}

func updateGlossary(ctx context.Context, draft *domain.Project, args map[string]any) (map[string]any, error) {
	raw := draft.Settings["translation-glossary"]
	next, count, err := domain.UpdateGlossaryMapping(raw, strArg(args, "source"), strArg(args, "target"))
	if errors.Is(err, domain.ErrInvalidGlossary) {
		return nil, ErrBadArgs
	}
	if err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if draft.Settings == nil {
		return nil, domain.ErrInvalidProject
	}
	draft.Settings["translation-glossary"] = next
	return map[string]any{"updated": next != raw, "termCount": count}, nil
}
