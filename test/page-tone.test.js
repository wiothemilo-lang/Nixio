import assert from "node:assert/strict"
import test from "node:test"
import { applyPageTone, automaticToneThreshold } from "../src/page-tone.js"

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

test("default levels, curves and brightness settings leave every channel unchanged", () => {
  const ramp = Uint8ClampedArray.from({ length: 1024 }, (_, i) => i % 4 === 3 ? 128 : Math.floor(i / 4))
  for (const mode of ["levels", "curves", "brightness-contrast"]) {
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
    ["curves", { curveMidtones: 256 }],
    ["posterize", { posterizeLevels: 1 }],
    ["posterize", { posterizeLevels: 3.5 }],
    ["not-a-mode", {}],
  ]) {
    const pixels = Uint8ClampedArray.of(10, 50, 200, 255)
    assert.throws(() => applyPageTone(pixels, mode, options), RangeError)
    assert.deepEqual([...pixels], [10, 50, 200, 255])
  }
})

test("Otsu separates low-contrast ink from paper even when both are below the manual default", () => {
  const pixels = Uint8ClampedArray.of(20, 20, 20, 255, 90, 90, 90, 255)
  assert.equal(automaticToneThreshold(pixels), 21)
  applyPageTone(pixels, "auto-threshold")
  assert.deepEqual([...pixels], [0, 0, 0, 255, 255, 255, 255, 255])
})

test("automatic threshold ignores invisible RGB and preserves all alpha values", () => {
  const visible = [160, 160, 160, 128, 230, 230, 230, 255]
  const padded = Uint8ClampedArray.from([...visible, ...Array(30).fill([0, 0, 0, 0]).flat()])
  assert.equal(automaticToneThreshold(padded), automaticToneThreshold(Uint8ClampedArray.from(visible)))
  applyPageTone(padded, "auto-threshold", { threshold: NaN })
  assert.deepEqual([...padded.slice(0, 8)], [0, 0, 0, 128, 255, 255, 255, 255])
  assert.deepEqual([...padded.slice(8)], Array(120).fill(0))
})

test("empty and single-tone images have a deterministic automatic threshold", () => {
  for (const pixels of [new Uint8ClampedArray(), Uint8ClampedArray.of(20, 30, 40, 0), Uint8ClampedArray.of(255, 255, 255, 255)]) {
    assert.equal(automaticToneThreshold(pixels), 128)
  }
  const white = Uint8ClampedArray.of(255, 255, 255, 128)
  applyPageTone(white, "auto-threshold")
  assert.deepEqual([...white], [255, 255, 255, 128])
})

test("Otsu chooses a split that maximizes between-class variance on a non-bimodal histogram", () => {
  const levels = [3, 4, 5, 6, 70, 80, 80, 140, 160, 180, 220, 240, 250]
  const data = Uint8ClampedArray.from(levels.flatMap(value => [value, value, value, 255]))
  const score = (threshold) => {
    const dark = levels.filter(value => value < threshold)
    const light = levels.filter(value => value >= threshold)
    if (!dark.length || !light.length) return 0
    const mean = values => values.reduce((sum, value) => sum + value, 0) / values.length
    return dark.length * light.length * (mean(dark) - mean(light)) ** 2
  }
  const actual = score(automaticToneThreshold(data))
  const optimal = Math.max(...Array.from({ length: 255 }, (_, i) => score(i + 1)))
  assert.ok(Math.abs(actual - optimal) < 0.000001)
})


test("Curves interpolates the selected output values between fixed black and white endpoints", () => {
  const data = Uint8ClampedArray.of(0, 32, 64, 255, 96, 128, 192, 128, 224, 255, 192, 255, 19, 32, 64, 0)
  applyPageTone(data, "curves", { curveShadows: 32, curveMidtones: 96, curveHighlights: 223 })
  assert.deepEqual([...data], [0, 16, 32, 255, 64, 96, 223, 128, 239, 255, 223, 255, 19, 32, 64, 0])
})

test("Posterize quantizes RGB channels independently while retaining alpha and hidden RGB", () => {
  const data = Uint8ClampedArray.of(5, 105, 245, 255, 127, 128, 180, 128, 32, 96, 221, 0)
  applyPageTone(data, "posterize", { posterizeLevels: 3 })
  assert.deepEqual([...data], [0, 128, 255, 255, 128, 128, 128, 128, 32, 96, 221, 0])
})
