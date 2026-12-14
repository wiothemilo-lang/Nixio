const luminance = (r, g, b) => Math.round((54 * r + 183 * g + 19 * b) / 256)

// PhotoCraft's Auto Contrast clips tiny histogram tails before stretching the shared range.
// Ignore invisible RGB so a transparent border cannot bias the endpoints.
function contrastRange(rgba) {
  const { histogram, samples } = toneHistogram(rgba)
  const tail = Math.floor(samples / 100)
  let low = 0
  let high = 255
  let below = 0
  let above = 0
  while (low < high && below + histogram[low] <= tail) below += histogram[low++]
  while (high > low && above + histogram[high] <= tail) above += histogram[high--]
  return [low, high]
}

function toneHistogram(rgba) {
  const histogram = new Uint32Array(256)
  let samples = 0
  for (let i = 0; i < rgba.length; i += 4) {
    if (!rgba[i + 3]) continue
    histogram[luminance(rgba[i], rgba[i + 1], rgba[i + 2])]++
    samples++
  }
  return { histogram, samples }
}

// Otsu separates ink and paper by maximizing between-class variance. The split is inclusive
// on the dark side, whereas applyPageTone uses >= for white, hence the +1 at the boundary.
export function automaticToneThreshold(rgba) {
  const { histogram, samples } = toneHistogram(rgba)
  let sum = 0
  for (let value = 0; value < 256; value++) sum += value * histogram[value]
  let darkCount = 0
  let darkSum = 0
  let bestVariance = -1
  let threshold = pageToneDefaults.threshold
  for (let value = 0; value < 255; value++) {
    darkCount += histogram[value]
    darkSum += value * histogram[value]
    const lightCount = samples - darkCount
    if (!darkCount || !lightCount) continue
    const difference = darkSum / darkCount - (sum - darkSum) / lightCount
    const variance = darkCount * lightCount * difference * difference
    if (variance > bestVariance) {
      bestVariance = variance
      threshold = value + 1
    }
  }
  return threshold
}

export const pageToneDefaults = Object.freeze({
  black: 0,
  white: 255,
  gamma: 1,
  brightness: 0,
  contrast: 0,
  threshold: 128,
  curveShadows: 64,
  curveMidtones: 128,
  curveHighlights: 192,
  posterizeLevels: 4,
  radius: 8,
  amount: 100,
  noiseThreshold: 5,
  adaptiveK: 0.2,
})

function parameter(options, key, minimum, maximum) {
  const value = options[key] ?? pageToneDefaults[key]
  if (!Number.isFinite(value) || value < minimum || value > maximum) {
    throw new RangeError("Invalid tone parameter")
  }
  return value
}

export function applyPageTone(rgba, mode, options = {}) {
  let lookup = null
  if (mode === "levels") {
    const black = parameter(options, "black", 0, 254)
    const white = parameter(options, "white", 1, 255)
    const gamma = parameter(options, "gamma", 0.1, 10)
    if (black >= white) throw new RangeError("Invalid tone range")
    lookup = Uint8ClampedArray.from({ length: 256 }, (_, value) => {
      const normalized = Math.max(0, Math.min(1, (value - black) / (white - black)))
      return 255 * normalized ** (1 / gamma)
    })
  } else if (mode === "brightness-contrast") {
    const brightness = parameter(options, "brightness", -100, 100) * 255 / 100
    const contrast = parameter(options, "contrast", -100, 100)
    const factor = 259 * (contrast + 255) / (255 * (259 - contrast))
    lookup = Uint8ClampedArray.from({ length: 256 }, (_, value) => factor * (value - 127.5) + 127.5 + brightness)
  } else if (mode === "curves") {
    const points = [0, parameter(options, "curveShadows", 0, 255), parameter(options, "curveMidtones", 0, 255),
      parameter(options, "curveHighlights", 0, 255), 255]
    lookup = Uint8ClampedArray.from({ length: 256 }, (_, value) => {
      const segment = Math.floor(value / 64)
      const step = segment === 3 ? 63 : 64
      return points[segment] + (points[segment + 1] - points[segment]) * (value - segment * 64) / step
    })
  } else if (mode === "posterize") {
    const levels = parameter(options, "posterizeLevels", 2, 255)
    if (!Number.isInteger(levels)) throw new RangeError("Invalid posterize level count")
    const intervals = levels - 1
    lookup = Uint8ClampedArray.from({ length: 256 }, (_, value) => Math.round(value * intervals / 255) * 255 / intervals)
  } else if (mode === "threshold" || mode === "auto-threshold") {
    const threshold = mode === "auto-threshold" ? automaticToneThreshold(rgba) : parameter(options, "threshold", 0, 255)
    for (let i = 0; i < rgba.length; i += 4) {
      if (!rgba[i + 3]) continue
      const value = luminance(rgba[i], rgba[i + 1], rgba[i + 2]) >= threshold ? 255 : 0
      rgba[i] = rgba[i + 1] = rgba[i + 2] = value
    }
    return
  }
  if (lookup) {
    for (let i = 0; i < rgba.length; i += 4) {
      if (!rgba[i + 3]) continue
      rgba[i] = lookup[rgba[i]]
      rgba[i + 1] = lookup[rgba[i + 1]]
      rgba[i + 2] = lookup[rgba[i + 2]]
    }
    return
  }
  if (mode === "contrast") {
    const [low, high] = contrastRange(rgba)
    if (high <= low || (low === 0 && high === 255)) return
    const lut = Uint8ClampedArray.from({ length: 256 }, (_, value) => (value - low) * 255 / (high - low))
    for (let i = 0; i < rgba.length; i += 4) {
      if (!rgba[i + 3]) continue
      rgba[i] = lut[rgba[i]]
      rgba[i + 1] = lut[rgba[i + 1]]
      rgba[i + 2] = lut[rgba[i + 2]]
    }
    return
  }
  // Native rejects an unknown mode (`Invalid tone mode`), so the worker must not silently no-op:
  // a typo would otherwise export unfiltered pixels while the log claimed the tone was applied.
  if (mode !== "grayscale" && mode !== "invert") throw new RangeError("Invalid tone mode")
  for (let i = 0; i < rgba.length; i += 4) {
    if (!rgba[i + 3]) continue
    if (mode === "invert") {
      rgba[i] = 255 - rgba[i]
      rgba[i + 1] = 255 - rgba[i + 1]
      rgba[i + 2] = 255 - rgba[i + 2]
    } else {
      rgba[i] = rgba[i + 1] = rgba[i + 2] = luminance(rgba[i], rgba[i + 1], rgba[i + 2])
    }
  }
}
