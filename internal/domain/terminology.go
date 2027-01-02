package domain

import (
	"cmp"
	"slices"
	"strings"
	"unicode/utf8"
)

type TerminologyScope struct{ SourceLanguage, TargetLanguage, GlossaryKey string }
type TerminologyQuery struct {
	Scope             TerminologyScope
	Text, Page, Style string
}
type TermMatch struct {
	Source, Target, PartOfSpeech, Kind, Matched string
	Index                                       int // Zero-based rune offset in the original, unfolded line.
	Rendered, Translate                         bool
	Relations                                   map[string][]string
}
type TerminologyIndex struct {
	revision int64
	scope    TerminologyScope
	terms    []*graphTerm
	memory   terminologyMemory
}

// NewTerminologyIndex snapshots one revision. Callers own the lifetime of the
// index and must replace it on edits, including edits with unchanged entry counts.
func NewTerminologyIndex(revision int64, scope TerminologyScope, raw string, tm *TranslationMemory) *TerminologyIndex {
	return &TerminologyIndex{revision: revision, scope: scope, terms: parseGraphTerms(raw), memory: indexTerminologyMemory(scope, tm)}
}
func (idx *TerminologyIndex) Revision() int64 { return idx.revision }
func (idx *TerminologyIndex) TermCount() int  { return len(idx.terms) }

type graphTerm struct {
	source, target, pos string
	translate           bool
	surfaces            []termSurface
	relations           map[string][]string
}

type termSurface struct {
	key, spelling, canonical string
	rank                     int
	word                     bool
}

const (
	sourceRank = iota
	aliasRank
	preferredRank
	variantRank
	forbiddenRank
)

// Exact keys preserve case, punctuation, tone and kana voicing. Canonical
// normalization and whitespace follow the JavaScript persistence oracle.
func termExact(s string) string {
	return terminologySpaces(terminologyNFC(s))
}

func termDiacritics(s string) string {
	// Kana voicing distinguishes glossary entries. Keep those canonical marks
	// while search-folding accents, then compose before matching whole spans.
	return terminologyNFC(strings.Map(func(r rune) rune {
		if r != '\u3099' && r != '\u309a' && terminologyUnicodeIn(r, terminologyUnicodeDiacritics[:]) {
			return -1
		}
		return r
	}, terminologyNFD(s)))
}
func termKey(s string) string {
	return strings.ReplaceAll(terminologyLower(termDiacritics(terminologySpaces(s))), "đ", "d")
}
func wordRune(r rune) bool { return r >= 'a' && r <= 'z' || r >= '0' && r <= '9' || r == '_' }

func (t *graphTerm) addSurface(rank int, s string) {
	key := termKey(s)
	if key == "" {
		return
	}
	word := wordRune(rune(key[0])) && key[0] != '_' && strings.IndexFunc(key, func(r rune) bool { return !wordRune(r) && !strings.ContainsRune(" .-", r) }) < 0
	t.surfaces = append(t.surfaces, termSurface{key, s, terminologyLower(termExact(s)), rank, word})
}

func parseGraphTerms(raw string) []*graphTerm {
	bySource := map[string]*graphTerm{}
	var terms []*graphTerm
	var current *graphTerm
	type edge struct {
		from      *graphTerm
		kind, ref string
	}
	var edges []edge
	inverse := map[string]string{"broader": "narrower", "narrower": "broader", "conflict": "conflict", "related": "related"}
	for line := range strings.SplitSeq(raw, "\n") {
		line = terminologySpaces(line)
		if glossaryComment(line) {
			continue
		}
		if name, value, ok := directiveParts(line); ok {
			if current == nil {
				continue
			}
			switch name {
			case "keep", "translate":
				current.translate = name == "translate"
			case "pos":
				switch value {
				case "term", "name", "honorific", "noun", "phrase", "verb", "adjective", "adverb", "interjection":
					current.pos = value
				}
			case "alias":
				current.addSurface(aliasRank, value)
			case "prefer":
				current.addSurface(preferredRank, value)
			case "variant":
				current.addSurface(variantRank, value)
			case "forbid":
				current.addSurface(forbiddenRank, value)
			default:
				if inverse[name] != "" {
					edges = append(edges, edge{current, name, terminologyLower(termExact(value))})
				}
			}
			continue
		}
		current = nil
		if sep := glossarySeparator(line); sep != "" {
			src, tgt, _ := strings.Cut(line, sep)
			src, tgt = terminologySpaces(src), terminologySpaces(tgt)
			key := terminologyLower(termExact(src))
			if key == "" || tgt == "" {
				continue
			}
			current = bySource[key]
			if current == nil {
				current = &graphTerm{source: src, pos: "term", translate: true, relations: map[string][]string{}}
				current.addSurface(sourceRank, src)
				bySource[key] = current
				terms = append(terms, current)
			}
			current.target = tgt
		}
	}
	// Resolve references after all entries exist, preferring canonical sources to
	// aliases and aliases to target forms. Break equal ranks by canonical source.
	slices.SortFunc(terms, func(a, b *graphTerm) int { return cmp.Compare(a.source, b.source) })
	refs := map[string]*graphTerm{}
	plainRefs := map[string]*graphTerm{}
	ranks := map[string]int{}
	for _, t := range terms {
		t.addSurface(preferredRank, t.target)
		slices.SortStableFunc(t.surfaces, func(a, b termSurface) int { return a.rank - b.rank })
		var seen [2]map[string]bool
		for i := range seen {
			seen[i] = map[string]bool{}
		}
		t.surfaces = slices.DeleteFunc(t.surfaces, func(s termSurface) bool {
			// A folded reference is usable only when it has a unique owner.
			if owner, known := plainRefs[s.key]; !known {
				plainRefs[s.key] = t
			} else if owner != t {
				plainRefs[s.key] = nil
			}
			if refs[s.canonical] == nil || ranks[s.canonical] > s.rank {
				refs[s.canonical], ranks[s.canonical] = t, s.rank
			}
			// A source may also be an accepted target. Keep those sides distinct.
			side := 0
			if s.rank >= preferredRank {
				side = 1
			}
			// A plain alias may duplicate a prior accented spelling, but
			// explicit tones can distinguish an accepted form from a ban.
			if seen[side][s.canonical] {
				return true
			}
			seen[side][s.key], seen[side][s.canonical] = true, true
			return false
		})
	}
	for _, e := range edges {
		to := refs[e.ref]
		if to == nil {
			to = plainRefs[e.ref]
		}
		if to == nil || e.from == to {
			continue
		}
		e.from.relations[e.kind] = append(e.from.relations[e.kind], to.source)
		rev := inverse[e.kind]
		to.relations[rev] = append(to.relations[rev], e.from.source)
	}
	for _, t := range terms {
		for kind, links := range t.relations {
			slices.Sort(links)
			t.relations[kind] = slices.Compact(links)
		}
	}
	return terms
}

// Fold once per line. Each folded byte points back to an original rune.
type termLine struct {
	text      string
	original  []rune
	origin    []int
	originEnd []int
}

func foldTermLine(s string) termLine {
	l := termLine{original: []rune(s)}
	var b strings.Builder
	space := false
	write := func(r rune, start, end int) {
		if terminologyUnicodeSpace(r) {
			if space {
				return
			}
			r = ' '
		}
		space = r == ' '
		n, _ := b.WriteRune(r)
		for range n {
			l.origin = append(l.origin, start)
			l.originEnd = append(l.originEnd, end)
		}
	}
	for i := 0; i < len(l.original); {
		start := i
		i++
		composed := l.original[start]
		for i < len(l.original) {
			r := l.original[i]
			if terminologyUnicodeIn(r, terminologyUnicodeMarks[:]) || terminologyUnicodeClass(r) != 0 {
				i++
				continue
			}
			if next := terminologyUnicodeCompose(composed, r); next != 0 {
				composed = next
				i++
				continue
			}
			break
		}
		if i == start+1 && l.original[start] < utf8.RuneSelf {
			if !terminologyUnicodeIn(l.original[start], terminologyUnicodeDiacritics[:]) {
				write(l.original[start], start, i)
			}
			continue
		}
		for _, r := range termDiacritics(string(l.original[start:i])) {
			write(r, start, i)
		}
	}
	// Lowercase the complete line so contextual mappings such as Final_Sigma
	// agree with surface keys. Preserve original spans through byte expansions.
	before := b.String()
	l.text = strings.ReplaceAll(terminologyLower(before), "đ", "d")
	origin, ends := l.origin, l.originEnd
	l.origin, l.originEnd = make([]int, 0, len(l.text)), make([]int, 0, len(l.text))
	for at, r := range before {
		size := utf8.RuneLen(r)
		if r == 'đ' || r == 'Đ' {
			size = 1
		} else if mapped := terminologyUnicodeMappingFor(terminologyUnicodeLowercase[:], r); mapped != "" {
			size = len(mapped)
		}
		for range size {
			l.origin = append(l.origin, origin[at])
			l.originEnd = append(l.originEnd, ends[at])
		}
	}
	return l
}

func (l termLine) locateFrom(s termSurface, from int) (int, int, int) {
	for from < len(l.text) {
		i := strings.Index(l.text[from:], s.key)
		if i < 0 {
			break
		}
		i += from
		end := i + len(s.key)
		if !s.word || (i == 0 || !wordRune(rune(l.text[i-1]))) && (end == len(l.text) || !wordRune(rune(l.text[end]))) {
			start, stop := l.origin[i], l.originEnd[end-1]
			for stop < len(l.original) && terminologyUnicodeIn(l.original[stop], terminologyUnicodeMarks[:]) {
				stop++
			}
			// An unaccented search can find an accented spelling. Explicit
			// but different tones must not validate each other.
			if s.canonical != s.key {
				actual := terminologyLower(termExact(string(l.original[start:stop])))
				if actual != s.canonical && actual != s.key {
					from = i + 1
					continue
				}
			}
			return start, stop, i + 1
		}
		from = i + 1
	}
	return -1, -1, len(l.text)
}

func (l termLine) locate(s termSurface) (int, int) {
	start, stop, _ := l.locateFrom(s, 0)
	return start, stop
}

func (l termLine) walk(s termSurface, visit func(int, int) bool) {
	for from := 0; from < len(l.text); {
		start, stop, next := l.locateFrom(s, from)
		if start < 0 || !visit(start, stop) {
			return
		}
		from = next
	}
}

type termHit struct {
	term             *graphTerm
	start, end, rank int
}

// Resolve returns detached matches, including unresolved source references and
// forbidden forms. No text is replaced or marked reviewed by a lookup.
func (idx *TerminologyIndex) Resolve(q TerminologyQuery) []TermMatch {
	if q.Scope != idx.scope || len(idx.terms) == 0 || strings.TrimSpace(q.Text) == "" {
		return nil
	}
	targetSide := q.Scope.SourceLanguage == "" || q.Scope.TargetLanguage == "" || q.Scope.SourceLanguage != q.Scope.TargetLanguage
	line := foldTermLine(q.Text)
	return idx.resolve(line, line, targetSide)
}

func (idx *TerminologyIndex) resolve(line, translation termLine, targetSide bool) []TermMatch {
	rendered := map[*graphTerm]bool{}
	// Keep one coverage interval per rune instead of collecting every match.
	// A short term's first occurrence may be covered by an alias while a later
	// standalone occurrence is still actionable.
	coverage := make([]int, max(len(line.original), len(translation.original)))
	for _, t := range idx.terms {
		for _, s := range t.surfaces {
			search := line
			if s.rank >= preferredRank {
				search = translation
			}
			search.walk(s, func(start, end int) bool {
				if s.rank == preferredRank || s.rank == variantRank || s.rank == sourceRank && !t.translate {
					rendered[t] = true
				}
				if !targetSide && s.rank >= preferredRank {
					return false
				}
				coverage[start] = max(coverage[start], end)
				return true
			})
		}
	}
	for i := 1; i < len(coverage); i++ {
		coverage[i] = max(coverage[i], coverage[i-1])
	}
	var hits []termHit
	for _, t := range idx.terms {
		var best termHit
		found := false
		for _, s := range t.surfaces {
			if !targetSide && s.rank >= preferredRank {
				continue
			}
			search := line
			if s.rank >= preferredRank {
				search = translation
			}
			search.walk(s, func(start, end int) bool {
				if coverage[start] > end || start > 0 && coverage[start-1] >= end {
					return true
				}
				if !found || cmp.Or(s.rank-best.rank, start-best.start, best.end-end) < 0 {
					best, found = termHit{t, start, end, s.rank}, true
				}
				return false
			})
		}
		if found {
			hits = append(hits, best)
		}
	}
	slices.SortFunc(hits, func(a, b termHit) int {
		return cmp.Or(a.rank-b.rank, a.start-b.start, b.end-a.end, cmp.Compare(a.term.source, b.term.source))
	})
	kinds := [...]string{"source", "alias", "preferred", "variant", "forbidden"}
	var out []TermMatch
	for _, h := range hits {
		t := h.term
		original := line.original
		if h.rank >= preferredRank {
			original = translation.original
		}
		out = append(out, TermMatch{
			Source: t.source, Target: t.target, PartOfSpeech: t.pos, Translate: t.translate,
			Kind: kinds[h.rank], Matched: string(original[h.start:h.end]), Index: h.start,
			Rendered: rendered[t], Relations: t.copyRelations(),
		})
	}
	return out
}

func (t *graphTerm) copyRelations() map[string][]string {
	if len(t.relations) == 0 {
		return nil
	}
	links := make(map[string][]string, len(t.relations))
	for k, v := range t.relations {
		links[k] = slices.Clone(v)
	}
	return links
}

// SearchTerms also accepts partial aliases, targets and forbidden renderings.
// Return only canonical pairs for consumers that do not need the full graph.
func (idx *TerminologyIndex) SearchTerms(scope TerminologyScope, query string) map[string]string {
	if idx.scope != scope {
		return nil
	}
	q := termKey(query)
	out := make(map[string]string)
	for _, t := range idx.terms {
		for _, s := range t.surfaces {
			if strings.Contains(s.key, q) {
				out[t.source] = t.target
				break
			}
		}
	}
	return out
}

// TerminologyTerm is an editable view. Relations name canonical sources.
type TerminologyTerm struct {
	Source, Target, PartOfSpeech            string
	Translate                               bool
	Aliases, Preferred, Variants, Forbidden []string
	Relations                               map[string][]string
}

// Terms returns a detached list ordered by canonical source for the workbench.
func (idx *TerminologyIndex) Terms(scope TerminologyScope) []TerminologyTerm {
	if scope != idx.scope {
		return nil
	}
	out := make([]TerminologyTerm, 0, len(idx.terms))
	for _, t := range idx.terms {
		view := TerminologyTerm{Source: t.source, Target: t.target, PartOfSpeech: t.pos, Translate: t.translate, Relations: t.copyRelations()}
		for _, s := range t.surfaces {
			switch s.rank {
			case aliasRank:
				view.Aliases = append(view.Aliases, s.spelling)
			case preferredRank:
				view.Preferred = append(view.Preferred, s.spelling)
			case variantRank:
				view.Variants = append(view.Variants, s.spelling)
			case forbiddenRank:
				view.Forbidden = append(view.Forbidden, s.spelling)
			}
		}
		out = append(out, view)
	}
	return out
}
