package domain

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os/exec"
	"reflect"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

func TestTerminologyUnicodeCanonicalNormalization(t *testing.T) {
	for _, fixture := range []struct {
		name, input, nfd, nfc string
	}{
		{"empty", "", "", ""},
		{"ASCII", "A = B\r\n", "A = B\r\n", "A = B\r\n"},
		{"Vietnamese", "ĐẬU", "ĐA\u0323\u0302U", "ĐẬU"},
		{"Vietnamese unordered marks", "A\u0302\u0323", "A\u0323\u0302", "Ậ"},
		{"Greek", "ά", "α\u0301", "ά"},
		{"Latin extended B", "u\u0308\u0301", "u\u0308\u0301", "ǘ"},
		{"Angstrom singleton", "Å", "A\u030a", "Å"},
		{"Ohm singleton", "Ω", "Ω", "Ω"},
		{"composition exclusion", "\u0344", "\u0308\u0301", "\u0308\u0301"},
		{"Indic exclusion", "क़", "क\u093c", "क\u093c"},
		{"voiced kana", "か\u3099", "か\u3099", "が"},
		{"semivoiced kana", "は\u309a", "は\u309a", "ぱ"},
		{"Hangul leading vowel", "가", "가", "가"},
		{"Hangul trailing", "각", "각", "각"},
		{"Hangul intermediate composition", "각", "각", "각"},
		{"Hangul final syllable", "힣", "힣", "힣"},
		{"starter blocking", "A\u0301\u030a", "A\u0301\u030a", "Á\u030a"},
		{"uncomposable equal class blocks", "A\u0305\u030a", "A\u0305\u030a", "A\u0305\u030a"},
		{"lower class permits composition", "A\u0316\u030a", "A\u0316\u030a", "Å\u0316"},
		{"leading marks are stable", "\u0301\u0323\u0300", "\u0323\u0301\u0300", "\u0323\u0301\u0300"},
		{"CGJ blocks ordering", "A\u0301\u034f\u0323", "A\u0301\u034f\u0323", "Á\u034f\u0323"},
		{"compatibility forms stay distinct", "ﬁ ① ｶ", "ﬁ ① ｶ", "ﬁ ① ｶ"},
		{"supplementary canonical singleton", "\U0002f800", "丽", "丽"},
		{"Unicode 16 Todhri", "\U000105c9", "\U000105d2\u0307", "\U000105c9"},
		{"Unicode 16 Tulu Tigalari", "\U00011383", "\U00011382\U000113c9", "\U00011383"},
		{"Unicode 16 Gurung Khema", "\U00016121", "\U0001611e\U0001611e", "\U00016121"},
		{"Unicode 16 Kirat Rai", "\U00016d68", "\U00016d67\U00016d67", "\U00016d68"},
		{"invalid UTF8 becomes replacement", "\xffA\xc0", "\ufffdA\ufffd", "\ufffdA\ufffd"},
	} {
		t.Run(fixture.name, func(t *testing.T) {
			if got := terminologyNFD(fixture.input); got != fixture.nfd {
				t.Errorf("NFD(%q) = %q, want %q", fixture.input, got, fixture.nfd)
			}
			if got := terminologyNFC(fixture.input); got != fixture.nfc {
				t.Errorf("NFC(%q) = %q, want %q", fixture.input, got, fixture.nfc)
			}
			if got := terminologyNFD(fixture.nfd); got != fixture.nfd {
				t.Errorf("NFD is not idempotent: %q", got)
			}
			if got := terminologyNFC(fixture.nfc); got != fixture.nfc {
				t.Errorf("NFC is not idempotent: %q", got)
			}
			if got := terminologyNFC(fixture.nfd); got != fixture.nfc {
				t.Errorf("NFC(NFD) = %q, want %q", got, fixture.nfc)
			}
		})
	}
}

func TestTerminologyUnicodeHangulNormalizesEverySyllable(t *testing.T) {
	for index := rune(0); index < terminologyHangulCount; index++ {
		syllable := string(terminologyHangulBase + index)
		parts := []rune{
			terminologyHangulLBase + index/terminologyHangulNCount,
			terminologyHangulVBase + index%terminologyHangulNCount/terminologyHangulTCount,
		}
		if trailing := index % terminologyHangulTCount; trailing != 0 {
			parts = append(parts, terminologyHangulTBase+trailing)
		}
		decomposed := string(parts)
		if got := terminologyNFD(syllable); got != decomposed {
			t.Fatalf("Hangul U+%04X NFD = %q, want %q", terminologyHangulBase+index, got, decomposed)
		}
		if got := terminologyNFC(decomposed); got != syllable {
			t.Fatalf("Hangul U+%04X NFC = %q, want %q", terminologyHangulBase+index, got, syllable)
		}
	}
}

func TestTerminologyUnicodeLongCombiningRunsPreserveAllScalars(t *testing.T) {
	const count = 4096
	input := "x" + strings.Repeat("\u0301\u0323", count)
	want := "x" + strings.Repeat("\u0323", count) + strings.Repeat("\u0301", count)
	for name, normalize := range map[string]func(string) string{"NFD": terminologyNFD, "NFC": terminologyNFC} {
		if got := normalize(input); got != want {
			t.Errorf("%s reordered or lost a long combining run: %d scalars, want %d", name, utf8.RuneCountInString(got), utf8.RuneCountInString(want))
		}
	}
	// The equal-class order is stable; compatibility with JS must never insert
	// a stream-safe combining grapheme joiner after thirty nonstarters.
	stable := "q" + strings.Repeat("\u0301\u0300", count)
	if got := terminologyNFD(stable); got != stable {
		t.Fatal("equal-class marks changed order or gained a stream-safe separator")
	}
}

func TestTerminologyUnicodeFullDefaultLowercase(t *testing.T) {
	for _, fixture := range []struct{ input, want string }{
		{"", ""}, {"ASCII", "ascii"}, {"ĐẬU", "đậu"},
		{"İ", "i\u0307"}, {"I", "i"}, {"ẞ", "ß"}, {"Straße", "straße"},
		{"\U00010400", "\U00010428"}, {"\u1c89", "\u1c8a"},
		{"\ua7cb\ua7cc\ua7ce", "\u0264\ua7cd\ua7cf"},
		{"\U00010d50", "\U00010d70"},
		{"Σ", "σ"}, {"ΟΣ", "ος"}, {"ΟΣΑ", "οσα"}, {"ΟΣ Σ", "ος σ"},
		{"AΣ'", "aς'"}, {"AΣ'A", "aσ'a"},
		{"AΣ\u0301", "aς\u0301"}, {"AΣ\u0301A", "aσ\u0301a"},
		{"\u0345Σ", "\u0345σ"}, {"A\u0345Σ", "a\u0345ς"},
		{"AΣ\u0345", "aς\u0345"}, {"AΣ\u0345A", "aσ\u0345a"},
		{"AΣ\u200d", "aς\u200d"}, {"AΣ\u200dA", "aσ\u200da"},
		{"AΣ ΣA", "aς σa"}, {"AΣΣ", "aσς"},
		{"Å", "å"}, {"A\u030a", "a\u030a"},
		{"\xffA", "\ufffda"},
	} {
		if got := terminologyLower(fixture.input); got != fixture.want {
			t.Errorf("lower(%q) = %q, want %q", fixture.input, got, fixture.want)
		}
	}
	marks := strings.Repeat("\u0345\u200d", 4096)
	if got := terminologyLower("AΣ" + marks + "AΣ" + marks); got != "aσ"+marks+"aς"+marks {
		t.Fatal("long case-ignorable contexts changed final-sigma semantics")
	}
}

func TestTerminologyUnicodeSpacesMatchesECMAScript(t *testing.T) {
	whitespace := []rune{
		'\t', '\n', '\v', '\f', '\r', ' ', '\u00a0', '\u1680',
		'\u2000', '\u2001', '\u2002', '\u2003', '\u2004', '\u2005',
		'\u2006', '\u2007', '\u2008', '\u2009', '\u200a',
		'\u2028', '\u2029', '\u202f', '\u205f', '\u3000', '\ufeff',
	}
	for _, code := range whitespace {
		space := string(code)
		if got := terminologySpaces(space + "A" + space + space + "B" + space); got != "A B" {
			t.Errorf("ECMAScript whitespace U+%04X was not trimmed/collapsed: %q", code, got)
		}
	}
	for _, code := range []rune{'\u0085', '\u180e', '\u200b', '\u2060', '\u034f', 0} {
		input := "A" + string(code) + "B"
		if got := terminologySpaces(input); got != input {
			t.Errorf("non-whitespace U+%04X was changed: %q", code, got)
		}
	}
	if got := terminologySpaces(string(whitespace)); got != "" {
		t.Errorf("all-whitespace text = %q", got)
	}
	if got := terminologySpaces("\xffA"); got != "\ufffdA" {
		t.Errorf("invalid UTF8 handling = %q", got)
	}
}

func TestTerminologyUnicodeGeneratedTablesAreOrderedAndBounded(t *testing.T) {
	if terminologyUnicodeDataVersion != "17.0.0" || terminologyUnicodeDataSource != "Node.js v26.15.0 / ICU 78.3" {
		t.Fatal("Unicode data changed without updating its pinned-version tests")
	}
	for name, table := range map[string][]terminologyUnicodeMapping{
		"decomposition": terminologyUnicodeDecompositions[:],
		"lowercase":     terminologyUnicodeLowercase[:],
	} {
		previous := rune(-1)
		for _, entry := range table {
			start, end := int(entry.offset), int(entry.offset)+int(entry.size)
			if entry.code <= previous || entry.size == 0 || end > len(terminologyUnicodeText) {
				t.Fatalf("invalid %s entry: %+v", name, entry)
			}
			if !utf8.ValidString(terminologyUnicodeText[start:end]) {
				t.Fatalf("%s U+%04X splits UTF8", name, entry.code)
			}
			previous = entry.code
		}
	}
	previousRune := rune(-1)
	for _, span := range terminologyUnicodeClasses {
		if span.first <= previousRune || span.last < span.first || span.class == 0 {
			t.Fatalf("invalid combining-class range: %+v", span)
		}
		previousRune = span.last
	}
	for name, table := range map[string][]terminologyUnicodeRange{
		"cased":          terminologyUnicodeCased[:],
		"case-ignorable": terminologyUnicodeCaseIgnorable[:],
		"marks":          terminologyUnicodeMarks[:],
		"punctuation":    terminologyUnicodePunctuation[:],
		"symbols":        terminologyUnicodeSymbols[:],
		"diacritics":     terminologyUnicodeDiacritics[:],
		"letters":        terminologyUnicodeLetters[:],
	} {
		previous := rune(-1)
		for _, span := range table {
			if span.first <= previous || span.last < span.first {
				t.Fatalf("invalid %s property range: %+v", name, span)
			}
			previous = span.last
		}
	}
	previousPair := uint64(0)
	for _, entry := range terminologyUnicodeCompositions {
		first, second := rune(entry.pair>>terminologyRuneBits), rune(entry.pair&((1<<terminologyRuneBits)-1))
		if entry.pair <= previousPair || !utf8.ValidRune(first) || !utf8.ValidRune(second) || !utf8.ValidRune(entry.composite) {
			t.Fatalf("invalid canonical-composition entry: %+v", entry)
		}
		if got := terminologyNFC(string([]rune{first, second})); got != string(entry.composite) {
			t.Fatalf("composition U+%04X U+%04X = %q, want U+%04X", first, second, got, entry.composite)
		}
		previousPair = entry.pair
	}
}

func TestTerminologyUnicodePinned17Vectors(t *testing.T) {
	// These expectations are independent of the installed Node/ICU version.
	// They retain coverage for Unicode 16/17 additions on CI using Node 22.
	for _, fixture := range []struct{ composed, decomposed string }{
		{"\U000105c9", "\U000105d2\u0307"},
		{"\U00011383", "\U00011382\U000113c9"},
		{"\U00016121", "\U0001611e\U0001611e"},
		{"\U00016d68", "\U00016d67\U00016d67"},
	} {
		if got := terminologyNFD(fixture.composed); got != fixture.decomposed {
			t.Errorf("pinned Unicode 17 NFD(%q) = %q, want %q", fixture.composed, got, fixture.decomposed)
		}
		if got := terminologyNFC(fixture.decomposed); got != fixture.composed {
			t.Errorf("pinned Unicode 17 NFC(%q) = %q, want %q", fixture.decomposed, got, fixture.composed)
		}
	}
	for _, fixture := range []struct{ upper, lower string }{
		{"\u1c89", "\u1c8a"},
		{"\ua7cb\ua7cc\ua7ce", "\u0264\ua7cd\ua7cf"},
		{"\U00010d50", "\U00010d70"},
	} {
		if got := terminologyLower(fixture.upper); got != fixture.lower {
			t.Errorf("pinned Unicode 17 lower(%q) = %q, want %q", fixture.upper, got, fixture.lower)
		}
	}
	for _, fixture := range []struct {
		code                      rune
		mark, punctuation, symbol bool
	}{
		{'\u0897', true, false, false},
		{'\u1acf', true, false, false},
		{'\U0001612f', true, false, false},
		{'\U0001e6e3', true, false, false},
		{'\U00010ed0', false, true, false},
		{'\U000113d4', false, true, false},
		{'\u20c1', false, false, true},
		{'\U0001f6d8', false, false, true},
		{'A', false, false, false},
		{'\U00010d50', false, false, false},
	} {
		got := [3]bool{
			terminologyUnicodeIn(fixture.code, terminologyUnicodeMarks[:]),
			terminologyUnicodeIn(fixture.code, terminologyUnicodePunctuation[:]),
			terminologyUnicodeIn(fixture.code, terminologyUnicodeSymbols[:]),
		}
		want := [3]bool{fixture.mark, fixture.punctuation, fixture.symbol}
		if got != want {
			t.Errorf("pinned Unicode 17 categories U+%04X = %v, want %v", fixture.code, got, want)
		}
	}
	for _, fixture := range []struct {
		code              rune
		diacritic, letter bool
	}{
		{'A', false, true},
		{'^', true, false},
		{'\u02b0', true, true},
		{'\u0301', true, false},
		{'\u034f', false, false},
		{'\u0897', false, false},
		{'\u1acf', true, false},
		{'\ua7f1', true, true},
		{'\U000105c0', false, true},
		{'\U00010d4e', true, true},
		{'\U0001612f', true, false},
		{'\U00016d6b', true, true},
		{'\U00016ea0', false, true},
		{'\U0001e6c0', false, true},
	} {
		got := [2]bool{
			terminologyUnicodeIn(fixture.code, terminologyUnicodeDiacritics[:]),
			terminologyUnicodeIn(fixture.code, terminologyUnicodeLetters[:]),
		}
		want := [2]bool{fixture.diacritic, fixture.letter}
		if got != want {
			t.Errorf("pinned Unicode 17 Diacritic/Letter U+%04X = %v, want %v", fixture.code, got, want)
		}
	}
}

func TestTerminologyUnicodePinned17PropertiesHavePinnedCountsAndMergedScalarRanges(t *testing.T) {
	for name, fixture := range map[string]struct {
		table           []terminologyUnicodeRange
		ranges, scalars int
	}{
		"marks":       {terminologyUnicodeMarks[:], 327, 2543},
		"punctuation": {terminologyUnicodePunctuation[:], 199, 856},
		"symbols":     {terminologyUnicodeSymbols[:], 242, 8617},
		"diacritics":  {terminologyUnicodeDiacritics[:], 220, 1247},
		"letters":     {terminologyUnicodeLetters[:], 684, 145672},
	} {
		if len(fixture.table) != fixture.ranges {
			t.Errorf("Unicode 17 %s has %d ranges, want %d", name, len(fixture.table), fixture.ranges)
		}
		count, previous := 0, rune(-2)
		for _, span := range fixture.table {
			if span.first <= previous+1 || span.last < span.first {
				t.Fatalf("Unicode 17 %s ranges overlap or are not maximally merged: %+v", name, span)
			}
			for code := span.first; code <= span.last; code++ {
				if !utf8.ValidRune(code) {
					t.Fatalf("Unicode 17 %s contains a non-scalar U+%04X", name, code)
				}
				count++
			}
			previous = span.last
		}
		if count != fixture.scalars {
			t.Errorf("Unicode 17 %s contains %d scalars, want %d", name, count, fixture.scalars)
		}
	}
}

func TestTerminologyUnicodePinned17GeneralCategoriesAreDisjoint(t *testing.T) {
	// Diacritic is a binary property with legitimate overlaps, including
	// modifier letters (U+02B0), combining marks (U+0301), and symbols (U+005E).
	tables := [][]terminologyUnicodeRange{
		terminologyUnicodeMarks[:], terminologyUnicodePunctuation[:],
		terminologyUnicodeSymbols[:], terminologyUnicodeLetters[:],
	}
	for first := 0; first < len(tables); first++ {
		for second := first + 1; second < len(tables); second++ {
			a, b := tables[first], tables[second]
			for i, j := 0, 0; i < len(a) && j < len(b); {
				if a[i].last < b[j].first {
					i++
				} else if b[j].last < a[i].first {
					j++
				} else {
					t.Fatalf("Unicode 17 categories %d and %d overlap: %+v / %+v", first, second, a[i], b[j])
				}
			}
		}
	}
}

type terminologyUnicodeOracleResult struct{ NFD, NFC, Lower, Spaces, Marks, Punctuation, Symbols, Diacritics, Letters string }

func terminologyUnicodeOracleActual(input string) terminologyUnicodeOracleResult {
	propertyText := func(table []terminologyUnicodeRange) string {
		var out strings.Builder
		for _, code := range input {
			if terminologyUnicodeIn(code, table) {
				out.WriteRune(code)
			}
		}
		return out.String()
	}
	return terminologyUnicodeOracleResult{
		NFD: terminologyNFD(input), NFC: terminologyNFC(input),
		Lower: terminologyLower(input), Spaces: terminologySpaces(input),
		Marks:       propertyText(terminologyUnicodeMarks[:]),
		Punctuation: propertyText(terminologyUnicodePunctuation[:]),
		Symbols:     propertyText(terminologyUnicodeSymbols[:]),
		Diacritics:  propertyText(terminologyUnicodeDiacritics[:]),
		Letters:     propertyText(terminologyUnicodeLetters[:]),
	}
}

// Each scalar in these fixed ranges was checked offline against the Unicode
// 15.0.0 general-category tables shipped with Go 1.24.3. The corpus spans 2,713
// assigned scalars and is intentionally independent of the generated Unicode 17
// tables. This keeps Node 22's Unicode 15/16 oracle meaningful. Additions after
// Unicode 15 have strict expectations in TestTerminologyUnicodePinned17Vectors.
// Diacritic and Letter membership of every corpus scalar was also checked
// against those Unicode 15 tables; neither differs from the pinned data here.
var terminologyUnicodeStableOracleRanges = [...]terminologyUnicodeRange{
	{0, 0x17f},
	{0x1a0, 0x1a1},
	{0x1af, 0x1b0},
	{0x1cd, 0x1dc},
	{0x300, 0x36f},
	{0x370, 0x377},
	{0x37a, 0x37f},
	{0x384, 0x38a},
	{0x38c, 0x38c},
	{0x38e, 0x3a1},
	{0x3a3, 0x3ff},
	{0x400, 0x4ff},
	{0x900, 0x97f},
	{0x1100, 0x11ff},
	{0x1e00, 0x1eff},
	{0x2000, 0x2064},
	{0x2066, 0x206f},
	{0x2126, 0x2126},
	{0x212a, 0x212b},
	{0x3041, 0x3096},
	{0x3099, 0x30ff},
	{0xac00, 0xac3f},
	{0xd79c, 0xd7a3},
	{0xfb00, 0xfb06},
	{0xfeff, 0xfeff},
	{0xff61, 0xff9f},
	{0x10400, 0x1044f},
	{0x1d15e, 0x1d169},
	{0x1d16d, 0x1d172},
	{0x1f600, 0x1f64f},
	{0x2f800, 0x2fa1d},
}

const terminologyUnicodeOracleJS = `
import { readFileSync } from "node:fs"
const request = JSON.parse(readFileSync(0, "utf8"))
const results = request.map(text => ({
  NFD: text.normalize("NFD"),
  NFC: text.normalize("NFC"),
  Lower: text.toLowerCase(),
  Spaces: text.replace(/\s+/gu, " ").trim(),
  Marks: text.replace(/\P{M}/gu, ""),
  Punctuation: text.replace(/\P{P}/gu, ""),
  Symbols: text.replace(/\P{S}/gu, ""),
  Diacritics: text.replace(/\P{Diacritic}/gu, ""),
  Letters: text.replace(/\P{L}/gu, ""),
}))
process.stdout.write(JSON.stringify({ unicode: process.versions.unicode, results }))
`

func TestTerminologyUnicodeStable15CorpusMatchesLocalNodeOracle(t *testing.T) {
	node, err := exec.LookPath("node")
	if errors.Is(err, exec.ErrNotFound) {
		t.Skipf("Node.js is unavailable on PATH; Unicode differential oracle requires local Node.js: %v", err)
	}
	if err != nil {
		t.Fatalf("locate Node.js: %v", err)
	}
	var pool []rune
	var inputs []string
	for _, span := range terminologyUnicodeStableOracleRanges {
		for code := span.first; code <= span.last; code++ {
			pool = append(pool, code)
			inputs = append(inputs, string(code))
		}
	}
	if len(pool) != 2713 {
		t.Fatalf("stable Unicode 15 corpus has %d scalars, want 2713", len(pool))
	}
	withinBaseline := func(text string) bool {
		for _, code := range text {
			if !terminologyUnicodeIn(code, terminologyUnicodeStableOracleRanges[:]) {
				return false
			}
		}
		return true
	}
	for _, entry := range terminologyUnicodeDecompositions {
		if terminologyUnicodeIn(entry.code, terminologyUnicodeStableOracleRanges[:]) {
			decomposed := terminologyUnicodeMappingFor(terminologyUnicodeDecompositions[:], entry.code)
			// The source scalar's NFD/NFC is always compared above. Additional
			// decomposed-input forms also stay inside the fixed baseline.
			if withinBaseline(decomposed) {
				inputs = append(inputs, decomposed)
			}
		}
	}
	for _, entry := range terminologyUnicodeLowercase {
		if terminologyUnicodeIn(entry.code, terminologyUnicodeStableOracleRanges[:]) {
			inputs = append(inputs, string(entry.code))
		}
	}
	for _, span := range terminologyUnicodeClasses {
		for _, code := range []rune{span.first, span.last} {
			if terminologyUnicodeIn(code, terminologyUnicodeStableOracleRanges[:]) {
				inputs = append(inputs, "A\u0345"+string(code)+"\u0334")
			}
		}
	}
	for _, table := range [][]terminologyUnicodeRange{
		terminologyUnicodeCased[:], terminologyUnicodeCaseIgnorable[:],
		terminologyUnicodeMarks[:], terminologyUnicodePunctuation[:], terminologyUnicodeSymbols[:],
		terminologyUnicodeDiacritics[:], terminologyUnicodeLetters[:],
	} {
		for _, span := range table {
			for _, code := range []rune{span.first, span.last} {
				if !terminologyUnicodeIn(code, terminologyUnicodeStableOracleRanges[:]) {
					continue
				}
				piece := string(code)
				inputs = append(inputs, piece+"Σ", "AΣ"+piece, "AΣ"+piece+"A", piece+"\u0345Σ")
			}
		}
	}
	state := uint32(0x4e495849)
	next := func(bound int) int {
		state = state*1664525 + 1013904223
		return int(state % uint32(bound))
	}
	for i := range 1024 {
		var text strings.Builder
		if i%2 == 0 {
			text.WriteString("AΣ")
		}
		count := 2 + next(24)
		for range count {
			text.WriteRune(pool[next(len(pool))])
		}
		inputs = append(inputs, text.String())
	}
	inputs = append(inputs,
		"A"+strings.Repeat("\u0301\u0323", 1024),
		"AΣ"+strings.Repeat("\u0345\u200d", 1024)+"AΣ",
		"\ufeffA\u0085B\u00a0\u2028\u200b",
	)
	for i, input := range inputs {
		for _, code := range input {
			if !terminologyUnicodeIn(code, terminologyUnicodeStableOracleRanges[:]) {
				t.Fatalf("stable oracle fixture %d contains U+%04X outside the fixed Unicode 15 corpus", i, code)
			}
		}
	}
	payload, err := json.Marshal(inputs)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, node, "--input-type=module", "-e", terminologyUnicodeOracleJS)
	cmd.Stdin = bytes.NewReader(payload)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	output, err := cmd.Output()
	if err != nil {
		t.Fatalf("Unicode oracle failed: %v (context: %v)\n%s", err, ctx.Err(), stderr.String())
	}
	var oracle struct {
		Unicode string
		Results []terminologyUnicodeOracleResult
	}
	if err := json.Unmarshal(output, &oracle); err != nil {
		t.Fatalf("decode Unicode oracle: %v\n%s", err, stderr.String())
	}
	if len(oracle.Results) != len(inputs) {
		t.Fatalf("Unicode oracle returned %d results for %d inputs", len(oracle.Results), len(inputs))
	}
	t.Logf("generated Unicode %s; local Node Unicode %s; %d differential inputs", terminologyUnicodeDataVersion, oracle.Unicode, len(inputs))
	for i, input := range inputs {
		got := terminologyUnicodeOracleActual(input)
		if !reflect.DeepEqual(got, oracle.Results[i]) {
			t.Fatalf("Unicode fixture %d input=%q\nGo: %+v\nNode: %+v", i, input, got, oracle.Results[i])
		}
	}
}
