import assert from "node:assert/strict"
import test from "node:test"
import native from "../desktop/native-worker.cjs"
import { nativeWorker } from "../scripts/native-worker.mjs"
import { spatialFilter } from "../src/spatial-filter.js"
import { detectAllBubbles, detectBubbleRect, orderBubbleRectangles } from "../src/bubble.js"

const { available, executable } = nativeWorker()
function engine(t) {
  const worker = new native.NativeWorker(executable)
  t.after(() => worker.close())
  return worker
}
function scene(width, height, seed = 1) {
  const data = new Uint8Array(width * height * 4)
  for (let i = 0; i < data.length; i += 4) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    data.set([seed >>> 24, seed >>> 16 & 255, seed >>> 8 & 255, i % 20 ? (i % 16 ? 255 : 113) : 0], i)
  }
  return data
}
function bubbles(width, height, seed) {
  const data = new Uint8Array(width * height * 4)
  for (let i = 0; i < data.length; i += 4) data.set([30, 30, 30, 255], i)
  for (let n = 0; n < 5; n++) {
    const cx = 28 + n % 2 * 100, cy = 25 + Math.floor(n / 2) * 62 + (seed % 8)
    for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
      if (((x - cx) / 22) ** 2 + ((y - cy) / 17) ** 2 <= 1) data.set([250, 250, 250, 255], (y * width + x) * 4)
    }
  }
  return data
}

test("native bubble detection preserves rectangle geometry and reading order for single and batch tools", { skip: !available }, async t => {
  const worker = engine(t)
  const width = 200, height = 200
  for (let seed = 0; seed < 8; seed++) {
    const data = bubbles(width, height, seed)
    for (const direction of ["rtl", "ltr"]) {
      const options = { width, height, direction }
      const expected = detectAllBubbles(data, width, height, options)
      const { result } = await worker.call("bubbles", options, data)
      orderBubbleRectangles(result.rectangles, direction)
      assert.equal(result.rectangles.length, expected.length)
      for (let i = 0; i < expected.length; i++) for (const key of ["x", "y", "w", "h"]) assert.ok(Math.abs(expected[i][key] - result.rectangles[i][key]) < 1e-12)
    }
    for (const [clickX, clickY] of [[.14, .15], [.65, .13], [.95, .95]]) {
      const options = { width, height, mode: "single", clickX, clickY }
      const expected = detectBubbleRect(data, width, height, clickX, clickY)
      const { result } = await worker.call("bubbles", options, data)
      assert.equal(result.rectangles.length, expected ? 1 : 0)
      if (expected) for (const key of ["x", "y", "w", "h"]) assert.ok(Math.abs(expected[key] - result.rectangles[0][key]) < 1e-12)
    }
  }
})

test("native adaptive threshold and unsharp match Web bytes with rolling statistics, transparency and borders", { skip: !available }, async t => {
  const worker = engine(t)
  for (const [width, height] of [[1, 1], [3, 7], [51, 39]]) {
    const input = scene(width, height)
    for (const mode of ["unsharp", "adaptive-threshold"]) for (const radius of [1, 8, 32]) {
      const options = { width, height, mode, radius, amount: 135, noiseThreshold: 4, adaptiveK: .3 }
      const { data } = await worker.call("spatial_filter", options, input)
      assert.deepEqual(new Uint8ClampedArray(data), spatialFilter(input, width, height, options))
    }
  }
  await assert.rejects(worker.call("spatial_filter", { width: 1, height: 1, mode: "unsharp", radius: 0 }, new Uint8Array(4)), /Invalid/)
  await assert.rejects(worker.call("bubbles", { width: 1, height: 1, tolerance: -1 }, new Uint8Array(4)), /Invalid/)
  await assert.rejects(worker.call("bubbles", { width: 1, height: 1, mode: "unknown" }, new Uint8Array(4)), /Invalid/)
  const { result } = await worker.call("capabilities")
  assert.ok(result.operations.includes("spatial_filter"))
  assert.ok(result.operations.includes("bubbles"))
})

test("spatial filters keep flat paper and alpha stable, preserve input and reject invalid options", () => {
  const input = new Uint8ClampedArray(9 * 9 * 4).fill(220)
  for (let i = 3; i < input.length; i += 4) input[i] = 255
  const snapshot = input.slice()
  assert.deepEqual(spatialFilter(input, 9, 9, { mode: "unsharp" }), input)
  const binary = spatialFilter(input, 9, 9, { mode: "adaptive-threshold" })
  assert.ok(binary.every(value => value === 255))
  assert.deepEqual(input, snapshot)
  input[3] = 0
  input[0] = 7
  assert.equal(spatialFilter(input, 9, 9, { mode: "adaptive-threshold" })[0], 7)
  for (const extra of [{ radius: 0 }, { radius: 1.2 }, { amount: NaN }, { adaptiveK: 1 }, { noiseThreshold: -1 }, { mode: "missing" }]) {
    assert.throws(() => spatialFilter(input, 9, 9, { mode: "unsharp", ...extra }), /Invalid/)
  }
})

test("native area-priority regions retain JS reading order on irregular multi-row layouts", { skip: !available }, async t => {
  const worker = engine(t)
  const width = 180, height = 180
  for (let seed = 1; seed <= 20; seed++) {
    const data = new Uint8Array(width * height * 4)
    for (let i = 0; i < data.length; i += 4) data.set([30, 30, 30, 255], i)
    let state = seed
    for (let n = 0; n < 14; n++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0
      const left = (state >>> 16) % 150, top = (state >>> 8) % 150
      for (let y = top; y < top + 17; y++) for (let x = left; x < left + 18; x++) data.set([250, 250, 250, 255], (y * width + x) * 4)
    }
    const direction = seed % 2 ? "rtl" : "ltr"
    const { result } = await worker.call("bubbles", { width, height }, data)
    const actual = orderBubbleRectangles(result.rectangles, direction)
    const expected = detectAllBubbles(data, width, height, { direction })
    assert.equal(actual.length, expected.length)
    for (let i = 0; i < actual.length; i++) for (const key of ["x", "y", "w", "h"]) assert.ok(Math.abs(actual[i][key] - expected[i][key]) < 1e-12, `scene ${seed} ${key}`)
  }
})

test("adaptive threshold separates ink from uneven paper and unsharp respects the noise threshold", () => {
  const width = 80, height = 30
  const source = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const value = x % 20 === 8 || x % 20 === 9 ? 15 : Math.round(60 + x * 2)
    source.set([value, value, value, 255], (y * width + x) * 4)
  }
  const binary = spatialFilter(source, width, height, { mode: "adaptive-threshold", radius: 8 })
  for (let x = 0; x < width; x++) assert.equal(binary[(15 * width + x) * 4], x % 20 === 8 || x % 20 === 9 ? 0 : 255)
  assert.deepEqual(spatialFilter(source, width, height, { mode: "unsharp", amount: 0 }), new Uint8ClampedArray(source))
  const edge = Uint8Array.from([100, 100, 100, 255, 100, 100, 100, 255, 150, 150, 150, 255, 150, 150, 150, 255])
  const sharp = spatialFilter(edge, 4, 1, { mode: "unsharp", radius: 1, noiseThreshold: 0 })
  assert.ok(sharp[4] < 100)
  assert.ok(sharp[8] > 150)
  assert.deepEqual(spatialFilter(edge, 4, 1, { mode: "unsharp", radius: 1, noiseThreshold: 64 }), new Uint8ClampedArray(edge))
})
