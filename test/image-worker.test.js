import assert from "node:assert/strict"
import test from "node:test"

async function loadWorker(t) {
  const previous = globalThis.self
  const messages = []
  let listener = null
  globalThis.self = {
    addEventListener(type, handler) { if (type === "message") listener = handler },
    postMessage(message) { messages.push(message) },
  }
  t.after(() => { globalThis.self = previous })
  await import(`../src/image-worker.js?case=${Math.random()}`)
  return { messages, send: (data) => listener({ data }) }
}

test("image worker unmixes a key colour with the color_to_alpha operation", async (t) => {
  const { messages, send } = await loadWorker(t)
  const rgba = Uint8ClampedArray.from([255, 255, 255, 255, 0, 0, 0, 255])
  send({ id: 1, operation: "color_to_alpha", rgba, key: [255, 255, 255] })
  const [reply] = messages
  assert.equal(reply.ok, true)
  assert.deepEqual(Array.from(new Uint8ClampedArray(reply.data)), [255, 255, 255, 0, 0, 0, 0, 255])
})

test("image worker defaults the key to white and reports bad input as an error", async (t) => {
  const { messages, send } = await loadWorker(t)
  send({ id: 2, operation: "color_to_alpha", rgba: Uint8ClampedArray.from([255, 255, 255, 255]) })
  assert.equal(new Uint8ClampedArray(messages[0].data)[3], 0)
  send({ id: 3, operation: "color_to_alpha", rgba: Uint8ClampedArray.from([1, 2, 3]) })
  assert.equal(messages[1].ok, false)
  send({ id: 4, operation: "nope" })
  assert.deepEqual(messages[2], { id: 4, ok: false, error: "Unknown image worker operation." })
})

test("image worker passes despeckle through clean_raw options", async (t) => {
  const { messages, send } = await loadWorker(t)
  const width = 9
  const rgba = new Uint8ClampedArray(width * width * 4)
  for (let index = 0; index < width * width; index++) rgba.set([240, 240, 240, 255], index * 4)
  const center = (4 * width + 4) * 4
  rgba[center] = 10
  send({ id: 5, operation: "clean_raw", width, height: width, rgba, options: { strength: 0, despeckle: 1 } })
  assert.equal(new Uint8ClampedArray(messages[0].data)[center], 240)
})
