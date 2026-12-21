import assert from "node:assert/strict"
import test from "node:test"

// src/native.js binds the desktop bridge at import time, so the fake bridge must exist before
// the controller modules load. Every test swaps `native` and the project spies on this object.
const bridge = {
  native: undefined,
  projectBegin: async () => null,
  projectWrite: async () => true,
}
globalThis.khungThoaiDesktop = bridge

// Node has no createImageBitmap; the exporter decodes each composed page with it. The canvas
// mock below stamps the pixel size on every blob it encodes, and the stub reads it back.
// Every decode is recorded by blob identity so a test can prove the render pass re-composes
// pages instead of retaining every page's PNG between passes.
const decodedBlobSeqs = []
globalThis.createImageBitmap = async (blob) => {
  decodedBlobSeqs.push(blob.encodeSeq)
  return {
    width: blob.pixelWidth,
    height: blob.pixelHeight,
    close() {},
  }
}

const { defaultLayers, setLayerOpacity } = await import("../src/layers.js")
const { setupExports } = await import("../src/controllers/export.js")
const JSZip = (await import("jszip")).default

// Replaces the globals the export flow touches: canvas 2D, anchor downloads, object URLs and
// the 30 s revoke timer saveFile schedules (unref'd so it cannot hold the test process open).
// Returns the captures plus a restore that must run when the drive finishes.
function installPage() {
  const previous = {
    document: globalThis.document,
    createObjectURL: URL.createObjectURL,
    revokeObjectURL: URL.revokeObjectURL,
    setTimeout: globalThis.setTimeout,
  }
  const downloads = []
  const blobs = []
  let encodeSeq = 0

  const contextFor = (canvas) => ({
    canvas,
    globalAlpha: 1,
    fillStyle: "",
    save() {},
    restore() {},
    clearRect() {},
    fillRect() {},
    drawImage() {},
    fillText() {},
    strokeText() {},
    measureText: (text) => ({ width: String(text).length * 6 }),
    getImageData: (x, y, width, height) => ({
      data: new Uint8ClampedArray(Math.max(0, width * height * 4)),
      width,
      height,
    }),
    putImageData() {},
    beginPath() {},
    closePath() {},
    clip() {},
    rect() {},
    moveTo() {},
    lineTo() {},
    arcTo() {},
    ellipse() {},
    arc() {},
    fill() {},
    stroke() {},
    translate() {},
    rotate() {},
    scale() {},
  })

  globalThis.document = {
    createElement(tag) {
      if (tag === "canvas") {
        const canvas = {
          width: 0,
          height: 0,
          getContext: () => (canvas.context ??= contextFor(canvas)),
          // Bytes depend on the geometry alone, so the same plan always yields the same archive.
          toBlob(resolve, type) {
            const bytes = new TextEncoder().encode(JSON.stringify({ w: canvas.width, h: canvas.height, type }))
            const blob = new Blob([bytes], { type: type ?? "image/png" })
            blob.pixelWidth = canvas.width
            blob.pixelHeight = canvas.height
            blob.encodeSeq = ++encodeSeq
            resolve(blob)
          },
        }
        return canvas
      }
      if (tag === "a") {
        return {
          href: "",
          download: "",
          click() { downloads.push({ name: this.download, href: this.href }) },
          remove() {},
        }
      }
      return {
        style: {},
        dataset: {},
        children: [],
        setAttribute() {},
        append() {},
        replaceChildren() {},
        addEventListener() {},
        classList: { add() {}, remove() {}, toggle() {} },
      }
    },
    body: { append() {} },
    querySelectorAll: () => [],
    querySelector: () => null,
    getElementById: () => null,
    addEventListener() {},
    createTextNode: (text) => ({ textContent: text }),
  }

  URL.createObjectURL = (blob) => {
    blobs.push(blob)
    return `blob:spy-${blobs.length}`
  }
  URL.revokeObjectURL = () => {}
  globalThis.setTimeout = (callback, ms, ...args) => {
    const timer = previous.setTimeout(callback, ms, ...args)
    timer.unref?.()
    return timer
  }

  return {
    downloads,
    blobs,
    restore() {
      globalThis.document = previous.document
      URL.createObjectURL = previous.createObjectURL
      URL.revokeObjectURL = previous.revokeObjectURL
      globalThis.setTimeout = previous.setTimeout
      bridge.native = undefined
    },
  }
}

function createById() {
  const elements = new Map()
  const byId = (id) => {
    if (!elements.has(id)) {
      const listeners = new Map()
      const element = {
        id,
        value: "",
        textContent: "",
        hidden: false,
        open: false,
        returnValue: "",
        dataset: {},
        style: { setProperty() {} },
        classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
        children: [],
        onclick: null,
        onchange: null,
        addEventListener(type, handler) { listeners.set(type, handler) },
        dispatch(type, event) { return listeners.get(type)?.(event) },
        removeEventListener() {},
        append(...nodes) { element.children.push(...nodes) },
        replaceChildren(...nodes) { element.children = nodes },
        setAttribute(name, value) { element[name] = value },
        getAttribute(name) { return element[name] },
        showModal() { element.open = true },
        close() { element.open = false },
        querySelectorAll: () => [],
        querySelector: () => null,
        focus() {},
        click() { element.onclick?.() },
        scrollIntoView() {},
        remove() {},
      }
      elements.set(id, element)
    }
    return elements.get(id)
  }
  return { byId, elements }
}

// A translucent text layer keeps exportPage on the renderer canvas path even when the fake
// bridge advertises native capabilities, so both ZIP branches share one export code path.
function makePage(name, width = 800, height = 6400) {
  const layers = defaultLayers()
  setLayerOpacity(layers.find((layer) => layer.kind === "text"), 0.5)
  return {
    id: `id-${name}`,
    name,
    image: { naturalWidth: width, naturalHeight: height },
    boxes: [],
    unplaced: [],
    retouchStrokes: [],
    layers,
  }
}

function baseSetup(state, byId, notifications, native) {
  return {
    state,
    byId,
    status() {},
    renderPages() {},
    selectedPage: () => null,
    selectPage() {},
    selectBox() {},
    listButton: (label, onClick) => ({ label, onClick }),
    projectBusy: () => false,
    readTranslationSettings: () => ({}),
    isNativeReady: () => native,
    commitLiveForm() {},
    checkpoint() {},
    render() {},
    changed() {},
    notify: (entry) => notifications.push(entry),
  }
}

// Drives the real zip dialog close handler end to end: open the dialog from the bulk bar,
// pick the format and profile, type a name, confirm, and wait for the export to settle.
async function runZipExport({ pages, format = "profile", profileId = "naver", zipName = "", native = false }) {
  const page = installPage()
  try {
    const { byId } = createById()
    const state = { projectId: "proj-export", pages, queue: [], exporting: false, openingProject: false }
    const notifications = []
    const begins = []
    const writes = []

    bridge.native = native
      ? async (operation) => (operation === "capabilities"
        ? { result: { version: 1, minProtocol: 1, maxProtocol: 1, operations: ["zipProfileEntry"] } }
        : { result: {} })
      : undefined
    bridge.projectBegin = async (mode, name) => {
      begins.push([mode, name])
      return { id: "transfer-1" }
    }
    bridge.projectWrite = async (id, operation, params, data) => {
      writes.push({ operation, name: params?.name, data })
      return true
    }

    const api = setupExports(baseSetup(state, byId, notifications, native))

    byId("export-all").onclick()
    byId("zip-format").value = format
    byId("export-profile").value = profileId
    byId("zip-name").value = zipName
    const dialog = byId("zip-dialog")
    dialog.returnValue = "export"
    dialog.dispatch("close")

    // performExport notifies on success and on failure; poll until the async chain settles.
    for (let round = 0; round < 500 && !notifications.length; round++) {
      await new Promise((resolve) => setImmediate(resolve))
    }
    assert.ok(notifications.length, "the export settled with a notification")

    return { api, byId, state, notifications, begins, writes, downloads: page.downloads, blobs: page.blobs }
  } finally {
    page.restore()
  }
}

// Two 800x6400 pages under the NAVER profile (800 px wide, 2000 px slices, JPEG) plan four
// slices each, so the archive carries eight slices plus the manifest.
const sliceNames = [
  "01-Trang 1.jpg", "02-Trang 1.jpg", "03-Trang 1.jpg", "04-Trang 1.jpg",
  "05-Trang 2.jpg", "06-Trang 2.jpg", "07-Trang 2.jpg", "08-Trang 2.jpg",
]

function makePages() {
  return [makePage("Trang 1"), makePage("Trang 2")]
}

async function readWebArchive(blobs, { manifest = true } = {}) {
  assert.equal(blobs.length, 1, "exactly one archive blob was saved")
  const zip = await JSZip.loadAsync(await blobs[0].arrayBuffer())
  const entries = {}
  for (const name of Object.keys(zip.files)) {
    entries[name] = await zip.files[name].async("uint8array")
  }
  const parsed = manifest ? JSON.parse(await zip.files["manifest.json"].async("string")) : null
  return { names: Object.keys(zip.files), manifest: parsed, entries }
}

test("the profile ZIP export downloads under the custom name typed in the dialog", async () => {
  const run = await runZipExport({ pages: makePages(), zipName: "Chương 1" })
  assert.equal(run.notifications[0].kind, "success")
  assert.equal(run.downloads.length, 1)
  assert.equal(run.downloads[0].name, "Chương 1.zip")

  const archive = await readWebArchive(run.blobs)
  assert.deepEqual([...archive.names].sort(), [...sliceNames, "manifest.json"].sort())
  assert.equal(archive.manifest.sliceCount, 8)
  assert.deepEqual(archive.manifest.slices.map((slice) => slice.file), sliceNames)
  assert.equal(archive.manifest.profile.id, "naver")
})

test("the profile ZIP export honours a second, different custom name", async () => {
  const run = await runZipExport({ pages: makePages(), zipName: "Chapter 02 final" })
  assert.equal(run.notifications[0].kind, "success")
  assert.equal(run.downloads[0].name, "Chapter 02 final.zip")
})

test("an empty ZIP name field keeps the historical nixio-profile default", async () => {
  for (const zipName of ["", "   "]) {
    const run = await runZipExport({ pages: makePages(), zipName })
    assert.equal(run.notifications[0].kind, "success")
    assert.equal(run.downloads[0].name, "nixio-naver.zip", `name field ${JSON.stringify(zipName)}`)
  }
})

test("a ZIP name needing normalization is stemmed and kept verbatim", async () => {
  const run = await runZipExport({ pages: makePages(), zipName: "Chương 1: \"Đặc biệt\".zip" })
  assert.equal(run.notifications[0].kind, "success")
  assert.equal(run.downloads[0].name, "Chương 1_ _Đặc biệt_.zip")
})

test("the native profile ZIP branch opens the save transfer under the custom name", async () => {
  const run = await runZipExport({ pages: makePages(), zipName: "Chương 1", native: true })
  assert.equal(run.notifications[0].kind, "success")
  assert.deepEqual(run.begins, [["profile-zip", "Chương 1.zip"]])

  const entries = run.writes.filter((write) => write.operation === "zipProfileEntry")
  assert.deepEqual(entries.map((write) => write.name), [...sliceNames, "manifest.json"])
  assert.equal(run.writes.at(-1).operation, "fileCommit")
  const manifest = JSON.parse(new TextDecoder().decode(entries.at(-1).data))
  assert.deepEqual(manifest.slices.map((slice) => slice.file), sliceNames)
})

test("the native branch keeps the default name when the dialog name field is empty", async () => {
  const run = await runZipExport({ pages: makePages(), native: true })
  assert.equal(run.notifications[0].kind, "success")
  assert.deepEqual(run.begins, [["profile-zip", "nixio-naver.zip"]])
})

test("the archive contents are identical whatever name the dialog saves under", async () => {
  const custom = await runZipExport({ pages: makePages(), zipName: "Chương 1" })
  const bare = await runZipExport({ pages: makePages() })
  const native = await runZipExport({ pages: makePages(), zipName: "Chương 1", native: true })

  const customArchive = await readWebArchive(custom.blobs)
  const bareArchive = await readWebArchive(bare.blobs)
  assert.deepEqual(customArchive.names, bareArchive.names)
  assert.deepEqual(customArchive.manifest, bareArchive.manifest)
  for (const name of customArchive.names) {
    assert.deepEqual(customArchive.entries[name], bareArchive.entries[name], `entry ${name}`)
  }

  // The native transfer carries the same entry names, manifest and slice bytes as the JSZip run.
  const nativeEntries = native.writes.filter((write) => write.operation === "zipProfileEntry")
  assert.deepEqual(nativeEntries.map((write) => write.name), customArchive.names)
  for (const write of nativeEntries) {
    const expected = write.name === "manifest.json"
      ? new TextEncoder().encode(JSON.stringify(customArchive.manifest, null, 2))
      : customArchive.entries[write.name]
    assert.deepEqual(new Uint8Array(write.data), expected, `native entry ${write.name}`)
  }
})

test("the automatic export workflow keeps the default profile ZIP name", async () => {
  const page = installPage()
  try {
    const { byId } = createById()
    const pages = makePages()
    const state = { projectId: "proj-export", pages, queue: [], exporting: false, openingProject: false }
    const notifications = []
    bridge.native = undefined
    const api = setupExports(baseSetup(state, byId, notifications, false))
    byId("export-profile").value = "naver"

    const outcome = await api.exportWorkflow(() => {}, () => true)
    assert.equal(outcome, "done")
    assert.equal(page.downloads.length, 1)
    assert.equal(page.downloads[0].name, "nixio-naver.zip")
  } finally {
    page.restore()
  }
})

test("the plain PNG ZIP branch keeps its existing name shape", async () => {
  const run = await runZipExport({ pages: makePages(), format: "png", zipName: "Chương 1" })
  assert.equal(run.notifications[0].kind, "success")
  assert.equal(run.downloads[0].name, "Chương 1-png.zip")
  const archive = await readWebArchive(run.blobs, { manifest: false })
  assert.deepEqual([...archive.names].sort(), ["01-Trang 1.png", "02-Trang 2.png"].sort())
})

// --- Batch-wide sequence padding -----------------------------------------------------------------
// The WEBTOON Canvas preset cuts an 800x6400 page into four 1600 px slices and NAVER cuts it into
// four 2000 px slices, so 25 such pages make exactly the 100-slice batch whose names used to mix
// two- and three-digit sequences (09, 097, 098, 099, 10, 100, 11 when sorted as strings).
function makeSlicePages(count, { height = 6400 } = {}) {
  return Array.from({ length: count }, (_, index) => makePage(`Trang ${index + 1}`, 800, height))
}

function sliceFilesOf(archive) {
  return archive.manifest.slices.map((slice) => slice.file)
}

function sortedSliceNames(names) {
  return [...names].filter((name) => name !== "manifest.json").sort()
}

for (const profileId of ["webtoon-canvas", "naver"]) {
  test(`a 100-slice ${profileId} export pads every sequence to one batch width`, async () => {
    const run = await runZipExport({ pages: makeSlicePages(25), profileId })
    assert.equal(run.notifications[0].kind, "success")
    const archive = await readWebArchive(run.blobs)
    assert.equal(archive.manifest.sliceCount, 100)
    const manifestFiles = sliceFilesOf(archive)
    const extension = profileId === "naver" ? "jpg" : "png"
    assert.equal(manifestFiles[0], `001-Trang 1.${extension}`)
    assert.equal(manifestFiles.at(-1), `100-Trang 25.${extension}`)
    // String sorting the archive entries must reproduce the manifest order exactly.
    assert.deepEqual(sortedSliceNames(archive.names), manifestFiles)
    for (const file of manifestFiles) {
      assert.ok(archive.names.includes(file), `manifest file ${file} exists in the archive`)
    }
  })
}

test("a 99-slice profile export keeps the two-digit sequence names it always used", async () => {
  // 24 pages of four slices plus one 800x4000 page of three slices: 99 in total.
  const pages = [...makeSlicePages(24), makePage("Trang 25", 800, 4000)]
  const run = await runZipExport({ pages, profileId: "webtoon-canvas" })
  assert.equal(run.notifications[0].kind, "success")
  const archive = await readWebArchive(run.blobs)
  assert.equal(archive.manifest.sliceCount, 99)
  const manifestFiles = sliceFilesOf(archive)
  assert.equal(manifestFiles[0], "01-Trang 1.png")
  assert.equal(manifestFiles.at(-1), "99-Trang 25.png")
  assert.deepEqual(sortedSliceNames(archive.names), manifestFiles)
})

test("a 101-slice profile export widens every sequence to the batch width", async () => {
  // 25 pages of four slices plus one 800x1600 page of a single slice: 101 in total.
  const pages = [...makeSlicePages(25), makePage("Trang 26", 800, 1600)]
  const run = await runZipExport({ pages, profileId: "webtoon-canvas" })
  assert.equal(run.notifications[0].kind, "success")
  const archive = await readWebArchive(run.blobs)
  assert.equal(archive.manifest.sliceCount, 101)
  const manifestFiles = sliceFilesOf(archive)
  assert.equal(manifestFiles[0], "001-Trang 1.png")
  assert.equal(manifestFiles.at(-1), "101-Trang 26.png")
  assert.deepEqual(sortedSliceNames(archive.names), manifestFiles)
})

test("duplicate page names sort in manifest order on both ZIP branches", async () => {
  const duplicatePages = () => Array.from({ length: 25 }, (_, index) => ({
    ...makePage("Trang", 800, 6400),
    id: `duplicate-${index}`,
  }))
  const web = await runZipExport({ pages: duplicatePages(), profileId: "webtoon-canvas" })
  const native = await runZipExport({ pages: duplicatePages(), profileId: "webtoon-canvas", native: true })
  assert.equal(web.notifications[0].kind, "success")
  assert.equal(native.notifications[0].kind, "success")

  const archive = await readWebArchive(web.blobs)
  const manifestFiles = sliceFilesOf(archive)
  assert.equal(archive.manifest.sliceCount, 100)
  assert.equal(manifestFiles[0], "001-Trang.png")
  assert.equal(manifestFiles.at(-1), "100-Trang.png")
  assert.deepEqual(sortedSliceNames(archive.names), manifestFiles)

  // Both ZIP-packing branches share the same output names, so the native transfer must match.
  const nativeNames = native.writes
    .filter((write) => write.operation === "zipProfileEntry")
    .map((write) => write.name)
  assert.deepEqual(nativeNames, archive.names)
  const manifestWrite = native.writes.find((write) => write.name === "manifest.json")
  const nativeManifest = JSON.parse(new TextDecoder().decode(manifestWrite.data))
  assert.deepEqual(nativeManifest.slices.map((slice) => slice.file), manifestFiles)
  assert.deepEqual(sortedSliceNames(nativeNames), manifestFiles)
})

test("the profile export re-composes each page for the render pass instead of retaining PNGs", async () => {
  decodedBlobSeqs.length = 0
  const run = await runZipExport({ pages: makePages() })
  assert.equal(run.notifications[0].kind, "success")
  // Two passes over two pages: every decode must be a fresh blob. Retaining every page's PNG
  // until the render pass (the previous behavior) decodes the same blob twice and holds a whole
  // chapter in memory at once.
  assert.equal(decodedBlobSeqs.length, 4)
  assert.equal(new Set(decodedBlobSeqs).size, 4, "no page PNG is retained and decoded twice")
})
