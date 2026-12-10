import assert from "node:assert/strict"
import { mkdir, writeFile, readFile } from "node:fs/promises"
import os from "node:os"
import native from "../desktop/native-worker.cjs"
import { nativeWorker } from "./native-worker.mjs"
import { transformPixels } from "../src/pixel-ops.js"

const { available, executable } = nativeWorker()
if (!available) throw new Error("Build the native worker before running the filter benchmark.")
const worker = new native.NativeWorker(executable)
const rankOnly = process.argv.includes("--rank-only")
const results = []
async function workerRssMiB() {
  if (process.platform !== "linux" || !worker.child?.pid) return null
  const status = await readFile(`/proc/${worker.child.pid}/status`, "utf8").catch(() => "")
  const kib = /VmRSS:\s+(\d+)/.exec(status)?.[1]
  return kib ? Math.round(Number(kib) / 1024 * 100) / 100 : null
}
const median = values => values.sort((a, b) => a - b)[Math.floor(values.length / 2)]
async function time(run) {
  await run()
  const samples = []
  for (let i = 0; i < 3; i++) {
    const start = performance.now()
    await run()
    samples.push(performance.now() - start)
  }
  return Math.round(median(samples) * 100) / 100
}
try {
  for (const width of rankOnly ? [256, 1024, 2048] : [1024, 2048]) {
    const height = width
    let seed = 12345
    const pixels = new Uint8Array(width * height * 4)
    for (let i = 0; i < pixels.length; i += 4) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      const value = 210 + (seed >>> 24) % 46
      pixels.set([value, value, value, i % 52 ? 255 : 0], i)
    }
    for (const [operation, extra, nativeOperation, nativeExtra] of [
      ["despeckle", { radius: 3 }, "rank_filter", { radius: 3 }],
      ["rank_filter", { radius: 8, shape: "diamond", percentile: 25 }, "rank_filter", { radius: 8, shape: "diamond", percentile: 25 }],
      ["mask_adjust", { feather: 8, expand: 0 }, "mask_adjust", { feather: 8, expand: 0 }],
      ["tone", { mode: "auto-threshold" }, "tone", { mode: "auto-threshold" }],
      ["tone", { mode: "levels", gamma: 1.8 }, "tone", { mode: "levels", gamma: 1.8 }],
      ["spatial_filter", { mode: "unsharp", radius: 8 }, "spatial_filter", { mode: "unsharp", radius: 8 }],
      ["spatial_filter", { mode: "adaptive-threshold", radius: 8 }, "spatial_filter", { mode: "adaptive-threshold", radius: 8 }],
    ]) {
      if (rankOnly && nativeOperation !== "rank_filter") continue
      const options = { width, height, ...extra }
      const nativeOptions = { width, height, ...nativeExtra }
      const js = () => transformPixels(operation, options, pixels)
      const cs = () => worker.call(nativeOperation, nativeOptions, pixels)
      assert.deepEqual(new Uint8ClampedArray((await cs()).data), js())
      const jsMs = await time(js)
      const nativeRpcMs = await time(cs)
      const row = { operation, options, jsMs, nativeRpcMs, nodeRssMiB: Math.round(process.memoryUsage().rss / 1048576 * 100) / 100, workerRssMiB: await workerRssMiB(), speedup: Math.round(jsMs / nativeRpcMs * 100) / 100 }
      results.push(row)
      console.log(JSON.stringify(row))
    }
  }
} finally { worker.close() }
await mkdir("artifacts", { recursive: true })
await writeFile("artifacts/filters-benchmark.json", JSON.stringify({
  node: process.version, platform: process.platform, arch: process.arch, cpu: os.cpus()[0]?.model,
  note: "Synthetic pixels; median of 3 warm runs. Native timing includes KTR1/stdio copies, not Electron IPC or Canvas encoding. JS timing includes output allocation. RSS is sampled after warm runs, not a peak or isolated allocation cost; worker RSS is Linux-only. No timing gate.",
  results,
}, null, 2))
