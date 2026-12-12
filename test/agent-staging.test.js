import assert from "node:assert/strict"
import test from "node:test"
import { applyAcceptedChanges, createReviewSession, describeChange, reviewNeedsConfirmation } from "../src/agent-review.js"
import { makeBox } from "../src/canvas.js"
import { readProject, writeProject } from "../src/project.js"
import { createAgentTools, regionPath } from "../src/agent-tools.js"
import { defaultLayers, ensurePageLayers, layerLocked, removeLayer, serializeLayers, setLayerLocked, validateLayers } from "../src/layers.js"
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
  assert.equal(data.layerLockingSupported, true)
  assert.equal(data.layers[1].locked, false)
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
  tools.beginReview(createReviewSession())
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

// The project as the editor would hand it to the writer: every page carries its image file.
function savable(pages) {
  return {
    pages: pages.map((page) => ({ ...page, file: new File([Uint8Array.of(1, 2, 3)], page.name, { type: "image/png" }) })),
    queue: [],
    presets: [],
    currentPage: 0,
    fit: true,
    settings: {
      "script-text": "", "direction": "rtl", "gemini-model": "auto", "source-language": "Japanese",
      "target-language": "Vietnamese", "translation-notes": "", "translation-glossary": "",
    },
  }
}

test("a box the agent added is a complete box, so the project still saves after it is accepted", async () => {
  // The real box constructor is what the editor's own "add box" uses.
  const { tools, state, session } = setup({ makeBoxFn: makeBox })
  assert.equal((await tools.execute("create_box", { text: "Xin chào" })).ok, true)
  const outcome = applyAcceptedChanges({ pages: state.pages, session, projectId: "project-a" })
  assert.equal(outcome.applied.length, 1)
  const added = state.pages[0].boxes.at(-1)
  // The snapshot used to leave the rotation out, and the project validator requires it: every
  // later save, autosave and export of the project then failed.
  assert.equal(added.rotation, 0)
  // The fixture box predates the validator's rules; give it the fields a real box always has.
  Object.assign(state.pages[0].boxes[0], { rotation: 0, fill: true })
  assert.doesNotThrow(() => writeProject(savable(state.pages)))
  const reopened = await readProject(writeProject(savable(state.pages)))
  assert.equal(reopened.pages[0].boxes.at(-1).text, "Xin chào")
})

test("a staged deletion conflicts when the user turned the box after the proposal", async () => {
  const { tools, state, session } = setup()
  await tools.execute("delete_box", { boxId: "b1" })
  state.pages[0].boxes[0].rotation = 25
  const outcome = applyAcceptedChanges({ pages: state.pages, session, projectId: "project-a" })
  assert.equal(outcome.applied.length, 0)
  assert.equal(outcome.conflicted.length, 1)
  assert.equal(state.pages[0].boxes.length, 1, "a box edited after the review is not deleted")
})

test("update_box refuses a malformed colour and an unknown field instead of reporting success", async () => {
  const { tools, state, session, calls } = setup()
  const short = await tools.execute("update_box", { boxId: "b1", color: "#fff" })
  assert.equal(short.ok, false)
  assert.match(short.error, /#rrggbb/)
  // The agent pipeline checks every call against this schema before the tool runs.
  assert.equal(validateToolArgs(tools.parametersOf("update_box"), { boxId: "b1", colour: "#ff0000" }).ok, false)
  assert.match(validateToolArgs(tools.parametersOf("update_box"), { boxId: "b1", colour: "#ff0000" }).message, /Unknown argument "colour"/)
  assert.equal(validateToolArgs(tools.parametersOf("create_box"), { text: "ok", colour: "#ff0000" }).ok, false)
  assert.equal(state.pages[0].boxes[0].color, "#000000")
  assert.equal(session.changes.length, 0, "nothing was staged")
  assert.equal(calls.checkpoint, 0, "and no history entry was spent")

  // A well-formed colour is staged, and so is the rotation the inspector exposes (clamped to the
  // editor's range); both land on the live box once the review is accepted.
  assert.equal((await tools.execute("update_box", { boxId: "b1", color: "#1A2B3c", rotation: 400 })).ok, true)
  const staged = Object.fromEntries(session.changes.map((change) => [change.field, change.after]))
  assert.equal(staged.color, "#1A2B3c")
  assert.equal(staged.rotation, 180)
  applyAcceptedChanges({ pages: state.pages, session, projectId: "project-a" })
  assert.equal(state.pages[0].boxes[0].color, "#1A2B3c")
  assert.equal(state.pages[0].boxes[0].rotation, 180)
})

test("replace_chapter_text reports the queued lines it cannot edit instead of dropping their edits", async () => {
  const live = {
    projectId: "project-a", pageId: "p1", boxId: "b1", selectedBoxIds: new Set(["b1"]), queue: [], presets: [], layerId: "layer-retouch",
    pages: [{
      ...page(),
      boxes: [{ ...box("b1", "Motesaku đi rồi") }],
      unplaced: [{ id: "L1", text: "Motesaku ở đây" }],
    }],
  }
  const { tools, session } = setup({ state: live })
  const result = await tools.execute("replace_chapter_text", { query: "Motesaku", replacement: "Motezako", includeUnplaced: true })
  assert.equal(result.ok, true, result.error)
  // The box is staged; the queued line is not, and the model is told so instead of reading a
  // success that the apply step would not deliver.
  assert.equal(result.data.proposed.replacedItems, 1)
  assert.equal(result.data.proposed.unplacedMatches, 1)
  assert.equal(result.data.proposed.replacedOccurrences, 1)
  assert.equal(session.changes.length, 1)
  assert.equal(session.changes[0].field, "text")
  assert.equal(session.changes[0].after, "Motezako đi rồi")
  applyAcceptedChanges({ pages: live.pages, session, projectId: "project-a" })
  assert.equal(live.pages[0].boxes[0].text, "Motezako đi rồi")
  assert.equal(live.pages[0].unplaced[0].text, "Motesaku ở đây")

  // When only queued lines match, nothing is staged and no history entry is spent.
  const { tools: quiet, calls } = setup({ state: {
    ...live,
    pages: [{ ...page(), boxes: [{ ...box("b1", "Không liên quan") }], unplaced: [{ id: "L1", text: "Motesaku ở đây" }] }],
  } })
  const onlyQueued = await quiet.execute("replace_chapter_text", { query: "Motesaku", replacement: "Motezako", includeUnplaced: true })
  assert.equal(onlyQueued.ok, true)
  assert.match(onlyQueued.summary, /hàng chờ "Chưa đặt"; đặt các dòng này lên trang/)
  assert.equal(onlyQueued.data.replacedItems, 0)
  assert.equal(onlyQueued.data.unplacedMatches, 1)
  assert.equal(calls.checkpoint, 0)
})

test("a locked layer refuses the agent's edits until a reviewed change unlocks it", async () => {
  const { tools, state, session, calls } = setup()
  // The user locked the brush layer in the panel before asking the agent for help.
  const layers = ensurePageLayers(state.pages[0])
  setLayerLocked(layers[1], true)
  assert.equal((await tools.execute("inspect_editor_state", {})).data.layers[1].locked, true)
  assert.match((await tools.execute("update_layer", { layerId: "layer-retouch", opacity: .5 })).error, /đã khóa/)
  assert.match((await tools.execute("remove_layer", { layerId: "layer-retouch" })).error, /đã khóa/)
  assert.match((await tools.execute("add_retouch_stroke", { mode: "paint", color: "#ffffff", points: [{ x: .5, y: .5 }] })).error, /đã khóa/)
  assert.equal(calls.checkpoint, 0, "a refused edit spends no history entry")

  // Unlocking is itself a reviewed change: one row, applied like any other.
  assert.equal((await tools.execute("update_layer", { layerId: "layer-retouch", locked: false })).ok, true)
  assert.equal(session.changes.length, 1)
  assert.equal(session.changes[0].field, "locked")
  assert.equal(session.changes[0].before, true)
  assert.equal(session.changes[0].after, false)
  assert.equal(layerLocked(layers[1]), true, "the live layer is still locked before the review")
  applyAcceptedChanges({ pages: state.pages, session, projectId: "project-a" })
  assert.equal(layerLocked(layers[1]), false)

  // Once unlocked the same edits go through.
  const { tools: open, session: next } = setup()
  assert.equal((await open.execute("update_layer", { layerId: "layer-retouch", opacity: .5 })).ok, true)
  assert.equal((await open.execute("update_layer", { layerId: "layer-retouch", locked: true })).ok, true)
  applyAcceptedChanges({ pages: state.pages, session: next, projectId: "project-a" })
  assert.equal(layerLocked(layers[1]), true, "the agent can lock a layer through the review")
  assert.equal(layers[1].opacity, .5)
})

test("a change staged on a layer conflicts when the user locks that layer afterwards", async () => {
  const { tools, state, session } = setup()
  await tools.execute("update_layer", { layerId: "layer-retouch", name: "Cọ AI" })
  setLayerLocked(ensurePageLayers(state.pages[0])[1], true)
  const outcome = applyAcceptedChanges({ pages: state.pages, session, projectId: "project-a" })
  assert.equal(outcome.applied.length, 0)
  assert.equal(outcome.conflicted.length, 1)
  assert.equal(ensurePageLayers(state.pages[0])[1].name, "Cọ vẽ tay", "the rename is not written onto a layer the user just locked")
})

test("add_layer only adds a background or text layer when the page has none", async () => {
  const { tools, state } = setup()
  assert.match((await tools.execute("add_layer", { kind: "text" })).error, /đã có lớp text/)
  assert.match((await tools.execute("add_layer", { kind: "cleanup" })).error, /đã có lớp cleanup/)
  assert.equal(ensurePageLayers(state.pages[0]).length, 3, "nothing was added")
  // Removing the text layer in the panel (the stack keeps a brush layer) makes adding one back
  // valid on the next turn; a review never re-reads the live stack in the middle of a turn.
  removeLayer(state.pages[0], "layer-text")
  tools.endReview()
  tools.beginReview(createReviewSession())
  assert.equal((await tools.execute("add_layer", { kind: "text" })).ok, true)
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

test("run_ocr reads lines through the host pipeline, maps regions and flags overlapping boxes", async () => {
  const requests = []
  const { tools, state, calls } = setup({
    runOcr: async (request) => {
      requests.push(request)
      return { language: "jpn", lines: [
        { text: "こんにちは", confidence: 91.4, box: [100, 200, 400, 300] },
        { text: "  ", box: [0, 0, 10, 10] },
        { text: "ドン", box: [700, 800, 900, 950] },
      ] }
    },
  })
  const result = await tools.execute("run_ocr", { boxId: "b1", layout: "vertical", language: "jpn_vert" })
  assert.equal(result.ok, true, result.error)
  assert.deepEqual(requests[0].region, { x: .1, y: .2, w: .3, h: .1 })
  assert.equal(requests[0].psm, 5)
  assert.equal(requests[0].language, "jpn_vert")
  assert.equal(requests[0].page, state.pages[0].image ? requests[0].page : null)
  assert.equal(result.data.total, 2)
  assert.deepEqual(result.data.lines[0], { text: "こんにちは", region: { x: .1, y: .2, w: .3, h: .1 }, confidence: 91, overlapsBoxId: "b1" })
  assert.equal(result.data.lines[1].overlapsBoxId, undefined)
  assert.equal(calls.checkpoint, 0, "OCR never writes to the project")
})

test("run_ocr is hidden without a host and reports a stable reason when OCR is unavailable", async () => {
  const { tools: bare } = setup()
  assert.equal(bare.definitions().some(({ name }) => name === "run_ocr"), false)
  const { tools } = setup({ runOcr: async () => { throw new Error("OCR_UNAVAILABLE") } })
  assert.match((await tools.execute("run_ocr", {})).error, /bản Desktop/)
  assert.match((await tools.execute("run_ocr", { region: { x: .9, y: 0, w: .5, h: .5 } })).error, /region/)
})

test("a staged retouch stroke is reviewed, applied without its proposal id and rejected when invalid", async () => {
  const { tools, state, session } = setup()
  const result = await tools.execute("add_retouch_stroke", { mode: "inpaint", region: { x: .1, y: .2, w: .3, h: .1 }, sizePx: 40 })
  assert.equal(result.ok, true, result.error)
  assert.equal(state.pages[0].retouchStrokes, undefined, "the live page has no stroke until it is applied")
  const row = session.changes.find((change) => change.kind === "stroke")
  assert.equal(row.after.mode, "inpaint")
  assert.ok(row.after.points.length >= 2)
  assert.ok(row.after.points.every(({ x, y }) => x >= .1 && x <= .4 && y >= .2 && y <= .3))
  assert.equal(row.after.proposalId, undefined)
  const outcome = applyAcceptedChanges({ pages: state.pages, session, projectId: "project-a" })
  assert.equal(outcome.conflicted.length, 0)
  const [stroke] = state.pages[0].retouchStrokes
  assert.equal(stroke.mode, "inpaint")
  assert.equal(stroke.layerId, "layer-retouch")
  assert.equal("proposalId" in stroke, false)
  assert.match((await tools.execute("add_retouch_stroke", { mode: "paint", points: [{ x: .5, y: .5 }] })).error, /color/)
  assert.match((await tools.execute("add_retouch_stroke", { mode: "inpaint" })).error, /points/)
})

test("a stroke into a layer added in the same turn applies after the layer, and alone it conflicts", async () => {
  const { tools, state, session } = setup()
  const added = await tools.execute("add_layer", { kind: "retouch", name: "Vá nền AI" })
  assert.equal(added.ok, true, added.error)
  const layerId = added.data.proposed.layerId
  assert.equal((await tools.execute("add_retouch_stroke", { mode: "paint", color: "#ffffff", points: [{ x: .2, y: .2 }], layerId })).ok, true)
  const layerRow = session.changes.find((change) => change.kind === "layerAdded")
  const strokeRow = session.changes.find((change) => change.kind === "stroke")
  assert.equal(layerRow.after.index, 2, "a retouch layer lands just below the text layer")
  assert.equal(session.changes.some((change) => change.kind === "layer" && change.field === "position"), false)
  const alone = applyAcceptedChanges({ pages: state.pages, session, ids: [strokeRow.id], rejectOthers: false, projectId: "project-a" })
  assert.equal(alone.conflicted.length, 1, "the stroke needs its layer")
  const both = applyAcceptedChanges({ pages: state.pages, session, ids: [layerRow.id, strokeRow.id], projectId: "project-a" })
  assert.equal(both.applied.length, 2)
  assert.deepEqual(state.pages[0].layers.map((layer) => layer.id), ["layer-cleanup", "layer-retouch", layerId, "layer-text"])
  assert.equal(state.pages[0].retouchStrokes[0].layerId, layerId)
})

test("removing a layer needs confirmation and conflicts once the user paints into it", async () => {
  const { tools, state, session } = setup()
  assert.equal(tools.requiresApproval("remove_layer", { layerId: "layer-retouch" }), true)
  assert.equal((await tools.execute("remove_layer", { layerId: "layer-retouch" })).ok, true)
  const row = session.changes.find((change) => change.kind === "layerRemoved")
  assert.deepEqual(reviewNeedsConfirmation([row]), { required: true, count: 1, pages: 1, boxes: 0, removals: 1 })
  state.pages[0].retouchStrokes = [{ mode: "erase", size: .01, points: [{ x: .5, y: .5 }], layerId: "layer-retouch" }]
  const outcome = applyAcceptedChanges({ pages: state.pages, session, projectId: "project-a" })
  assert.equal(outcome.conflicted.length, 1)
  assert.equal(state.pages[0].retouchStrokes.length, 1, "the manual stroke survives")
})

test("undo_last_ai_apply is a direct write that always asks first and reports the host outcome", async () => {
  const decisions = []
  let outcome = { ok: true, count: 3 }
  const undos = []
  const { tools, session } = setup({
    undoLastAiApply: () => { undos.push(true); return outcome },
    onApproveTool: async ({ name }) => { decisions.push(name); return { approved: decisions.length !== 2 } },
  })
  const done = await tools.execute("undo_last_ai_apply", {})
  assert.equal(done.ok, true, done.error)
  assert.equal(done.data.undone, 3)
  assert.equal(session.changes.length, 0, "an undo is never staged as a proposal")
  const refused = await tools.execute("undo_last_ai_apply", {})
  assert.equal(refused.ok, false)
  assert.equal(undos.length, 1, "a declined approval never reaches the host")
  outcome = { ok: false, reason: "UNDO_REFUSED" }
  assert.match((await tools.execute("undo_last_ai_apply", {})).error, /chỉnh sửa khác/)
  assert.equal((await tools.execute("undo_last_ai_apply", {}, { allowEdits: false })).ok, false)
  assert.deepEqual(decisions, ["undo_last_ai_apply", "undo_last_ai_apply", "undo_last_ai_apply"])
})

test("regionPath covers the rectangle from top to bottom edge, or refuses instead of truncating", () => {
  const path = regionPath({ x: .2, y: .3, w: .4, h: .2 }, .05, .05)
  assert.ok(path.length >= 4 && path.length <= 200)
  assert.ok(path.every(({ x, y }) => x >= .2 && x <= .6 && y >= .3 && y <= .5))
  const rows = [...new Set(path.map(({ y }) => y))]
  assert.ok(Math.abs(rows[0] - .325) < 1e-9 && Math.abs(rows.at(-1) - .475) < 1e-9, "first and last rows sit one brush radius inside the edges")
  assert.ok(rows.every((row, index) => index === 0 || row - rows[index - 1] <= .05 * .7 + 1e-9), "no gap wider than the brush overlap")
  assert.equal(regionPath({ x: .9, y: 0, w: .5, h: .1 }, .05, .05), null)
  // A tall region with a tiny brush would need more than 200 points: refused, never half-painted.
  assert.equal(regionPath({ x: 0, y: 0, w: 1, h: 1 }, .0001, .0001), null)
})

test("add_retouch_stroke refuses a region too tall for its brush rather than covering only the top", async () => {
  const { tools, state, session } = setup()
  state.pages[0].image = { naturalWidth: 800, naturalHeight: 6000 }
  const result = await tools.execute("add_retouch_stroke", { mode: "inpaint", region: { x: .1, y: .1, w: .8, h: .8 }, sizePx: 24 })
  assert.equal(result.ok, false)
  assert.match(result.error, /cỡ cọ/)
  assert.equal(session.changes.length, 0)
})

test("layer names with control characters are cleaned so the project stays savable", async () => {
  const { tools, state, session } = setup()
  const added = await tools.execute("add_layer", { kind: "retouch", name: "Dòng 1\nDòng 2" })
  assert.equal(added.ok, true, added.error)
  assert.equal(added.data.proposed.name, "Dòng 1 Dòng 2")
  await tools.execute("update_layer", { layerId: "layer-text", name: "Chữ\tdịch" })
  applyAcceptedChanges({ pages: state.pages, session, projectId: "project-a" })
  assert.deepEqual(state.pages[0].layers.map((layer) => layer.name).filter((name) => /[\u0000-\u001f]/.test(name)), [])
  assert.equal(validateLayers(serializeLayers(state.pages[0].layers)) !== null, true)
})

test("renaming a staged new layer updates the name its review row shows", async () => {
  const { tools, session } = setup()
  const added = await tools.execute("add_layer", { kind: "retouch", name: "First" })
  await tools.execute("update_layer", { layerId: added.data.proposed.layerId, name: "Renamed" })
  const row = session.changes.find((change) => change.kind === "layerAdded")
  assert.equal(row.after.name, "Renamed")
  assert.match(describeChange(row), /Thêm lớp "Renamed"/)
})


test("harness image inspection previews a tone effect without editing the source or review", async (t) => {
  const previous = globalThis.document
  t.after(() => { globalThis.document = previous })
  const original = Uint8ClampedArray.of(64, 128, 192, 255)
  let encodedPixels
  globalThis.document = { createElement: () => ({
    getContext: () => ({
      drawImage() { encodedPixels = original.slice() },
      getImageData() { return { data: encodedPixels.slice() } },
      putImageData({ data }) { encodedPixels = data },
    }),
    toDataURL: () => `data:image/jpeg;base64,${Buffer.from(encodedPixels).toString("base64")}`,
  }) }
  const { state, tools, session } = setup()
  const source = state.pages[0].image
  const preview = await tools.execute("inspect_page_image", { toneMode: "posterize", posterizeLevels: 2 })
  assert.equal(preview.ok, true)
  assert.deepEqual([...Buffer.from(preview.attachment.base64, "base64")], [0, 255, 255, 255])
  assert.deepEqual(preview.data.tone, { mode: "posterize", posterizeLevels: 2 })
  assert.equal((await tools.execute("inspect_page_image", { toneMode: "posterize", posterizeLevels: 1 })).ok, false)
  const plain = await tools.execute("inspect_page_image", {})
  assert.deepEqual([...Buffer.from(plain.attachment.base64, "base64")], [...original])
  assert.equal(state.pages[0].image, source)
  assert.equal(session.changes.length, 0)
})

test("Ask, Plan and targetless Edit cannot advertise or dispatch writes, including direct undo", async () => {
  let approvals = 0
  const { tools, session } = setup({
    onApproveTool: () => { approvals++; return { approved: true } },
    undoLastAiApply: () => ({ ok: true, count: 1 }),
  })
  for (const mode of ["ask", "plan", "edit"]) {
    tools.beginReview(session, { mode })
    assert.ok(tools.definitions().every(tool => tools.categoryOf(tool.name) !== "write"))
    for (const name of ["undo_last_ai_apply", "delete_box"]) {
      assert.equal((await tools.execute(name, { boxId: "b1" }, { allowEdits: true })).ok, false)
    }
  }
  assert.equal(approvals, 0)
  assert.equal(session.changes.length, 0)
})

test("the review freezes page and selection defaults before the first tool runs", async () => {
  const { tools, state } = setup()
  state.pages.push(page("p2"))
  state.pageId = "p2"
  state.boxId = null
  state.selectedBoxIds.clear()
  const result = await tools.execute("inspect_editor_state", {})
  assert.equal(result.data.selection.total, 1)
  assert.equal(tools.getRuntimeSnapshot().currentPageIndex, 1)
  assert.equal(state.pageId, "p2")
})

test("scoped definitions and dispatch reject stale targets and do not follow external scope mutations", async () => {
  const { tools, state, session } = setup()
  const scope = { pages: { p1: ["b1"] } }
  tools.beginReview(session, { scope })
  scope.pages.p1 = null
  const names = () => tools.definitions().map(tool => tool.name)
  assert.ok(names().includes("update_box"))
  for (const name of ["create_box", "add_layer", "replace_chapter_text", "update_glossary"]) {
    assert.equal(names().includes(name), false)
    assert.equal((await tools.execute(name, {})).ok, false)
  }
  tools.getRuntimeSnapshot()
  state.pages[0].boxes = []
  assert.equal(names().includes("update_box"), false)
  assert.equal((await tools.execute("update_box", { boxId: "b1", text: "bad" })).ok, false)
  assert.equal(session.changes.length, 0)
  switchProject(state)
  assert.deepEqual(names(), [])
})

test("scoped undo needs an in-scope batch both before and after the approval wait", async () => {
  let allowed = false
  let approvals = 0
  let undos = 0
  const scope = { pages: { p1: ["b1"] } }
  const { tools, session } = setup({
    canUndoAiApply: target => { assert.deepEqual(target, scope); return allowed },
    undoLastAiApply: () => { undos++; return { ok: true, count: 1 } },
    onApproveTool: () => { approvals++; allowed = approvals > 1; return { approved: true } },
  })
  tools.beginReview(session, { scope })
  const name = "undo_last_ai_apply"
  const advertised = () => tools.definitions().some(tool => tool.name === name)
  assert.equal(advertised(), false)
  assert.equal((await tools.execute(name, {})).ok, false)
  assert.equal(approvals, 0)
  allowed = true
  assert.equal(advertised(), true)
  assert.equal(tools.needsApproval(name, {}), true)
  assert.equal((await tools.execute(name, {})).ok, false)
  assert.equal(undos, 0)
  allowed = true
  assert.equal((await tools.execute(name, {})).ok, true)
  assert.equal(undos, 1)
})

test("a queued turn keeps its captured selection instead of the live selection at dispatch", async () => {
  const { tools, state, session } = setup()
  state.pages.push(page("p2"))
  state.pages[1].boxes.push(box("b2"))
  state.presets.push({ name: "Large", style: { size: 40 } })
  const selection = { pageId: "p2", boxId: "b2", selectedBoxIds: ["b1", "b2"], layerId: "layer-retouch" }
  const scope = { pages: { p2: ["b1", "b2"] } }
  tools.beginReview(session, { mode: "edit", selection, scope })
  Object.assign(selection, { pageId: "p1", boxId: "b1", layerId: null })
  selection.selectedBoxIds.length = 0
  state.layerId = null
  assert.equal(tools.getRuntimeSnapshot().currentPageIndex, 2)
  const { data } = await tools.execute("inspect_editor_state", {})
  assert.equal(data.pageId, "p2")
  assert.equal(data.selection.total, 2)
  assert.equal(data.layers.find(layer => layer.active)?.id, "layer-retouch")
  const result = await tools.execute("apply_style_preset", { presetName: "Large", scope: "box" })
  assert.equal(result.ok, true)
  assert.ok(session.changes.some(change => change.field === "size" && change.after === 40))
  assert.ok(session.changes.every(change => change.pageId === "p2" && change.boxId === "b2"))
  assert.equal(state.pageId, "p1")
})

test("scoped undo is hidden without a host check and a switched project invalidates approval", async () => {
  let undos = 0
  const { tools, session, state } = setup({
    undoLastAiApply: () => { undos++; return { ok: true, count: 1 } },
    onApproveTool: () => { switchProject(state); return { approved: true } },
  })
  const name = "undo_last_ai_apply"
  tools.beginReview(session, { scope: { pages: { p1: null } } })
  assert.equal(tools.definitions().some(tool => tool.name === name), false)
  assert.equal((await tools.execute(name, {})).ok, false)
  tools.endReview()
  assert.equal((await tools.execute(name, {})).error, changedProject)
  assert.equal(undos, 0)
})

test("chapter tools require explicit chapter scope even on a one-page project", async () => {
  const { tools, state, session } = setup()
  const name = "replace_chapter_text"
  const scope = { pages: { p1: null } }
  const advertised = () => tools.definitions().some(tool => tool.name === name)
  tools.beginReview(session, { scope })
  assert.equal(advertised(), false)
  assert.equal((await tools.execute(name, { query: "Original", replacement: "New" })).ok, false)
  tools.beginReview(session, { scope: { ...scope, chapter: true } })
  assert.equal(advertised(), true)
  assert.equal((await tools.execute(name, { query: "Original", replacement: "New" })).ok, true)
  state.pages.push(page("p2"))
  assert.equal(advertised(), false)
})
