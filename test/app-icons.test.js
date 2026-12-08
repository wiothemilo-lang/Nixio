import test from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"

const read = (file) => readFile(new URL("../" + file, import.meta.url))
const pngMagic = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

test("web icon references resolve relative to the app base path", async () => {
  const html = await readFile(new URL("../index.html", import.meta.url), "utf8")
  const references = [...html.matchAll(/(?:href|src)="([^\"]*nixio-icon\.png)"/g)].map((match) => match[1])
  assert.ok(references.length >= 4)
  assert.ok(references.every((reference) => reference === "./assets/nixio-icon.png"))
})

test("Linux and web icons are square PNGs at their published sizes", async () => {
  for (const [file, size] of [["desktop/assets/icon.png", 512], ["public/assets/nixio-icon.png", 256]]) {
    const image = await read(file)
    assert.deepEqual(image.subarray(0, 8), pngMagic)
    assert.equal(image.readUInt32BE(16), size)
    assert.equal(image.readUInt32BE(20), size)
  }
})

test("Windows ICO carries all supported sizes with valid PNG payloads", async () => {
  const ico = await read("desktop/assets/icon.ico")
  assert.equal(ico.readUInt16LE(0), 0)
  assert.equal(ico.readUInt16LE(2), 1)
  const sizes = [16, 32, 48, 64, 128, 256]
  assert.equal(ico.readUInt16LE(4), sizes.length)
  for (const [index, size] of sizes.entries()) {
    const entry = 6 + index * 16
    assert.equal(ico[entry] || 256, size)
    assert.equal(ico[entry + 1] || 256, size)
    const offset = ico.readUInt32LE(entry + 12)
    const length = ico.readUInt32LE(entry + 8)
    assert.ok(offset + length <= ico.length)
    assert.deepEqual(ico.subarray(offset, offset + 8), pngMagic)
    assert.equal(ico.readUInt32BE(offset + 16), size)
  }
})

test("macOS ICNS includes the full resolution image and correctly sized chunks", async () => {
  const icon = await read("desktop/assets/icon.icns")
  assert.equal(icon.toString("ascii", 0, 4), "icns")
  assert.equal(icon.readUInt32BE(4), icon.length)
  const expected = new Map([["icp4", 16], ["icp5", 32], ["icp6", 64], ["ic07", 128], ["ic08", 256], ["ic09", 512], ["ic10", 1024]])
  let offset = 8
  while (offset < icon.length) {
    const type = icon.toString("ascii", offset, offset + 4)
    const size = icon.readUInt32BE(offset + 4)
    assert.ok(size > 8 && offset + size <= icon.length)
    assert.deepEqual(icon.subarray(offset + 8, offset + 16), pngMagic)
    assert.equal(icon.readUInt32BE(offset + 24), expected.get(type))
    expected.delete(type)
    offset += size
  }
  assert.equal(expected.size, 0)
  assert.equal(offset, icon.length)
})
