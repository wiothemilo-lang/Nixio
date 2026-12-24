import { nativeCapabilities } from "./native.js"
import { normalizeRankOptions } from "./rank-filter.js"
import { loadPersonalPreferences } from "./personal-preferences.js"
import { runImageWorker } from "./image-worker-client.js"
import { transformPixels } from "./pixel-ops.js"
import { psdHeader, readPsdPage, PsdImportError } from "./psd-import.js"
import { computeQaPixelMetricsJs, shouldUseNativeQaMetrics } from "./qa-metrics.js"
import { IMAGE_DIFF_MAX_PIXELS, computeImageDiffJs, shouldUseNativeImageDiff } from "./image-diff.js"
import { analyzeImageRegionsJs, shouldUseNativeRegionAnalysis } from "./region-analysis.js"

async function resolveNativeOpSupport(native, capabilities, opName) {
  if (capabilities) return Boolean(capabilities.operations?.includes(opName))
  if (native && native === globalThis.khungThoaiDesktop?.native) {
    try {
      const caps = await nativeCapabilities()
      if (caps?.operations) return caps.operations.includes(opName)
    } catch { /* Fall through to guarded attempt. */ }
  }
  return Boolean(native)
}

export async function processImagePixels(operation, options, bytes, {
  native = globalThis.khungThoaiDesktop?.native,
  worker = runImageWorker,
  preferences = loadPersonalPreferences(),
} = {}) {
  const outputBytes = operation === "scan_geometry" ? options.outputWidth * options.outputHeight * 4 : bytes.byteLength
  // Measured KTR1 copies dominate cheap LUT passes. Keep those on the transferable Worker;
  // native histogram passes pay off on large pages, while spatial filters benefit at patch sizes.
  const nativeTone = ["auto-threshold", "contrast"].includes(options.mode) && options.width * options.height >= 4_000_000
  const rankOperation = operation === "despeckle" || operation === "rank_filter"
  const nativeOperation = rankOperation ? "rank_filter" : operation
  const nativeOptions = rankOperation ? { ...options, ...normalizeRankOptions(operation === "despeckle"
    ? { radius: options.radius } : options) } : options
  const nativeRank = !rankOperation || options.width * options.height >= 65_536
  if (preferences.processingEngine !== "worker" && native && nativeRank && (operation !== "tone" || nativeTone)) {
    try {
      const response = await native(nativeOperation, nativeOptions, bytes)
      if (response?.data?.byteLength === outputBytes) return new Uint8ClampedArray(response.data)
    } catch { /* Optional native engine; retain the Web path for missing/older workers. */ }
  }
  const response = await worker(operation, options, bytes)
  if (response?.ok && response.data?.byteLength === outputBytes) return new Uint8ClampedArray(response.data)
  return transformPixels(operation, options, bytes)
}

function throwIfAborted(signal) {
  if (!signal?.aborted) return
  const err = new Error("Operation aborted.")
  err.name = "AbortError"
  throw err
}

function makeNativeTaskId(prefix) {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

async function callNativeWithSignal(native, operation, options, bytes, { signal = null, cancelTask = globalThis.khungThoaiDesktop?.cancelTask } = {}) {
  throwIfAborted(signal)
  if (!signal) return native(operation, options, bytes)
  const taskId = makeNativeTaskId(operation.replace(/[^a-zA-Z0-9]/g, ""))
  const onAbort = () => {
    try { cancelTask?.(taskId) } catch { /* Best-effort isolated task cancellation. */ }
  }
  signal.addEventListener("abort", onAbort, { once: true })
  try {
    const response = await native(operation, options, bytes, taskId)
    throwIfAborted(signal)
    return response
  } finally {
    signal.removeEventListener("abort", onAbort)
  }
}

export async function computeQaPixelMetricsAsync(rgba, width, height, rois, options = {}, {
  native = globalThis.khungThoaiDesktop?.native,
  cancelTask = globalThis.khungThoaiDesktop?.cancelTask,
  capabilities = null,
  worker = runImageWorker,
  preferences = loadPersonalPreferences(),
  signal = null,
} = {}) {
  throwIfAborted(signal)
  const hasNativeOp = await resolveNativeOpSupport(native, capabilities, "qa_pixel_metrics")
  throwIfAborted(signal)
  const useNative = preferences.processingEngine !== "worker" && Boolean(native) && hasNativeOp &&
    (options.forceNative === true || shouldUseNativeQaMetrics(width, height, Array.isArray(rois) ? rois.length : 0, options))
  if (useNative) {
    try {
      const response = await callNativeWithSignal(native, "qa_pixel_metrics", { ...options, width, height, rois }, rgba, { signal, cancelTask })
      if (response?.result?.metrics && response?.result?.aggregate) {
        return {
          width: response.result.width,
          height: response.result.height,
          metrics: response.result.metrics,
          aggregate: response.result.aggregate,
          backend: "native",
        }
      }
    } catch (error) {
      if (error?.name === "AbortError" || signal?.aborted) throw error
      /* Fall back to Web Worker or pure JS when worker is older/missing. */
    }
  }
  throwIfAborted(signal)
  if (worker) {
    try {
      const response = await worker("qa_pixel_metrics", { ...options, width, height, rois }, rgba)
      throwIfAborted(signal)
      if (response?.ok && response.report?.metrics) return { ...response.report, backend: "worker" }
    } catch (error) {
      if (error?.name === "AbortError" || signal?.aborted) throw error
      /* Fall back to pure JS. */
    }
  }
  throwIfAborted(signal)
  return { ...computeQaPixelMetricsJs(rgba, width, height, rois, options), backend: "js" }
}

export async function computeImageDiffAsync(beforeRgba, afterRgba, width, height, options = {}, {
  native = globalThis.khungThoaiDesktop?.native,
  cancelTask = globalThis.khungThoaiDesktop?.cancelTask,
  capabilities = null,
  worker = runImageWorker,
  preferences = loadPersonalPreferences(),
  signal = null,
} = {}) {
  throwIfAborted(signal)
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
    return { ...computeImageDiffJs(beforeRgba, afterRgba, width, height, { ...options, afterWidth, afterHeight }), backend: "js" }
  }
  const pixels = width * height
  if (pixels > IMAGE_DIFF_MAX_PIXELS) {
    throw new RangeError("Image exceeds maximum pixel limit.")
  }
  const expectedBytes = pixels * 4
  if (beforeRgba.byteLength !== expectedBytes || afterRgba.byteLength !== expectedBytes) {
    throw new RangeError("Image diff buffers must each match width * height * 4 bytes.")
  }
  const wantsHeatmap = options.includeHeatmap === true
  const hasNativeOp = await resolveNativeOpSupport(native, capabilities, "image_diff")
  throwIfAborted(signal)
  const useNative = preferences.processingEngine !== "worker" && Boolean(native) && hasNativeOp &&
    (options.forceNative === true || shouldUseNativeImageDiff(width, height))
  let packed = null
  const getPacked = () => {
    if (!packed) {
      packed = new Uint8Array(expectedBytes * 2)
      packed.set(beforeRgba, 0)
      packed.set(afterRgba, expectedBytes)
    }
    return packed
  }
  if (useNative) {
    try {
      const response = await callNativeWithSignal(native, "image_diff", { ...options, width, height, afterWidth, afterHeight }, getPacked(), { signal, cancelTask })
      if (response?.result) {
        if (response.result.mismatch || response.result.ok === false) {
          return {
            ok: false,
            code: response.result.code ?? "NATIVE_FAILED",
            diagnostic: response.result.diagnostic,
            beforeWidth: response.result.beforeWidth,
            beforeHeight: response.result.beforeHeight,
            afterWidth: response.result.afterWidth,
            afterHeight: response.result.afterHeight,
            backend: "native",
          }
        }
        const hmW = response.result.heatmapWidth || 0
        const hmH = response.result.heatmapHeight || 0
        const hmValid = !wantsHeatmap || (hmW > 0 && hmH > 0 && response.data?.byteLength === hmW * hmH * 4)
        if (hmValid) {
          const heatmap = wantsHeatmap
            ? { width: hmW, height: hmH, data: new Uint8ClampedArray(response.data) }
            : null
          return {
            ok: true,
            width: response.result.width,
            height: response.result.height,
            threshold: response.result.threshold,
            totalPixels: response.result.totalPixels,
            changedPixels: response.result.changedPixels,
            changedRatio: response.result.changedRatio,
            alphaDiffPixels: response.result.alphaDiffPixels,
            meanAbsDiff: response.result.meanAbsDiff,
            maxAbsDiff: response.result.maxAbsDiff,
            changedBounds: response.result.changedBounds ?? null,
            changedTileCount: response.result.changedTileCount,
            topTiles: response.result.topTiles,
            heatmap,
            backend: "native",
          }
        }
      }
    } catch (error) {
      if (error?.name === "AbortError" || signal?.aborted) throw error
      /* Fall back to Worker/JS. */
    }
  }
  throwIfAborted(signal)
  if (worker) {
    try {
      const response = await worker("image_diff", { ...options, width, height, afterWidth, afterHeight }, getPacked())
      throwIfAborted(signal)
      if (response?.ok && response.report) {
        const hm = response.report.heatmap
        const hmValid = !wantsHeatmap || (hm && hm.width > 0 && hm.height > 0 && response.data?.byteLength === hm.width * hm.height * 4)
        if (hmValid) {
          const heatmap = wantsHeatmap
            ? { ...hm, data: new Uint8ClampedArray(response.data) }
            : null
          return { ...response.report, heatmap, backend: "worker" }
        }
      }
    } catch (error) {
      if (error?.name === "AbortError" || signal?.aborted) throw error
      /* Fall back to pure JS. */
    }
  }
  throwIfAborted(signal)
  return { ...computeImageDiffJs(beforeRgba, afterRgba, width, height, options), backend: "js" }
}

export async function analyzeImageRegionsAsync(rgba, width, height, options = {}, {
  native = globalThis.khungThoaiDesktop?.native,
  cancelTask = globalThis.khungThoaiDesktop?.cancelTask,
  capabilities = null,
  worker = runImageWorker,
  preferences = loadPersonalPreferences(),
  signal = null,
} = {}) {
  throwIfAborted(signal)
  const hasNativeOp = await resolveNativeOpSupport(native, capabilities, "region_analysis")
  throwIfAborted(signal)
  const useNative = preferences.processingEngine !== "worker" && Boolean(native) && hasNativeOp &&
    (options.forceNative === true || shouldUseNativeRegionAnalysis(width, height))
  if (useNative) {
    try {
      const response = await callNativeWithSignal(native, "region_analysis", { ...options, width, height }, rgba, { signal, cancelTask })
      if (response?.result?.ocrQuality && response?.result?.bands) {
        return {
          width: response.result.width,
          height: response.result.height,
          stride: response.result.stride,
          sampledPixels: response.result.sampledPixels,
          ocrQuality: response.result.ocrQuality,
          bands: response.result.bands,
          tiles: response.result.tiles,
          tileCols: response.result.tileCols,
          tileRows: response.result.tileRows,
          backend: "native",
        }
      }
    } catch (error) {
      if (error?.name === "AbortError" || signal?.aborted) throw error
      /* Fall back to Worker/JS. */
    }
  }
  throwIfAborted(signal)
  if (worker) {
    try {
      const response = await worker("region_analysis", { ...options, width, height }, rgba)
      throwIfAborted(signal)
      if (response?.ok && response.report?.ocrQuality) return { ...response.report, backend: "worker" }
    } catch (error) {
      if (error?.name === "AbortError" || signal?.aborted) throw error
      /* Fall back to pure JS. */
    }
  }
  throwIfAborted(signal)
  return { ...analyzeImageRegionsJs(rgba, width, height, options), backend: "js" }
}

export async function readPsdPageAsync(bytes, { worker = runImageWorker } = {}) {
  psdHeader(bytes)
  const response = await worker("psd", {}, bytes, 120000)
  if (response?.ok && response.page && response.data?.byteLength === response.page.width * response.page.height * 4) {
    const page = response.page
    return { ...page, imageData: { width: page.width, height: page.height, data: new Uint8ClampedArray(response.data) } }
  }
  if (response && !response.ok) throw new PsdImportError(["PSD_UNSUPPORTED", "PSD_TOO_LARGE", "PSD_NO_COMPOSITE"].includes(response.error) ? response.error : "PSD_UNSUPPORTED")
  const { readPsd } = await import("ag-psd")
  return readPsdPage(bytes, { readPsd })
}
