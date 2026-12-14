// Rank-order (median / min / max / percentile) filter inspired by PhotoCraft's rank filter
// (MIT/Apache-2.0), reimplemented clean-room. RGB is filtered, alpha is preserved.
// Edge samples repeat the border pixel, and the output is the sample at rank
// floor((count - 1) * percentile / 100) of the sorted neighbourhood.

export const rankRadiusLimit = 16
export const rankShapes = Object.freeze(["disc", "square", "diamond"])

// Half-width of each neighbourhood row, top to bottom.
export function rankRowSpans(radius, shape) {
  const spans = []
  for (let row = 0; row <= 2 * radius; row++) {
    const distance = Math.abs(row - radius)
    spans.push(shape === "square" ? radius
      : shape === "diamond" ? radius - distance
        : Math.floor(Math.sqrt(radius * radius + radius - distance * distance)))
  }
  return spans
}

function normalizeRadius(radius) {
  // An empty control (`null`, `""`) means "unset", exactly like NaN; Number(null) is 0, which would
  // silently turn the median into a min filter.
  if (radius === null || radius === "") return 0
  const value = Number(radius)
  if (!Number.isFinite(value)) return 0
  return Math.min(Math.max(Math.round(value), 0), rankRadiusLimit)
}

export function normalizeRankOptions({ radius = 1, shape = "disc", percentile = 50 } = {}) {
  const unset = (value) => value === null || value === ""
  const rank = unset(percentile) ? 50 : Number(percentile)
  return {
    radius: normalizeRadius(unset(radius) ? 1 : radius),
    shape: rankShapes.includes(shape) ? shape : "disc",
    percentile: Number.isFinite(rank) ? Math.min(Math.max(rank, 0), 100) : 50,
  }
}

export function rankFilter(rgba, width, height, { radius = 1, shape = "disc", percentile = 50 } = {}) {
  const valid = Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0 &&
    rgba?.length === width * height * 4
  if (!valid) return new Uint8ClampedArray(0)
  const out = new Uint8ClampedArray(rgba)
  const normalized = normalizeRankOptions({ radius, shape, percentile })
  const reach = normalized.radius
  if (!reach) return out
  const quantile = normalized.percentile
  const spans = rankRowSpans(reach, normalized.shape)
  const count = spans.reduce((sum, span) => sum + 2 * span + 1, 0)
  const target = Math.min(Math.floor((count - 1) * quantile / 100), count - 1)
  const paddedWidth = width + 2 * reach
  const paddedHeight = height + 2 * reach
  const plane = new Uint8Array(paddedWidth * paddedHeight)
  const histogram = new Int32Array(256)
  for (let channel = 0; channel < 3; channel++) {
    for (let y = 0; y < paddedHeight; y++) {
      const sourceRow = Math.min(Math.max(y - reach, 0), height - 1) * width
      for (let x = 0; x < paddedWidth; x++) {
        plane[y * paddedWidth + x] = rgba[(sourceRow + Math.min(Math.max(x - reach, 0), width - 1)) * 4 + channel]
      }
    }
    for (let y = 0; y < height; y++) {
      histogram.fill(0)
      let threshold = 0
      let below = 0
      const add = (value) => {
        histogram[value]++
        if (value < threshold) below++
      }
      const remove = (value) => {
        histogram[value]--
        if (value < threshold) below--
      }
      // The window centre sits at padded column x + reach.
      for (let row = 0; row <= 2 * reach; row++) {
        const base = (y + row) * paddedWidth + reach
        for (let column = -spans[row]; column <= spans[row]; column++) add(plane[base + column])
      }
      for (let x = 0; x < width; x++) {
        if (x > 0) {
          for (let row = 0; row <= 2 * reach; row++) {
            const base = (y + row) * paddedWidth + reach + x
            remove(plane[base - spans[row] - 1])
            add(plane[base + spans[row]])
          }
        }
        while (below > target) {
          threshold--
          below -= histogram[threshold]
        }
        while (below + histogram[threshold] <= target) {
          below += histogram[threshold]
          threshold++
        }
        out[(y * width + x) * 4 + channel] = threshold
      }
    }
  }
  return out
}

export const medianFilter = (rgba, width, height, options = {}) =>
  rankFilter(rgba, width, height, { ...options, percentile: 50 })
export const minFilter = (rgba, width, height, options = {}) =>
  rankFilter(rgba, width, height, { ...options, percentile: 0 })
export const maxFilter = (rgba, width, height, options = {}) =>
  rankFilter(rgba, width, height, { ...options, percentile: 100 })
