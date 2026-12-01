// Color to Alpha inspired by PhotoCraft (MIT/Apache-2.0), reimplemented clean-room.
// A pixel P is treated as a colour Q of opacity a over key colour C: P = a*Q + (1-a)*C.
// All channel maths run on encoded 0..1 values so compositing the result back over the key
// colour reproduces the original pixel.

const clamp01 = (value) => value < 0 ? 0 : value > 1 ? 1 : value

// Smallest opacity (0..1) that lets some in-range colour mix with `key` into `colour`.
export function unmixOpacity(colour, key) {
  let alpha = 0
  for (let channel = 0; channel < 3; channel++) {
    const p = colour[channel]
    const c = key[channel]
    const needed = p > c
      ? c < 1 ? (p - c) / (1 - c) : 1
      : p < c ? c > 0 ? (c - p) / c : 1 : 0
    if (Number.isFinite(needed)) alpha = Math.max(alpha, needed)
  }
  return clamp01(alpha)
}

// Distances at or below `transparency` become 0, at or above `opacity` become 1, linear between.
export function remapOpacity(alpha, transparency, opacity) {
  if (alpha <= transparency) return 0
  if (alpha >= opacity) return 1
  return clamp01((alpha - transparency) / (opacity - transparency))
}

function threshold(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) ? clamp01(number) : fallback
}

export function colorToAlpha(rgba, keyRgb, { transparency = 0, opacity = 1 } = {}) {
  if (!rgba || rgba.length % 4 !== 0 || !keyRgb || keyRgb.length < 3) return new Uint8ClampedArray(0)
  const out = new Uint8ClampedArray(rgba.length)
  const key = [0, 1, 2].map((channel) => clamp01((Number(keyRgb[channel]) || 0) / 255))
  const low = threshold(transparency, 0)
  const high = threshold(opacity, 1)
  const colour = [0, 0, 0]
  for (let offset = 0; offset < rgba.length; offset += 4) {
    colour[0] = rgba[offset] / 255
    colour[1] = rgba[offset + 1] / 255
    colour[2] = rgba[offset + 2] / 255
    const factor = remapOpacity(unmixOpacity(colour, key), low, high)
    out[offset + 3] = Math.round(rgba[offset + 3] * factor)
    if (factor >= 1) {
      out[offset] = rgba[offset]
      out[offset + 1] = rgba[offset + 1]
      out[offset + 2] = rgba[offset + 2]
      continue
    }
    for (let channel = 0; channel < 3; channel++) {
      const value = factor <= 0 ? key[channel] : clamp01(key[channel] + (colour[channel] - key[channel]) / factor)
      out[offset + channel] = Math.round(value * 255)
    }
  }
  return out
}
