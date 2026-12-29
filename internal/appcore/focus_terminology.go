package appcore

import (
	"context"
	"fmt"
	"strings"

	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
)

// DialogueFocusRows prepares editable rows without graph or fuzzy matching.
// The shell can show them immediately while hints run on its bounded worker.
func (c *Controller) DialogueFocusRows() (document.SaveState, []FocusItem) {
	snap := c.Snapshot()
	return snap.State, dialogueFocusRows(snap)
}

func (c *Controller) PrepareDialogueFocusHints(ctx context.Context, base document.SaveState) ([]FocusItem, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if !c.terminologyAvailable() || !base.SameRevision(c.DocumentState()) {
		return nil, domain.ErrStaleRevision
	}
	snap := c.Snapshot()
	if !base.SameRevision(snap.State) {
		return nil, domain.ErrStaleRevision
	}
	items := dialogueFocusRows(snap)
	if err := populateFocusHints(ctx, snap, items); err != nil {
		return nil, err
	}
	if !c.terminologyAvailable() || !base.SameRevision(c.DocumentState()) {
		return nil, domain.ErrStaleRevision
	}
	return items, ctx.Err()
}

func populateFocusHints(ctx context.Context, snap document.Snapshot, items []FocusItem) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if snap.Project == nil || len(items) == 0 {
		return nil
	}
	raw := snap.Project.Settings["translation-glossary"]
	scope, err := domain.TranslationScope(snap.Project.Settings["source-language"], snap.Project.Settings["target-language"], raw, "", "")
	if err != nil {
		return err
	}
	// Share the chapter preview budget. Refuse before constructing the index
	// or comparing any pair; manual review remains available without hints.
	memoryBytes := 0
	if memory := snap.Project.TranslationMemory; memory != nil {
		for _, entry := range memory.Entries {
			if entry.SourceLanguage == scope.SourceLanguage && entry.TargetLanguage == scope.TargetLanguage {
				memoryBytes += len(entry.Source)
			}
		}
	}
	if memoryBytes > document.TerminologyPreviewMaxWork/len(items) {
		return domain.ErrTerminologyLimit
	}
	work, bytes := document.TerminologyPreviewMaxWork, document.TerminologyPreviewMaxBytes
	surfaces := max(1, strings.Count(raw, "\n")+1)
	for _, item := range items {
		if err := ctx.Err(); err != nil {
			return err
		}
		n := len(item.Source) + len(item.CurrentText)
		if n > bytes || n > work/surfaces {
			return domain.ErrTerminologyLimit
		}
		bytes -= n
		work -= n * surfaces
	}
	index := domain.NewTerminologyIndex(snap.State.Revision, scope, raw, snap.Project.TranslationMemory)
	for i := range items {
		if err := ctx.Err(); err != nil {
			return err
		}
		item := &items[i]
		q := domain.TerminologyQuery{Scope: scope, Text: item.Source, Page: item.PageName, Style: item.style}
		for _, hit := range index.Resolve(q) {
			n := len(hit.Source) + len(hit.Target) + len(" -> ")
			if n > bytes {
				return domain.ErrTerminologyLimit
			}
			bytes -= n
			item.GlossaryHits = append(item.GlossaryHits, fmt.Sprintf("%s -> %s", hit.Source, hit.Target))
		}
		if match, ok := index.Lookup(q); ok {
			pair := fmt.Sprintf("%s -> %s", match.Entry.Source, match.Entry.Target)
			duplicate := false
			for _, hit := range item.GlossaryHits {
				duplicate = duplicate || hit == pair
			}
			if !duplicate {
				if len(pair) > bytes {
					return domain.ErrTerminologyLimit
				}
				bytes -= len(pair)
				item.GlossaryHits = append(item.GlossaryHits, pair)
			}
		}
	}
	return ctx.Err()
}
