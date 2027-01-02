package appcore

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"github.com/wiothemilo-lang/Nixio/internal/document"
	"github.com/wiothemilo-lang/Nixio/internal/domain"
	"github.com/wiothemilo-lang/Nixio/internal/render"
	"github.com/wiothemilo-lang/Nixio/internal/storage"
)

var (
	ErrHandoffChanged = storage.ErrHandoffChanged
	ErrInvalidHandoff = storage.ErrInvalidHandoff
	ErrNoBundledFonts = errors.New("NO_BUNDLED_FONTS")
)

type HandoffSelection struct {
	Kind                       string
	Script, QA, Fonts, Bundles bool
}

// Native has no linked-series store yet. Never manufacture series data from
// unreviewed names or include unrelated chapter notes by default.
func HandoffProfiles() []HandoffSelection {
	profiles := make([]HandoffSelection, 0, len(storage.HandoffProfiles))
	for _, kind := range slices.Sorted(maps.Keys(storage.HandoffProfiles)) {
		defaults := storage.HandoffProfiles[kind]
		profiles = append(profiles, HandoffSelection{Kind: kind, Script: slices.Contains(defaults, "script"),
			QA: slices.Contains(defaults, "qa"), Fonts: slices.Contains(defaults, "fonts")})
	}
	return profiles
}

// This lookup is lazy: no executable or font directory is required to read
// archives with only font inventory JSON or without font records altogether.
func loadHandoffFont(ctx context.Context, name string) ([]byte, error) {
	exe, err := os.Executable()
	if err != nil {
		return nil, ErrInvalidHandoff
	}
	return storage.BundledHandoffFonts(filepath.Join(filepath.Dir(exe), "fonts"))(ctx, name)
}

type HandoffInventory struct {
	Kind   string
	Pages  int
	Files  []storage.HandoffRecord
	ticket storage.HandoffReview
}

func VerifyHandoff(ctx context.Context, path string) (HandoffInventory, error) {
	ticket, err := storage.ReviewHandoff(ctx, path, loadHandoffFont)
	if err != nil {
		return HandoffInventory{}, err
	}
	m := ticket.Manifest()
	return HandoffInventory{Kind: m.Kind, Files: m.Records, Pages: ticket.PageCount(), ticket: ticket}, nil
}

func (v HandoffInventory) SaveEntry(ctx context.Context, name, dest string) error {
	var id string
	if filepath.Ext(name) == domain.ProjectExtension {
		id = document.NewEmptyProject().ProjectID
	}
	return v.ticket.SaveAs(ctx, name, dest, id)
}

func (c *Controller) RequestHandoffCopy(base document.SaveState, v HandoffInventory) (*ChapterLoad, error) {
	ticket := v.ticket
	if ticket.PageCount() == 0 {
		return nil, ErrInvalidHandoff
	}
	return c.requestChapter(&TransitionAction{base: base, Kind: "open_copy", readVerified: func(ctx context.Context) (domain.Project, error) {
		p, err := ticket.ReadProject(ctx)
		if err != nil {
			return domain.Project{}, err
		}
		p.ProjectID = document.NewEmptyProject().ProjectID
		return p, nil
	}})
}

type handoffFont struct {
	Family string `json:"family"`
	Source string `json:"source"`
	State  string `json:"state"`
}

func handoffFonts(p *domain.Project, known map[string]bool) ([]handoffFont, []string) {
	families := make(map[string]bool)
	for _, page := range p.Pages {
		for _, box := range page.Boxes {
			if box.Font != "" {
				families[box.Font] = true
			}
		}
	}
	rows := make([]handoffFont, 0, len(families))
	var bundled []string
	for _, family := range slices.Sorted(maps.Keys(families)) {
		row := handoffFont{family, "system", "system-unverified"}
		if len(storage.HandoffFontNames([]string{family})) > 0 {
			row.Source = "bundled"
			bundled = append(bundled, family)
		}
		if known[strings.ToLower(family)] {
			row.State = "loaded"
		}
		rows = append(rows, row)
	}
	return rows, storage.HandoffFontNames(bundled)
}

func handoffQA(p *domain.Project, known map[string]bool) ([]byte, error) {
	findings := domain.EvaluateChapterReadiness(p, known).Findings
	resolved := make(map[string]bool)
	if p.QAReview != nil {
		for _, row := range p.QAReview.Entries {
			// A stamped decision needs a matching current stamp. Unmatched
			// legacy stamps must not suppress a current native warning.
			if row.State != "open" && row.BoxStamp == "" {
				resolved[row.ID] = true
			}
		}
	}
	open := 0
	for _, finding := range findings {
		if !resolved[finding.ID] {
			open++
		}
	}
	return json.Marshal(map[string]int{"total": len(findings), "open": open})
}

// Export an immutable revision, including unsaved edits. Publication never
// marks the chapter saved, replaces another file, or changes the active path.
func (c *Controller) ExportHandoff(ctx context.Context, base document.SaveState, dest string, opt HandoffSelection) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if _, ok := storage.HandoffProfiles[opt.Kind]; !ok || !strings.EqualFold(filepath.Ext(dest), ".zip") {
		return ErrInvalidHandoff
	}
	snap := c.Snapshot()
	if !snap.State.SameRevision(base) {
		return domain.ErrStaleRevision
	}
	p := snap.Project
	if p == nil || len(p.Pages) == 0 {
		return ErrNoActivePage
	}
	opts := storage.HandoffOptions{Kind: opt.Kind, LoadAsset: loadHandoffFont, CreateOnly: true}
	for _, page := range p.Pages {
		if len(page.ImageBytes) == 0 {
			opts.SourcePath = c.ActivePath()
			break
		}
	}
	var known map[string]bool
	if opt.QA || opt.Fonts {
		known = render.KnownFontSet()
	}
	var err error
	if opt.Script {
		if opts.Extras.Script, err = storage.HandoffScript(*p); err != nil {
			return err
		}
	}
	if opt.QA {
		if opts.Extras.QA, err = handoffQA(p, known); err != nil {
			return err
		}
	}
	if opt.Fonts || opt.Bundles {
		rows, assets := handoffFonts(p, known)
		if opt.Fonts {
			if opts.Extras.Fonts, err = json.Marshal(rows); err != nil {
				return err
			}
		}
		if opt.Bundles {
			if len(assets) == 0 {
				return ErrNoBundledFonts
			}
			opts.AssetNames = assets
		}
	}
	if !base.SameRevision(c.DocumentState()) {
		return domain.ErrStaleRevision
	}
	_, err = storage.WriteHandoffAtomic(ctx, dest, *p, opts)
	return err
}
