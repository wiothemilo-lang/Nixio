import assert from "node:assert/strict"
import test from "node:test"
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import JSZip from "jszip"
import { NativeWorker } from "../desktop/native-worker.cjs"
import { ProjectFiles } from "../desktop/project-files.cjs"
import { exportArchiveDate, exportManifest, planExportSlices, resolveExportProfile, serializeExportManifest, writeArchiveEntry } from "../src/export-presets.js"
import { nativeWorker } from "../scripts/native-worker.mjs"
import { saveDesktopProfileZip } from "../src/native.js"

const { available, executable } = nativeWorker()
const png = await readFile(new URL("./fixtures/comic/english.png", import.meta.url))
const pngDimensions = { width: png.readUInt32BE(16), height: png.readUInt32BE(20) }
const profile = resolveExportProfile("goc")

async function setup(t) {
  const folder = await mkdtemp(path.join(os.tmpdir(), "nixio-profile-zip-"))
  const worker = new NativeWorker(executable)
  t.after(async () => {
    worker.close()
    await rm(folder, { recursive: true, force: true })
  })
  return { folder, worker, destination: path.join(folder, "chapter.zip") }
}

test("desktop profile stream matches the Web ZIP entries and writes deterministic archives", { skip: !available }, async t => {
  const { folder, worker, destination } = await setup(t)
  const files = new ProjectFiles(worker, folder, () => null, {
    showSaveDialog: async (_, options) => {
      assert.equal(options.defaultPath, "nixio-goc.zip")
      assert.deepEqual(options.filters[0].extensions, ["zip"])
      return { filePath: destination }
    },
  })
  const plans = [1, 2].map(order => {
    const pageName = `Trang ${order}.png`
    return { pageName, plan: planExportSlices(profile, { ...pngDimensions, pageName, order }) }
  })
  const manifest = serializeExportManifest(exportManifest({ profile, plans }))
  const entries = plans.map(({ plan }) => [plan.slices[0].fileName, new Blob([png])])
  entries.push(["manifest.json", manifest])
  const writeEntries = async append => {
    for (const [name, content] of entries) await append(name, content)
    return plans.length
  }
  assert.equal(await saveDesktopProfileZip("nixio-goc.zip", writeEntries, filesBridge(files)), 2)
  const first = await readFile(destination)
  await saveDesktopProfileZip("nixio-goc.zip", writeEntries, filesBridge(files))
  assert.deepEqual(await readFile(destination), first)
  assert.deepEqual(await files.catalog.list(), [], "exporting must not change the recovery library")

  const zip = await JSZip.loadAsync(first, { checkCRC32: true })
  const web = new JSZip()
  for (const [name, content] of entries) {
    writeArchiveEntry(web, name, typeof content === "string" ? content : await content.arrayBuffer())
  }
  const reference = await JSZip.loadAsync(await web.generateAsync({ type: "nodebuffer" }))
  assert.deepEqual(Object.keys(zip.files), Object.keys(reference.files))
  for (const [name] of entries) {
    assert.deepEqual(await zip.file(name).async("nodebuffer"), await reference.file(name).async("nodebuffer"))
    assert.equal(zip.file(name).date.toISOString(), exportArchiveDate.toISOString())
  }
})

function filesBridge(files) {
  return { projectBegin: (...args) => files.begin(...args), projectWrite: (...args) => files.write(...args) }
}

test("a failed profile archive preserves the old file and cleans up its temporary transfer", { skip: !available }, async t => {
  const { folder, worker, destination } = await setup(t)
  const previous = Buffer.from("previous archive")
  await writeFile(destination, previous)
  const files = new ProjectFiles(worker, folder, () => null, {
    showSaveDialog: async () => ({ filePath: destination }),
  })
  await assert.rejects(saveDesktopProfileZip("nixio-goc.zip", async append => {
    await append("01.png", new Blob([png]))
    return 1
  }, filesBridge(files)), { message: "PROFILE_ZIP_FAILED" })
  await assert.rejects(saveDesktopProfileZip("nixio-goc.zip", async append => {
    await append("01.png", new Blob([png]))
    await append("../02.png", new Blob([png]))
  }, filesBridge(files)), { message: "PROFILE_ZIP_FAILED" })
  assert.deepEqual(await readFile(destination), previous)
  assert.deepEqual(await readdir(folder), ["chapter.zip"])
})

test("the profile archive validates entry order before accepting the final manifest", { skip: !available }, async t => {
  const { worker, destination } = await setup(t)
  const { result: { id } } = await worker.call("zipProfileBegin", { path: destination })
  await assert.rejects(worker.call("zipAppend", { id, name: "01.png" }, png), /PNG ZIP transfer/)
  await worker.call("zipProfileEntry", { id, name: "01.png" }, png)
  await assert.rejects(worker.call("zipProfileEntry", { id, name: "01.png" }, png), /Invalid profile slice/)
  const manifest = name => Buffer.from(JSON.stringify({
    version: 1, app: "nixio", sliceCount: 1, slices: [{ order: 1, file: name }],
  }))
  await assert.rejects(worker.call("zipProfileEntry", { id, name: "manifest.json" }, manifest("02.png")), /does not match/)
  await worker.call("zipProfileEntry", { id, name: "manifest.json" }, manifest("01.png"))
  await assert.rejects(worker.call("zipProfileEntry", { id, name: "02.png" }, png), /last entry/)
  await worker.call("fileCommit", { id })
  assert.deepEqual(Object.keys((await JSZip.loadAsync(await readFile(destination))).files), ["01.png", "manifest.json"])
})

test("cancelling the native save dialog does not render or write any slices", async () => {
  assert.equal(await saveDesktopProfileZip("nixio-goc.zip", () => assert.fail("must not encode"), {
    projectBegin: async () => null,
    projectWrite: async () => assert.fail("no transfer was opened"),
  }), false)
})
