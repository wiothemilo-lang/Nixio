import assert from "node:assert/strict"
import test from "node:test"
import { setupPageTone } from "../src/controllers/page-tone.js"
import { applyPageTone, pageToneDefaults } from "../src/page-tone.js"
import { EditHistory } from "../src/history.js"
import { selectedPages } from "../src/page-selection.js"

function fixture({ encode, decode, processPixels, pages = 1, selectedIds = [] } = {}) {
  const elements = new Map()
  const byId = (id) => {
    if (!elements.has(id)) elements.set(id, {
      value: "", checked: false, disabled: false, validationMessage: "",
      get valueAsNumber() { return this.value === "" ? NaN : Number(this.value) },
      setCustomValidity(message) { this.validationMessage = message },
    })
    return elements.get(id)
  }
  const groups = {
    levels: ["black", "white", "gamma"],
    "brightness-contrast": ["brightness", "contrast"],
    threshold: ["threshold"],
  }
  const limits = { black: [0, 254], white: [1, 255], gamma: [0.1, 10], brightness: [-100, 100], contrast: [-100, 100], threshold: [0, 255] }
  const form = byId("page-tone-form")
  form.checkValidity = () => (groups[byId("page-tone-mode").value] ?? []).every((key) => {
    const field = byId(`page-tone-${key}`)
    const [min, max] = limits[key]
    return !field.validationMessage && Number.isFinite(field.valueAsNumber) && field.valueAsNumber >= min && field.valueAsNumber <= max
  })
  function canvas() {
    const value = {}
    value.getContext = () => ({
      drawImage(image) { value.pixels = image.pixels.slice() },
      getImageData() { return { data: value.pixels.slice() } },
      putImageData(image) { value.pixels = image.data.slice() },
    })
    return value
  }
  elements.set("page-tone-preview", canvas())
  const dialog = byId("page-tone-dialog")
  dialog.showModal = () => { dialog.open = true }
  dialog.close = () => { dialog.open = false; dialog.onclose() }
  byId("page-tone-mode").value = "levels"
  const image = { naturalWidth: 1000, naturalHeight: 800, pixels: Uint8ClampedArray.of(64, 128, 192, 255) }
  const page = { id: "1", name: "scan.jpg", image, file: { name: "scan.jpg" }, url: "original", boxes: [{ text: "Hello" }], retouchStrokes: [] }
  const allPages = [page, ...Array.from({ length: pages - 1 }, (_, i) => ({
    ...page, id: String(i + 2), name: `scan-${i + 2}.jpg`,
    image: { ...image, pixels: image.pixels.slice() }, file: { name: `scan-${i + 2}.jpg` }, url: `original-${i + 2}`,
  }))]
  const state = { projectId: "project", pages: allPages, selectedPageIds: new Set(selectedIds), processingNative: false }
  const history = new EditHistory()
  const calls = { render: 0, statuses: [], messages: [], released: [], encoded: [] }
  const shared = {}
  let busy = false
  let selected = page
  setupPageTone({
    byId, state, shared,
    // Canvas fixtures store one sample pixel at a synthetic page size; kernel dimensions are
    // exercised by pixel-ops/native tests, while these tests keep the real history/controller.
    processPixels: processPixels ?? ((operation, options, bytes) => {
      const data = bytes.slice()
      applyPageTone(data, options.mode, options)
      return data
    }),
    document: { createElement: canvas },
    selectedPage: () => selected,
    selectedPagesInOrder: () => selectedPages(state.pages, state.selectedPageIds),
    projectBusy: () => busy || state.processingNative,
    commitLiveFormCheckpoint() {},
    checkpoint: (_, meta) => history.record({ pages: state.pages }, meta),
    replaceScan(target, decoded) {
      if (!target.originalFile) Object.assign(target, { originalFile: target.file, originalImage: target.image, originalUrl: target.url })
      Object.assign(target, decoded)
    },
    renderPages() {},
    render() { calls.render++ },
    status: (...args) => calls.statuses.push(args),
    msg: (key, params) => { calls.messages.push({ key, params }); return key },
    t: (key) => key,
    filenameStem: (name) => name.replace(/\.[^.]+$/, ""),
    async canvasPageFile(value, name) {
      calls.encoded.push({ pixels: [...value.pixels], name, width: value.width, height: value.height })
      return encode ? encode(value, name) : { name }
    },
    openImage: decode ?? (async (file) => ({ file, image: { ...image, pixels: Uint8ClampedArray.of(0, 0, 0, 255) }, url: "adjusted" })),
    releaseImage: (decoded) => calls.released.push(decoded),
  })
  const open = () => byId("open-page-tone").onclick()
  const changeMode = (mode) => { byId("page-tone-mode").value = mode; byId("page-tone-mode").onchange() }
  const input = (key, value) => { const field = byId(`page-tone-${key}`); field.value = String(value); field.oninput() }
  const submit = () => form.onsubmit({ preventDefault() {} })
  return { byId, open, input, changeMode, submit, state, page, image, history, calls, shared, dialog,
    busy(value) { busy = value }, select(value) { selected = value },
  }
}

test("tone preview starts from the source on every input and cancel leaves history and page intact", () => {
  const f = fixture()
  f.open()
  f.changeMode("brightness-contrast")
  f.input("brightness", 10)
  const preview = f.byId("page-tone-preview")
  assert.deepEqual([...preview.pixels], [90, 154, 218, 255])
  f.input("brightness", 10)
  assert.deepEqual([...preview.pixels], [90, 154, 218, 255])
  assert.equal(preview.width, 480)
  assert.equal(f.page.image, f.image)
  f.byId("close-page-tone").onclick()
  assert.equal(f.history.size, 0)
  assert.equal(f.page.image, f.image)
  assert.equal(f.shared.toneSource, null)
  assert.equal(preview.width, 1)
})

test("tone reset restores all neutral parameters and hides controls for other effects", () => {
  const f = fixture()
  f.open()
  f.input("gamma", 2)
  f.byId("page-tone-original").checked = true
  f.byId("page-tone-reset").onclick()
  for (const [key, value] of Object.entries(pageToneDefaults)) assert.equal(f.byId(`page-tone-${key}`).valueAsNumber, value)
  assert.equal(f.byId("page-tone-original").checked, false)
  assert.equal(f.byId("page-tone-levels-fields").hidden, false)
  assert.equal(f.byId("page-tone-threshold-fields").disabled, true)
  f.changeMode("invert")
  assert.equal(f.byId("page-tone-levels-fields").disabled, true)
})

test("invalid tone values block apply and correcting them recovers the preview", async () => {
  const f = fixture()
  f.open()
  f.input("black", 200)
  f.input("white", 100)
  assert.equal(f.byId("page-tone-apply").disabled, true)
  assert.equal(f.byId("page-tone-white").validationMessage, "tone.invalidRange")
  await f.submit()
  assert.equal(f.history.size, 0)
  f.input("white", 255)
  assert.equal(f.byId("page-tone-apply").disabled, false)
  f.input("gamma", "")
  await f.submit()
  assert.equal(f.calls.encoded.length, 0)
  f.input("gamma", 1)
  assert.equal(f.byId("page-tone-apply").disabled, false)
})

test("apply uses full resolution and selected effect even while viewing original, and undo restores source", async () => {
  const f = fixture()
  f.open()
  f.changeMode("threshold")
  f.byId("page-tone-original").checked = true
  f.byId("page-tone-original").onchange()
  assert.deepEqual([...f.byId("page-tone-preview").pixels], [...f.image.pixels])
  await f.submit()
  assert.deepEqual(f.calls.encoded, [{ pixels: [0, 0, 0, 255], name: "scan.png", width: 1000, height: 800 }])
  assert.equal(f.history.size, 1)
  assert.equal(f.page.originalImage, f.image)
  assert.deepEqual(f.page.boxes, [{ text: "Hello" }])
  const restored = f.history.undo({ pages: f.state.pages })
  assert.equal(restored.pages[0].image, f.image)
  assert.equal(restored.pages[0].url, "original")
  const redone = f.history.redo(restored)
  assert.equal(redone.pages[0].url, "adjusted")
  assert.equal(f.state.processingNative, false)
})

test("busy state, absent pages and changed selection cannot submit tone edits", async () => {
  const f = fixture()
  f.busy(true)
  f.open()
  assert.equal(f.dialog.open, undefined)
  f.busy(false)
  f.select(null)
  f.open()
  assert.equal(f.dialog.open, undefined)
  f.select(f.page)
  f.open()
  f.busy(true)
  await f.submit()
  f.busy(false)
  f.select(null)
  await f.submit()
  assert.equal(f.calls.encoded.length, 0)
})

test("encoding failure keeps the source and history and reports a fixed error", async () => {
  const f = fixture({ encode: () => { throw new Error("private path") } })
  f.open()
  await f.submit()
  assert.equal(f.page.image, f.image)
  assert.equal(f.history.size, 0)
  assert.deepEqual(f.calls.statuses, [["tone.failed", true]])
  assert.equal(f.state.processingNative, false)
  assert.equal(f.calls.render, 1)
})

test("a decoded tone result is discarded if its project, page or source changed while encoding", async () => {
  for (const mutate of [
    (f) => { f.state.projectId = "new-project" },
    (f) => { f.state.pages = [] },
    (f) => { f.page.image = {} },
  ]) {
    let resolve
    const f = fixture({ decode: () => new Promise((done) => { resolve = done }) })
    f.open()
    const pending = f.submit()
    for (let i = 0; i < 10 && !resolve; i++) await Promise.resolve()
    mutate(f)
    resolve({ url: "unused" })
    await pending
    assert.equal(f.history.size, 0)
    assert.deepEqual(f.calls.released, [{ url: "unused" }])
    assert.equal(f.state.processingNative, false)
  }
})

test("selected-page tone processing follows chapter order, preserves unselected pages and undoes as one batch", async () => {
  const f = fixture({ pages: 3, selectedIds: ["3", "1"] })
  const sources = f.state.pages.map(page => page.image)
  f.open()
  f.byId("page-tone-scope").value = "selected"
  await f.submit()
  assert.deepEqual(f.calls.encoded.map(file => file.name), ["scan.png", "scan-3.png"])
  assert.equal(f.state.pages[1].image, sources[1])
  assert.equal(f.state.pages[0].originalImage, sources[0])
  assert.equal(f.state.pages[2].originalImage, sources[2])
  assert.equal(f.history.size, 1)
  const restored = f.history.undo({ pages: f.state.pages })
  assert.deepEqual(restored.pages.map(page => page.image), sources)
  const redone = f.history.redo(restored)
  assert.equal(redone.pages[2].file.name, "scan-3.png")
  assert.deepEqual(f.calls.statuses, [["tone.batchDone"]])
  assert.deepEqual(f.calls.messages.at(-1).params, { count: 2, total: 2 })
  assert.equal(f.dialog.open, false)
  assert.equal(f.shared.toneRun, null)
})

test("selected scope is disabled for empty selection and opening defaults to current page", async () => {
  const f = fixture()
  f.open()
  assert.equal(f.byId("page-tone-selected-option").disabled, true)
  assert.equal(f.byId("page-tone-scope").value, "current")
  f.byId("page-tone-scope").value = "selected"
  f.byId("page-tone-scope").onchange()
  assert.equal(f.byId("page-tone-apply").disabled, true)
  await f.submit()
  assert.equal(f.calls.encoded.length, 0)
})

test("a batch freezes its selected targets when opening, rather than following later selection changes", async () => {
  const f = fixture({ pages: 3, selectedIds: ["2"] })
  f.open()
  f.state.selectedPageIds = new Set(["3"])
  f.byId("page-tone-scope").value = "selected"
  await f.submit()
  assert.deepEqual(f.calls.encoded.map(file => file.name), ["scan-2.png"])
  assert.deepEqual(f.calls.messages.at(-1), { key: "tone.done", params: { name: "scan-2.jpg" } })
})

test("stopping a batch discards its pending decoded image and keeps completed pages in one undo step", async () => {
  let finishSecond
  let decodes = 0
  const f = fixture({ pages: 3, selectedIds: ["1", "2", "3"], decode: async file => {
    if (++decodes === 2) return new Promise(resolve => { finishSecond = resolve })
    return { file, image: {}, url: "first" }
  } })
  f.open()
  f.byId("page-tone-scope").value = "selected"
  const pending = f.submit()
  // Let the first page commit and the second page reach its decode boundary.
  for (let i = 0; i < 10 && !finishSecond; i++) await Promise.resolve()
  assert.ok(finishSecond)
  assert.equal(f.dialog.open, true)
  assert.equal(f.byId("page-tone-form").hidden, true)
  assert.equal(f.byId("page-tone-progress").hidden, false)
  assert.equal(f.byId("page-tone-progress-bar").value, 1)
  f.byId("page-tone-stop").onclick()
  assert.equal(f.byId("page-tone-stop").disabled, true)
  finishSecond({ url: "pending" })
  await pending
  assert.equal(f.calls.encoded.length, 2)
  assert.deepEqual(f.calls.released, [{ url: "pending" }])
  assert.equal(f.state.pages[0].url, "first")
  assert.equal(f.state.pages[1].url, "original-2")
  assert.equal(f.history.size, 1)
  assert.equal(f.history.undo({ pages: f.state.pages }).pages[0].url, "original")
  assert.deepEqual(f.calls.statuses, [["tone.stopped"]])
  assert.deepEqual(f.calls.messages.at(-1).params, { count: 1, total: 3 })
})

test("Escape requests a stop without closing the processing dialog or adding an empty undo step", async () => {
  let resolve
  const f = fixture({ decode: () => new Promise(done => { resolve = done }) })
  f.open()
  const pending = f.submit()
  for (let i = 0; i < 10 && !resolve; i++) await Promise.resolve()
  let prevented = false
  f.dialog.oncancel({ preventDefault() { prevented = true } })
  assert.equal(prevented, true)
  assert.equal(f.dialog.open, true)
  resolve({ url: "discarded" })
  await pending
  assert.equal(f.history.size, 0)
  assert.equal(f.page.image, f.image)
  assert.equal(f.dialog.open, false)
  assert.equal(f.state.processingNative, false)
})

test("a later page encoding failure keeps only completed edits and never leaks the error text", async () => {
  let encoded = 0
  const f = fixture({ pages: 3, selectedIds: ["1", "2", "3"], encode: (_, name) => {
    if (++encoded === 2) throw new Error("private path")
    return { name }
  } })
  f.open()
  f.byId("page-tone-scope").value = "selected"
  await f.submit()
  assert.equal(f.history.size, 1)
  assert.equal(f.calls.encoded.length, 2)
  assert.equal(f.state.pages[1].url, "original-2")
  assert.equal(f.state.pages[2].url, "original-3")
  assert.deepEqual(f.calls.statuses, [["tone.batchFailed", true]])
  assert.deepEqual(f.calls.messages.at(-1).params, { count: 1, total: 3 })
  assert.equal(f.state.processingNative, false)
})

test("removing a queued page stops the batch before its encoding", async () => {
  let resolve
  const f = fixture({ pages: 2, selectedIds: ["1", "2"], decode: () => new Promise(done => { resolve = done }) })
  f.open()
  f.byId("page-tone-scope").value = "selected"
  const pending = f.submit()
  for (let i = 0; i < 10 && !resolve; i++) await Promise.resolve()
  f.state.pages.pop()
  resolve({ image: {}, file: {}, url: "first" })
  await pending
  assert.equal(f.calls.encoded.length, 1)
  assert.deepEqual(f.calls.statuses, [["tone.stale", true]])
  assert.equal(f.history.size, 1)
})

test("automatic threshold has a preview and full-resolution output without requiring manual threshold values", async () => {
  const f = fixture()
  f.open()
  f.input("threshold", "")
  f.changeMode("auto-threshold")
  assert.equal(f.byId("page-tone-auto-hint").hidden, false)
  assert.equal(f.byId("page-tone-threshold-fields").disabled, true)
  assert.equal(f.byId("page-tone-apply").disabled, false)
  await f.submit()
  assert.deepEqual(f.calls.encoded[0].pixels, [0, 0, 0, 255])
})

test("stopping while a pixel engine is pending discards the result before PNG encoding", async () => {
  let finish
  const f = fixture({ processPixels: () => new Promise(resolve => { finish = resolve }) })
  f.open()
  const pending = f.submit()
  assert.equal(f.state.processingNative, true)
  f.byId("page-tone-stop").onclick()
  finish(new Uint8ClampedArray(4))
  await pending
  assert.equal(f.calls.encoded.length, 0)
  assert.equal(f.history.size, 0)
  assert.equal(f.page.image, f.image)
  assert.equal(f.state.processingNative, false)
  assert.deepEqual(f.calls.statuses, [["tone.stopped"]])
})
