import { detectAllBubbles, detectBubbleRect } from "./bubble.js"
import { transformPixels } from "./pixel-ops.js"
import { readPsdPage } from "./psd-import.js"
import { colorToAlpha } from "./color-to-alpha.js"
import { inpaintRegion } from "./inpaint.js"
import { cleanRawPixels } from "./raw-cleanup.js"
import { cleanLetteringPixels } from "./content-aware-cleanup.js"
import { computeQaPixelMetricsJs } from "./qa-metrics.js"
import { computeImageDiffJs } from "./image-diff.js"
import { analyzeImageRegionsJs } from "./region-analysis.js"

self.addEventListener("message", async (event) => {
  const { id, operation, width, height, options, rgba, mask, key } = event.data ?? {}
  try {
    if (operation === "bubbles") {
      const pixels = new Uint8ClampedArray(rgba)
      const rectangles = options.mode === "single" ? [detectBubbleRect(pixels, width, height, options.clickX, options.clickY, options)].filter(Boolean) : detectAllBubbles(pixels, width, height, options)
      self.postMessage({ id, ok: true, rectangles })
      return
    }
    if (operation === "psd") {
      const { readPsd, initializeCanvas } = await import("ag-psd")
      initializeCanvas((w, h) => new OffscreenCanvas(w, h), (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }))
      const { imageData, ...page } = readPsdPage(new Uint8Array(rgba), { readPsd })
      self.postMessage({ id, ok: true, page, data: imageData.data.buffer }, [imageData.data.buffer])
      return
    }
    if (["rank_filter", "scan_geometry", "spatial_filter", "tone", "wand", "mask_adjust", "despeckle"].includes(operation)) {
      const pixels = transformPixels(operation, { ...options, width, height }, new Uint8ClampedArray(rgba))
      self.postMessage({ id, ok: true, data: pixels.buffer }, [pixels.buffer])
      return
    }
    if (operation === "clean_raw") {
      const result = cleanRawPixels(new Uint8ClampedArray(rgba), width, height, options)
      const buf = result.data.buffer
      self.postMessage(
        {
          id,
          ok: true,
          data: buf,
          meta: {
            blackPoint: result.blackPoint,
            whitePoint: result.whitePoint,
            grayscale: result.grayscale,
          },
        },
        [buf],
      )
      return
    }
    if (operation === "content_aware_cleanup") {
      const patch = cleanLetteringPixels(new Uint8ClampedArray(rgba), width, height, options.inner)
      if (!patch) self.postMessage({ id, ok: true, data: null })
      else self.postMessage({ id, ok: true, data: patch.buffer }, [patch.buffer])
      return
    }
    if (operation === "inpaint") {
      const pixels = new Uint8ClampedArray(rgba)
      const filled = inpaintRegion(pixels, width, height, new Uint8Array(mask))
      const buf = pixels.buffer
      self.postMessage({ id, ok: true, filled, data: buf }, [buf])
      return
    }
    if (operation === "color_to_alpha") {
      const result = colorToAlpha(new Uint8ClampedArray(rgba), key ?? [255, 255, 255], options)
      if (result.length !== rgba.byteLength) throw new Error("Invalid color to alpha input.")
      self.postMessage({ id, ok: true, data: result.buffer }, [result.buffer])
      return
    }
    if (operation === "qa_pixel_metrics") {
      const report = computeQaPixelMetricsJs(new Uint8ClampedArray(rgba), width, height, options?.rois ?? [], options)
      self.postMessage({ id, ok: true, report })
      return
    }
    if (operation === "image_diff") {
      const packed = new Uint8ClampedArray(rgba)
      const expectedSingle = width * height * 4
      const afterWidth = options?.afterWidth ?? width
      const afterHeight = options?.afterHeight ?? height
      const before = packed.subarray(0, Math.min(packed.length, expectedSingle))
      const after = packed.subarray(Math.min(packed.length, expectedSingle))
      const report = computeImageDiffJs(before, after, width, height, { ...options, afterWidth, afterHeight })
      const heatmapBuf = report.heatmap?.data?.buffer ?? null
      const meta = { ...report, heatmap: report.heatmap ? { width: report.heatmap.width, height: report.heatmap.height } : null }
      if (heatmapBuf) self.postMessage({ id, ok: true, report: meta, data: heatmapBuf }, [heatmapBuf])
      else self.postMessage({ id, ok: true, report: meta })
      return
    }
    if (operation === "region_analysis") {
      const report = analyzeImageRegionsJs(new Uint8ClampedArray(rgba), width, height, options)
      self.postMessage({ id, ok: true, report })
      return
    }
    throw new Error("Unknown image worker operation.")
  } catch (error) {
    self.postMessage({ id, ok: false, error: error?.message || "Image worker error." })
  }
})
