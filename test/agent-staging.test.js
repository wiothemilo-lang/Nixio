import assert from "node:assert/strict"
import test from "node:test"
import { applyAcceptedChanges, createReviewSession } from "../src/agent-review.js"
import { createAgentTools } from "../src/agent-tools.js"
import { defaultLayers } from "../src/layers.js"
import { validateToolArgs } from "../src/tool-registry.js"

const changedProject = "AGENT_REVIEW_PROJECT_CHANGED"
const box = (id = "b1", text = "Original") => ({
  id, text, x: .1, y: .2, w: .3, h: .1, size: 24, font: "Arial", color: "#000000", align: "center",
})
const page = (id = "p1") => ({
  id, name: `${id}.png`, image: { naturalWidth: 800, naturalHeight: 1200 }, boxes: [box()], unplaced: [],
})

function setup(options = {}) {
  const state = {
    projectId: "project-a", pages: [page()], pageId: "p1", boxId: "b1", selectedBoxIds: new Set(["b1"]),
    queue: [], presets: [], layerId: "layer-retouch",
  }
  const glossary = { value: "old = cũ", dispatchEvent() {} }
  const calls = { checkpoint: 0, render: 0, commit: 0, navigate: 0 }
  let seq = 0
  const tools = createAgentTools({
    state,
    byId: (id) => id === "translation-glossary" ? glossary : null,
    selectedPage: () => state.pages.find((item) => item.id === state.pageId) ?? null,
    selectedIndex: () => state.pages.findIndex((item) => item.id === state.pageId),
    selectPage(item) {
      calls.navigate++
      state.pageId = item.id
      state.boxId = null
      state.selectedBoxIds.clear()
    },
    checkpoint() { calls.checkpoint++ },
    render() { calls.render++ },
    commitLiveForm() { calls.commit++ },
    textOverflowsFn: () => false,
    autoFitBoxFn: (_page, item) => item.text.length > 20 ? 12 : 24,
    makeBoxFn: (_page, rect, text) => ({ ...box(`new-${++seq}`, text), ...rect }),
    readTranslationSettings: () => ({ source: "Japanese", target: "Vietnamese", glossary: glossary.value }),
    ...options,
  })
  const session = createReviewSession()
  tools.beginReview(session)
  return { tools, state, glossary, calls, session }
}

function switchProject(state) {
  state.projectId = "project-b"
  state.pages = [page("private-project-b")]
  state.pageId = state.pages[0].id
  state.pages[0].boxes[0].text = "private new project"
}

test("a pending staged write never replaces live pages or selection, and keeps the original conflict baseline", async () => {
  const { tools, state, session, calls } = setup()
  const pages = state.pages
  const selected = state.selectedBoxIds
  const pending = tools.execute("update_box", { boxId: "b1", text: "Proposal" })
  assert.equal(state.pages, pages)
  assert.equal(state.selectedBoxIds, selected)
  assert.equal(state.pages[0].boxes[0].text, "Original")
  state.pages[0].boxes[0].text = "Manual edit while AI is running"
  const result = await pending
  assert.equal(result.ok, true)
  assert.equal(state.pages, pages)
  assert.equal(state.pages[0].boxes[0].text, "Manual edit while AI is running")
  assert.equal(session.changes[0].before, "Original")
  assert.equal(session.changes[0].after, "Proposal")
  const applied = applyAcceptedChanges({ pages: state.pages, session, ids: [session.changes[0].id] })
  assert.equal(applied.applied.length, 0)
  assert.equal(state.pages[0].boxes[0].text, "Manual edit while AI is running")
  assert.deepEqual(calls, { checkpoint: 0, render: 0, commit: 1, navigate: 0 })
})

test("switching projects during a pending write never restores old pages or publishes proposals", async () => {
  const { tools, state, session } = setup()
  const pending = tools.execute("update_box", { boxId: "b1", text: "Proposal" })
  switchProject(state)
  const currentPages = state.pages
  assert.equal((await pending).error, changedProject)
  assert.equal(state.pages, currentPages)
  assert.equal(state.pages[0].boxes[0].text, "private new project")
  assert.equal(session.changes.length, 0)
})

test("beginReview pins the live project even when session.projectId is null and denies every later category", async () => {
  const { tools, state } = setup()
  switchProject(state)
  for (const [name, args] of [
    ["get_project_state", {}], ["inspect_editor_state", {}], ["update_box", { boxId: "b1", text: "bad" }],
    ["web_search", { query: "test" }], ["todo_write", { todos: [] }], ["unknown", {}],
  ]) {
    assert.deepEqual(await tools.execute(name, args), { ok: false, error: changedProject })
  }
  assert.deepEqual(tools.getRuntimeSnapshot(), { projectId: "project-a", unavailable: true, reason: changedProject })
})

test("an explicitly mismatched review cannot read live data before the first tool", async () => {
  const { tools, calls } = setup()
  tools.beginReview(createReviewSession({ projectId: "another-project" }))
  assert.equal((await tools.execute("list_boxes", {})).error, changedProject)
  assert.equal(tools.getRuntimeSnapshot().unavailable, true)
  assert.equal(calls.commit, 0)
})

test("project isolation is rechecked after an awaited tool approval", async () => {
  let approve
  const { tools, state, session } = setup({ onApproveTool: () => new Promise((resolve) => { approve = resolve }) })
  const pending = tools.execute("update_box", { boxId: "b1", text: "bad" }, { forceWriteApproval: true })
  switchProject(state)
  approve({ approved: true })
  assert.equal((await pending).error, changedProject)
  assert.equal(session.changes.length, 0)
})

test("an in-flight image read retains its original page dependency and withholds its result after a switch", async () => {
  let complete
  let captured
  const { tools, state } = setup({ capturePageImageFn(item) {
    captured = item
    return new Promise((resolve) => { complete = resolve })
  } })
  const pending = tools.execute("inspect_page_image", {})
  assert.equal(captured.id, "p1")
  assert.notEqual(captured, state.pages[0])
  switchProject(state)
  complete({ base64: "original-project-only", mimeType: "image/png", width: 800, height: 1200 })
  const result = await pending
  assert.deepEqual(result, { ok: false, error: changedProject })
  assert.equal(captured.id, "p1")
})

test("reads, runtime summaries, autofit and glossary lookup observe the accumulated private draft", async () => {
  const { tools, state, glossary, session, calls } = setup()
  const text = "A much longer proposed line for the dialogue box"
  assert.equal((await tools.execute("update_box", { boxId: "b1", text })).ok, true)
  assert.equal((await tools.execute("list_boxes", {})).data.boxes[0].text, text)
  assert.equal((await tools.execute("autofit_page", {})).ok, true)
  assert.equal((await tools.execute("list_boxes", {})).data.boxes[0].size, 12)
  assert.equal(state.pages[0].boxes[0].size, 24)
  assert.equal(state.pages[0].boxes[0].text, "Original")
  assert.equal((await tools.execute("update_glossary", { entries: ["new = mới"] })).ok, true)
  const terminology = await tools.execute("query_terminology", {})
  assert.match(JSON.stringify(terminology.data), /new/)
  assert.equal(tools.getRuntimeSnapshot().glossaryCount, 2)
  assert.equal(glossary.value, "old = cũ")
  assert.equal(session.changes.length, 3)
  assert.equal(calls.commit, 1)
})

test("subsequent writes can edit a proposed new box and a cancellation removes its proposal", async () => {
  const { tools, state, session } = setup()
  const created = await tools.execute("create_box", { text: "Draft box", x: .4, y: .5, w: .2, h: .1 })
  assert.equal(created.ok, true)
  const id = session.changes[0].boxId
  assert.equal((await tools.execute("update_box", { boxId: id, text: "Revised draft box" })).ok, true)
  assert.equal(session.changes.length, 1)
  assert.equal(session.changes[0].kind, "added")
  assert.equal(session.changes[0].after.text, "Revised draft box")
  assert.equal((await tools.execute("delete_box", { boxId: id })).ok, true)
  assert.equal(session.changes.length, 0)
  assert.equal((await tools.execute("list_boxes", {})).data.boxes.length, 1)
  assert.equal(state.pages[0].boxes.length, 1)
})

test("reverting a proposed field removes the review row without changing the live editor", async () => {
  const { tools, session, state } = setup()
  await tools.execute("update_box", { boxId: "b1", text: "First proposal" })
  await tools.execute("update_box", { boxId: "b1", text: "Original" })
  assert.equal(session.changes.length, 0)
  assert.equal(state.pages[0].boxes[0].text, "Original")
})

test("concurrent write dispatches advance the draft in order and do not lose proposals", async () => {
  const { tools, session } = setup()
  const results = await Promise.all([
    tools.execute("update_box", { boxId: "b1", text: "This proposed text requires a smaller font" }),
    tools.execute("autofit_page", {}),
  ])
  assert.equal(results.every((result) => result.ok), true)
  assert.equal(session.changes.find((change) => change.field === "size").after, 12)
  assert.equal(session.changes.length, 2)
})

test("out-of-scope writes discard their candidate rather than contaminating subsequent reads and writes", async () => {
  const { tools, session } = setup()
  tools.beginReview(session, { scope: { kind: "selection", pageIds: ["p1"], boxIds: ["not-b1"] } })
  assert.equal((await tools.execute("update_box", { boxId: "b1", text: "Outside" })).ok, false)
  assert.equal((await tools.execute("list_boxes", {})).data.boxes[0].text, "Original")
  assert.equal(session.changes.length, 0)
})

test("ending or replacing a review while its write is pending discards the old completion", async () => {
  const { tools, state, session } = setup()
  const pending = tools.execute("update_box", { boxId: "b1", text: "Old turn" })
  tools.endReview()
  tools.beginReview(createReviewSession())
  assert.equal((await pending).error, changedProject)
  assert.equal(session.changes.length, 0)
  assert.equal(state.pages[0].boxes[0].text, "Original")
})

test("unisolated extension writes fail closed in review and retain their normal direct dispatch", async () => {
  let calls = 0
  const { tools } = setup({ extraTools: [{
    name: "extension_write", category: "write", description: "Extension write", parameters: { type: "object", properties: {} },
    async run() { calls++; return { summary: "extension" } },
  }] })
  assert.equal((await tools.execute("extension_write", {})).error, "AGENT_REVIEW_TOOL_NOT_ISOLATED")
  assert.equal(calls, 0)
  tools.endReview()
  assert.equal((await tools.execute("extension_write", {})).ok, true)
  assert.equal(calls, 1)
})

test("editor inspection reports bounded layer, box-region, cleanup-mask and retouch metadata without assets", async () => {
  const { tools, state } = setup()
  const current = state.pages[0]
  current.layers = defaultLayers()
  current.layers[1].visible = false
  current.layers[1].opacity = .4
  current.originalFile = { privatePath: "/secret/original.png" }
  current.originalImage = { src: "private-original-url" }
  current.url = "private-current-url"
  current.boxes[0].cleanup = true
  current.boxes[0].cleanupRect = { x: .05, y: .1, w: .4, h: .2 }
  current.boxes[0].cleanupStrokes = [{ mode: "erase", points: [{ x: .1, y: .2 }], wand: { tolerance: 32, contiguous: true } }]
  current.boxes[0].cleanupExpand = 2
  current.boxes[0].cleanupFeather = 4
  current.retouchStrokes = [{ mode: "paint", points: [{ x: .5, y: .5 }] }, { mode: "inpaint", hidden: true, points: [{ x: .3, y: .4 }] }]
  const data = (await tools.execute("inspect_editor_state", {})).data
  assert.deepEqual(data.dimensions, { width: 800, height: 1200 })
  assert.equal(data.originalAvailable, true)
  assert.equal(data.layerLockingSupported, false)
  assert.equal(data.layers[1].locked, null)
  assert.equal(data.layers[1].visible, false)
  assert.equal(data.layers[1].opacity, .4)
  assert.equal(data.layers[1].retouchCount, 2)
  assert.deepEqual(data.selection.boxes, [{ id: "b1", region: { x: .1, y: .2, w: .3, h: .1 } }])
  assert.deepEqual(data.cleanup.boxes[0].region, current.boxes[0].cleanupRect)
  assert.equal(data.cleanup.boxes[0].maskStrokeCount, 1)
  assert.equal(data.cleanup.boxes[0].wandStrokeCount, 1)
  assert.equal(data.cleanup.boxes[0].featherPx, 4)
  assert.deepEqual(data.retouch, { total: 2, visible: 1, byMode: { paint: 1, clone: 0, inpaint: 1, erase: 0 } })
  assert.doesNotMatch(JSON.stringify(data), /private|secret|points|base64|pixels|src|url|file/i)
  assert.equal(current.layers[1].visible, false)
})

test("editor inspection is read-only, exposes implicit layers without materializing them, and validates page selectors", async () => {
  const { tools, state, calls } = setup()
  tools.endReview()
  state.pages.push(page("p2"))
  const second = await tools.execute("inspect_editor_state", { pageIndex: 2 }, { allowEdits: false, planMode: true })
  assert.equal(second.ok, true)
  assert.equal(second.data.pageIndex, 2)
  assert.equal(second.data.layers.length, 3)
  assert.equal(second.data.selection.total, 0)
  assert.equal(state.pages[1].layers, undefined)
  assert.equal(calls.checkpoint, 0)
  assert.equal(calls.render, 0)
  assert.equal(calls.commit, 0)
  for (const pageIndex of [0, -1, 1.5, "1", null, 3]) {
    assert.equal((await tools.execute("inspect_editor_state", { pageIndex })).ok, false)
  }
  assert.equal(validateToolArgs(tools.parametersOf("inspect_editor_state"), { path: "/private" }).ok, false)
  assert.equal((await tools.execute("inspect_editor_state", { path: "/private" })).ok, false)
})

test("editor inspection caps selected boxes and cleanup details while retaining exact totals", async () => {
  const { tools, state } = setup()
  state.pages[0].boxes = Array.from({ length: 30 }, (_, index) => ({ ...box(`b${index}`), cleanup: true }))
  state.selectedBoxIds = new Set(state.pages[0].boxes.map((item) => item.id))
  const { data } = await tools.execute("inspect_editor_state", {})
  assert.equal(data.selection.total, 30)
  assert.equal(data.selection.boxes.length, 12)
  assert.equal(data.selection.truncated, true)
  assert.equal(data.cleanup.total, 30)
  assert.equal(data.cleanup.boxes.length, 12)
  assert.equal(data.cleanup.truncated, true)
})

test("a staged content-aware cleanup proposes mode, expand and feather rows and applies with a frozen region", async () => {
  const { tools, state, session } = setup()
  const result = await tools.execute("update_box", { boxId: "b1", cleanupMode: "content-aware", cleanupExpand: 3, cleanupFeather: 40 })
  assert.equal(result.ok, true)
  const live = state.pages[0].boxes[0]
  assert.equal(live.cleanup, undefined, "the live box is untouched while the proposal is pending")
  assert.deepEqual(session.changes.map((change) => [change.field, change.after]), [
    ["cleanup", true], ["cleanupMode", "content-aware"], ["cleanupExpand", 3], ["cleanupFeather", 32],
  ])
  const outcome = applyAcceptedChanges({ pages: state.pages, session, projectId: "project-a" })
  assert.equal(outcome.applied.length, 4)
  assert.equal(live.cleanupMode, "content-aware")
  assert.deepEqual(live.cleanupRect, { x: .1, y: .2, w: .3, h: .1 })
  assert.equal(live.cleanupFeather, 32)
})

test("layer proposals change visibility, opacity, name and order only after review", async () => {
  const { tools, state, session } = setup()
  const result = await tools.execute("update_layer", { layerId: "layer-retouch", visible: false, opacity: .4, name: "Vá nền", move: "top" })
  assert.equal(result.ok, true, result.error)
  assert.equal(state.pages[0].layers, undefined, "the implicit live stack is not materialized by a proposal")
  const rows = session.changes.filter((change) => change.layerId === "layer-retouch")
  assert.deepEqual(rows.map((change) => [change.field, change.before, change.after]), [
    ["visible", true, false], ["opacity", 1, .4], ["name", "Cọ vẽ tay", "Vá nền"], ["position", 1, 2],
  ])
  // Moving one layer also shifts its neighbour, which is reported as its own row.
  assert.ok(session.changes.some((change) => change.layerId === "layer-text" && change.field === "position"))
  const outcome = applyAcceptedChanges({ pages: state.pages, session, projectId: "project-a" })
  assert.equal(outcome.conflicted.length, 0)
  const stack = state.pages[0].layers
  assert.deepEqual(stack.map((layer) => layer.id), ["layer-cleanup", "layer-text", "layer-retouch"])
  assert.equal(stack[2].visible, false)
  assert.equal(stack[2].opacity, .4)
  assert.equal(stack[2].name, "Vá nền")
})

test("a layer proposal conflicts with a manual layer edit made after it was staged", async () => {
  const { tools, state, session } = setup()
  state.pages[0].layers = defaultLayers()
  await tools.execute("update_layer", { layerId: "layer-cleanup", opacity: .5 })
  state.pages[0].layers[0].opacity = .8
  const outcome = applyAcceptedChanges({ pages: state.pages, session, projectId: "project-a" })
  assert.equal(outcome.applied.length, 0)
  assert.equal(outcome.conflicted.length, 1)
  assert.equal(state.pages[0].layers[0].opacity, .8)
})

test("update_layer rejects unknown layers and empty requests without a checkpoint", async () => {
  const { tools, calls } = setup()
  assert.match((await tools.execute("update_layer", { layerId: "layer-missing", visible: false })).error, /inspect_editor_state/)
  assert.match((await tools.execute("update_layer", { layerId: "layer-text" })).error, /ít nhất một thay đổi/)
  assert.equal(validateToolArgs(tools.parametersOf("update_layer"), { layerId: "layer-text", path: "/x" }).ok, false)
  assert.equal(calls.checkpoint, 0)
})

test("edit history is readable as bounded descriptors and is unavailable without a host reader", async () => {
  const entries = Array.from({ length: 25 }, (_, index) => ({
    id: `edit_${index}`, label: `Bước ${index}`, kind: "box", at: Date.UTC(2026, 0, 1, 0, index), applied: index < 23,
    snapshot: { pages: ["must not leak"] },
  }))
  const { tools } = setup({ readEditorHistory: () => entries })
  const result = await tools.execute("read_edit_history", { limit: 4 })
  assert.equal(result.ok, true)
  assert.deepEqual(result.data.entries.map((row) => [row.label, row.applied]), [
    ["Bước 21", true], ["Bước 22", true], ["Bước 23", false], ["Bước 24", false],
  ])
  assert.equal(JSON.stringify(result.data).includes("must not leak"), false)
  const { tools: bare } = setup()
  assert.equal((await bare.execute("read_edit_history", {})).ok, false)
})

test("a staged deletion still applies when the box carries fields the review does not track", async () => {
  const { tools, state, session } = setup()
  state.pages[0].boxes[0].rotation = 0
  state.pages[0].boxes[0].cleanupStrokes = []
  await tools.execute("delete_box", { boxId: "b1" })
  const outcome = applyAcceptedChanges({ pages: state.pages, session, projectId: "project-a" })
  assert.equal(outcome.conflicted.length, 0)
  assert.equal(outcome.applied.length, 1)
  assert.equal(state.pages[0].boxes.length, 0)
})
