import { detectAllBubbles, detectBubbleRect, orderBubbleRectangles } from "./bubble.js"
import { runImageWorker } from "./image-worker-client.js"
import { loadPersonalPreferences, personalPreferenceDefaults } from "./personal-preferences.js"

const letteringCache = new WeakMap()

// Page images are immutable. Retain only their latest batch result, never the sampled pixels.
export function detectLetteringBubbles(image, direction, { preferences = loadPersonalPreferences(), detect = detectImageBubbles } = {}) {
  if (!image?.naturalWidth || !image.naturalHeight) return Promise.resolve([])
  const key = JSON.stringify([direction, preferences.processingEngine, preferences.bubbleTolerance, preferences.bubbleInset])
  const cached = letteringCache.get(image)
  if (cached?.key === key) return cached.result
  const result = detect(image, { direction }, { preferences }).catch(error => {
    if (letteringCache.get(image)?.result === result) letteringCache.delete(image)
    throw error
  })
  letteringCache.set(image, { key, result })
  return result
}

export async function detectImageBubbles(image, options = {}, {
  native = globalThis.khungThoaiDesktop?.native,
  worker = runImageWorker,
  doc = globalThis.document,
  preferences = loadPersonalPreferences(),
} = {}) {
  if (!image?.naturalWidth || !image.naturalHeight) return []
  const scale = Math.min(1, 640 / Math.max(image.naturalWidth, image.naturalHeight))
  const minimum = options.mode === "single" ? 8 : 16
  const width = Math.max(minimum, Math.round(image.naturalWidth * scale))
  const height = Math.max(minimum, Math.round(image.naturalHeight * scale))
  const canvas = doc.createElement("canvas")
  canvas.width = width
  canvas.height = height
  const context = canvas.getContext("2d", { willReadFrequently: true })
  context.drawImage(image, 0, 0, width, height)
  const pixels = context.getImageData(0, 0, width, height).data
  canvas.width = canvas.height = 0
  const tolerance = options.mode === "single"
    ? (preferences.bubbleClickTolerance ?? personalPreferenceDefaults.bubbleClickTolerance)
    : (preferences.bubbleTolerance ?? personalPreferenceDefaults.bubbleTolerance)
  const settings = { width, height, tolerance, insetRatio: preferences.bubbleInset, ...options }
  const valid = rectangles => Array.isArray(rectangles) && rectangles.length <= 24 && rectangles.every(rect =>
    [rect.x, rect.y, rect.w, rect.h].every(Number.isFinite) && rect.x >= 0 && rect.y >= 0 && rect.w > 0 && rect.h > 0 && rect.x + rect.w <= 1.000001 && rect.y + rect.h <= 1.000001)
  if (native && preferences.processingEngine !== "worker") {
    try {
      const reply = await native("bubbles", settings, pixels)
      if (valid(reply?.result?.rectangles)) return options.mode === "single" ? reply.result.rectangles : orderBubbleRectangles(reply.result.rectangles, settings.direction)
    } catch { /* Older native builds retain the worker path. */ }
  }
  const reply = await worker("bubbles", settings, pixels)
  if (reply?.ok && valid(reply.rectangles)) return reply.rectangles
  return options.mode === "single" ? [detectBubbleRect(pixels, width, height, options.clickX, options.clickY, settings)].filter(Boolean) : detectAllBubbles(pixels, width, height, settings)
}
