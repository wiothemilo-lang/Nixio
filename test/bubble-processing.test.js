import assert from "node:assert/strict"
import test from "node:test"
import { detectImageBubbles, detectLetteringBubbles } from "../src/bubble-processing.js"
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
    doc, preferences: { bubbleTolerance: 30, bubbleClickTolerance: 61, bubbleInset: .12 },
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

test("single click keeps the brighter seed and slightly shaded bubble together by default", async () => {
  const { image, doc, pixels, width } = probe()
  for (let y = 20; y < 40; y++) for (let x = 25; x < 40; x++) pixels.set([213, 213, 213, 255], (y * width + x) * 4)
  const click = { mode: "single", clickX: .28, clickY: .34 }
  const deps = { doc, native: null, worker: async () => null, preferences: {} }
  const found = await detectImageBubbles(image, click, deps)
  assert.equal(found.length, 1)
  assert.ok(found[0].w > .2)
  assert.deepEqual(await detectImageBubbles(image, click, { ...deps, preferences: { bubbleClickTolerance: 40 } }), [])
  await detectImageBubbles(image, {}, { ...deps, worker: async (_op, options) => {
    assert.equal(options.tolerance, 40)
    return null
  } })
})
test("lettering shares the pending and completed scan, invalidating on direction, preferences or image changes", async () => {
  const image = { naturalWidth: 300, naturalHeight: 450 }
  const preferences = { processingEngine: "worker", bubbleTolerance: 40, bubbleInset: .08 }
  let detections = 0
  const detect = async () => {
    detections++
    return [{ x: .1, y: .2, w: .25, h: .15 }]
  }
  const options = { detect, preferences }
  const first = detectLetteringBubbles(image, "rtl", options)
  assert.equal(detectLetteringBubbles(image, "rtl", options), first)
  await first
  assert.equal(detectLetteringBubbles(image, "rtl", options), first)
  await detectLetteringBubbles(image, "ltr", options)
  await detectLetteringBubbles(image, "ltr", { detect, preferences: { ...preferences, bubbleInset: .09 } })
  await detectLetteringBubbles({ ...image }, "ltr", options)
  assert.equal(detections, 4)
})
