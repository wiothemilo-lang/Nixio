// N07: Adaptive "Cleanliness Spectrum" overlay.
// Visualizes measured seam, residue, and screentone disruptions from P02 (qa_pixel_metrics) and
// P03 (image_diff) as a transient proof overlay. Never auto-applies cleanup, respects incomplete
// cleanup semantics, tags high-screentone regions as possible false positives, and is NEVER exported.

import { cleanupRectangle } from "./cleanup.js"
import { computeImageDiffAsync, computeQaPixelMetricsAsync } from "./image-processing.js"
import { QA_METRICS_MAX_ROIS } from "./qa-metrics.js"

export const CLEANLINESS_OVERLAY_DEFAULTS = Object.freeze({
  borderDeltaThreshold: 28,
  interiorStdDevThreshold: 55,
  residueStdDevThreshold: 18,
  diffThreshold: 6,
  heatmapMaxDim: 256,
})

export async function buildCleanlinessSpectrum({
  page,
  cleanedRgba = null,
  originalRgba = null,
  width = 0,
  height = 0,
  sourceRevision = 0,
  thresholds = {},
  nativeDeps = {},
} = {}) {
  const cfg = { ...CLEANLINESS_OVERLAY_DEFAULTS, ...thresholds }
  if (!page) {
    return {
      ok: false,
      exportable: false,
      incompleteCleanup: true,
      code: "PAGE_MISSING",
      regions: [],
      heatmap: null,
    }
  }
  const allCleanupBoxes = (page.boxes ?? []).filter((b) => b.cleanup)
  const cleanupBoxes = allCleanupBoxes.slice(0, QA_METRICS_MAX_ROIS)
  const truncatedCleanupCount = Math.max(0, allCleanupBoxes.length - cleanupBoxes.length)
  if (!cleanedRgba || !width || !height) {
    return {
      ok: true,
      exportable: false,
      pageId: page.id,
      sourceRevision,
      incompleteCleanup: allCleanupBoxes.length > 0,
      truncatedCleanupCount,
      status: allCleanupBoxes.length ? "unknown-no-cleaned-data" : "no-cleanup-regions",
      regions: cleanupBoxes.map((b) => ({
        boxId: b.id,
        rect: cleanupRectangle(b),
        label: "unknown",
        confidence: 0,
        incomplete: true,
      })),
      heatmap: null,
    }
  }

  const rois = cleanupBoxes.map((box) => {
    const rect = cleanupRectangle(box)
    return { id: box.id, x: rect.x, y: rect.y, w: rect.w, h: rect.h, space: "normalized" }
  })

  const qa = rois.length
    ? await computeQaPixelMetricsAsync(cleanedRgba, width, height, rois, {
        seamDeltaThreshold: cfg.borderDeltaThreshold,
        seamStdDevThreshold: cfg.interiorStdDevThreshold,
        residueStdDevThreshold: cfg.residueStdDevThreshold,
      }, nativeDeps)
    : { metrics: [], aggregate: { incompleteRois: 0 }, backend: "none" }

  let diff = null
  if (originalRgba && originalRgba.byteLength === cleanedRgba.byteLength) {
    diff = await computeImageDiffAsync(originalRgba, cleanedRgba, width, height, {
      threshold: cfg.diffThreshold,
      includeHeatmap: true,
      heatmapMaxDim: cfg.heatmapMaxDim,
    }, nativeDeps)
  }

  const regions = qa.metrics.map((m, idx) => {
    const rect = cleanupRectangle(cleanupBoxes[idx])
    const screentoneFalsePositiveRisk = m.screentoneScore > 0.35
    let label = "clean"
    if (m.incomplete) label = "unknown"
    else if ((m.seamFlag || m.residueFlag) && screentoneFalsePositiveRisk) label = "possible-false-positive"
    else if (m.seamFlag && m.residueFlag) label = "seam-and-residue"
    else if (m.seamFlag) label = "seam"
    else if (m.residueFlag) label = "residue"

    return {
      boxId: m.id,
      rect,
      label,
      borderDelta: m.borderDelta,
      interiorStdDev: m.interiorStdDev,
      edgeResidual: m.edgeResidual,
      screentoneScore: m.screentoneScore,
      confidence: m.confidence,
      incomplete: m.incomplete,
      falsePositiveRisk: screentoneFalsePositiveRisk,
    }
  })

  return {
    ok: true,
    // Hard contract: cleanliness overlay is strictly a transient preview, never written to exports.
    exportable: false,
    pageId: page.id,
    sourceRevision,
    incompleteCleanup: truncatedCleanupCount > 0 || (qa.aggregate?.incompleteRois ?? 0) > 0,
    truncatedCleanupCount,
    qaBackend: qa.backend,
    diffBackend: diff?.backend ?? null,
    changedRatio: diff?.ok ? diff.changedRatio : null,
    regions,
    topTiles: diff?.ok ? diff.topTiles : [],
    heatmap: diff?.ok ? diff.heatmap : null,
  }
}

export function isCleanlinessOverlayStale(overlay, currentPageId, currentRevision) {
  if (!overlay) return true
  return overlay.pageId !== currentPageId || overlay.sourceRevision !== currentRevision
}
