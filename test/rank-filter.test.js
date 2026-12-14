import assert from "node:assert/strict"
import test from "node:test"

import {
  maxFilter,
  medianFilter,
  minFilter,
  normalizeRankOptions,
  rankFilter,
  rankRadiusLimit,
  rankRowSpans,
} from "../src/rank-filter.js"

function noise(width, height, seed) {
  let state = seed
  const data = new Uint8ClampedArray(width * height * 4)
  for (let index = 0; index < data.length; index++) {
    state = (state * 1664525 + 1013904223) >>> 0
    data[index] = state >>> 24
  }
  return data
}

// Sorts every neighbourhood with repeated border samples to define the expected output.
function oracle(rgba, width, height, radius, shape, percentile) {
  const spans = rankRowSpans(radius, shape)
  const out = new Uint8ClampedArray(rgba)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      for (let channel = 0; channel < 3; channel++) {
        const values = []
        for (let row = 0; row < spans.length; row++) {
          const sy = Math.min(Math.max(y + row - radius, 0), height - 1)
          for (let dx = -spans[row]; dx <= spans[row]; dx++) {
            values.push(rgba[(sy * width + Math.min(Math.max(x + dx, 0), width - 1)) * 4 + channel])
          }
        }
        values.sort((a, b) => a - b)
        out[(y * width + x) * 4 + channel] = values[Math.floor((values.length - 1) * percentile / 100)]
      }
    }
  }
  return out
}

test("rankRowSpans builds disc, square and diamond footprints", () => {
  assert.deepEqual(rankRowSpans(1, "square"), [1, 1, 1])
  assert.deepEqual(rankRowSpans(2, "diamond"), [0, 1, 2, 1, 0])
  assert.deepEqual(rankRowSpans(1, "disc"), [1, 1, 1])
  assert.deepEqual(rankRowSpans(2, "disc"), [1, 2, 2, 2, 1])
})

test("the sliding histogram matches a brute-force oracle for every shape and rank", () => {
  const width = 13
  const height = 11
  const data = noise(width, height, 7)
  for (const shape of ["disc", "square", "diamond"]) {
    for (const radius of [1, 2, 4]) {
      for (const percentile of [0, 25, 50, 90, 100]) {
        assert.deepEqual(
          rankFilter(data, width, height, { radius, shape, percentile }),
          oracle(data, width, height, radius, shape, percentile),
          `${shape} r${radius} p${percentile}`,
        )
      }
    }
  }
})

test("images smaller than the window use repeated edge samples", () => {
  const data = noise(3, 2, 11)
  assert.deepEqual(rankFilter(data, 3, 2, { radius: 5, shape: "square" }), oracle(data, 3, 2, 5, "square", 50))
  assert.deepEqual(rankFilter(noise(1, 1, 3), 1, 1, { radius: 2 }), oracle(noise(1, 1, 3), 1, 1, 2, "disc", 50))
})

test("median removes isolated speckles and keeps alpha untouched", () => {
  const width = 7
  const height = 7
  const data = new Uint8ClampedArray(width * height * 4)
  for (let index = 0; index < width * height; index++) data.set([240, 240, 240, 180], index * 4)
  data.set([0, 0, 0, 77], (3 * width + 3) * 4)
  const out = medianFilter(data, width, height, { radius: 1 })
  assert.deepEqual(Array.from(out.subarray((3 * width + 3) * 4, (3 * width + 3) * 4 + 4)), [240, 240, 240, 77])
  for (let index = 0; index < width * height; index++) assert.equal(out[index * 4 + 3], data[index * 4 + 3])
})

test("min and max filters erode and dilate a bright speck", () => {
  const width = 5
  const height = 5
  const data = new Uint8ClampedArray(width * height * 4).fill(0)
  for (let index = 0; index < 25; index++) data[index * 4 + 3] = 255
  data.set([200, 100, 50, 255], (2 * width + 2) * 4)
  assert.deepEqual(Array.from(minFilter(data, width, height, { radius: 1 }).subarray(48, 52)), [0, 0, 0, 255])
  const grown = maxFilter(data, width, height, { radius: 1, shape: "square" })
  assert.deepEqual(Array.from(grown.subarray(0, 3)), [0, 0, 0])
  assert.deepEqual(Array.from(grown.subarray(6 * 4, 6 * 4 + 3)), [200, 100, 50])
})

test("a flat image and radius zero return identical pixels", () => {
  const flat = new Uint8ClampedArray(4 * 4 * 4).fill(90)
  assert.deepEqual(medianFilter(flat, 4, 4, { radius: 3 }), flat)
  const data = noise(5, 5, 1)
  const same = rankFilter(data, 5, 5, { radius: 0 })
  assert.deepEqual(same, data)
  assert.notEqual(same, data)
})

test("radius, shape and percentile inputs are sanitised", () => {
  const data = noise(6, 6, 5)
  assert.deepEqual(rankFilter(data, 6, 6, { radius: NaN }), data)
  assert.deepEqual(rankFilter(data, 6, 6, { radius: 99, shape: "square" }), oracle(data, 6, 6, rankRadiusLimit, "square", 50))
  assert.deepEqual(rankFilter(data, 6, 6, { radius: 1, shape: "hexagon" }), oracle(data, 6, 6, 1, "disc", 50))
  assert.deepEqual(rankFilter(data, 6, 6, { radius: 1, percentile: 500 }), oracle(data, 6, 6, 1, "disc", 100))
  assert.deepEqual(rankFilter(data, 6, 6, { radius: 1, percentile: "x" }), oracle(data, 6, 6, 1, "disc", 50))
  // An empty control (`null`) means "unset", exactly like NaN: it must not collapse to the min rank.
  assert.deepEqual(normalizeRankOptions({ radius: null, percentile: null }), { radius: 1, shape: "disc", percentile: 50 })
  assert.deepEqual(rankFilter(data, 6, 6, { radius: 1, percentile: null }), oracle(data, 6, 6, 1, "disc", 50))
})

test("invalid buffers return an empty array", () => {
  assert.equal(rankFilter(null, 2, 2).length, 0)
  assert.equal(rankFilter(new Uint8ClampedArray(12), 2, 2).length, 0)
  assert.equal(rankFilter(new Uint8ClampedArray(16), 0, 4).length, 0)
  assert.equal(rankFilter(new Uint8ClampedArray(16), 2.5, 2).length, 0)
})
