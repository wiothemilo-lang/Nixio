// Single-pass dense image region analysis shared with native/RegionAnalysis.cs and image-worker.js.
// Produces OCR quality metrics (sharpness, contrast spread, clipping, edge orientation),
// vertical rhythm bands (whitespace/gutters/ink density), and tile luminance summaries in one read.

import { premultipliedLuminanceOverWhite } from "./qa-metrics.js"

export const REGION_ANALYSIS_MAX_PIXELS = 28_000_000
export const REGION_ANALYSIS_NATIVE_PIXEL_THRESHOLD = 262_144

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

export function analyzeImageRegionsJs(rgba, width, height, options = {}) {
  if (!(rgba instanceof Uint8Array || rgba instanceof Uint8ClampedArray)) {
    throw new TypeError("RGBA pixel buffer must be a typed byte array.")
  }
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new RangeError("Invalid image dimensions.")
  }
  const pixels = width * height
  if (pixels > REGION_ANALYSIS_MAX_PIXELS || pixels * 4 !== rgba.byteLength) {
    throw new RangeError("Invalid image RGBA payload size.")
  }

  const defaultBands = Math.min(64, Math.max(8, Math.ceil(height / 120)))
  const bandCount = clampInt(options.bands, 4, 128, defaultBands)
  const tileCols = clampInt(options.tileCols, 1, 32, 8)
  const defaultTileRows = Math.min(24, Math.max(4, Math.round((height / width) * tileCols)))
  const tileRows = clampInt(options.tileRows, 1, 64, defaultTileRows)
  const defaultStride = Math.max(1, Math.floor(Math.sqrt(pixels / 600_000)))
  const stride = clampInt(options.stride, 1, 8, defaultStride)

  const histogram = new Int32Array(256)
  const bandInk = new Int32Array(bandCount)
  const bandWhite = new Int32Array(bandCount)
  const bandEdge = new Float64Array(bandCount)
  const bandCountArr = new Int32Array(bandCount)

  const tileCount = tileCols * tileRows
  const tileSum = new Float64Array(tileCount)
  const tileInk = new Int32Array(tileCount)
  const tileMin = new Uint8Array(tileCount).fill(255)
  const tileMax = new Uint8Array(tileCount)
  const tileN = new Int32Array(tileCount)

  let sampled = 0
  let shadowClip = 0
  let highlightClip = 0
  let laplacianSum = 0
  let laplacianSq = 0
  let laplacianN = 0
  let horizEdgeSum = 0
  let vertEdgeSum = 0

  for (let y = 0; y < height; y += stride) {
    const band = Math.min(bandCount - 1, Math.trunc((y * bandCount) / height))
    const tr = Math.min(tileRows - 1, Math.trunc((y * tileRows) / height))
    const rowBase = y * width
    const prevRow = Math.max(0, y - stride) * width
    const nextRow = Math.min(height - 1, y + stride) * width
    for (let x = 0; x < width; x += stride) {
      const o = (rowBase + x) * 4
      const lum = premultipliedLuminanceOverWhite(rgba[o], rgba[o + 1], rgba[o + 2], rgba[o + 3])
      sampled++
      histogram[lum]++
      if (lum < 12) shadowClip++
      if (lum > 243) highlightClip++

      bandCountArr[band]++
      if (lum < 96) bandInk[band]++
      if (lum > 235) bandWhite[band]++

      const tc = Math.min(tileCols - 1, Math.trunc((x * tileCols) / width))
      const tIdx = tr * tileCols + tc
      tileN[tIdx]++
      tileSum[tIdx] += lum
      if (lum < 96) tileInk[tIdx]++
      if (lum < tileMin[tIdx]) tileMin[tIdx] = lum
      if (lum > tileMax[tIdx]) tileMax[tIdx] = lum

      if (x >= stride && x + stride < width && y >= stride && y + stride < height) {
        const lOff = (rowBase + x - stride) * 4
        const rOff = (rowBase + x + stride) * 4
        const uOff = (prevRow + x) * 4
        const dOff = (nextRow + x) * 4
        const lumL = premultipliedLuminanceOverWhite(rgba[lOff], rgba[lOff + 1], rgba[lOff + 2], rgba[lOff + 3])
        const lumR = premultipliedLuminanceOverWhite(rgba[rOff], rgba[rOff + 1], rgba[rOff + 2], rgba[rOff + 3])
        const lumU = premultipliedLuminanceOverWhite(rgba[uOff], rgba[uOff + 1], rgba[uOff + 2], rgba[uOff + 3])
        const lumD = premultipliedLuminanceOverWhite(rgba[dOff], rgba[dOff + 1], rgba[dOff + 2], rgba[dOff + 3])
        const gx = Math.abs(lumR - lumL)
        const gy = Math.abs(lumD - lumU)
        horizEdgeSum += gx
        vertEdgeSum += gy
        bandEdge[band] += (gx + gy) * 0.5
        const lap = lumL + lumR + lumU + lumD - 4 * lum
        laplacianSum += lap
        laplacianSq += lap * lap
        laplacianN++
      }
    }
  }

  function percentile(fraction) {
    const target = sampled * fraction
    let acc = 0
    for (let i = 0; i < 256; i++) {
      acc += histogram[i]
      if (acc >= target) return i
    }
    return 255
  }

  const p05 = percentile(0.05)
  const p50 = percentile(0.5)
  const p95 = percentile(0.95)
  const lapMean = laplacianN > 0 ? laplacianSum / laplacianN : 0
  const lapVariance = laplacianN > 0 ? Math.max(0, laplacianSq / laplacianN - lapMean * lapMean) : 0
  const edgeRatio = vertEdgeSum > 0 ? horizEdgeSum / vertEdgeSum : 1

  const bands = []
  for (let b = 0; b < bandCount; b++) {
    const n = Math.max(1, bandCountArr[b])
    const inkRatio = bandInk[b] / n
    const whiteRatio = bandWhite[b] / n
    const edgeEnergy = bandEdge[b] / n
    bands.push({
      index: b,
      yStart: round4(b / bandCount),
      yEnd: round4((b + 1) / bandCount),
      inkRatio: round4(inkRatio),
      whiteRatio: round4(whiteRatio),
      edgeEnergy: round2(edgeEnergy),
      isGutter: whiteRatio >= 0.92 && inkRatio <= 0.015 && edgeEnergy < 4,
    })
  }

  const tiles = []
  for (let tr = 0; tr < tileRows; tr++) {
    for (let tc = 0; tc < tileCols; tc++) {
      const idx = tr * tileCols + tc
      const n = tileN[idx]
      tiles.push({
        col: tc,
        row: tr,
        meanLuminance: n > 0 ? round2(tileSum[idx] / n) : 255,
        minLuminance: n > 0 ? tileMin[idx] : 255,
        maxLuminance: n > 0 ? tileMax[idx] : 255,
        inkRatio: n > 0 ? round4(tileInk[idx] / n) : 0,
      })
    }
  }

  return {
    width,
    height,
    stride,
    sampledPixels: sampled,
    ocrQuality: {
      sharpnessScore: round2(Math.sqrt(lapVariance)),
      contrastSpread: p95 - p05,
      p05,
      p50,
      p95,
      shadowClipRatio: round4(shadowClip / Math.max(1, sampled)),
      highlightClipRatio: round4(highlightClip / Math.max(1, sampled)),
      hvEdgeRatio: round4(edgeRatio),
      lowContrastWarning: p95 - p05 < 60,
      blurWarning: laplacianN > 16 && Math.sqrt(lapVariance) < 12,
    },
    bands,
    tiles,
    tileCols,
    tileRows,
  }
}

export function shouldUseNativeRegionAnalysis(width, height) {
  return width * height >= REGION_ANALYSIS_NATIVE_PIXEL_THRESHOLD
}
