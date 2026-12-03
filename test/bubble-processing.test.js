import assert from "node:assert/strict"
import test from "node:test"
import { detectImageBubbles } from "../src/bubble-processing.js"
import { detectAllBubbles } from "../src/bubble.js"

function probe() {
  const width = 80, height = 80
  const pixels = new Uint8ClampedArray(width * height * 4)
  for (let i = 3; i < pixels.length; i += 4) pixels[i] = 255
  for (let y = 20; y < 40; y++) for (let x = 20; x < 40; x++) pixels.set([255, 255, 255, 255], (y * width + x) * 4)
  const doc = { createElement: () => ({ getContext: () => ({ drawImage() {}, getImageData: () => ({ data: pixels }) }) }) }
  return { image: { naturalWidth: width, naturalHeight: height }, doc, pixels, width, height }
}

test("bubble tools use native by default and send the personalized bounds to the worker", async () => {
  const { image, doc } = probe()
  const rect = { x: .2, y: .2, w: .1, h: .1 }
  let calls = 0
  const actual = await detectImageBubbles(image, { mode: "single", clickX: .3, clickY: .3 }, {
    doc, preferences: { bubbleTolerance: 61, bubbleInset: .12 },
    native: async (operation, options) => {
      calls++
      assert.equal(operation, "bubbles")
      assert.equal(options.tolerance, 61)
      assert.equal(options.insetRatio, .12)
      return { result: { rectangles: [rect] } }
    },
    worker: () => { throw new Error("Unexpected fallback") },
  })
  assert.equal(calls, 1)
  assert.deepEqual(actual, [rect])
})

test("bubble tools honor Worker preference, validate native replies and preserve synchronous fallback geometry", async () => {
  const { image, doc, pixels, width, height } = probe()
  const expected = detectAllBubbles(pixels, width, height)
  let nativeCalls = 0
  const native = async () => {
    nativeCalls++
    return { result: { rectangles: [{ x: NaN }] } }
  }
  const options = { doc, native, preferences: {}, worker: async () => null }
  assert.deepEqual(await detectImageBubbles(image, {}, options), expected)
  assert.equal(nativeCalls, 1)
  assert.deepEqual(await detectImageBubbles(image, {}, { ...options, preferences: { processingEngine: "worker" } }), expected)
  assert.equal(nativeCalls, 1)
  assert.deepEqual(await detectImageBubbles(image, {}, { ...options, native: async () => { throw new Error("Old worker") }, worker: async () => ({ ok: true, rectangles: expected }) }), expected)
})
