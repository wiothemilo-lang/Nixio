import { processImagePixels } from "./image-processing.js"
import { applyAlphaExpand, featherMask, maskFromBytes, maskToBytes } from "./mask-ops.js"
import { magicWand } from "./wand.js"

export const cleanupRectangle = (box) => box.cleanupRect ?? box.originalBox ?? box

// Wand strokes are re-evaluated on the page pixels, so they follow the image instead of storing a bitmap.
const hasWandStroke = (box) => Boolean(box.cleanupStrokes?.some((stroke) => stroke.wand))
const hasMaskAdjust = (box) => Boolean(box.cleanupExpand || box.cleanupFeather)
export const hasCleanupMask = (box) => Boolean(box.cleanupStrokes?.length || hasMaskAdjust(box))

// White RGBA whose alpha is the wand coverage, ready to composite onto the mask canvas.
export function wandStrokeImage(rgba, width, height, seedX, seedY, { tolerance, contiguous, invert }) {
  const coverage = magicWand(rgba, width, height, seedX, seedY, { tolerance, contiguous, invert })
  const out = new Uint8ClampedArray(coverage.length * 4).fill(255)
  for (let index = 0; index < coverage.length; index++) out[index * 4 + 3] = Math.round(coverage[index] * 255)
  return out
}

function paintWandStroke(context, stroke, image, left, top) {
  const { width, height } = context.canvas
  const seedX = stroke.points[0].x * image.naturalWidth - left
  const seedY = stroke.points[0].y * image.naturalHeight - top
  if (seedX < 0 || seedY < 0 || seedX >= width || seedY >= height) return
  const source = document.createElement("canvas")
  source.width = width
  source.height = height
  const sourceContext = source.getContext("2d", { willReadFrequently: true })
  sourceContext.drawImage(image, left, top, width, height, 0, 0, width, height)
  const pixels = sourceContext.getImageData(0, 0, width, height).data
  const region = wandStrokeImage(pixels, width, height, seedX, seedY, stroke.wand)
  sourceContext.putImageData(new ImageData(region, width, height), 0, 0)
  context.drawImage(source, 0, 0)
  source.width = source.height = 0
}

export { applyAlphaExpand } from "./mask-ops.js"

function paintBrushStroke(context, stroke, image, left, top) {
  context.lineWidth = stroke.size * Math.min(image.naturalWidth, image.naturalHeight)
  context.beginPath()
  const points = stroke.points.map(({ x, y }) => ({
    x: x * image.naturalWidth - left, y: y * image.naturalHeight - top,
  }))
  context.moveTo(points[0].x, points[0].y)
  for (const point of points.slice(1)) context.lineTo(point.x, point.y)
  if (points.length === 1) context.lineTo(points[0].x + .01, points[0].y)
  context.stroke()
}

// Stroke widths use the shorter image dimension, so masks survive zoom and export.
export function paintCleanupMask(canvas, box, image, left, top) {
  const context = canvas.getContext("2d")
  context.fillStyle = "#fff"
  context.fillRect(0, 0, canvas.width, canvas.height)
  context.lineCap = "round"
  context.lineJoin = "round"
  for (const stroke of box.cleanupStrokes ?? []) {
    context.globalCompositeOperation = stroke.mode === "erase" ? "destination-out" : "source-over"
    if (stroke.wand) {
      paintWandStroke(context, stroke, image, left, top)
      continue
    }
    paintBrushStroke(context, stroke, image, left, top)
  }
  context.globalCompositeOperation = "source-over"
  const expand = box.cleanupExpand ?? 0
  const feather = box.cleanupFeather ?? 0
  if (!expand && !feather) return
  const pixels = context.getImageData(0, 0, canvas.width, canvas.height)
  let alpha = new Uint8Array(canvas.width * canvas.height)
  for (let index = 0; index < alpha.length; index++) alpha[index] = pixels.data[index * 4 + 3]
  alpha = applyAlphaExpand(alpha, canvas.width, canvas.height, expand)
  // The mask is opaque up to the patch border, so feathering also blends the patch edge into the page.
  if (feather) alpha = maskToBytes(featherMask(maskFromBytes(alpha), canvas.width, canvas.height, feather))
  for (let index = 0; index < alpha.length; index++) pixels.data[index * 4 + 3] = alpha[index]
  context.putImageData(pixels, 0, 0)
}

export function maskCleanup(patch, box, image) {
  if (!patch || !hasCleanupMask(box)) return patch
  const mask = document.createElement("canvas")
  mask.width = patch.patch.width
  mask.height = patch.patch.height
  paintCleanupMask(mask, box, image, patch.left, patch.top)
  const context = patch.patch.getContext("2d")
  context.globalCompositeOperation = "destination-in"
  context.drawImage(mask, 0, 0)
  context.globalCompositeOperation = "source-over"
  mask.width = mask.height = 0
  return patch
}

export async function nativeMaskCleanup(patch, box, image) {
  const native = globalThis.khungThoaiDesktop?.native
  if (!patch || !hasCleanupMask(box)) return patch
  if (box.cleanupFeather || hasWandStroke(box)) return acceleratedMaskCleanup(patch, box, image)
  if (!native) return maskCleanup(patch, box, image)
  const { width, height } = patch.patch
  const context = patch.patch.getContext("2d")
  const pixels = context.getImageData(0, 0, width, height).data
  try {
    const { data } = await native("mask", {
      width, height, left: patch.left, top: patch.top,
      imageWidth: image.naturalWidth, imageHeight: image.naturalHeight,
      strokes: box.cleanupStrokes ?? [], expand: box.cleanupExpand ?? 0,
    }, pixels)
    if (data.length !== pixels.length) throw new Error("Invalid native mask.")
    context.putImageData(new ImageData(new Uint8ClampedArray(data), width, height), 0, 0)
    return patch
  } catch {
    // Preserve brush protection if the optional native worker is unavailable.
    return maskCleanup(patch, box, image)
  }
}

// Keep Canvas brush rasterization and compositing unchanged; only pixel kernels cross the worker boundary.
async function acceleratedMaskCleanup(patch, box, image) {
  const { width, height } = patch.patch
  const mask = document.createElement("canvas")
  mask.width = width
  mask.height = height
  const context = mask.getContext("2d", { willReadFrequently: true })
  context.fillStyle = "#fff"
  context.fillRect(0, 0, width, height)
  context.lineCap = context.lineJoin = "round"
  let source = null
  let region = null
  for (const stroke of box.cleanupStrokes ?? []) {
    context.globalCompositeOperation = stroke.mode === "erase" ? "destination-out" : "source-over"
    if (!stroke.wand) { paintBrushStroke(context, stroke, image, patch.left, patch.top); continue }
    const seedX = stroke.points[0].x * image.naturalWidth - patch.left
    const seedY = stroke.points[0].y * image.naturalHeight - patch.top
    if (seedX < 0 || seedY < 0 || seedX >= width || seedY >= height) continue
    if (!region) {
      region = document.createElement("canvas")
      region.width = width
      region.height = height
      const regionContext = region.getContext("2d", { willReadFrequently: true })
      regionContext.drawImage(image, patch.left, patch.top, width, height, 0, 0, width, height)
      source = regionContext.getImageData(0, 0, width, height).data
    }
    const coverage = await processImagePixels("wand", { width, height, seedX, seedY, ...stroke.wand }, source)
    region.getContext("2d").putImageData(new ImageData(coverage, width, height), 0, 0)
    context.drawImage(region, 0, 0)
  }
  if (region) region.width = region.height = 0
  if (hasMaskAdjust(box)) {
    const pixels = context.getImageData(0, 0, width, height)
    const data = await processImagePixels("mask_adjust", {
      width, height, expand: box.cleanupExpand ?? 0, feather: box.cleanupFeather ?? 0,
    }, pixels.data)
    context.putImageData(new ImageData(data, width, height), 0, 0)
  }
  const target = patch.patch.getContext("2d")
  target.globalCompositeOperation = "destination-in"
  target.drawImage(mask, 0, 0)
  target.globalCompositeOperation = "source-over"
  mask.width = mask.height = 0
  return patch
}
