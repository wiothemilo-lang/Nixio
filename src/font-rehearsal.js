// E09 + H-T07: Font compatibility, glyph coverage diagnostics, and non-destructive substitution rehearsal.
// Inspects actual code points (Vietnamese diacritics/stacking marks, Japanese CJK/kana, emoji),
// distinguishes missing font vs unavailable glyph vs fallback-uncertain, rehearses overflow impact
// before any write, applies in one Undo checkpoint, and never downloads external fonts or embeds
// unlicensed fonts in handoffs.

import { textOverflows } from "./canvas.js"
import { allFonts, bundledFonts, builtInFonts, FONT_STATES, fontStatus, normalizeFontName } from "./fonts.js"
import { layerLocked, pageLayers } from "./layers.js"

// Latin-1 supplement range excludes U+00D7 (×) and U+00F7 (÷): math symbols are not Vietnamese text.
const VIETNAMESE_RE = /[\u00C0-\u00D6\u00D8-\u00F6\u00F8-\u024F\u1E00-\u1EFF\u0300-\u036F]/
const JAPANESE_CJK_RE = /[\u3040-\u30FF\u4E00-\u9FFF\uFF00-\uFFEF]/
const EMOJI_RE = /\p{Extended_Pictographic}/u
const COMBINING_RE = /[\u0300-\u036F]/

// Known static script coverage for bundled OFL fonts and standard system families.
const FONT_SCRIPT_COVERAGE = Object.freeze({
  "Baloo 2": Object.freeze({ latin: true, vietnamese: true, cjk: false, emoji: false, license: "OFL-1.1", embeddable: true }),
  "Patrick Hand": Object.freeze({ latin: true, vietnamese: true, cjk: false, emoji: false, license: "OFL-1.1", embeddable: true }),
  Mali: Object.freeze({ latin: true, vietnamese: true, cjk: false, emoji: false, license: "OFL-1.1", embeddable: true }),
  "Be Vietnam Pro": Object.freeze({ latin: true, vietnamese: true, cjk: false, emoji: false, license: "OFL-1.1", embeddable: true }),
  Arial: Object.freeze({ latin: true, vietnamese: true, cjk: false, emoji: false, license: "system", embeddable: false }),
  Georgia: Object.freeze({ latin: true, vietnamese: true, cjk: false, emoji: false, license: "system", embeddable: false }),
  Verdana: Object.freeze({ latin: true, vietnamese: true, cjk: false, emoji: false, license: "system", embeddable: false }),
  "Times New Roman": Object.freeze({ latin: true, vietnamese: true, cjk: false, emoji: false, license: "system", embeddable: false }),
})

export function inspectTextScripts(text) {
  const str = String(text ?? "")
  const codePoints = Array.from(str)
  const combining = []
  const cjk = []
  const emoji = []
  const vietnamese = []

  for (const ch of codePoints) {
    if (COMBINING_RE.test(ch) && combining.length < 8) combining.push(ch.codePointAt(0).toString(16).toUpperCase())
    if (VIETNAMESE_RE.test(ch) && vietnamese.length < 8) vietnamese.push(ch)
    if (JAPANESE_CJK_RE.test(ch) && cjk.length < 8) cjk.push(ch)
    if (EMOJI_RE.test(ch) && emoji.length < 8) emoji.push(ch)
  }
  return {
    hasVietnamese: vietnamese.length > 0,
    hasCombiningMarks: combining.length > 0,
    hasJapaneseOrCjk: cjk.length > 0,
    hasEmoji: emoji.length > 0,
    sampleCombiningHex: combining,
    sampleCjk: cjk,
    sampleEmoji: emoji,
  }
}

export function fontLicenseInfo(family) {
  const known = FONT_SCRIPT_COVERAGE[family]
  if (known) return { family, license: known.license, embeddable: known.embeddable }
  if (bundledFonts.includes(family)) return { family, license: "OFL-1.1", embeddable: true }
  if (builtInFonts.includes(family)) return { family, license: "system", embeddable: false }
  return { family, license: "user-custom-unverified", embeddable: false }
}

function textLayerLocked(page) {
  const layers = pageLayers(page).filter((l) => l.kind === "text")
  return !layers.length || layers.some((l) => layerLocked(l))
}

function buildFontAuditWithStatus(targetPages, statusFn) {
  const byFamily = new Map()
  let hasTextBoxes = false
  for (const { page, pageIndex } of targetPages) {
    if (!page || !Array.isArray(page.boxes) || !page.boxes.length) continue
    for (const box of page.boxes) {
      hasTextBoxes = true
      const family = normalizeFontName(box?.font)
      if (!family) continue
      let entry = byFamily.get(family)
      if (!entry) {
        entry = {
          family,
          status: statusFn(family),
          pages: [],
          pageMap: new Map(),
          boxCount: 0,
          firstPage: page,
          firstBox: box,
          references: [],
        }
        byFamily.set(family, entry)
      }
      let pageEntry = entry.pageMap.get(page)
      if (!pageEntry) {
        pageEntry = { page, pageIndex, pageName: page.name ?? "", boxes: [] }
        entry.pageMap.set(page, pageEntry)
        entry.pages.push(pageEntry)
      }
      pageEntry.boxes.push(box)
      entry.boxCount++
      entry.references.push({ page, pageIndex, box })
    }
  }
  const entries = [...byFamily.values()].map(({ pageMap, ...entry }) => ({
    ...entry,
    pageCount: entry.pages.length,
  }))
  const fallback = entries.filter((entry) => entry.status?.fallback)
  const loading = entries.filter((entry) => entry.status?.loading)
  const unverified = entries.filter((entry) => entry.status?.state === FONT_STATES.SYSTEM_UNVERIFIED)
  const loaded = entries.filter((entry) => entry.status?.state === FONT_STATES.LOADED)
  return {
    pending: loading.length > 0,
    hasTextBoxes,
    entries,
    fallback,
    loading,
    unverified,
    loaded,
  }
}

/**
 * Performs a detailed glyph/script and fallback audit across pages using only local catalogue info.
 */
export function inspectFontCompatibility(pages = [], {
  pageIndex = null,
  statusFn = fontStatus,
  catalogueFonts = allFonts(),
} = {}) {
  const pageList = Array.isArray(pages) ? pages : []
  const targetPages = Number.isInteger(pageIndex)
    ? (pageList[pageIndex - 1] ? [{ page: pageList[pageIndex - 1], pageIndex }] : [])
    : pageList.filter(Boolean).map((page, i) => ({ page, pageIndex: i + 1 }))

  const rawAudit = buildFontAuditWithStatus(targetPages, statusFn)
  const findings = []

  for (const { page, pageIndex: pNum } of targetPages) {
    for (let bi = 0; bi < (page.boxes ?? []).length; bi++) {
      const box = page.boxes[bi]
      const family = normalizeFontName(box?.font)
      const scripts = inspectTextScripts(box?.text)
      if (!family) {
        findings.push({
          pageId: page.id,
          pageIndex: pNum,
          pageName: page.name ?? "",
          boxId: box.id,
          boxIndex: bi,
          family: "",
          fontState: FONT_STATES.MISSING,
          reasons: ["missing-font"],
          scripts,
          license: fontLicenseInfo(""),
        })
        continue
      }
      const status = statusFn(family)
      const coverage = FONT_SCRIPT_COVERAGE[family] ?? null
      const reasons = []

      if (status.state === FONT_STATES.MISSING) reasons.push("missing-font")
      else if (status.state === FONT_STATES.FAILED) reasons.push("font-load-failed")
      else if (status.state === FONT_STATES.LOADING) reasons.push("font-loading")
      else if (status.state === FONT_STATES.SYSTEM_UNVERIFIED) reasons.push("fallback-uncertain")

      if (coverage) {
        if (scripts.hasJapaneseOrCjk && !coverage.cjk) reasons.push("unavailable-cjk-glyph")
        if (scripts.hasEmoji && !coverage.emoji) reasons.push("unavailable-emoji-glyph")
        if (scripts.hasCombiningMarks && status.state === FONT_STATES.SYSTEM_UNVERIFIED) {
          reasons.push("combining-marks-uncertain")
        }
      } else if (scripts.hasVietnamese || scripts.hasCombiningMarks || scripts.hasJapaneseOrCjk || scripts.hasEmoji) {
        if (!reasons.includes("missing-font") && !reasons.includes("font-load-failed")) {
          reasons.push("fallback-uncertain")
        }
      }

      if (!reasons.length) continue
      findings.push({
        pageId: page.id,
        pageIndex: pNum,
        pageName: page.name ?? "",
        boxId: box.id,
        boxIndex: bi,
        family,
        fontState: status.state,
        reasons,
        scripts,
        license: fontLicenseInfo(family),
      })
    }
  }

  const localCandidates = [...new Set(catalogueFonts)].map((family) => {
    const status = statusFn(family)
    return {
      family,
      state: status.state,
      fallback: status.fallback,
      ...fontLicenseInfo(family),
    }
  })

  return {
    pageCount: targetPages.length,
    audit: rawAudit,
    findings,
    localCandidates,
    psdNoteRequired: rawAudit.hasTextBoxes,
  }
}

/**
 * Rehearses substituting `fromFont` -> `toFont` across pages without mutating any box.
 * Reports exact before/after overflow counts and impacted locked pages.
 */
export function rehearseFontSubstitution(pages = [], {
  fromFont,
  toFont,
  overflowFn = textOverflows,
  statusFn = fontStatus,
  catalogueFonts = allFonts(),
} = {}) {
  const sourceFamily = normalizeFontName(fromFont)
  const targetFamily = normalizeFontName(toFont)
  if (!sourceFamily || !targetFamily) {
    return { ok: false, code: "BAD_ARGS", error: "Both fromFont and toFont are required." }
  }
  const available = new Set(catalogueFonts)
  if (!available.has(targetFamily)) {
    return { ok: false, code: "FONT_NOT_IN_CATALOGUE", error: `Font "${targetFamily}" is not in the local catalogue.` }
  }
  const pageList = Array.isArray(pages) ? pages : []
  const targetStatus = statusFn(targetFamily)
  const impacted = []
  let overflowBefore = 0
  let overflowAfter = 0
  let unmeasuredBoxes = 0
  let lockedSkipped = 0

  for (let pIdx = 0; pIdx < pageList.length; pIdx++) {
    const page = pageList[pIdx]
    if (!page) continue
    const locked = textLayerLocked(page)
    for (let bi = 0; bi < (page.boxes ?? []).length; bi++) {
      const box = page.boxes[bi]
      if (normalizeFontName(box?.font) !== sourceFamily) continue
      if (locked) { lockedSkipped++; continue }
      let beforeOv = null
      let afterOv = null
      try { beforeOv = Boolean(overflowFn(page, box)) } catch { beforeOv = null }
      try { afterOv = Boolean(overflowFn(page, { ...box, font: targetFamily })) } catch { afterOv = null }
      if (beforeOv === null || afterOv === null) unmeasuredBoxes++
      if (beforeOv === true) overflowBefore++
      if (afterOv === true) overflowAfter++
      impacted.push({
        pageId: page.id,
        pageIndex: pIdx + 1,
        boxId: box.id,
        overflowBefore: beforeOv,
        overflowAfter: afterOv,
      })
    }
  }

  return {
    ok: true,
    fromFont: sourceFamily,
    toFont: targetFamily,
    targetFontState: targetStatus.state,
    targetLicense: fontLicenseInfo(targetFamily),
    affectedBoxes: impacted.length,
    lockedSkipped,
    unmeasuredBoxes,
    overflowBefore,
    overflowAfter,
    overflowDelta: overflowAfter - overflowBefore,
    impacted,
  }
}

/**
 * Applies a rehearsed font substitution in one Undo checkpoint.
 * Does not silently alter global defaults or touch locked text layers.
 */
export function applyFontSubstitution(pages = [], {
  fromFont,
  toFont,
  catalogueFonts = allFonts(),
  preserveManual = true,
  checkpoint = null,
} = {}) {
  const sourceFamily = normalizeFontName(fromFont)
  const targetFamily = normalizeFontName(toFont)
  if (!sourceFamily || !targetFamily || sourceFamily === targetFamily) {
    return { ok: false, code: "BAD_ARGS", applied: 0, lockedSkipped: 0, manualSkipped: 0 }
  }
  if (Array.isArray(catalogueFonts) && !catalogueFonts.includes(targetFamily)) {
    return { ok: false, code: "FONT_NOT_IN_CATALOGUE", applied: 0, lockedSkipped: 0, manualSkipped: 0 }
  }
  const pageList = Array.isArray(pages) ? pages : []
  const targets = []
  let lockedSkipped = 0
  let manualSkipped = 0
  for (const page of pageList) {
    if (!page) continue
    const locked = textLayerLocked(page)
    for (const box of page.boxes ?? []) {
      if (normalizeFontName(box?.font) !== sourceFamily) continue
      if (locked) { lockedSkipped++; continue }
      if (preserveManual && box.script?.status === "manual") { manualSkipped++; continue }
      targets.push(box)
    }
  }
  if (!targets.length) return { ok: true, applied: 0, lockedSkipped, manualSkipped }
  checkpoint?.()
  for (const box of targets) box.font = targetFamily
  return { ok: true, applied: targets.length, lockedSkipped, manualSkipped }
}
