// Magic wand selection inspired by PhotoCraft (MIT/Apache-2.0), reimplemented clean-room.
// Works on straight RGBA bytes and returns a Float32Array coverage mask (0..1).

// Levels past the tolerance over which the anti-aliased fringe fades from selected to nothing.
const fringeLevels = 216
export const wandToleranceLimit = 255

function matches(data, index, target, limit) {
  const offset = index * 4
  if (data[offset + 3] === 0 && target[3] === 0) return true
  return Math.abs(data[offset] - target[0]) <= limit &&
    Math.abs(data[offset + 1] - target[1]) <= limit &&
    Math.abs(data[offset + 2] - target[2]) <= limit &&
    Math.abs(data[offset + 3] - target[3]) <= limit
}

function finishCoverage(mask, invert) {
  // As in PhotoCraft's inverse selection, complement coverage within the supplied region.
  if (invert) {
    for (let index = 0; index < mask.length; index++) mask[index] = 1 - mask[index]
  }
  return mask
}

export function magicWand(rgba, width, height, seedX, seedY, { tolerance = 32, contiguous = true, antiAlias = true, invert = false } = {}) {
  const valid = Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0 &&
    rgba?.length === width * height * 4
  if (!valid) return new Float32Array(0)
  const mask = new Float32Array(width * height)
  const x = Math.floor(seedX)
  const y = Math.floor(seedY)
  if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= width || y >= height) return mask
  const requested = Number(tolerance)
  const level = Number.isFinite(requested) ? Math.min(Math.max(requested, 0), wandToleranceLimit) : 0
  // Byte differences are integers, so a fractional tolerance behaves as its floor.
  const limit = Math.floor(level + 1e-3)
  const seed = y * width + x
  const target = rgba.subarray(seed * 4, seed * 4 + 4)
  if (contiguous) {
    const stack = new Int32Array(width * height)
    let top = 0
    mask[seed] = 1
    stack[top++] = seed
    const visit = (index) => {
      if (mask[index] === 0 && matches(rgba, index, target, limit)) {
        mask[index] = 1
        stack[top++] = index
      }
    }
    while (top) {
      const index = stack[--top]
      const column = index % width
      if (column > 0) visit(index - 1)
      if (column + 1 < width) visit(index + 1)
      if (index >= width) visit(index - width)
      if (index + width < mask.length) visit(index + width)
    }
  } else {
    for (let index = 0; index < mask.length; index++) if (matches(rgba, index, target, limit)) mask[index] = 1
  }
  if (!antiAlias) return finishCoverage(mask, invert)
  const selected = new Float32Array(mask)
  for (let index = 0; index < mask.length; index++) {
    if (selected[index] !== 0) continue
    const column = index % width
    const row = (index - column) / width
    let touches = false
    for (let dy = -1; dy <= 1 && !touches; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const nx = column + dx
        const ny = row + dy
        if ((dx || dy) && nx >= 0 && ny >= 0 && nx < width && ny < height && selected[ny * width + nx] > 0) {
          touches = true
          break
        }
      }
    }
    if (!touches) continue
    const offset = index * 4
    const spread = Math.max(
      Math.abs(rgba[offset] - target[0]), Math.abs(rgba[offset + 1] - target[1]), Math.abs(rgba[offset + 2] - target[2]),
    )
    const over = Math.max(spread - limit, 0)
    const alpha = Math.min(rgba[offset + 3], target[3]) / 255
    const coverage = Math.min(Math.max(1 - over / fringeLevels, 0), 1) * Math.min(Math.max(alpha, 0), 1)
    mask[index] = Math.round(coverage * 255) / 255
  }
  return finishCoverage(mask, invert)
}
