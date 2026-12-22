import { normalizeRankOptions } from "./rank-filter.js"
import { loadPersonalPreferences } from "./personal-preferences.js"
import { runImageWorker } from "./image-worker-client.js"
import { transformPixels } from "./pixel-ops.js"
import { psdHeader, readPsdPage, PsdImportError } from "./psd-import.js"
import { computeQaPixelMetricsJs, shouldUseNativeQaMetrics } from "./qa-metrics.js"
import { computeImageDiffJs, shouldUseNativeImageDiff } from "./image-diff.js"
import { analyzeImageRegionsJs, shouldUseNativeRegionAnalysis } from "./region-analysis.js"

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

export async function computeQaPixelMetricsAsync(rgba, width, height, rois, options = {}, {
  native = globalThis.khungThoaiDesktop?.native,
  capabilities = null,
  worker = runImageWorker,
  preferences = loadPersonalPreferences(),
} = {}) {
  const hasNativeOp = !capabilities || capabilities.operations?.includes("qa_pixel_metrics")
  const useNative = preferences.processingEngine !== "worker" && Boolean(native) && hasNativeOp &&
    (options.forceNative === true || shouldUseNativeQaMetrics(width, height, Array.isArray(rois) ? rois.length : 0, options))
  if (useNative) {
    try {
      const response = await native("qa_pixel_metrics", { ...options, width, height, rois }, rgba)
      if (response?.result?.metrics && response?.result?.aggregate) {
        return {
          width: response.result.width,
          height: response.result.height,
          metrics: response.result.metrics,
          aggregate: response.result.aggregate,
          backend: "native",
        }
      }
    } catch { /* Fall back to Web Worker or pure JS when worker is older/missing. */ }
  }
  if (worker) {
    try {
      const response = await worker("qa_pixel_metrics", { ...options, width, height, rois }, rgba)
      if (response?.ok && response.report?.metrics) return { ...response.report, backend: "worker" }
    } catch { /* Fall back to pure JS. */ }
  }
  return { ...computeQaPixelMetricsJs(rgba, width, height, rois, options), backend: "js" }
}

export async function computeImageDiffAsync(beforeRgba, afterRgba, width, height, options = {}, {
  native = globalThis.khungThoaiDesktop?.native,
  capabilities = null,
  worker = runImageWorker,
  preferences = loadPersonalPreferences(),
} = {}) {
  const afterWidth = Number.isInteger(options.afterWidth) ? options.afterWidth : width
  const afterHeight = Number.isInteger(options.afterHeight) ? options.afterHeight : height
  if (width !== afterWidth || height !== afterHeight) {
    return { ...computeImageDiffJs(beforeRgba, afterRgba, width, height, { ...options, afterWidth, afterHeight }), backend: "js" }
  }
  const hasNativeOp = !capabilities || capabilities.operations?.includes("image_diff")
  const useNative = preferences.processingEngine !== "worker" && Boolean(native) && hasNativeOp &&
    (options.forceNative === true || shouldUseNativeImageDiff(width, height))
  if (useNative) {
    try {
      const packed = new Uint8Array(beforeRgba.byteLength + afterRgba.byteLength)
      packed.set(beforeRgba, 0)
      packed.set(afterRgba, beforeRgba.byteLength)
      const response = await native("image_diff", { ...options, width, height, afterWidth, afterHeight }, packed)
      if (response?.result) {
        if (response.result.mismatch) return { ok: false, ...response.result, backend: "native" }
        const hmW = response.result.heatmapWidth || 0
        const hmH = response.result.heatmapHeight || 0
        const heatmap = hmW > 0 && hmH > 0 && response.data?.byteLength === hmW * hmH * 4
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
    } catch { /* Fall back to Worker/JS. */ }
  }
  if (worker) {
    try {
      const packed = new Uint8Array(beforeRgba.byteLength + afterRgba.byteLength)
      packed.set(beforeRgba, 0)
      packed.set(afterRgba, beforeRgba.byteLength)
      const response = await worker("image_diff", { ...options, width, height, afterWidth, afterHeight }, packed)
      if (response?.ok && response.report) {
        const heatmap = response.report.heatmap && response.data?.byteLength
          ? { ...response.report.heatmap, data: new Uint8ClampedArray(response.data) }
          : null
        return { ...response.report, heatmap, backend: "worker" }
      }
    } catch { /* Fall back to pure JS. */ }
  }
  return { ...computeImageDiffJs(beforeRgba, afterRgba, width, height, options), backend: "js" }
}

export async function analyzeImageRegionsAsync(rgba, width, height, options = {}, {
  native = globalThis.khungThoaiDesktop?.native,
  capabilities = null,
  worker = runImageWorker,
  preferences = loadPersonalPreferences(),
} = {}) {
  const hasNativeOp = !capabilities || capabilities.operations?.includes("region_analysis")
  const useNative = preferences.processingEngine !== "worker" && Boolean(native) && hasNativeOp &&
    (options.forceNative === true || shouldUseNativeRegionAnalysis(width, height))
  if (useNative) {
    try {
      const response = await native("region_analysis", { ...options, width, height }, rgba)
      if (response?.result?.ocrQuality && response?.result?.bands) {
        return { ...response.result, backend: "native" }
      }
    } catch { /* Fall back to Worker/JS. */ }
  }
  if (worker) {
    try {
      const response = await worker("region_analysis", { ...options, width, height }, rgba)
      if (response?.ok && response.report?.ocrQuality) return { ...response.report, backend: "worker" }
    } catch { /* Fall back to pure JS. */ }
  }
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
