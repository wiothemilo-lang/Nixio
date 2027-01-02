package domain

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand"
	"os/exec"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"
)

const terminologyDifferentialSeed int64 = 0x4e4958494f

// Import the local production oracle directly, without npm, generated fixtures,
// or network access. The projection includes the complete entry to catch a
// correct score attached to the wrong stored translation.
const terminologyDifferentialOracleJS = `
import { readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

const { translationMemoryScope, lookupTranslation } = await import(pathToFileURL(process.argv[1]).href)
const input = JSON.parse(readFileSync(0, "utf8"))
const scopes = (input.scopes ?? []).map(({ name, settings }) => ({
  name,
  scope: translationMemoryScope(settings),
}))
const lookups = (input.lookups ?? []).map(({ name, memory, query }) => {
  const found = lookupTranslation(memory, query)
  return {
    name,
    match: found ? {
      entry: found.entry,
      kind: found.kind,
      score: found.score,
      autoApplicable: found.autoApplicable,
    } : null,
  }
})
process.stdout.write(JSON.stringify({ scopes, lookups }))
`

type terminologyDifferentialSettings struct {
	Source          string `json:"source"`
	Target          string `json:"target"`
	Glossary        string `json:"glossary"`
	SeriesRevision  string `json:"seriesRevision"`
	SeriesSelection string `json:"seriesSelection"`
}

type terminologyDifferentialScope struct {
	SourceLanguage string `json:"sourceLanguage"`
	TargetLanguage string `json:"targetLanguage"`
	GlossaryKey    string `json:"glossaryKey"`
}

func (s terminologyDifferentialScope) goScope() TerminologyScope {
	return TerminologyScope{s.SourceLanguage, s.TargetLanguage, s.GlossaryKey}
}

type terminologyDifferentialScopeCase struct {
	Name     string                          `json:"name"`
	Settings terminologyDifferentialSettings `json:"settings"`
}

type terminologyDifferentialQuery struct {
	Scope terminologyDifferentialScope `json:"scope"`
	Text  string                       `json:"text"`
	Page  string                       `json:"page"`
	Style string                       `json:"style"`
}

type terminologyDifferentialLookupCase struct {
	Name   string                       `json:"name"`
	Memory TranslationMemory            `json:"memory"`
	Query  terminologyDifferentialQuery `json:"query"`
}

type terminologyDifferentialMatch struct {
	Entry          TMEntry `json:"entry"`
	Kind           string  `json:"kind"`
	Score          float64 `json:"score"`
	AutoApplicable bool    `json:"autoApplicable"`
}

type terminologyDifferentialRequest struct {
	Scopes  []terminologyDifferentialScopeCase  `json:"scopes"`
	Lookups []terminologyDifferentialLookupCase `json:"lookups"`
}

type terminologyDifferentialResponse struct {
	Scopes []struct {
		Name  string                       `json:"name"`
		Scope terminologyDifferentialScope `json:"scope"`
	} `json:"scopes"`
	Lookups []struct {
		Name  string                        `json:"name"`
		Match *terminologyDifferentialMatch `json:"match"`
	} `json:"lookups"`
}

func terminologyDifferentialOracle(t *testing.T, request terminologyDifferentialRequest) terminologyDifferentialResponse {
	t.Helper()
	node, err := exec.LookPath("node")
	if errors.Is(err, exec.ErrNotFound) {
		t.Skipf("Node.js is unavailable on PATH; the local translation-memory oracle requires Node.js: %v", err)
	}
	if err != nil {
		t.Fatalf("locate Node.js for the local translation-memory oracle: %v", err)
	}
	oracle, err := filepath.Abs(filepath.Join("..", "..", "src", "translation-memory.js"))
	if err != nil {
		t.Fatal(err)
	}
	payload, err := json.Marshal(request)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, node, "--input-type=module", "-e", terminologyDifferentialOracleJS, oracle)
	cmd.Stdin = bytes.NewReader(payload)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	output, err := cmd.Output()
	if err != nil {
		t.Fatalf("local translation-memory oracle failed: %v (context: %v)\n%s", err, ctx.Err(), stderr.String())
	}
	var response terminologyDifferentialResponse
	if err := json.Unmarshal(output, &response); err != nil {
		t.Fatalf("decode local translation-memory oracle: %v\n%s\n%s", err, output, stderr.String())
	}
	if len(response.Scopes) != len(request.Scopes) || len(response.Lookups) != len(request.Lookups) {
		t.Fatalf("oracle returned %d scopes and %d lookups for %d scopes and %d lookups", len(response.Scopes), len(response.Lookups), len(request.Scopes), len(request.Lookups))
	}
	for i, fixture := range request.Scopes {
		if response.Scopes[i].Name != fixture.Name {
			t.Fatalf("oracle scope %d belongs to %q, want %q", i, response.Scopes[i].Name, fixture.Name)
		}
	}
	for i, fixture := range request.Lookups {
		if response.Lookups[i].Name != fixture.Name {
			t.Fatalf("oracle lookup %d belongs to %q, want %q", i, response.Lookups[i].Name, fixture.Name)
		}
	}
	return response
}

func terminologyDifferentialAssertScopes(t *testing.T, fixtures []terminologyDifferentialScopeCase, oracle terminologyDifferentialResponse) {
	t.Helper()
	for i, fixture := range fixtures {
		t.Run(fixture.Name, func(t *testing.T) {
			s := fixture.Settings
			got, err := TranslationScope(s.Source, s.Target, s.Glossary, s.SeriesRevision, s.SeriesSelection)
			if err != nil {
				t.Fatalf("TranslationScope rejected an oracle fixture: %v; settings=%+v", err, s)
			}
			want := oracle.Scopes[i].Scope.goScope()
			if got != want {
				input, err := json.Marshal(s)
				if err != nil {
					t.Fatal(err)
				}
				t.Errorf("TranslationScope = %+v; JavaScript = %+v; settings=%s", got, want, input)
			}
		})
	}
}

func terminologyDifferentialAssertLookups(t *testing.T, fixtures []terminologyDifferentialLookupCase, oracle terminologyDifferentialResponse) {
	t.Helper()
	for i, fixture := range fixtures {
		t.Run(fixture.Name, func(t *testing.T) {
			q := fixture.Query
			idx := NewTerminologyIndex(7, q.Scope.goScope(), "", &fixture.Memory)
			// Repeated lookups exercise map iteration and ensure the snapshot is
			// read-only even when candidates from several tiers have equal scores.
			for attempt := range 8 {
				match, found := idx.Lookup(TerminologyQuery{Scope: q.Scope.goScope(), Text: q.Text, Page: q.Page, Style: q.Style})
				var got *terminologyDifferentialMatch
				if found {
					got = &terminologyDifferentialMatch{match.Entry, match.Kind, match.Score, match.AutoApplicable}
				}
				want := oracle.Lookups[i].Match
				if !reflect.DeepEqual(got, want) {
					input, err := json.Marshal(fixture)
					if err != nil {
						t.Fatal(err)
					}
					t.Fatalf("Lookup attempt %d = %+v; JavaScript = %+v; fixture=%s", attempt+1, got, want, input)
				}
			}
		})
	}
}

func terminologyDifferentialEntry(scope terminologyDifferentialScope, entry TMEntry) TMEntry {
	entry.SourceLanguage, entry.TargetLanguage, entry.GlossaryKey = scope.SourceLanguage, scope.TargetLanguage, scope.GlossaryKey
	if entry.Target == "" {
		entry.Target = "target:" + entry.ID
	}
	entry.Confidence = 0.6
	if entry.Reviewed {
		entry.Confidence = 1
	}
	entry.CreatedAt = 1
	return entry
}

func terminologyDifferentialLookup(name string, scope terminologyDifferentialScope, text, page, style string, entries ...TMEntry) terminologyDifferentialLookupCase {
	return terminologyDifferentialLookupCase{
		Name:   name,
		Memory: TranslationMemory{Version: TranslationMemoryVersion, Entries: append([]TMEntry{}, entries...)},
		Query:  terminologyDifferentialQuery{Scope: scope, Text: text, Page: page, Style: style},
	}
}

func TestTerminologyDifferentialScopeMatchesJavaScript(t *testing.T) {
	var fixtures []terminologyDifferentialScopeCase
	add := func(name, glossary, revision, selection string) {
		fixtures = append(fixtures, terminologyDifferentialScopeCase{
			Name: name,
			Settings: terminologyDifferentialSettings{
				Source: "ja", Target: "vi", Glossary: glossary,
				SeriesRevision: revision, SeriesSelection: selection,
			},
		})
	}
	add("empty_glossary", "", "", "")
	add("canonical_pair", "先生 = Thầy", "", "")
	add("comments_and_separator_styles", "# note\r\n山 : Núi\r\n// note\r\n先生 -> Thầy\r\n", "", "")
	add("directives_and_relations", "先生 = Thầy\n@alias せんせい\n@variant Giáo viên\n@prefer Thầy giáo\n@forbid Sư phụ\n@pos honorific\n@conflict 悟\n悟 = Gojo\n@keep", "", "")
	add("unknown_and_orphan_directives", "@future orphan\nA = B\n@future note\n@related C\nC = D", "", "")
	add("invalid_line_resets_directives", "A = B\nAB\n@alias orphan\nC = D\n= E\nF ->", "", "")
	add("duplicate_pairs_keep_structure", "A = B\n@alias Bee\nA = C\n@keep", "", "")
	add("separator_precedence", "A -> B: C\nD : E = F\nG = H -> I", "", "")
	add("vietnamese_composition", "か\u3099 = Đa\u0303 hie\u0302\u0309u?!\n@KEEP", "", "")
	add("supported_unicode_whitespace", "\u00a0A\u2003=\tB\u00a0\nC = D", "", "")
	add("supplementary_and_bmp_sort_order", "\U00020bb7 = Yoshi\n\ue000 = Private\n\uf8ff = Private two\n\U00010400 = Letter", "", "")
	add("symbols_and_punctuation", "Hero = Anh hùng!? 😀\n@alias HERO-1", "", "")
	add("series_revision_and_selection", "山 = Núi", "r2", "main")
	add("series_selection_without_revision", "山 = Núi", "", "ignored")
	fixtures = append(fixtures,
		terminologyDifferentialScopeCase{Name: "empty_languages", Settings: terminologyDifferentialSettings{Glossary: "A = B"}},
		terminologyDifferentialScopeCase{Name: "language_fields_keep_separators", Settings: terminologyDifferentialSettings{Source: "ja:vi", Target: "en|vi", Glossary: "A = B", SeriesRevision: "r:2", SeriesSelection: "main:alt"}},
	)

	rng := rand.New(rand.NewSource(terminologyDifferentialSeed))
	groups := []struct {
		source, target string
		directives     []string
	}{
		{"先生", "Thầy", []string{"@alias せんせい", "@pos honorific"}},
		{"悟", "Gojo", []string{"@forbid Goyo", "@pos name"}},
		{"灯台", "Hải đăng", []string{"@alias Lighthouse"}},
		{"Café", "Coffee", []string{"@variant Java"}},
		{"山", "Núi", []string{"@keep", "@related 先生"}},
	}
	separators := []string{" = ", " -> ", " : "}
	languages := []string{"ja", "vi", "en", ""}
	revisions := []string{"", "r1", "r2"}
	selections := []string{"", "main", "alt"}
	for i := range 48 {
		lines := []string{"# seeded formatting"}
		order := rng.Perm(len(groups))
		for _, n := range order[:2+rng.Intn(len(groups)-1)] {
			group := groups[n]
			lines = append(lines, "\t"+group.source+separators[rng.Intn(len(separators))]+group.target+"  ")
			for _, directive := range group.directives {
				lines = append(lines, "  "+directive+"\t")
			}
		}
		eol := "\n"
		if rng.Intn(2) == 0 {
			eol = "\r\n"
		}
		fixtures = append(fixtures, terminologyDifferentialScopeCase{
			Name: fmt.Sprintf("seed_%x_case_%02d", terminologyDifferentialSeed, i),
			Settings: terminologyDifferentialSettings{
				Source: languages[rng.Intn(len(languages))], Target: languages[rng.Intn(len(languages))],
				Glossary:       strings.Join(lines, eol) + eol,
				SeriesRevision: revisions[rng.Intn(len(revisions))], SeriesSelection: selections[rng.Intn(len(selections))],
			},
		})
	}
	oracle := terminologyDifferentialOracle(t, terminologyDifferentialRequest{Scopes: fixtures})
	terminologyDifferentialAssertScopes(t, fixtures, oracle)
}

func TestTerminologyDifferentialLookupMatchesJavaScript(t *testing.T) {
	scope := terminologyDifferentialScope{"ja", "vi", "g:r2:main"}
	previous := terminologyDifferentialScope{"ja", "vi", "g:r1:main"}
	selection := terminologyDifferentialScope{"ja", "vi", "g:r2:alt"}
	foreignSource := terminologyDifferentialScope{"zh", "vi", "g:r2:main"}
	foreignTarget := terminologyDifferentialScope{"ja", "en", "g:r2:main"}
	foreignGlossary := terminologyDifferentialScope{"ja", "vi", "other:r2:main"}
	entry := func(e TMEntry) TMEntry { return terminologyDifferentialEntry(scope, e) }
	var fixtures []terminologyDifferentialLookupCase
	add := func(name, text, page, style string, entries ...TMEntry) {
		fixtures = append(fixtures, terminologyDifferentialLookup(name, scope, text, page, style, entries...))
	}
	add("empty_memory", "hello", "", "")
	add("empty_query", "", "", "", entry(TMEntry{ID: "stored", Source: "hello", Reviewed: true}))
	add("whitespace_query", " \t\n", "", "", entry(TMEntry{ID: "stored", Source: "hello", Reviewed: true}))
	add("reviewed_exact_is_automatic", "hello", "", "", entry(TMEntry{ID: "reviewed", Source: "hello", Reviewed: true}))
	add("machine_exact_needs_review", "hello", "", "", entry(TMEntry{ID: "machine", Source: "hello"}))
	add("case_and_punctuation_are_near", "hello", "", "", entry(TMEntry{ID: "folded", Source: "HELLO!", Reviewed: true}))
	add("dice_similarity", "abcdefghik", "", "", entry(TMEntry{ID: "dice", Source: "abcdefghij", Reviewed: true}))
	add("machine_dice_rounding", "abcdefghik", "", "", entry(TMEntry{ID: "machine-dice", Source: "abcdefghij"}))
	add("below_dice_threshold", "abcdefghij", "", "", entry(TMEntry{ID: "unrelated", Source: "せんせい", Reviewed: true}))
	add("one_character_has_no_dice_profile", "a", "", "", entry(TMEntry{ID: "longer", Source: "ab", Reviewed: true}))
	add("one_character_can_be_exact", "猫", "", "", entry(TMEntry{ID: "single", Source: "猫", Reviewed: true}))
	add("language_and_glossary_decoys", "hello", "p1", "Ink|20|left",
		terminologyDifferentialEntry(foreignSource, TMEntry{ID: "wrong-source-language", Source: "hello", Reviewed: true, Page: "p1", Style: "Ink|20|left", Hits: 99}),
		terminologyDifferentialEntry(foreignTarget, TMEntry{ID: "wrong-target-language", Source: "hello", Reviewed: true, Page: "p1", Style: "Ink|20|left", Hits: 99}),
		terminologyDifferentialEntry(foreignGlossary, TMEntry{ID: "wrong-glossary", Source: "hello", Reviewed: true, Page: "p1", Style: "Ink|20|left", Hits: 99}),
		entry(TMEntry{ID: "current", Source: "hello", Reviewed: true}),
	)
	add("foreign_scopes_cannot_supply_a_match", "hello", "", "",
		terminologyDifferentialEntry(foreignSource, TMEntry{ID: "wrong-language", Source: "hello", Reviewed: true}),
		terminologyDifferentialEntry(foreignGlossary, TMEntry{ID: "wrong-glossary", Source: "hello", Reviewed: true}),
	)
	add("reviewed_previous_series_is_near", "hello", "", "", terminologyDifferentialEntry(previous, TMEntry{ID: "previous", Source: "hello", Reviewed: true}))
	add("machine_previous_series_is_excluded", "hello", "", "", terminologyDifferentialEntry(previous, TMEntry{ID: "previous-machine", Source: "hello"}))
	add("previous_series_requires_exact_source", "hello", "", "", terminologyDifferentialEntry(previous, TMEntry{ID: "previous-folded", Source: "HELLO!", Reviewed: true}))
	add("other_series_selection_is_near", "hello", "", "", terminologyDifferentialEntry(selection, TMEntry{ID: "other-selection", Source: "hello", Reviewed: true}))
	add("reviewed_near_outranks_machine_exact", "hello", "p1", "Ink|20|left",
		entry(TMEntry{ID: "machine-exact", Source: "hello", Page: "p1", Style: "Ink|20|left", Hits: 99, UpdatedAt: 99}),
		entry(TMEntry{ID: "reviewed-near", Source: "HELLO!", Reviewed: true}),
	)
	add("reviewed_breaks_an_equal_weighted_score", "abcdex", "p1", "Ink|20|left",
		entry(TMEntry{ID: "machine-exact", Source: "abcdex", Page: "p1", Style: "Ink|20|left", Hits: 99, UpdatedAt: 99}),
		entry(TMEntry{ID: "reviewed-dice", Source: "abcdey", Reviewed: true}),
	)
	add("page_precedes_style_hits_and_time", "hello", "p1", "Ink|20|left",
		entry(TMEntry{ID: "other-page", Source: "hello", Reviewed: true, Page: "p2", Style: "Ink|20|left", Hits: 99, UpdatedAt: 99}),
		entry(TMEntry{ID: "same-page", Source: "hello", Reviewed: true, Page: "p1", Style: "Other|12|right"}),
	)
	add("style_precedes_hits_and_time", "hello", "", "Ink|20|left",
		entry(TMEntry{ID: "other-style", Source: "hello", Reviewed: true, Style: "Other|12|right", Hits: 99, UpdatedAt: 99}),
		entry(TMEntry{ID: "same-style", Source: "hello", Reviewed: true, Style: "Ink|20|left"}),
	)
	add("hits_precede_time", "hello", "", "",
		entry(TMEntry{ID: "newer", Source: "hello", Reviewed: true, Hits: 1, UpdatedAt: 99}),
		entry(TMEntry{ID: "more-hits", Source: "hello", Reviewed: true, Hits: 2, UpdatedAt: 1}),
	)
	add("updated_time_breaks_a_tie", "hello", "", "",
		entry(TMEntry{ID: "older", Source: "hello", Reviewed: true, UpdatedAt: 1}),
		entry(TMEntry{ID: "newer", Source: "hello", Reviewed: true, UpdatedAt: 2}),
	)
	add("empty_context_has_no_page_or_style_preference", "hello", "", "",
		entry(TMEntry{ID: "empty-context", Source: "hello", Reviewed: true}),
		entry(TMEntry{ID: "more-hits", Source: "hello", Reviewed: true, Page: "p2", Style: "Ink|20|left", Hits: 1}),
	)
	first := entry(TMEntry{ID: "first", Source: "hello", Reviewed: true})
	second := entry(TMEntry{ID: "second", Source: "hello", Reviewed: true})
	add("full_tie_uses_first_position", "hello", "", "", first, second)
	add("full_tie_follows_reversed_storage", "hello", "", "", second, first)
	folded := entry(TMEntry{ID: "folded", Source: "HELLO!", Reviewed: true})
	prior := terminologyDifferentialEntry(previous, TMEntry{ID: "previous", Source: "hello", Reviewed: true})
	add("folded_precedes_series_on_full_tie", "hello", "", "", folded, prior)
	add("series_precedes_folded_on_full_tie", "hello", "", "", prior, folded)
	exact := entry(TMEntry{ID: "exact", Source: "aba", Reviewed: true})
	dice := entry(TMEntry{ID: "dice-identical", Source: "bab", Reviewed: true})
	add("exact_precedes_dice_on_full_tie", "aba", "", "", exact, dice)
	add("dice_precedes_exact_on_full_tie", "aba", "", "", dice, exact)
	add("repeated_bigrams_use_multiplicities", "ababa", "", "", entry(TMEntry{ID: "repeated", Source: "babab", Reviewed: true}))
	add("current_reviewed_exact_outranks_previous", "hello", "", "", prior, first)

	// Keep fixtures inside both runtimes' persistence limits. Different storage
	// validators are outside this comparison of scope and lookup semantics.
	rng := rand.New(rand.NewSource(terminologyDifferentialSeed))
	texts := []string{
		"Đã hiểu!", "da hieu", "Đa\u0303 hie\u0302\u0309u!", "má", "mà", "ma",
		"Café", "Cafe\u0301", "cafe", "hello", "HELLO!",
		"abcdefghij", "abcdefghik", "aba", "bab", "ababa", "babab",
		"おはよう", "おはよう！", "せんせい", "が", "か", "ぱ", "は",
		"\U00010428abcdefghij", "\U00010428abcdefghik",
	}
	scopes := []terminologyDifferentialScope{scope, previous, selection, foreignSource, foreignTarget, foreignGlossary}
	pages := []string{"", "p1", "p2", "p3"}
	styles := []string{"", "Ink|20|left", "Ink|21|left", "Noto Sans|20|center"}
	for i := range 64 {
		queryText := texts[rng.Intn(len(texts))]
		queryScope := scopes[rng.Intn(len(scopes))]
		entries := make([]TMEntry, 24)
		for j := range entries {
			source := texts[rng.Intn(len(texts))]
			if j%5 == 0 {
				source = queryText
			}
			entries[j] = terminologyDifferentialEntry(scopes[rng.Intn(len(scopes))], TMEntry{
				ID: fmt.Sprintf("seed-%02d-entry-%02d", i, j), Source: source,
				Reviewed: rng.Intn(2) == 0, Page: pages[rng.Intn(len(pages))], Style: styles[rng.Intn(len(styles))],
				Hits: rng.Intn(3), UpdatedAt: int64(rng.Intn(4)),
			})
		}
		rng.Shuffle(len(entries), func(a, b int) { entries[a], entries[b] = entries[b], entries[a] })
		if i%3 == 0 {
			queryText = " \t" + queryText + "\n"
		}
		fixtures = append(fixtures, terminologyDifferentialLookup(
			fmt.Sprintf("seed_%x_case_%02d", terminologyDifferentialSeed, i), queryScope, queryText,
			pages[rng.Intn(len(pages))], styles[rng.Intn(len(styles))], entries...,
		))
	}
	oracle := terminologyDifferentialOracle(t, terminologyDifferentialRequest{Lookups: fixtures})
	terminologyDifferentialAssertLookups(t, fixtures, oracle)
}

func TestTerminologyDifferentialUnicodeMatchesJavaScript(t *testing.T) {
	// The compact Go composition table is documented as partial. Keep strict
	// legacy assertions for these inputs so unsupported Unicode remains visible
	// as a compatibility failure, including accidental automatic exact matches.
	var scopes []terminologyDifferentialScopeCase
	for _, fixture := range []struct{ name, glossary string }{
		{"greek_precomposed_accent", "ά = A"},
		{"greek_decomposed_accent", "α\u0301 = A"},
		{"greek_final_sigma", "ΟΣ = A"},
		{"latin_extended_b_accent", "ǘ = A"},
		{"latin_extended_b_decomposed", "u\u0308\u0301 = A"},
		{"hangul_composed", "가 = A"},
		{"hangul_decomposed", "\u1100\u1161 = A"},
		{"leading_bom_pair", "\ufeffA = B"},
		{"leading_bom_comment", "\ufeff# note\nA = B"},
		{"next_line_is_not_legacy_whitespace", "A\u0085B = C"},
	} {
		scopes = append(scopes, terminologyDifferentialScopeCase{
			Name: fixture.name,
			Settings: terminologyDifferentialSettings{
				Source: "ja", Target: "vi", Glossary: fixture.glossary,
			},
		})
	}
	scope := terminologyDifferentialScope{"ja", "vi", "unicode"}
	var lookups []terminologyDifferentialLookupCase
	for _, fixture := range []struct{ name, source, query string }{
		{"vietnamese_exact_composition", "Đã hiểu", "Đa\u0303 hie\u0302\u0309u"},
		{"different_vietnamese_tones_are_near", "má", "mà"},
		{"voiced_kana_exact_composition", "が", "か\u3099"},
		{"semivoiced_kana_exact_composition", "ぱ", "は\u309a"},
		{"different_kana_voicing_is_near", "か", "が"},
		{"katakana_width_is_preserved", "ｶ", "カ"},
		{"emoji_removal_is_only_near", "😀hello", "hello"},
		{"supplementary_letter_dice_uses_utf16", "\U00010428abcdefghij", "\U00010428abcdefghik"},
		{"greek_exact_composition", "ά", "α\u0301"},
		{"greek_final_sigma_fold", "ΟΣ", "ος"},
		{"latin_extended_b_exact_composition", "ǘ", "u\u0308\u0301"},
		{"hangul_exact_composition", "가", "\u1100\u1161"},
		{"angstrom_canonical_equivalence", "Å", "A\u030a"},
		{"leading_bom_exact_normalization", "ready", "\ufeffready"},
		{"next_line_must_not_become_an_exact_space", "A\u0085B", "A B"},
		{"punctuation_only_folded_suggestion", "!", "?"},
		{"symbols_only_folded_suggestion", "☀", "☁"},
	} {
		lookups = append(lookups, terminologyDifferentialLookup(fixture.name, scope, fixture.query, "", "",
			terminologyDifferentialEntry(scope, TMEntry{ID: fixture.name, Source: fixture.source, Reviewed: true}),
		))
	}
	oracle := terminologyDifferentialOracle(t, terminologyDifferentialRequest{Scopes: scopes, Lookups: lookups})
	t.Run("scope", func(t *testing.T) { terminologyDifferentialAssertScopes(t, scopes, oracle) })
	t.Run("lookup", func(t *testing.T) { terminologyDifferentialAssertLookups(t, lookups, oracle) })
}
