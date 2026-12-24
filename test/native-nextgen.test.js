import assert from "node:assert/strict"
import test from "node:test"
import native from "../desktop/native-worker.cjs"
import { nativeWorker } from "../scripts/native-worker.mjs"
import { computeQaPixelMetricsJs } from "../src/qa-metrics.js"
import { computeImageDiffJs } from "../src/image-diff.js"
import { analyzeImageRegionsJs } from "../src/region-analysis.js"
import {
  analyzeImageRegionsAsync,
  computeImageDiffAsync,
  computeQaPixelMetricsAsync,
} from "../src/image-processing.js"

const { available, executable, requireNative } = nativeWorker()
if (requireNative && !available) {
  throw new Error("REQUIRE_NATIVE=1 is set, but the C# native worker binary is missing.")
}

function makeSeededImage(width, height, seed = 42) {
  const rgba = new Uint8Array(width * height * 4)
  let s = seed >>> 0
  for (let i = 0; i < rgba.length; i += 4) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0
    const v = 180 + ((s >>> 24) % 76)
    rgba[i] = v
    rgba[i + 1] = Math.max(0, v - ((s >>> 16) % 24))
    rgba[i + 2] = Math.min(255, v + ((s >>> 8) % 16))
    rgba[i + 3] = i % 40 === 0 ? 0 : i % 24 === 0 ? 128 : 255
  }
  return rgba
}

test("qa_pixel_metrics JS reference handles alpha, 0-size, clipping, all-transparent, and screentone", () => {
  const width = 120
  const height = 100
  const rgba = new Uint8Array(width * height * 4)
  rgba.fill(245) // Bright paper
  // Draw dark ink residue inside ROI 1 (x=20..60, y=20..60)
  for (let y = 26; y < 32; y++) {
    for (let x = 28; x < 34; x++) {
      const o = (y * width + x) * 4
      rgba[o] = 15; rgba[o + 1] = 15; rgba[o + 2] = 15; rgba[o + 3] = 255
    }
  }
  // ROI 2 (x=70..100, y=10..40): completely transparent (hidden dark RGB must be composited to white)
  for (let y = 10; y < 40; y++) {
    for (let x = 70; x < 100; x++) {
      const o = (y * width + x) * 4
      rgba[o] = 0; rgba[o + 1] = 0; rgba[o + 2] = 0; rgba[o + 3] = 0
    }
  }
  // ROI 3 (x=10..50, y=65..95): checkerboard screentone
  for (let y = 65; y < 95; y++) {
    for (let x = 10; x < 50; x++) {
      const o = (y * width + x) * 4
      const v = (x + y) % 2 === 0 ? 40 : 230
      rgba[o] = v; rgba[o + 1] = v; rgba[o + 2] = v; rgba[o + 3] = 255
    }
  }

  const rois = [
    { id: "residue-box", x: 20, y: 20, w: 40, h: 40, space: "pixels" },
    { id: "transparent-box", x: 70, y: 10, w: 30, h: 30, space: "pixels" },
    { id: "screentone-box", x: 10, y: 65, w: 40, h: 30, space: "pixels" },
    { id: "zero-box", x: 10, y: 10, w: 0, h: 10, space: "pixels" },
    { id: "clipped-edge", x: 0.95, y: 0.95, w: 0.2, h: 0.2, space: "normalized" },
  ]
  const report = computeQaPixelMetricsJs(rgba, width, height, rois)
  assert.equal(report.aggregate.totalRois, 5)
  assert.equal(report.metrics[0].residueFlag, true)
  assert.equal(report.metrics[0].incomplete, false)
  assert.equal(report.metrics[1].incomplete, true)
  assert.equal(report.metrics[1].confidence, 0)
  assert.equal(report.metrics[1].insideMean, 255) // Alpha=0 hidden RGB composited over white
  assert.ok(report.metrics[2].screentoneScore > 0.5)
  assert.ok(report.metrics[2].confidence < 0.7)
  assert.equal(report.metrics[3].incomplete, true)
  assert.equal(report.metrics[3].sampleCount, 0)
  assert.equal(report.metrics[4].incomplete, false)
})

test("image_diff JS reference handles identical, single-pixel, alpha, mismatch, and deterministic top tiles", () => {
  const width = 37
  const height = 53
  const before = makeSeededImage(width, height, 11)
  const same = computeImageDiffJs(before, new Uint8Array(before), width, height, { includeHeatmap: true })
  assert.equal(same.ok, true)
  assert.equal(same.changedPixels, 0)
  assert.equal(same.changedBounds, null)
  assert.deepEqual(same.topTiles, [])
  assert.equal(same.heatmap.data.every((v) => v === 0), true)

  const after = new Uint8Array(before)
  const idx = (12 * width + 7) * 4
  after[idx] = before[idx] > 128 ? 0 : 255
  const single = computeImageDiffJs(before, after, width, height, { tileSize: 16, includeHeatmap: true })
  assert.equal(single.ok, true)
  assert.equal(single.changedPixels, 1)
  assert.deepEqual(single.changedBounds, { x: 7, y: 12, w: 1, h: 1 })
  assert.equal(single.topTiles.length, 1)
  assert.equal(single.heatmap.data.some((v) => v > 0), true)

  const mismatch = computeImageDiffJs(before, new Uint8Array(10 * 10 * 4), width, height, { afterWidth: 10, afterHeight: 10 })
  assert.equal(mismatch.ok, false)
  assert.equal(mismatch.code, "DIMENSION_MISMATCH")
})

test("native worker qa_pixel_metrics, image_diff, and region_analysis match JS reference bit-for-bit", { skip: !available }, async () => {
  const worker = new native.NativeWorker(executable)
  try {
    const caps = await worker.call("capabilities")
    for (const op of ["qa_pixel_metrics", "image_diff", "region_analysis"]) {
      assert.ok(caps.result.operations.includes(op), `capabilities includes ${op}`)
    }

    // 1. qa_pixel_metrics parity across diverse ROIs (including >= 4 ROIs to exercise Parallel.For)
    const w = 131
    const h = 97
    const rgba = makeSeededImage(w, h, 999)
    // Inject a dark patch and a transparent patch
    for (let y = 10; y < 30; y++) {
      for (let x = 10; x < 30; x++) {
        const o = (y * w + x) * 4
        rgba[o] = 20; rgba[o + 1] = 20; rgba[o + 2] = 20; rgba[o + 3] = 255
      }
    }
    for (let y = 50; y < 70; y++) {
      for (let x = 50; x < 70; x++) {
        const o = (y * w + x) * 4
        rgba[o] = 10; rgba[o + 1] = 10; rgba[o + 2] = 10; rgba[o + 3] = 0
      }
    }
    const rois = [
      { id: "r1", x: 0.05, y: 0.05, w: 0.25, h: 0.25 },
      { id: "r2", x: 50, y: 50, w: 20, h: 20, space: "pixels" },
      { id: "r3", x: 0.6, y: 0.1, w: 0.35, h: 0.4 },
      { id: "r4", x: 0, y: 0, w: 1, h: 1 },
      { id: "r5", x: 0.9, y: 0.9, w: 0.3, h: 0.3 },
      { id: "r6", x: 0.2, y: 0.2, w: 0, h: 0.1 },
    ]
    const jsQa = computeQaPixelMetricsJs(rgba, w, h, rois)
    const nativeQa = await worker.call("qa_pixel_metrics", { width: w, height: h, rois }, rgba)
    assert.deepEqual(nativeQa.result.metrics, jsQa.metrics)
    assert.deepEqual(nativeQa.result.aggregate, jsQa.aggregate)

    // 2. image_diff parity with heatmap & without heatmap (parallel row path)
    const after = new Uint8Array(rgba)
    for (let y = 15; y < 40; y++) {
      for (let x = 20; x < 75; x++) {
        const o = (y * w + x) * 4
        after[o] = (after[o] + 95) & 255
        after[o + 3] = y % 2 === 0 ? 200 : 255
      }
    }
    const packed = new Uint8Array(rgba.byteLength * 2)
    packed.set(rgba, 0)
    packed.set(after, rgba.byteLength)

    const jsDiff = computeImageDiffJs(rgba, after, w, h, { threshold: 5, tileSize: 32, includeHeatmap: true, heatmapMaxDim: 64 })
    const nativeDiff = await worker.call("image_diff", { width: w, height: h, threshold: 5, tileSize: 32, includeHeatmap: true, heatmapMaxDim: 64 }, packed)
    assert.equal(nativeDiff.result.changedPixels, jsDiff.changedPixels)
    assert.equal(nativeDiff.result.changedRatio, jsDiff.changedRatio)
    assert.equal(nativeDiff.result.alphaDiffPixels, jsDiff.alphaDiffPixels)
    assert.equal(nativeDiff.result.meanAbsDiff, jsDiff.meanAbsDiff)
    assert.equal(nativeDiff.result.maxAbsDiff, jsDiff.maxAbsDiff)
    assert.deepEqual(nativeDiff.result.changedBounds, jsDiff.changedBounds)
    assert.deepEqual(nativeDiff.result.topTiles, jsDiff.topTiles)
    assert.equal(nativeDiff.result.heatmapWidth, jsDiff.heatmap.width)
    assert.equal(nativeDiff.result.heatmapHeight, jsDiff.heatmap.height)
    assert.deepEqual(new Uint8ClampedArray(nativeDiff.data), jsDiff.heatmap.data)

    // Dimension mismatch returns diagnostic without crashing worker
    const mismatchReply = await worker.call("image_diff", { width: w, height: h, afterWidth: w + 1, afterHeight: h }, packed)
    assert.equal(mismatchReply.result.mismatch, true)
    assert.equal(mismatchReply.result.code, "DIMENSION_MISMATCH")

    // 3. region_analysis parity
    const jsRegion = analyzeImageRegionsJs(rgba, w, h, { bands: 12, tileCols: 6, tileRows: 5, stride: 1 })
    const nativeRegion = await worker.call("region_analysis", { width: w, height: h, bands: 12, tileCols: 6, tileRows: 5, stride: 1 }, rgba)
    assert.deepEqual(nativeRegion.result.ocrQuality, jsRegion.ocrQuality)
    assert.deepEqual(nativeRegion.result.bands, jsRegion.bands)
    assert.deepEqual(nativeRegion.result.tiles, jsRegion.tiles)

    // 4. Error recovery: invalid request fails cleanly and stream stays synchronized for next call
    await assert.rejects(() => worker.call("qa_pixel_metrics", { width: w, height: h, rois: "bad" }, rgba))
    const followUp = await worker.call("qa_pixel_metrics", { width: w, height: h, rois: [rois[0]] }, rgba)
    assert.equal(followUp.result.aggregate.totalRois, 1)
  } finally {
    worker.close()
  }
})

test("image-processing async routers honor capabilities, worker preference, and old-worker fallback", async () => {
  const rgba = makeSeededImage(32, 32, 7)
  const after = new Uint8Array(rgba)
  after[0] = (after[0] + 50) & 255
  let nativeCalls = 0
  const failingNative = async () => { nativeCalls++; throw new Error("Unknown native operation") }

  // Older worker capability missing op -> skips native without calling it, falls back cleanly to JS
  const qaFallback = await computeQaPixelMetricsAsync(rgba, 32, 32, [{ id: "a", x: 0.1, y: 0.1, w: 0.5, h: 0.5 }], { forceNative: true }, {
    native: failingNative,
    capabilities: { operations: ["tone"] },
    worker: null,
    preferences: { processingEngine: "auto" },
  })
  assert.equal(nativeCalls, 0)
  assert.equal(qaFallback.backend, "js")

  // Native advertised but fails at runtime -> graceful fallback to JS
  const diffFallback = await computeImageDiffAsync(rgba, after, 32, 32, { forceNative: true }, {
    native: failingNative,
    capabilities: { operations: ["image_diff"] },
    worker: null,
    preferences: { processingEngine: "auto" },
  })
  assert.equal(nativeCalls, 1)
  assert.equal(diffFallback.backend, "js")
  assert.equal(diffFallback.changedPixels, 1)

  // Worker preference bypasses native
  const regionWorkerPref = await analyzeImageRegionsAsync(rgba, 32, 32, { forceNative: true }, {
    native: failingNative,
    capabilities: { operations: ["region_analysis"] },
    worker: null,
    preferences: { processingEngine: "worker" },
  })
  assert.equal(nativeCalls, 1)
  assert.equal(regionWorkerPref.backend, "js")

  // Reject mismatched split buffer lengths before packing, and preserve native DIMENSION_MISMATCH ok:false
  await assert.rejects(
    () => computeImageDiffAsync(rgba, new Uint8Array(16), 32, 32, { forceNative: true }, {
      native: failingNative,
      capabilities: { operations: ["image_diff"] },
      worker: null,
      preferences: { processingEngine: "auto" },
    }),
    RangeError,
  )

  const nativeMismatch = await computeImageDiffAsync(rgba, after, 32, 32, { forceNative: true }, {
    native: async () => ({ result: { ok: false, code: "DIMENSION_MISMATCH" }, data: new Uint8Array(0) }),
    capabilities: { operations: ["image_diff"] },
    worker: null,
    preferences: { processingEngine: "auto" },
  })
  assert.equal(nativeMismatch.ok, false)
  assert.equal(nativeMismatch.code, "DIMENSION_MISMATCH")

  // analyzeImageRegionsAsync must not leak KTR1 envelope keys from native reply
  const cleanRegion = await analyzeImageRegionsAsync(rgba, 32, 32, { forceNative: true }, {
    native: async () => ({
      result: {
        ok: true,
        protocol: 1,
        requestId: "leak-check",
        width: 32,
        height: 32,
        stride: 1,
        sampledPixels: 1024,
        ocrQuality: { score: 0.9 },
        bands: [],
        tiles: [],
        tileCols: 4,
        tileRows: 4,
      },
    }),
    capabilities: { operations: ["region_analysis"] },
    worker: null,
    preferences: { processingEngine: "auto" },
  })
  assert.equal(cleanRegion.backend, "native")
  assert.equal("requestId" in cleanRegion, false)

  // AbortSignal cancellation skips dispatch / throws AbortError cleanly
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(
    () => computeQaPixelMetricsAsync(rgba, 32, 32, [{ id: "a", x: 0.1, y: 0.1, w: 0.5, h: 0.5 }], {}, { signal: controller.signal, native: null, worker: null }),
    { name: "AbortError" },
  )
  await assert.rejects(
    () => computeImageDiffAsync(rgba, after, 32, 32, {}, { signal: controller.signal, native: null, worker: null }),
    { name: "AbortError" },
  )
  await assert.rejects(
    () => analyzeImageRegionsAsync(rgba, 32, 32, {}, { signal: controller.signal, native: null, worker: null }),
    { name: "AbortError" },
  )
})

test("native parallel paths (>=131k px, odd dims), SequenceEqual fast-skip, tall-strip pooling, and null option parity", { skip: !available }, async () => {
  const worker = new native.NativeWorker(executable)
  try {
    // 513x257 = 131,841 px (> 131,072 parallel threshold, odd dimensions)
    const w = 513
    const h = 257
    const before = makeSeededImage(w, h, 99)
    const after = new Uint8Array(before)
    // Leave large spans byte-identical so SequenceEqual fast-skip triggers alongside changed bands
    for (let y = 40; y < 95; y++) {
      for (let x = 100; x < 310; x++) {
        const o = (y * w + x) * 4
        after[o] = (after[o] + 70) & 255
        after[o + 1] = (after[o + 1] + 25) & 255
      }
    }
    const packed = new Uint8Array(before.byteLength * 2)
    packed.set(before, 0)
    packed.set(after, before.byteLength)

    // Parallel heatmap strip reduction parity
    const jsHm = computeImageDiffJs(before, after, w, h, { threshold: null, tileSize: null, includeHeatmap: true, heatmapMaxDim: 128 })
    const natHm = await worker.call("image_diff", { width: w, height: h, threshold: null, tileSize: null, includeHeatmap: true, heatmapMaxDim: 128 }, packed)
    assert.equal(natHm.result.changedPixels, jsHm.changedPixels)
    assert.equal(natHm.result.meanAbsDiff, jsHm.meanAbsDiff)
    assert.deepEqual(natHm.result.changedBounds, jsHm.changedBounds)
    assert.deepEqual(natHm.result.topTiles, jsHm.topTiles)
    assert.deepEqual(new Uint8ClampedArray(natHm.data), jsHm.heatmap.data)

    // Parallel non-heatmap SequenceEqual fast-skip parity
    const jsNoHm = computeImageDiffJs(before, after, w, h, { threshold: 4, tileSize: 64, includeHeatmap: false })
    const natNoHm = await worker.call("image_diff", { width: w, height: h, threshold: 4, tileSize: 64, includeHeatmap: false }, packed)
    assert.equal(natNoHm.result.changedPixels, jsNoHm.changedPixels)
    assert.equal(natNoHm.result.meanAbsDiff, jsNoHm.meanAbsDiff)
    assert.deepEqual(natNoHm.result.topTiles, jsNoHm.topTiles)

    // Tall webtoon strip safety: 16x16384 with tileSize=16 produces 1,024 tile rows -> bounded <= 12 ArrayPool rentals
    const tw = 16
    const th = 16384
    const tallA = makeSeededImage(tw, th, 7)
    const tallB = new Uint8Array(tallA)
    tallB[40] ^= 0xff
    tallB[tallB.length - 4] ^= 0x80
    const tallPacked = new Uint8Array(tallA.byteLength * 2)
    tallPacked.set(tallA, 0)
    tallPacked.set(tallB, tallA.byteLength)
    const jsTall = computeImageDiffJs(tallA, tallB, tw, th, { tileSize: 16, includeHeatmap: true, heatmapMaxDim: 256 })
    const natTall = await worker.call("image_diff", { width: tw, height: th, tileSize: 16, includeHeatmap: true, heatmapMaxDim: 256 }, tallPacked)
    assert.equal(natTall.result.changedPixels, jsTall.changedPixels)
    assert.deepEqual(new Uint8ClampedArray(natTall.data), jsTall.heatmap.data)

    // Parallel multi-strip region_analysis parity with null option fallback
    const jsReg = analyzeImageRegionsJs(before, w, h, { stride: 1, bands: null, tileCols: 8, tileRows: 6 })
    const natReg = await worker.call("region_analysis", { width: w, height: h, stride: 1, bands: null, tileCols: 8, tileRows: 6 }, before)
    assert.deepEqual(natReg.result.ocrQuality, jsReg.ocrQuality)
    assert.deepEqual(natReg.result.bands, jsReg.bands)
    assert.deepEqual(natReg.result.tiles, jsReg.tiles)

    // QA null-coord ROI parity (both JS and C# mark null x/y ROI invalid/incomplete)
    const nullRois = [{ id: "bad-null", x: null, y: null, w: 0.5, h: 0.5 }]
    const jsQaNull = computeQaPixelMetricsJs(before, w, h, nullRois, { pad: null })
    const natQaNull = await worker.call("qa_pixel_metrics", { width: w, height: h, rois: nullRois, pad: null }, before)
    assert.equal(jsQaNull.aggregate.incompleteRois, 1)
    assert.equal(natQaNull.result.aggregate.incompleteRois, 1)
  } finally {
    worker.close()
  }
})
