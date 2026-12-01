const luminance = (r, g, b) => Math.round((54 * r + 183 * g + 19 * b) / 256)

// PhotoCraft's Auto Contrast clips tiny histogram tails before stretching the shared range.
// Ignore invisible RGB so a transparent border cannot bias the endpoints.
function contrastRange(rgba) {
  const histogram = new Uint32Array(256)
  let samples = 0
  for (let i = 0; i < rgba.length; i += 4) {
    if (!rgba[i + 3]) continue
    histogram[luminance(rgba[i], rgba[i + 1], rgba[i + 2])]++
    samples++
  }
  const tail = Math.floor(samples / 100)
  let low = 0
  let high = 255
  let below = 0
  let above = 0
  while (low < high && below + histogram[low] <= tail) below += histogram[low++]
  while (high > low && above + histogram[high] <= tail) above += histogram[high--]
  return [low, high]
}

export function applyPageTone(rgba, mode) {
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
  if (mode !== "grayscale" && mode !== "invert") return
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
