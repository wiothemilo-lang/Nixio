import { textOverflows } from "./canvas.js"
import { cleanupRectangle } from "./cleanup.js"
import { fontStatus } from "./fonts.js"
import { boxTextStamp, qaFindingBox } from "./qa-review.js"
import { measureMaskBorderContrast } from "./agent-manga-tools.js"
import { paintRedraw, redrawLayout } from "./redraw.js"

export function targetFor(pages, finding) {
  const page = pages[finding.pageIndex - 1]
  const box = qaFindingBox(pages, finding)
  if (!page || (finding.pageId && finding.pageId !== page.id) || (finding.boxId && box?.id !== finding.boxId)) return null
  return { page, box }
}

export function inspectLayout(page, pageIndex, { overflow = textOverflows, font = fontStatus, sample } = {}) {
  const issues = []
  const boxes = page.boxes.slice(0, 300)
  const sizes = boxes.map(b => b.size).sort((a,b) => a-b)
  const median = sizes[Math.floor(sizes.length / 2)]
  function add(type, boxIndex, severity = "warning", detail = "") {
    const box = boxes[boxIndex]
    const stamp = boxTextStamp(JSON.stringify([box?.text, box?.x, box?.y, box?.w, box?.h, box?.size,
      box?.font, box?.strokeWidth, box?.shadowBlur, box?.lineHeight, box?.align, detail]))
    issues.push({ id: ["proof", page.id, box?.id || "-", type, stamp].join(":"), type,
      pageId: page.id, pageIndex, boxIndex, boxId: box?.id, boxStamp: stamp, severity, detail })
  }
  if (page.unplaced.length) add("unplaced", -1, "warning", String(page.unplaced.length))
  if (boxes.length < page.boxes.length) add("truncated", -1)
  for (const [i, b] of boxes.entries()) {
    if (issues.length >= 300) { add("truncated", -1); break }
    if (overflow(page, b)) add("overflow", i)
    if (font(b.font).fallback) add("font", i, "warning", b.font)
    if (b.ocrConfidence < 70) add("confidence", i, "info", String(Math.round(b.ocrConfidence)))
    if (b.size > median * 1.8 || b.size < median * .55 || b.lineHeight < 1 || b.lineHeight > 1.8 ||
        b.strokeWidth > b.size * .16 || b.shadowBlur > b.size * .5 || /\n\s*\n/.test(b.text) ||
        (b.bubbleFit && b.align !== "center")) add("typeCheck", i, "info")
    for (let j = 0; j < i; j++) {
      const a = boxes[j]
      const w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
      const h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
      if (w > 0 && h > 0 && w*h > Math.min(a.w*a.h, b.w*b.h) * .08) {
        add("collision", i, "warning", "#" + (j + 1))
        break
      }
    }
    if (b.cleanup && sample) {
      const metric = measureMaskBorderContrast(sample, cleanupRectangle(b))
      if (metric && (metric.borderDelta >= 28 || metric.interiorStdDev >= 55)) {
        add("seam", i, "info", "Δ " + metric.borderDelta + " · σ " + metric.interiorStdDev)
      }
    }
  }
  return issues
}

// Rasterize cleanup at proof resolution, retaining only one downsampled page at a time.
export async function proofImage(canvas, page) {
  const scale = Math.min(1, 768 / Math.max(page.image.naturalWidth, page.image.naturalHeight))
  canvas.width = Math.round(page.image.naturalWidth * scale) || 1
  canvas.height = Math.round(page.image.naturalHeight * scale) || 1
  const ctx = canvas.getContext("2d", { willReadFrequently: true })
  ctx.setTransform(scale, 0, 0, scale, 0, 0)
  ctx.drawImage(page.image, 0, 0)
  const layout = redrawLayout(page)
  await layout.pending
  paintRedraw(canvas, layout.patches)
  ctx.resetTransform()
  return canvas
}
