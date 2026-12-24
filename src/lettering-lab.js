// N01 + H-T10: Lettering A/B Lab.
// Generates 2-4 bounded real style variants for selected dialogue boxes without mutating text
// or live pages. Computes measurable fit/overflow/legibility proxies separately from a clearly
// labeled heuristic aesthetic suggestion score. Applies user-selected subset in one Undo checkpoint.

import { clamp, textOverflows } from "./canvas.js"
import { normalizeFontName } from "./fonts.js"
import { layerLocked, pageLayers } from "./layers.js"

export const MAX_LAB_VARIANTS = 4
export const MAX_LAB_BOXES = 24

function textLayerLocked(page) {
  const layers = pageLayers(page).filter((l) => l.kind === "text")
  return !layers.length || layers.some((l) => layerLocked(l))
}

const safeStroke = (box) => Math.max(0, Number(box.strokeWidth) || 0)

const VARIANT_RECIPES = Object.freeze([
  Object.freeze({
    id: "balanced-clean",
    label: "Balanced Clean",
    transform: (box) => ({
      size: clamp(Math.round((box.size || 24)), 12, 72),
      lineHeight: 1.18,
      bold: false,
      align: "center",
      bubbleFit: true,
      strokeWidth: Math.min(2, safeStroke(box)),
    }),
  }),
  Object.freeze({
    id: "compact-fit",
    label: "Compact Fit",
    transform: (box) => ({
      size: clamp(Math.round((box.size || 24) * 0.88), 12, 64),
      lineHeight: 1.08,
      bold: Boolean(box.bold),
      align: "center",
      bubbleFit: true,
      strokeWidth: Math.min(1, safeStroke(box)),
    }),
  }),
  Object.freeze({
    id: "bold-emphasis",
    label: "Bold Emphasis",
    transform: (box) => ({
      size: clamp(Math.round((box.size || 24) * 1.08), 14, 80),
      lineHeight: 1.1,
      bold: true,
      align: "center",
      bubbleFit: true,
      strokeWidth: Math.max(2, Math.min(4, safeStroke(box) || 2)),
    }),
  }),
  Object.freeze({
    id: "airy-narration",
    label: "Airy Narration",
    transform: (box) => ({
      size: clamp(Math.round((box.size || 24) * 0.94), 12, 68),
      lineHeight: 1.32,
      bold: false,
      align: box.vertical ? "center" : "left",
      bubbleFit: false,
      strokeWidth: 0,
    }),
  }),
])

function measureVariantBox(page, candidate, overflowFn) {
  let overflows = false
  try { overflows = Boolean(overflowFn(page, candidate)) } catch { overflows = false }
  const imgW = page?.image?.naturalWidth || 800
  const imgH = page?.image?.naturalHeight || 1200
  const boxArea = Math.max(1, imgW * (candidate.w || 0.2) * imgH * (candidate.h || 0.1))
  const chars = Array.from(String(candidate.text ?? "").trim()).length
  const charArea = (candidate.size || 24) ** 2 * Math.max(1, chars)
  const density = Math.round((charArea / boxArea) * 1000) / 1000
  // Legibility proxy: ratio of font size to page width (higher is easier to read on mobile).
  const legibilityProxy = Math.round(((candidate.size || 24) / Math.max(1, imgW)) * 10000) / 10000
  // Heuristic suggestion score clearly separated from objective measurements.
  let heuristicScore = 100
  if (overflows) heuristicScore -= 45
  if (density < 0.08) heuristicScore -= 18
  if (density > 0.72) heuristicScore -= 20
  if (candidate.size < 14) heuristicScore -= 15
  if (candidate.lineHeight < 1.0 || candidate.lineHeight > 1.55) heuristicScore -= 10
  return {
    overflows,
    density,
    legibilityProxy,
    heuristicSuggestionScore: Math.max(0, Math.min(100, Math.round(heuristicScore))),
  }
}

/**
 * Generates up to 4 lettering style variants for selected boxes on a page.
 * Pure read/plan operation: never mutates the live page or dialogue text.
 */
export function generateLetteringVariants(page, boxIds, {
  projectId = null,
  revision = 0,
  maxVariants = MAX_LAB_VARIANTS,
  constraints = {},
  overflowFn = textOverflows,
} = {}) {
  if (!page) return { ok: false, code: "PAGE_MISSING", variants: [] }
  const locked = textLayerLocked(page)
  const wanted = [...new Set((boxIds ?? []).map(String))].slice(0, MAX_LAB_BOXES)
  const boxes = wanted.map((id) => (page.boxes ?? []).find((b) => b.id === id)).filter(Boolean)
  if (!boxes.length) return { ok: false, code: "NO_BOXES", variants: [] }

  const count = clamp(Math.trunc(maxVariants) || MAX_LAB_VARIANTS, 2, MAX_LAB_VARIANTS)
  const recipes = VARIANT_RECIPES.slice(0, count)
  const minSize = Number.isFinite(constraints.minSize) ? clamp(constraints.minSize, 8, 200) : 12
  const maxSize = Number.isFinite(constraints.maxSize) ? clamp(constraints.maxSize, minSize, 400) : 120
  const allowedFont = normalizeFontName(constraints.font)

  const variants = recipes.map((recipe) => {
    const patches = []
    let overflowCount = 0
    let totalDensity = 0
    let totalLegibility = 0
    let totalHeuristic = 0

    for (const box of boxes) {
      const rawPatch = recipe.transform(box)
      const patch = {
        ...rawPatch,
        size: clamp(rawPatch.size, minSize, maxSize),
        ...(allowedFont ? { font: allowedFont } : {}),
      }
      // Dialogue text is strictly invariant in Lettering Lab.
      const candidate = { ...box, ...patch, text: box.text }
      const measured = measureVariantBox(page, candidate, overflowFn)
      if (measured.overflows) overflowCount++
      totalDensity += measured.density
      totalLegibility += measured.legibilityProxy
      totalHeuristic += measured.heuristicSuggestionScore
      patches.push({ boxId: box.id, patch, measured })
    }

    const n = boxes.length
    return {
      variantId: recipe.id,
      label: recipe.label,
      measured: {
        boxCount: n,
        overflowCount,
        meanDensity: Math.round((totalDensity / n) * 1000) / 1000,
        meanLegibilityProxy: Math.round((totalLegibility / n) * 10000) / 10000,
      },
      heuristicNote: "suggestion-only",
      heuristicScore: Math.round(totalHeuristic / n),
      patches,
    }
  })

  return {
    ok: true,
    proposalId: `lab-${crypto.randomUUID()}`,
    projectId,
    pageId: page.id,
    revision,
    locked,
    boxIds: boxes.map((b) => b.id),
    variants,
  }
}

/**
 * Applies a chosen variant (or box subset of a variant) in ONE Undo checkpoint.
 * Refuses locked text layers and stale revisions; never alters dialogue text.
 */
export function applyLetteringVariant(page, labProposal, variantId, {
  boxIds = null,
  currentRevision = null,
  checkpoint = null,
} = {}) {
  if (!page || !labProposal || labProposal.pageId !== page.id) {
    return { ok: false, code: "PAGE_MISMATCH", applied: 0 }
  }
  if (currentRevision !== null && labProposal.revision !== currentRevision) {
    return { ok: false, code: "STALE_REVISION", applied: 0 }
  }
  if (textLayerLocked(page)) {
    return { ok: false, code: "LAYER_LOCKED", applied: 0 }
  }
  const variant = (labProposal.variants ?? []).find((v) => v.variantId === variantId)
  if (!variant) return { ok: false, code: "VARIANT_NOT_FOUND", applied: 0 }
  const allowedIds = boxIds ? new Set(boxIds) : null
  const writes = []
  for (const item of variant.patches) {
    if (allowedIds && !allowedIds.has(item.boxId)) continue
    const box = (page.boxes ?? []).find((b) => b.id === item.boxId)
    if (!box) continue
    writes.push({ box, patch: item.patch })
  }
  if (!writes.length) return { ok: true, code: null, applied: 0 }
  checkpoint?.()
  for (const { box, patch } of writes) {
    const { text: _ignoredText, ...styleOnly } = patch
    Object.assign(box, styleOnly)
  }
  return { ok: true, code: null, applied: writes.length }
}
