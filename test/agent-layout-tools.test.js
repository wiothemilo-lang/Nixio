import test from "node:test"
import assert from "node:assert/strict"
import { createAgentTools } from "../src/agent-tools.js"

function setup(overrides = {}) {
  const page = { id: "p", image: { naturalWidth: 500, naturalHeight: 800 }, boxes: [
    { id: "a", x: .1, y: .1, w: .2, h: .2, size: 40, text: "Hello" },
    { id: "b", x: .7, y: .7, w: .1, h: .1, size: 8, text: "" },
  ] }
  const state = { projectId: "project", pages: [page], presets: [], queue: [] }
  const tools = createAgentTools({
    state, byId: () => null, selectedPage: () => state.pages[0],
    textOverflowsFn: (_p, box) => box.size > 20,
    autoFitBoxFn: () => 20,
    detectBubblesFn: async () => [{ x: .1, y: .1, w: .2, h: .2 }],
    ...overrides,
  })
  return { page, state, tools }
}

test("bubble analysis is available read-only and reports existing overlapping boxes without creating any", async () => {
  let options
  const { tools, page } = setup({ detectBubblesFn: async (_image, args) => {
    options = args
    return [{ x: .1, y: .1, w: .2, h: .2 }]
  } })
  const before = structuredClone(page)
  assert.ok(tools.definitions({ allowEdits: false }).some(t => t.name === "detect_bubbles"))
  const result = await tools.execute("detect_bubbles", { direction: "ltr" }, { allowEdits: false })
  assert.equal(result.ok, true)
  assert.deepEqual(options, { direction: "ltr" })
  assert.deepEqual(result.data.regions[0].overlapsBoxIds, ["a"])
  assert.equal(result.data.pageIndex, 1)
  assert.deepEqual(page, before)
})

test("layout inspection suggests sizes without editing and labels unfixable overflow honestly", async () => {
  const { page, tools } = setup({ textOverflowsFn: () => true, autoFitBoxFn: () => 8 })
  const before = structuredClone(page)
  const result = await tools.execute("inspect_text_layout", {}, { allowEdits: false })
  assert.equal(result.ok, true)
  assert.equal(result.data.boxes[0].suggestedSize, 8)
  assert.equal(result.data.boxes[0].fitsAtSuggestedSize, false)
  assert.equal(result.data.boxes[1].empty, true)
  assert.equal(result.data.boxes[1].overflow, false)
  assert.deepEqual(page, before)
})

test("layout reports are paginated and both tools reject missing pages and invalid arguments", async () => {
  const { page, tools } = setup()
  page.boxes = Array.from({ length: 61 }, (_, i) => ({ ...page.boxes[0], id: String(i) }))
  const first = await tools.execute("inspect_text_layout", {})
  assert.equal(first.data.boxes.length, 60)
  assert.equal(first.data.nextOffset, 60)
  const last = await tools.execute("inspect_text_layout", { offset: 60 })
  assert.equal(last.data.boxes[0].id, "60")
  assert.equal(last.data.nextOffset, null)
  for (const name of ["inspect_text_layout", "detect_bubbles"]) {
    assert.equal((await tools.execute(name, { pageIndex: 2 })).ok, false)
    assert.equal((await tools.execute(name, { pageIndex: 0 })).ok, false)
  }
  assert.equal((await tools.execute("inspect_text_layout", { offset: -1 })).ok, false)
  assert.equal((await tools.execute("detect_bubbles", { direction: "up" })).ok, false)
})

test("bubble analysis rejects stale results after project replacement and hides detector errors", async () => {
  let finish
  const { state, tools } = setup({ detectBubblesFn: () => new Promise(resolve => { finish = resolve }) })
  const pending = tools.execute("detect_bubbles", {})
  await new Promise(resolve => setImmediate(resolve))
  state.projectId = "replacement"
  finish([])
  assert.equal((await pending).ok, false)
  const failing = setup({ detectBubblesFn: async () => { throw Error("/private/path") } })
  const result = await failing.tools.execute("detect_bubbles", {})
  assert.equal(result.ok, false)
  assert.ok(!JSON.stringify(result).includes("/private/path"))
})

test("the harness default detector routes through the existing native bubbles operation", async (t) => {
  const oldDoc = globalThis.document
  const oldDesktop = globalThis.khungThoaiDesktop
  t.after(() => { globalThis.document = oldDoc; globalThis.khungThoaiDesktop = oldDesktop })
  const rectangles = [{ x: .1, y: .1, w: .2, h: .2 }]
  let operation
  globalThis.khungThoaiDesktop = { native: async (name, settings, pixels) => {
    operation = name
    assert.equal(settings.direction, "ltr")
    assert.ok(settings.width <= 640 && settings.height <= 640)
    assert.equal(pixels.length, settings.width * settings.height * 4)
    return { result: { rectangles } }
  } }
  globalThis.document = { createElement() {
    const canvas = { width: 0, height: 0, getContext: () => ({
      drawImage() {}, getImageData: () => ({ data: new Uint8Array(canvas.width * canvas.height * 4) }),
    }) }
    return canvas
  } }
  const { tools } = setup({ detectBubblesFn: undefined })
  const result = await tools.execute("detect_bubbles", { direction: "ltr" })
  assert.equal(result.ok, true)
  assert.equal(operation, "bubbles")
  assert.deepEqual(result.data.regions[0].region, rectangles[0])
})
