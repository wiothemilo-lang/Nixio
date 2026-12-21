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

test("an incomplete scan never retires proof decisions for findings it could not compute", async () => {
  const { pruneProof } = await import("../src/visual-proof.js")
  // A decision from an earlier complete scan that detected a seam on page 1, plus an open
  // overflow finding on page 2 the reviewer is about to decide.
  const review = { entries: [
    { id: "proof:p1:b1:seam:stamp1", state: "accepted", note: "kept" },
    { id: "proof:p2:b1:overflow:stamp2", state: "open" },
  ] }

  // The next scan cannot build the cleanup background on page 1 (incompleteCleanup), so the
  // pixel-based seam check never runs and the seam finding is absent from the findings — the
  // scan records the gap instead of proving the error gone.
  const incompleteScan = [
    { id: "proof:p1:incomplete", type: "incompleteCleanup", pageIndex: 1, severity: "warning" },
    { id: "proof:p2:b1:overflow:stamp2", type: "overflow", pageIndex: 2 },
  ]
  assert.equal(pruneProof(review, incompleteScan, true), review,
    "applying a different decision must not retire the seam decision the scan could not re-check")

  // Multi-page scan: the page that could not be computed is not the one holding the decision.
  const multiPageScan = [
    { id: "proof:p1:b1:seam:stamp1", type: "seam", pageIndex: 1 },
    { id: "proof:p2:incomplete", type: "incompleteCleanup", pageIndex: 2, severity: "warning" },
  ]
  assert.equal(pruneProof(review, multiPageScan, true), review,
    "one uncomputable page keeps the whole pass from retiring decisions")

  // A later successful scan that still detects the seam keeps the decision attached.
  const stillDetected = [
    { id: "proof:p1:b1:seam:stamp1", type: "seam", pageIndex: 1 },
    { id: "proof:p2:b1:overflow:stamp2", type: "overflow", pageIndex: 2 },
  ]
  assert.equal(pruneProof(review, stillDetected, true), review)

  // A complete pass that no longer detects the seam still retires the obsolete decision, and
  // linter decisions are never proof-prefixed so they stay untouched either way.
  const completeScan = [{ id: "proof:p2:b1:overflow:stamp2", type: "overflow", pageIndex: 2 }]
  const pruned = pruneProof(review, completeScan, true)
  assert.deepEqual(pruned.entries.map((entry) => entry.id), ["proof:p2:b1:overflow:stamp2"])
})

test("a review decision survives an incomplete scan and is retired only by a complete one", async () => {
  const { pruneProof } = await import("../src/visual-proof.js")
  const { createQaReviewStore } = await import("../src/qa-review.js")
  const store = createQaReviewStore()
  const seamId = "proof:p1:b1:seam:stamp1"
  const overflowId = "proof:p2:b1:overflow:stamp2"

  // First complete scan detects the seam; the reviewer accepts it.
  store.set(seamId, { state: "accepted", note: "kept" })
  assert.ok(store.entry(seamId))

  // The proof view's apply handler prunes with the scan's findings before recording the decision.
  const applyDecision = (findings, id, patch) => {
    const cleaned = pruneProof(store.review(), findings, true)
    if (cleaned !== store.review()) store.replace(cleaned)
    const result = store.set(id, patch)
    assert.equal(Boolean(result.error), false)
  }

  // Second scan: page 1's cleanup background cannot be built, so the seam check never runs.
  // The reviewer decides the overflow finding on page 2 instead.
  applyDecision([
    { id: "proof:p1:incomplete", type: "incompleteCleanup", pageIndex: 1, severity: "warning" },
    { id: overflowId, type: "overflow", pageIndex: 2 },
  ], overflowId, { state: "accepted" })
  assert.ok(store.entry(seamId), "the seam decision survives the incomplete scan")
  assert.ok(store.entry(overflowId))

  // Third scan succeeds and still detects the seam: the decision stays attached.
  applyDecision([
    { id: seamId, type: "seam", pageIndex: 1 },
    { id: overflowId, type: "overflow", pageIndex: 2 },
  ], overflowId, { state: "accepted" })
  assert.ok(store.entry(seamId))

  // A complete scan that no longer detects the seam retires the obsolete decision.
  applyDecision([{ id: overflowId, type: "overflow", pageIndex: 2 }], overflowId, { state: "accepted" })
  assert.equal(store.entry(seamId), null, "a complete pass still cleans up decisions for fixed errors")
  assert.ok(store.entry(overflowId))
})
