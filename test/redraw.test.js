import assert from "node:assert/strict"
import test from "node:test"
import { completeRedraw, redrawLayout, releaseRedraw } from "../src/redraw.js"
import { EditHistory } from "../src/history.js"

function installCanvasMocks(redrawTexture, { native, paperSpeckles = false, drawImage = () => {} } = {}) {
  const originalDocument = globalThis.document
  const originalImageData = globalThis.ImageData
  const originalDesktop = globalThis.khungThoaiDesktop

  globalThis.ImageData = class {
    constructor(data, width, height) {
      this.data = data
      this.width = width
      this.height = height
    }
  }
  globalThis.document = {
    createElement(tag) {
      assert.equal(tag, "canvas")
      return {
        width: 0,
        height: 0,
        getContext() {
          return {
            drawImage,
            getImageData: (_x, _y, w, h) => {
              const data = new Uint8ClampedArray(w * h * 4)
              for (let index = 0; index < data.length; index += 4) {
                data[index] = data[index + 1] = data[index + 2] = 240
                data[index + 3] = 255
              }
              if (paperSpeckles) {
                const center = Math.floor(w / 2)
                for (let y = center - 8; y <= center + 8; y++) {
                  for (let x = center - 8; x <= center + 8; x++) {
                    const offset = (y * w + x) * 4
                    data[offset] = data[offset + 1] = data[offset + 2] = 40
                  }
                }
              }
              return { data }
            },
            createImageData: (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
            putImageData() {},
          }
        },
      }
    },
  }
  globalThis.khungThoaiDesktop = { redrawTexture, native }

  return () => {
    globalThis.document = originalDocument
    globalThis.ImageData = originalImageData
    globalThis.khungThoaiDesktop = originalDesktop
  }
}

test("redrawLayout cancels superseded preview layouts so rapid drags do not exhaust the native worker queue", async (t) => {
  let inFlight = 0
  let maxInFlight = 0
  let calls = 0
  const restore = installCanvasMocks(async ({ inner }) => {
    calls++
    inFlight++
    maxInFlight = Math.max(maxInFlight, inFlight)
    await new Promise((resolve) => setTimeout(resolve, 10))
    inFlight--
    const size = (inner.right - inner.left) * (inner.bottom - inner.top) * 4
    return new Uint8Array(size).fill(255)
  })
  t.after(restore)

  const image = { naturalWidth: 200, naturalHeight: 200 }
  let finalLayout
  for (let step = 0; step < 12; step++) {
    const page = {
      image,
      boxes: [{ x: 0.1 + step * 0.02, y: 0.1, w: 0.2, h: 0.2, cleanup: true }],
    }
    finalLayout = redrawLayout(page)
  }

  await finalLayout.pending
  assert.equal(maxInFlight, 1)
  assert.ok(calls <= 2, `expected superseded drags to be skipped, got ${calls} IPC calls`)
  assert.equal(finalLayout.patches.length, 1)
})

test("redrawLayout preserves non-cancellable export layouts when preview updates concurrently", async (t) => {
  const restore = installCanvasMocks(async ({ inner }) => {
    await new Promise((resolve) => setTimeout(resolve, 10))
    const size = (inner.right - inner.left) * (inner.bottom - inner.top) * 4
    return new Uint8Array(size).fill(255)
  })
  t.after(restore)

  const image = { naturalWidth: 200, naturalHeight: 200 }
  const exportPage = { image, boxes: [{ x: 0.1, y: 0.1, w: 0.2, h: 0.2, cleanup: true }] }
  const exportLayout = redrawLayout(exportPage, { cancellable: false })

  const movedPreview = { image, boxes: [{ x: 0.5, y: 0.5, w: 0.2, h: 0.2, cleanup: true }] }
  const previewLayout = redrawLayout(movedPreview)

  await Promise.all([exportLayout.pending, previewLayout.pending])
  assert.equal(exportLayout.patches.length, 1)
  assert.equal(previewLayout.patches.length, 1)
})

test("moving text keeps a separately selected cleanup region and its cached native patch", async (t) => {
  const samples = []
  const restore = installCanvasMocks(async (sample) => {
    samples.push(sample)
    const { inner } = sample
    return new Uint8Array((inner.right - inner.left) * (inner.bottom - inner.top) * 4).fill(255)
  })
  t.after(restore)
  const page = {
    image: { naturalWidth: 200, naturalHeight: 200 },
    boxes: [{
      x: .1, y: .1, w: .2, h: .2, cleanup: true,
      cleanupRect: { x: .3, y: .4, w: .2, h: .2 },
    }],
  }
  const first = redrawLayout(page)
  await first.pending
  assert.equal(first.patches[0].left, 60)
  assert.equal(first.patches[0].top, 80)
  page.boxes[0].x = .6
  page.boxes[0].y = .7
  assert.equal(redrawLayout(page), first)
  assert.equal(samples.length, 1)
})

test("editing one cleanup region reuses the other patches and releasing the image drops them", async (t) => {
  let requests = 0
  t.after(installCanvasMocks(async ({ inner }) => {
    requests++
    return new Uint8Array((inner.right - inner.left) * (inner.bottom - inner.top) * 4).fill(255)
  }))
  const image = { naturalWidth: 800, naturalHeight: 1200 }
  const boxes = Array.from({ length: 6 }, (_, i) => ({ x: .1, y: .05 + i * .12, w: .2, h: .1, cleanup: true }))
  const page = { image, boxes }
  const first = redrawLayout(page)
  await first.pending
  assert.equal(requests, 6)
  boxes[5].x = .5
  const updated = redrawLayout(page)
  assert.equal(updated.patches.length, 5, "unchanged regions remain visible while the new region is rendered")
  await updated.pending
  assert.equal(requests, 7)
  assert.deepEqual(updated.patches.slice(0, 5), first.patches.slice(0, 5))
  assert.notEqual(updated.patches[5], first.patches[5])
  releaseRedraw(image)
  await redrawLayout(page).pending
  assert.equal(requests, 13)
})

test("cleanup mask edits rerasterize only the mask and preserve the unmasked source patch", async (t) => {
  let redraws = 0, masks = 0
  t.after(installCanvasMocks(async ({ inner }) => {
    redraws++
    return patchBytes(inner)
  }, { native: async (operation, _options, data) => {
    assert.equal(operation, "mask")
    masks++
    return { data }
  } }))
  const page = cleanupPage(freshImage(), "auto")
  const unmasked = redrawLayout(page)
  await unmasked.pending
  page.boxes[0].cleanupExpand = 2
  const firstMask = redrawLayout(page)
  await firstMask.pending
  page.boxes[0].cleanupExpand = 4
  const secondMask = redrawLayout(page)
  await secondMask.pending
  assert.equal(redraws, 1)
  assert.equal(masks, 2)
  assert.notEqual(firstMask.patches[0].patch, unmasked.patches[0].patch)
  assert.notEqual(secondMask.patches[0].patch, firstMask.patches[0].patch)
  delete page.boxes[0].cleanupExpand
  const restored = redrawLayout(page)
  await restored.pending
  assert.equal(restored.patches[0].patch, unmasked.patches[0].patch)
  assert.equal(redraws, 1)
})

const cleanupPage = (image, cleanupMode = "content-aware") => ({
  image,
  boxes: [{ x: .1, y: .1, w: .2, h: .2, cleanup: true, cleanupMode }],
})
const freshImage = () => ({ naturalWidth: 200, naturalHeight: 200 })
// Patch payload size follows the sampled inner box, like the real worker contract.
const patchBytes = (inner) =>
  new Uint8Array((inner.right - inner.left) * (inner.bottom - inner.top) * 4).fill(200)

test("content-aware cleanup retries through redrawTexture when the native worker rejects", async (t) => {
  const operations = []
  const restore = installCanvasMocks(async ({ inner }) => {
    const size = (inner.right - inner.left) * (inner.bottom - inner.top) * 4
    return new Uint8Array(size).fill(255)
  }, {
    native: async (operation) => {
      operations.push(operation)
      throw new Error("Native worker crashed.")
    },
  })
  t.after(restore)

  const layout = redrawLayout(cleanupPage(freshImage()))
  await layout.pending
  assert.deepEqual(operations, ["content_aware_cleanup"])
  assert.equal(layout.patches.length, 1)
})

test("content-aware cleanup falls back on null or malformed native responses", async (t) => {
  const responses = [
    () => null,
    () => ({}),
    () => ({ result: { filled: 3 }, data: null }),
    () => ({ result: { filled: 3 }, data: new Uint8Array(4) }),
    (inner) => ({
      result: { filled: 3 },
      data: new Uint8Array((inner.right - inner.left) * (inner.bottom - inner.top) * 4 + 4),
    }),
  ]
  for (const [index, respond] of responses.entries()) {
    const restore = installCanvasMocks(async ({ inner }) => patchBytes(inner), {
      native: async (_operation, options) => respond(options.inner),
    })
    const layout = redrawLayout(cleanupPage(freshImage()))
    await layout.pending
    restore()
    assert.equal(layout.patches.length, 1, `response ${index} should fall back to redrawTexture`)
  }
})

test("content-aware cleanup keeps a valid native patch without fallback", async (t) => {
  let redrawCalls = 0
  const restore = installCanvasMocks(async ({ inner }) => { redrawCalls++; return patchBytes(inner) }, {
    native: async (_operation, options) => ({ result: { filled: 12 }, data: patchBytes(options.inner) }),
  })
  t.after(restore)

  const layout = redrawLayout(cleanupPage(freshImage()))
  await layout.pending
  assert.equal(layout.patches.length, 1)
  assert.equal(redrawCalls, 0)
})

test("content-aware filled:0 stays an intentional no-op without touching fallbacks", async (t) => {
  let redrawCalls = 0
  const restore = installCanvasMocks(async ({ inner }) => { redrawCalls++; return patchBytes(inner) }, {
    native: async () => ({ result: { filled: 0 }, data: new Uint8Array(0) }),
  })
  t.after(restore)

  const page = cleanupPage(freshImage())
  const layout = redrawLayout(page)
  await layout.pending
  assert.equal(layout.patches.length, 0)
  // A preview may have nothing to paint. An automated stage must flag that region for review.
  await assert.rejects(completeRedraw(page), /incompleteCleanup/)
  assert.equal(redrawCalls, 0)
})

test("redrawTexture null, undefined, rejection and bad bytes all reach the canvas paper fallback", async (t) => {
  const replies = [null, undefined, new Uint8Array(4), Promise.reject(new Error("worker timeout"))]
  for (const [index, reply] of replies.entries()) {
    const restore = installCanvasMocks(async () => reply, { paperSpeckles: true })
    const layout = redrawLayout(cleanupPage(freshImage(), "auto"))
    await layout.pending
    restore()
    assert.equal(layout.patches.length, 1, `reply ${index} should produce a canvas fallback patch`)
  }
})

test("preview and export layouts share the same canvas fallback when workers are unavailable", async (t) => {
  const restore = installCanvasMocks(undefined, { paperSpeckles: true })
  t.after(restore)

  const preview = redrawLayout(cleanupPage(freshImage(), "auto"))
  const exported = redrawLayout(cleanupPage(freshImage(), "auto"), { cancellable: false })
  await Promise.all([preview.pending, exported.pending])
  assert.equal(preview.patches.length, 1)
  assert.equal(exported.patches.length, 1)
})

test("queued redraws retain their source image when the page image changes and undo reuses the original cache", async (t) => {
  const sampledImages = []
  let calls = 0
  const restore = installCanvasMocks(async ({ inner }) => {
    calls++
    return patchBytes(inner)
  }, { drawImage: (image) => sampledImages.push(image) })
  t.after(restore)

  const image = freshImage()
  const replacement = { naturalWidth: 400, naturalHeight: 400 }
  const page = cleanupPage(image, "auto")
  const editor = { pages: [page] }
  const history = new EditHistory()
  history.record(editor)
  const original = redrawLayout(page)
  page.image = replacement
  const changed = redrawLayout(page)
  await Promise.all([original.pending, changed.pending])

  assert.deepEqual(sampledImages, [image, replacement])
  assert.equal(original.patches[0].left, 20)
  assert.equal(changed.patches[0].left, 40)
  const restored = history.undo(editor)
  assert.equal(restored.pages[0].image, image)
  assert.equal(redrawLayout(restored.pages[0]), original)
  const redone = history.redo(restored)
  assert.equal(redrawLayout(redone.pages[0]), changed)
  assert.equal(calls, 2, "undo and redo must reuse the patch for the matching image")
})

for (const key of [null, "cleanupRect", "originalBox"]) {
  test(`queued redraws copy ${key ?? "box"} geometry before mutation and undo`, async (t) => {
    const restore = installCanvasMocks(async ({ inner }) => patchBytes(inner))
    t.after(restore)
    const box = { x: .125, y: .25, w: .25, h: .125, cleanup: true }
    if (key) box[key] = { x: box.x, y: box.y, w: box.w, h: box.h }
    const rectangle = key ? box[key] : box
    const page = { image: freshImage(), boxes: [box] }
    const editor = { pages: [page] }
    const history = new EditHistory()
    history.record(editor)
    const layout = redrawLayout(page)
    Object.assign(rectangle, { x: .5, y: .5, w: .125, h: .25 })
    await layout.pending

    const [{ left, top, patch }] = layout.patches
    assert.deepEqual([left, top, patch.width, patch.height], [25, 50, 50, 25])
    const restored = history.undo(editor)
    assert.equal(redrawLayout(restored.pages[0]), layout, "undo must not reuse a patch computed with the mutated geometry")
  })
}

test("required redraws reject missing regions and retry failed layouts after eviction", async t => {
  let fail = true
  const render = async ({ inner }) => new Uint8Array((inner.right - inner.left) * (inner.bottom - inner.top) * 4)
  t.after(installCanvasMocks(render, { drawImage() {
    if (fail) throw Error("temporary")
  } }))
  const image = { naturalWidth: 1000, naturalHeight: 1000 }
  const box = { x: .05, y: .05, w: .9, h: .9, cleanup: true }
  await assert.rejects(completeRedraw({ image, boxes: [box] }), /incompleteCleanup/)
  const page = { image, boxes: [{ ...box, w: .1, h: .1 }] }
  await assert.rejects(completeRedraw(page), /temporary/)
  fail = false
  const result = completeRedraw(page)
  releaseRedraw(image)
  assert.equal((await result).length, 1)
})
