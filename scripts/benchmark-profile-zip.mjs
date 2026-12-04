import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import JSZip from "jszip"
import { NativeWorker } from "../desktop/native-worker.cjs"
import { saveDesktopProfileZip } from "../src/native.js"
import { writeArchiveEntry } from "../src/export-presets.js"
import { nativeWorker } from "./native-worker.mjs"

const fixture = new URL("../test/fixtures/comic/lettered.png", import.meta.url)
const sliceCount = 100
const names = Array.from({ length: sliceCount }, (_, i) => String(i + 1).padStart(3, "0") + ".png")
const manifest = JSON.stringify({
  version: 1, app: "nixio", sliceCount,
  slices: names.map((file, i) => ({ order: i + 1, file })),
})
const { available, executable } = nativeWorker()
if (!available || process.platform !== "linux") throw new Error("This benchmark needs Linux and the built C# worker.")

async function run(mode, destination) {
  const worker = mode === "native" ? new NativeWorker(executable) : null
  const digest = createHash("sha256")
  let peak = 0
  let sampling = Promise.resolve()
  const sample = () => sampling = sampling.then(async () => {
    const pid = worker?.child?.pid
    const dotnet = pid ? await readFile(`/proc/${pid}/status`, "utf8").catch(() => "") : ""
    const workerRss = Number(dotnet.match(/^VmRSS:\s+(\d+)/m)?.[1] ?? 0) * 1024
    peak = Math.max(peak, process.memoryUsage.rss() + workerRss)
  })
  const timer = setInterval(sample, 10)
  async function writeEntries(write) {
    for (const name of names) {
      const bytes = await readFile(fixture)
      digest.update(bytes)
      await write(name, worker ? new Blob([bytes]) : bytes)
    }
    digest.update(manifest)
    await write("manifest.json", manifest)
    return sliceCount
  }

  const start = performance.now()
  try {
    if (worker) {
      await saveDesktopProfileZip("chapter.zip", writeEntries, {
        async projectBegin() { return (await worker.call("zipProfileBegin", { path: destination })).result },
        async projectWrite(id, operation, options, bytes) {
          return (await worker.call(operation, { ...options, id }, bytes)).result
        },
      })
    } else {
      const zip = new JSZip()
      await writeEntries((name, content) => { writeArchiveEntry(zip, name, content) })
      const bytes = await zip.generateAsync({ type: "nodebuffer" })
      await sample()
      await writeFile(destination, bytes)
    }
    await sample()
    console.log(JSON.stringify({
      mode, peakMiB: Math.round(peak / 1048576), elapsedMs: Math.round(performance.now() - start),
      bytes: (await stat(destination)).size, expectedDigest: digest.digest("hex"),
    }))
  } finally {
    clearInterval(timer)
    worker?.close()
  }
}

if (process.argv[2] === "web" || process.argv[2] === "native") {
  await run(process.argv[2], process.argv[3])
} else {
  const directory = await mkdtemp(path.join(os.tmpdir(), "nixio-zip-benchmark-"))
  try {
    for (const mode of ["web", "native"]) {
      const destination = path.join(directory, mode + ".zip")
      const result = spawnSync(process.execPath, [fileURLToPath(import.meta.url), mode, destination], { encoding: "utf8" })
      if (result.status !== 0) throw new Error(result.stderr || "Benchmark subprocess failed.")
      const { expectedDigest, ...report } = JSON.parse(result.stdout)
      const zip = await JSZip.loadAsync(await readFile(destination), { checkCRC32: true })
      assert.deepEqual(Object.keys(zip.files), [...names, "manifest.json"])
      const actual = createHash("sha256")
      for (const entry of [...names, "manifest.json"]) actual.update(await zip.file(entry).async("nodebuffer"))
      assert.equal(actual.digest("hex"), expectedDigest)
      console.log(JSON.stringify(report))
    }
    console.log("Includes Node and C# worker RSS. Measures archive writing only, including KTR1 and disk writes.")
  } finally {
    console.log("Removing benchmark directory " + directory)
    await rm(directory, { recursive: true, force: true })
  }
}
