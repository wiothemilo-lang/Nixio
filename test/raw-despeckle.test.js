import assert from "node:assert/strict"
import test from "node:test"

import { cleanRawPixels, despeckleRadius, despeckleRadiusLimit, despeckleResult } from "../src/raw-cleanup.js"

function scan(width, height) {
  const data = new Uint8ClampedArray(width * height * 4)
  let state = 99
  for (let index = 0; index < width * height; index++) {
    state = (state * 1664525 + 1013904223) >>> 0
    const tone = 215 + ((state >>> 24) % 30)
    data.set([tone, tone, tone, 255], index * 4)
  }
  return data
}

test("despeckle is off by default and leaves every cleanup output unchanged", () => {
  const raw = scan(16, 16)
  const base = cleanRawPixels(raw, 16, 16, { strength: 0.7, denoise: true, sharpen: true })
  for (const despeckle of [undefined, 0, -2, NaN, "x", null]) {
    const result = cleanRawPixels(raw, 16, 16, { strength: 0.7, denoise: true, sharpen: true, despeckle })
    assert.deepEqual(result.data, base.data)
    assert.equal(result.blackPoint, base.blackPoint)
  }
  const sample = { data: new Uint8ClampedArray(16), blackPoint: 1 }
  assert.equal(despeckleResult(sample, 2, 2, 0), sample)
})

test("despeckle removes an isolated dark speck on clean paper and keeps alpha", () => {
  const width = 12
  const height = 12
  const raw = new Uint8ClampedArray(width * height * 4)
  for (let index = 0; index < width * height; index++) raw.set([250, 250, 250, 255], index * 4)
  const speck = (6 * width + 6) * 4
  raw.set([20, 20, 20, 255], speck)
  raw[3] = 0
  const cleaned = cleanRawPixels(raw, width, height, { strength: 0, despeckle: 1 })
  assert.deepEqual(Array.from(cleaned.data.subarray(speck, speck + 4)), [250, 250, 250, 255])
  assert.equal(cleaned.data[3], 0)
  const kept = cleanRawPixels(raw, width, height, { strength: 0 })
  assert.equal(kept.data[speck], 20)
})

test("despeckle radius is rounded and capped", () => {
  assert.equal(despeckleRadius(1.6), 2)
  assert.equal(despeckleRadius(99), despeckleRadiusLimit)
  assert.equal(despeckleRadius(-1), 0)
  assert.equal(despeckleRadius(undefined), 0)
})
