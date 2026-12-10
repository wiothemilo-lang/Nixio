import assert from "node:assert/strict"
import test from "node:test"
import { Worker as ThreadWorker } from "node:worker_threads"
import { initializeCanvas, readPsd, writePsd } from "ag-psd"
import { createImageWorkerClient } from "../src/image-worker-client.js"
import { processImagePixels, readPsdPageAsync } from "../src/image-processing.js"
import { transformPixels } from "../src/pixel-ops.js"
import { readPsdPage } from "../src/psd-import.js"

initializeCanvas(() => { throw new Error("No canvas") }, (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }))

function realClient(t) {
  const client = createImageWorkerClient({ createWorker() {
    const thread = new ThreadWorker(`
      const { parentPort, workerData } = require("node:worker_threads")
      let handler
      const queue = []
      globalThis.self = {
        addEventListener(type, callback) { if (type === "message") handler = callback },
        postMessage(data, transfer) { parentPort.postMessage(data, transfer) },
      }
      parentPort.on("message", data => handler ? handler({ data }) : queue.push(data))
      import(workerData).then(() => queue.forEach(data => handler({ data })))
    `, { eval: true, workerData: new URL("../src/image-worker.js", import.meta.url).href })
    return {
      terminate: () => thread.terminate(),
      postMessage: (...args) => thread.postMessage(...args),
      addEventListener: (type, callback) => thread.on(type, value => callback(type === "message" ? { data: value } : value)),
    }
  } })
  t.after(() => client.close())
  return client
}

function mockClient() {
  const workers = []
  const client = createImageWorkerClient({ createWorker() {
    const handlers = {}
    const worker = {
      terminated: false, messages: [],
      addEventListener: (type, callback) => { handlers[type] = callback },
      postMessage: (message) => worker.messages.push(message),
      terminate: () => { worker.terminated = true },
      emit: (type, data) => handlers[type]({ data }),
    }
    workers.push(worker)
    return worker
  } })
  return { client, workers }
}

test("real compute worker runs tone, wand, mask and median kernels without detaching the caller", async t => {
  const client = realClient(t)
  const width = 13, height = 11
  const input = Uint8Array.from({ length: width * height * 4 }, (_, i) => (i * 73) % 256)
  for (const [operation, extra] of [
    ["tone", { mode: "auto-threshold" }], ["wand", { seedX: 2, seedY: 3, tolerance: 128 }],
    ["mask_adjust", { expand: 2, feather: 3 }], ["despeckle", { radius: 2 }],
    ["rank_filter", { radius: 4, shape: "square", percentile: 100 }],
  ]) {
    const options = { width, height, ...extra }
    const result = await processImagePixels(operation, options, input, { native: null, worker: client.run })
    assert.deepEqual(result, transformPixels(operation, options, input))
    assert.equal(input.byteLength, width * height * 4)
  }
})

test("real PSD worker decodes and composites raster layers and keeps editable text metadata", async t => {
  const client = realClient(t)
  const width = 40, height = 30
  const data = new Uint8ClampedArray(width * height * 4).fill(255)
  const imageData = { width, height, data }
  const bytes = new Uint8Array(writePsd({ width, height, imageData, children: [
    { name: "background", imageData },
    { name: "text", text: { text: "Hello", transform: [1, 0, 0, 1, 8, 12], style: { font: { name: "ArialMT" }, fontSize: 12 } } },
  ] }, { invalidateTextLayers: true }))
  const expected = readPsdPage(bytes, { readPsd })
  const actual = await readPsdPageAsync(bytes, { worker: client.run })
  assert.deepEqual(actual, expected)
  assert.equal(actual.boxes[0].text, "Hello")
  assert.ok(bytes.byteLength > 0)
  const malformed = bytes.slice(0, 30)
  await assert.rejects(readPsdPageAsync(malformed, { worker: client.run }), error => error.code === "PSD_UNSUPPORTED")
  // An operation failure does not poison the compute worker.
  assert.deepEqual(await readPsdPageAsync(bytes, { worker: client.run }), expected)
})

test("native pixel results bypass the worker, while absent, malformed and failed native engines fall back", async () => {
  const options = { width: 2, height: 1, expand: 1 }
  const input = Uint8Array.of(30, 60, 90, 255, 0, 0, 0, 0)
  const expected = transformPixels("mask_adjust", options, input)
  let calls = 0
  const worker = async () => { calls++; return { ok: true, data: expected.buffer } }
  assert.deepEqual(await processImagePixels("mask_adjust", options, input, { native: async () => ({ data: expected }), worker }), expected)
  let nativeCalls = 0
  assert.deepEqual(await processImagePixels("mask_adjust", options, input, {
    preferences: { processingEngine: "worker" },
    native: async () => {
      nativeCalls++
      return { data: expected }
    },
    worker: async () => ({ ok: true, data: expected.buffer }),
  }), expected)
  assert.equal(nativeCalls, 0)
  assert.equal(calls, 0)
  for (const native of [null, async () => { throw new Error("Missing engine") }, async () => ({ data: new Uint8Array(0) })]) {
    assert.deepEqual(await processImagePixels("mask_adjust", options, input, { native, worker }), expected)
  }
  assert.equal(calls, 3)
  for (const reply of [null, { ok: false }, { ok: true, data: new ArrayBuffer(1) }]) {
    assert.deepEqual(await processImagePixels("mask_adjust", options, input, { native: null, worker: async () => reply }), expected)
  }
})

test("worker timeout and message errors settle all jobs, replace the worker and ignore old events", async () => {
  const { client, workers } = mockClient()
  const bytes = new Uint8Array(4)
  const first = client.run("tone", {}, bytes, 15)
  const second = client.run("tone", {}, bytes, 1000)
  assert.deepEqual(await Promise.all([first, second]), [null, null])
  assert.equal(workers[0].terminated, true)
  const next = client.run("tone", {}, bytes)
  workers[0].emit("error")
  assert.equal(workers[1].terminated, false)
  workers[1].emit("messageerror")
  assert.equal(await next, null)
  const last = client.run("tone", {}, bytes)
  const message = workers[2].messages[0]
  workers[2].emit("message", { id: message.id, ok: true, data: bytes.buffer })
  assert.equal((await last).ok, true)
  client.close()
})

test("worker construction and serialization failures cannot leave pending requests", async () => {
  const broken = createImageWorkerClient({ createWorker() { throw new Error("Unavailable") } })
  assert.equal(await broken.run("tone", {}, new Uint8Array()), null)
  const client = createImageWorkerClient({ createWorker: () => ({ addEventListener() {}, postMessage() { throw new Error("Cannot clone") }, terminate() {} }) })
  assert.equal(await client.run("tone", {}, new Uint8Array()), null)
  client.close()
})

test("invalid PSD headers are rejected before starting a worker, and unavailable workers retain the parser fallback", async () => {
  let called = false
  await assert.rejects(readPsdPageAsync(new Uint8Array(4), { worker: async () => { called = true } }), error => error.code === "PSD_UNSUPPORTED")
  assert.equal(called, false)
  const imageData = { width: 2, height: 2, data: new Uint8ClampedArray(16).fill(255) }
  const bytes = new Uint8Array(writePsd({ width: 2, height: 2, imageData, children: [] }))
  assert.deepEqual(await readPsdPageAsync(bytes, { worker: async () => null }), readPsdPage(bytes, { readPsd }))
})

test("tone routing uses Worker for LUTs and small pages, and native for large histogram passes", async () => {
  const input = new Uint8Array(2000 * 2000 * 4)
  let nativeCalls = 0, workerCalls = 0
  const engines = {
    native: async () => { nativeCalls++; return { data: input } },
    worker: async () => { workerCalls++; return { ok: true, data: input.buffer } },
  }
  for (const mode of ["levels", "brightness-contrast", "threshold", "grayscale", "invert"]) {
    await processImagePixels("tone", { width: 2000, height: 2000, mode }, input, engines)
  }
  assert.equal(nativeCalls, 0)
  assert.equal(workerCalls, 5)
  for (const mode of ["auto-threshold", "contrast"]) {
    await processImagePixels("tone", { width: 2000, height: 2000, mode }, input, engines)
  }
  assert.equal(nativeCalls, 2)
  const small = new Uint8Array(4)
  await processImagePixels("tone", { width: 1, height: 1, mode: "auto-threshold" }, small, { ...engines, worker: async () => { workerCalls++; return { ok: true, data: small.buffer } } })
  assert.equal(nativeCalls, 2)
  assert.equal(workerCalls, 6)
})

test("real compute worker also runs adaptive threshold and adjustable unsharp", async t => {
  const client = realClient(t)
  const width = 20, height = 15
  const input = Uint8Array.from({ length: width * height * 4 }, (_, i) => i % 4 === 3 ? 255 : i % 256)
  for (const mode of ["unsharp", "adaptive-threshold"]) {
    const options = { width, height, mode, radius: 3 }
    const actual = await processImagePixels("spatial_filter", options, input, { native: null, worker: client.run })
    assert.deepEqual(actual, transformPixels("spatial_filter", options, input))
  }
  const bubble = await client.run("bubbles", { width, height, mode: "single", clickX: .5, clickY: .5 }, input)
  assert.equal(bubble.ok, true)
  assert.ok(Array.isArray(bubble.rectangles))
})

test("rank and despeckle use normalized native options and retain Worker fallback and preference", async () => {
  const input = Uint8Array.from({ length: 4 * 256 * 256 }, (_, i) => i % 256)
  for (const [operation, extra] of [["rank_filter", { radius: "2.5", shape: "diamond", percentile: "25" }], ["despeckle", { radius: 2 }]]) {
    const options = { width: 256, height: 256, ...extra }
    const expected = transformPixels(operation, options, input)
    let calls = 0
    const native = async (op, args) => {
      calls++
      assert.equal(op, "rank_filter")
      assert.equal(typeof args.radius, "number")
      return { data: transformPixels(op, args, input) }
    }
    assert.deepEqual(await processImagePixels(operation, options, input, { native, worker: () => { throw Error("Unexpected Worker") } }), expected)
    assert.equal(calls, 1)
    const client = async () => ({ ok: true, data: expected })
    assert.deepEqual(await processImagePixels(operation, options, input, { native: async () => { throw Error("Unknown operation") }, worker: client }), expected)
    assert.deepEqual(await processImagePixels(operation, options, input, { native, worker: client, preferences: { processingEngine: "worker" } }), expected)
    assert.equal(calls, 1)
  }
})


test("small rank patches stay in the Worker to avoid native round trips", async () => {
  const options = { width: 1, height: 1, radius: 1 }
  const input = Uint8Array.of(1, 2, 3, 128)
  let calls = 0
  const output = await processImagePixels("rank_filter", options, input, {
    native: () => { calls++; throw Error("Unexpected native call") },
    worker: async () => ({ ok: true, data: input }),
  })
  assert.deepEqual(output, new Uint8ClampedArray(input))
  assert.equal(calls, 0)
})
