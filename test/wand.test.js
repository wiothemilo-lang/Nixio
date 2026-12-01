import assert from "node:assert/strict"
import test from "node:test"

import { magicWand } from "../src/wand.js"

function image(width, height, paint) {
  const data = new Uint8ClampedArray(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) data.set(paint(x, y), (y * width + x) * 4)
  }
  return data
}

const white = [255, 255, 255, 255]
const black = [0, 0, 0, 255]
const ring = (x, y) => (x === 0 || y === 0 || x === 4 || y === 4 ? black : white)

test("contiguous wand fills only the 4-connected region around the seed", () => {
  const data = image(5, 5, (x, y) => (x === 2 ? black : white))
  const mask = magicWand(data, 5, 5, 0, 2, { tolerance: 0, antiAlias: false })
  assert.deepEqual(Array.from(mask.subarray(0, 5)), [1, 1, 0, 0, 0])
  assert.equal(mask.reduce((sum, value) => sum + value, 0), 10)
})

test("global wand selects matching pixels across disconnected regions", () => {
  const data = image(5, 5, (x) => (x === 2 ? black : white))
  const mask = magicWand(data, 5, 5, 0, 0, { tolerance: 0, contiguous: false, antiAlias: false })
  assert.equal(mask.reduce((sum, value) => sum + value, 0), 20)
  assert.equal(mask[4], 1)
})

test("diagonal neighbours are not 4-connected", () => {
  const data = image(3, 3, (x, y) => (x === y ? white : black))
  const mask = magicWand(data, 3, 3, 0, 0, { tolerance: 0, antiAlias: false })
  assert.equal(mask.reduce((sum, value) => sum + value, 0), 1)
})

test("tolerance is a per-channel level difference including alpha", () => {
  const data = image(4, 1, (x) => [100 + x * 10, 100, 100, 255])
  const at = (tolerance) => Array.from(magicWand(data, 4, 1, 0, 0, { tolerance, antiAlias: false }))
  assert.deepEqual(at(0), [1, 0, 0, 0])
  assert.deepEqual(at(10), [1, 1, 0, 0])
  assert.deepEqual(at(10.9), [1, 1, 0, 0])
  assert.deepEqual(at(255), [1, 1, 1, 1])
  const faded = image(2, 1, (x) => [10, 10, 10, x ? 200 : 255])
  assert.deepEqual(Array.from(magicWand(faded, 2, 1, 0, 0, { tolerance: 50, antiAlias: false })), [1, 0])
  assert.deepEqual(Array.from(magicWand(faded, 2, 1, 0, 0, { tolerance: 55, antiAlias: false })), [1, 1])
})

test("fully transparent pixels match each other whatever their hidden colour", () => {
  const data = image(3, 1, (x) => [x * 100, 0, 255 - x * 100, 0])
  assert.deepEqual(Array.from(magicWand(data, 3, 1, 0, 0, { tolerance: 0, antiAlias: false })), [1, 1, 1])
  const mixed = image(2, 1, (x) => (x ? [0, 0, 0, 255] : [0, 0, 0, 0]))
  assert.deepEqual(Array.from(magicWand(mixed, 2, 1, 0, 0, { tolerance: 0, antiAlias: false })), [1, 0])
})

test("anti-alias fringe softens only pixels touching the region, by distance past tolerance", () => {
  const data = image(7, 1, (x) => [x < 3 ? 0 : x === 3 ? 100 : x === 4 ? 10 : 200, 0, 0, 255])
  const mask = magicWand(data, 7, 1, 0, 0, { tolerance: 20 })
  assert.deepEqual(Array.from(mask.subarray(0, 3)), [1, 1, 1])
  assert.ok(Math.abs(mask[3] - Math.round((1 - 80 / 216) * 255) / 255) < 1e-6)
  assert.equal(mask[4], 0)
  assert.equal(mask[5], 0)
  const hard = magicWand(data, 7, 1, 0, 0, { tolerance: 20, antiAlias: false })
  assert.equal(hard[3], 0)
})

test("fringe coverage scales with the lower of pixel and seed opacity and never goes negative", () => {
  const data = image(3, 1, (x) => (x === 0 ? [0, 0, 0, 255] : x === 1 ? [30, 0, 0, 51] : [255, 255, 255, 255]))
  const mask = magicWand(data, 3, 1, 0, 0, { tolerance: 0 })
  assert.ok(Math.abs(mask[1] - Math.round((1 - 30 / 216) * 0.2 * 255) / 255) < 1e-6)
  assert.equal(mask[2], 0)
  const far = image(2, 1, (x) => (x ? [255, 0, 0, 255] : black))
  assert.equal(magicWand(far, 2, 1, 0, 0, { tolerance: 0 })[1], 0)
})

test("the wand clips at the canvas and fills a uniform image completely", () => {
  const data = image(4, 4, () => white)
  assert.ok(magicWand(data, 4, 4, 3, 3, { tolerance: 0 }).every((value) => value === 1))
  const frame = image(5, 5, ring)
  const inner = magicWand(frame, 5, 5, 2, 2, { tolerance: 0, antiAlias: false })
  assert.equal(inner.reduce((sum, value) => sum + value, 0), 9)
})

test("invalid input yields an empty or blank mask instead of throwing", () => {
  const data = image(2, 2, () => white)
  assert.equal(magicWand(data, 3, 3, 0, 0).length, 0)
  assert.equal(magicWand(null, 2, 2, 0, 0).length, 0)
  assert.equal(magicWand(data, 0, 0, 0, 0).length, 0)
  for (const [x, y] of [[-1, 0], [0, 2], [NaN, 0], [Infinity, 0]]) {
    assert.ok(magicWand(data, 2, 2, x, y).every((value) => value === 0))
  }
  assert.equal(magicWand(data, 2, 2, 1.9, 0.2, { tolerance: NaN, antiAlias: false })[1], 1)
})

test("inverse wand selection complements hard and feathered coverage inside the region", () => {
  const data = image(3, 1, (x) => [100 * x, 0, 0, 255])
  for (const antiAlias of [false, true]) {
    const options = { tolerance: 0, antiAlias }
    const original = magicWand(data, 3, 1, 0, 0, options)
    const inverse = magicWand(data, 3, 1, 0, 0, { ...options, invert: true })
    assert.deepEqual(inverse, original.map((coverage) => 1 - coverage))
  }
  assert.deepEqual(Array.from(magicWand(data, 3, 1, -1, 0, { invert: true })), [0, 0, 0])
})
