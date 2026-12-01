import assert from "node:assert/strict"
import test from "node:test"

import { colorToAlpha, remapOpacity, unmixOpacity } from "../src/color-to-alpha.js"

const white = [255, 255, 255]
const channels = (...values) => Uint8ClampedArray.from(values)

test("unmixOpacity uses the largest per-channel distance relative to the reachable range", () => {
  assert.equal(unmixOpacity([1, 1, 1], [1, 1, 1]), 0)
  assert.equal(unmixOpacity([0, 1, 1], [1, 1, 1]), 1)
  assert.ok(Math.abs(unmixOpacity([0.5, 1, 1], [1, 1, 1]) - 0.5) < 1e-9)
  assert.ok(Math.abs(unmixOpacity([0.8, 0.5, 0.5], [0.5, 0.5, 0.5]) - 0.6) < 1e-9)
  assert.equal(unmixOpacity([0.1, 0.5, 0.5], [0, 0.5, 0.5]), 1 / 1 * (0.1 - 0) / (1 - 0))
  assert.equal(unmixOpacity([0.5, 0.5, 0.5], [1, 1, 1]), 0.5)
})

test("remapOpacity applies the transparency and opacity thresholds", () => {
  assert.equal(remapOpacity(0.1, 0.2, 0.8), 0)
  assert.equal(remapOpacity(0.9, 0.2, 0.8), 1)
  assert.ok(Math.abs(remapOpacity(0.5, 0.2, 0.8) - 0.5) < 1e-9)
  assert.equal(remapOpacity(0, 0, 1), 0)
  assert.equal(remapOpacity(1, 0, 1), 1)
})

test("the key colour becomes fully transparent and takes the key colour", () => {
  const out = colorToAlpha(channels(255, 255, 255, 255), white)
  assert.deepEqual(Array.from(out), [255, 255, 255, 0])
})

test("black ink on white paper stays black and opaque", () => {
  assert.deepEqual(Array.from(colorToAlpha(channels(0, 0, 0, 255), white)), [0, 0, 0, 255])
})

test("grey on white becomes semi-transparent black that composites back to the original", () => {
  const out = colorToAlpha(channels(128, 128, 128, 255), white)
  assert.deepEqual(Array.from(out.subarray(0, 3)), [0, 0, 0])
  const alpha = out[3] / 255
  assert.ok(Math.abs(alpha - 127 / 255) < 0.01)
  assert.ok(Math.abs(255 * (1 - alpha) - 128) <= 1)
})

test("coloured pixels keep their hue when unmixed from white", () => {
  const out = colorToAlpha(channels(255, 128, 128, 255), white)
  assert.equal(out[0], 255)
  assert.ok(out[1] < 5 && out[2] < 5)
  const alpha = out[3] / 255
  assert.ok(Math.abs(255 * (1 - alpha) + out[1] * alpha - 128) <= 2)
})

test("existing alpha is multiplied by the computed opacity and kept at 0 when transparent", () => {
  const out = colorToAlpha(channels(0, 0, 0, 100, 128, 128, 128, 200, 9, 9, 9, 0), white)
  assert.equal(out[3], 100)
  assert.ok(Math.abs(out[7] - 200 * (127 / 255)) <= 1)
  assert.equal(out[11], 0)
})

test("transparency and opacity thresholds clip faint and strong pixels", () => {
  const nearWhite = channels(250, 250, 250, 255)
  assert.equal(colorToAlpha(nearWhite, white)[3] > 0, true)
  assert.equal(colorToAlpha(nearWhite, white, { transparency: 0.1 })[3], 0)
  const grey = channels(128, 128, 128, 255)
  assert.equal(colorToAlpha(grey, white, { opacity: 0.4 })[3], 255)
})

test("non-white keys work and the input is not modified", () => {
  const input = channels(0, 0, 255, 255, 0, 0, 0, 255)
  const copy = Uint8ClampedArray.from(input)
  const out = colorToAlpha(input, [0, 0, 255])
  assert.deepEqual(input, copy)
  assert.equal(out[3], 0)
  assert.equal(out[7], 255)
  assert.deepEqual(Array.from(out.subarray(4, 7)), [0, 0, 0])
})

test("invalid input returns an empty array and bad thresholds fall back to defaults", () => {
  assert.equal(colorToAlpha(null, white).length, 0)
  assert.equal(colorToAlpha(new Uint8ClampedArray(5), white).length, 0)
  assert.equal(colorToAlpha(channels(0, 0, 0, 255), null).length, 0)
  assert.equal(colorToAlpha(channels(0, 0, 0, 255), [1, 2]).length, 0)
  const out = colorToAlpha(channels(128, 128, 128, 255), white, { transparency: NaN, opacity: "x" })
  assert.deepEqual(Array.from(out), Array.from(colorToAlpha(channels(128, 128, 128, 255), white)))
})
