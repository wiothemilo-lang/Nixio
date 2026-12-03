import assert from "node:assert/strict"
import test from "node:test"
import { setupPageTone } from "../src/controllers/page-tone.js"
import { pageToneDefaults } from "../src/page-tone.js"
import { EditHistory } from "../src/history.js"

function fixture({ encode, decode } = {}) {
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
  const page = { name: "scan.jpg", image, file: { name: "scan.jpg" }, url: "original", boxes: [{ text: "Hello" }], retouchStrokes: [] }
  const state = { projectId: "project", pages: [page], processingNative: false }
  const history = new EditHistory()
  const calls = { render: 0, statuses: [], released: [], encoded: [] }
  const shared = {}
  let busy = false
  let selected = page
  setupPageTone({
    byId, state, shared,
    document: { createElement: canvas },
    selectedPage: () => selected,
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
    msg: (key) => key,
    t: (key) => key,
    filenameStem: (name) => name.replace(/\.[^.]+$/, ""),
    async canvasPageFile(value, name) {
      calls.encoded.push({ pixels: [...value.pixels], name, width: value.width, height: value.height })
      return encode ? encode(value) : { name }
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
    await Promise.resolve()
    await Promise.resolve()
    mutate(f)
    resolve({ url: "unused" })
    await pending
    assert.equal(f.history.size, 0)
    assert.deepEqual(f.calls.released, [{ url: "unused" }])
    assert.equal(f.state.processingNative, false)
  }
})
