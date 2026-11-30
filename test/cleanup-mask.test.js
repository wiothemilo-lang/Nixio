import assert from "node:assert/strict"
import test from "node:test"

import { paintCleanupMask, wandStrokeImage } from "../src/cleanup.js"

// Minimal 2D context: strokes zero a 3x3 square, images and canvases composite by alpha.
function fakeCanvas(width, height, image = null) {
  const pixels = new Uint8ClampedArray(width * height * 4)
  const calls = { getImageData: 0 }
  const context = {
    globalCompositeOperation: "source-over",
    canvas: null,
    fillRect() {
      for (let index = 0; index < width * height; index++) pixels.set([255, 255, 255, 255], index * 4)
    },
    beginPath() {},
    moveTo(x, y) { this.point = { x, y } },
    lineTo() {},
    stroke() {
      const { x, y } = this.point
      const erase = this.globalCompositeOperation === "destination-out"
      for (let row = Math.max(0, Math.floor(y) - 1); row <= Math.min(height - 1, Math.floor(y) + 1); row++) {
        for (let column = Math.max(0, Math.floor(x) - 1); column <= Math.min(width - 1, Math.floor(x) + 1); column++) {
          pixels[(row * width + column) * 4 + 3] = erase ? 0 : 255
        }
      }
    },
    getImageData() {
      calls.getImageData++
      return { data: new Uint8ClampedArray(pixels), width, height }
    },
    putImageData(data) { pixels.set(data.data) },
    drawImage(source) {
      if (source === image) {
        pixels.set(image.pixels)
        return
      }
      const erase = this.globalCompositeOperation === "destination-out"
      for (let index = 0; index < width * height; index++) {
        const incoming = source.pixels[index * 4 + 3] / 255
        const current = pixels[index * 4 + 3] / 255
        pixels[index * 4 + 3] = Math.round(255 * (erase ? current * (1 - incoming) : incoming + current * (1 - incoming)))
      }
    },
  }
  const canvas = { width, height, pixels, calls, getContext: () => context }
  context.canvas = canvas
  return canvas
}

const alphaOf = (canvas) => Array.from({ length: canvas.width * canvas.height }, (_, index) => canvas.pixels[index * 4 + 3])
const page = { naturalWidth: 12, naturalHeight: 12 }

test("paintCleanupMask with feather 0 or unset is byte-identical to the expand-only mask", () => {
  const box = { cleanupExpand: -1, cleanupStrokes: [{ mode: "erase", size: .1, points: [{ x: .5, y: .5 }] }] }
  const plain = fakeCanvas(12, 12)
  paintCleanupMask(plain, box, page, 0, 0)
  const zero = fakeCanvas(12, 12)
  paintCleanupMask(zero, { ...box, cleanupFeather: 0 }, page, 0, 0)
  assert.deepEqual(alphaOf(zero), alphaOf(plain))
  assert.ok(alphaOf(plain).some((value) => value === 0) && alphaOf(plain).some((value) => value === 255))
  const untouched = fakeCanvas(12, 12)
  paintCleanupMask(untouched, { cleanupStrokes: [], cleanupFeather: 0 }, page, 0, 0)
  assert.equal(untouched.calls.getImageData, 0)
})

test("paintCleanupMask feather softens the protected edge and the patch border", () => {
  const strokes = [{ mode: "erase", size: .1, points: [{ x: .5, y: .5 }] }]
  const hard = fakeCanvas(12, 12)
  paintCleanupMask(hard, { cleanupStrokes: strokes }, page, 0, 0)
  const soft = fakeCanvas(12, 12)
  paintCleanupMask(soft, { cleanupStrokes: strokes, cleanupFeather: 2 }, page, 0, 0)
  const values = alphaOf(soft)
  assert.ok(values.some((value) => value > 0 && value < 255))
  assert.ok(alphaOf(hard).every((value) => value === 0 || value === 255))
  assert.ok(values[0] < 255)
})

test("a wand stroke protects the same-colour region of the page and a restore wand adds it back", (t) => {
  const pixels = new Uint8ClampedArray(12 * 12 * 4)
  for (let y = 0; y < 12; y++) {
    for (let x = 0; x < 12; x++) pixels.set(x < 6 ? [0, 0, 0, 255] : [255, 255, 255, 255], (y * 12 + x) * 4)
  }
  const image = { naturalWidth: 12, naturalHeight: 12, pixels }
  const previous = { document: globalThis.document, ImageData: globalThis.ImageData }
  t.after(() => {
    globalThis.document = previous.document
    globalThis.ImageData = previous.ImageData
  })
  globalThis.ImageData = class { constructor(data) { this.data = data } }
  let created = 0
  globalThis.document = { createElement() { created++; return fakeCanvas(12, 12, image) } }
  const wand = { tolerance: 10, contiguous: true }
  const seed = { x: 2 / 12, y: 5 / 12 }

  const protectedMask = fakeCanvas(12, 12)
  paintCleanupMask(protectedMask, { cleanupStrokes: [{ mode: "erase", size: .01, points: [seed], wand }] }, image, 0, 0)
  const alpha = alphaOf(protectedMask)
  assert.equal(alpha[5 * 12 + 1], 0)
  assert.equal(alpha[5 * 12 + 5], 0)
  assert.equal(alpha[5 * 12 + 8], 255)

  const restored = fakeCanvas(12, 12)
  paintCleanupMask(restored, {
    cleanupStrokes: [
      { mode: "erase", size: .01, points: [seed], wand },
      { mode: "restore", size: .01, points: [seed], wand },
    ],
  }, image, 0, 0)
  assert.ok(alphaOf(restored).every((value) => value === 255))

  created = 0
  const outside = fakeCanvas(6, 6)
  paintCleanupMask(outside, { cleanupStrokes: [{ mode: "erase", size: .01, points: [{ x: 11 / 12, y: .5 }], wand }] }, image, 0, 0)
  assert.equal(created, 0)
  assert.ok(alphaOf(outside).every((value) => value === 255))
})

test("wandStrokeImage turns wand coverage into white pixels with matching alpha", () => {
  const pixels = Uint8ClampedArray.from([0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255, 255])
  const image = wandStrokeImage(pixels, 3, 1, 0, 0, { tolerance: 0, contiguous: true })
  assert.deepEqual(Array.from(image.subarray(0, 8)), [255, 255, 255, 255, 255, 255, 255, 255])
  assert.equal(image[11], 0)
  assert.equal(image[8], 255)
  const inverse = wandStrokeImage(pixels, 3, 1, 0, 0, { tolerance: 0, contiguous: true, invert: true })
  assert.deepEqual([inverse[3], inverse[7], inverse[11]], [0, 0, 255])
})
