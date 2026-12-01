// Selection-mask morphology for cleanup masks, inspired by PhotoCraft's selection modify
// operations (MIT/Apache-2.0); reimplemented clean-room for Float32Array masks.
// A mask is a Float32Array of width * height coverage values in 0..1.

export const maskSigmaLimit = 250
export const maskBoxRadiusLimit = 500
const emptyDistance = 1e10

const validDimensions = (mask, width, height) =>
  mask instanceof Float32Array && Number.isInteger(width) && Number.isInteger(height) &&
  width > 0 && height > 0 && width * height === mask.length

const validRadius = (radius) => Number.isFinite(radius) && radius >= 0

export function maskFromBytes(bytes) {
  const mask = new Float32Array(bytes?.length ?? 0)
  for (let index = 0; index < mask.length; index++) mask[index] = bytes[index] / 255
  return mask
}

export function maskToBytes(mask) {
  const bytes = new Uint8Array(mask?.length ?? 0)
  for (let index = 0; index < bytes.length; index++) {
    const value = mask[index]
    bytes[index] = value >= 1 ? 255 : value > 0 ? Math.round(value * 255) : 0
  }
  return bytes
}

// Exact Euclidean distance to the nearest seed (Felzenszwalb–Huttenlocher); seeds are 0.
export function distanceToSeeds(seeds, width, height) {
  const out = new Float32Array(width * height)
  const infinity = 1e20
  const size = Math.max(width, height)
  const line = new Float64Array(size)
  const result = new Float64Array(size)
  const parabola = new Int32Array(size)
  const bounds = new Float64Array(size + 1)
  const pass = (read, write, length) => {
    for (let index = 0; index < length; index++) line[index] = read(index)
    let count = 0
    parabola[0] = 0
    bounds[0] = -Infinity
    bounds[1] = Infinity
    for (let q = 1; q < length; q++) {
      const intersect = (p) => ((line[q] + q * q) - (line[p] + p * p)) / (2 * q - 2 * p)
      let intersection = intersect(parabola[count])
      while (intersection <= bounds[count]) {
        count--
        intersection = intersect(parabola[count])
      }
      count++
      parabola[count] = q
      bounds[count] = intersection
      bounds[count + 1] = Infinity
    }
    count = 0
    for (let q = 0; q < length; q++) {
      while (bounds[count + 1] < q) count++
      const p = parabola[count]
      result[q] = (q - p) * (q - p) + line[p]
    }
    for (let index = 0; index < length; index++) write(index, result[index])
  }
  const squared = new Float64Array(width * height)
  for (let x = 0; x < width; x++) {
    pass((y) => (seeds[y * width + x] ? 0 : infinity), (y, value) => { squared[y * width + x] = value }, height)
  }
  for (let y = 0; y < height; y++) {
    const base = y * width
    pass((x) => squared[base + x], (x, value) => { out[base + x] = Math.min(Math.sqrt(value), emptyDistance) }, width)
  }
  return out
}

const clamp01 = (value) => value < 0 ? 0 : value > 1 ? 1 : value

function modify(mask, width, height, radius, kind) {
  if (!validDimensions(mask, width, height) || !validRadius(radius)) return new Float32Array(0)
  const out = new Float32Array(mask.length)
  if (kind === "border" && radius === 0) return out
  const seeds = new Uint8Array(mask.length)
  for (let index = 0; index < mask.length; index++) {
    seeds[index] = (kind === "contract" ? 1 - mask[index] >= 0.5 : mask[index] >= 0.5) ? 1 : 0
  }
  if (kind === "border" && seeds.every((seed) => seed === seeds[0])) return out
  const passes = kind === "border" ? 2 : 1
  for (let pass = 0; pass < passes; pass++) {
    const distance = distanceToSeeds(seeds, width, height)
    for (let index = 0; index < mask.length; index++) {
      const value = mask[index]
      if (kind === "expand") out[index] = Math.max(value, clamp01(radius + 1 - distance[index]))
      else if (kind === "contract") out[index] = 1 - Math.max(1 - value, clamp01(radius + 1 - distance[index]))
      else if ((value >= 0.5) === (pass === 1)) out[index] = clamp01(1 - (distance[index] - 1) / radius)
    }
    if (pass + 1 < passes) for (let index = 0; index < seeds.length; index++) seeds[index] ^= 1
  }
  return out
}

export const expandMask = (mask, width, height, radius) => modify(mask, width, height, radius, "expand")
export const contractMask = (mask, width, height, radius) => modify(mask, width, height, radius, "contract")
// Soft band 2r wide centred on the edge, fading to zero r pixels away on either side.
export const borderMask = (mask, width, height, radius) => modify(mask, width, height, radius, "border")

export function smoothMask(mask, width, height, radius) {
  if (!validDimensions(mask, width, height)) return new Float32Array(0)
  const reach = Number.isFinite(radius)
    ? Math.min(Math.max(0, Math.round(radius)), maskBoxRadiusLimit)
    : radius > 0 ? maskBoxRadiusLimit : 0
  const horizontal = new Float32Array(mask.length)
  const window = 2 * reach + 1
  for (let y = 0; y < height; y++) {
    const base = y * width
    let sum = (reach + 1) * mask[base]
    for (let x = 1; x <= reach; x++) sum += mask[base + Math.min(x, width - 1)]
    for (let x = 0; x < width; x++) {
      horizontal[base + x] = sum / window
      sum += mask[base + Math.min(x + reach + 1, width - 1)] - mask[base + Math.max(x - reach, 0)]
    }
  }
  const out = new Float32Array(mask.length)
  for (let x = 0; x < width; x++) {
    let sum = (reach + 1) * horizontal[x]
    for (let y = 1; y <= reach; y++) sum += horizontal[Math.min(y, height - 1) * width + x]
    for (let y = 0; y < height; y++) {
      out[y * width + x] = sum / window >= 0.5 ? 1 : 0
      sum += horizontal[Math.min(y + reach + 1, height - 1) * width + x] - horizontal[Math.max(y - reach, 0) * width + x]
    }
  }
  return out
}

function featherSigma(radius) {
  const sigma = Number.isFinite(radius) ? Math.max(radius, 0) : radius > 0 ? maskSigmaLimit : 0
  return Math.min(sigma, maskSigmaLimit)
}

// Distance in pixels the feather spreads (kernel truncation), 0 when it leaves the mask alone.
export function featherReach(radius) {
  const sigma = featherSigma(radius)
  return sigma < 0.1 ? 0 : Math.ceil(sigma * 3)
}

// Gaussian blur with sigma = radius; samples beyond the canvas count as zero, so a mask that
// touches the edge fades there.
export function featherMask(mask, width, height, radius) {
  if (!validDimensions(mask, width, height)) return new Float32Array(0)
  const sigma = featherSigma(radius)
  const reach = featherReach(radius)
  if (!reach) return new Float32Array(mask)
  const kernel = new Float64Array(2 * reach + 1)
  let total = 0
  for (let offset = -reach; offset <= reach; offset++) {
    const weight = Math.exp(-(offset * offset) / (2 * sigma * sigma))
    kernel[offset + reach] = weight
    total += weight
  }
  for (let index = 0; index < kernel.length; index++) kernel[index] /= total
  const horizontal = new Float32Array(mask.length)
  for (let y = 0; y < height; y++) {
    const base = y * width
    for (let x = 0; x < width; x++) {
      let sum = 0
      const from = Math.max(x - reach, 0)
      const to = Math.min(x + reach, width - 1)
      for (let source = from; source <= to; source++) sum += mask[base + source] * kernel[source - x + reach]
      horizontal[base + x] = sum
    }
  }
  const out = new Float32Array(mask.length)
  for (let x = 0; x < width; x++) {
    for (let y = 0; y < height; y++) {
      let sum = 0
      const from = Math.max(y - reach, 0)
      const to = Math.min(y + reach, height - 1)
      for (let source = from; source <= to; source++) sum += horizontal[source * width + x] * kernel[source - y + reach]
      out[y * width + x] = Math.abs(sum) < 1e-7 ? 0 : sum
    }
  }
  return out
}
