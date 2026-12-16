import { cleanupRectangle, hasCleanupMask, maskCleanup, nativeMaskCleanup } from "./cleanup.js"
import { cleanLetteringPixels, localCleanupPixelLimit } from "./content-aware-cleanup.js"
import { runImageWorker } from "./image-worker-client.js"
const luma = (pixels, index) => (pixels[index] * 54 + pixels[index + 1] * 183 + pixels[index + 2] * 19) / 256

function estimatePaper(pixels, width, height, inner) {
  let sampled = 0
  let bright = 0
  let red = 0, green = 0, blue = 0
  const rows = new Uint32Array(height)
  const columns = new Uint32Array(width)
  const darkRows = new Uint32Array(height)
  const darkColumns = new Uint32Array(width)
  const darkSamples = []
  const stride = Math.max(1, Math.floor(Math.sqrt(width * height / 1200)))
  const sample = (x, y) => {
    const index = (y * width + x) * 4
    if (pixels[index + 3] < 240) return
    sampled++
    rows[y]++
    columns[x]++
    if (luma(pixels, index) < 160) {
      darkRows[y]++
      darkColumns[x]++
      darkSamples.push([x, y])
      return
    }
    bright++
    red += pixels[index]
    green += pixels[index + 1]
    blue += pixels[index + 2]
  }
  for (let y = 0; y < height; y += stride) {
    if (y >= inner.top && y < inner.bottom) {
      for (let x = 0; x < inner.left; x += stride) sample(x, y)
      for (let x = inner.right; x < width; x += stride) sample(x, y)
    } else {
      for (let x = 0; x < width; x += stride) sample(x, y)
    }
  }
  if (sampled < 8 || bright / sampled < .8) return null
  // Straight panel borders can cross the sample area. Scattered dark pixels suggest texture.
  const scattered = darkSamples.filter(([x, y]) =>
    (rows[y] < 5 || darkRows[y] / rows[y] < .65) &&
    (columns[x] < 5 || darkColumns[x] / columns[x] < .65)).length
  if (scattered / sampled > .05) return null
  return [red / bright, green / bright, blue / bright]
}

function cleanupPatch(image, rect, mode = "auto") {
  const { naturalWidth, naturalHeight } = image
  const left = Math.max(0, Math.floor(rect.x * naturalWidth))
  const top = Math.max(0, Math.floor(rect.y * naturalHeight))
  const right = Math.min(naturalWidth, Math.ceil((rect.x + rect.w) * naturalWidth))
  const bottom = Math.min(naturalHeight, Math.ceil((rect.y + rect.h) * naturalHeight))
  const width = right - left
  const height = bottom - top
  if (width < 2 || height < 2 || width * height > Math.min(1_250_000, naturalWidth * naturalHeight * .32)) return null

  const margin = mode === "content-aware"
    ? Math.max(16, Math.min(48, Math.ceil(Math.min(width, height) * .35)))
    : Math.max(3, Math.min(24, Math.ceil(Math.min(width, height) * .18)))
  const sampleX = Math.max(0, left - margin)
  const sampleY = Math.max(0, top - margin)
  const sampleWidth = Math.min(naturalWidth, right + margin) - sampleX
  const sampleHeight = Math.min(naturalHeight, bottom + margin) - sampleY
  const source = document.createElement("canvas")
  source.width = sampleWidth
  source.height = sampleHeight
  const context = source.getContext("2d", { willReadFrequently: true })
  context.drawImage(image, -sampleX, -sampleY)
  const { data } = context.getImageData(0, 0, sampleWidth, sampleHeight)
  source.width = source.height = 0
  const inner = { left: left - sampleX, top: top - sampleY, right: right - sampleX, bottom: bottom - sampleY }
  const useCanvas = () => {
    const result = cleanupPaper(data, sampleWidth, sampleHeight, inner)
    return result ? createPatch(result, left, top) : null
  }
  const localFallback = () => {
    if (mode !== "content-aware" || sampleWidth * sampleHeight > localCleanupPixelLimit) return useCanvas()
    const paintLocal = (bytes) => {
      if (!bytes) return useCanvas()
      return bytes.byteLength ? createPatch(new ImageData(bytes, width, height), left, top) : null
    }
    const compute = () => paintLocal(cleanLetteringPixels(data, sampleWidth, sampleHeight, inner))
    if (typeof Worker === "undefined") return compute()
    return runImageWorker("content_aware_cleanup", { width: sampleWidth, height: sampleHeight, inner }, data)
      .then(reply => {
        const length = reply?.data?.byteLength
        if (!reply?.ok || (length !== 0 && length !== width * height * 4)) return useCanvas()
        return paintLocal(new Uint8ClampedArray(reply.data))
      })
  }
  const redrawFallback = () => {
    const redraw = globalThis.khungThoaiDesktop?.redrawTexture
    if (!redraw || sampleWidth * sampleHeight > 1_600_000) return localFallback()
    return redraw({ width: sampleWidth, height: sampleHeight, inner, pixels: data })
      .then((bytes) => {
        // A missing or malformed reply means the worker is unavailable or failed;
        // either way the local canvas estimate is the last resort.
        if (!ArrayBuffer.isView(bytes) || bytes.BYTES_PER_ELEMENT !== 1 || bytes.byteLength !== width * height * 4) return localFallback()
        return createPatch(new ImageData(new Uint8ClampedArray(bytes), width, height), left, top)
      })
      .catch(() => localFallback())
  }
  if (mode === "content-aware" && globalThis.khungThoaiDesktop?.native && sampleWidth * sampleHeight <= 1_600_000) {
    return globalThis.khungThoaiDesktop
      .native(
        "content_aware_cleanup",
        { width: sampleWidth, height: sampleHeight, inner },
        new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
      )
      .then((response) => {
        const bytes = response?.data
        // filled === 0 is the worker's intentional "nothing to remove" answer,
        // distinct from a failed or malformed response.
        if (response?.result?.filled === 0) return null
        if (!ArrayBuffer.isView(bytes) || bytes.byteLength !== width * height * 4) return redrawFallback()
        return createPatch(new ImageData(new Uint8ClampedArray(bytes), width, height), left, top)
      })
      .catch(() => redrawFallback())
  }
  return redrawFallback()
}

function cleanupPaper(data, sampleWidth, sampleHeight, inner) {
  const paper = estimatePaper(data, sampleWidth, sampleHeight, inner)
  if (!paper) return null
  const width = inner.right - inner.left
  const height = inner.bottom - inner.top
  const background = luma(paper, 0)
  const result = new ImageData(new Uint8ClampedArray(width * height * 4), width, height)
  let changed = 0
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = ((inner.top + y) * sampleWidth + inner.left + x) * 4
      if (data[offset + 3] < 240 || background - luma(data, offset) < 36) continue
      const out = (y * width + x) * 4
      result.data.set(paper, out)
      result.data[out + 3] = 255
      changed++
    }
  }
  if (!changed || changed > width * height * .48) return null
  return result
}

function createPatch(result, left, top) {
  const patch = document.createElement("canvas")
  patch.width = result.width
  patch.height = result.height
  patch.getContext("2d").putImageData(result, 0, 0)
  return { patch, left, top }
}

const cachedRedraw = new Map()
const emptyLayout = { patches: [], pending: null }
const rawCleanupPixelLimit = 2_500_000
const rawCleanupEntryLimit = 24
let redrawQueue = Promise.resolve()

const patchPixels = (raw) => raw ? raw.patch.width * raw.patch.height : 0

function rememberBase(bases, key, base) {
  let pixels = patchPixels(base)
  if (pixels > rawCleanupPixelLimit) return base
  for (const cached of bases.values()) pixels += patchPixels(cached)
  while (bases.size >= rawCleanupEntryLimit || pixels > rawCleanupPixelLimit) {
    const oldest = bases.keys().next().value
    pixels -= patchPixels(bases.get(oldest))
    bases.delete(oldest)
  }
  bases.set(key, base)
  return base
}

function maskInput(base, mask) {
  if (!base || !hasCleanupMask(mask)) return base
  // Masks are destructive on their canvas. Keep the expensive background reconstruction intact
  // so resizing the feather or painting protection starts from the same source pixels.
  const patch = document.createElement("canvas")
  patch.width = base.patch.width
  patch.height = base.patch.height
  patch.getContext("2d").drawImage(base.patch, 0, 0)
  return { ...base, patch }
}

export function releaseRedraw(image) {
  const layout = cachedRedraw.get(image)
  if (layout?.cancellable && layout.pending) layout.superseded = true
  cachedRedraw.delete(image)
}

export function redrawLayout(page, { cancellable = true } = {}) {
  // Queued work must use the same image and geometry as its cache key.
  const image = page.image
  const boxes = page.boxes.filter((box) => box.cleanup)
  if (!boxes.length) {
    releaseRedraw(image)
    return emptyLayout
  }
  const regions = boxes.map((box) => {
    const { x, y, w, h } = cleanupRectangle(box)
    const mode = box.cleanupMode ?? "auto"
    const baseKey = JSON.stringify([x, y, w, h, mode])
    const key = JSON.stringify([baseKey, box.cleanupStrokes, box.cleanupExpand, box.cleanupFeather])
    return { key, baseKey, mode, rectangle: { x, y, w, h }, box }
  })
  const orderedKeys = regions.map(({ key }) => key)
  const signature = JSON.stringify(orderedKeys)
  const cached = cachedRedraw.get(image)
  if (cached?.signature === signature) {
    if (!cancellable) cached.cancellable = false
    cachedRedraw.delete(image)
    cachedRedraw.set(image, cached)
    return cached
  }
  const completed = new Map()
  const pending = new Map()
  const bases = cached?.bases ?? new Map()
  for (const { key, baseKey, mode, rectangle, box } of regions) {
    if (cached?.completed.has(key)) completed.set(key, cached.completed.get(key))
    else if (!pending.has(key)) pending.set(key, { baseKey, mode, rectangle, mask: {
      cleanupStrokes: structuredClone(box.cleanupStrokes), cleanupExpand: box.cleanupExpand, cleanupFeather: box.cleanupFeather,
    } })
  }
  releaseRedraw(image)
  const orderedPatches = () => orderedKeys.map(key => completed.get(key)).filter(Boolean)
  // Schedule native samples serially and keep the initial canvas paint independent of native I/O.
  const layout = { signature, bases, completed, patches: orderedPatches(), pending: null, cancellable, superseded: false }
  const asynchronous = globalThis.khungThoaiDesktop || (typeof Worker !== "undefined" && [...pending.values()].some(({ mode, mask }) =>
    mode === "content-aware" || mask.cleanupFeather || mask.cleanupStrokes?.some(stroke => stroke.wand)))
  if (pending.size && asynchronous) {
    const task = redrawQueue.then(async () => {
      try {
        for (const [key, { baseKey, mode, rectangle, mask }] of pending) {
          if (layout.superseded && layout.cancellable) return
          const base = bases.has(baseKey) ? bases.get(baseKey) : rememberBase(bases, baseKey, await cleanupPatch(image, rectangle, mode))
          if (layout.superseded && layout.cancellable) return
          completed.set(key, await nativeMaskCleanup(maskInput(base, mask), mask, image))
        }
      } catch (error) {
        // A rejected render is incomplete. The next request must run it again.
        if (cachedRedraw.get(image) === layout) cachedRedraw.delete(image)
        throw error
      } finally {
        layout.patches = orderedPatches()
        layout.pending = null
      }
    })
    layout.pending = task
    redrawQueue = task.catch(() => {})
  } else {
    for (const [key, { baseKey, mode, rectangle, mask }] of pending) {
      const base = bases.has(baseKey) ? bases.get(baseKey) : rememberBase(bases, baseKey, cleanupPatch(image, rectangle, mode))
      completed.set(key, maskCleanup(maskInput(base, mask), mask, image))
    }
    layout.patches = orderedPatches()
  }
  cachedRedraw.set(image, layout)
  if (cachedRedraw.size > 2) releaseRedraw(cachedRedraw.keys().next().value)
  return layout
}

export async function completeRedraw(page) {
  const layout = redrawLayout(page, { cancellable: false })
  await layout.pending
  if (layout.superseded) throw Error("stale")
  if (layout.patches.length !== page.boxes.filter(box => box.cleanup).length) throw Error("incompleteCleanup")
  return layout.patches
}

export function paintRedraw(canvas, patches, offset = { left: 0, top: 0 }) {
  const context = canvas.getContext("2d")
  patches.forEach(({ patch, left, top }) => context.drawImage(patch, left - offset.left, top - offset.top))
}
