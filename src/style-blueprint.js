// N08 + H-T14: Style-transfer blueprint from approved page (non-generative).
// Extracts outlier-robust (median/IQR) lettering style statistics from user-authored boxes into
// a versioned local recipe. Never copies artwork, dialogue text, font binaries, or secrets.

import { allFonts, FONT_STATES, fontStatus, normalizeFontName } from "./fonts.js"
import { layerLocked, pageLayers } from "./layers.js"
import { inspectPrivate, requireData, string } from "./production-data.js"

export const BLUEPRINT_SCHEMA_VERSION = 1
const HEX_COLOR_RE = /^#[\da-f]{6}$/i
const VALID_ALIGNS = new Set(["left", "center", "right"])

function textLayerLocked(page) {
  const layers = pageLayers(page).filter((l) => l.kind === "text")
  return !layers.length || layers.some((l) => layerLocked(l))
}

function median(values) {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

function mode(values) {
  const counts = new Map()
  let best = null
  let bestCount = 0
  for (const val of values) {
    const c = (counts.get(val) ?? 0) + 1
    counts.set(val, c)
    if (c > bestCount) { bestCount = c; best = val }
  }
  return best
}

function robustMedian(values) {
  if (values.length < 4) return median(values)
  const sorted = [...values].sort((a, b) => a - b)
  const q1 = sorted[Math.floor(sorted.length * 0.25)]
  const q3 = sorted[Math.floor(sorted.length * 0.75)]
  const iqr = q3 - q1
  const low = q1 - 1.5 * iqr
  const high = q3 + 1.5 * iqr
  const inliers = sorted.filter((v) => v >= low && v <= high)
  return median(inliers.length ? inliers : sorted)
}

/**
 * Derives a style-only blueprint from approved boxes on a reference page.
 * Contains zero dialogue text, artwork, or font binaries.
 */
export function extractStyleBlueprint(page, boxIds = null, { name = "Style Blueprint" } = {}) {
  if (!page || !Array.isArray(page.boxes) || !page.boxes.length) {
    return { ok: false, code: "NO_CANDIDATES", error: "Reference page has no boxes." }
  }
  const idSet = Array.isArray(boxIds) && boxIds.length ? new Set(boxIds) : null
  const boxes = idSet ? page.boxes.filter((b) => idSet.has(b.id)) : page.boxes
  if (!boxes.length) {
    return { ok: false, code: "NO_CANDIDATES", error: "No matching boxes on reference page." }
  }

  const refWidth = Math.max(1, page.image?.naturalWidth || 800)
  const sizeRatios = boxes.map((b) => (Number(b.size) || 24) / refWidth)
  const lineHeights = boxes.map((b) => Number(b.lineHeight) || 1.15)
  const strokeRatios = boxes.map((b) => (Number(b.strokeWidth) || 0) / Math.max(1, Number(b.size) || 24))
  const fonts = boxes.map((b) => String(b.font || "Arial"))
  const aligns = boxes.map((b) => String(b.align || "center"))
  const colors = boxes.map((b) => String(b.color || "#171717"))
  const strokeColors = boxes.map((b) => String(b.strokeColor || "#ffffff"))
  const bubbleFits = boxes.map((b) => Boolean(b.bubbleFit))

  const blueprint = {
    schema: "nixio.style-blueprint",
    version: BLUEPRINT_SCHEMA_VERSION,
    id: `bp-${crypto.randomUUID().slice(0, 8)}`,
    name: string(String(name || "Style Blueprint").trim(), 80),
    sampleCount: boxes.length,
    referenceWidth: refWidth,
    stats: {
      font: mode(fonts) || "Arial",
      sizeToWidthRatio: Math.round(robustMedian(sizeRatios) * 100000) / 100000,
      lineHeight: Math.round(robustMedian(lineHeights) * 100) / 100,
      strokeToSizeRatio: Math.round(robustMedian(strokeRatios) * 1000) / 1000,
      align: mode(aligns) || "center",
      color: mode(colors) || "#171717",
      strokeColor: mode(strokeColors) || "#ffffff",
      bubbleFit: mode(bubbleFits) === true,
    },
  }
  inspectPrivate(blueprint)
  return { ok: true, blueprint }
}

export function serializeStyleBlueprint(blueprint) {
  requireData(blueprint?.schema === "nixio.style-blueprint" && blueprint?.version === BLUEPRINT_SCHEMA_VERSION)
  inspectPrivate(blueprint)
  return JSON.stringify(blueprint, null, 2)
}

export function parseStyleBlueprint(text) {
  const parsed = JSON.parse(String(text ?? ""))
  const stats = parsed?.stats
  const cleanFont = normalizeFontName(stats?.font)
  requireData(
    parsed?.schema === "nixio.style-blueprint" &&
    parsed?.version === BLUEPRINT_SCHEMA_VERSION &&
    stats &&
    typeof stats === "object" &&
    Boolean(cleanFont) &&
    Number.isFinite(stats.sizeToWidthRatio) &&
    stats.sizeToWidthRatio > 0 &&
    stats.sizeToWidthRatio < 0.5 &&
    Number.isFinite(stats.lineHeight) &&
    stats.lineHeight >= 0.8 &&
    stats.lineHeight <= 2.2 &&
    Number.isFinite(stats.strokeToSizeRatio) &&
    stats.strokeToSizeRatio >= 0 &&
    stats.strokeToSizeRatio <= 1 &&
    VALID_ALIGNS.has(stats.align) &&
    typeof stats.color === "string" &&
    HEX_COLOR_RE.test(stats.color) &&
    typeof stats.strokeColor === "string" &&
    HEX_COLOR_RE.test(stats.strokeColor) &&
    typeof stats.bubbleFit === "boolean",
  )
  parsed.stats = { ...stats, font: cleanFont }
  inspectPrivate(parsed)
  return parsed
}

/**
 * Plans style-only changes on target pages scaled proportionally to each target page's width.
 * Never mutates target pages; surfaces missing font warnings and locked layers.
 */
export function planBlueprintApplication(blueprint, targetPages = [], {
  projectId = null,
  revision = 0,
  catalogueFonts = allFonts(),
  statusFn = fontStatus,
} = {}) {
  if (!blueprint?.stats) return { ok: false, code: "INVALID_BLUEPRINT", changes: [] }
  const available = new Set(catalogueFonts)
  const runtimeStatus = statusFn(blueprint.stats.font)
  const fontAvailable = available.has(blueprint.stats.font) &&
    runtimeStatus.state !== FONT_STATES.MISSING &&
    runtimeStatus.state !== FONT_STATES.FAILED
  const changes = []
  let lockedSkipped = 0

  for (let pIdx = 0; pIdx < (targetPages ?? []).length; pIdx++) {
    const page = targetPages[pIdx]
    if (!page) continue
    if (textLayerLocked(page)) {
      lockedSkipped += (page.boxes ?? []).length
      continue
    }
    const targetWidth = Math.max(1, page.image?.naturalWidth || 800)
    const scaledSize = Math.max(10, Math.min(200, Math.round(blueprint.stats.sizeToWidthRatio * targetWidth)))
    const scaledStroke = Math.max(0, Math.min(24, Math.round(blueprint.stats.strokeToSizeRatio * scaledSize)))

    for (const box of page.boxes ?? []) {
      const patch = {
        ...(fontAvailable ? { font: blueprint.stats.font } : {}),
        size: scaledSize,
        lineHeight: blueprint.stats.lineHeight,
        align: blueprint.stats.align,
        color: blueprint.stats.color,
        strokeWidth: scaledStroke,
        strokeColor: blueprint.stats.strokeColor,
        bubbleFit: blueprint.stats.bubbleFit,
      }
      const deltas = []
      for (const [field, after] of Object.entries(patch)) {
        if (box[field] !== after) deltas.push({ field, before: box[field], after })
      }
      if (!deltas.length) continue
      changes.push({
        pageId: page.id,
        pageIndex: pIdx + 1,
        boxId: box.id,
        patch,
        deltas,
      })
    }
  }

  return {
    ok: true,
    proposalId: `bp-plan-${crypto.randomUUID()}`,
    projectId,
    revision,
    blueprintId: blueprint.id,
    fontAvailable,
    fontWarning: fontAvailable ? null : `Blueprint font "${blueprint.stats.font}" is unavailable locally; font field omitted.`,
    lockedSkipped,
    affectedBoxes: changes.length,
    changes,
  }
}

export function applyBlueprintPlan(targetPages = [], plan, {
  currentProjectId = undefined,
  currentRevision = undefined,
  checkpoint = null,
} = {}) {
  if (!plan?.ok || !Array.isArray(plan.changes)) return { ok: false, code: "INVALID_PLAN", applied: 0 }
  if (currentProjectId !== undefined && plan.projectId !== null && plan.projectId !== currentProjectId) {
    return { ok: false, code: "PROJECT_MISMATCH", applied: 0 }
  }
  if (currentRevision !== undefined && plan.revision !== currentRevision) {
    return { ok: false, code: "STALE_REVISION", applied: 0 }
  }
  const pageById = new Map((targetPages ?? []).map((p) => [p.id, p]))
  const writes = []
  for (const item of plan.changes) {
    const page = pageById.get(item.pageId)
    if (!page) continue
    if (textLayerLocked(page)) continue
    const box = (page.boxes ?? []).find((b) => b.id === item.boxId)
    if (!box) continue
    writes.push({ box, patch: item.patch })
  }
  if (!writes.length) return { ok: true, code: null, applied: 0 }
  checkpoint?.()
  for (const { box, patch } of writes) {
    const { text: _neverTouchText, ...styleOnly } = patch
    Object.assign(box, styleOnly)
  }
  return { ok: true, code: null, applied: writes.length }
}
