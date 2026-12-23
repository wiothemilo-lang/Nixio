// N06: Reader-mode proof simulation.
// Read-only sequential playback following dialogue reading order (RTL / LTR / vertical) with
// configurable mobile crop/zoom, safe-area & overflow warnings, and manual or local character-length
// pacing estimates (explicitly labeled as estimates, never real reader analytics). Never mutates artwork.

import { textOverflows } from "./canvas.js"
import { orderBubbleRectangles } from "./bubble.js"

const SAFE_MARGIN = 0.04

export function estimateReadingDelayMs(text, { mode = "manual", manualDelayMs = 1800, charsPerSecond = 14 } = {}) {
  if (mode === "manual") return Math.max(400, Math.min(10000, Math.round(Number(manualDelayMs) || 1800)))
  const chars = Array.from(String(text ?? "").trim()).length
  const ms = Math.round((chars / Math.max(4, Number(charsPerSecond) || 14)) * 1000) + 650
  return Math.max(800, Math.min(8000, ms))
}

/**
 * Builds an immutable read-only sequence of reader proof steps for a page.
 */
export function buildReaderProofSequence(page, {
  direction = "rtl",
  viewportWidth = 390,
  zoom = 1,
  delayMode = "estimate",
  manualDelayMs = 1800,
  reducedMotion = false,
  overflowFn = textOverflows,
} = {}) {
  if (!page) return { pageId: null, direction, steps: [], empty: true, paceSource: "local-estimate-only" }
  const boxes = Array.isArray(page.boxes) ? page.boxes : []
  if (!boxes.length) {
    return { pageId: page.id, direction, steps: [], empty: true, paceSource: "local-estimate-only" }
  }

  const ordered = orderBubbleRectangles([...boxes], direction)
  const seenCoords = new Set()
  const steps = ordered.map((box, orderIndex) => {
    const coordKey = `${Math.round(box.x * 100)}:${Math.round(box.y * 100)}`
    const duplicatePosition = seenCoords.has(coordKey)
    seenCoords.add(coordKey)

    let overflows = false
    let overflowUnmeasured = false
    try { overflows = Boolean(overflowFn(page, box)) } catch { overflowUnmeasured = true }
    const outsideSafeArea = box.x < SAFE_MARGIN || box.y < SAFE_MARGIN ||
      box.x + box.w > 1 - SAFE_MARGIN || box.y + box.h > 1 - SAFE_MARGIN

    // Compute normalized focus viewport window centered on the bubble for mobile crop preview.
    const safeZoom = Math.max(0.5, Math.min(3, Number(zoom) || 1))
    const viewW = Math.min(1, 1 / safeZoom)
    const viewH = Math.min(1, (viewportWidth <= 480 ? 0.55 : 0.75) / safeZoom)
    const cx = box.x + box.w / 2
    const cy = box.y + box.h / 2
    const cropX = Math.max(0, Math.min(1 - viewW, cx - viewW / 2))
    const cropY = Math.max(0, Math.min(1 - viewH, cy - viewH / 2))

    return {
      stepIndex: orderIndex,
      orderNumber: orderIndex + 1,
      boxId: box.id,
      text: String(box.text ?? ""),
      vertical: Boolean(box.vertical),
      delayMs: estimateReadingDelayMs(box.text, { mode: delayMode, manualDelayMs }),
      transitionMs: reducedMotion ? 0 : 180,
      crop: {
        x: Math.round(cropX * 1000) / 1000,
        y: Math.round(cropY * 1000) / 1000,
        w: Math.round(viewW * 1000) / 1000,
        h: Math.round(viewH * 1000) / 1000,
      },
      warnings: [
        ...(overflows ? ["overflow"] : []),
        ...(overflowUnmeasured ? ["overflow-unmeasured"] : []),
        ...(outsideSafeArea ? ["safe-area"] : []),
        ...(duplicatePosition ? ["duplicate-order-position"] : []),
      ],
    }
  })

  return {
    pageId: page.id,
    pageName: page.name ?? "",
    direction,
    viewportWidth,
    zoom,
    reducedMotion: Boolean(reducedMotion),
    empty: false,
    paceSource: delayMode === "manual" ? "manual-delay" : "local-estimate-only",
    totalDurationEstimateMs: steps.reduce((sum, s) => sum + s.delayMs, 0),
    steps,
  }
}

/**
 * Pure playback state machine for reader-mode proof simulation.
 */
export function createReaderProofController(sequence) {
  let cursor = 0
  let playing = false
  const total = sequence?.steps?.length ?? 0

  return {
    state() {
      return {
        playing,
        cursor,
        total,
        current: total ? sequence.steps[cursor] : null,
        next: cursor + 1 < total ? sequence.steps[cursor + 1] : null,
      }
    },
    play() {
      if (!total) return false
      playing = true
      return true
    },
    stop() {
      playing = false
    },
    next() {
      if (!total) return null
      if (cursor + 1 < total) cursor++
      else playing = false
      return sequence.steps[cursor]
    },
    prev() {
      if (!total) return null
      cursor = Math.max(0, cursor - 1)
      return sequence.steps[cursor]
    },
    jump(index) {
      if (!total) return null
      cursor = Math.max(0, Math.min(total - 1, Math.trunc(index) || 0))
      return sequence.steps[cursor]
    },
  }
}
