import assert from "node:assert/strict"
import test from "node:test"
import { applyPageTone } from "../src/page-tone.js"

test("tonal presets preserve alpha and leave invisible pixels unchanged", () => {
  const original = [255, 0, 0, 128, 10, 20, 30, 0]
  const gray = Uint8ClampedArray.from(original)
  applyPageTone(gray, "grayscale")
  assert.deepEqual([...gray], [54, 54, 54, 128, 10, 20, 30, 0])
  const inverted = Uint8ClampedArray.from(original)
  applyPageTone(inverted, "invert")
  assert.deepEqual([...inverted], [0, 255, 255, 128, 10, 20, 30, 0])
})

test("auto contrast stretches the visible range and leaves a flat image alone", () => {
  const data = Uint8ClampedArray.of(0, 0, 0, 0, 40, 40, 40, 255, 180, 180, 180, 128)
  applyPageTone(data, "contrast")
  assert.deepEqual([...data], [0, 0, 0, 0, 0, 0, 0, 255, 255, 255, 255, 128])
  const flat = Uint8ClampedArray.of(5, 5, 5, 255)
  applyPageTone(flat, "contrast")
  assert.deepEqual([...flat], [5, 5, 5, 255])
})
