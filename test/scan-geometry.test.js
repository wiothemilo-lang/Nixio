import assert from "node:assert/strict"
import test from "node:test"
import native from "../desktop/native-worker.cjs"
import { nativeWorker } from "../scripts/native-worker.mjs"
import { fullQuad, rectifyScan, scanGeometry, validScanQuad } from "../src/scan-geometry.js"
import { processImagePixels } from "../src/image-processing.js"
import { scanCanTransform } from "../src/controllers/scan-geometry.js"

const pixels = (...values) => new Uint8ClampedArray(values.flatMap(value => [value, value, value, 255]))
const red = rgba => [...rgba].filter((_, i) => i % 4 === 0)

test("rotating right and cropping preserve exact pixel order at the original scale", () => {
  const input = pixels(10, 20, 30, 40, 50, 60)
  const rotated = scanGeometry(fullQuad(), 3, 2, 1)
  assert.deepEqual([rotated.outputWidth, rotated.outputHeight], [2, 3])
  assert.deepEqual(red(rectifyScan(input, rotated)), [40, 10, 50, 20, 60, 30])
  const crop = scanGeometry([[1 / 3, 0], [1, 0], [1, 1], [1 / 3, 1]], 3, 2)
  assert.deepEqual(red(rectifyScan(input, crop)), [20, 30, 50, 60])
})

test("straightening shrinks the sampled region to stay inside the page and rejects crossed corners", () => {
  const { outline, quad, outputWidth, outputHeight } = scanGeometry(fullQuad(), 1000, 600, 1, 12)
  assert.ok(validScanQuad(outline))
  assert.ok(validScanQuad(quad))
  assert.ok(outputWidth < 600 && outputHeight < 1000)
  assert.notEqual(outline[0][0], 0)
  assert.throws(() => scanGeometry([[0, 0], [1, 1], [1, 0], [0, 1]], 100, 100), /Invalid scan/)
  assert.throws(() => rectifyScan(pixels(1), { width: 1, height: 1, outputWidth: 6000, outputHeight: 6000, quad: fullQuad() }), /Invalid/)
  // A quarter-turn count is one of four exact rotations; anything else must fail instead of
  // swapping the output axes without turning the sample quad.
  for (const turns of [1.5, -1, 4, NaN]) assert.throws(() => scanGeometry(fullQuad(), 100, 100, turns), /Invalid scan/)
  assert.equal(scanGeometry(fullQuad(), 100, 60, 3).outputWidth, 60)
})

test("perspective sampling keeps uniform colours and does not mix colours from transparent pixels", () => {
  const shape = [[.1, .05], [.95, .2], [.85, .95], [.12, .9]]
  const result = rectifyScan(pixels(...Array(24).fill(90)), scanGeometry(shape, 6, 4))
  assert.ok(result.length)
  assert.ok(red(result).every(value => value === 90))
  const alpha = rectifyScan(Uint8Array.of(255, 0, 0, 255, 0, 0, 255, 0), {
    width: 2, height: 1, outputWidth: 1, outputHeight: 1, quad: fullQuad(),
  })
  assert.deepEqual([...alpha], [255, 0, 0, 128])
})

test("native and web scan transforms agree and the renderer accepts a changed output size", async t => {
  const { available, executable } = nativeWorker()
  if (!available) return t.skip("Native worker unavailable")
  const worker = new native.NativeWorker(executable)
  t.after(() => worker.close())
  const bytes = Uint8Array.from({ length: 13 * 9 * 4 }, (_, i) => i * 187 % 256)
  const options = scanGeometry([[.1, .05], [.95, .2], [.85, .95], [.12, .9]], 13, 9, 1, 4)
  const answer = await processImagePixels("scan_geometry", options, bytes, {
    native: async (...args) => worker.call(...args),
    worker: async () => assert.fail("Native returned a valid resized image"),
    preferences: {},
  })
  assert.deepEqual(answer, rectifyScan(bytes, options))
  await assert.rejects(worker.call("scan_geometry", { ...options, outputWidth: -1 }, bytes), /Invalid/)
})

test("geometry does not move existing spatial work or editable comic panels", () => {
  assert.ok(scanCanTransform({ boxes: [], retouchStrokes: [] }))
  for (const metadata of [
    { boxes: [{}] }, { retouchStrokes: [{}] }, { comicLayout: {} }, { translationJob: {} },
  ]) assert.equal(scanCanTransform(metadata), false)
})
