// Pure QA pixel metrics reference implementation shared with native/QaMetrics.cs and image-worker.js.
// Uses deterministic integer luminance composited over white so JS, Web Worker and C# produce
// identical metrics on alpha, partial transparency, screentones and edge ROIs.

export const QA_METRICS_MAX_ROIS = 256
export const QA_METRICS_MAX_PIXELS = 28_000_000
export const QA_METRICS_NATIVE_PIXEL_THRESHOLD = 4_000_000
export const QA_METRICS_NATIVE_ROI_THRESHOLD = 32

const DEFAULT_BORDER_PAD = 3
const DEFAULT_MAX_SAMPLES_PER_AXIS = 64
const DARK_INK_THRESHOLD = 90
const LIGHT_PAPER_THRESHOLD = 210

function clampInt(value, min, max, fallback = min) {
  const v = typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : fallback
  return Math.max(min, Math.min(max, v))
}

// Deterministic integer BT.601 luminance composited over opaque white background (0..255).
export function premultipliedLuminanceOverWhite(r, g, b, a) {
  const lum = (r * 77 + g * 150 + b * 29 + 128) >> 8
  if (a >= 255) return lum
  if (a <= 0) return 255
  return Math.trunc((lum * a + 255 * (255 - a) + 127) / 255)
}

export function validateQaDimensions(width, height, byteLength) {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
    throw new RangeError("Invalid RGBA image dimensions.")
  }
  const pixels = width * height
  if (pixels > QA_METRICS_MAX_PIXELS || pixels * 4 !== byteLength) {
    throw new RangeError("Invalid RGBA image buffer size.")
  }
}

// Normalizes either normalized [0..1] or pixel-space ROIs into clipped integer pixel rectangles.
export function normalizeQaRoi(roi, width, height, index = 0) {
  const id = typeof roi?.id === "string" && roi.id.trim() ? roi.id.trim().slice(0, 120) : `roi-${index}`
  const space = roi?.space === "pixels" ? "pixels" : "normalized"
  const rx = roi?.x
  const ry = roi?.y
  const rw = roi?.w
  const rh = roi?.h
  if (![rx, ry, rw, rh].every((v) => typeof v === "number" && Number.isFinite(v)) || rw <= 0 || rh <= 0) {
    return { id, x: 0, y: 0, w: 0, h: 0, valid: false }
  }
  const rawX = space === "pixels" ? Math.floor(rx) : Math.floor(rx * width)
  const rawY = space === "pixels" ? Math.floor(ry) : Math.floor(ry * height)
  const rawRight = space === "pixels" ? Math.ceil(rx + rw) : Math.ceil((rx + rw) * width)
  const rawBottom = space === "pixels" ? Math.ceil(ry + rh) : Math.ceil((ry + rh) * height)
  const x = clampInt(rawX, 0, width)
  const y = clampInt(rawY, 0, height)
  const right = clampInt(rawRight, 0, width)
  const bottom = clampInt(rawBottom, 0, height)
  const w = Math.max(0, right - x)
  const h = Math.max(0, bottom - y)
  return { id, x, y, w, h, valid: w >= 2 && h >= 2 }
}

export function validateQaRois(rois, width, height) {
  if (!Array.isArray(rois)) throw new TypeError("ROIs must be an array.")
  if (rois.length > QA_METRICS_MAX_ROIS) {
    throw new RangeError(`ROI count exceeds maximum of ${QA_METRICS_MAX_ROIS}.`)
  }
  return rois.map((roi, index) => normalizeQaRoi(roi, width, height, index))
}

function round1(value) {
  return Math.round(value * 10) / 10
}

function round4(value) {
  return Math.round(value * 10000) / 10000
}

export function computeQaPixelMetricsJs(rgba, width, height, rois, options = {}) {
  if (!(rgba instanceof Uint8Array || rgba instanceof Uint8ClampedArray)) {
    throw new TypeError("RGBA pixel buffer must be a typed byte array.")
  }
  validateQaDimensions(width, height, rgba.byteLength)
  const pad = clampInt(options.pad, 1, 16, DEFAULT_BORDER_PAD)
  const maxAxisSamples = clampInt(options.maxAxisSamples, 8, 128, DEFAULT_MAX_SAMPLES_PER_AXIS)
  const seamDeltaThreshold = Number.isFinite(options.seamDeltaThreshold) ? options.seamDeltaThreshold : 28
  const seamStdDevThreshold = Number.isFinite(options.seamStdDevThreshold) ? options.seamStdDevThreshold : 55
  const residueStdDevThreshold = Number.isFinite(options.residueStdDevThreshold) ? options.residueStdDevThreshold : 18
  const normalizedRois = validateQaRois(rois, width, height)

  const metrics = []
  let measuredRois = 0
  let incompleteRois = 0
  let maxBorderDelta = 0
  let maxInteriorStdDev = 0
  const flaggedRoiIds = []

  for (const roi of normalizedRois) {
    if (!roi.valid) {
      incompleteRois++
      metrics.push({
        id: roi.id,
        sampleCount: 0,
        ringSampleCount: 0,
        transparentRatio: 0,
        darkRatio: 0,
        lightRatio: 0,
        inkCount: 0,
        insideMean: 0,
        ringMean: 0,
        borderDelta: 0,
        interiorStdDev: 0,
        edgeResidual: 0,
        tonalMismatch: 0,
        screentoneScore: 0,
        residueFlag: false,
        seamFlag: false,
        confidence: 0,
        incomplete: true,
      })
      continue
    }

    const sx = Math.max(0, roi.x - pad)
    const sy = Math.max(0, roi.y - pad)
    const ex = Math.min(width, roi.x + roi.w + pad)
    const ey = Math.min(height, roi.y + roi.h + pad)
    const sw = ex - sx
    const sh = ey - sy
    const step = Math.max(1, Math.floor(Math.max(sw, sh) / maxAxisSamples))

    let insideSum = 0
    let insideSq = 0
    let insideN = 0
    let insideTransparent = 0
    let darkCount = 0
    let lightCount = 0
    let edgeSum = 0
    let edgeN = 0
    let ringSum = 0
    let ringSq = 0
    let ringN = 0
    let highFreqTransitions = 0
    let highFreqPairs = 0

    const rxEnd = roi.x + roi.w
    const ryEnd = roi.y + roi.h

    for (let gy = sy; gy < ey; gy += step) {
      const rowBase = gy * width
      let prevInsideLum = -1
      for (let gx = sx; gx < ex; gx += step) {
        const offset = (rowBase + gx) * 4
        const a = rgba[offset + 3]
        const lum = premultipliedLuminanceOverWhite(rgba[offset], rgba[offset + 1], rgba[offset + 2], a)
        const inside = gx >= roi.x && gx < rxEnd && gy >= roi.y && gy < ryEnd
        if (inside) {
          insideSum += lum
          insideSq += lum * lum
          insideN++
          if (a === 0) insideTransparent++
          if (lum < DARK_INK_THRESHOLD) darkCount++
          if (lum > LIGHT_PAPER_THRESHOLD) lightCount++
          if (prevInsideLum >= 0) {
            const diff = Math.abs(lum - prevInsideLum)
            highFreqPairs++
            if (diff >= 24) highFreqTransitions++
          }
          prevInsideLum = lum
          const onBoundary = gx - roi.x < step || rxEnd - 1 - gx < step || gy - roi.y < step || ryEnd - 1 - gy < step
          if (onBoundary) {
            const nx = Math.min(width - 1, gx + 1)
            const ny = Math.min(height - 1, gy + 1)
            const noffX = (rowBase + nx) * 4
            const noffY = (ny * width + gx) * 4
            const lumX = premultipliedLuminanceOverWhite(rgba[noffX], rgba[noffX + 1], rgba[noffX + 2], rgba[noffX + 3])
            const lumY = premultipliedLuminanceOverWhite(rgba[noffY], rgba[noffY + 1], rgba[noffY + 2], rgba[noffY + 3])
            edgeSum += Math.abs(lum - lumX) + Math.abs(lum - lumY)
            edgeN++
          }
        } else {
          prevInsideLum = -1
          ringSum += lum
          ringSq += lum * lum
          ringN++
        }
      }
    }

    if (insideN === 0) {
      incompleteRois++
      metrics.push({
        id: roi.id,
        sampleCount: 0,
        ringSampleCount: ringN,
        transparentRatio: 0,
        darkRatio: 0,
        lightRatio: 0,
        inkCount: 0,
        insideMean: 0,
        ringMean: 0,
        borderDelta: 0,
        interiorStdDev: 0,
        edgeResidual: 0,
        tonalMismatch: 0,
        screentoneScore: 0,
        residueFlag: false,
        seamFlag: false,
        confidence: 0,
        incomplete: true,
      })
      continue
    }

    const insideMean = insideSum / insideN
    const insideVar = Math.max(0, insideSq / insideN - insideMean * insideMean)
    const interiorStdDev = Math.sqrt(insideVar)
    const hasRing = ringN > 0
    const ringMean = hasRing ? ringSum / ringN : insideMean
    const ringVar = hasRing ? Math.max(0, ringSq / ringN - ringMean * ringMean) : 0
    const ringStdDev = Math.sqrt(ringVar)
    const borderDelta = hasRing ? Math.abs(insideMean - ringMean) : 0
    const edgeResidual = edgeN > 0 ? edgeSum / (edgeN * 2) : 0
    const tonalMismatch = hasRing ? Math.abs(interiorStdDev - ringStdDev) : 0
    const transparentRatio = insideTransparent / insideN
    const darkRatio = darkCount / insideN
    const lightRatio = lightCount / insideN
    const screentoneScore = highFreqPairs > 0 ? highFreqTransitions / highFreqPairs : 0
    const allTransparent = transparentRatio >= 0.999
    const incomplete = allTransparent || !hasRing

    // Confidence degrades when the ROI has few samples, missing border ring, full transparency,
    // or heavy high-frequency screentone (which mimics dark residue/variance).
    let confidence = Math.min(1, insideN / 64)
    if (!hasRing) confidence *= 0.5
    if (allTransparent) confidence = 0
    else if (screentoneScore > 0.35) confidence *= Math.max(0.35, 1 - (screentoneScore - 0.35))

    const residueFlag = !allTransparent && interiorStdDev >= residueStdDevThreshold &&
      lightRatio > 0.7 && darkCount >= 3 && darkRatio < 0.18
    const seamFlag = !allTransparent && hasRing &&
      (borderDelta >= seamDeltaThreshold || interiorStdDev >= seamStdDevThreshold)

    if (incomplete) incompleteRois++
    else measuredRois++

    const roundedDelta = round1(borderDelta)
    const roundedStd = round1(interiorStdDev)
    if (roundedDelta > maxBorderDelta) maxBorderDelta = roundedDelta
    if (roundedStd > maxInteriorStdDev) maxInteriorStdDev = roundedStd
    if (residueFlag || seamFlag) flaggedRoiIds.push(roi.id)

    metrics.push({
      id: roi.id,
      sampleCount: insideN,
      ringSampleCount: ringN,
      transparentRatio: round4(transparentRatio),
      darkRatio: round4(darkRatio),
      lightRatio: round4(lightRatio),
      inkCount: darkCount,
      insideMean: round1(insideMean),
      ringMean: round1(ringMean),
      borderDelta: roundedDelta,
      interiorStdDev: roundedStd,
      edgeResidual: round1(edgeResidual),
      tonalMismatch: round1(tonalMismatch),
      screentoneScore: round4(screentoneScore),
      residueFlag,
      seamFlag,
      confidence: round4(confidence),
      incomplete,
    })
  }

  return {
    width,
    height,
    metrics,
    aggregate: {
      totalRois: normalizedRois.length,
      measuredRois,
      incompleteRois,
      maxBorderDelta,
      maxInteriorStdDev,
      flaggedRoiIds,
    },
  }
}

// Measured on Intel i5-5200U / 8 GB: subsampled QA ROIs run faster in JS/Worker than copying
// a 24 MB RGBA page over KTR1; route to C# only for dense large-batch ROI scans where native
// parallelism pays off, while still keeping native available via explicit forceNative.
export function shouldUseNativeQaMetrics(width, height, roiCount, options = {}) {
  const maxAxis = Number(options.maxAxisSamples ?? DEFAULT_MAX_SAMPLES_PER_AXIS)
  return width * height >= 4_000_000 && roiCount >= 32 && maxAxis >= 128
}
