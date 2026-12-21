import assert from "node:assert/strict"
import test from "node:test"
import { drawPage, exportPage, nativePageLayers } from "../src/canvas.js"
import {
  addStroke, defaultLayers, duplicateLayer, moveLayer, removeStroke, setLayerHidden, setLayerLocked, setLayerOpacity,
  setStrokeHidden,
} from "../src/layers.js"

const contextKeys = [
  "globalAlpha", "fillStyle", "strokeStyle", "globalCompositeOperation", "font", "textAlign",
  "textBaseline", "lineWidth", "lineJoin", "miterLimit", "shadowBlur", "shadowColor",
  "shadowOffsetX", "shadowOffsetY",
]

const rounded = (value) => Math.round(value * 100) / 100

function contextFor(canvas) {
  const stack = []
  return {
    canvas,
    globalAlpha: 1, fillStyle: "", strokeStyle: "", globalCompositeOperation: "source-over",
    font: "", textAlign: "", textBaseline: "", lineWidth: 0, lineJoin: "", miterLimit: 0,
    shadowBlur: 0, shadowColor: "", shadowOffsetX: 0, shadowOffsetY: 0,
    save() { stack.push(Object.fromEntries(contextKeys.map((key) => [key, this[key]]))) },
    restore() { Object.assign(this, stack.pop() ?? {}) },
    translate() {}, rotate() {}, beginPath() {}, closePath() {}, clip() {}, rect() {},
    moveTo() {}, lineTo() {}, arcTo() {}, ellipse() {},
    fill() {}, fillRect() {}, clearRect() {},
    stroke() { canvas.ops.push(["stroke", this.strokeStyle, rounded(this.globalAlpha), this.globalCompositeOperation]) },
    drawImage(image, x, y) {
      canvas.ops.push(["draw", image?.naturalWidth ? "scan" : "canvas", x, y, rounded(this.globalAlpha)])
    },
    strokeText(text) { canvas.ops.push(["strokeText", text]) },
    fillText(text) { canvas.ops.push(["fillText", text, this.fillStyle, rounded(this.globalAlpha)]) },
    measureText(text) { return { width: text.length * 6 } },
    getImageData: (_x, _y, width, height) => ({ data: new Uint8ClampedArray(width * height * 4), width, height }),
    putImageData() {},
  }
}

// Every canvas the renderer creates is recorded, so a test can inspect the page canvas, the per-layer
// canvases the strokes are drawn into and the export composite.
function mockDocument() {
  const original = globalThis.document
  const canvases = []
  globalThis.document = {
    createElement() {
      const canvas = { width: 0, height: 0, ops: [] }
      let context
      canvas.getContext = () => (context ??= contextFor(canvas))
      canvas.toBlob = (resolve, type) => resolve({ type, ops: canvas.ops })
      canvases.push(canvas)
      return canvas
    },
  }
  return {
    canvases,
    newCanvas() {
      return globalThis.document.createElement("canvas")
    },
    // Strokes are painted into the layer canvas and blitted, so read them from every canvas created
    // since the last reset.
    reset() { canvases.length = 0 },
    strokes() {
      return canvases.flatMap((canvas) => canvas.ops.filter(([op]) => op === "stroke").map(([, color]) => color))
    },
    restore() { globalThis.document = original },
  }
}

const kindsOf = (ops) => ops.map(([op, kind]) => (op === "draw" ? `draw:${kind}` : op))
const firstIndex = (ops, kind) => kindsOf(ops).indexOf(kind)

function makePage() {
  return {
    // A fresh image object per page keeps the per-layer render cache isolated between tests.
    image: { naturalWidth: 100, naturalHeight: 100 },
    boxes: [{
      id: "box-1", x: .1, y: .1, w: .4, h: .2, text: "Xin chào", size: 18, font: "Arial",
      color: "#101010", align: "center", rotation: 0, fill: true,
    }],
    retouchStrokes: [],
    layers: defaultLayers(),
  }
}

const paint = (color) => ({ mode: "paint", size: .1, color, points: [{ x: .2, y: .2 }, { x: .6, y: .6 }] })

test("the renderer paints the stack bottom to top instead of flattening it", (t) => {
  const mock = mockDocument()
  t.after(mock.restore)
  const page = makePage()
  addStroke(page, paint("#112233"))

  const canvas = mock.newCanvas()
  drawPage(canvas, page)
  assert.equal(firstIndex(canvas.ops, "draw:scan"), 0, "the scan is the base layer")
  assert.ok(firstIndex(canvas.ops, "draw:canvas") > 0, "the strokes are painted over the scan")
  assert.ok(firstIndex(canvas.ops, "fillText") > firstIndex(canvas.ops, "draw:canvas"), "cleanup, then retouch, then text")

  // Move the text layer under the painted layers: the text is now painted before the strokes above it.
  assert.equal(moveLayer(page, "layer-text", -2), true)
  assert.equal(page.layers.map(({ kind }) => kind).join(","), "cleanup,text,retouch")
  const reordered = mock.newCanvas()
  drawPage(reordered, page)
  assert.equal(firstIndex(reordered.ops, "fillText") < firstIndex(reordered.ops, "draw:canvas"), true)
})

test("hiding the retouch layer leaves the cleanup and text layers on the canvas", (t) => {
  const mock = mockDocument()
  t.after(mock.restore)
  const page = makePage()
  addStroke(page, paint("#112233"))
  const retouch = page.layers.find((layer) => layer.kind === "retouch")

  const visible = mock.newCanvas()
  drawPage(visible, page)
  assert.deepEqual(mock.strokes(), ["#112233"])

  setLayerHidden(retouch, true)
  mock.reset()
  const hidden = mock.newCanvas()
  drawPage(hidden, page)
  assert.deepEqual(mock.strokes(), [], "no stroke is painted")
  assert.ok(kindsOf(hidden.ops).includes("fillText"), "the text layer is untouched")
  assert.equal(kindsOf(hidden.ops)[0], "draw:scan", "the scan is still the base")
})

test("one hidden or deleted stroke changes the page without clearing the others", (t) => {
  const mock = mockDocument()
  t.after(mock.restore)
  const page = makePage()
  addStroke(page, paint("#112233"))
  const middle = addStroke(page, paint("#445566"))
  const last = addStroke(page, paint("#778899"))

  drawPage(mock.newCanvas(), page)
  assert.deepEqual(mock.strokes(), ["#112233", "#445566", "#778899"])

  setStrokeHidden(page, middle, true)
  mock.reset()
  drawPage(mock.newCanvas(), page)
  assert.deepEqual(mock.strokes(), ["#112233", "#778899"])

  // Deleting the last stroke leaves the hidden middle one out and keeps the first.
  removeStroke(page, last)
  mock.reset()
  drawPage(mock.newCanvas(), page)
  assert.deepEqual(mock.strokes(), ["#112233"])
  assert.equal(page.retouchStrokes.length, 2, "only the last stroke is gone")
  assert.equal(page.retouchStrokes.includes(middle), true, "the hidden stroke is still in the list")
})

test("layer opacity reaches the retouch blit and the text fill", (t) => {
  const mock = mockDocument()
  t.after(mock.restore)
  const page = makePage()
  addStroke(page, paint("#112233"))
  setLayerOpacity(page.layers.find((layer) => layer.kind === "retouch"), .5)
  setLayerOpacity(page.layers.find((layer) => layer.kind === "text"), .4)

  const canvas = mock.newCanvas()
  drawPage(canvas, page)
  const blit = canvas.ops.find(([op, kind]) => op === "draw" && kind === "canvas")
  assert.equal(blit[4], .5, "the strokes are blitted at the layer opacity")
  const text = canvas.ops.find(([op]) => op === "fillText")
  assert.equal(text[3], .4, "the text is filled at the layer opacity")
})

test("export paints the visible layers in order, so hiding or deleting a stroke changes the file", async (t) => {
  const mock = mockDocument()
  t.after(mock.restore)
  const page = makePage()
  addStroke(page, paint("#112233"))
  const middle = addStroke(page, paint("#445566"))
  addStroke(page, paint("#778899"))

  const exported = await exportPage(page, "png")
  assert.deepEqual(mock.strokes(), ["#112233", "#445566", "#778899"])
  assert.ok(kindsOf(exported.ops).includes("fillText"), "the text layer is exported")
  assert.equal(firstIndex(exported.ops, "draw:scan"), 0)
  assert.ok(firstIndex(exported.ops, "fillText") > firstIndex(exported.ops, "draw:canvas"))

  removeStroke(page, middle)
  mock.reset()
  const afterDelete = await exportPage(page, "png")
  assert.deepEqual(mock.strokes(), ["#112233", "#778899"])
  assert.ok(kindsOf(afterDelete.ops).includes("fillText"))

  setLayerHidden(page.layers.find((layer) => layer.kind === "text"), true)
  mock.reset()
  const afterHide = await exportPage(page, "png")
  assert.equal(kindsOf(afterHide.ops).includes("fillText"), false, "a hidden text layer is not exported")
})

test("the native exporter refuses a stack it cannot reproduce and accepts the default one", async (t) => {
  const mock = mockDocument()
  t.after(mock.restore)
  const page = makePage()
  addStroke(page, paint("#112233"))

  const native = await nativePageLayers(page)
  assert.equal(native.options.width, 100)
  assert.ok(native.options.patches.length >= 1, "the painted layers travel as patches")

  setLayerOpacity(page.layers.find((layer) => layer.kind === "retouch"), .5)
  assert.equal(await nativePageLayers(page), null)

  setLayerOpacity(page.layers.find((layer) => layer.kind === "retouch"), 1)
  moveLayer(page, "layer-text", -2)
  assert.equal(await nativePageLayers(page), null, "text below the painted layers is renderer-only")
})

test("a duplicated retouch layer paints its own copy of the strokes", (t) => {
  const mock = mockDocument()
  t.after(mock.restore)
  const page = makePage()
  addStroke(page, paint("#112233"))
  const copy = duplicateLayer(page, page.layers.find((layer) => layer.kind === "retouch").id)

  drawPage(mock.newCanvas(), page)
  assert.deepEqual(mock.strokes(), ["#112233", "#112233"], "both layers paint their strokes")
  assert.equal(page.retouchStrokes.length, 2)
  assert.equal(copy.kind, "retouch")
})

test("a refused move past a locked layer paints exactly the same image", (t) => {
  const mock = mockDocument()
  t.after(mock.restore)
  const page = makePage()
  addStroke(page, paint("#112233"))
  setLayerLocked(page.layers[1], true)

  const before = mock.newCanvas()
  drawPage(before, page)
  assert.equal(moveLayer(page, "layer-text", -1), false, "the text layer cannot pass the locked retouch layer")
  assert.equal(moveLayer(page, "layer-cleanup", 1), false, "the cleanup layer cannot pass it either")
  const after = mock.newCanvas()
  drawPage(after, page)
  assert.deepEqual(after.ops, before.ops, "a refused reorder changes no pixel of the output")
  assert.deepEqual(page.layers.map(({ kind }) => kind), ["cleanup", "retouch", "text"])
})

test("the PSD tree carries the text layer opacity and visibility, not only the composite", async (t) => {
  const mock = mockDocument()
  t.after(mock.restore)
  const { readPsd } = await import("ag-psd")
  const page = makePage()
  const textLayer = page.layers.find((layer) => layer.kind === "text")
  const read = async (format) => readPsd(await (await exportPage(page, format)).arrayBuffer(), {
    skipLayerImageData: true, skipCompositeImageData: true,
  })
  const dialogueOf = (psd) => psd.children.find((child) => child.name === "Thoại")
  const near = (actual, expected) => Math.abs(actual - expected) < 1e-6

  // 100% opacity: the tree reads back as before, with the text still editable.
  let psd = await read("psd")
  assert.equal(dialogueOf(psd).children.at(-1).opacity, 1)
  assert.match(dialogueOf(psd).children.at(-1).text.text, /Xin/)

  // 40% with two overlapping boxes: every dialogue layer carries the opacity the composite
  // paints with, and the group stays neutral so alpha is never multiplied twice. Group-level
  // opacity would composite the overlap differently than the canvas does.
  page.boxes.push({ ...page.boxes[0], id: "box-2", x: .2, y: .15, text: "Chồng lên" })
  setLayerOpacity(textLayer, .4)
  psd = await read("psd")
  const group = dialogueOf(psd)
  assert.equal(group.opacity, 1, "the group stays neutral")
  assert.equal(group.children.length, 4, "fill and text layer per box")
  for (const child of group.children) {
    assert.ok(near(child.opacity, .4), `layer ${child.name} carries the text opacity, got ${child.opacity}`)
  }
  assert.match(group.children.at(-1).text.text, /Chồng/, "the text layer stays editable")
  const composite = mock.newCanvas()
  drawPage(composite, page)
  assert.ok(near(composite.ops.find(([op]) => op === "fillText")[3], .4), "the composite paints at the same alpha")

  // The raster branch flattens each box into its own layer, which carries the opacity too.
  const raster = await read("raster")
  const rasterTexts = raster.children.filter((child) => child.name === "Xin chào" || child.name === "Chồng lên")
  assert.equal(rasterTexts.length, 2)
  for (const child of rasterTexts) assert.ok(near(child.opacity, .4), `raster layer ${child.name} got ${child.opacity}`)

  // 0%: the composite draws no text and the PSD layers are transparent rather than full-opacity.
  setLayerOpacity(textLayer, 0)
  psd = await read("psd")
  for (const child of dialogueOf(psd).children) assert.equal(child.opacity, 0, `layer ${child.name} at opacity 0`)
  const blank = mock.newCanvas()
  drawPage(blank, page)
  assert.equal(kindsOf(blank.ops).includes("fillText"), false, "the composite draws no text at opacity 0")

  // Hidden: no dialogue tree at all, as before.
  setLayerOpacity(textLayer, 1)
  setLayerHidden(textLayer, true)
  psd = await read("psd")
  assert.equal(dialogueOf(psd), undefined)
  const hiddenRaster = await read("raster")
  assert.equal(hiddenRaster.children.some((child) => child.name === "Xin chào"), false)
})
