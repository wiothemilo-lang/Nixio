import { filenameStem } from "./io.js"
import { loadPersonalPreferences } from "./personal-preferences.js"

// Single source of truth for every canvas this module allocates: browsers reject
// canvases wider/taller than 16384px, and Nixio's single-page budget is 25 MP.
export const CANVAS_LIMITS = Object.freeze({
  maxEdge: 16_384,
  maxPixels: 25_000_000,
})
// Splitting beyond this many strips means the pages are pathologically tall or differ
// wildly in width; stop before encoding hundreds of canvases.
const MAX_STITCH_CHUNKS = 32
// Band cap for native C# streaming (~8 MiB RGBA per band) so neither JS nor C# holds a full strip.
const NATIVE_BAND_PIXELS = 2_000_000
const PNG_SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10]
// Gutter detection runs on a probe that is bounded in both dimensions so very
// tall/narrow pages never allocate an image-sized canvas.
const PROBE_MAX_WIDTH = 512
const PROBE_MAX_HEIGHT = 4096
const MIN_SLICE_SOURCE_PX = 16
// Algorithmic floors in the units of the supplied pixel buffer. They are deliberately
// small so callers working in downscaled probe pixels keep their requested heights.
const MIN_TARGET_ROWS = 4
const MIN_SLICE_ROWS = 2
const MIN_WINDOW_ROWS = 2

function positiveNumber(value, fallback) {
  const number = Number(value)
  return Number.isFinite(number) && number > 0 ? number : fallback
}

function imageSize(page) {
  const width = Math.floor(Number(page?.image?.naturalWidth))
  const height = Math.floor(Number(page?.image?.naturalHeight))
  return Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0
    ? { width, height }
    : null
}

function maxCanvasHeight(width) {
  return Math.min(CANVAS_LIMITS.maxEdge, Math.floor(CANVAS_LIMITS.maxPixels / width))
}

function boundedBands(totalHeight, bandHeight) {
  const parts = Math.ceil(totalHeight / bandHeight)
  const bands = []
  for (let part = 0; part < parts; part++) {
    bands.push([
      Math.floor((totalHeight * part) / parts),
      Math.floor((totalHeight * (part + 1)) / parts),
    ])
  }
  return bands
}

function parseHexRgb(color) {
  if (typeof color !== "string") return null
  const hex = color.trim()
  if (/^#[0-9a-f]{6}$/i.test(hex)) {
    return [
      parseInt(hex.slice(1, 3), 16),
      parseInt(hex.slice(3, 5), 16),
      parseInt(hex.slice(5, 7), 16),
    ]
  }
  if (/^#[0-9a-f]{3}$/i.test(hex)) {
    return [
      parseInt(hex[1] + hex[1], 16),
      parseInt(hex[2] + hex[2], 16),
      parseInt(hex[3] + hex[3], 16),
    ]
  }
  return null
}

function isPngBytes(bytes) {
  if (!bytes || bytes.byteLength < PNG_SIGNATURE.length) return false
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (bytes[i] !== PNG_SIGNATURE[i]) return false
  }
  return true
}

function resolveNativeWebtoon(native, preferences) {
  const engine = native === undefined ? globalThis.khungThoaiDesktop?.native : native
  if (!engine) return null
  const prefs = preferences ?? loadPersonalPreferences()
  return prefs?.processingEngine === "worker" ? null : engine
}

export function computeSourceBandRange(destRowStart, destRowCount, fullSourceHeight, fullDestHeight) {
  if (fullSourceHeight === fullDestHeight) {
    return { sourceRowStart: destRowStart, sourceHeight: destRowCount }
  }
  const scaleY = fullSourceHeight / fullDestHeight
  const first = scaleY > 1
    ? Math.max(0, Math.floor(destRowStart * scaleY))
    : Math.max(0, Math.floor(Math.max(0, (destRowStart + 0.5) * scaleY - 0.5)))
  const last = scaleY > 1
    ? Math.min(fullSourceHeight - 1, Math.ceil((destRowStart + destRowCount) * scaleY) - 1)
    : Math.min(fullSourceHeight - 1, Math.ceil(Math.min(fullSourceHeight - 1, (destRowStart + destRowCount - 0.5) * scaleY - 0.5)))
  return { sourceRowStart: first, sourceHeight: Math.max(1, last - first + 1) }
}

function readSourceBandRgba(bandCanvas, image, sourceY, sourceWidth, sourceHeight) {
  bandCanvas.width = sourceWidth
  bandCanvas.height = sourceHeight
  const ctx = bandCanvas.getContext("2d", { willReadFrequently: true })
  ctx.clearRect?.(0, 0, sourceWidth, sourceHeight)
  ctx.drawImage(image, 0, sourceY, sourceWidth, sourceHeight, 0, 0, sourceWidth, sourceHeight)
  return ctx.getImageData(0, 0, sourceWidth, sourceHeight).data
}

async function stitchChunkNative(chunk, width, bgRgb, native) {
  const begin = await native("webtoon", {
    action: "stream_begin",
    width,
    height: chunk.height,
    background: bgRgb,
  })
  const sessionId = begin?.result?.sessionId
  if (!sessionId) throw new Error("Native webtoon stream_begin failed.")
  const bandCanvas = document.createElement("canvas")
  try {
    for (const item of chunk.items) {
      const scaleY = item.sourceHeight / item.height
      const maxRowsByDest = Math.floor(NATIVE_BAND_PIXELS / Math.max(width, item.sourceWidth))
      const maxRowsBySource = scaleY > 1 ? Math.floor(NATIVE_BAND_PIXELS / (item.sourceWidth * scaleY)) : maxRowsByDest
      const maxDestRows = Math.max(1, Math.min(maxRowsByDest, maxRowsBySource))
      for (let dy = 0; dy < item.height; dy += maxDestRows) {
        const destRowCount = Math.min(maxDestRows, item.height - dy)
        const { sourceRowStart, sourceHeight } = computeSourceBandRange(dy, destRowCount, item.sourceHeight, item.height)
        const bandPixels = readSourceBandRgba(bandCanvas, item.page.image, item.sourceY + sourceRowStart, item.sourceWidth, sourceHeight)
        await native("webtoon", {
          action: "stream_band",
          sessionId,
          sourceWidth: item.sourceWidth,
          sourceHeight,
          fullSourceHeight: item.sourceHeight,
          sourceRowStart,
          fullDestHeight: item.height,
          destRowStart: dy,
          destRowCount,
        }, bandPixels)
      }
    }
    const finish = await native("webtoon", { action: "stream_finish", sessionId })
    if (!isPngBytes(finish?.data)) throw new Error("Invalid PNG returned by native webtoon stitch.")
    return finish.data
  } catch (error) {
    await native("webtoon", { action: "stream_cancel", sessionId }).catch(() => {})
    throw error
  } finally {
    bandCanvas.width = bandCanvas.height = 1
  }
}

async function sliceBandNative(image, width, top, sliceH, native) {
  const bandCanvas = document.createElement("canvas")
  try {
    if (width * sliceH <= NATIVE_BAND_PIXELS) {
      const pixels = readSourceBandRgba(bandCanvas, image, top, width, sliceH)
      const reply = await native("webtoon", { action: "encode_png", width, height: sliceH }, pixels)
      if (!isPngBytes(reply?.data)) throw new Error("Invalid PNG returned by native webtoon slice.")
      return reply.data
    }
    const begin = await native("webtoon", { action: "stream_begin", width, height: sliceH })
    const sessionId = begin?.result?.sessionId
    if (!sessionId) throw new Error("Native webtoon stream_begin failed.")
    try {
      const bandRows = Math.max(1, Math.floor(NATIVE_BAND_PIXELS / width))
      for (let dy = 0; dy < sliceH; dy += bandRows) {
        const rows = Math.min(bandRows, sliceH - dy)
        const pixels = readSourceBandRgba(bandCanvas, image, top + dy, width, rows)
        await native("webtoon", {
          action: "stream_band",
          sessionId,
          sourceWidth: width,
          sourceHeight: rows,
          fullSourceHeight: rows,
          sourceRowStart: 0,
          fullDestHeight: rows,
          destRowStart: 0,
          destRowCount: rows,
        }, pixels)
      }
      const finish = await native("webtoon", { action: "stream_finish", sessionId })
      if (!isPngBytes(finish?.data)) throw new Error("Invalid PNG returned by native webtoon slice.")
      return finish.data
    } catch (error) {
      await native("webtoon", { action: "stream_cancel", sessionId }).catch(() => {})
      throw error
    }
  } finally {
    bandCanvas.width = bandCanvas.height = 1
  }
}

/**
 * Finds clean horizontal cut positions (in image pixels) along flat/empty gutters
 * so long webtoon/manhwa strips are sliced without cutting through speech bubbles or artwork.
 *
 * `targetHeight`, `minSliceHeight` and `searchWindow` are interpreted in pixels of the
 * supplied buffer, so callers may pass values already scaled for a smaller probe.
 */
export function findSmartSliceCuts(
  pixels,
  width,
  height,
  { targetHeight = 1600, minSliceHeight = 500, searchWindow = 320 } = {},
) {
  if (!pixels || !Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return []
  if (pixels.length < width * height * 4) return []
  const target = Math.max(MIN_TARGET_ROWS, Math.round(positiveNumber(targetHeight, 1600)))
  const minH = Math.min(
    target,
    Math.max(MIN_SLICE_ROWS, Math.round(positiveNumber(minSliceHeight, Math.round(target * 0.45)))),
  )
  if (height <= target + minH * 0.35) {
    return [{ top: 0, bottom: height, height }]
  }

  // Compute per-row edge + variance energy (flat gutters have energy near 0).
  const strideX = Math.max(1, Math.floor(width / 256))
  const rowEnergy = new Float32Array(height)
  for (let y = 0; y < height; y++) {
    const rowOff = y * width * 4
    let prevLuma = -1
    let diffSum = 0
    let lumaSum = 0
    let lumaSqSum = 0
    let samples = 0
    for (let x = 0; x < width; x += strideX) {
      const o = rowOff + x * 4
      const luma = (pixels[o] * 77 + pixels[o + 1] * 150 + pixels[o + 2] * 29) >> 8
      if (prevLuma >= 0) diffSum += Math.abs(luma - prevLuma)
      prevLuma = luma
      lumaSum += luma
      lumaSqSum += luma * luma
      samples++
    }
    if (samples > 1) {
      const mean = lumaSum / samples
      const variance = Math.max(0, lumaSqSum / samples - mean * mean)
      const avgEdge = diffSum / (samples - 1)
      rowEnergy[y] = avgEdge * 2.0 + Math.sqrt(variance)
    }
  }

  // 5-row vertical smoothing so a 1px horizontal line gap inside text is not treated as a gutter.
  const smooth = new Float32Array(height)
  for (let y = 0; y < height; y++) {
    let sum = 0
    let count = 0
    for (let dy = -2; dy <= 2; dy++) {
      const ny = y + dy
      if (ny >= 0 && ny < height) {
        sum += rowEnergy[ny]
        count++
      }
    }
    smooth[y] = sum / Math.max(1, count)
  }

  const slices = []
  let top = 0
  const window = Math.max(MIN_WINDOW_ROWS, Math.round(positiveNumber(searchWindow, Math.round(target * 0.25))))

  while (top < height) {
    const remaining = height - top
    if (remaining <= target + minH * 0.35) {
      slices.push({ top, bottom: height, height: remaining })
      break
    }
    const ideal = top + target
    const lo = Math.max(top + minH, ideal - window)
    const hi = Math.min(height - minH, ideal + window)
    if (hi <= lo) {
      const cut = Math.min(height, ideal)
      slices.push({ top, bottom: cut, height: cut - top })
      top = cut
      continue
    }
    let bestY = ideal
    let bestScore = Infinity
    for (let y = lo; y <= hi; y++) {
      // Combine gutter energy with a tiny tie-breaker preferring proximity to ideal height.
      const distPenalty = (Math.abs(y - ideal) / Math.max(1, window)) * 0.35
      const score = smooth[y] + distPenalty
      if (score < bestScore) {
        bestScore = score
        bestY = y
      }
    }
    slices.push({ top, bottom: bestY, height: bestY - top })
    top = bestY
  }

  return slices
}

/**
 * Smart-slices a single tall webtoon page into clean PNG Files along detected empty gutters.
 *
 * Detection uses a bounded probe; requested heights stay in original image units and are
 * converted to probe rows before the cut search so wide pages are not sliced too tall. The
 * target height falls back to the active export profile, so a platform's slice height drives
 * the dialog instead of a hard-coded number.
 */
export async function smartSlicePageImage(page, { targetHeight, profile, native, preferences } = {}) {
  const img = page?.image
  const width = Math.floor(Number(img?.naturalWidth))
  const height = Math.floor(Number(img?.naturalHeight))
  if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
    throw new Error("Trang không có ảnh hợp lệ để cắt.")
  }
  const maxSliceHeight = maxCanvasHeight(width)
  if (width > CANVAS_LIMITS.maxEdge || maxSliceHeight < 1) {
    throw new Error(
      `Kích thước ảnh (${width} px) vượt giới hạn canvas ${CANVAS_LIMITS.maxEdge} px / ${CANVAS_LIMITS.maxPixels} điểm ảnh để cắt.`,
    )
  }
  const requestedTarget = Number(targetHeight ?? profile?.maxSliceHeight)
  const target = Math.max(1, Math.round(Number.isFinite(requestedTarget) && requestedTarget > 0 ? requestedTarget : 1600))
  const sliceTarget = Math.min(target, maxSliceHeight)

  // Bound the probe on both axes; track the real vertical ratio when the page is taller
  // than the cap (the horizontal ratio may also exceed 1 for degenerate narrow pages).
  const probeW = Math.max(16, Math.min(width, PROBE_MAX_WIDTH))
  const probeH = Math.min(PROBE_MAX_HEIGHT, Math.max(16, Math.round((height * probeW) / width)))
  const scaleY = probeH / height
  const probeCanvas = document.createElement("canvas")
  probeCanvas.width = probeW
  probeCanvas.height = probeH
  const probeCtx = probeCanvas.getContext("2d", { willReadFrequently: true })
  probeCtx.drawImage(img, 0, 0, probeW, probeH)
  const probePixels = probeCtx.getImageData(0, 0, probeW, probeH).data

  const probeSlices = findSmartSliceCuts(probePixels, probeW, probeH, {
    targetHeight: Math.max(1, Math.round(sliceTarget * scaleY)),
    minSliceHeight: Math.max(1, Math.round(Math.max(300, sliceTarget * 0.4) * scaleY)),
    searchWindow: Math.max(1, Math.round(Math.max(120, sliceTarget * 0.25) * scaleY)),
  })

  // Map probe cuts back to source rows. Kept cuts are strictly increasing, so source
  // coverage stays contiguous, and slivers are merged instead of emitting tiny files.
  const needsBounding = height > maxSliceHeight
  const cuts = []
  if (probeSlices.length > 1) {
    let prevBottom = 0
    for (let i = 0; i < probeSlices.length; i++) {
      const isLast = i === probeSlices.length - 1
      const mapped = isLast ? height : Math.round(probeSlices[i].bottom / scaleY)
      const bottom = Math.min(height, Math.max(prevBottom, mapped))
      if (bottom <= prevBottom) continue
      if (!isLast && bottom - prevBottom < MIN_SLICE_SOURCE_PX) continue
      cuts.push(bottom)
      prevBottom = bottom
    }
    if (cuts.length > 1 && height - cuts[cuts.length - 2] < MIN_SLICE_SOURCE_PX) cuts.splice(cuts.length - 2, 1)
  }
  if (cuts.length <= 1 && needsBounding) cuts.splice(0, cuts.length, height)
  if (!cuts.length) return []

  // Bound every produced slice to the same canvas limits as stitched pages.
  const boundedCuts = []
  let bandTop = 0
  for (const bottom of cuts) {
    for (const [, bandBottom] of boundedBands(bottom - bandTop, maxSliceHeight)) {
      boundedCuts.push(bandTop + bandBottom)
    }
    bandTop = bottom
  }
  if (boundedCuts.length <= 1) return []

  const stem = filenameStem(page.name || "webtoon")
  const files = []
  let nativeRunner = resolveNativeWebtoon(native, preferences)
  let top = 0
  for (const bottom of boundedCuts) {
    const sliceH = bottom - top
    if (sliceH <= 0) continue
    if (sliceH > maxSliceHeight) {
      throw new Error(
        `Mảnh cắt ${width}×${sliceH} vượt giới hạn canvas ${CANVAS_LIMITS.maxEdge} px / ${CANVAS_LIMITS.maxPixels} điểm ảnh.`,
      )
    }
    const num = String(files.length + 1).padStart(2, "0")
    if (nativeRunner) {
      try {
        const png = await sliceBandNative(img, width, top, sliceH, nativeRunner)
        files.push(new File([png], `${stem}-${num}.png`, { type: "image/png" }))
        top = bottom
        continue
      } catch {
        // Older or unavailable native workers fall back cleanly to Canvas slicing.
        nativeRunner = null
      }
    }

    const canvas = document.createElement("canvas")
    canvas.width = width
    canvas.height = sliceH
    const ctx = canvas.getContext("2d")
    ctx.drawImage(img, 0, top, width, sliceH, 0, 0, width, sliceH)
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"))
    if (!blob) throw new Error("Không thể mã hóa mảnh ảnh đã cắt.")
    files.push(new File([blob], `${stem}-${num}.png`, { type: "image/png" }))
    top = bottom
  }
  return files
}

/**
 * Renders one planned export profile: every slice comes out at the profile's canvas width, scaled
 * from the source image, padded by the profile's safe margins and encoded with the profile's
 * format and quality. An optional sink is awaited before another slice is encoded. In sink mode
 * the returned array is empty, so the exporter never retains all the image blobs.
 */
export async function renderExportSlices(image, plan, { background = "#ffffff", onSlice, writeSlice } = {}) {
  const profile = plan?.profile
  if (!profile?.format || !Array.isArray(plan?.slices) || !plan.slices.length) {
    throw new Error("Kế hoạch xuất theo hồ sơ không hợp lệ.")
  }
  // The caller may hand over an HTMLImageElement (natural size) or an ImageBitmap (width and
  // height only), because the exporter decodes the composed page with createImageBitmap.
  const width = Math.floor(Number(image?.naturalWidth ?? image?.width))
  const height = Math.floor(Number(image?.naturalHeight ?? image?.height))
  if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
    throw new Error("Trang không có ảnh hợp lệ để xuất theo hồ sơ.")
  }
  // The plan is made from this image's size, so a plan that runs past it would cut the wrong rows.
  for (const slice of plan.slices) {
    if (slice.sourceY < 0 || slice.sourceY + slice.sourceHeight > height) {
      throw new Error(`Kế hoạch xuất theo hồ sơ "${profile.name}" không khớp ảnh ${width}×${height}.`)
    }
  }
  const mime = profile.format === "jpeg" ? "image/jpeg" : "image/png"
  const quality = profile.format === "jpeg" ? profile.quality : undefined
  const files = []
  for (const slice of plan.slices) {
    const canvas = document.createElement("canvas")
    canvas.width = slice.canvasWidth
    canvas.height = slice.canvasHeight
    const context = canvas.getContext("2d")
    if (profile.format === "jpeg") {
      context.fillStyle = background
      context.fillRect(0, 0, canvas.width, canvas.height)
    }
    context.drawImage(
      image,
      0,
      slice.sourceY,
      width,
      slice.sourceHeight,
      slice.destX,
      slice.destY,
      slice.destWidth,
      slice.destHeight,
    )
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, mime, quality))
    if (!blob) throw new Error(`Không thể mã hóa mảnh ${slice.fileName}.`)
    const file = new File([blob], slice.fileName, { type: mime })
    const report = {
      index: slice.index,
      total: plan.slices.length,
      order: slice.order,
      fileName: slice.fileName,
      width: canvas.width,
      height: canvas.height,
    }
    if (writeSlice) {
      canvas.width = canvas.height = 1
      await writeSlice(file)
    } else files.push(file)
    onSlice?.(report)
  }
  return files
}

/**
 * Plans bounded vertical stitch chunks: every chunk stays within the canvas dimension
 * cap and the configured pixel budget, and a page taller than one chunk is split into
 * balanced, contiguous source bands instead of being forced into one oversized canvas.
 */
export function planVerticalStitch(pages, { maxPixels = CANVAS_LIMITS.maxPixels } = {}) {
  if (!Array.isArray(pages) || pages.length < 2) {
    throw new Error("Cần chọn ít nhất 2 trang để ghép dọc.")
  }
  const requestedPixels = Number(maxPixels)
  if (!Number.isFinite(requestedPixels) || requestedPixels < 1) {
    throw new Error("Giới hạn điểm ảnh khi ghép dọc không hợp lệ.")
  }
  const pixelLimit = Math.min(Math.floor(requestedPixels), CANVAS_LIMITS.maxPixels)

  const sources = pages.map((page) => {
    const size = imageSize(page)
    if (!size) throw new Error("Trang không có kích thước ảnh hợp lệ để ghép.")
    return { page, ...size }
  })

  // Preserve the legacy common width, but cap it at the canvas limit and downscale
  // proportionally when a source is wider than any canvas can be.
  const sourceWidth = sources.reduce((widest, source) => Math.max(widest, source.width), 0)
  const width = Math.min(sourceWidth, CANVAS_LIMITS.maxEdge)
  if (width > pixelLimit) {
    throw new Error(`Giới hạn điểm ảnh (${pixelLimit} px) nhỏ hơn chiều rộng ảnh ghép (${width} px).`)
  }
  const rowLimit = Math.min(CANVAS_LIMITS.maxEdge, Math.floor(pixelLimit / width))
  const scaledRows = sources.reduce(
    (total, source) => total + Math.max(1, Math.round((source.height * width) / source.width)),
    0,
  )
  if (Math.ceil(scaledRows / rowLimit) > MAX_STITCH_CHUNKS) {
    throw tooManyStitchChunks(Math.ceil(scaledRows / rowLimit))
  }

  const pieces = []
  for (const source of sources) {
    const totalHeight = Math.max(1, Math.round((source.height * width) / source.width))
    for (const [destTop, destBottom] of boundedBands(totalHeight, rowLimit)) {
      const sourceTop = Math.floor((source.height * destTop) / totalHeight)
      const sourceBottom = Math.floor((source.height * destBottom) / totalHeight)
      pieces.push({
        page: source.page,
        sourceY: sourceTop,
        sourceWidth: source.width,
        sourceHeight: Math.max(1, sourceBottom - sourceTop),
        height: destBottom - destTop,
      })
    }
  }

  const chunks = []
  let current = []
  let currentHeight = 0
  for (const piece of pieces) {
    if (current.length && currentHeight + piece.height > rowLimit) {
      chunks.push({ height: currentHeight, items: current })
      current = []
      currentHeight = 0
    }
    current.push({ ...piece, destY: currentHeight })
    currentHeight += piece.height
  }
  if (current.length) chunks.push({ height: currentHeight, items: current })
  if (chunks.length > MAX_STITCH_CHUNKS) throw tooManyStitchChunks(chunks.length)

  return { width, rowLimit, chunks }
}

function tooManyStitchChunks(count) {
  return new Error(
    `Cần ${count} mảnh ghép, vượt giới hạn ${MAX_STITCH_CHUNKS} mảnh. Hãy chọn các trang có chiều rộng gần nhau hoặc ghép ít trang hơn.`,
  )
}

/**
 * Stitches a sequence of pages vertically into one or more PNG Files. Every chunk is
 * bounded by the 16384px canvas dimension and the configured pixel budget; pages that
 * cannot fit one chunk are split into balanced bands without changing aspect ratio.
 * `maxPages` optionally caps the output against the caller's remaining project pages.
 */
export async function stitchPagesVertically(
  pages,
  { maxPixels = CANVAS_LIMITS.maxPixels, background = "#ffffff", maxPages, native, preferences } = {},
) {
  const { width, chunks } = planVerticalStitch(pages, { maxPixels })
  if (maxPages !== undefined) {
    const pageBudget = Math.floor(Number(maxPages))
    if (!Number.isFinite(pageBudget) || pageBudget < 0) {
      throw new Error("Giới hạn số trang sau khi ghép không hợp lệ.")
    }
    if (chunks.length > pageBudget) {
      throw new Error(
        `Ghép dọc sẽ tạo ${chunks.length} trang, vượt giới hạn còn lại ${pageBudget} trang. Hãy chọn ít trang hơn hoặc thu hẹp khoảng ghép.`,
      )
    }
  }
  const baseStem = filenameStem(pages[0].name || "webtoon")
  const bgRgb = parseHexRgb(background)
  let nativeRunner = bgRgb ? resolveNativeWebtoon(native, preferences) : null
  const files = []
  for (let c = 0; c < chunks.length; c++) {
    const chunk = chunks[c]
    const suffix = chunks.length > 1 ? `-ghep-${String(c + 1).padStart(2, "0")}` : "-ghep"
    if (nativeRunner) {
      try {
        const png = await stitchChunkNative(chunk, width, bgRgb, nativeRunner)
        files.push(new File([png], `${baseStem}${suffix}.png`, { type: "image/png" }))
        continue
      } catch {
        // Older or unavailable native workers fall back cleanly to Canvas stitching.
        nativeRunner = null
      }
    }
    const canvas = document.createElement("canvas")
    canvas.width = width
    canvas.height = chunk.height
    const ctx = canvas.getContext("2d")
    ctx.fillStyle = background
    ctx.fillRect(0, 0, width, chunk.height)
    for (const item of chunk.items) {
      ctx.drawImage(
        item.page.image,
        0,
        item.sourceY,
        item.sourceWidth,
        item.sourceHeight,
        0,
        item.destY,
        width,
        item.height,
      )
    }
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"))
    if (!blob) throw new Error("Không thể tạo ảnh sau khi ghép dọc.")
    files.push(new File([blob], `${baseStem}${suffix}.png`, { type: "image/png" }))
  }
  return files
}
