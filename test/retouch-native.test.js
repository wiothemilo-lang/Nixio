import assert from "node:assert/strict"
import test from "node:test"

test("a reopened or AI-applied inpaint stroke still gets its native patch, and a failure is not retried", async (t) => {
  const original = { desktop: globalThis.khungThoaiDesktop, document: globalThis.document, ImageData: globalThis.ImageData }
  t.after(() => {
    globalThis.khungThoaiDesktop = original.desktop
    globalThis.document = original.document
    globalThis.ImageData = original.ImageData
  })
  let nativeCalls = 0
  let fail = false
  let nativeDraws = 0
  globalThis.khungThoaiDesktop = {
    native(_operation, { width, height }) {
      nativeCalls++
      return fail ? Promise.reject(new Error("worker refused")) : Promise.resolve({ data: new Uint8Array(width * height * 4).fill(90) })
    },
  }
  globalThis.ImageData = class {
    constructor(data) { this.data = data }
  }
  globalThis.document = {
    createElement() {
      const canvas = { width: 0, height: 0, getContext: () => context }
      const context = {
        save() {}, restore() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, clearRect() {}, fillRect() {},
        drawImage(image) { if (image.nativePatch) nativeDraws++ },
        getImageData(_x, _y, width, height) { return { data: new Uint8ClampedArray(width * height * 4).fill(255) } },
        putImageData() { canvas.nativePatch = true },
      }
      return canvas
    },
  }
  const { nativePageLayers } = await import("../src/canvas.js")
  const { ensureNativeRetouch } = await import("../src/retouch.js")
  // No brush gesture ever ran for this stroke: it came back from a saved project.
  const reopened = { image: { naturalWidth: 100, naturalHeight: 120 }, boxes: [], retouchStrokes: [
    { mode: "inpaint", size: .05, points: [{ x: .3, y: .3 }, { x: .35, y: .35 }] },
  ] }
  assert.equal((await nativePageLayers(reopened)).options.patches.length, 1)
  assert.equal(nativeCalls, 1)
  assert.equal(nativeDraws, 1, "the export draws the native patch instead of the JS fallback")
  assert.equal(ensureNativeRetouch(reopened), null, "a patched stroke needs no further work")

  fail = true
  const broken = { image: { naturalWidth: 100, naturalHeight: 120 }, boxes: [], retouchStrokes: [
    { mode: "inpaint", size: .05, points: [{ x: .6, y: .6 }] },
  ] }
  assert.equal(await ensureNativeRetouch(broken), false)
  assert.equal(ensureNativeRetouch(broken), null, "a failed stroke is not resent on every repaint")
  assert.equal(nativeCalls, 2)
})

test("drawPage hands back a pending repaint while a missing native patch is being built", async (t) => {
  const original = { desktop: globalThis.khungThoaiDesktop, document: globalThis.document, ImageData: globalThis.ImageData }
  t.after(() => {
    globalThis.khungThoaiDesktop = original.desktop
    globalThis.document = original.document
    globalThis.ImageData = original.ImageData
  })
  let nativeCalls = 0
  globalThis.khungThoaiDesktop = {
    native(_operation, { width, height }) {
      nativeCalls++
      return Promise.resolve({ data: new Uint8Array(width * height * 4) })
    },
  }
  globalThis.ImageData = class {
    constructor(data) { this.data = data }
  }
  const context = new Proxy({}, { get: (target, key) => target[key] ?? (key === "getImageData"
    ? (_x, _y, width, height) => ({ data: new Uint8ClampedArray(width * height * 4).fill(255) })
    : key === "measureText" ? () => ({ width: 0 }) : () => {}) })
  globalThis.document = { createElement: () => ({ width: 0, height: 0, getContext: () => context }) }
  const { drawPage } = await import("../src/canvas.js")
  const page = { image: { naturalWidth: 80, naturalHeight: 60 }, boxes: [], retouchStrokes: [
    { mode: "clone", seamless: true, size: .05, offsetX: .1, offsetY: 0, points: [{ x: .5, y: .5 }] },
  ] }
  const pending = drawPage({ width: 80, height: 60, getContext: () => context }, page)
  assert.ok(pending, "the caller is told to repaint once the patch lands")
  await pending
  assert.equal(nativeCalls, 1)
  assert.equal(drawPage({ width: 80, height: 60, getContext: () => context }, page), null)
})
