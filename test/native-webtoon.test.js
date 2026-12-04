import assert from "node:assert/strict"
import test from "node:test"
import zlib from "node:zlib"
import native from "../desktop/native-worker.cjs"
import { nativeWorker } from "../scripts/native-worker.mjs"
import { computeSourceBandRange, findSmartSliceCuts } from "../src/webtoon.js"

const { available, executable } = nativeWorker()

function engine(t) {
  const worker = new native.NativeWorker(executable)
  t.after(() => worker.close())
  return worker
}

function decodePngRgba(bytes) {
  assert.ok(bytes.byteLength >= 33, "PNG too small")
  assert.deepEqual([...bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10])
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = 8
  let width = 0
  let height = 0
  const idat = []
  let seenEnd = false
  while (offset < bytes.byteLength) {
    const length = view.getUint32(offset, false)
    const type = Buffer.from(bytes.subarray(offset + 4, offset + 8)).toString("ascii")
    const chunk = bytes.subarray(offset + 8, offset + 8 + length)
    offset += 12 + length
    if (type === "IHDR") {
      width = view.getUint32(offset - length - 4, false)
      height = view.getUint32(offset - length, false)
      assert.equal(chunk[8], 8, "expected 8-bit depth")
      assert.equal(chunk[9], 6, "expected RGBA color type")
    } else if (type === "IDAT") {
      idat.push(chunk)
    } else if (type === "IEND") {
      seenEnd = true
    }
  }
  assert.equal(seenEnd, true)
  const raw = zlib.inflateSync(Buffer.concat(idat))
  const stride = width * 4
  assert.equal(raw.length, height * (stride + 1))
  const rgba = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y++) {
    assert.equal(raw[y * (stride + 1)], 0, "expected filter 0")
    rgba.set(raw.subarray(y * (stride + 1) + 1, y * (stride + 1) + 1 + stride), y * stride)
  }
  return { width, height, rgba }
}

function patternedRgba(width, height, seed = 7) {
  const data = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      const o = (y * width + x) * 4
      data[o] = (seed >>> 24) & 255
      data[o + 1] = (seed >>> 16) & 255
      data[o + 2] = (seed >>> 8) & 255
      data[o + 3] = (x + y) % 11 === 0 ? 0 : (x + y) % 7 === 0 ? 128 : 255
    }
  }
  return data
}

test("native webtoon capability is advertised and find_cuts matches JS exactly", { skip: !available }, async (t) => {
  const worker = engine(t)
  const caps = await worker.call("capabilities")
  assert.ok(caps.result.operations.includes("webtoon"))
  assert.equal(caps.result.operationVersions.webtoon, 1)

  // Multi-panel image with clean white gutters.
  const width = 120
  const height = 1200
  const pixels = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y++) {
    const inGutter = (y >= 460 && y < 540) || (y >= 840 && y < 920)
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4
      const v = inGutter ? 255 : ((x + y) % 8 < 4 ? 30 : 220)
      pixels.set([v, v, v, 255], o)
    }
  }
  const options = { width, height, targetHeight: 450, minSliceHeight: 200, searchWindow: 120 }
  const expected = findSmartSliceCuts(pixels, width, height, options)
  const reply = await worker.call("webtoon", { action: "find_cuts", ...options }, pixels)
  assert.deepEqual(reply.result.slices, expected)

  // Short page and probe-space heights must also match identically.
  const shortPixels = new Uint8Array(64 * 400 * 4).fill(240)
  const shortReply = await worker.call("webtoon", { action: "find_cuts", width: 64, height: 400, targetHeight: 1600 }, shortPixels)
  assert.deepEqual(shortReply.result.slices, findSmartSliceCuts(shortPixels, 64, 400, { targetHeight: 1600 }))
})

test("native webtoon encode_png and alpha-preserving stream preserve exact RGBA bytes", { skip: !available }, async (t) => {
  const worker = engine(t)
  const width = 97
  const height = 135
  const source = patternedRgba(width, height)

  const single = await worker.call("webtoon", { action: "encode_png", width, height }, source)
  const decodedSingle = decodePngRgba(single.data)
  assert.equal(decodedSingle.width, width)
  assert.equal(decodedSingle.height, height)
  assert.deepEqual(decodedSingle.rgba, source)

  // Streaming the same image in 3 bands must produce byte-for-byte identical PNG bytes.
  const begin = await worker.call("webtoon", { action: "stream_begin", width, height })
  const sessionId = begin.result.sessionId
  for (const [start, count] of [[0, 40], [40, 55], [95, 40]]) {
    const band = source.subarray(start * width * 4, (start + count) * width * 4)
    await worker.call("webtoon", {
      action: "stream_band",
      sessionId,
      sourceWidth: width,
      sourceHeight: count,
      fullSourceHeight: count,
      sourceRowStart: 0,
      fullDestHeight: count,
      destRowStart: 0,
      destRowCount: count,
    }, band)
  }
  const finished = await worker.call("webtoon", { action: "stream_finish", sessionId })
  assert.deepEqual(finished.data, single.data)
})

test("native webtoon banded upscaling and downscaling match single-shot output without seams", { skip: !available }, async (t) => {
  const worker = engine(t)
  for (const [srcW, srcH, dstW, dstH, bg] of [
    [60, 80, 120, 160, [255, 255, 255]],   // 2x upscale over white
    [120, 160, 60, 80, [240, 245, 250]],   // 2x downscale over tinted bg
    [73, 111, 109, 165, null],             // non-integer upscale preserving alpha
    [131, 179, 53, 71, null],              // non-integer downscale preserving alpha
  ]) {
    const source = patternedRgba(srcW, srcH, srcW + dstH)
    const single = await worker.call("webtoon", {
      action: "encode_png",
      width: srcW,
      height: srcH,
      destWidth: dstW,
      destHeight: dstH,
      ...(bg ? { background: bg } : {}),
    }, source)

    const begin = await worker.call("webtoon", {
      action: "stream_begin",
      width: dstW,
      height: dstH,
      ...(bg ? { background: bg } : {}),
    })
    const sessionId = begin.result.sessionId
    const step = Math.max(1, Math.ceil(dstH / 4))
    for (let dy = 0; dy < dstH; dy += step) {
      const destRowCount = Math.min(step, dstH - dy)
      const { sourceRowStart, sourceHeight } = computeSourceBandRange(dy, destRowCount, srcH, dstH)
      const band = source.subarray(sourceRowStart * srcW * 4, (sourceRowStart + sourceHeight) * srcW * 4)
      await worker.call("webtoon", {
        action: "stream_band",
        sessionId,
        sourceWidth: srcW,
        sourceHeight,
        fullSourceHeight: srcH,
        sourceRowStart,
        fullDestHeight: dstH,
        destRowStart: dy,
        destRowCount,
      }, band)
    }
    const streamed = await worker.call("webtoon", { action: "stream_finish", sessionId })
    assert.deepEqual(
      decodePngRgba(streamed.data).rgba,
      decodePngRgba(single.data).rgba,
      `banded mismatch for ${srcW}x${srcH} -> ${dstW}x${dstH}`,
    )
    assert.deepEqual(streamed.data, single.data)
  }
})

test("native webtoon compositing over background blends alpha cleanly and recovers from errors", { skip: !available }, async (t) => {
  const worker = engine(t)
  // One transparent pixel, one 50% red pixel, one opaque blue pixel.
  const src = Uint8Array.from([
    20, 40, 60, 0,
    255, 0, 0, 128,
    0, 0, 255, 255,
  ])
  const reply = await worker.call("webtoon", {
    action: "encode_png",
    width: 3,
    height: 1,
    background: [255, 255, 255],
  }, src)
  const decoded = decodePngRgba(reply.data)
  assert.deepEqual([...decoded.rgba], [
    255, 255, 255, 255,
    255, 127, 127, 255,
    0, 0, 255, 255,
  ])

  // Reject malformed actions, bounds, incomplete streams, and session cap without desyncing RPC.
  await assert.rejects(worker.call("webtoon", { action: "unknown" }), /Invalid webtoon action/)
  await assert.rejects(worker.call("webtoon", { action: "stream_begin", width: 20000, height: 100 }), /Invalid webtoon output dimensions/)
  await assert.rejects(worker.call("webtoon", { action: "stream_begin", width: 10, height: 10, background: [1, 2] }), /Invalid webtoon background/)
  await assert.rejects(worker.call("webtoon", { action: "stream_finish", sessionId: "missing" }), /Invalid webtoon session/)

  // Incomplete stream must fail finish and clean up its session slot.
  const partial = await worker.call("webtoon", { action: "stream_begin", width: 4, height: 10 })
  await assert.rejects(worker.call("webtoon", { action: "stream_finish", sessionId: partial.result.sessionId }), /Incomplete webtoon stream/)

  // Exceeding active session limit fails closed, and cancelling frees slots.
  const ids = []
  for (let i = 0; i < 4; i++) {
    ids.push((await worker.call("webtoon", { action: "stream_begin", width: 4, height: 4 })).result.sessionId)
  }
  await assert.rejects(worker.call("webtoon", { action: "stream_begin", width: 4, height: 4 }), /Too many active webtoon sessions/)
  for (const id of ids) {
    const cancel = await worker.call("webtoon", { action: "stream_cancel", sessionId: id })
    assert.equal(cancel.result.cancelled, true)
  }
  const cancelAgain = await worker.call("webtoon", { action: "stream_cancel", sessionId: ids[0] })
  assert.equal(cancelAgain.result.cancelled, false)

  // Worker stream stays healthy after all error cases.
  const healthy = await worker.call("webtoon", { action: "encode_png", width: 1, height: 1 }, Uint8Array.from([1, 2, 3, 255]))
  assert.deepEqual([...decodePngRgba(healthy.data).rgba], [1, 2, 3, 255])
})
