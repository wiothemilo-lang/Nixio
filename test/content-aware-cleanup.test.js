import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { gunzipSync } from "node:zlib"
import { cleanLetteringPixels } from "../src/content-aware-cleanup.js"

test("local lettering cleanup removes enclosed text and its fringe while protecting ink crossing the box", () => {
  const width = 56, height = 46
  const inner = { left: 6, top: 5, right: 50, bottom: 41 }
  const rgba = new Uint8ClampedArray(width * height * 4)
  const pixel = (x, y, value) => rgba.set([value, value, value, 255], (y * width + x) * 4)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) pixel(x, y, 200 + ((x + y) % 7) * 3)
  for (let x = 0; x < width; x++) pixel(x, 12, 19)
  for (let y = 22; y < 30; y++) {
    pixel(24, y, 190)
    pixel(25, y, 38)
    pixel(26, y, 38)
  }
  const before = rgba.slice()
  const patch = cleanLetteringPixels(rgba, width, height, inner)
  const pos = (x, y) => ((y - inner.top) * (inner.right - inner.left) + x - inner.left) * 4
  assert.equal(patch[pos(25, 25) + 3], 255)
  assert.ok(patch[pos(25, 25)] > 195)
  assert.equal(patch[pos(24, 25) + 3], 255, "the antialiased fringe is also cleaned")
  assert.equal(patch[pos(25, 12) + 3], 0, "artwork crossing the edge stays untouched")
  assert.equal(patch[pos(10, 35) + 3], 0)
  assert.deepEqual(rgba, before)
})

test("clean pages are a no-op and unsupported image sizes can fall back to paper cleanup", () => {
  assert.equal(cleanLetteringPixels(new Uint8ClampedArray(20 * 20 * 4).fill(255), 20, 20, { left: 5, top: 5, right: 15, bottom: 15 }).length, 0)
  assert.equal(cleanLetteringPixels(new Uint8ClampedArray(800 * 800 * 4), 800, 800, { left: 5, top: 5, right: 15, bottom: 15 }), null)
})

test("local automatic cleanup defers on strongly textured jacket and colored glass artwork", async () => {
  const fixtures = new URL("./fixtures/comic/", import.meta.url)
  const { pairs: [pair] } = JSON.parse(await readFile(new URL("manifest.json", fixtures), "utf8"))
  const scan = gunzipSync(await readFile(new URL(pair.letteredPixels, fixtures)))
  for (const { id, rect } of pair.cases.filter(item => item.conservative)) {
    const { left, top, right, bottom } = rect
    const margin = Math.max(16, Math.min(48, Math.ceil(Math.min(right - left, bottom - top) * .35)))
    const x0 = left - margin, y0 = top - margin
    const width = right - left + margin * 2, height = bottom - top + margin * 2
    const rgba = new Uint8ClampedArray(width * height * 4)
    for (let y = 0; y < height; y++) {
      const offset = ((y0 + y) * pair.width + x0) * 4
      rgba.set(scan.subarray(offset, offset + width * 4), y * width * 4)
    }
    const patch = cleanLetteringPixels(rgba, width, height, { left: margin, top: margin, right: right - x0, bottom: bottom - y0 })
    assert.equal(patch?.byteLength, 0, id)
  }
})
