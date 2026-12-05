import assert from "node:assert/strict"
import test from "node:test"
import { setupComicPage } from "../src/controllers/comic-page.js"
import { setupScanGeometry } from "../src/controllers/scan-geometry.js"
import { comicPageLayout, normalizeComicLayout } from "../src/comic-page.js"
import { rectifyScan } from "../src/scan-geometry.js"

function controls() {
  const dom = new Map()
  const byId = id => {
    if (!dom.has(id)) dom.set(id, {
      open: false, value: "", options: [], dataset: {}, style: {},
      get valueAsNumber() { return Number(this.value) },
      checkValidity: () => true,
      setAttribute() {},
      querySelectorAll: () => [byId("corner0"), byId("corner1"), byId("corner2"), byId("corner3")],
      showModal() { this.open = true },
      close() { this.open = false
        this.onclose() },
      replaceChildren(...options) { this.options = options },
      focus() {},
      getContext: () => ({
        drawImage() {}, translate() {}, rotate() {}, scale() {}, fillRect() {}, strokeRect() {},
        getImageData: () => ({ data: new Uint8ClampedArray(24).fill(255), width: 3, height: 2 }),
        putImageData() {},
      }),
    })
    return dom.get(id)
  }
  return { byId, doc: { createElement: () => byId("detached-canvas") } }
}

function stub(t, name, replacement) {
  const old = Object.getOwnPropertyDescriptor(globalThis, name)
  Object.defineProperty(globalThis, name, { configurable: true, value: replacement })
  t.after(() => {
    if (old) Object.defineProperty(globalThis, name, old)
    else delete globalThis[name]
  })
}

test("applying scan geometry commits one edit and leaves the new working page as its baseline", async t => {
  stub(t, "requestAnimationFrame", callback => {
    callback()
    return 1
  })
  stub(t, "cancelAnimationFrame", () => {})
  stub(t, "ImageData", class { constructor(data) { this.data = data } })
  const { byId, doc } = controls()
  const image = { naturalWidth: 3, naturalHeight: 2 }
  const page = { image, file: { name: "source.jpg" }, name: "source.jpg", originalFile: {} }
  const state = { projectId: "id", pages: [page] }
  const closed = [], sizes = [], history = [], statuses = []
  setupScanGeometry({
    byId, doc, state, selectedPage: () => page, projectBusy: () => Boolean(state.processingNative),
    t: key => key, msg: key => key, status: text => statuses.push(text),
    render() {}, renderPages() {}, checkpoint: () => history.push(page.image),
    filenameStem: () => "source",
    async canvasPageFile(canvas, name) {
      sizes.push([canvas.width, canvas.height])
      return { name }
    },
    async openImage(file) { return { image: { edited: true }, file, url: "new" } },
    releaseImage: value => closed.push(value),
    processPixels: async (_, options, data) => rectifyScan(data, options),
  })
  byId("open-scan-geometry").onclick()
  byId("scan-geometry-rotate").onclick()
  await byId("scan-geometry-form").onsubmit({ preventDefault() {} })
  assert.deepEqual(sizes, [[2, 3]])
  assert.deepEqual(history, [image])
  assert.equal(page.file.name, "source.png")
  assert.equal(page.originalFile, undefined)
  assert.equal(page.image.edited, true)
  assert.equal(state.processingNative, false)
  assert.deepEqual(statuses, ["scanGeometry.done"])
  assert.deepEqual(closed, [])
  assert.equal(byId("scan-geometry-dialog").open, false)
})

test("editing a comic layout stages geometry until save and commits one change", async t => {
  stub(t, "Option", class { constructor(text, value) { Object.assign(this, { text, value }) } })
  const { byId, doc } = controls()
  const image = {}
  const page = { name: "comic.png", comicLayout: normalizeComicLayout(comicPageLayout("two")), image }
  const state = { pages: [page], projectId: "id" }
  const history = []
  setupComicPage({
    byId, doc, state, selectedPage: () => page, selectPage() {}, projectBusy: () => false, pageLimit: 50,
    t: key => key, msg: key => key, status() {}, checkpoint: () => history.push(page.comicLayout), render() {},
    canvasPageFile: async () => ({ name: "comic.png" }), filenameStem: () => "comic",
    importPages: () => assert.fail("Editing replaces the existing page"),
    openImage: async file => ({ file, image: { new: true }, url: "replacement" }),
  })
  byId("edit-comic-panels").onclick()
  byId("comic-panel-x").value = "100"
  byId("comic-panel-x").onchange()
  assert.equal(page.comicLayout.panels[0].x, 60)
  byId("close-comic-page").onclick()
  assert.deepEqual(history, [])
  byId("edit-comic-panels").onclick()
  byId("comic-panel-x").value = "100"
  byId("comic-panel-x").onchange()
  await byId("comic-page-form").onsubmit({ preventDefault() {} })
  assert.equal(page.comicLayout.panels[0].x, 100)
  assert.equal(history[0].panels[0].x, 60)
  assert.equal(state.pages.length, 1)
  assert.equal(page.image.new, true)
  assert.equal(byId("comic-page-dialog").open, false)
})

test("invalid scan angles block submission until a valid angle is entered", async t => {
  stub(t, "requestAnimationFrame", callback => { callback(); return 1 })
  stub(t, "cancelAnimationFrame", () => {})
  stub(t, "ImageData", class { constructor(data) { this.data = data } })
  const { byId, doc } = controls()
  const page = { name: "scan.png", image: { naturalWidth: 3, naturalHeight: 2 } }
  const state = { projectId: "p", pages: [page] }
  let processed = 0
  setupScanGeometry({
    byId, doc, state, selectedPage: () => page, projectBusy: () => false,
    t: key => key, msg: key => key, status() {}, render() {}, renderPages() {}, checkpoint() {},
    filenameStem: () => "scan", canvasPageFile: async () => ({}), openImage: async () => ({}), releaseImage() {},
    processPixels: async (_, options, data) => { processed++; return rectifyScan(data, options) },
  })
  byId("open-scan-geometry").onclick()
  const angle = byId("scan-geometry-angle")
  angle.checkValidity = () => angle.value !== "" && Number.isFinite(angle.valueAsNumber) && Math.abs(angle.valueAsNumber) <= 45
  for (const value of ["", "46", "-46", "invalid"]) {
    angle.value = value
    angle.oninput()
    assert.equal(byId("scan-geometry-apply").disabled, true, value)
    byId("scan-geometry-apply").disabled = false
    await byId("scan-geometry-form").onsubmit({ preventDefault() {} })
    assert.equal(processed, 0)
  }
  angle.value = "10"
  angle.oninput()
  assert.equal(byId("scan-geometry-apply").disabled, false)
  await byId("scan-geometry-form").onsubmit({ preventDefault() {} })
  assert.equal(processed, 1)
})
