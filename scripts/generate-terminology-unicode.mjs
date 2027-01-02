import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"

// Run offline with Node.js v26.15.0:
//   node scripts/generate-terminology-unicode.mjs
//   node scripts/generate-terminology-unicode.mjs --check
// Only generated Unicode data is reproduced. The runtime algorithm is authored
// separately. No package manager, compiler, download, or network access is used.
assert.equal(process.version, "v26.15.0", "Regeneration requires the pinned Node.js version")
assert.equal(process.versions.unicode, "17.0", "Regeneration requires Unicode 17.0")
assert.equal(process.versions.icu, "78.3", "Regeneration requires the pinned ICU version")
assert.ok(process.argv.length === 2 || process.argv.length === 3 && process.argv[2] === "--check", "Only --check is supported")

const hangul = { base: 0xac00, l: 0x1100, v: 0x1161, t: 0x11a7, lc: 19, vc: 21, tc: 28, count: 11172 }
const scalarLimit = 0x110000
const isSurrogate = code => code >= 0xd800 && code <= 0xdfff
const inHangul = code => code >= hangul.base && code < hangul.base + hangul.count
const toCode = text => text.codePointAt(0)
const scalar = code => String.fromCodePoint(code)
const casedProperty = /\p{Cased}/u
const ignorableProperty = /\p{Case_Ignorable}/u
const markProperty = /\p{M}/u
const punctuationProperty = /\p{P}/u
const symbolProperty = /\p{S}/u
const diacriticProperty = /\p{Diacritic}/u
const letterProperty = /\p{L}/u
const decompositions = new Map()
const lowercase = new Map()
const nonstarters = []
const cased = []
const ignorable = []
const marks = []
const punctuation = []
const symbols = []
const diacritics = []
const letters = []
const properties = [
  { name: "Cased", expression: casedProperty, ranges: cased },
  { name: "CaseIgnorable", expression: ignorableProperty, ranges: ignorable },
  { name: "Marks", expression: markProperty, ranges: marks },
  { name: "Punctuation", expression: punctuationProperty, ranges: punctuation },
  { name: "Symbols", expression: symbolProperty, ranges: symbols },
  { name: "Diacritics", expression: diacriticProperty, ranges: diacritics },
  { name: "Letters", expression: letterProperty, ranges: letters },
]
const addRange = (ranges, code) => {
  const last = ranges.at(-1)
  if (last && last[1] + 1 === code) last[1] = code
  else ranges.push([code, code])
}

// CCC is not exposed by JavaScript. For an NFD-inert scalar r, normalize
// U+0345 + r + U+0334. A CCC-zero scalar blocks reordering across itself;
// every nonzero scalar allows the two differently ranked anchors to reorder.
// Comparing two inert nonstarters in both orders determines whether their
// classes are equal, increasing, or decreasing. Dense ranks retain the class
// order and equality used by UAX #15, without numerical CCC assumptions.
const highAnchor = "\u0345"
const lowAnchor = "\u0334"
let scalarCount = 0
for (let code = 0; code < scalarLimit; code++) {
  if (isSurrogate(code)) continue
  scalarCount++
  const text = scalar(code)
  const nfd = text.normalize("NFD")
  if (text !== nfd && !inHangul(code)) decompositions.set(code, nfd)
  if (text === nfd) {
    const anchored = highAnchor + text + lowAnchor
    if (anchored.normalize("NFD") !== anchored) nonstarters.push(code)
  }
  const lower = text.toLowerCase()
  if (lower !== text) lowercase.set(code, lower)
  for (const property of properties) {
    if (property.expression.test(text)) addRange(property.ranges, code)
  }
}

const compareClasses = (a, b) => {
  if (a === b) return 0
  const forward = scalar(a) + scalar(b)
  if (forward.normalize("NFD") !== forward) return 1
  const reverse = scalar(b) + scalar(a)
  return reverse.normalize("NFD") !== reverse ? -1 : 0
}
nonstarters.sort((a, b) => compareClasses(a, b) || a - b)
const classes = new Map()
const representatives = []
let rank = 0
let previous = null
for (const code of nonstarters) {
  if (previous === null || compareClasses(previous, code) !== 0) {
    rank++
    representatives.push(code)
  }
  classes.set(code, rank)
  previous = code
}
assert.ok(rank > 0 && rank < 256)
for (const code of nonstarters) {
  for (const representative of representatives) {
    assert.equal(Math.sign(classes.get(code) - classes.get(representative)), compareClasses(code, representative))
  }
}

const compositions = new Map()
const pairKey = (a, b) => BigInt(a) << 21n | BigInt(b)
for (const [code, nfd] of decompositions) {
  const parts = [...nfd]
  // Unicode NFC decides composition exclusions. A singleton decomposition or
  // an excluded pair never composes back to this code point.
  if (parts.length < 2 || nfd.normalize("NFC") !== scalar(code)) continue
  const prefix = parts.slice(0, -1).join("").normalize("NFC")
  assert.equal([...prefix].length, 1)
  const first = toCode(prefix)
  const second = toCode(parts.at(-1))
  assert.equal(classes.get(first) ?? 0, 0)
  const key = pairKey(first, second)
  assert.ok(!compositions.has(key) || compositions.get(key) === code)
  compositions.set(key, code)
}

const classOf = code => classes.get(code) ?? 0
const composePair = (first, second) => {
  const l = first - hangul.l
  const v = second - hangul.v
  if (l >= 0 && l < hangul.lc && v >= 0 && v < hangul.vc) return hangul.base + (l * hangul.vc + v) * hangul.tc
  const syllable = first - hangul.base
  const t = second - hangul.t
  if (syllable >= 0 && syllable < hangul.count && syllable % hangul.tc === 0 && t > 0 && t < hangul.tc) return first + t
  return compositions.get(pairKey(first, second)) ?? 0
}

// Independent table-driven checks follow the UAX #15 decomposition, ordering,
// and composition steps. Expected values alone use ICU normalization.
function normalizeGenerated(text, compose) {
  const parts = []
  for (const piece of text) {
    const code = toCode(piece)
    if (inHangul(code)) {
      const index = code - hangul.base
      parts.push(hangul.l + Math.floor(index / (hangul.vc * hangul.tc)))
      parts.push(hangul.v + Math.floor(index % (hangul.vc * hangul.tc) / hangul.tc))
      if (index % hangul.tc) parts.push(hangul.t + index % hangul.tc)
    } else if (decompositions.has(code)) {
      for (const part of decompositions.get(code)) parts.push(toCode(part))
    } else parts.push(code)
  }
  let start = 0
  for (let i = 0; i <= parts.length; i++) {
    if (i < parts.length && classOf(parts[i]) !== 0) continue
    const run = parts.slice(start, i).sort((a, b) => classOf(a) - classOf(b))
    for (let j = 0; j < run.length; j++) parts[start + j] = run[j]
    start = i + 1
  }
  if (!compose) return parts.map(scalar).join("")
  const out = []
  let starter = -1
  let previousClass = 0
  for (const code of parts) {
    const currentClass = classOf(code)
    if (starter >= 0 && (previousClass === 0 || previousClass < currentClass)) {
      const combined = composePair(out[starter], code)
      if (combined) {
        out[starter] = combined
        continue
      }
    }
    if (currentClass === 0) starter = out.length
    previousClass = currentClass
    out.push(code)
  }
  return out.map(scalar).join("")
}

const rangeContains = (code, ranges) => {
  let lo = 0
  let hi = ranges.length
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2)
    if (code < ranges[mid][0]) hi = mid
    else if (code > ranges[mid][1]) lo = mid + 1
    else return true
  }
  return false
}
function lowerGenerated(text) {
  const points = [...text].map(toCode)
  let beforeCased = false
  let out = ""
  for (let i = 0; i < points.length; i++) {
    const code = points[i]
    if (code === 0x3a3 && beforeCased) {
      let next = i + 1
      while (next < points.length && rangeContains(points[next], ignorable)) next++
      out += next === points.length || !rangeContains(points[next], cased) ? "\u03c2" : "\u03c3"
    } else out += lowercase.get(code) ?? scalar(code)
    if (!rangeContains(code, ignorable)) beforeCased = rangeContains(code, cased)
  }
  return out
}

for (let code = 0; code < scalarLimit; code++) {
  if (isSurrogate(code)) continue
  const text = scalar(code)
  assert.equal(normalizeGenerated(text, false), text.normalize("NFD"), `NFD U+${code.toString(16)}`)
  assert.equal(normalizeGenerated(text, true), text.normalize("NFC"), `NFC U+${code.toString(16)}`)
  assert.equal(lowerGenerated(text), text.toLowerCase(), `lower U+${code.toString(16)}`)
  for (const property of properties) {
    assert.equal(rangeContains(code, property.ranges), property.expression.test(text), `${property.name} U+${code.toString(16)}`)
  }
  // General categories are disjoint. Diacritic is a binary property and can
  // overlap letters, marks, and symbols, so it is checked independently above.
  assert.ok(Number(rangeContains(code, marks)) + Number(rangeContains(code, punctuation)) + Number(rangeContains(code, symbols)) + Number(rangeContains(code, letters)) <= 1)
}

let state = 0x4e495849
const next = bound => {
  state = (Math.imul(state, 1664525) + 1013904223) >>> 0
  return state % bound
}
const propertyPoints = [...new Set([...cased, ...ignorable].flatMap(([first, last]) => [first, last]))]
const pool = [0x41, 0x61, 0x3a3, 0x345, 0x34f, ...decompositions.keys(), ...nonstarters, ...propertyPoints, 0xac00, 0xac01, 0xd7a3, 0x1100, 0x1161, 0x11a8]
for (let i = 0; i < 12000; i++) {
  let text = i % 2 ? "A" : ""
  const length = 2 + next(20)
  for (let j = 0; j < length; j++) text += scalar(pool[next(pool.length)])
  if (i % 3 === 0) text += "Σ\u0345"
  assert.equal(normalizeGenerated(text, false), text.normalize("NFD"), `seeded NFD ${i}`)
  assert.equal(normalizeGenerated(text, true), text.normalize("NFC"), `seeded NFC ${i}`)
  assert.equal(lowerGenerated(text), text.toLowerCase(), `seeded lower ${i}`)
}
for (const code of propertyPoints) {
  for (const text of [scalar(code) + "Σ", "AΣ" + scalar(code), "AΣ" + scalar(code) + "A", scalar(code) + "\u0345Σ"]) {
    assert.equal(lowerGenerated(text), text.toLowerCase())
  }
}

const textEntries = []
const textOffsets = new Map()
let textBytes = 0
const intern = text => {
  if (textOffsets.has(text)) return textOffsets.get(text)
  const size = Buffer.byteLength(text)
  assert.ok(size > 0 && size < 256)
  const entry = [textBytes, size]
  textOffsets.set(text, entry)
  textEntries.push(text)
  textBytes += size
  assert.ok(textBytes < 65536)
  return entry
}
const decompositionEntries = [...decompositions].map(([code, text]) => [code, ...intern(text)])
const lowercaseEntries = [...lowercase].map(([code, text]) => [code, ...intern(text)])
const classRanges = []
for (const [code, value] of [...classes].sort(([a], [b]) => a - b)) {
  const last = classRanges.at(-1)
  if (last && last[1] + 1 === code && last[2] === value) last[1] = code
  else classRanges.push([code, code, value])
}
const compositionEntries = [...compositions].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
const hex = code => "0x" + code.toString(16)
const escaped = code => code <= 0xffff ? "\\u" + code.toString(16).padStart(4, "0") : "\\U" + code.toString(16).padStart(8, "0")
const poolChunks = []
let chunk = ""
for (const part of textEntries.join("")) {
  const value = escaped(toCode(part))
  if (chunk.length + value.length > 108) {
    poolChunks.push(chunk)
    chunk = ""
  }
  chunk += value
}
if (chunk) poolChunks.push(chunk)

const license = `UNICODE LICENSE V3

COPYRIGHT AND PERMISSION NOTICE

Copyright © 1991-2025 Unicode, Inc.

NOTICE TO USER: Carefully read the following legal agreement. BY
DOWNLOADING, INSTALLING, COPYING OR OTHERWISE USING DATA FILES, AND/OR
SOFTWARE, YOU UNEQUIVOCALLY ACCEPT, AND AGREE TO BE BOUND BY, ALL OF THE
TERMS AND CONDITIONS OF THIS AGREEMENT. IF YOU DO NOT AGREE, DO NOT
DOWNLOAD, INSTALL, COPY, DISTRIBUTE OR USE THE DATA FILES OR SOFTWARE.

Permission is hereby granted, free of charge, to any person obtaining a
copy of data files and any associated documentation (the "Data Files") or
software and any associated documentation (the "Software") to deal in the
Data Files or Software without restriction, including without limitation
the rights to use, copy, modify, merge, publish, distribute, and/or sell
copies of the Data Files or Software, and to permit persons to whom the
Data Files or Software are furnished to do so, provided that either (a)
this copyright and permission notice appear with all copies of the Data
Files or Software, or (b) this copyright and permission notice appear in
associated Documentation.

THE DATA FILES AND SOFTWARE ARE PROVIDED "AS IS", WITHOUT WARRANTY OF ANY
KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT OF
THIRD PARTY RIGHTS.

IN NO EVENT SHALL THE COPYRIGHT HOLDER OR HOLDERS INCLUDED IN THIS NOTICE
BE LIABLE FOR ANY CLAIM, OR ANY SPECIAL INDIRECT OR CONSEQUENTIAL DAMAGES,
OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS,
WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION,
ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THE DATA
FILES OR SOFTWARE.

Except as contained in this notice, the name of a copyright holder shall
not be used in advertising or otherwise to promote the sale, use or other
dealings in these Data Files or Software without prior written
authorization of the copyright holder.`

const propertyRangeCount = properties.reduce((sum, property) => sum + property.ranges.length, 0)
const estimatedBytes = textBytes + (decompositionEntries.length + lowercaseEntries.length) * 8 + classRanges.length * 12 + compositionEntries.length * 16 + propertyRangeCount * 8
const out = [
  "// Code generated by scripts/generate-terminology-unicode.mjs; DO NOT EDIT.",
  "// Source: Unicode 17.0.0, Node.js v26.15.0, ICU 78.3 (offline enumeration).",
  "// Canonical normalization: Unicode Standard Annex #15; lowercase: Unicode",
  "// Default Case Conversion / SpecialCasing. Binary properties: Cased,",
  "// Case_Ignorable, Diacritic; General_Category M, P, S, and Letter (L).",
  "// Every scalar's normalization, casing and property membership was checked;",
  "// 12,000 seeded sequences and case-property boundary contexts were checked.",
  "// Hangul uses the normative algorithm, so its 11,172 syllables are omitted.",
  "// Fully expanded decompositions avoid a recursion limit. Nonstarter class",
  "// ranks cover all NFD-inert scalars; rank zero means CCC zero. Dense ranks",
  "// retain every distinction needed by canonical ordering and composition.",
  "// Runtime code is independently authored; only generated Unicode data is",
  "// reproduced here. SPDX-License-Identifier: Unicode-3.0",
  "// License: https://www.unicode.org/license.txt (notice retained below).",
  ...license.split("\n").map(line => line ? "// " + line : "//"),
  "",
  "package domain",
  "",
  'const terminologyUnicodeDataVersion = "17.0.0"',
  'const terminologyUnicodeDataSource = "Node.js v26.15.0 / ICU 78.3"',
  `const terminologyUnicodeStaticBytesAMD64 = ${estimatedBytes}`,
  "",
  "const terminologyUnicodeText = " + poolChunks.map(value => '"' + value + '"').join(" +\n\t"),
  "",
  "var terminologyUnicodeDecompositions = [...]terminologyUnicodeMapping{",
  ...decompositionEntries.map(([code, offset, size]) => `\t{${hex(code)}, ${offset}, ${size}},`),
  "}",
  "",
  "var terminologyUnicodeLowercase = [...]terminologyUnicodeMapping{",
  ...lowercaseEntries.map(([code, offset, size]) => `\t{${hex(code)}, ${offset}, ${size}},`),
  "}",
  "",
  "var terminologyUnicodeClasses = [...]terminologyUnicodeClassRange{",
  ...classRanges.map(([first, last, value]) => `\t{${hex(first)}, ${hex(last)}, ${value}},`),
  "}",
  "",
  "var terminologyUnicodeCompositions = [...]terminologyUnicodeComposition{",
  ...compositionEntries.map(([key, code]) => `\t{0x${key.toString(16)}, ${hex(code)}},`),
  "}",
  "",
  ...properties.flatMap(property => [
    `var terminologyUnicode${property.name} = [...]terminologyUnicodeRange{`,
    ...property.ranges.map(([first, last]) => `\t{${hex(first)}, ${hex(last)}},`),
    "}",
    "",
  ]),
].join("\n")
const outputName = "internal/domain/terminology_unicode_data.go"
const destination = new URL("../" + outputName, import.meta.url)
const check = process.argv[2] === "--check"
if (check) assert.equal(readFileSync(destination, "utf8"), out, "Generated Unicode data is stale")
else writeFileSync(destination, out)
console.log(JSON.stringify({
  output: outputName, check, unicode: "17.0.0", scalarsVerified: scalarCount, seededSequencesVerified: 12000,
  decompositions: decompositions.size, lowercase: lowercase.size, nonstarters: classes.size,
  classRanks: rank, classRanges: classRanges.length, compositions: compositions.size,
  properties: Object.fromEntries(properties.map(property => [property.name, {
    ranges: property.ranges.length,
    scalars: property.ranges.reduce((sum, [first, last]) => sum + last - first + 1, 0),
  }])),
  stringPoolBytes: textBytes, estimatedStaticBytesAMD64: estimatedBytes, sourceBytes: Buffer.byteLength(out),
}, null, 2))
