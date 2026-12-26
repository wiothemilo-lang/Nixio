import { paintCleanupLayer, textOverflows } from "./canvas.js"
import { cleanupRectangle } from "./cleanup.js"
import { fontStatus } from "./fonts.js"
import { boxTextStamp, qaFindingBox } from "./qa-review.js"
import { measureMaskBorderContrast } from "./agent-manga-tools.js"
import { compositedLayers } from "./layers.js"
import { completeRedraw } from "./redraw.js"
import { firstPriorCollisions } from "./spatial-index.js"
import { computeQaPixelMetricsAsync } from "./image-processing.js"

export function targetFor(pages, finding) {
  const page = pages[finding.pageIndex - 1]
  const box = qaFindingBox(pages, finding)
  if (!page || (finding.pageId && finding.pageId !== page.id) || (finding.boxId && box?.id !== finding.boxId)) return null
  return { page, box }
}

export function inspectLayout(page, pageIndex, { overflow = textOverflows, font = fontStatus, sample, batchMetricsById = null } = {}) {
  const issues = []
  const boxes = page.boxes.slice(0, 300)
  const sizes = boxes.map(b => b.size).sort((a,b) => a-b)
  const median = sizes[Math.floor(sizes.length / 2)]
  function add(type, boxIndex, severity = "warning", detail = "", related = null) {
    const box = boxes[boxIndex]
    const region = box && (type === "seam" || type === "residue") ? cleanupRectangle(box) : null
    const mask = region && [region.x, region.y, region.w, region.h, box.cleanupMode ?? "auto",
      box.cleanupStrokes ?? [], box.cleanupExpand ?? 0, box.cleanupFeather ?? 0]
    const stamp = boxTextStamp(JSON.stringify([box?.text, box?.x, box?.y, box?.w, box?.h, box?.size,
      box?.font, box?.strokeWidth ?? 0, box?.shadowBlur ?? 0, box?.lineHeight ?? 1.15, box?.align, box?.rotation,
      !!box?.bold, !!box?.italic, !!box?.vertical, !!box?.uppercase, !!box?.bubbleFit, box?.fillShape ?? "rect",
      page.image?.naturalWidth, page.image?.naturalHeight, mask, detail, related]))
    issues.push({ id: ["proof", page.id, box?.id || "-", type, stamp].join(":"), type,
      pageId: page.id, pageIndex, boxIndex, boxId: box?.id, boxStamp: stamp, severity, detail })
  }
  if (page.unplaced.length) add("unplaced", -1, "warning", String(page.unplaced.length))
  if (boxes.length < page.boxes.length) add("truncated", -1)
  const priorCollisions = firstPriorCollisions(boxes, 0.08)
  for (const [i, b] of boxes.entries()) {
    if (issues.length >= 300) { add("truncated", -1); break }
    if (overflow(page, b)) add("overflow", i)
    else if (page.image && b.text.trim() && b.bubbleFit) {
      const area = page.image.naturalWidth * b.w * page.image.naturalHeight * b.h
      const ratio = b.size ** 2 * Array.from(b.text.trim()).length / area
      if (ratio < .07) add("balance", i, "info")
    }
    if (font(b.font).fallback) add("font", i, "warning", b.font)
    if (b.ocrConfidence < 70) add("confidence", i, "info", String(Math.round(b.ocrConfidence)))
    if (b.size > median * 1.8 || b.size < median * .55 || b.lineHeight < 1 || b.lineHeight > 1.8 ||
        b.strokeWidth > b.size * .16 || b.shadowBlur > b.size * .5 || /\n\s*\n/.test(b.text) ||
        (b.bubbleFit && b.align !== "center")) add("typeCheck", i, "info")
    if (priorCollisions.has(i)) {
      const j = priorCollisions.get(i)
      const a = boxes[j]
      add("collision", i, "warning", "#" + (j + 1), [a.id, a.x, a.y, a.w, a.h, a.rotation])
    }
    if (b.cleanup && (batchMetricsById || sample)) {
      const batch = batchMetricsById?.get?.(b.id) ?? null
      if (batch) {
        if (!batch.incomplete && batch.residueFlag) add("residue", i, "info")
        if (!batch.incomplete && batch.seamFlag) {
          add("seam", i, "info", "Δ " + batch.borderDelta + " · σ " + batch.interiorStdDev)
        }
      } else if (sample) {
        const rect = cleanupRectangle(b)
        const metric = measureMaskBorderContrast(sample, rect)
        if (metric && metric.interiorStdDev >= 18 && darkStrokes(sample, rect)) add("residue", i, "info")
        if (metric && (metric.borderDelta >= 28 || metric.interiorStdDev >= 55)) {
          add("seam", i, "info", "Δ " + metric.borderDelta + " · σ " + metric.interiorStdDev)
        }
      }
    }
  }
  return issues
}

// Batched single-read QA cleanup pixel metrics (P02): extracts the proof canvas pixels once and
// routes all cleanup ROIs to native C# `qa_pixel_metrics` / Worker / JS with identical thresholds.
export async function inspectCleanupMetricsBatch(sampleCanvas, page, options = {}) {
  if (!sampleCanvas?.width || !sampleCanvas?.height) {
    return { metrics: [], aggregate: { totalRois: 0, measuredRois: 0, incompleteRois: 0, maxBorderDelta: 0, maxInteriorStdDev: 0, flaggedRoiIds: [] }, backend: "none", incomplete: true }
  }
  const allCleanup = (page?.boxes ?? []).filter((b) => b.cleanup)
  const truncated = allCleanup.length > 256
  const boxes = allCleanup.slice(0, 256)
  if (!boxes.length) {
    return { metrics: [], aggregate: { totalRois: 0, measuredRois: 0, incompleteRois: 0, maxBorderDelta: 0, maxInteriorStdDev: 0, flaggedRoiIds: [] }, backend: "none", incomplete: false }
  }
  const rois = boxes.map((box, index) => {
    const rect = cleanupRectangle(box)
    return { id: box.id || `box-${index}`, x: rect.x, y: rect.y, w: rect.w, h: rect.h, space: "normalized" }
  })
  const { pixelCache = null, projectId = null, revision = 0, ...metricOptions } = options
  const cacheDescriptor = pixelCache
    ? {
        projectId: projectId ?? "",
        pageId: page.id,
        revision,
        kind: "proof",
        paramsHash: `${sampleCanvas.width}x${sampleCanvas.height}:${rois.map((r) => `${r.id}:${r.x.toFixed(3)},${r.y.toFixed(3)},${r.w.toFixed(3)},${r.h.toFixed(3)}`).join("|")}`,
      }
    : null
  const cached = cacheDescriptor ? pixelCache.get(cacheDescriptor) : null
  if (cached) return cached
  const imageData = sampleCanvas.getContext("2d").getImageData(0, 0, sampleCanvas.width, sampleCanvas.height)
  const report = await computeQaPixelMetricsAsync(imageData.data, sampleCanvas.width, sampleCanvas.height, rois, metricOptions)
  const result = { ...report, incomplete: truncated || report.aggregate.incompleteRois > 0 }
  if (cacheDescriptor) {
    pixelCache.set(cacheDescriptor, result, rois.length * 192)
  }
  return result
}

// Sample at most 48 x 48 points. Sparse dark runs on a bright background
// warrant a second look. Line art, halftones and deliberate ink can trigger it.
export function darkStrokes(canvas, rect) {
  const x = Math.max(0, Math.floor(rect.x * canvas.width))
  const y = Math.max(0, Math.floor(rect.y * canvas.height))
  const w = Math.min(canvas.width - x, Math.ceil(rect.w * canvas.width))
  const h = Math.min(canvas.height - y, Math.ceil(rect.h * canvas.height))
  if (w < 6 || h < 6) return false
  const { data } = canvas.getContext("2d").getImageData(x, y, w, h)
  let ink = 0
  let light = 0
  let total = 0
  for (let iy = 1; iy < h - 1; iy += Math.ceil(h / 48)) {
    for (let ix = 1; ix < w - 1; ix += Math.ceil(w / 48)) {
      const offset = (iy * w + ix) * 4
      const level = (data[offset] + data[offset + 1] + data[offset + 2]) / 3
      total++
      if (level < 90) ink++
      if (level > 210) light++
    }
  }
  return light / total > .7 && ink >= 3 && ink / total < .18
}

export function pruneProof(review, findings, complete = true) {
  // A truncated scan, or a page whose cleanup background could not be built (incompleteCleanup),
  // cannot prove an old finding is gone: the pixel-based checks never ran there, so their absence
  // says nothing and every decision stays. Only a complete scan with computable data retires
  // obsolete proof decisions; the lettering-change expiry and the truncation guard are unchanged.
  if (!complete || findings.some(f => f.type === "truncated" || f.type === "incompleteCleanup")) return review
  const current = new Set(findings.map(f => f.id))
  const entries = review.entries.filter(e => !e.id.startsWith("proof:") || current.has(e.id))
  return entries.length === review.entries.length ? review : { ...review, entries }
}

// Rasterize cleanup at proof resolution, retaining only one downsampled page at a time.
export async function proofImage(canvas, page) {
  const scale = Math.min(1, 768 / Math.max(page.image.naturalWidth, page.image.naturalHeight))
  canvas.width = Math.round(page.image.naturalWidth * scale) || 1
  canvas.height = Math.round(page.image.naturalHeight * scale) || 1
  const ctx = canvas.getContext("2d", { willReadFrequently: true })
  ctx.setTransform(scale, 0, 0, scale, 0, 0)
  ctx.drawImage(page.image, 0, 0)
  const cleanup = compositedLayers(page).find(({ layer }) => layer.kind === "cleanup")
  if (!cleanup?.opacity) return null
  paintCleanupLayer(canvas, await completeRedraw(page), cleanup.opacity)
  ctx.resetTransform()
  return canvas
}
