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
