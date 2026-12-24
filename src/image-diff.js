// Deterministic visual image diff & heatmap generator shared with native/ImageDiff.cs and image-worker.js.
// Compares two equal-dimension RGBA buffers without shifting geometry; dimension mismatches return
// a structured diagnostic instead of guessing an alignment.

export const IMAGE_DIFF_MAX_PIXELS = 28_000_000
export const IMAGE_DIFF_MAX_HEATMAP_DIM = 512
export const IMAGE_DIFF_MAX_TOP_TILES = 64
export const IMAGE_DIFF_NATIVE_PIXEL_THRESHOLD = 262_144

function clampInt(value, min, max, fallback = min) {
  const v = typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : fallback
  return Math.max(min, Math.min(max, v))
}

function round4(value) {
  return Math.round(value * 10000) / 10000
}

function round2(value) {
  return Math.round(value * 100) / 100
}

export function heatmapColor(intensity) {
  const clamped = clampInt(intensity, 0, 255, 0)
  if (clamped === 0) return [0, 0, 0, 0]
  // Blue-cyan (low diff) -> amber (medium diff) -> crimson (high diff) with proportional alpha.
  if (clamped < 85) {
    const t = clamped / 85
    return [Math.round(30 + 30 * t), Math.round(144 + 70 * t), 255, Math.round(96 + 90 * t)]
  }
  if (clamped < 170) {
    const t = (clamped - 85) / 85
    return [Math.round(60 + 195 * t), Math.round(214 - 44 * t), Math.round(255 - 215 * t), Math.round(186 + 45 * t)]
  }
  const t = (clamped - 170) / 85
  return [255, Math.round(170 - 138 * t), Math.round(40 - 16 * t), Math.round(231 + 24 * t)]
}

export function computeImageDiffJs(beforeRgba, afterRgba, width, height, options = {}) {
  if (!(beforeRgba instanceof Uint8Array || beforeRgba instanceof Uint8ClampedArray) ||
      !(afterRgba instanceof Uint8Array || afterRgba instanceof Uint8ClampedArray)) {
    throw new TypeError("Image diff inputs must be typed RGBA byte arrays.")
  }
  const afterWidth = Number.isInteger(options.afterWidth) ? options.afterWidth : width
  const afterHeight = Number.isInteger(options.afterHeight) ? options.afterHeight : height
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 ||
      !Number.isInteger(afterWidth) || !Number.isInteger(afterHeight) || afterWidth <= 0 || afterHeight <= 0) {
    throw new RangeError("Invalid image dimensions.")
  }
  if (width !== afterWidth || height !== afterHeight) {
    return {
      ok: false,
      code: "DIMENSION_MISMATCH",
      diagnostic: `Image dimensions differ: before ${width}x${height} vs after ${afterWidth}x${afterHeight}.`,
      beforeWidth: width,
      beforeHeight: height,
      afterWidth,
      afterHeight,
    }
  }
  const pixels = width * height
  if (pixels > IMAGE_DIFF_MAX_PIXELS) {
    throw new RangeError("Image exceeds maximum pixel limit.")
  }
  const expectedBytes = pixels * 4
  if (beforeRgba.byteLength !== expectedBytes || afterRgba.byteLength !== expectedBytes) {
    throw new RangeError("Image RGBA byte length does not match declared dimensions.")
  }

  const threshold = clampInt(options.threshold, 0, 255, 4)
  const tileSize = clampInt(options.tileSize, 16, 256, 64)
  const maxTiles = clampInt(options.maxTiles, 1, IMAGE_DIFF_MAX_TOP_TILES, 24)
  const includeHeatmap = options.includeHeatmap === true
  const heatmapMaxDim = clampInt(options.heatmapMaxDim, 16, IMAGE_DIFF_MAX_HEATMAP_DIM, 256)

  const tilesX = Math.ceil(width / tileSize)
  const tilesY = Math.ceil(height / tileSize)
  const tileCount = tilesX * tilesY
  const tileChanged = new Int32Array(tileCount)
  const tileDiffSum = new Float64Array(tileCount)
  const tileMaxDiff = new Uint8Array(tileCount)
  const tilePixels = new Int32Array(tileCount)

  let hmWidth = 0
  let hmHeight = 0
  let hmSum = null
  let hmCount = null
  let hmMax = null
  if (includeHeatmap) {
    const scale = Math.min(1, heatmapMaxDim / Math.max(width, height))
    hmWidth = Math.max(1, Math.round(width * scale))
    hmHeight = Math.max(1, Math.round(height * scale))
    const hmSize = hmWidth * hmHeight
    hmSum = new Float64Array(hmSize)
    hmCount = new Int32Array(hmSize)
    hmMax = new Uint8Array(hmSize)
  }

  let changedPixels = 0
  let alphaDiffPixels = 0
  let totalDiffSum = 0
  let maxAbsDiff = 0
  let minChangedX = width
  let minChangedY = height
  let maxChangedX = -1
  let maxChangedY = -1

  for (let y = 0; y < height; y++) {
    const ty = Math.trunc(y / tileSize)
    const tileRow = ty * tilesX
    const hmY = includeHeatmap ? Math.min(hmHeight - 1, Math.trunc((y * hmHeight) / height)) : 0
    const hmRow = hmY * hmWidth
    const rowOffset = y * width * 4
    for (let x = 0; x < width; x++) {
      const i = rowOffset + x * 4
      const dr = Math.abs(beforeRgba[i] - afterRgba[i])
      const dg = Math.abs(beforeRgba[i + 1] - afterRgba[i + 1])
      const db = Math.abs(beforeRgba[i + 2] - afterRgba[i + 2])
      const da = Math.abs(beforeRgba[i + 3] - afterRgba[i + 3])
      const pixelMax = Math.max(dr, dg, db, da)
      const pixelMean = (dr + dg + db + da) * 0.25
      totalDiffSum += pixelMean
      if (pixelMax > maxAbsDiff) maxAbsDiff = pixelMax
      if (da > threshold) alphaDiffPixels++

      const tIdx = tileRow + Math.trunc(x / tileSize)
      tilePixels[tIdx]++
      tileDiffSum[tIdx] += pixelMean
      if (pixelMax > tileMaxDiff[tIdx]) tileMaxDiff[tIdx] = pixelMax
      if (pixelMax > threshold) {
        changedPixels++
        tileChanged[tIdx]++
        if (x < minChangedX) minChangedX = x
        if (y < minChangedY) minChangedY = y
        if (x > maxChangedX) maxChangedX = x
        if (y > maxChangedY) maxChangedY = y
      }
      if (includeHeatmap) {
        const hIdx = hmRow + Math.min(hmWidth - 1, Math.trunc((x * hmWidth) / width))
        hmCount[hIdx]++
        if (pixelMax > threshold) {
          hmSum[hIdx] += pixelMax
          if (pixelMax > hmMax[hIdx]) hmMax[hIdx] = pixelMax
        }
      }
    }
  }

  const tiles = []
  for (let ty = 0; ty < tilesY; ty++) {
    for (let tx = 0; tx < tilesX; tx++) {
      const idx = ty * tilesX + tx
      if (tileChanged[idx] === 0) continue
      const px = tx * tileSize
      const py = ty * tileSize
      const pw = Math.min(tileSize, width - px)
      const ph = Math.min(tileSize, height - py)
      const count = tilePixels[idx]
      tiles.push({
        tx,
        ty,
        x: px,
        y: py,
        w: pw,
        h: ph,
        changedPixels: tileChanged[idx],
        changedRatio: round4(tileChanged[idx] / count),
        meanDiff: round2(tileDiffSum[idx] / count),
        maxDiff: tileMaxDiff[idx],
      })
    }
  }
  tiles.sort((a, b) =>
    b.changedRatio - a.changedRatio ||
    b.meanDiff - a.meanDiff ||
    a.ty - b.ty ||
    a.tx - b.tx,
  )
  const topTiles = tiles.slice(0, maxTiles)

  let heatmap = null
  if (includeHeatmap) {
    const out = new Uint8ClampedArray(hmWidth * hmHeight * 4)
    for (let i = 0; i < hmWidth * hmHeight; i++) {
      if (hmCount[i] === 0 || hmMax[i] === 0) continue
      const meanIntensity = hmSum[i] / hmCount[i]
      // Blend average and peak intensity so thin single-pixel line edits stay visible in thumbnails.
      const intensity = Math.min(255, Math.round(meanIntensity * 0.65 + hmMax[i] * 0.35))
      const [r, g, b, a] = heatmapColor(intensity)
      const o = i * 4
      out[o] = r
      out[o + 1] = g
      out[o + 2] = b
      out[o + 3] = a
    }
    heatmap = { width: hmWidth, height: hmHeight, data: out }
  }

  const changedBounds = maxChangedX >= 0
    ? { x: minChangedX, y: minChangedY, w: maxChangedX - minChangedX + 1, h: maxChangedY - minChangedY + 1 }
    : null

  return {
    ok: true,
    width,
    height,
    threshold,
    totalPixels: pixels,
    changedPixels,
    changedRatio: round4(changedPixels / pixels),
    alphaDiffPixels,
    meanAbsDiff: round2(totalDiffSum / pixels),
    maxAbsDiff,
    changedBounds,
    changedTileCount: tiles.length,
    topTiles,
    heatmap,
  }
}

export function shouldUseNativeImageDiff(width, height) {
  return width * height >= IMAGE_DIFF_NATIVE_PIXEL_THRESHOLD
}
