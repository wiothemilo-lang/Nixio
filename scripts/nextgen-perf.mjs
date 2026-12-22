// P01 + P08 Next-Gen Performance Benchmark Suite
// Measures JS vs C# native kernels (qa_pixel_metrics, image_diff, region_analysis),
// spatial index vs O(N^2), pixel cache hit/miss, and memory/RSS on distinct realistic fixtures.

import assert from "node:assert/strict"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import native from "../desktop/native-worker.cjs"
import { nativeWorker } from "./native-worker.mjs"
import { computeQaPixelMetricsJs } from "../src/qa-metrics.js"
import { computeImageDiffJs } from "../src/image-diff.js"
import { analyzeImageRegionsJs } from "../src/region-analysis.js"
import { firstPriorCollisions } from "../src/spatial-index.js"
import { createPixelAnalysisCache } from "../src/pixel-cache.js"

const root = fileURLToPath(new URL("..", import.meta.url))
const { available, executable } = nativeWorker()

function stats(samples) {
  const sorted = [...samples].sort((a, b) => a - b)
  const p50 = sorted[Math.floor(sorted.length * 0.5)]
  const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))]
  const max = sorted[sorted.length - 1]
  return {
    samples: sorted.length,
    p50Ms: Math.round(p50 * 100) / 100,
    p95Ms: Math.round(p95 * 100) / 100,
    maxMs: Math.round(max * 100) / 100,
  }
}

async function measureColdAndWarm(fn, warmRuns = 5) {
  const coldStart = performance.now()
  await fn()
  const coldMs = Math.round((performance.now() - coldStart) * 100) / 100
  const warmSamples = []
  for (let i = 0; i < warmRuns; i++) {
    const start = performance.now()
    await fn()
    warmSamples.push(performance.now() - start)
  }
  return { coldMs, warm: stats(warmSamples) }
}

async function workerRssMiB(worker) {
  if (process.platform !== "linux" || !worker?.child?.pid) return null
  const text = await readFile(`/proc/${worker.child.pid}/status`, "utf8").catch(() => "")
  const match = /^VmRSS:\s+(\d+)/m.exec(text)
  return match ? Math.round((Number(match[1]) / 1024) * 100) / 100 : null
}

function makeSyntheticMangaPage(width, height, seed = 1) {
  const rgba = new Uint8Array(width * height * 4)
  let s = seed >>> 0
  for (let y = 0; y < height; y++) {
    const isGutter = (y % 420) < 28
    const row = y * width * 4
    for (let x = 0; x < width; x++) {
      const o = row + x * 4
      if (isGutter) {
        rgba[o] = 252; rgba[o + 1] = 252; rgba[o + 2] = 252; rgba[o + 3] = 255
      } else {
        s = (Math.imul(s, 1664525) + 1013904223) >>> 0
        const screentone = ((x + y) & 1) === 0 ? 190 : 240
        const v = (s & 15) === 0 ? 28 : screentone
        rgba[o] = v; rgba[o + 1] = v; rgba[o + 2] = v; rgba[o + 3] = 255
      }
    }
  }
  return rgba
}

const worker = available ? new native.NativeWorker(executable) : null
let peakNodeRssMiB = 0
let peakWorkerRssMiB = 0
let peakJsHeapMiB = 0

async function sampleMemory() {
  const mem = process.memoryUsage()
  peakNodeRssMiB = Math.max(peakNodeRssMiB, Math.round((mem.rss / 1048576) * 100) / 100)
  peakJsHeapMiB = Math.max(peakJsHeapMiB, Math.round((mem.heapUsed / 1048576) * 100) / 100)
  const wRss = await workerRssMiB(worker)
  if (wRss !== null) peakWorkerRssMiB = Math.max(peakWorkerRssMiB, wRss)
}

try {
  const report = {
    timestamp: new Date().toISOString(),
    machine: {
      os: `${os.type()} ${os.release()}`,
      platform: process.platform,
      arch: process.arch,
      cpu: os.cpus()[0]?.model ?? "unknown",
      logicalCpus: os.cpus().length,
      totalRamGiB: Math.round((os.totalmem() / 1073741824) * 100) / 100,
      node: process.version,
      nativeAvailable: available,
    },
    workloads: {},
  }

  // Workload 1: QA pixel metrics batch on 2000x3000 manga page with 48 ROIs
  const w = 2000
  const h = 3000
  const pageA = makeSyntheticMangaPage(w, h, 101)
  const pageB = new Uint8Array(pageA)
  for (let y = 200; y < 900; y++) {
    for (let x = 250; x < 1400; x++) {
      const o = (y * w + x) * 4
      pageB[o] = 248; pageB[o + 1] = 248; pageB[o + 2] = 248
    }
  }
  const rois = Array.from({ length: 48 }, (_, i) => ({
    id: `box-${i + 1}`,
    x: 0.04 + (i % 6) * 0.15,
    y: 0.04 + Math.floor(i / 6) * 0.11,
    w: 0.12,
    h: 0.09,
  }))
  await sampleMemory()

  const qaJs = await measureColdAndWarm(() => computeQaPixelMetricsJs(pageA, w, h, rois, { maxAxisSamples: 128 }), 5)
  let qaNative = null
  if (worker) {
    const refQa = computeQaPixelMetricsJs(pageA, w, h, rois, { maxAxisSamples: 128 })
    const gotQa = await worker.call("qa_pixel_metrics", { width: w, height: h, rois, maxAxisSamples: 128 }, pageA)
    assert.deepEqual(gotQa.result.aggregate, refQa.aggregate)
    qaNative = await measureColdAndWarm(() => worker.call("qa_pixel_metrics", { width: w, height: h, rois, maxAxisSamples: 128 }, pageA), 5)
    await sampleMemory()
  }
  report.workloads.qaPixelMetrics_2000x3000_48rois = {
    js: qaJs,
    native: qaNative,
    speedupWarmP50: qaNative ? Math.round((qaJs.warm.p50Ms / qaNative.warm.p50Ms) * 100) / 100 : null,
  }

  // Workload 2: Image diff on 2000x3000 (6 MP) with & without heatmap
  const diffJs = await measureColdAndWarm(() => computeImageDiffJs(pageA, pageB, w, h, { tileSize: 64, includeHeatmap: false }), 5)
  const diffHeatmapJs = await measureColdAndWarm(() => computeImageDiffJs(pageA, pageB, w, h, { tileSize: 64, includeHeatmap: true, heatmapMaxDim: 256 }), 5)
  let diffNative = null
  let diffHeatmapNative = null
  if (worker) {
    const packed = new Uint8Array(pageA.byteLength * 2)
    packed.set(pageA, 0)
    packed.set(pageB, pageA.byteLength)
    const refDiff = computeImageDiffJs(pageA, pageB, w, h, { tileSize: 64, includeHeatmap: true, heatmapMaxDim: 256 })
    const gotDiff = await worker.call("image_diff", { width: w, height: h, tileSize: 64, includeHeatmap: true, heatmapMaxDim: 256 }, packed)
    assert.equal(gotDiff.result.changedPixels, refDiff.changedPixels)
    assert.deepEqual(new Uint8ClampedArray(gotDiff.data), refDiff.heatmap.data)
    diffNative = await measureColdAndWarm(() => worker.call("image_diff", { width: w, height: h, tileSize: 64, includeHeatmap: false }, packed), 5)
    diffHeatmapNative = await measureColdAndWarm(() => worker.call("image_diff", { width: w, height: h, tileSize: 64, includeHeatmap: true, heatmapMaxDim: 256 }, packed), 5)
    await sampleMemory()
  }
  report.workloads.imageDiff_2000x3000_noHeatmap = {
    js: diffJs,
    native: diffNative,
    speedupWarmP50: diffNative ? Math.round((diffJs.warm.p50Ms / diffNative.warm.p50Ms) * 100) / 100 : null,
  }
  report.workloads.imageDiff_2000x3000_withHeatmap = {
    js: diffHeatmapJs,
    native: diffHeatmapNative,
    speedupWarmP50: diffHeatmapNative ? Math.round((diffHeatmapJs.warm.p50Ms / diffHeatmapNative.warm.p50Ms) * 100) / 100 : null,
  }

  // Workload 3: Single-pass region analysis on 2000x3000 (stride=1 dense)
  const regionJs = await measureColdAndWarm(() => analyzeImageRegionsJs(pageA, w, h, { bands: 48, tileCols: 12, tileRows: 16, stride: 1 }), 5)
  let regionNative = null
  if (worker) {
    const refReg = analyzeImageRegionsJs(pageA, w, h, { bands: 48, tileCols: 12, tileRows: 16, stride: 1 })
    const gotReg = await worker.call("region_analysis", { width: w, height: h, bands: 48, tileCols: 12, tileRows: 16, stride: 1 }, pageA)
    assert.deepEqual(gotReg.result.ocrQuality, refReg.ocrQuality)
    regionNative = await measureColdAndWarm(() => worker.call("region_analysis", { width: w, height: h, bands: 48, tileCols: 12, tileRows: 16, stride: 1 }, pageA), 5)
    await sampleMemory()
  }
  report.workloads.regionAnalysis_2000x3000_stride1 = {
    js: regionJs,
    native: regionNative,
    speedupWarmP50: regionNative ? Math.round((regionJs.warm.p50Ms / regionNative.warm.p50Ms) * 100) / 100 : null,
  }

  // Workload 4: Spatial index vs O(N^2) on 300 boxes
  let s = 777
  const rand = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 0x100000000 }
  const boxes300 = Array.from({ length: 300 }, (_, i) => ({
    id: `b${i}`, x: rand() * 0.9, y: rand() * 0.9, w: 0.04 + rand() * 0.05, h: 0.03 + rand() * 0.05,
  }))
  const bruteCollision = (boxes) => {
    const hits = new Map()
    for (let i = 0; i < boxes.length; i++) {
      const b = boxes[i]
      for (let j = 0; j < i; j++) {
        const a = boxes[j]
        const iw = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
        const ih = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
        if (iw > 0 && ih > 0 && iw * ih > Math.min(a.w * a.h, b.w * b.h) * 0.08) { hits.set(i, j); break }
      }
    }
    return hits
  }
  const bruteBench = await measureColdAndWarm(() => { for (let k = 0; k < 20; k++) bruteCollision(boxes300) }, 5)
  const sweepBench = await measureColdAndWarm(() => { for (let k = 0; k < 20; k++) firstPriorCollisions(boxes300, 0.08) }, 5)
  report.workloads.spatialIndex_300boxes_x20 = {
    bruteForce: bruteBench,
    sweepLine: sweepBench,
    speedupWarmP50: Math.round((bruteBench.warm.p50Ms / Math.max(0.01, sweepBench.warm.p50Ms)) * 100) / 100,
  }

  // Workload 5: 10-iteration memory churn with bounded pixel analysis cache
  const cache = createPixelAnalysisCache({ maxBytes: 8 * 1024 * 1024, maxProjectBytes: 4 * 1024 * 1024 })
  const churnStart = performance.now()
  for (let round = 0; round < 10; round++) {
    const projectId = `proj-${round}`
    for (let pg = 0; pg < 10; pg++) {
      const small = makeSyntheticMangaPage(320, 480, round * 100 + pg)
      const res = analyzeImageRegionsJs(small, 320, 480, { bands: 16, stride: 2 })
      cache.set({ projectId, pageId: `p-${pg}`, revision: 1, kind: "region" }, res)
    }
    cache.invalidateProject(projectId)
    await sampleMemory()
  }
  report.workloads.memoryChurn_10projects_x10pages = {
    elapsedMs: Math.round((performance.now() - churnStart) * 100) / 100,
    residualCacheEntries: cache.stats().entries,
    residualCacheBytes: cache.stats().estimatedBytes,
  }

  report.memory = {
    peakNodeRssMiB,
    peakWorkerRssMiB: available ? peakWorkerRssMiB : null,
    peakJsHeapMiB,
    note: "Node RSS and C# worker VmRSS are measured independently (not summed with shared pages); JS heap is V8 used heap only.",
  }

  const outPath = path.join(root, "artifacts", "nextgen-perf.json")
  await mkdir(path.dirname(outPath), { recursive: true })
  await writeFile(outPath, JSON.stringify(report, null, 2) + "\n")
  console.log(JSON.stringify(report, null, 2))
} finally {
  worker?.close()
}
