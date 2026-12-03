// Rolling column sums keep local mean/variance O(pixels) with O(width) scratch memory.
export function spatialFilter(rgba, width, height, { mode, radius = 8, amount = 100, noiseThreshold = 5, adaptiveK = 0.2 } = {}) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width * height > 28_000_000 || rgba.length !== width * height * 4 ||
      !["unsharp", "adaptive-threshold"].includes(mode) || !Number.isInteger(radius) || radius < 1 || radius > 32 ||
      !Number.isFinite(amount) || amount < 0 || amount > 300 || !Number.isFinite(noiseThreshold) || noiseThreshold < 0 || noiseThreshold > 64 ||
      !Number.isFinite(adaptiveK) || adaptiveK < 0.05 || adaptiveK > 0.5) throw new Error("Invalid spatial filter options.")
  const out = new Uint8ClampedArray(rgba)
  const sums = new Float64Array(width)
  const squares = new Float64Array(width)
  const clampX = x => Math.min(width - 1, Math.max(0, x))
  const luma = (x, y) => {
    const i = (Math.min(height - 1, Math.max(0, y)) * width + x) * 4
    const value = (54 * rgba[i] + 183 * rgba[i + 1] + 19 * rgba[i + 2]) / 256
    return (value * rgba[i + 3] + 255 * (255 - rgba[i + 3])) / 255
  }
  const count = (radius * 2 + 1) ** 2
  for (let x = 0; x < width; x++) for (let dy = -radius; dy <= radius; dy++) {
    const value = luma(x, dy)
    sums[x] += value
    squares[x] += value * value
  }
  for (let y = 0; y < height; y++) {
    if (y > 0) for (let x = 0; x < width; x++) {
      const before = luma(x, y - radius - 1), after = luma(x, y + radius)
      sums[x] += after - before
      squares[x] += after * after - before * before
    }
    let sum = 0, square = 0
    for (let dx = -radius; dx <= radius; dx++) {
      sum += sums[clampX(dx)]
      square += squares[clampX(dx)]
    }
    for (let x = 0; x < width; x++) {
      if (x > 0) {
        sum += sums[clampX(x + radius)] - sums[clampX(x - radius - 1)]
        square += squares[clampX(x + radius)] - squares[clampX(x - radius - 1)]
      }
      const i = (y * width + x) * 4
      if (!rgba[i + 3]) continue
      const mean = sum / count
      const value = luma(x, y)
      if (mode === "adaptive-threshold") {
        const deviation = Math.sqrt(Math.max(0, square / count - mean * mean))
        const threshold = mean * (1 + adaptiveK * (deviation / 128 - 1))
        out[i] = out[i + 1] = out[i + 2] = value <= threshold ? 0 : 255
      } else {
        const difference = value - mean
        if (Math.abs(difference) < noiseThreshold) continue
        for (let c = 0; c < 3; c++) out[i + c] = rgba[i + c] + difference * amount / 100
      }
    }
  }
  return out
}
