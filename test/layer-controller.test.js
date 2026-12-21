import assert from "node:assert/strict"
import test from "node:test"
import { addStroke, defaultLayers, pageLayers } from "../src/layers.js"
import { setupLayers } from "../src/controllers/layers.js"

globalThis.document = { createElement: (tag) => fakeElement(tag), createElementNS: (_space, tag) => fakeElement(tag) }

function fakeElement(tag = "div") {
  const element = {
    tagName: tag.toUpperCase(),
    children: [],
    dataset: {},
    hidden: false,
    disabled: false,
    type: "",
    value: "",
    checked: false,
    maxLength: 0,
    title: "",
    textContent: "",
    append(...nodes) { element.children.push(...nodes) },
    replaceChildren(...nodes) { element.children = nodes },
    setAttribute(name, value) { element[name] = value },
    getAttribute(name) { return element[name] },
    removeAttribute(name) { delete element[name] },
    closest() { return null },
    click() { element.onclick?.() },
  }
  return element
}

function createHarness({ busy = false } = {}) {
  const elements = new Map()
  const byId = (id) => {
    if (!elements.has(id)) elements.set(id, fakeElement(id))
    return elements.get(id)
  }
  const recorded = []
  const messages = []
  const state = { layerId: null, stroke: null }
  const page = {
    id: "page-1",
    name: "trang-1.png",
    image: { naturalWidth: 200, naturalHeight: 100 },
    boxes: [],
    retouchStrokes: [],
    layers: defaultLayers(),
  }
  const harness = { page, state, byId, recorded, messages, busy }
  let layers
  const controller = setupLayers({
    state,
    byId,
    status: (message, bad) => messages.push([message, Boolean(bad)]),
    checkpoint: (_snapshot, meta) => recorded.push(meta),
    editorSnapshot: () => ({ pages: [structuredClone(page)] }),
    render: () => layers.sync(),
    selectedPage: () => page,
    projectBusy: () => harness.busy,
    commitLiveForm: () => {},
    restoreOriginal: () => messages.push(["restored", false]),
  })
  layers = controller
  harness.layers = layers
  return harness
}

const rows = (harness, id) => harness.byId(id).children
const layerRows = (harness) => rows(harness, "layer-list")

function lastLabel(harness) {
  return harness.recorded.at(-1)?.label ?? ""
}

test("the panel lists the stack bottom to top and hides itself without a page", () => {
  const harness = createHarness()
  harness.layers.sync()
  assert.deepEqual(layerRows(harness).map((row) => row.dataset.kind), ["cleanup", "retouch", "text"])
  assert.deepEqual(layerRows(harness).map((row) => row.children[1].value), ["Nền đã xoá chữ", "Cọ vẽ tay", "Lớp chữ"])
  assert.deepEqual(rows(harness, "stroke-list").map((row) => row.textContent), ["Chưa có nét cọ nào trên trang."])
  assert.equal(harness.byId("layers-panel").hidden, false)
  assert.equal(harness.byId("add-layer").disabled, false)
  assert.equal(harness.byId("restore-original").hidden, true)
  assert.deepEqual(harness.recorded, [], "listing the stack records nothing")
})

test("the copy and remove actions are drawn, not written, so no font fallback decides them", () => {
  const harness = createHarness()
  harness.layers.sync()
  // The brush row (bottom to top: background, brush, text) carries a working copy action; the
  // text row's copy is explained instead, because that layer paints the whole page.
  const rows = layerRows(harness)
  const row = rows[1]
  assert.equal(rows[2].children[5].disabled, true, "a text layer cannot be duplicated")
  assert.equal(rows[2].children[5]["aria-label"], "Chỉ lớp cọ vẽ tay nhân bản được; lớp Lớp chữ vẽ chung cả trang")
  assert.equal(rows[1].children[5].disabled, false)
  // A text glyph here is resolved by whatever symbol font the host has installed: a Debian
  // baseline drew a thin box for "⧉" and an Ubuntu runner drew a filled double square, which the
  // visual gate reported as 284 unexplained pixels. Vectors keep the buttons identical.
  for (const [button, label] of [[row.children[5], "Nhân bản lớp"], [row.children[6], "Xoá lớp"]]) {
    assert.match(button["aria-label"], new RegExp("^" + label))
    assert.equal(button.textContent, "")
    const icon = button.children[0]
    assert.equal(icon.tagName, "SVG")
    assert.equal(icon["class"], "layer-action-icon")
    assert.equal(icon["aria-hidden"], "true")
    assert.ok(icon.children.length >= 2, "the icon keeps its drawn shapes")
  }
})

test("a lock makes the row inert and the brush shortcuts leave its strokes alone", () => {
  const harness = createHarness()
  addStroke(harness.page, { mode: "paint", color: "#ffffff", size: 5, points: [{ x: .1, y: .1 }] })
  harness.layers.sync()
  const row = () => layerRows(harness)[1]
  assert.equal(row().children[7]["aria-pressed"], "false")

  row().children[7].click()
  assert.equal(harness.page.layers[1].locked, true)
  assert.equal(lastLabel(harness), 'Khóa lớp "Cọ vẽ tay"')
  assert.equal(harness.messages.at(-1)[0], 'Đã khóa lớp "Cọ vẽ tay": không vẽ vào, không đổi tên, độ đục, thứ tự và không xóa được.')
  assert.equal(harness.page.retouchStrokes.length, 1, "locking keeps the strokes")

  // Every control but the lock itself is inert while the row is locked.
  for (const index of [0, 1, 2, 3, 4, 5, 6]) {
    assert.equal(row().children[index].disabled, true, `control ${index} is off in a locked row`)
  }
  assert.equal(row().children[7].disabled, false, "the lock stays reachable to open the layer again")
  assert.equal(row().dataset.locked, "true")
  assert.equal(row().children[7]["aria-pressed"], "true")
  assert.deepEqual(rows(harness, "stroke-list").map((li) => li.dataset.locked), ["true"])

  // The two stroke shortcuts say nothing is editable instead of deleting the stroke anyway.
  assert.equal(harness.layers.undoLastStroke(harness.page), false)
  assert.equal(harness.layers.clearStrokes(harness.page), false)
  assert.equal(harness.page.retouchStrokes.length, 1)

  row().children[7].click()
  assert.equal(harness.page.layers[1].locked, undefined)
  assert.equal(lastLabel(harness), 'Mở khóa lớp "Cọ vẽ tay"')
  assert.equal(row().dataset.locked, undefined)
  assert.equal(row().children[0].disabled, false)
})

test("visibility, rename and opacity are one named action each", () => {
  const harness = createHarness()
  harness.layers.sync()

  const eye = layerRows(harness)[0].children[0]
  eye.checked = false
  eye.onchange()
  assert.equal(harness.page.layers[0].visible, false)
  assert.equal(lastLabel(harness), 'Ẩn lớp "Nền đã xoá chữ"')
  assert.equal(harness.recorded.length, 1)

  const name = layerRows(harness)[1].children[1]
  name.value = "  Cọ chính  "
  name.onchange()
  assert.equal(harness.page.layers[1].name, "Cọ chính")
  assert.equal(lastLabel(harness), 'Đổi tên lớp "Cọ vẽ tay"')

  const opacity = layerRows(harness)[2].children[2]
  opacity.value = "40"
  opacity.onchange()
  assert.equal(harness.page.layers[2].opacity, .4)
  assert.equal(lastLabel(harness), 'Đổi độ đục lớp "Lớp chữ"')

  // An empty name is refused, the field snaps back and nothing is recorded.
  const refused = layerRows(harness)[1].children[1]
  refused.value = "   "
  const before = harness.recorded.length
  refused.onchange()
  assert.equal(harness.page.layers[1].name, "Cọ chính")
  assert.equal(harness.recorded.length, before)
  assert.equal(refused.value, "Cọ chính")
})

test("a layer moves, duplicates and deletes from its row", () => {
  const harness = createHarness()
  addStroke(harness.page, { mode: "paint", size: .05, color: "#ffffff", points: [{ x: .1, y: .1 }] })
  harness.layers.sync()

  layerRows(harness)[0].children[3].onclick()
  assert.deepEqual(harness.page.layers.map(({ kind }) => kind), ["retouch", "cleanup", "text"])
  assert.equal(lastLabel(harness), 'Đưa lớp "Nền đã xoá chữ" lên')

  layerRows(harness)[0].children[5].onclick()
  assert.equal(harness.page.layers.length, 4)
  assert.equal(harness.page.layers[1].name, "Cọ vẽ tay (bản sao)")
  assert.equal(harness.page.retouchStrokes.length, 2, "the duplicate owns a copy of the strokes")

  layerRows(harness)[1].children[6].onclick()
  assert.equal(harness.page.layers.length, 3)
  assert.equal(harness.page.retouchStrokes.length, 1, "deleting the duplicate deletes its copy only")

  while (pageLayers(harness.page).length > 1) layerRows(harness)[0].children[6].onclick()
  const kept = harness.recorded.length
  layerRows(harness)[0].children[6].onclick()
  assert.equal(layerRows(harness).length, 1)
  assert.equal(harness.recorded.length, kept, "the last layer cannot be deleted")
  assert.deepEqual(harness.messages.at(-1), ["Một trang luôn cần ít nhất một lớp.", true])
})

test("a stroke can be selected, hidden, deleted and moved to another layer", () => {
  const harness = createHarness()
  addStroke(harness.page, { mode: "paint", size: .05, color: "#112233", points: [{ x: .1, y: .1 }] })
  addStroke(harness.page, { mode: "inpaint", size: .05, points: [{ x: .4, y: .4 }] })
  harness.layers.sync()
  assert.deepEqual(rows(harness, "stroke-list").map((row) => row.children[0].textContent), ["#1 · Cọ vẽ · 5px", "#2 · Inpaint · 5px"])

  // Selecting a stroke adds the layer picker to that row only.
  rows(harness, "stroke-list")[0].children[0].onclick()
  assert.equal(harness.state.stroke, harness.page.retouchStrokes[0])
  assert.equal(rows(harness, "stroke-list")[0].children[3].tagName, "SELECT")
  assert.equal(rows(harness, "stroke-list")[1].children.length, 3)

  const select = rows(harness, "stroke-list")[0].children[3]
  const extra = harness.byId("add-layer")
  extra.onclick()
  const added = harness.page.layers.at(-1)
  assert.equal(added.kind, "retouch")
  assert.equal(harness.state.layerId, added.id, "the new layer receives the next stroke")

  const picker = rows(harness, "stroke-list")[0].children[3]
  picker.value = added.id
  picker.onchange()
  assert.equal(harness.page.retouchStrokes[0].layerId, added.id)
  assert.match(lastLabel(harness), /Chuyển nét cọ #1 sang lớp/)

  rows(harness, "stroke-list")[1].children[1].onclick()
  assert.equal(harness.page.retouchStrokes[1].hidden, true)
  assert.equal(rows(harness, "stroke-list")[1].dataset.hidden, "true")

  rows(harness, "stroke-list")[1].children[2].onclick()
  assert.deepEqual(harness.page.retouchStrokes, [harness.page.retouchStrokes[0]])
  assert.equal(lastLabel(harness), "Xoá nét cọ #2")
  assert.equal(rows(harness, "stroke-list").length, 1)
})

// Regression for #143: the key used to be the row index, so removing stroke #1 handed the caret to
// whichever stroke slid into slot 0 and a second Enter deleted that one instead of nothing.
test("a stroke keeps its focus key when an earlier stroke is deleted", () => {
  const harness = createHarness()
  for (const x of [.1, .3, .5]) addStroke(harness.page, { mode: "paint", size: .05, points: [{ x, y: .1 }] })
  harness.layers.sync()
  const keys = (index) => rows(harness, "stroke-list")[index].children.map((child) => child.dataset.focusKey)
  const [firstPick, , firstRemove] = keys(0)
  const second = keys(1)
  const selected = harness.page.retouchStrokes[1]
  harness.state.stroke = selected
  harness.layers.sync()
  assert.equal(rows(harness, "stroke-list")[1].children.length, 4, "the selected row carries the layer picker")
  const secondWithPicker = keys(1)

  rows(harness, "stroke-list")[0].children[2].onclick()
  assert.equal(rows(harness, "stroke-list").length, 2)
  assert.deepEqual(keys(0), secondWithPicker, "the surviving stroke keeps every key it had")
  assert.equal(keys(0).includes(firstPick), false)
  assert.equal(keys(0).includes(firstRemove), false)
  assert.equal(keys(1).some((key) => second.includes(key)), false, "the next stroke keeps its own keys")
  assert.equal(keys(1).includes(firstPick), false)
})

test("a busy editor refuses layer edits and the original scan is one click away", () => {
  const harness = createHarness({ busy: true })
  harness.page.originalFile = { name: "scan.png" }
  harness.layers.sync()
  assert.equal(harness.byId("restore-original").hidden, false)
  assert.equal(harness.byId("add-layer").disabled, true)

  const eye = layerRows(harness)[0].children[0]
  eye.checked = false
  eye.onchange()
  assert.deepEqual(harness.recorded, [], "a busy editor records nothing")
  assert.equal(harness.page.layers[0].visible, true)

  harness.byId("add-layer").onclick()
  assert.equal(harness.page.layers.length, 3)

  harness.byId("restore-original").onclick()
  assert.deepEqual(harness.messages.at(-1), ["restored", false], "restoring is delegated to the stage")
})

test("the current-layer marker follows the layer the user picked (#review)", () => {
  const harness = createHarness()
  const first = harness.page.layers[1].id
  harness.page.layers.push({ id: "retouch-2", kind: "retouch", name: "Cọ phụ", visible: true, opacity: 1 })
  const current = () => layerRows(harness).filter((row) => row["aria-current"] === "true").map((row) => row.dataset.layer)

  harness.layers.sync()
  // No pick yet: new strokes go to the first retouch layer, and the marker says so.
  assert.deepEqual(current(), [first])

  harness.state.layerId = "retouch-2"
  harness.layers.sync()
  assert.deepEqual(current(), ["retouch-2"])

  // Selecting a stroke on the other brush moves the marker with it, and a new stroke follows.
  harness.state.layerId = first
  harness.layers.sync()
  assert.deepEqual(current(), [first])
})

test("controls re-enable as soon as projectBusy clears and main.js syncs layers with project actions", async () => {
  const harness = createHarness({ busy: true })
  harness.layers.sync()
  assert.equal(harness.byId("add-layer").disabled, true)
  assert.equal(layerRows(harness)[0].children[0].disabled, true)

  harness.busy = false
  harness.layers.sync()
  assert.equal(harness.byId("add-layer").disabled, false)
  assert.equal(layerRows(harness)[0].children[0].disabled, false)
  assert.equal(layerRows(harness)[0].children[1].disabled, false)
  assert.equal(layerRows(harness)[0].children[2].disabled, false)

  const { readFile } = await import("node:fs/promises")
  const main = await readFile(new URL("../src/main.js", import.meta.url), "utf8")
  const syncBlock = main.slice(main.indexOf("function syncProjectActions("), main.indexOf("let chat"))
  assert.match(syncBlock, /syncLayers\(\)/, "syncProjectActions must refresh the layer stack on busy transitions")
})

test("undoLastStroke and clearStrokes return false without mutating when the editor is busy", () => {
  const harness = createHarness({ busy: true })
  addStroke(harness.page, { mode: "paint", size: .05, color: "#112233", points: [{ x: .2, y: .2 }] })
  assert.equal(harness.layers.undoLastStroke(harness.page), false)
  assert.equal(harness.layers.clearStrokes(harness.page), false)
  assert.equal(harness.page.retouchStrokes.length, 1)
  assert.deepEqual(harness.recorded, [])
})


test("the up and down buttons follow the lock of the neighbor they would swap with", () => {
  const harness = createHarness()
  harness.layers.sync()
  // Lock the retouch layer between cleanup and text.
  layerRows(harness)[1].children[7].click()
  assert.equal(harness.page.layers[1].locked, true)

  // Row children: 0 eye, 1 name, 2 opacity, 3 up, 4 down, 5 copy, 6 remove, 7 lock.
  const textRow = layerRows(harness)[2]
  const cleanupRow = layerRows(harness)[0]
  assert.equal(textRow.children[4].disabled, true, "down would swap with the locked retouch layer")
  assert.equal(cleanupRow.children[3].disabled, true, "up would swap with the locked retouch layer")
  assert.equal(textRow.children[3].disabled, true, "the top edge stays disabled either way")
  assert.equal(cleanupRow.children[4].disabled, true, "the bottom edge stays disabled either way")

  // Even invoked directly, a refused move records no undo entry and changes no order.
  const before = harness.recorded.length
  textRow.children[4].onclick()
  cleanupRow.children[3].onclick()
  assert.equal(harness.recorded.length, before, "a refused move records no history entry")
  assert.deepEqual(harness.page.layers.map(({ kind }) => kind), ["cleanup", "retouch", "text"])

  // Unlocking re-enables exactly those two buttons.
  layerRows(harness)[1].children[7].click()
  assert.equal(layerRows(harness)[2].children[4].disabled, false)
  assert.equal(layerRows(harness)[0].children[3].disabled, false)
  const recordedBeforeMove = harness.recorded.length
  layerRows(harness)[2].children[4].onclick()
  assert.deepEqual(harness.page.layers.map(({ kind }) => kind), ["cleanup", "text", "retouch"])
  assert.equal(harness.recorded.length, recordedBeforeMove + 1, "the unlocked move records one named action")
})
