import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import native from "../desktop/native-worker.cjs"
import { nativeWorker } from "./native-worker.mjs"
import { computeSourceBandRange, findSmartSliceCuts } from "../src/webtoon.js"

const { available, executable } = nativeWorker()
if (!available) throw new Error("Build the native worker before running the webtoon benchmark.")

const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]

function makeGutterProbe(width, height, period = 180, gutter = 14, rowOffset = 0) {
  const pixels = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y++) {
    const gy = y + rowOffset
    const flat = gy % period < gutter
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4
      const v = flat ? 255 : ((x * 3 + gy * 5) % 210) + 25
      pixels[o] = v
      pixels[o + 1] = v
      pixels[o + 2] = v
      pixels[o + 3] = 255
    }
  }
  return pixels
}

async function measure(run, iterations = 3) {
  await run()
  const times = []
  for (let i = 0; i < iterations; i++) {
    const start = performance.now()
    await run()
    times.push(performance.now() - start)
  }
  return Math.round(median(times) * 100) / 100
}

async function benchmarkCuts() {
  const worker = new native.NativeWorker(executable)
  try {
    const results = []
    for (const [width, height] of [[512, 512], [512, 2048], [512, 4096]]) {
      const pixels = makeGutterProbe(width, height)
      const options = { width, height, targetHeight: 360, minSliceHeight: 140, searchWindow: 90 }
      const expected = findSmartSliceCuts(pixels, width, height, options)
      const reply = await worker.call("webtoon", { action: "find_cuts", ...options }, pixels)
      assert.deepEqual(reply.result.slices, expected)
      const jsMs = await measure(() => findSmartSliceCuts(pixels, width, height, options), 5)
      const nativeRpcMs = await measure(() => worker.call("webtoon", { action: "find_cuts", ...options }, pixels), 5)
      results.push({
        probe: `${width}x${height}`,
        slices: expected.length,
        jsMs,
        nativeRpcMs,
      })
    }
    return results
  } finally {
    worker.close()
  }
}

async function benchmarkStitchMode(mode) {
  const worker = new native.NativeWorker(executable)
  const pagesUsed = 6
  const srcWidth = 800
  const srcHeight = 1400
  const destWidth = 1200
  const destPageHeight = 2100
  const totalHeight = pagesUsed * destPageHeight
  let peak = 0
  let sampling = Promise.resolve()
  const sample = () => sampling = sampling.then(async () => {
    const pid = worker.child?.pid
    const dotnet = pid && process.platform === "linux"
      ? await readFile(`/proc/${pid}/status`, "utf8").catch(() => "")
      : ""
    const workerRss = Number(dotnet.match(/^VmRSS:\s+(\d+)/m)?.[1] ?? 0) * 1024
    peak = Math.max(peak, process.memoryUsage.rss() + workerRss)
  })
  const timer = setInterval(sample, 10)
  const start = performance.now()
  try {
    let png
    if (mode === "banded") {
      const begin = await worker.call("webtoon", {
        action: "stream_begin",
        width: destWidth,
        height: totalHeight,
        background: [255, 255, 255],
      })
      const sessionId = begin.result.sessionId
      const bandDestRows = Math.max(1, Math.floor(2_000_000 / Math.max(destWidth, srcWidth)))
      for (let p = 0; p < pagesUsed; p++) {
        for (let dy = 0; dy < destPageHeight; dy += bandDestRows) {
          const destRowCount = Math.min(bandDestRows, destPageHeight - dy)
          const { sourceRowStart, sourceHeight } = computeSourceBandRange(dy, destRowCount, srcHeight, destPageHeight)
          const band = makeGutterProbe(srcWidth, sourceHeight, 120, 10, sourceRowStart)
          await worker.call("webtoon", {
            action: "stream_band",
            sessionId,
            sourceWidth: srcWidth,
            sourceHeight,
            fullSourceHeight: srcHeight,
            sourceRowStart,
            fullDestHeight: destPageHeight,
            destRowStart: dy,
            destRowCount,
          }, band)
          await sample()
        }
      }
      const finish = await worker.call("webtoon", { action: "stream_finish", sessionId })
      png = finish.data
    } else {
      // Single-shot baseline: hold all 6 source pages simultaneously + allocate a full stitched destination buffer.
      const pages = Array.from({ length: pagesUsed }, () => makeGutterProbe(srcWidth, srcHeight, 120, 10, 0))
      const fullSource = new Uint8Array(srcWidth * srcHeight * pagesUsed * 4)
      for (let p = 0; p < pagesUsed; p++) fullSource.set(pages[p], p * srcWidth * srcHeight * 4)
      await sample()
      const begin = await worker.call("webtoon", {
        action: "stream_begin",
        width: destWidth,
        height: totalHeight,
        background: [255, 255, 255],
      })
      const sessionId = begin.result.sessionId
      for (let p = 0; p < pagesUsed; p++) {
        await worker.call("webtoon", {
          action: "stream_band",
          sessionId,
          sourceWidth: srcWidth,
          sourceHeight: srcHeight,
          fullSourceHeight: srcHeight,
          sourceRowStart: 0,
          fullDestHeight: destPageHeight,
          destRowStart: 0,
          destRowCount: destPageHeight,
        }, pages[p])
        await sample()
      }
      const finish = await worker.call("webtoon", { action: "stream_finish", sessionId })
      png = finish.data
    }
    await sample()
    const sha256 = createHash("sha256").update(png).digest("hex")
    console.log(JSON.stringify({
      mode,
      dimensions: `${destWidth}x${totalHeight}`,
      pages: pagesUsed,
      peakMiB: Math.round(peak / 1048576),
      elapsedMs: Math.round(performance.now() - start),
      pngKiB: Math.round(png.byteLength / 1024),
      sha256,
    }))
  } finally {
    clearInterval(timer)
    worker.close()
  }
}

if (process.argv[2] === "banded" || process.argv[2] === "full") {
  await benchmarkStitchMode(process.argv[2])
} else {
  const cuts = await benchmarkCuts()
  console.log("Gutter detection (find_cuts) JS vs C# (including KTR1):")
  for (const row of cuts) console.log(JSON.stringify(row))
  console.log("Vertical stitch PNG streaming (full-memory vs banded C# stream, identical output):")
  const reports = []
  for (const mode of ["full", "banded"]) {
    const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), mode], { encoding: "utf8" })
    if (result.status !== 0) throw new Error(result.stderr || "Webtoon benchmark subprocess failed.")
    const report = JSON.parse(result.stdout.trim())
    reports.push(report)
    console.log(JSON.stringify(report))
  }
  assert.equal(reports[0].sha256, reports[1].sha256, "banded stream must match full-page output byte-for-byte")
}
