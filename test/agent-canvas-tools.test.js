import assert from "node:assert/strict"
import test from "node:test"
import { createAgentTools } from "../src/agent-tools.js"
import { applyAcceptedChanges, createReviewSession } from "../src/agent-review.js"
import { ensurePageLayers } from "../src/layers.js"

const box = (id, x, size = 24) => ({ id, x, y: .1, w: .2, h: .2, size, text: id, rotation: 0 })
function setup(options = {}) {
  const page = { id: "p", name: "page", image: { naturalWidth: 800, naturalHeight: 1200 },
    boxes: [box("left", .1), box("right", .6), box("tiny", .35, 16)] }
  const state = { pages: [page], projectId: "project", pageId: "p" }
  const tools = createAgentTools({
    state, byId: () => null, selectedPage: () => page,
    readTranslationSettings: () => ({ direction: "rtl" }),
    textOverflowsFn: (_, item) => item.id === "tiny" || item.id === "left" && item.size > 20,
    autoFitBoxFn: (_, item) => item.id === "tiny" ? 8 : 20,
  })
  const review = createReviewSession({ projectId: state.projectId, pages: state.pages })
  if (options.review !== false) tools.beginReview(review, { scope: options.scope })
  return { page, state, tools, review }
}

test("dialogue order follows RTL without changing layer order or leaking panel artwork", async () => {
  const { page, tools } = setup({ review: false })
  page.comicLayout = {
    width: 800, height: 1200,
    panels: [{ x: 400, y: 0, width: 400, height: 600, artwork: new Blob(["private image"]) }],
  }
  const result = await tools.execute("list_dialogue_order", {}, { allowEdits: false })
  assert.deepEqual(result.data.boxes.map(item => item.id), ["right", "tiny", "left"])
  assert.deepEqual(result.data.panels, [{ index: 1, x: .5, y: 0, w: .5, h: .5 }])
  assert.deepEqual(page.boxes.map(item => item.id), ["left", "right", "tiny"])
})

test("targeted fitting stages only readable changes and reports boxes that still need review", async () => {
  const { page, tools, review } = setup()
  const result = await tools.execute("fit_dialogue_boxes", { boxIds: ["left", "right", "tiny"], minSize: 14 })
  assert.equal(result.ok, true)
  assert.deepEqual(result.data.proposed.needsReview, ["tiny"])
  assert.equal(page.boxes[0].size, 24)
  assert.deepEqual(review.changes.map(({ boxId, field, after }) => ({ boxId, field, after })), [{ boxId: "left", field: "size", after: 20 }])
})

const drag = { boxId: "left", fromX: .2, fromY: .2, toX: 1, toY: .4 }
test("canvas drag rejects a stale hit, clamps the requested move and commits only through review", async () => {
  const { page, state, tools, review } = setup()
  assert.equal((await tools.execute("canvas_drag_box", { ...drag, boxId: "right" })).error, "CANVAS_BOX_CHANGED")
  assert.equal((await tools.execute("canvas_drag_box", { ...drag, toX: 1.5 })).error, "INVALID_CANVAS_POINT")
  assert.equal((await tools.execute("canvas_drag_box", drag, { allowEdits: false })).ok, false)
  const result = await tools.execute("canvas_drag_box", drag)
  assert.equal(result.ok, true)
  assert.equal(page.boxes[0].x, .1)
  assert.equal(review.changes.length, 2)
  applyAcceptedChanges({ pages: state.pages, projectId: state.projectId, session: review })
  assert.equal(page.boxes[0].x, .8)
  assert.equal(page.boxes[0].y, .3)
})

test("canvas drag respects the Edit scope, lock, cleanup anchor and review requirement", async () => {
  const scoped = setup({ scope: { pages: { p: ["right"] } } })
  assert.equal((await scoped.tools.execute("canvas_drag_box", drag)).ok, false)
  assert.equal(scoped.review.changes.length, 0)
  const noReview = setup({ review: false })
  assert.equal((await noReview.tools.execute("canvas_drag_box", drag)).error, "CANVAS_REVIEW_REQUIRED")
  const locked = setup({ review: false })
  ensurePageLayers(locked.page).find(layer => layer.kind === "text").locked = true
  locked.tools.beginReview(locked.review)
  assert.equal((await locked.tools.execute("canvas_drag_box", drag)).error, "CANVAS_TEXT_LAYER_UNAVAILABLE")
  const cleanup = setup({ review: false })
  cleanup.page.boxes[0].cleanup = true
  cleanup.tools.beginReview(cleanup.review)
  assert.equal((await cleanup.tools.execute("canvas_drag_box", drag)).error, "CANVAS_CLEANUP_ANCHOR_REQUIRED")
})

test("drag rounding cannot move a fractional-width box outside the page", async () => {
  const { page, state, tools, review } = setup({ review: false })
  page.boxes[0].w = .3334
  tools.beginReview(review)
  assert.equal((await tools.execute("canvas_drag_box", drag)).ok, true)
  applyAcceptedChanges({ pages: state.pages, projectId: state.projectId, session: review })
  assert.ok(page.boxes[0].x + page.boxes[0].w <= 1)
  assert.equal(page.boxes[0].x, .666)
})

test("review cannot move a box after its text layer is locked or its width makes the move invalid", async () => {
  for (const changed of ["locked", "resized"]) {
    const { tools, page, state, review } = setup()
    assert.equal((await tools.execute("canvas_drag_box", drag)).ok, true)
    if (changed === "locked") ensurePageLayers(page).find(layer => layer.kind === "text").locked = true
    else page.boxes[0].w = .4
    const xMove = review.changes.find(change => change.field === "x")
    const outcome = applyAcceptedChanges({ pages: state.pages, projectId: state.projectId, session: review, ids: [xMove.id] })
    assert.deepEqual(outcome.conflicted.map(change => change.id), [xMove.id], changed)
    assert.equal(page.boxes[0].x, .1)
  }
})
