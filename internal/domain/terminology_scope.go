package domain

import (
	"cmp"
	"errors"
	"math"
	"slices"
	"strconv"
	"strings"
	"unicode/utf16"
	"unicode/utf8"
)

// These are work limits. Larger legacy settings still round-trip unchanged.
const (
	GlossaryMaxBytes = 256 << 10
	GlossaryMaxLines = 4096
)

var (
	ErrInvalidGlossary  = errors.New("INVALID_GLOSSARY")
	ErrTerminologyLimit = errors.New("TERMINOLOGY_LIMIT")
)

func checkGlossary(raw string) error {
	if len(raw) > GlossaryMaxBytes || strings.Count(strings.TrimSuffix(raw, "\n"), "\n") >= GlossaryMaxLines {
		return ErrTerminologyLimit
	}
	if !utf8.ValidString(raw) || strings.IndexByte(raw, 0) >= 0 {
		return ErrInvalidGlossary
	}
	return nil
}

func glossarySeparator(line string) string {
	// A target can contain a colon, so preserve the legacy precedence.
	for _, sep := range [...]string{"=", "->", ":"} {
		if strings.Contains(line, sep) {
			return sep
		}
	}
	return ""
}

func glossaryComment(line string) bool {
	return line == "" || strings.HasPrefix(line, "#") || strings.HasPrefix(line, "//")
}

// JavaScript sorts strings by UTF-16 units: supplementary letters precede
// BMP characters above the surrogate range. UTF-8 order suffices otherwise.
func compareMemoryKey(a, b string) int {
	for len(a) != 0 && len(b) != 0 {
		x, xn := utf8.DecodeRuneInString(a)
		y, yn := utf8.DecodeRuneInString(b)
		if x != y {
			if (x > 0xffff && y >= 0xe000 && y <= 0xffff) || (y > 0xffff && x >= 0xe000 && x <= 0xffff) {
				return cmp.Compare(y, x)
			}
			return cmp.Compare(x, y)
		}
		a, b = a[xn:], b[yn:]
	}
	return cmp.Compare(len(a), len(b))
}

func memoryIDHash(s string) uint32 {
	// Match codePointAt(i) with i++: an astral character contributes its
	// code point followed by its low surrogate, even in existing v3 files.
	hash := uint32(0x811c9dc5)
	for _, r := range s {
		hash = (hash ^ uint32(r)) * 0x01000193
		if r > 0xffff {
			_, low := utf16.EncodeRune(r)
			hash = (hash ^ uint32(low)) * 0x01000193
		}
	}
	return hash
}

func directiveParts(line string) (string, string, bool) {
	if !strings.HasPrefix(line, "@") {
		return "", "", false
	}
	name, value, _ := strings.Cut(line[1:], " ")
	for _, r := range name {
		if !terminologyUnicodeIn(r, terminologyUnicodeLetters[:]) {
			return "", "", false
		}
	}
	return terminologyLower(name), value, name != ""
}

// TranslationScope derives the key used by src/translation-memory.js. Series
// revision and selection are explicit inputs, never inferred from old pairs.
func TranslationScope(source, target, raw, revision, selection string) (TerminologyScope, error) {
	if err := checkGlossary(raw); err != nil {
		return TerminologyScope{}, err
	}
	var terms []string
	var current []string
	flush := func() {
		if current != nil {
			terms = append(terms, strings.Join(current, "\x01"))
			current = nil
		}
	}
	for line := range strings.SplitSeq(raw, "\n") {
		line = terminologySpaces(line)
		if glossaryComment(line) {
			continue
		}
		if name, value, ok := directiveParts(line); ok {
			marker := "@" + memoryFold(name) + ":" + memoryFold(value)
			if current != nil {
				current = append(current, marker)
			} else {
				terms = append(terms, marker)
			}
			continue
		}
		flush()
		a, b, _ := strings.Cut(line, glossarySeparator(line))
		a, b = memoryFold(a), memoryFold(b)
		if a == "" || b == "" {
			terms = append(terms, "invalid:"+memoryFold(line))
			continue
		}
		current = []string{a, b}
	}
	flush()
	slices.SortFunc(terms, compareMemoryKey)
	key := strconv.FormatUint(uint64(memoryIDHash(strings.Join(terms, "\x02"))), 16)
	if revision != "" {
		key += ":" + revision + ":" + selection
	}
	return TerminologyScope{source, target, key}, nil
}

func TranslationStyle(style Style) string {
	return style.Font + "|" + strconv.FormatFloat(math.Round(style.Size), 'f', 0, 64) + "|" + style.Align
}

// ProjectTerminology builds an immutable, operation-local view. Readiness and
// agent coverage can omit the memory to avoid indexing thousands of pairs.
func ProjectTerminology(revision int64, settings map[string]string, memory *TranslationMemory) (*TerminologyIndex, TerminologyScope, error) {
	raw := settings["translation-glossary"]
	scope, err := TranslationScope(settings["source-language"], settings["target-language"], raw, "", "")
	if err != nil {
		return nil, scope, err
	}
	return NewTerminologyIndex(revision, scope, raw, memory), scope, nil
}

// ValidateGlossaryDraft applies to explicit edits only. Existing legacy text
// remains readable even when it contains lines the graph cannot interpret.
func ValidateGlossaryDraft(raw string) error {
	if err := checkGlossary(raw); err != nil {
		return err
	}
	seen := map[string]bool{}
	for line := range strings.SplitSeq(raw, "\n") {
		line = terminologySpaces(line)
		if glossaryComment(line) {
			continue
		}
		if _, _, ok := directiveParts(line); ok {
			continue
		}
		source, target, found := strings.Cut(line, glossarySeparator(line))
		key := terminologyLower(termExact(source))
		if !found || key == "" || terminologySpaces(target) == "" || seen[key] {
			return ErrInvalidGlossary
		}
		seen[key] = true
	}
	return nil
}

// UpdateGlossaryMapping only replaces a single target, retaining comments,
// unknown directives, aliases, references, separators and surrounding space.
func UpdateGlossaryMapping(raw, source, target string) (string, int, error) {
	if err := checkGlossary(raw); err != nil {
		return "", 0, err
	}
	for _, s := range []string{source, target} {
		if len(s) > GlossaryMaxBytes || !utf8.ValidString(s) || strings.ContainsAny(s, "\x00\r\n\u2028\u2029") {
			return "", 0, ErrInvalidGlossary
		}
	}
	source, target = strings.TrimFunc(source, terminologyUnicodeSpace), strings.TrimFunc(target, terminologyUnicodeSpace)
	if glossaryComment(source) || strings.HasPrefix(source, "@") || glossarySeparator(source) != "" || target == "" {
		return "", 0, ErrInvalidGlossary
	}
	key := terminologyLower(termExact(source))
	begin, end, pos := -1, -1, 0
	for line := range strings.SplitAfterSeq(raw, "\n") {
		start := pos
		pos += len(line)
		trim := strings.TrimFunc(line, terminologyUnicodeSpace)
		if glossaryComment(trim) || strings.HasPrefix(trim, "@") {
			continue
		}
		sep := glossarySeparator(line)
		if sep == "" {
			continue
		}
		src, dst, _ := strings.Cut(line, sep)
		if terminologyLower(termExact(src)) != key {
			continue
		}
		if begin >= 0 || strings.TrimFunc(dst, terminologyUnicodeSpace) == "" || glossarySeparator(sep+target) != sep {
			return "", 0, ErrInvalidGlossary
		}
		begin = start + len(line) - len(strings.TrimLeftFunc(dst, terminologyUnicodeSpace))
		end = begin + len(strings.TrimFunc(dst, terminologyUnicodeSpace))
	}
	var next string
	if begin >= 0 {
		next = raw[:begin] + target + raw[end:]
	} else {
		eol := "\n"
		if strings.Contains(raw, "\r\n") {
			eol = "\r\n"
		}
		entry := source + " = " + target
		switch {
		case raw == "":
			next = entry
		case strings.HasSuffix(raw, "\n"):
			next = raw + entry + eol
		default:
			next = raw + eol + entry
		}
	}
	if err := checkGlossary(next); err != nil {
		return "", 0, err
	}
	return next, len(parseGraphTerms(next)), nil
}
