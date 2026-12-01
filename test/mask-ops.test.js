import assert from "node:assert/strict"
import test from "node:test"

import {
  borderMask,
  contractMask,
  distanceToSeeds,
  expandMask,
  featherMask,
  featherReach,
  maskFromBytes,
  maskToBytes,
  smoothMask,
} from "../src/mask-ops.js"

// Left `split` columns selected, rest empty.
function halves(width, height, split) {
  const mask = new Float32Array(width * height)
  for (let y = 0; y < height; y++) for (let x = 0; x < split; x++) mask[y * width + x] = 1
  return mask
}

const row = (mask, width, y = 0) => Array.from(mask.subarray(y * width, (y + 1) * width))
const bytesOf = (mask) => Array.from(maskToBytes(mask))

test("byte and float helpers round-trip every alpha value", () => {
  const bytes = Uint8Array.from({ length: 256 }, (_, index) => index)
  assert.deepEqual(maskToBytes(maskFromBytes(bytes)), bytes)
  assert.equal(maskFromBytes(null).length, 0)
  assert.deepEqual(Array.from(maskToBytes(Float32Array.of(-1, 0, 2, 0.5))), [0, 0, 255, 128])
})

test("distanceToSeeds is the exact euclidean distance and flags empty seed sets", () => {
  const seeds = new Uint8Array(25)
  seeds[12] = 1
  const distance = distanceToSeeds(seeds, 5, 5)
  assert.equal(distance[12], 0)
  assert.equal(distance[13], 1)
  assert.ok(Math.abs(distance[0] - Math.sqrt(8)) < 1e-6)
  assert.ok(distanceToSeeds(new Uint8Array(9), 3, 3).every((value) => value >= 1e9))
})

test("expandMask grows a hard edge by whole pixels and keeps the original", () => {
  const mask = halves(8, 1, 3)
  assert.deepEqual(row(expandMask(mask, 8, 1, 2), 8), [1, 1, 1, 1, 1, 0, 0, 0])
  assert.deepEqual(row(expandMask(mask, 8, 1, 0), 8), row(mask, 8))
})

test("expandMask softens fractional radii and is disc shaped", () => {
  const mask = new Float32Array(81)
  mask[40] = 1
  const out = expandMask(mask, 9, 9, 2)
  assert.equal(out[40], 1)
  assert.equal(out[40 + 2], 1)
  assert.ok(out[40 + 2 + 9 * 2] < 0.2)
  assert.equal(out[40 + 3 + 9 * 3], 0)
  const fractional = expandMask(mask, 9, 9, 0.5)
  assert.ok(Math.abs(fractional[41] - 0.5) < 1e-6)
  assert.ok(Math.abs(fractional[41 + 9] - (1.5 - Math.SQRT2)) < 1e-6)
})

test("contractMask shrinks a hard edge and clears a mask thinner than the radius", () => {
  const mask = halves(8, 1, 5)
  assert.deepEqual(row(contractMask(mask, 8, 1, 2), 8), [1, 1, 1, 0, 0, 0, 0, 0])
  assert.deepEqual(row(contractMask(halves(8, 1, 1), 8, 1, 2), 8), new Array(8).fill(0))
})

test("contractMask leaves a full mask untouched because the canvas edge is not a seed", () => {
  const full = new Float32Array(16).fill(1)
  assert.deepEqual(Array.from(contractMask(full, 4, 4, 3)), Array.from(full))
})

test("borderMask builds a 2r band matching the Photoshop reference ramp", () => {
  const out = borderMask(halves(16, 1, 8), 16, 1, 4)
  const ramp = [0.25, 0.5, 0.75, 1, 1, 0.75, 0.5, 0.25]
  ramp.forEach((value, index) => assert.ok(Math.abs(out[4 + index] - value) < 1e-6))
  assert.equal(out[3], 0)
  assert.equal(out[12], 0)
})

test("borderMask returns empty coverage for radius zero and uniform masks", () => {
  assert.ok(borderMask(halves(4, 4, 2), 4, 4, 0).every((value) => value === 0))
  assert.ok(borderMask(new Float32Array(16), 4, 4, 3).every((value) => value === 0))
  assert.ok(borderMask(new Float32Array(16).fill(1), 4, 4, 3).every((value) => value === 0))
})

test("smoothMask removes specks, fills pinholes and rounds corners", () => {
  const speck = new Float32Array(81)
  speck[40] = 1
  assert.ok(smoothMask(speck, 9, 9, 1).every((value) => value === 0))
  const hole = new Float32Array(81).fill(1)
  hole[40] = 0
  assert.ok(smoothMask(hole, 9, 9, 1).every((value) => value === 1))
  const result = smoothMask(halves(8, 8, 4), 8, 8, 2)
  assert.deepEqual(row(result, 8, 4), [1, 1, 1, 1, 0, 0, 0, 0])
  assert.ok(result.every((value) => value === 0 || value === 1))
})

test("smoothMask replicates the canvas edge and clamps its radius input", () => {
  const full = new Float32Array(25).fill(1)
  assert.deepEqual(Array.from(smoothMask(full, 5, 5, 3)), Array.from(full))
  assert.deepEqual(Array.from(smoothMask(full, 5, 5, 0.4)), Array.from(full))
  assert.equal(smoothMask(full, 5, 5, Infinity).length, 25)
  assert.equal(smoothMask(full, 5, 5, -4)[12], 1)
})

test("featherMask spreads a hard edge symmetrically with a Gaussian of sigma = radius", () => {
  const full = featherMask(halves(41, 21, 20), 41, 21, 2)
  const out = full.subarray(10 * 41, 11 * 41)
  assert.ok(Math.abs(out[19] + out[20] - 1) < 1e-5)
  assert.ok(out[10] > 0.999 && out[30] < 0.001)
  for (let offset = 0; offset < 6; offset++) assert.ok(out[19 - offset] >= out[20 + offset] - 1e-6)
  assert.ok(out[17] > out[18] && out[18] > out[19])
})

test("featherMask matches a direct truncated Gaussian and treats the canvas edge as zero", () => {
  const mask = new Float32Array(5 * 9)
  mask[4 * 5 + 2] = 1
  const out = featherMask(mask, 5, 9, 1).subarray(4 * 5, 5 * 5)
  const weights = [-3, -2, -1, 0, 1, 2, 3].map((offset) => Math.exp(-(offset * offset) / 2))
  const total = weights.reduce((sum, weight) => sum + weight, 0)
  for (let x = 0; x < 5; x++) {
    const offset = x - 2
    const expected = weights[offset + 3] / total * (weights[3] / total)
    assert.ok(Math.abs(out[x] - expected) < 1e-6)
  }
  const edge = featherMask(new Float32Array(9 * 21).fill(1), 9, 21, 2).subarray(10 * 9, 11 * 9)
  assert.ok(edge[0] < 0.7 && edge[4] > 0.9)
})

test("featherReach is the kernel truncation distance and zero for tiny radii", () => {
  assert.equal(featherReach(2), 6)
  assert.equal(featherReach(0.05), 0)
  assert.equal(featherReach(0), 0)
  assert.equal(featherReach(-3), 0)
  assert.equal(featherReach(NaN), 0)
  assert.equal(featherReach(Infinity), 750)
  const mask = halves(41, 3, 20)
  assert.deepEqual(Array.from(featherMask(mask, 41, 3, 0.05)), Array.from(mask))
})

test("operations validate dimensions and radii without throwing", () => {
  const mask = new Float32Array(6)
  for (const operation of [expandMask, contractMask, borderMask, smoothMask, featherMask]) {
    assert.equal(operation(mask, 4, 4, 1).length, 0)
    assert.equal(operation(mask, 0, 0, 1).length, 0)
    assert.equal(operation(mask, 2.5, 2, 1).length, 0)
    assert.equal(operation([0, 1], 2, 1, 1).length, 0)
    assert.equal(operation(null, 2, 3, 1).length, 0)
  }
  for (const operation of [expandMask, contractMask, borderMask]) {
    assert.equal(operation(mask, 2, 3, -1).length, 0)
    assert.equal(operation(mask, 2, 3, NaN).length, 0)
    assert.equal(operation(mask, 2, 3, Infinity).length, 0)
  }
})
