import assert from "node:assert/strict"
import test from "node:test"
import { inspectLayout, targetFor } from "../src/visual-proof.js"
import { createQaReviewStore, attachQaReviewState } from "../src/qa-review.js"
import { textOverflows, resetMeasureContext } from "../src/canvas.js"

test("visual findings navigate by identity and expire after geometry changes", () => {
  const box = { id: "b", x: 0, y: 0, w: .1, h: .1, text: "line", size: 20 }
  const page = { id: "p", boxes: [box, { ...box, id: "c" }], unplaced: [] }
  const read = () => inspectLayout(page, 2, { overflow: () => true, font: () => ({ fallback: false }) })
  const issues = read()
  assert.equal(issues.at(-1).type, "collision")
  assert.equal(targetFor([{}, page], issues[0]).box, box)
  assert.equal(targetFor([page, {}], issues[0]), null)
  const store = createQaReviewStore()
  store.set(issues[0].id, { state: "accepted" })
  store.reconcile({ issues: [], total: 0 })
  assert.equal(attachQaReviewState(read(), store.review())[0].state, "accepted")
  box.w = .2
  assert.equal(attachQaReviewState(read(), store.review())[0].state, "open")
})

test("overflow cache invalidates edits and font loads without retaining full pages", () => {
  let calls = 0
  globalThis.document = { createElement: () => ({ getContext: () => ({
    measureText() { calls++; return { width: 35 } },
  }) }) }
  const page = { image: { naturalWidth: 600, naturalHeight: 900 } }
  const b = { w: .5, h: .5, font: "Arial", text: "test", size: 20 }
  textOverflows(page, b)
  const initial = calls
  textOverflows(page, b)
  assert.equal(calls, initial)
  b.size = 30
  textOverflows(page, b)
  assert.ok(calls > initial)
  const next = calls
  resetMeasureContext()
  textOverflows(page, b)
  assert.ok(calls > next)
})

test("only a complete visual scan retires obsolete proof decisions and preserves linter decisions", async () => {
  const { pruneProof, darkStrokes } = await import("../src/visual-proof.js")
  const review = { entries: [{ id: "1:0:casing" }, { id: "proof:old" }, { id: "proof:new" }] }
  assert.equal(pruneProof(review, [{ type: "truncated" }]), review)
  assert.equal(pruneProof(review, [{ id: "proof:new" }], false), review)
  assert.deepEqual(pruneProof(review, [{ id: "proof:new" }]).entries.map(e => e.id), ["1:0:casing", "proof:new"])
  const data = new Uint8Array(400).fill(255)
  const canvas = { width: 10, height: 10, getContext: () => ({ getImageData: () => ({ data }) }) }
  const rect = { x: 0, y: 0, w: 1, h: 1 }
  assert.equal(darkStrokes(canvas, rect), false)
  data.fill(0, 88, 104)
  assert.equal(darkStrokes(canvas, rect), true)
})

test("cleanup opacity applies once to overlapping patches and opaque cleanup draws directly", async t => {
  const { paintCleanupLayer } = await import("../src/canvas.js")
  const draws = []
  const ctx = { save() {}, restore() {}, drawImage() { draws.push(this.globalAlpha) } }
  const canvas = { width: 40, height: 40, getContext: () => ctx }
  const previous = globalThis.document
  t.after(() => { globalThis.document = previous })
  let grouped = 0
  globalThis.document = { createElement: () => ({ getContext: () => ({ drawImage() { grouped++ } }) }) }
  const patches = [0, 2].map(left => ({ left, top: 0, patch: { width: 10, height: 10 } }))
  paintCleanupLayer(canvas, patches, .5)
  assert.deepEqual(draws, [.5])
  assert.equal(grouped, 2)
  ctx.globalAlpha = 1
  paintCleanupLayer(canvas, patches, 1)
  assert.deepEqual(draws, [.5, 1, 1])
})
