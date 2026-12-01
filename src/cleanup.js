import { featherMask, maskFromBytes, maskToBytes } from "./mask-ops.js"
import { magicWand } from "./wand.js"

export const cleanupRectangle = (box) => box.cleanupRect ?? box.originalBox ?? box

// Wand strokes are re-evaluated on the page pixels, so they follow the image instead of storing a bitmap.
const hasWandStroke = (box) => Boolean(box.cleanupStrokes?.some((stroke) => stroke.wand))
const hasMaskAdjust = (box) => Boolean(box.cleanupExpand || box.cleanupFeather)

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
}

export function applyAlphaExpand(alphaBytes, width, height, expand) {
  if (!expand) return alphaBytes
  const radius = Math.abs(expand)
  const dilate = expand > 0
  const temp = new Uint8Array(width * height)
  const output = new Uint8Array(width * height)
  if (radius === 1) {
    alphaPass3(alphaBytes, temp, width, height, 1, width, dilate)
    alphaPass3(temp, output, height, width, width, 1, dilate)
    return output
  }
  const deque = new Int32Array(Math.max(width, height))
  alphaPass(alphaBytes, temp, width, height, 1, width, radius, dilate, deque)
  alphaPass(temp, output, height, width, width, 1, radius, dilate, deque)
  return output
}

function alphaPass3(source, target, length, lines, stride, lineStride, dilate) {
  for (let line = 0; line < lines; line++) {
    const base = line * lineStride
    for (let center = 1; center < length - 1; center++) {
      const index = base + center * stride
      const previous = source[index - stride]
      const current = source[index]
      const next = source[index + stride]
      target[index] = dilate ? Math.max(previous, current, next) : Math.min(previous, current, next)
    }
    if (!dilate || !length) continue
    const last = base + (length - 1) * stride
    target[base] = length === 1 ? source[base] : Math.max(source[base], source[base + stride])
    target[last] = length === 1 ? source[last] : Math.max(source[last - stride], source[last])
  }
}

function alphaPass(source, target, length, lines, stride, lineStride, radius, dilate, deque) {
  // The front is the strongest alpha in the current window. Each sample enters and leaves once.
  for (let line = 0; line < lines; line++) {
    const base = line * lineStride
    let head = 0, tail = 0, next = 0
    for (let center = 0; center < length; center++) {
      const left = center - radius
      const right = center + radius
      while (head < tail && deque[head] < left) head++
      while (next < length && next <= right) {
        const value = source[base + next * stride]
        while (head < tail) {
          const previous = source[base + deque[tail - 1] * stride]
          if (dilate ? previous > value : previous < value) break
          tail--
        }
        deque[tail++] = next++
      }
      if (dilate || (left >= 0 && right < length)) {
        target[base + center * stride] = source[base + deque[head] * stride]
      }
    }
  }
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
  if (!patch || (!box.cleanupStrokes?.length && !hasMaskAdjust(box))) return patch
  const mask = document.createElement("canvas")
  mask.width = patch.patch.width
  mask.height = patch.patch.height
  paintCleanupMask(mask, box, image, patch.left, patch.top)
  const context = patch.patch.getContext("2d")
  context.globalCompositeOperation = "destination-in"
  context.drawImage(mask, 0, 0)
  context.globalCompositeOperation = "source-over"
  return patch
}

export async function nativeMaskCleanup(patch, box, image) {
  const native = globalThis.khungThoaiDesktop?.native
  // The native mask knows neither feathering nor page-derived wand regions.
  if (!patch || !native || box.cleanupFeather || hasWandStroke(box)) return maskCleanup(patch, box, image)
  if (!box.cleanupStrokes?.length && !box.cleanupExpand) return patch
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
