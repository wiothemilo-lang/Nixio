// E09 + H-T07: Font compatibility, glyph coverage diagnostics, and non-destructive substitution rehearsal.
// Inspects actual code points (Vietnamese diacritics/stacking marks, Japanese CJK/kana, emoji),
// distinguishes missing font vs unavailable glyph vs fallback-uncertain, rehearses overflow impact
// before any write, applies in one Undo checkpoint, and never downloads external fonts or embeds
// unlicensed fonts in handoffs.

import { textOverflows } from "./canvas.js"
import { allFonts, auditPagesFonts, bundledFonts, builtInFonts, FONT_STATES, fontStatus } from "./fonts.js"
import { layerLocked, pageLayers } from "./layers.js"

const VIETNAMESE_RE = /[\u00C0-\u024F\u1E00-\u1EFF\u0300-\u036F]/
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

/**
 * Performs a detailed glyph/script and fallback audit across pages using only local catalogue info.
 */
export function inspectFontCompatibility(pages = [], {
  pageIndex = null,
  statusFn = fontStatus,
  catalogueFonts = allFonts(),
} = {}) {
  const targetPages = Number.isInteger(pageIndex)
    ? (pages[pageIndex - 1] ? [{ page: pages[pageIndex - 1], pageIndex }] : [])
    : (pages ?? []).map((page, i) => ({ page, pageIndex: i + 1 }))

  const rawAudit = auditPagesFonts(targetPages.map((p) => p.page), { statusFn })
  const findings = []

  for (const { page, pageIndex: pNum } of targetPages) {
    for (let bi = 0; bi < (page.boxes ?? []).length; bi++) {
      const box = page.boxes[bi]
      const family = box.font || "Arial"
      const status = statusFn(family)
      const scripts = inspectTextScripts(box.text)
      const coverage = FONT_SCRIPT_COVERAGE[family] ?? null
      const reasons = []

      if (status.state === FONT_STATES.MISSING) reasons.push("missing-font")
      else if (status.state === FONT_STATES.FAILED) reasons.push("font-load-failed")
      else if (status.state === FONT_STATES.LOADING) reasons.push("font-loading")
      else if (status.state === FONT_STATES.SYSTEM_UNVERIFIED) reasons.push("fallback-uncertain")

      if (coverage) {
        if (scripts.hasJapaneseOrCjk && !coverage.cjk) reasons.push("unavailable-cjk-glyph")
        if (scripts.hasEmoji && !coverage.emoji) reasons.push("unavailable-emoji-glyph")
      } else if (scripts.hasVietnamese || scripts.hasJapaneseOrCjk || scripts.hasEmoji) {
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
  const sourceFamily = String(fromFont ?? "").trim()
  const targetFamily = String(toFont ?? "").trim()
  if (!sourceFamily || !targetFamily) {
    return { ok: false, code: "BAD_ARGS", error: "Both fromFont and toFont are required." }
  }
  const available = new Set(catalogueFonts)
  if (!available.has(targetFamily)) {
    return { ok: false, code: "FONT_NOT_IN_CATALOGUE", error: `Font "${targetFamily}" is not in the local catalogue.` }
  }
  const targetStatus = statusFn(targetFamily)
  const impacted = []
  let overflowBefore = 0
  let overflowAfter = 0
  let lockedSkipped = 0

  for (let pIdx = 0; pIdx < (pages ?? []).length; pIdx++) {
    const page = pages[pIdx]
    const textLayer = pageLayers(page).find((l) => l.kind === "text")
    const locked = !textLayer || layerLocked(textLayer)
    for (let bi = 0; bi < (page.boxes ?? []).length; bi++) {
      const box = page.boxes[bi]
      if (box.font !== sourceFamily) continue
      if (locked) { lockedSkipped++; continue }
      let beforeOv = false
      let afterOv = false
      try { beforeOv = Boolean(overflowFn(page, box)) } catch { beforeOv = false }
      try { afterOv = Boolean(overflowFn(page, { ...box, font: targetFamily })) } catch { afterOv = false }
      if (beforeOv) overflowBefore++
      if (afterOv) overflowAfter++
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
export function applyFontSubstitution(pages = [], { fromFont, toFont, checkpoint = null } = {}) {
  const sourceFamily = String(fromFont ?? "").trim()
  const targetFamily = String(toFont ?? "").trim()
  if (!sourceFamily || !targetFamily || sourceFamily === targetFamily) {
    return { ok: false, applied: 0, lockedSkipped: 0 }
  }
  const targets = []
  let lockedSkipped = 0
  for (const page of pages ?? []) {
    const textLayer = pageLayers(page).find((l) => l.kind === "text")
    const locked = !textLayer || layerLocked(textLayer)
    for (const box of page.boxes ?? []) {
      if (box.font !== sourceFamily) continue
      if (locked) { lockedSkipped++; continue }
      targets.push(box)
    }
  }
  if (!targets.length) return { ok: true, applied: 0, lockedSkipped }
  checkpoint?.()
  for (const box of targets) box.font = targetFamily
  return { ok: true, applied: targets.length, lockedSkipped }
}
