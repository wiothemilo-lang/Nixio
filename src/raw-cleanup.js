import { desktop } from "./native.js"
import { rankFilter } from "./rank-filter.js"

export const despeckleRadiusLimit = 3

export function despeckleRadius(value) {
  const radius = Number(value)
  return Number.isFinite(radius) ? Math.min(Math.max(Math.round(radius), 0), despeckleRadiusLimit) : 0
}

// The dialog's strength control is a percentage. `Number(undefined)` and `Number("")` are numbers
// rather than nullish values, so a field that is missing or empty has to be recognised here: a NaN
// strength reaches `cleanRawPixels` and turns the whole page into NaN pixels.
export function cleanupStrengthPercent(value, fallback = 70) {
  if (value === undefined || value === null || value === "") return fallback
  const percent = Number(value)
  return Number.isFinite(percent) ? percent : fallback
}

// Optional median pass for dust and scanner speckle. It runs last, on the output of any engine
// (the native worker does not know it), and radius 0 returns the input result untouched.
export function despeckleResult(result, width, height, radius) {
  const reach = despeckleRadius(radius)
  if (!reach) return result
  const data = rankFilter(result.data, width, height, { radius: reach, shape: "disc", percentile: 50 })
  return { ...result, data }
}

/**
 * Pure-JS fallback of Smart Manga Raw Page Cleanup (Auto Levels + Edge-Preserving
 * Bilateral Denoise + Gentle Unsharp Mask), matching native/RawCleanup.cs.
 */
export function cleanRawPixels(rgba, width, height, options = {}) {
  return despeckleResult(cleanRawCore(rgba, width, height, options), width, height, options?.despeckle)
}

function cleanRawCore(rgba, width, height, { strength = 0.7, denoise = true, sharpen = true } = {}) {
  const pixelCount = width * height
  if (!rgba || rgba.length !== pixelCount * 4 || pixelCount <= 0) {
    throw new Error("Dữ liệu ảnh không hợp lệ để làm sạch raw.")
  }
  const requested = Number(strength ?? 0.7)
  const s = Number.isFinite(requested) ? Math.min(1, Math.max(0, requested)) : 0.7
  const out = new Uint8ClampedArray(rgba)

  // 1. Luminance + per-channel histograms & near-grayscale detection.
  const histL = new Int32Array(256)
  const histR = new Int32Array(256)
  const histG = new Int32Array(256)
  const histB = new Int32Array(256)
  let visible = 0
  let lowSatCount = 0
  for (let i = 0; i < pixelCount; i++) {
    const o = i * 4
    if (!out[o + 3]) continue
    visible++
    const r = out[o], g = out[o + 1], b = out[o + 2]
    const luma = (r * 77 + g * 150 + b * 29) >> 8
    histL[luma]++
    histR[r]++
    histG[g]++
    histB[b]++
    const maxC = r > g ? (r > b ? r : b) : (g > b ? g : b)
    const minC = r < g ? (r < b ? r : b) : (g < b ? g : b)
    if (maxC - minC <= 26) lowSatCount++
  }

  const isMostlyGrayscale = lowSatCount > visible * 0.88
  if (!s || !visible) return { data: out, blackPoint: 0, whitePoint: 255, grayscale: isMostlyGrayscale }
  const blackTarget = Math.max(1, Math.floor(visible * (0.012 * s + 0.003)))
  const whiteTarget = Math.max(1, Math.floor(visible * (1 - (0.055 * s + 0.01))))

  const percentile = (hist, target) => {
    let acc = 0
    for (let i = 0; i < 256; i++) {
      acc += hist[i]
      if (acc >= target) return i
    }
    return 255
  }

  const buildLut = (lo, hi) => {
    lo = Math.min(lo, 68)
    hi = Math.max(hi, 185)
    if (hi - lo < 40) { lo = 0; hi = 255 }
    const lut = new Uint8Array(256)
    const span = hi - lo
    for (let i = 0; i < 256; i++) {
      const norm = Math.min(1, Math.max(0, (i - lo) / span))
      lut[i] = Math.round(norm * 255)
    }
    return lut
  }

  const low = percentile(histL, blackTarget)
  const high = percentile(histL, whiteTarget)
  // On mostly grayscale/sepia scans, stretch R/G/B independently to neutralize paper yellowing cleanly.
  const lutR = isMostlyGrayscale ? buildLut(percentile(histR, blackTarget), percentile(histR, whiteTarget)) : buildLut(low, high)
  const lutG = isMostlyGrayscale ? buildLut(percentile(histG, blackTarget), percentile(histG, whiteTarget)) : lutR
  const lutB = isMostlyGrayscale ? buildLut(percentile(histB, blackTarget), percentile(histB, whiteTarget)) : lutR

  for (let i = 0; i < pixelCount; i++) {
    const o = i * 4
    if (!out[o + 3]) continue
    out[o] = lutR[out[o]]
    out[o + 1] = lutG[out[o + 1]]
    out[o + 2] = lutB[out[o + 2]]
  }

  // 2. 3x3 edge-preserving bilateral denoise.
  if (denoise && s > 0.05) {
    const rangeSigma = 12 + 18 * s
    const invTwoSigmaSq = 1 / (2 * rangeSigma * rangeSigma)
    const src = new Uint8ClampedArray(out)
    for (let y = 1; y < height - 1; y++) {
      const row = y * width
      for (let x = 1; x < width - 1; x++) {
        const co = (row + x) * 4
        if (!src[co + 3]) continue
        const cr = src[co], cg = src[co + 1], cb = src[co + 2]
        let sr = 0, sg = 0, sb = 0, wSum = 0
        for (let dy = -1; dy <= 1; dy++) {
          const nRow = (y + dy) * width
          for (let dx = -1; dx <= 1; dx++) {
            const no = (nRow + x + dx) * 4
            if (!src[no + 3]) continue
            const nr = src[no], ng = src[no + 1], nb = src[no + 2]
            const dr = nr - cr, dg = ng - cg, db = nb - cb
            const distSq = (dr * dr + dg * dg + db * db) / 3
            const spatial = (dx === 0 && dy === 0) ? 1.5 : (dx === 0 || dy === 0 ? 1 : 0.65)
            const w = spatial * Math.exp(-distSq * invTwoSigmaSq)
            sr += nr * w
            sg += ng * w
            sb += nb * w
            wSum += w
          }
        }
        const inv = 1 / wSum
        out[co] = Math.round(sr * inv)
        out[co + 1] = Math.round(sg * inv)
        out[co + 2] = Math.round(sb * inv)
      }
    }
  }

  // 3. Gentle unsharp mask.
  if (sharpen && s > 0.1) {
    const amount = 0.25 + 0.35 * s
    const src = new Uint8ClampedArray(out)
    for (let y = 1; y < height - 1; y++) {
      const row = y * width
      for (let x = 1; x < width - 1; x++) {
        const co = (row + x) * 4
        if (!src[co + 3]) continue
        const up = ((y - 1) * width + x) * 4
        const dn = ((y + 1) * width + x) * 4
        const lf = (row + x - 1) * 4
        const rt = (row + x + 1) * 4
        for (let c = 0; c < 3; c++) {
          const center = src[co + c]
          const blur = (center * 4 + (src[up + 3] ? src[up + c] : center) +
            (src[dn + 3] ? src[dn + c] : center) + (src[lf + 3] ? src[lf + c] : center) +
            (src[rt + 3] ? src[rt + c] : center)) * 0.125
          const diff = center - blur
          if (Math.abs(diff) < 3) continue
          out[co + c] = Math.round(center + diff * amount)
        }
      }
    }
  }

  return { data: out, blackPoint: low, whitePoint: high, grayscale: isMostlyGrayscale }
}

let webWorker = null
let workerSeq = 0
const workerPending = new Map()
// A request that is never answered would keep cleanRawPageImage() pending forever, and the caller
// holds the editor busy until it returns: a killed worker, a message that cannot be deserialized and
// a worker that simply stops all have to end the wait, so every request carries a deadline.
export const WORKER_TIMEOUT_MS = 45000

function settlePendingWorkerRequests(value = null) {
  const pending = [...workerPending.values()]
  workerPending.clear()
  for (const settle of pending) settle(value)
}

function resetWebWorker() {
  webWorker?.terminate()
  webWorker = null
  settlePendingWorkerRequests(null)
}

export function runCleanRawInWebWorker(rgba, width, height, options, timeoutMs = WORKER_TIMEOUT_MS) {
  if (typeof Worker === "undefined") return Promise.resolve(null)
  return new Promise((resolve) => {
    let id = null
    try {
      if (!webWorker) {
        webWorker = new Worker(new URL("./image-worker.js", import.meta.url), { type: "module" })
        webWorker.addEventListener("message", (event) => {
          const { id, ok, data, meta } = event.data ?? {}
          const cb = workerPending.get(id)
          if (!cb) return
          workerPending.delete(id)
          cb(ok && data ? { data: new Uint8ClampedArray(data), ...meta } : null)
        })
        // Both events mean this worker will never answer: "messageerror" is a message that could not
        // be deserialized, and "error" is the worker script itself failing. Either way the pending
        // callers are released and the worker is dropped instead of being reused half-broken.
        webWorker.addEventListener("error", () => resetWebWorker())
        webWorker.addEventListener("messageerror", () => resetWebWorker())
      }
      id = ++workerSeq
      const copy = new Uint8ClampedArray(rgba)
      const timer = setTimeout(() => {
        if (!workerPending.delete(id)) return
        // The worker is wedged; the next page starts from a fresh one instead of queueing behind it.
        resetWebWorker()
        resolve(null)
      }, timeoutMs)
      workerPending.set(id, (value) => {
        clearTimeout(timer)
        resolve(value)
      })
      webWorker.postMessage(
        { id, operation: "clean_raw", width, height, options, rgba: copy.buffer },
        [copy.buffer],
      )
    } catch {
      // postMessage itself can throw (a transfer that cannot be serialized); the request was already
      // registered, so it has to be released here rather than left in the map forever.
      if (id !== null) workerPending.delete(id)
      resetWebWorker()
      resolve(null)
    }
  })
}

/**
 * Clean a page's raw image using the C# native worker when available, else JS Web Worker / sync fallback.
 * Returns a new PNG File ready to replace `page.file` (fully Undoable via checkpoint()).
 */
export async function cleanRawPageImage(page, { strength = 0.7, denoise = true, sharpen = true, despeckle = 0 } = {}) {
  const extras = despeckleRadius(despeckle) ? { despeckle } : {}
  const width = page.image.naturalWidth
  const height = page.image.naturalHeight
  const canvas = document.createElement("canvas")
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext("2d", { willReadFrequently: true })
  ctx.drawImage(page.image, 0, 0)
  const imageData = ctx.getImageData(0, 0, width, height)

  let cleanedRgba
  let meta
  let engine = "js"

  if (desktop?.native) {
    try {
      const response = await desktop.native(
        "clean_raw",
        { width, height, strength, denoise, sharpen },
        new Uint8Array(imageData.data.buffer, imageData.data.byteOffset, imageData.data.byteLength),
      )
      if (response?.data?.length === imageData.data.length) {
        cleanedRgba = despeckleResult({ data: new Uint8ClampedArray(response.data) }, width, height, despeckle).data
        meta = response.result
        engine = "native-cs"
      }
    } catch {
      // Fall back to JS implementation if native worker is unavailable.
    }
  }

  if (!cleanedRgba) {
    const workerRes = await runCleanRawInWebWorker(imageData.data, width, height, { strength, denoise, sharpen, ...extras })
    if (workerRes?.data?.length === imageData.data.length) {
      cleanedRgba = workerRes.data
      meta = workerRes
      engine = "js-worker"
    }
  }

  if (!cleanedRgba) {
    const res = cleanRawPixels(imageData.data, width, height, { strength, denoise, sharpen, ...extras })
    cleanedRgba = res.data
    meta = res
  }

  ctx.putImageData(new ImageData(cleanedRgba, width, height), 0, 0)
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"))
  if (!blob) throw new Error("Không thể tạo ảnh sau khi làm sạch raw.")
  const stem = page.name.replace(/\.[^.]+$/, "")
  const file = new File([blob], `${stem}.png`, { type: "image/png" })
  return { file, engine, meta }
}
