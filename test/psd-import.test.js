import assert from "node:assert/strict"
import test from "node:test"
import { initializeCanvas, readPsd, writePsd } from "ag-psd"
import { isPsdFile, psdBoxLimit, psdHeader, PsdImportError, readPsdPage } from "../src/psd-import.js"

// ag-psd only needs a pixel buffer factory when reading with useImageData; no real canvas is involved.
initializeCanvas(
  () => { throw new Error("canvas is not available in Node") },
  (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }),
)

const width = 40
const height = 30

function solid(w, h, [r, g, b, a = 255]) {
  const data = new Uint8ClampedArray(w * h * 4)
  for (let i = 0; i < data.length; i += 4) data.set([r, g, b, a], i)
  return { width: w, height: h, data }
}

function pixel(image, x, y) {
  const i = (y * image.width + x) * 4
  return [...image.data.slice(i, i + 4)]
}

function textLayer(overrides = {}) {
  return {
    name: "text",
    left: 8,
    top: 6,
    right: 28,
    bottom: 14,
    imageData: solid(20, 8, [255, 0, 0]),
    text: {
      text: "Hello",
      transform: [1, 0, 0, 1, 8, 13],
      style: { font: { name: "ArialMT" }, fontSize: 12, fillColor: { r: 10, g: 20, b: 30 } },
      paragraphStyle: { justification: "left" },
    },
    ...overrides,
  }
}

function backgroundLayer(overrides = {}) {
  return { name: "bg", left: 0, top: 0, right: width, bottom: height, imageData: solid(width, height, [10, 20, 200]), ...overrides }
}

function psdBytes(children, extra = {}) {
  const saved = solid(width, height, [200, 200, 200])
  return new Uint8Array(writePsd({ width, height, imageData: saved, children, ...extra }, { invalidateTextLayers: true }))
}

function withHeader(bytes, patch) {
  const copy = bytes.slice()
  const view = new DataView(copy.buffer)
  patch(view)
  return copy
}

const realReader = { readPsd }

test("psdHeader returns the page size of an 8-bit RGB PSD", () => {
  assert.deepEqual(psdHeader(psdBytes([backgroundLayer()])), { width, height })
})

test("psdHeader refuses short input, a wrong signature, PSB, 16-bit and CMYK files with PSD_UNSUPPORTED", () => {
  const good = psdBytes([backgroundLayer()])
  const cases = [
    good.slice(0, 20),
    withHeader(good, (view) => view.setUint8(0, 0x58)),
    withHeader(good, (view) => view.setUint16(4, 2)),
    withHeader(good, (view) => view.setUint16(22, 16)),
    withHeader(good, (view) => view.setUint16(24, 4)),
    withHeader(good, (view) => view.setUint32(18, 0)),
  ]
  for (const bytes of cases) {
    assert.throws(() => psdHeader(bytes), (error) => error instanceof PsdImportError && error.code === "PSD_UNSUPPORTED")
  }
})

test("psdHeader accepts grayscale and rejects pages over 28 million pixels with PSD_TOO_LARGE", () => {
  const good = psdBytes([backgroundLayer()])
  assert.deepEqual(psdHeader(withHeader(good, (view) => view.setUint16(24, 1))), { width, height })
  const huge = withHeader(good, (view) => {
    view.setUint32(14, 5000)
    view.setUint32(18, 6000)
  })
  assert.throws(() => psdHeader(huge), (error) => error.code === "PSD_TOO_LARGE")
  const limit = withHeader(good, (view) => {
    view.setUint32(14, 4000)
    view.setUint32(18, 7000)
  })
  assert.deepEqual(psdHeader(limit), { width: 7000, height: 4000 })
})

test("readPsdPage composites raster layers without the text pixels and maps the text layer to a box", () => {
  const page = readPsdPage(psdBytes([backgroundLayer(), textLayer()]), realReader)
  assert.equal(page.textBaked, false)
  assert.equal(page.width, width)
  assert.equal(page.height, height)
  assert.equal(page.imageData.data.constructor, Uint8ClampedArray)
  assert.deepEqual(pixel(page.imageData, 10, 8), [10, 20, 200, 255])
  assert.deepEqual(pixel(page.imageData, 0, 0), [10, 20, 200, 255])
  assert.equal(page.boxes.length, 1)
  const [box] = page.boxes
  assert.equal(box.text, "Hello")
  assert.equal(box.size, 12)
  assert.equal(box.color, "#0a141e")
  assert.equal(box.font, "Arial")
  assert.equal(box.align, "left")
  assert.equal(box.vertical, false)
  assert.equal(box.fill, false)
  assert.equal(box.cleanup, false)
  assert.equal(box.rotation, 0)
  assert.ok("id" in box === false)
  // Bounds 8..28 x 6..14 plus a quarter-size padding on each side, normalized to the page.
  assert.ok(Math.abs(box.x - 5 / width) < 1e-9)
  assert.ok(Math.abs(box.w - 26 / width) < 1e-9)
  assert.ok(Math.abs(box.y - 3 / height) < 1e-9)
  assert.ok(Math.abs(box.h - 14 / height) < 1e-9)
  assert.ok(box.x + box.w <= 1 && box.y + box.h <= 1)
})

test("readPsdPage applies layer opacity with source-over blending", () => {
  const black = backgroundLayer({ imageData: solid(width, height, [0, 0, 0]) })
  const white = { name: "veil", left: 4, top: 2, right: 14, bottom: 12, opacity: 0.5, imageData: solid(10, 10, [255, 255, 255]) }
  const page = readPsdPage(psdBytes([black, white, textLayer({ left: 20, top: 20, right: 30, bottom: 26, imageData: solid(10, 6, [255, 0, 0]) })]), realReader)
  assert.equal(page.textBaked, false)
  assert.deepEqual(pixel(page.imageData, 5, 3), [128, 128, 128, 255])
  assert.deepEqual(pixel(page.imageData, 35, 25), [0, 0, 0, 255])
  assert.equal(page.boxes.length, 1)
})

test("readPsdPage falls back to the saved composite and enables cleanup when a layer uses a blend mode", () => {
  const multiply = { name: "shade", left: 0, top: 0, right: width, bottom: height, blendMode: "multiply", imageData: solid(width, height, [128, 128, 128]) }
  const page = readPsdPage(psdBytes([backgroundLayer(), multiply, textLayer()]), realReader)
  assert.equal(page.textBaked, true)
  assert.deepEqual(pixel(page.imageData, 0, 0), [200, 200, 200, 255])
  assert.equal(page.boxes.length, 1)
  assert.equal(page.boxes[0].cleanup, true)
})

test("readPsdPage treats an enabled layer effect as too complex to recomposite", () => {
  const effect = backgroundLayer({
    effects: { dropShadow: [{ enabled: true, present: true, size: { units: "Pixels", value: 2 }, distance: { units: "Pixels", value: 0 }, angle: 90, color: { r: 0, g: 0, b: 0 }, opacity: 1 }] },
  })
  const page = readPsdPage(psdBytes([effect, textLayer()]), realReader)
  assert.equal(page.textBaked, true)
  assert.deepEqual(pixel(page.imageData, 0, 0), [200, 200, 200, 255])
})

test("readPsdPage skips hidden text layers and text inside hidden groups", () => {
  const visible = textLayer({ name: "shown" })
  const hidden = textLayer({ name: "off", hidden: true, text: { ...textLayer().text, text: "Off" } })
  const group = { name: "folder", hidden: true, children: [textLayer({ text: { ...textLayer().text, text: "Inside" } })] }
  const page = readPsdPage(psdBytes([backgroundLayer(), visible, hidden, group]), realReader)
  assert.deepEqual(page.boxes.map((box) => box.text), ["Hello"])
})

test("readPsdPage reads text inside a visible group and hides raster layers of a hidden group", () => {
  const group = { name: "dialogue", opened: true, children: [textLayer()] }
  const hiddenArt = { name: "art", hidden: true, children: [backgroundLayer({ imageData: solid(width, height, [255, 0, 0]) })] }
  const page = readPsdPage(psdBytes([backgroundLayer(), hiddenArt, group]), realReader)
  assert.equal(page.textBaked, false)
  assert.equal(page.boxes.length, 1)
  assert.deepEqual(pixel(page.imageData, 0, 0), [10, 20, 200, 255])
})

test("readPsdPage scales the font size by the text transform and reads rotation, vertical text and faux styles", () => {
  const angle = Math.PI / 6
  const layer = textLayer({
    text: {
      text: "Tate",
      orientation: "vertical",
      transform: [2 * Math.cos(angle), 2 * Math.sin(angle), -2 * Math.sin(angle), 2 * Math.cos(angle), 8, 13],
      style: { font: { name: "KomikaAxis" }, fontSize: 10, fauxBold: true, fauxItalic: true, fillColor: { r: 255, g: 255, b: 255 } },
      paragraphStyle: { justification: "right" },
    },
  })
  const [box] = readPsdPage(psdBytes([backgroundLayer(), layer]), realReader).boxes
  assert.equal(box.size, 20)
  assert.equal(box.rotation, 30)
  assert.equal(box.vertical, true)
  assert.equal(box.bold, true)
  assert.equal(box.italic, true)
  assert.equal(box.font, "KomikaAxis")
  assert.equal(box.color, "#ffffff")
  assert.equal(box.align, "right")
})

test("readPsdPage without text layers returns the saved composite", () => {
  const page = readPsdPage(psdBytes([backgroundLayer()]), realReader)
  assert.equal(page.textBaked, false)
  assert.deepEqual(pixel(page.imageData, 0, 0), [200, 200, 200, 255])
  assert.deepEqual(page.boxes, [])
})

test("readPsdPage fails with PSD_NO_COMPOSITE when a complex PSD has no saved composite", () => {
  const bytes = psdBytes([backgroundLayer(), textLayer()])
  const reader = { readPsd: (input, options) => ({ ...readPsd(input, options), imageData: undefined, children: [{ ...backgroundLayer(), clipping: true }, textLayer()] }) }
  assert.throws(() => readPsdPage(bytes, reader), (error) => error.code === "PSD_NO_COMPOSITE")
})

test("readPsdPage turns carriage returns and Photoshop soft line breaks into newlines, trims text and drops empty text layers", () => {
  const texts = ["  a\r\nb\rc  ", " \r ", "plain", "soft\u0003break"]
  const children = texts.map((text) => ({ ...textLayer(), text: { ...textLayer().text, text } }))
  const reader = { readPsd: (input, options) => ({ ...readPsd(input, options), children: [backgroundLayer(), ...children] }) }
  const page = readPsdPage(psdBytes([backgroundLayer()]), reader)
  assert.deepEqual(page.boxes.map((box) => box.text), ["a\nb\nc", "plain", "soft\nbreak"])
})

test("readPsdPage derives a clamped box from the transform when a text layer has no bounds", () => {
  const layer = { name: "empty", text: { text: "Edge", transform: [1, 0, 0, 1, 39, 29], style: { fontSize: 12 }, paragraphStyle: { justification: "right" } } }
  const reader = { readPsd: (input, options) => ({ ...readPsd(input, options), children: [backgroundLayer(), layer] }) }
  const [box] = readPsdPage(psdBytes([backgroundLayer()]), reader).boxes
  assert.equal(box.font, "Arial")
  assert.equal(box.color, "#171717")
  assert.ok(box.w >= 0.03 && box.h >= 0.03)
  assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.w <= 1 && box.y + box.h <= 1)
})

test("readPsdPage caps the number of boxes at the project limit", () => {
  const children = Array.from({ length: psdBoxLimit + 5 }, (_, index) => ({ ...textLayer(), text: { ...textLayer().text, text: `line ${index}` } }))
  const reader = { readPsd: (input, options) => ({ ...readPsd(input, options), children: [backgroundLayer(), ...children] }) }
  assert.equal(readPsdPage(psdBytes([backgroundLayer()]), reader).boxes.length, psdBoxLimit)
})

test("readPsdPage clamps font size to the editor range", () => {
  const tiny = textLayer({ text: { ...textLayer().text, style: { fontSize: 2 } } })
  const reader = { readPsd: (input, options) => ({ ...readPsd(input, options), children: [backgroundLayer(), tiny] }) }
  assert.equal(readPsdPage(psdBytes([backgroundLayer()]), reader).boxes[0].size, 8)
})

test("isPsdFile accepts the Photoshop MIME type or a .psd extension and nothing else", () => {
  assert.equal(isPsdFile({ name: "page.PSD", type: "" }), true)
  assert.equal(isPsdFile({ name: "page", type: "image/vnd.adobe.photoshop" }), true)
  assert.equal(isPsdFile({ name: "page.png", type: "image/png" }), false)
  assert.equal(isPsdFile({ name: "psd.txt", type: "" }), false)
})
