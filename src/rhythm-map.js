// N02 + H-T11: Visual rhythm map for webtoon & multi-page pacing.
// Computes whitespace/gutter bands, dialogue density, and export profile slice overlays using
// local pixel histograms (region_analysis) + box geometry + user-managed beat markers.
// Explicitly distinguishes objective measurements from uncertainty; never claims emotion inference
// or auto-crops narrative artwork.

import { planExportSlices, resolveExportProfile } from "./export-presets.js"

export const MAX_BEAT_MARKERS = 200
const DEFAULT_BANDS = 16

function round3(value) {
  return Math.round(value * 1000) / 1000
}

/**
 * Analyzes vertical visual rhythm across pages.
 * Optionally consumes precomputed `regionAnalysisByPageId` from P06 native/Worker `region_analysis`.
 */
export function analyzeVisualRhythm(pages = [], {
  pageIndices = null,
  profileId = "webtoon-canvas",
  regionAnalysisByPageId = null,
  markers = [],
} = {}) {
  const list = Array.isArray(pages) ? pages : []
  const selected = Array.isArray(pageIndices) && pageIndices.length
    ? pageIndices.map((idx) => ({ page: list[idx - 1], pageIndex: idx })).filter((x) => x.page)
    : list.map((page, i) => ({ page, pageIndex: i + 1 }))

  const profile = resolveExportProfile(profileId)
  const pageReports = []
  let sliceOrder = 1

  for (const { page, pageIndex } of selected) {
    const width = page?.image?.naturalWidth || 0
    const height = page?.image?.naturalHeight || 0
    const boxes = Array.isArray(page?.boxes) ? page.boxes : []
    const pixelAnalysis = regionAnalysisByPageId?.get?.(page.id) ?? regionAnalysisByPageId?.[page.id] ?? null

    const bandCount = pixelAnalysis?.bands?.length || DEFAULT_BANDS
    const bands = []
    let gutterBandCount = 0
    let denseTextBands = 0

    for (let b = 0; b < bandCount; b++) {
      const y0 = b / bandCount
      const y1 = (b + 1) / bandCount
      const overlappingBoxes = boxes.filter((box) => {
        const by0 = Number(box.y) || 0
        const by1 = by0 + Math.max(0, Number(box.h) || 0)
        return by1 > y0 && by0 < y1
      })
      const charCount = overlappingBoxes.reduce((sum, box) => sum + Array.from(String(box.text ?? "").trim()).length, 0)
      const pxBand = pixelAnalysis?.bands?.[b] ?? null
      const isGutter = pxBand ? Boolean(pxBand.isGutter) && overlappingBoxes.length === 0 : null
      if (isGutter === true) gutterBandCount++
      if (charCount >= 45 || overlappingBoxes.length >= 3) denseTextBands++

      bands.push({
        index: b,
        yStart: round3(y0),
        yEnd: round3(y1),
        boxCount: overlappingBoxes.length,
        charCount,
        whiteRatio: pxBand ? pxBand.whiteRatio : null,
        inkRatio: pxBand ? pxBand.inkRatio : null,
        isGutter,
      })
    }

    // Export profile slice overlay positions (normalized 0..1 on page height)
    let sliceCuts = []
    if (width > 0 && height > 0) {
      const plan = planExportSlices(profile, { width, height, order: sliceOrder, pageName: page.name })
      sliceOrder += plan.slices.length
      const srcH = Math.max(1, plan.sourceHeight)
      sliceCuts = plan.slices.map((s) => {
        const yStart = s.sourceY / srcH
        const yEnd = (s.sourceY + s.sourceHeight) / srcH
        return {
          order: s.order,
          yStart: round3(yStart),
          yEnd: round3(yEnd),
          crossesBox: boxes.some((b) => yEnd < 0.999 && b.y < yEnd && b.y + b.h > yEnd),
        }
      })
    }

    // Draft-only spacing proposals (never auto-cropped or mutated)
    const spacingProposals = []
    if (denseTextBands >= Math.ceil(bandCount * 0.5)) {
      spacingProposals.push({ kind: "suggest-breathing-gutter", draftOnly: true, reason: "high-consecutive-text-density" })
    }
    const crossingCuts = sliceCuts.filter((c) => c.crossesBox)
    if (crossingCuts.length) {
      spacingProposals.push({
        kind: "slice-crosses-dialogue",
        draftOnly: true,
        sliceOrders: crossingCuts.map((c) => c.order),
      })
    }

    const pageMarkers = (markers ?? [])
      .filter((m) => m.pageId === page.id)
      .sort((a, b) => a.y - b.y)

    pageReports.push({
      pageId: page.id,
      pageIndex,
      pageName: page.name ?? "",
      width,
      height,
      aspectRatio: width > 0 ? round3(height / width) : null,
      pixelSourceMeasured: Boolean(pixelAnalysis),
      uncertainty: pixelAnalysis ? "pixel-density-heuristic-not-narrative-emotion" : "box-geometry-only-no-pixel-scan",
      boxCount: boxes.length,
      gutterBandCount: pixelAnalysis ? gutterBandCount : null,
      denseTextBands,
      bands,
      sliceCuts,
      markers: pageMarkers,
      spacingProposals,
    })
  }

  return {
    profileId: profile.id,
    pageCount: pageReports.length,
    pages: pageReports,
    disclaimer: "Measured from local pixel bands and box layout; does not infer narrative emotion.",
  }
}

export function addBeatMarker(markers = [], { pageId, y, label = "", kind = "beat" }) {
  if (!pageId || !Number.isFinite(y) || y < 0 || y > 1) {
    throw new RangeError("Beat marker requires valid pageId and normalized y in [0, 1].")
  }
  const cleanKind = ["beat", "scene", "pause", "cliffhanger"].includes(kind) ? kind : "beat"
  const next = [...(markers ?? [])]
  if (next.length >= MAX_BEAT_MARKERS) throw new RangeError(`Beat marker limit (${MAX_BEAT_MARKERS}) reached.`)
  next.push({
    id: `beat-${crypto.randomUUID().slice(0, 8)}`,
    pageId: String(pageId),
    y: round3(y),
    label: String(label ?? "").trim().slice(0, 80),
    kind: cleanKind,
  })
  return next.sort((a, b) => a.pageId.localeCompare(b.pageId) || a.y - b.y)
}

export function reorderBeatMarkersForPages(markers = [], orderedPageIds = []) {
  const rank = new Map((orderedPageIds ?? []).map((id, i) => [id, i]))
  return [...(markers ?? [])]
    .filter((m) => rank.has(m.pageId))
    .sort((a, b) => rank.get(a.pageId) - rank.get(b.pageId) || a.y - b.y)
}
