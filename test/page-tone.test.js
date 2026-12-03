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

test("default levels and brightness settings leave every channel unchanged", () => {
  const ramp = Uint8ClampedArray.from({ length: 1024 }, (_, i) => i % 4 === 3 ? 128 : Math.floor(i / 4))
  for (const mode of ["levels", "brightness-contrast"]) {
    const pixels = ramp.slice()
    applyPageTone(pixels, mode)
    assert.deepEqual(pixels, ramp)
  }
})

test("levels clips endpoints and gamma brightens midtones without changing alpha", () => {
  const pixels = Uint8ClampedArray.of(10, 64, 200, 128, 30, 40, 50, 0)
  applyPageTone(pixels, "levels", { black: 10, white: 200, gamma: 2 })
  assert.deepEqual([...pixels], [0, 136, 255, 128, 30, 40, 50, 0])
  const dark = Uint8ClampedArray.of(128, 128, 128, 255)
  applyPageTone(dark, "levels", { gamma: 0.5 })
  assert.deepEqual([...dark], [64, 64, 64, 255])
})

test("brightness clamps highlights and shadows while contrast expands around the midpoint", () => {
  const bright = Uint8ClampedArray.of(0, 128, 255, 128)
  applyPageTone(bright, "brightness-contrast", { brightness: 100 })
  assert.deepEqual([...bright], [255, 255, 255, 128])
  const dark = Uint8ClampedArray.of(0, 128, 255, 128)
  applyPageTone(dark, "brightness-contrast", { brightness: -100 })
  assert.deepEqual([...dark], [0, 0, 0, 128])
  const contrast = Uint8ClampedArray.of(64, 128, 192, 255, 10, 20, 30, 0)
  applyPageTone(contrast, "brightness-contrast", { contrast: 100 })
  assert.equal(contrast[0], 0)
  assert.ok(Math.abs(contrast[1] - 128) <= 1)
  assert.equal(contrast[2], 255)
  assert.deepEqual([...contrast.slice(3)], [255, 10, 20, 30, 0])
})

test("threshold uses luminance and includes the exact boundary in white", () => {
  const pixels = Uint8ClampedArray.of(127, 127, 127, 255, 128, 128, 128, 128, 255, 0, 0, 255, 10, 20, 30, 0)
  applyPageTone(pixels, "threshold", { threshold: 128 })
  assert.deepEqual([...pixels], [0, 0, 0, 255, 255, 255, 255, 128, 0, 0, 0, 255, 10, 20, 30, 0])
  for (const threshold of [0, 255]) {
    const ends = Uint8ClampedArray.of(0, 0, 0, 255, 255, 255, 255, 255)
    applyPageTone(ends, "threshold", { threshold })
    assert.deepEqual([...ends], threshold === 0 ? Array(8).fill(255) : [0, 0, 0, 255, 255, 255, 255, 255])
  }
})

test("invalid adjustments fail before modifying any pixels", () => {
  for (const [mode, options] of [
    ["levels", { black: 200, white: 200 }],
    ["levels", { black: -1 }],
    ["levels", { white: 256 }],
    ["levels", { gamma: 0 }],
    ["levels", { gamma: Infinity }],
    ["brightness-contrast", { brightness: NaN }],
    ["brightness-contrast", { contrast: 101 }],
    ["threshold", { threshold: -1 }],
    ["threshold", { threshold: "128" }],
  ]) {
    const pixels = Uint8ClampedArray.of(10, 50, 200, 255)
    assert.throws(() => applyPageTone(pixels, mode, options), RangeError)
    assert.deepEqual([...pixels], [10, 50, 200, 255])
  }
})
