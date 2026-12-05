import { normalizeRankOptions } from "./rank-filter.js"
import { loadPersonalPreferences } from "./personal-preferences.js"
import { runImageWorker } from "./image-worker-client.js"
import { transformPixels } from "./pixel-ops.js"
import { psdHeader, readPsdPage, PsdImportError } from "./psd-import.js"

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
