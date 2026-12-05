import assert from "node:assert/strict"
import test from "node:test"
import native from "../desktop/native-worker.cjs"
import { nativeWorker } from "../scripts/native-worker.mjs"
import { transformPixels } from "../src/pixel-ops.js"
import { cleanRawPixels } from "../src/raw-cleanup.js"

const { available, executable } = nativeWorker()
function pixels(width, height) {
  let seed = 23
  return Uint8Array.from({ length: width * height * 4 }, () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed >>> 24
  })
}
function engine(t) {
  const worker = new native.NativeWorker(executable)
  t.after(() => worker.close())
  return worker
}

test("native median is byte-identical to the JS oracle at every supported radius and image edge", { skip: !available }, async t => {
  const worker = engine(t)
  for (const [width, height] of [[1, 1], [2, 3], [23, 19], [257, 256]]) {
    const input = pixels(width, height)
    for (const despeckle of [0, 1, 2, 3]) {
      const { data, result } = await worker.call("clean_raw", { width, height, strength: 0, despeckle }, input)
      const expected = cleanRawPixels(input, width, height, { strength: 0, despeckle }).data
      assert.deepEqual(new Uint8ClampedArray(data), expected, `${width}x${height} r${despeckle}`)
      assert.equal(result.despeckle, despeckle)
    }
  }
})

test("native tone matches Web pixels for every shipped mode including hidden RGB and gamma rounding", { skip: !available }, async t => {
  const worker = engine(t)
  const width = 19, height = 11
  const input = pixels(width, height)
  for (let i = 0; i < input.length; i += 20) input[i + 3] = 0
  const effects = [
    { mode: "levels" }, { mode: "levels", black: 24, white: 220, gamma: 1.8 },
    { mode: "levels", gamma: 0.1 }, { mode: "levels", gamma: 10 },
    { mode: "brightness-contrast", brightness: 10, contrast: -20 },
    { mode: "brightness-contrast", brightness: -100, contrast: 100 },
    { mode: "curves" }, { mode: "curves", curveShadows: 32, curveMidtones: 96.5, curveHighlights: 224 },
    { mode: "posterize" }, { mode: "posterize", posterizeLevels: 2 }, { mode: "posterize", posterizeLevels: 255 },
    { mode: "contrast" }, { mode: "grayscale" }, { mode: "invert" },
    { mode: "threshold", threshold: 0 }, { mode: "threshold", threshold: 255 }, { mode: "auto-threshold" },
  ]
  for (const effect of effects) {
    const options = { width, height, ...effect }
    const { data } = await worker.call("tone", options, input)
    assert.deepEqual(new Uint8ClampedArray(data), transformPixels("tone", options, input), JSON.stringify(effect))
  }
  const parallel = pixels(257, 256)
  const options = { width: 257, height: 256, mode: "auto-threshold" }
  assert.deepEqual(new Uint8ClampedArray((await worker.call("tone", options, parallel)).data), transformPixels("tone", options, parallel))
})

test("native feather and expansion match the Web mask including fractional alpha and borders", { skip: !available }, async t => {
  const worker = engine(t)
  for (const [width, height] of [[1, 1], [2, 3], [23, 19], [257, 256]]) {
    const input = pixels(width, height)
    for (const expand of [-3, 0, 2]) for (const feather of [0, 0.5, 2, 8]) {
      const options = { width, height, expand, feather }
      const { data } = await worker.call("mask_adjust", options, input)
      assert.deepEqual(new Uint8ClampedArray(data), transformPixels("mask_adjust", options, input), `${width}x${height} e${expand} f${feather}`)
    }
  }
})

test("native wand matches Web selection with contiguous, inverse and antialiased coverage", { skip: !available }, async t => {
  const worker = engine(t)
  const width = 20, height = 15
  const input = pixels(width, height)
  for (let i = 0; i < input.length; i += 4) if (i % 16 === 0) input[i + 3] = 0
  for (const contiguous of [true, false]) for (const invert of [false, true]) for (const antiAlias of [false, true]) {
    for (const tolerance of [0, 32.5, 255]) {
      const options = { width, height, seedX: 8.3, seedY: 9.7, contiguous, invert, antiAlias, tolerance }
      const { data } = await worker.call("wand", options, input)
      assert.deepEqual(new Uint8ClampedArray(data), transformPixels("wand", options, input))
    }
  }
})

test("filter errors preserve the RPC stream and new operations are discoverable at startup", { skip: !available }, async t => {
  const worker = engine(t)
  const input = pixels(2, 2)
  for (const [operation, options] of [
    ["tone", { width: 2, height: 2, mode: "missing" }],
    ["tone", { width: 2, height: 2, mode: "levels", gamma: 0 }],
    ["tone", { width: 2, height: 2, mode: "curves", curveShadows: -1 }],
    ["tone", { width: 2, height: 2, mode: "posterize", posterizeLevels: 2.5 }],
    ["mask_adjust", { width: 2, height: 2, feather: -1 }],
    ["wand", { width: 200, height: 200 }],
  ]) await assert.rejects(worker.call(operation, options, input), /Invalid/)
  const { result } = await worker.call("capabilities")
  for (const operation of ["tone", "wand", "mask_adjust"]) assert.ok(result.operations.includes(operation))
  assert.equal((await worker.call("tone", { width: 2, height: 2, mode: "invert" }, input)).data.length, input.length)
})
