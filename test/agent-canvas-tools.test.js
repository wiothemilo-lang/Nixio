import assert from "node:assert/strict"
import test from "node:test"
import { createAgentTools } from "../src/agent-tools.js"
import { applyAcceptedChanges, buildReviewPreview, createReviewSession, recordRejections } from "../src/agent-review.js"
import { ensurePageLayers } from "../src/layers.js"

const box = (id, x, size = 24) => ({ id, x, y: .1, w: .2, h: .2, size, text: id, rotation: 0 })
function setup(options = {}) {
  const page = { id: "p", name: "page", image: { naturalWidth: 800, naturalHeight: 1200 },
    boxes: [box("left", .1), box("right", .6), box("tiny", .35, 16)] }
  const state = { pages: [page], projectId: "project", pageId: "p" }
  const tools = createAgentTools({
    state, byId: () => null, selectedPage: () => page,
    readTranslationSettings: () => ({ direction: "rtl" }),
    textOverflowsFn: (_, item) => item.id === "tiny" || item.text === "Long line" || item.id === "left" && item.size > 20,
    autoFitBoxFn: (_, item) => item.id === "tiny" || item.text === "Long line" ? 8 : 20,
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

const firstLine = { id: "line-1", text: "Same line", source: "同じセリフ", box: [100, 100, 300, 200] }
const secondLine = { id: "line-2", text: "Same line", box: null }
const thirdLine = { id: "line-3", text: "Long line", box: null }
const placement = (lineId, x = .6) => ({ lineId, x, y: .3, w: .2, h: .15 })

test("pending dialogue can be read in bounded excerpts without losing coordinates or Unicode", async () => {
  const { page, tools } = setup({ review: false })
  page.unplaced = [firstLine, ...Array.from({ length: 12 }, (_, index) => ({
    ...secondLine, id: `other-${index}`, text: "a".repeat(499) + "😀",
  }))]
  const first = await tools.execute("list_unplaced_dialogue", {}, { allowEdits: false })
  assert.equal(first.data.nextOffset, 12)
  assert.deepEqual(first.data.lines[0], {
    id: firstLine.id, text: firstLine.text, source: firstLine.source, sourceRectangle: { x: .1, y: .1, w: .2, h: .1 },
  })
  const last = await tools.execute("list_unplaced_dialogue", { offset: first.data.nextOffset })
  assert.equal(last.data.lines[0].text, "a".repeat(499))
  assert.equal(last.data.nextOffset, null)
})

test("partial review moves only the accepted queue ID and previews the result without editing live state", async () => {
  const { page, state, tools, review } = setup()
  page.unplaced = [firstLine, secondLine, thirdLine]
  const placements = [placement(firstLine.id, .1), placement(secondLine.id), placement(thirdLine.id)]
  const result = await tools.execute("place_unplaced_dialogue", { placements })
  assert.equal(result.ok, true)
  assert.equal(review.changes.length, 3)
  assert.equal(review.changes[2].after.size, 12)
  assert.deepEqual(result.data.proposed.needsReview, [review.changes[2].boxId])
  assert.match(result.modelText, /Khung còn tràn/)
  assert.equal((await tools.execute("list_unplaced_dialogue", {})).data.total, 0, "subsequent reads see the private draft")
  const ids = [review.changes[0].id]
  const preview = buildReviewPreview({ pages: state.pages, pageId: page.id, session: review, projectId: state.projectId, ids })
  assert.deepEqual(preview.proposedPage.unplaced, [secondLine, thirdLine])
  assert.equal(page.boxes.length, 3)
  assert.equal(page.unplaced.length, 3)

  const outcome = applyAcceptedChanges({ pages: state.pages, session: review, projectId: state.projectId, ids, rejectOthers: false })
  assert.equal(outcome.applied.length, 1)
  assert.deepEqual(page.unplaced, [secondLine, thirdLine])
  assert.equal(page.boxes.at(-1).text, firstLine.text)
  assert.deepEqual(page.boxes.at(-1).originalBox, { x: .1, y: .1, w: .2, h: .1 })
  assert.equal(Object.hasOwn(page.boxes.at(-1), "queuedDialogue"), false)
  assert.equal(review.changes[1].status, "pending")
})

test("invalid or duplicate batch geometry and unknown IDs never leave partial drafts", async () => {
  const { page, tools, review } = setup()
  page.unplaced = [firstLine, secondLine]
  for (const bad of [placement(firstLine.id), placement("missing"), placement(secondLine.id, .9)]) {
    const result = await tools.execute("place_unplaced_dialogue", { placements: [placement(firstLine.id), bad] })
    assert.equal(result.ok, false)
    assert.equal(review.changes.length, 0)
    assert.equal((await tools.execute("list_unplaced_dialogue", {})).data.total, 2)
  }
  const edge = { ...placement(firstLine.id, .9655), w: .0345 }
  assert.equal((await tools.execute("place_unplaced_dialogue", { placements: [edge] })).ok, true)
  assert.ok(review.changes[0].after.x + review.changes[0].after.w <= 1 + Number.EPSILON)
})

test("a stale queue entry or a newly locked text layer prevents the corresponding placement", async () => {
  for (const stale of ["changed", "removed", "duplicate", "locked"]) {
    const { page, state, tools, review } = setup()
    page.unplaced = [firstLine, secondLine]
    const result = await tools.execute("place_unplaced_dialogue", { placements: [placement(firstLine.id)] })
    assert.equal(result.ok, true)
    if (stale === "changed") page.unplaced[0] = { ...firstLine, text: "User edit" }
    else if (stale === "removed") page.unplaced.shift()
    else if (stale === "duplicate") page.unplaced.push({ ...firstLine })
    else ensurePageLayers(page).find(layer => layer.kind === "text").locked = true
    const before = structuredClone(page.unplaced)
    const outcome = applyAcceptedChanges({ pages: state.pages, session: review, projectId: state.projectId })
    assert.equal(outcome.conflicted.length, 1, stale)
    assert.equal(page.boxes.length, 3)
    assert.deepEqual(page.unplaced, before)
  }
})

test("pending dialogue requires page edit scope and flags a previously rejected placement", async () => {
  const args = { placements: [placement(firstLine.id)] }
  const scoped = setup({ scope: { pages: { p: ["left"] } } })
  scoped.page.unplaced = [firstLine]
  assert.equal((await scoped.tools.execute("place_unplaced_dialogue", args)).ok, false)
  assert.equal(scoped.review.changes.length, 0)
  const { page, tools, state, review } = setup({ review: false })
  page.unplaced = [firstLine]
  assert.equal((await tools.execute("place_unplaced_dialogue", args)).error, "CANVAS_REVIEW_REQUIRED")
  tools.beginReview(review)
  assert.equal((await tools.execute("place_unplaced_dialogue", args)).ok, true)
  const rejected = recordRejections([], review.changes)
  const next = createReviewSession({ projectId: state.projectId, pages: state.pages })
  tools.beginReview(next, { rejections: rejected, scope: { pages: { p: null } } })
  assert.equal((await tools.execute("place_unplaced_dialogue", args)).ok, true)
  assert.notEqual(next.changes[0].boxId, review.changes[0].boxId)
  assert.equal(next.changes[0].blocked, true)
})
