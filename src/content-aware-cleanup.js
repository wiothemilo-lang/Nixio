import { inpaintRegion } from "./inpaint.js"

export const localCleanupPixelLimit = 420_000
const localCleanupInkLimit = 12_000
const maximumContextRoughness = 32
const luminance = (rgba, offset) => (rgba[offset] * 54 + rgba[offset + 1] * 183 + rgba[offset + 2] * 19) / 256

function hasBusyBackground(rgba, width, height, { left, top, right, bottom }) {
  let total = 0, samples = 0
  for (let y = 0; y < height - 1; y++) {
    for (let x = 0; x < width - 1; x++) {
      // Keep context-only samples. Differences spanning the lettering boundary would bias the
      // check against otherwise usable pages with dark letters close to the edge.
      if (y >= top - 1 && y < bottom && x >= left - 1 && x < right) continue
      const offset = (y * width + x) * 4
      if (rgba[offset + 3] < 240 || rgba[offset + 7] < 240 || rgba[offset + width * 4 + 3] < 240) continue
      const value = luminance(rgba, offset)
      total += Math.abs(luminance(rgba, offset + 4) - value) + Math.abs(luminance(rgba, offset + width * 4) - value)
      samples++
    }
  }
  return samples > 0 && total / samples > maximumContextRoughness
}

// `rgba` belongs to the caller. Copy only once the region has a usable mask, so the paper
// fallback can still read the unmodified scan. An empty patch represents an intentional no-op.
export function cleanLetteringPixels(rgba, width, height, { left, top, right, bottom }) {
  const pixels = width * height
  const patchWidth = right - left
  const patchHeight = bottom - top
  if (![width, height, left, top, right, bottom].every(Number.isSafeInteger) ||
      left < 0 || top < 0 || right > width || bottom > height || patchWidth < 2 || patchHeight < 2 ||
      rgba.length !== pixels * 4 || pixels > localCleanupPixelLimit) return null
  if (hasBusyBackground(rgba, width, height, { left, top, right, bottom })) return new Uint8ClampedArray(0)

  const stride = width + 1
  const sums = new Float64Array(stride * (height + 1))
  for (let y = 0; y < height; y++) {
    let sum = 0
    for (let x = 0; x < width; x++) {
      sum += luminance(rgba, (y * width + x) * 4)
      sums[(y + 1) * stride + x + 1] = sum + sums[y * stride + x + 1]
    }
  }

  const candidate = new Uint8Array(pixels)
  const border = []
  let count = 0
  for (let y = top; y < bottom; y++) {
    const y0 = Math.max(0, y - 6), y1 = Math.min(height, y + 7)
    for (let x = left; x < right; x++) {
      const index = y * width + x
      if (rgba[index * 4 + 3] < 240) continue
      const x0 = Math.max(0, x - 6), x1 = Math.min(width, x + 7)
      const sum = sums[y1 * stride + x1] - sums[y1 * stride + x0] - sums[y0 * stride + x1] + sums[y0 * stride + x0]
      const mean = sum / ((x1 - x0) * (y1 - y0))
      if (Math.abs(luminance(rgba, index * 4) - mean) < 28) continue
      candidate[index] = 1
      count++
      if (x === left || x === right - 1 || y === top || y === bottom - 1) {
        candidate[index] = 2
        border.push(index)
      }
    }
  }
  // Protect connected strokes that enter or leave the selected box, including diagonals.
  for (let cursor = 0; cursor < border.length; cursor++) {
    const index = border[cursor]
    const x = index % width, y = Math.floor(index / width)
    for (let ny = Math.max(top, y - 1); ny < Math.min(bottom, y + 2); ny++) {
      for (let nx = Math.max(left, x - 1); nx < Math.min(right, x + 2); nx++) {
        const neighbor = ny * width + nx
        if (candidate[neighbor] !== 1) continue
        candidate[neighbor] = 2
        border.push(neighbor)
      }
    }
  }
  count -= border.length
  if (!count) return new Uint8ClampedArray(0)
  if (count > Math.min(localCleanupInkLimit, patchWidth * patchHeight * .35)) return null

  const mask = new Uint8Array(pixels)
  for (let y = top + 1; y < bottom - 1; y++) {
    for (let x = left + 1; x < right - 1; x++) {
      const index = y * width + x
      // Include the fringe of antialiased glyphs while leaving the protected strokes intact.
      if (candidate[index] === 2 || rgba[index * 4 + 3] < 240) continue
      if (candidate[index] === 1 || candidate[index - 1] === 1 || candidate[index + 1] === 1 ||
          candidate[index - width] === 1 || candidate[index + width] === 1) mask[index] = 1
    }
  }
  const filled = new Uint8ClampedArray(rgba)
  if (!inpaintRegion(filled, width, height, mask)) return new Uint8ClampedArray(0)
  const patch = new Uint8ClampedArray(patchWidth * patchHeight * 4)
  for (let y = top + 1; y < bottom - 1; y++) {
    for (let x = left + 1; x < right - 1; x++) {
      const index = y * width + x
      if (!mask[index]) continue
      const offset = index * 4
      patch.set(filled.subarray(offset, offset + 4), ((y - top) * patchWidth + x - left) * 4)
    }
  }
  return patch
}
