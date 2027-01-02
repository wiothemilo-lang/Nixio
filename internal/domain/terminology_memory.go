package domain

import (
	"math"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

type TranslationMatch struct {
	Entry          TMEntry
	Kind           string
	Score          float64
	AutoApplicable bool
}

const (
	nearScore     = 0.95
	machineWeight = 0.8
	diceThreshold = 0.8
)

type indexedTranslation struct {
	entry        TMEntry
	position     int
	source, fold string
}
type terminologyMemory struct {
	exact, near map[string][]*indexedTranslation
	lengths     map[int][]*indexedTranslation
}

func memoryFold(s string) string {
	decomposed := strings.Map(func(r rune) rune {
		if terminologyUnicodeIn(r, terminologyUnicodeMarks[:]) {
			return -1
		}
		if r == 'đ' || r == 'Đ' {
			return 'd'
		}
		return r
	}, terminologyNFD(s))
	return strings.Map(func(r rune) rune {
		if terminologyUnicodeIn(r, terminologyUnicodePunctuation[:]) || terminologyUnicodeIn(r, terminologyUnicodeSymbols[:]) || terminologyUnicodeSpace(r) {
			return -1
		}
		return r
	}, terminologyLower(terminologyNFC(decomposed)))
}

func validMemoryText(s string, limit int) bool {
	return len(s) <= limit*utf8.UTFMax && utf8.ValidString(s) && utf8.RuneCountInString(s) <= limit
}

func indexTerminologyMemory(scope TerminologyScope, tm *TranslationMemory) terminologyMemory {
	var m terminologyMemory
	if tm == nil || tm.Version != TranslationMemoryVersion || len(tm.Entries) > TranslationMemoryEntryLimit || scope.GlossaryKey == "" {
		return m
	}
	m.exact = make(map[string][]*indexedTranslation)
	m.near = make(map[string][]*indexedTranslation)
	m.lengths = make(map[int][]*indexedTranslation)
	series, _, _ := strings.Cut(scope.GlossaryKey, ":")
	for i, e := range tm.Entries {
		if e.SourceLanguage != scope.SourceLanguage || e.TargetLanguage != scope.TargetLanguage ||
			!validMemoryText(e.Source, TMSourceLimit) || !validMemoryText(e.Target, TMTargetLimit) || strings.TrimFunc(e.Target, terminologyUnicodeSpace) == "" {
			continue
		}
		prefix, _, _ := strings.Cut(e.GlossaryKey, ":")
		if e.GlossaryKey != scope.GlossaryKey && (!e.Reviewed || series == "" || prefix != series) {
			continue
		}
		key := termExact(e.Source)
		if key == "" {
			continue
		}
		v := &indexedTranslation{entry: e, position: i, source: key}
		m.exact[key] = append(m.exact[key], v)
		if e.GlossaryKey != scope.GlossaryKey {
			continue
		}
		v.fold = memoryFold(key)
		m.near[v.fold] = append(m.near[v.fold], v)
		if n := memoryUnits(v.fold) - 1; n > 0 {
			m.lengths[n] = append(m.lengths[n], v)
		}
	}
	return m
}

// Memory similarity and file limits on the JS side count UTF-16 code units.
func memoryUnits(s string) int {
	n := 0
	for _, r := range s {
		n += utf16.RuneLen(r)
	}
	return n
}

type gramPair [2]uint16

func countBigrams(text string, grams map[gramPair]int) {
	clear(grams)
	var prev uint16
	started := false
	push := func(unit uint16) {
		if started {
			grams[gramPair{prev, unit}]++
		}
		prev, started = unit, true
	}
	for _, r := range text {
		if r > 0xffff {
			hi, lo := utf16.EncodeRune(r)
			push(uint16(hi))
			push(uint16(lo))
		} else {
			push(uint16(r))
		}
	}
}
func roundScore(x float64) float64 { return math.Round(x*1000) / 1000 }

func betterTranslation(q TerminologyQuery, a, b TranslationMatch, pos, bestPos int) bool {
	if a.Score != b.Score {
		return a.Score > b.Score
	}
	x, y := a.Entry, b.Entry
	if x.Reviewed != y.Reviewed {
		return x.Reviewed
	}
	if q.Page != "" && (x.Page == q.Page) != (y.Page == q.Page) {
		return x.Page == q.Page
	}
	if q.Style != "" && (x.Style == q.Style) != (y.Style == q.Style) {
		return x.Style == q.Style
	}
	if x.Hits != y.Hits {
		return x.Hits > y.Hits
	}
	if x.UpdatedAt != y.UpdatedAt {
		return x.UpdatedAt > y.UpdatedAt
	}
	return pos < bestPos
}

// Lookup uses the original TM position as the final tie breaker across tiers.
// Only reviewed, exact, current-scope pairs are eligible for automatic use.
func (idx *TerminologyIndex) Lookup(q TerminologyQuery) (TranslationMatch, bool) {
	var best TranslationMatch
	if idx.scope != q.Scope || idx.memory.exact == nil {
		return best, false
	}
	// Unicode 17 canonical decomposition expands a scalar to at most four.
	// Check the normalized persistence limit again after bounding input work.
	const maxDecomposedRunes = 4 * TMSourceLimit
	if !validMemoryText(q.Text, maxDecomposedRunes) {
		return best, false
	}
	key := termExact(q.Text)
	if key == "" || utf8.RuneCountInString(key) > maxDecomposedRunes {
		return best, false
	}
	expanded := utf8.RuneCountInString(key) > TMSourceLimit
	if expanded && len(idx.memory.exact[key]) == 0 {
		return best, false
	}
	bestPos := -1
	consider := func(v *indexedTranslation, kind string, score float64) {
		if !v.entry.Reviewed {
			score *= machineWeight
		}
		a := TranslationMatch{v.entry, kind, roundScore(score), kind == "exact" && v.entry.Reviewed}
		if bestPos < 0 || betterTranslation(q, a, best, v.position, bestPos) {
			best, bestPos = a, v.position
		}
	}
	for _, v := range idx.memory.exact[key] {
		if v.entry.GlossaryKey == idx.scope.GlossaryKey {
			consider(v, "exact", 1)
		} else {
			consider(v, "near", nearScore)
		}
	}
	// Over-limit canonical keys exist only for valid legacy spellings whose
	// normalization expands. They remain exact lookups, never fuzzy queries.
	if expanded {
		return best, bestPos >= 0
	}
	fold := memoryFold(key)
	for _, v := range idx.memory.near[fold] {
		if v.source != key {
			consider(v, "near", nearScore)
		}
	}
	// Different lengths have a known upper bound on the multiset Dice score.
	// Keep profiles local to a lookup instead of retaining a map per TM entry.
	n := memoryUnits(fold) - 1
	if n > 0 {
		grams, other := map[gramPair]int{}, map[gramPair]int{}
		countBigrams(fold, grams)
		for size, bucket := range idx.memory.lengths {
			if 2*float64(min(n, size))/float64(n+size) < diceThreshold {
				continue
			}
			for _, v := range bucket {
				if v.source == key || v.fold == fold {
					continue
				}
				shared := 0
				countBigrams(v.fold, other)
				for pair, count := range other {
					shared += min(count, grams[pair])
				}
				score := roundScore(2 * float64(shared) / float64(n+size))
				if score >= diceThreshold {
					consider(v, "near", score)
				}
			}
		}
	}
	return best, bestPos >= 0
}
