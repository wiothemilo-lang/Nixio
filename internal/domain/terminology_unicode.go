package domain

import "strings"

// The generated tables use one pinned Unicode version, independent of the Go
// toolchain. Decompositions are fully expanded NFD. Combining classes are stored
// as positive ordinal ranks; canonical ordering and blocking need only equality
// and ordering, with zero reserved for starters. See Unicode UAX #15, Unicode
// Standard section 3.11, and the provenance/license in terminology_unicode_data.go.
type terminologyUnicodeMapping struct {
	code   rune
	offset uint16
	size   uint8
}

type terminologyUnicodeClassRange struct {
	first, last rune
	class       uint8
}

type terminologyUnicodeComposition struct {
	pair      uint64
	composite rune
}

type terminologyUnicodeRange struct{ first, last rune }

type terminologyUnicodeScalar struct {
	code  rune
	class uint8
}

const (
	terminologyHangulBase   = 0xac00
	terminologyHangulLBase  = 0x1100
	terminologyHangulVBase  = 0x1161
	terminologyHangulTBase  = 0x11a7
	terminologyHangulLCount = 19
	terminologyHangulVCount = 21
	terminologyHangulTCount = 28
	terminologyHangulNCount = terminologyHangulVCount * terminologyHangulTCount
	terminologyHangulCount  = terminologyHangulLCount * terminologyHangulNCount
	terminologyRuneBits     = 21
)

func terminologyUnicodeMappingFor(table []terminologyUnicodeMapping, code rune) string {
	lo, hi := 0, len(table)
	for lo < hi {
		mid := lo + (hi-lo)/2
		if table[mid].code < code {
			lo = mid + 1
		} else {
			hi = mid
		}
	}
	if lo == len(table) || table[lo].code != code {
		return ""
	}
	entry := table[lo]
	start := int(entry.offset)
	return terminologyUnicodeText[start : start+int(entry.size)]
}

func terminologyUnicodeClass(code rune) uint8 {
	lo, hi := 0, len(terminologyUnicodeClasses)
	for lo < hi {
		mid := lo + (hi-lo)/2
		span := terminologyUnicodeClasses[mid]
		if code < span.first {
			hi = mid
		} else if code > span.last {
			lo = mid + 1
		} else {
			return span.class
		}
	}
	return 0
}

func terminologyUnicodeIn(code rune, table []terminologyUnicodeRange) bool {
	lo, hi := 0, len(table)
	for lo < hi {
		mid := lo + (hi-lo)/2
		span := table[mid]
		if code < span.first {
			hi = mid
		} else if code > span.last {
			lo = mid + 1
		} else {
			return true
		}
	}
	return false
}

func terminologyUnicodeASCII(text string) bool {
	for i := range len(text) {
		if text[i] >= 0x80 {
			return false
		}
	}
	return true
}

func terminologyUnicodeDecompose(text string) []terminologyUnicodeScalar {
	out := make([]terminologyUnicodeScalar, 0, len(text))
	appendScalar := func(code rune) {
		out = append(out, terminologyUnicodeScalar{code, terminologyUnicodeClass(code)})
	}
	for _, code := range text {
		index := code - terminologyHangulBase
		if index >= 0 && index < terminologyHangulCount {
			appendScalar(terminologyHangulLBase + index/terminologyHangulNCount)
			appendScalar(terminologyHangulVBase + index%terminologyHangulNCount/terminologyHangulTCount)
			if trailing := index % terminologyHangulTCount; trailing != 0 {
				appendScalar(terminologyHangulTBase + trailing)
			}
			continue
		}
		decomposition := terminologyUnicodeMappingFor(terminologyUnicodeDecompositions[:], code)
		if decomposition == "" {
			appendScalar(code)
			continue
		}
		for _, part := range decomposition {
			appendScalar(part)
		}
	}
	// Counting sort is stable and linear even for unbounded hostile combining
	// runs. There is no stream-safe limit, truncation, or inserted U+034F.
	start, previous, unordered := 0, uint8(0), false
	var scratch []terminologyUnicodeScalar
	for i, scalar := range out {
		if scalar.class == 0 {
			if unordered {
				scratch = terminologyUnicodeOrder(out[start:i], scratch)
			}
			start, previous, unordered = i+1, 0, false
			continue
		}
		if scalar.class < previous {
			unordered = true
		}
		previous = scalar.class
	}
	if unordered {
		terminologyUnicodeOrder(out[start:], scratch)
	}
	return out
}

func terminologyUnicodeOrder(run, scratch []terminologyUnicodeScalar) []terminologyUnicodeScalar {
	if cap(scratch) < len(run) {
		scratch = make([]terminologyUnicodeScalar, len(run))
	} else {
		scratch = scratch[:len(run)]
	}
	var positions [256]int
	for _, scalar := range run {
		positions[scalar.class]++
	}
	total := 0
	for i, count := range positions {
		positions[i] = total
		total += count
	}
	for _, scalar := range run {
		scratch[positions[scalar.class]] = scalar
		positions[scalar.class]++
	}
	copy(run, scratch)
	return scratch
}

func terminologyUnicodeCompose(first, second rune) rune {
	if l, v := first-terminologyHangulLBase, second-terminologyHangulVBase; l >= 0 && l < terminologyHangulLCount && v >= 0 && v < terminologyHangulVCount {
		return terminologyHangulBase + (l*terminologyHangulVCount+v)*terminologyHangulTCount
	}
	if syllable, trailing := first-terminologyHangulBase, second-terminologyHangulTBase; syllable >= 0 && syllable < terminologyHangulCount && syllable%terminologyHangulTCount == 0 && trailing > 0 && trailing < terminologyHangulTCount {
		return first + trailing
	}
	key := uint64(first)<<terminologyRuneBits | uint64(second)
	lo, hi := 0, len(terminologyUnicodeCompositions)
	for lo < hi {
		mid := lo + (hi-lo)/2
		if terminologyUnicodeCompositions[mid].pair < key {
			lo = mid + 1
		} else {
			hi = mid
		}
	}
	if lo < len(terminologyUnicodeCompositions) && terminologyUnicodeCompositions[lo].pair == key {
		return terminologyUnicodeCompositions[lo].composite
	}
	return 0
}

func terminologyUnicodeString(scalars []terminologyUnicodeScalar, sizeHint int) string {
	var out strings.Builder
	out.Grow(sizeHint)
	for _, scalar := range scalars {
		out.WriteRune(scalar.code)
	}
	return out.String()
}

// terminologyNFD implements canonical decomposition and stable canonical
// ordering. Invalid UTF-8 bytes become U+FFFD, matching Go's rune iteration.
func terminologyNFD(text string) string {
	if terminologyUnicodeASCII(text) {
		return text
	}
	return terminologyUnicodeString(terminologyUnicodeDecompose(text), len(text))
}

// terminologyNFC implements canonical composition after complete decomposition.
// The generated pairs omit composition exclusions; compatibility forms remain
// distinct. Successful composition does not change the previous blocking class.
func terminologyNFC(text string) string {
	if terminologyUnicodeASCII(text) {
		return text
	}
	scalars := terminologyUnicodeDecompose(text)
	write, starter, previous := 0, -1, uint8(0)
	for _, scalar := range scalars {
		if starter >= 0 && (previous == 0 || previous < scalar.class) {
			if composed := terminologyUnicodeCompose(scalars[starter].code, scalar.code); composed != 0 {
				scalars[starter].code = composed
				continue
			}
		}
		scalars[write] = scalar
		if scalar.class == 0 {
			starter = write
		}
		previous = scalar.class
		write++
	}
	return terminologyUnicodeString(scalars[:write], len(text))
}

// terminologyLower implements Unicode Default Case Conversion used by JS
// String.prototype.toLowerCase, including full mappings and Final_Sigma. It is
// locale-independent and performs no normalization or compatibility folding.
func terminologyLower(text string) string {
	var out strings.Builder
	out.Grow(len(text))
	beforeCased := false
	for index, code := range text {
		if code == '\u03a3' && beforeCased {
			afterCased := false
			// A following sigma is not case-ignorable, so successive lookaheads
			// cannot scan the same run. Total lookahead work stays linear.
			for _, next := range text[index+len("Σ"):] {
				if terminologyUnicodeIn(next, terminologyUnicodeCaseIgnorable[:]) {
					continue
				}
				afterCased = terminologyUnicodeIn(next, terminologyUnicodeCased[:])
				break
			}
			if !afterCased {
				out.WriteRune('\u03c2')
			} else {
				out.WriteRune('\u03c3')
			}
		} else if code >= 'A' && code <= 'Z' {
			out.WriteRune(code + ('a' - 'A'))
		} else if mapped := terminologyUnicodeMappingFor(terminologyUnicodeLowercase[:], code); mapped != "" {
			out.WriteString(mapped)
		} else {
			out.WriteRune(code)
		}
		// Case_Ignorable takes precedence when a scalar has both properties,
		// for example COMBINING GREEK YPOGEGRAMMENI (U+0345).
		if !terminologyUnicodeIn(code, terminologyUnicodeCaseIgnorable[:]) {
			beforeCased = terminologyUnicodeIn(code, terminologyUnicodeCased[:])
		}
	}
	return out.String()
}

func terminologyUnicodeSpace(code rune) bool {
	// ECMA-262 WhiteSpace and LineTerminator productions, including Zs.
	// U+0085, U+180E and U+200B are deliberately outside these productions.
	switch code {
	case '\t', '\n', '\v', '\f', '\r', ' ', '\u00a0', '\u1680', '\u2028', '\u2029', '\u202f', '\u205f', '\u3000', '\ufeff':
		return true
	}
	return code >= '\u2000' && code <= '\u200a'
}

// terminologySpaces is JS replace(/\s+/gu, " ").trim(), preserving every
// non-whitespace scalar. In particular, NEXT LINE (U+0085) is preserved.
func terminologySpaces(text string) string {
	var out strings.Builder
	out.Grow(len(text))
	pending := false
	for _, code := range text {
		if terminologyUnicodeSpace(code) {
			pending = out.Len() != 0
			continue
		}
		if pending {
			out.WriteByte(' ')
			pending = false
		}
		out.WriteRune(code)
	}
	return out.String()
}
