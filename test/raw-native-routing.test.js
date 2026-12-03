import assert from "node:assert/strict"
import test from "node:test"

const calls = []
const width = 9, height = 9
const pixels = new Uint8ClampedArray(width * height * 4).fill(240)
for (let i = 3; i < pixels.length; i += 4) pixels[i] = 255
let encoded
let metadata = { despeckle: 2 }
globalThis.khungThoaiDesktop = { native: async (operation, options) => {
  calls.push({ operation, options })
  return { data: pixels, result: metadata }
} }
const { cleanRawPageImage } = await import("../src/raw-cleanup.js")

test("raw cleanup sends the median to native and never applies it again on the renderer", async t => {
  const previous = { document: globalThis.document, ImageData: globalThis.ImageData, Worker: globalThis.Worker }
  t.after(() => Object.assign(globalThis, previous))
  globalThis.ImageData = class { constructor(data) { this.data = data } }
  globalThis.Worker = class { constructor() { throw new Error("A current native response needs no Web Worker") } }
  globalThis.document = { createElement: () => ({
    getContext: () => ({ drawImage() {}, getImageData: () => ({ data: pixels }), putImageData(value) { encoded = value.data } }),
    toBlob(callback) { callback(new Blob([encoded], { type: "image/png" })) },
  }) }
  const page = { name: "scan.png", image: { naturalWidth: width, naturalHeight: height } }
  const result = await cleanRawPageImage(page, { despeckle: 2 })
  assert.equal(result.engine, "native-cs")
  assert.equal(calls[0].options.despeckle, 2)
  assert.deepEqual(encoded, pixels)
  assert.equal(result.file.size, pixels.byteLength)
})

test("older native raw workers send only the missing median pass to the shared Worker", async t => {
  const previous = { document: globalThis.document, ImageData: globalThis.ImageData, Worker: globalThis.Worker }
  t.after(() => Object.assign(globalThis, previous))
  const operations = []
  globalThis.ImageData = class { constructor(data) { this.data = data } }
  globalThis.document = { createElement: () => ({
    getContext: () => ({ drawImage() {}, getImageData: () => ({ data: pixels }), putImageData(value) { encoded = value.data } }),
    toBlob(callback) { callback(new Blob([encoded], { type: "image/png" })) },
  }) }
  globalThis.Worker = class {
    addEventListener(type, callback) { if (type === "message") this.reply = callback }
    postMessage(message) {
      operations.push(message.operation)
      this.reply({ data: { id: message.id, ok: true, data: pixels.buffer } })
    }
    terminate() {}
  }
  metadata = {}
  const result = await cleanRawPageImage({ name: "scan.png", image: { naturalWidth: width, naturalHeight: height } }, { despeckle: 2 })
  assert.equal(result.engine, "native-cs")
  assert.deepEqual(operations, ["despeckle"])
  assert.deepEqual(encoded, pixels)
})
