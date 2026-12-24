import assert from "node:assert/strict"
import test from "node:test"
import {
  applyAcceptedChanges,
  buildReviewPreview,
  changeWithinScope,
  clonePagesForDraft,
  createReviewSession,
  describeChange,
  diffGlossaryChange,
  diffPages,
  explainNoChanges,
  groupChangesByPage,
  isRejectedChange,
  recordRejections,
  rejectChanges,
  reviewActionLabel,
  reviewNeedsConfirmation,
  textChangeOf,
} from "../src/agent-review.js"
import { createAgentTools } from "../src/agent-tools.js"
import { runAgentTurn } from "../src/agent-harness.js"
import { loadProjectRejections, saveProjectRejections } from "../src/chat-storage.js"
import { defaultLayers } from "../src/layers.js"

function makePage(text = "Cũ") {
  return {
    id: "p1",
    name: "01.png",
    image: { naturalWidth: 800, naturalHeight: 1200 },
    boxes: [
      { id: "b1", text, x: 0.1, y: 0.1, w: 0.3, h: 0.1, size: 24, font: "Arial", color: "#000000", align: "center" },
      { id: "b2", text: "Xoá đi", x: 0.5, y: 0.5, w: 0.2, h: 0.1, size: 24, font: "Arial", color: "#000000", align: "center" },
    ],
    unplaced: [],
  }
}

function makeTools(state, page, overrides = {}) {
  const calls = { checkpoint: 0, render: 0, commit: 0 }
  const tools = createAgentTools({
    state,
    byId: () => null,
    selectedPage: () => page,
    selectedIndex: () => 0,
    checkpoint: () => { calls.checkpoint++ },
    render: () => { calls.render++ },
    commitLiveForm: () => { calls.commit++ },
    makeBoxFn: (_page, rect, text) => ({ id: "b9", ...rect, text, size: 20, font: "Arial", color: "#171717" }),
    ...overrides,
  })
  return { tools, calls }
}

function memoryStorage() {
  const map = new Map()
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
  }
}

const idOf = (session, field) => session.changes.find((change) => change.field === field)?.id

test("diffPages reports one change per field with before/after and the box it belongs to", () => {
  const live = makePage()
  const draft = clonePagesForDraft([live])
  draft[0].boxes[0].text = "Mới"
  draft[0].boxes[0].size = 32
  draft[0].boxes.splice(1, 1)
  draft[0].boxes.push({ id: "b3", text: "Thêm", x: 0.2, y: 0.2, w: 0.1, h: 0.1, size: 20, font: "Arial", color: "#000000" })

  const changes = diffPages([live], draft, { toolName: "update_box", toolCallId: "c1" })

  const text = changes.find((change) => change.field === "text")
  assert.equal(text.kind, "modified")
  assert.equal(text.pageIndex, 1)
  assert.equal(text.boxId, "b1")
  assert.equal(text.before, "Cũ")
  assert.equal(text.after, "Mới")
  assert.equal(text.toolName, "update_box")

  const size = changes.find((change) => change.field === "size")
  assert.equal(size.before, 24)
  assert.equal(size.after, 32)

  assert.ok(changes.some((change) => change.kind === "removed" && change.boxId === "b2"))
  const added = changes.find((change) => change.kind === "added")
  assert.equal(added.boxId, "b3")
  assert.equal(added.after.text, "Thêm")
  assert.match(describeChange(text), /Tr\.1 · Nội dung: Cũ → Mới/)
  assert.match(describeChange(added), /Thêm khung "Thêm"/)
})

test("a review session accepts part of a turn and leaves the rejected fields untouched", () => {
  const live = makePage()
  const draft = clonePagesForDraft([live])
  draft[0].boxes[0].text = "Mới"
  draft[0].boxes[0].size = 32
  const session = createReviewSession()
  session.add(diffPages([live], draft))

  const outcome = applyAcceptedChanges({ pages: [live], session, ids: [idOf(session, "text")] })

  assert.equal(outcome.applied.length, 1)
  assert.equal(outcome.rejected.length, 1)
  assert.equal(live.boxes[0].text, "Mới")
  assert.equal(live.boxes[0].size, 24, "rejected change keeps the live value")
  assert.equal(session.summary().applied, 1)
  assert.equal(session.summary().rejected, 1)
  assert.equal(reviewActionLabel(outcome.applied, outcome.rejected), "Chấp nhận 1/2 thay đổi từ Trợ lý AI")
})

test("two tool calls that reuse a call id still stage distinct, separately reviewable changes", () => {
  const live = makePage()
  const first = clonePagesForDraft([live])
  first[0].boxes[0].text = "Mới"
  const second = clonePagesForDraft([live])
  second[0].boxes[0].size = 32
  const session = createReviewSession()
  session.add(diffPages([live], first, { toolName: "update_box", toolCallId: "gem_1_1700000000000" }))
  session.add(diffPages([live], second, { toolName: "update_box", toolCallId: "gem_1_1700000000000" }))

  const ids = session.changes.map((change) => change.id)
  assert.equal(new Set(ids).size, 2, "each change keeps its own id")
  const outcome = applyAcceptedChanges({ pages: [live], session, ids: [ids[0]] })
  assert.equal(outcome.applied.length, 1)
  assert.equal(live.boxes[0].text, "Mới")
  assert.equal(live.boxes[0].size, 24, "only the accepted change is applied")
})

test("an accepted turn applies as one step and an untouched box survives rejection", () => {
  const live = makePage()
  const draft = clonePagesForDraft([live])
  draft[0].boxes[0].text = "Mới"
  draft[0].boxes.push({ id: "b3", text: "Thêm", size: 20, font: "Arial", color: "#000000" })
  const session = createReviewSession()
  session.add(diffPages([live], draft))

  const rejectedFirst = applyAcceptedChanges({ pages: [live], session, ids: [] })
  assert.equal(rejectedFirst.applied.length, 0)
  assert.equal(live.boxes.length, 2)
  assert.equal(live.boxes[0].text, "Cũ")

  const applied = applyAcceptedChanges({ pages: [live], session, ids: session.changes.map((change) => change.id) })
  assert.equal(applied.applied.length, 2)
  assert.equal(live.boxes[0].text, "Mới")
  assert.equal(live.boxes.length, 3)
  assert.equal(session.summary().applied, 2)
})

test("rejection memory blocks the same proposal and allows a different one", () => {
  const rejected = { kind: "modified", pageId: "p1", boxId: "b1", field: "text", before: "Cũ", after: "Mới" }
  const log = recordRejections([], [rejected])

  assert.equal(isRejectedChange(log, rejected), true)
  assert.equal(isRejectedChange(log, { ...rejected, after: "Khác" }), false)
  assert.equal(isRejectedChange(log, { ...rejected, boxId: "b2" }), false)
  assert.equal(log.length, 1)

  recordRejections(log, [rejected])
  assert.equal(log.length, 1, "the same proposal is not recorded twice")
})

test("a staged write tool never mutates live state, never checkpoints and never renders", async () => {
  const page = makePage()
  const state = { pages: [page], presets: [], pageId: "p1", boxId: "b1", selectedBoxIds: new Set(["b1"]), queue: [] }
  const { tools, calls } = makeTools(state, page)
  const session = createReviewSession()
  tools.beginReview(session)

  const result = await tools.execute("update_box", { boxId: "b1", text: "Mới", size: 32 }, { callId: "c1" })

  assert.equal(result.ok, true)
  assert.match(result.summary, /chờ duyệt/)
  assert.equal(page.boxes[0].text, "Cũ", "live text waits for approval")
  assert.equal(page.boxes[0].size, 24, "live style waits for approval")
  assert.equal(calls.checkpoint, 0, "no history entry before approval")
  assert.equal(calls.render, 0, "the draft is never painted")
  assert.equal(calls.commit, 1, "the open form is committed once, before the draft is taken")
  assert.equal(session.summary().pending, 2)
  assert.match(result.modelText, /CHƯA áp dụng/)

  const outcome = applyAcceptedChanges({ pages: state.pages, session, ids: session.changes.map((c) => c.id) })
  assert.equal(outcome.applied.length, 2)
  assert.equal(page.boxes[0].text, "Mới")
  assert.equal(page.boxes[0].size, 32)
})

test("a change rejected in an earlier turn is flagged instead of being applied again", async () => {
  const page = makePage()
  const state = { pages: [page], presets: [], pageId: "p1", boxId: "b1", selectedBoxIds: new Set(["b1"]), queue: [] }
  const { tools } = makeTools(state, page)

  const first = createReviewSession()
  tools.beginReview(first)
  await tools.execute("update_box", { boxId: "b1", text: "Mới" })
  const rejected = applyAcceptedChanges({ pages: state.pages, session: first, ids: [] }).rejected
  tools.endReview()
  const log = recordRejections([], rejected)
  assert.equal(page.boxes[0].text, "Cũ")

  const second = createReviewSession()
  tools.beginReview(second, { rejections: log })
  const again = await tools.execute("update_box", { boxId: "b1", text: "Mới" })
  assert.equal(second.changes.length, 1)
  assert.equal(second.changes[0].blocked, true)
  assert.match(again.summary, /đã bị từ chối trước đó/)
  assert.match(again.modelText, /trùng với thay đổi người dùng đã từ chối/)
  assert.equal(page.boxes[0].text, "Cũ")

  // A different replacement is a new proposal and is staged normally.
  const third = createReviewSession()
  tools.beginReview(third, { rejections: log })
  await tools.execute("update_box", { boxId: "b1", text: "Khác" })
  assert.equal(third.changes[0].blocked, false)
  tools.endReview()
})

test("glossary edits are staged as one change and only written on acceptance", async () => {
  const page = makePage()
  const state = { pages: [page], presets: [], pageId: "p1", boxId: "b1", selectedBoxIds: new Set(["b1"]), queue: [] }
  const field = { id: "translation-glossary", value: "五条悟 = Gojo", dispatchEvent() { field.dispatched = true } }
  const { tools } = makeTools(state, page, { byId: (id) => (id === "translation-glossary" ? field : null) })
  const session = createReviewSession()
  tools.beginReview(session)

  const result = await tools.execute("update_glossary", { entries: ["夏油 = Geto"] })

  assert.equal(result.ok, true)
  assert.equal(field.value, "五条悟 = Gojo", "the field waits for approval")
  assert.equal(field.dispatched, undefined, "no live input event while staging")
  assert.equal(session.changes.length, 1)
  assert.equal(session.changes[0].kind, "glossary")
  assert.match(session.changes[0].after, /Geto/)

  applyAcceptedChanges({ pages: state.pages, session, ids: session.changes.map((c) => c.id), glossaryField: field })
  assert.match(field.value, /Geto/)
  assert.equal(field.dispatched, true)
})

test("runAgentTurn stages tool edits instead of applying them", async (t) => {
  const originalFetch = globalThis.fetch
  const page = makePage()
  const state = { pages: [page], presets: [], pageId: "p1", boxId: "b1", selectedBoxIds: new Set(["b1"]), queue: [] }
  const { tools } = makeTools(state, page)
  const session = createReviewSession()
  tools.beginReview(session)

  let call = 0
  globalThis.fetch = async () => {
    call++
    if (call === 1) {
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [{
            message: {
              content: null,
              tool_calls: [{
                id: "call_1",
                type: "function",
                function: { name: "update_box", arguments: JSON.stringify({ boxId: "b1", text: "Mới" }) },
              }],
            },
          }],
        }),
      }
    }
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content: "Đã đề xuất thay đổi." } }] }) }
  }
  t.after(() => { globalThis.fetch = originalFetch })

  const result = await runAgentTurn({
    userMessage: "Đổi lời thoại khung 1",
    settings: { provider: "openai", baseUrl: "http://localhost:11434/v1", llmModel: "qwen2.5:7b" },
    tools,
  })

  assert.equal(result.editsMade, 1)
  assert.equal(page.boxes[0].text, "Cũ", "the turn applied nothing")
  assert.equal(session.summary().pending, 1)
  assert.match(session.changes[0].before, /Cũ/)
  tools.endReview()
})

test("a turn that changes nothing always names a reason", () => {
  assert.match(explainNoChanges({ planMode: true }), /Chế độ Kế hoạch/)
  assert.match(explainNoChanges({ allowEdits: false }), /Chế độ Hỏi \(Ask\) chỉ đọc/)
  assert.match(explainNoChanges({ writeCalls: 0 }), /không gọi công cụ ghi nào/)
  assert.match(explainNoChanges({ writeCalls: 1 }), /không tạo ra khác biệt/)
  assert.match(explainNoChanges({ blocked: 2 }), /2 thay đổi trùng/)
  assert.match(explainNoChanges({ budgetBlocked: true, writeCalls: 0 }), /hạn mức chi phí/)
  assert.match(explainNoChanges({}), /không có thay đổi nào được áp dụng/i)
})

test("rejections persist per project so a reopened project still remembers them", () => {
  const storage = memoryStorage()
  const log = recordRejections([], [{ kind: "modified", pageId: "p1", boxId: "b1", field: "text", after: "Mới" }])

  assert.equal(saveProjectRejections("proj-1", log, storage), true)
  const restored = loadProjectRejections("proj-1", storage)
  assert.equal(restored.length, 1)
  assert.equal(restored[0].key, "p1|b1|text|modified")
  assert.equal(isRejectedChange(restored, { pageId: "p1", boxId: "b1", field: "text", kind: "modified", after: "Mới" }), true)
  assert.deepEqual(loadProjectRejections("proj-2", storage), [])

  saveProjectRejections("proj-1", [], storage)
  assert.deepEqual(loadProjectRejections("proj-1", storage), [])
})

test("a diff with no visible change stays empty and the glossary diff ignores untouched text", () => {
  const live = makePage()
  const draft = clonePagesForDraft([live])
  assert.deepEqual(diffPages([live], draft), [])
  assert.equal(diffGlossaryChange("a = b", "a = b"), null)
  assert.equal(diffGlossaryChange("a = b", "a = b\nc = d").kind, "glossary")
})

test("a staged font never teaches the picker a family the user has not accepted (#review)", async () => {
  const page = makePage()
  const state = { pages: [page], presets: [], pageId: "p1", boxId: "b1", selectedBoxIds: new Set(["b1"]), queue: [] }
  const registered = []
  const rendered = []
  const { tools } = makeTools(state, page, {
    registerFontName: (name) => { registered.push(name); return name.trim().slice(0, 80) },
    renderFontOptions: () => { rendered.push("options") },
  })

  // Staged: the draft box takes the family, the live picker stays as it was.
  const session = createReviewSession()
  tools.beginReview(session)
  const staged = await tools.execute("update_box", { boxId: "b1", font: "Be Vietnam Pro" }, { callId: "c1" })
  assert.equal(staged.ok, true)
  assert.deepEqual(registered, [], "a rejected suggestion must not leave its font in the picker")
  assert.deepEqual(rendered, [])
  assert.equal(session.summary().pending, 1)

  // Accepted, the same call registers it because the box is now part of the project.
  tools.endReview()
  const direct = await tools.execute("update_box", { boxId: "b1", font: "Be Vietnam Pro" }, { callId: "c2" })
  assert.equal(direct.ok, true)
  assert.deepEqual(registered, ["Be Vietnam Pro"])
  assert.equal(page.boxes[0].font, "Be Vietnam Pro")
})

test("an Edit-mode scope rejects a staged write that leaves the chosen boxes", async () => {
  const page = makePage()
  const state = { pages: [page], presets: [], pageId: "p1", boxId: "b1", selectedBoxIds: new Set(["b1"]), queue: [] }
  const { tools } = makeTools(state, page)
  const session = createReviewSession()
  tools.beginReview(session, { scope: { pages: { p1: ["b1"] }, glossary: false } })

  const inside = await tools.execute("update_box", { boxId: "b1", text: "Mới" }, { callId: "c1" })
  assert.equal(inside.ok, true)
  assert.equal(session.summary().pending, 1)

  const outside = await tools.execute("update_box", { boxId: "b2", text: "Ngoài phạm vi" }, { callId: "c2" })
  assert.equal(outside.ok, false)
  assert.match(outside.error, /ngoài phạm vi/)
  assert.equal(session.summary().total, 1, "nothing outside the scope is staged")
  assert.equal(page.boxes[1].text, "Xoá đi", "the live page is untouched")

  const deleted = await tools.execute("delete_box", { boxId: "b2" }, { callId: "c3" })
  assert.equal(deleted.ok, false)

  tools.endReview()
  const free = createReviewSession()
  tools.beginReview(free)
  const unrestricted = await tools.execute("update_box", { boxId: "b2", text: "Tự do" }, { callId: "c4" })
  assert.equal(unrestricted.ok, true, "ending the review drops the scope")
})

test("scope, confirmation and grouping helpers describe the review honestly", () => {
  const scope = { pages: { p1: ["b1"], p2: null }, glossary: false }
  assert.equal(changeWithinScope(null, { pageId: "x" }), true)
  assert.equal(changeWithinScope(scope, { kind: "modified", pageId: "p1", boxId: "b1" }), true)
  assert.equal(changeWithinScope(scope, { kind: "modified", pageId: "p1", boxId: "b2" }), false)
  assert.equal(changeWithinScope(scope, { kind: "added", pageId: "p1", boxId: "b9" }), false)
  assert.equal(changeWithinScope(scope, { kind: "added", pageId: "p2", boxId: "b9" }), true)
  assert.equal(changeWithinScope(scope, { kind: "glossary" }), false)
  assert.equal(changeWithinScope({ ...scope, glossary: true }, { kind: "glossary" }), true)

  const many = Array.from({ length: 21 }, (_, index) => ({ kind: "modified", pageId: `p${index % 3}`, boxId: `b${index}` }))
  assert.deepEqual(reviewNeedsConfirmation(many), { required: true, count: 21, pages: 3, boxes: 21, removals: 0 })
  assert.equal(reviewNeedsConfirmation(many.slice(0, 5)).required, false)
  assert.equal(reviewNeedsConfirmation([{ kind: "removed", pageId: "p1", boxId: "b1" }]).required, true, "a deletion always asks")

  const groups = groupChangesByPage([
    { kind: "glossary", pageId: "" },
    { kind: "modified", pageId: "p2", pageIndex: 2 },
    { kind: "modified", pageId: "p1", pageIndex: 1 },
    { kind: "added", pageId: "p2", pageIndex: 2 },
  ])
  assert.deepEqual(groups.map((group) => [group.key, group.changes.length]), [["p1", 1], ["p2", 2], ["glossary", 1]])

  assert.deepEqual(textChangeOf({ kind: "modified", field: "text", before: "Cũ", after: "Mới" }), { before: "Cũ", after: "Mới" })
  assert.deepEqual(textChangeOf({ kind: "removed", before: { text: "Xoá" } }), { before: "Xoá", after: "" })
  assert.equal(textChangeOf({ kind: "modified", field: "size", before: 1, after: 2 }), null)
})

test("a partial accept leaves the other rows open and reject marks only the chosen rows", () => {
  const page = makePage()
  const session = createReviewSession()
  session.add([
    { id: "a", kind: "modified", pageId: "p1", boxId: "b1", field: "text", before: "Cũ", after: "Mới" },
    { id: "b", kind: "modified", pageId: "p1", boxId: "b1", field: "size", before: 24, after: 30 },
    { id: "c", kind: "modified", pageId: "p1", boxId: "b2", field: "text", before: "Xoá đi", after: "Giữ" },
  ])
  const outcome = applyAcceptedChanges({ pages: [page], session, ids: ["a"], rejectOthers: false })
  assert.deepEqual(outcome.applied.map((change) => change.id), ["a"])
  assert.deepEqual(outcome.rejected, [])
  assert.deepEqual(session.changes.map((change) => change.status), ["applied", "pending", "pending"])
  assert.deepEqual(rejectChanges(session, ["b", "a"]).map((change) => change.id), ["b"], "an applied row cannot be rejected")
  assert.deepEqual(session.changes.map((change) => change.status), ["applied", "rejected", "pending"])
  assert.equal(page.boxes[0].text, "Mới")
  assert.equal(page.boxes[0].size, 24)
})

test("review refuses a replaced scan without cloning or altering either image", () => {
  const original = { naturalWidth: 800, naturalHeight: 1200 }
  const page = makePage()
  page.image = original
  const session = createReviewSession({ pages: [page] })
  const draft = clonePagesForDraft([page])
  draft[0].boxes[0].text = "AI"
  session.add(diffPages([page], draft))
  const replacement = { naturalWidth: 800, naturalHeight: 1200 }
  page.image = replacement
  assert.equal(buildReviewPreview({ pages: [page], session, pageId: page.id }), null)
  const result = applyAcceptedChanges({ pages: [page], session })
  assert.equal(result.applied.length, 0)
  assert.equal(result.conflicted.length, 1)
  assert.equal(page.image, replacement)
  page.image = original
  assert.equal(applyAcceptedChanges({ pages: [page], session }).applied.length, 1)
})

test("review preserves manual edits to the same field but applies independent proposals", () => {
  const page = makePage()
  const draft = clonePagesForDraft([page])
  draft[0].boxes[0].text = "AI"
  draft[0].boxes[0].size = 32
  const session = createReviewSession()
  session.add(diffPages([page], draft))
  page.boxes[0].text = "Manual"
  const result = applyAcceptedChanges({ pages: [page], session })
  assert.equal(page.boxes[0].text, "Manual")
  assert.equal(page.boxes[0].size, 32)
  assert.equal(result.conflicted.length, 1)
  assert.equal(result.conflicted[0].field, "text")
  assert.equal(result.conflicted[0].status, "pending")
  assert.equal(result.rejected.length, 0)
})

test("stale deletions, duplicate additions and changed glossary never overwrite live work", () => {
  const page = makePage()
  const draft = clonePagesForDraft([page])
  draft[0].boxes.splice(0, 1)
  draft[0].boxes.push({ id: "new", text: "AI" })
  const session = createReviewSession()
  session.add(diffPages([page], draft))
  session.add([{ id: "glossary", kind: "glossary", before: "old", after: "AI" }])
  page.boxes[0].size = 40
  page.boxes.push({ id: "new", text: "Manual" })
  const glossaryField = { value: "Manual" }
  const result = applyAcceptedChanges({ pages: [page], session, glossaryField })
  assert.equal(result.applied.length, 0)
  assert.equal(result.conflicted.length, 3)
  assert.equal(page.boxes[0].size, 40)
  assert.equal(page.boxes.at(-1).text, "Manual")
  assert.equal(glossaryField.value, "Manual")
})

test("a review cannot apply to another project even when page and box IDs match", () => {
  const page = makePage()
  const draft = clonePagesForDraft([page])
  draft[0].boxes[0].text = "AI"
  const session = createReviewSession({ projectId: "original" })
  session.add(diffPages([page], draft))
  const result = applyAcceptedChanges({ pages: [page], session, projectId: "different" })
  assert.equal(result.applied.length, 0)
  assert.equal(result.conflicted.length, 1)
  assert.equal(page.boxes[0].text, "Cũ")
})


test("drafts share original scans just like editor history instead of cloning image objects", () => {
  const page = makePage()
  const originalImage = { decode() {} }
  const originalFile = { name: "original.png" }
  Object.assign(page, { originalImage, originalFile, originalUrl: "blob:original" })
  const [draft] = clonePagesForDraft([page])
  assert.equal(draft.originalImage, originalImage)
  assert.equal(draft.originalFile, originalFile)
  assert.equal(draft.originalUrl, "blob:original")
  assert.notEqual(draft.boxes, page.boxes)
})

test("visual review builds a proposal with the shared scan without changing live state or decisions", () => {
  const page = makePage()
  const draft = clonePagesForDraft([page])
  draft[0].boxes[0].text = "AI"
  const session = createReviewSession({ projectId: "p" })
  session.add(diffPages([page], draft))
  const preview = buildReviewPreview({ pages: [page], session, pageId: page.id, projectId: "p" })
  assert.equal(preview.page, page)
  assert.equal(preview.proposedPage.image, page.image)
  assert.equal(preview.proposedPage.boxes[0].text, "AI")
  assert.equal(page.boxes[0].text, "Cũ")
  assert.equal(session.changes[0].status, "pending")
  page.boxes[0].text = "Manual"
  assert.equal(buildReviewPreview({ pages: [page], session, pageId: page.id, projectId: "p" }), null)
  assert.equal(buildReviewPreview({ pages: [page], session, pageId: page.id, projectId: "other" }), null)
})

test("applying a proposed layerAdded change preserves locked state", () => {
  const page = makePage()
  const session = createReviewSession()
  session.add([{
    id: "layer-add-locked",
    kind: "layerAdded",
    pageId: page.id,
    pageIndex: 0,
    layerId: "layer-retouch-locked1",
    layerName: "Cọ khoá",
    after: { id: "layer-retouch-locked1", kind: "retouch", name: "Cọ khoá", visible: true, opacity: .8, locked: true, index: 2 },
  }])
  const result = applyAcceptedChanges({ pages: [page], session })
  assert.equal(result.applied.length, 1)
  const added = page.layers.find((layer) => layer.id === "layer-retouch-locked1")
  assert.equal(added?.locked, true)
  assert.equal(added?.opacity, .8)
})

test("applying a proposed layer move never shifts a locked neighbor", () => {
  const swapTextBelowRetouch = (page) => {
    const draft = clonePagesForDraft([page])
    draft[0].layers = [draft[0].layers[0], draft[0].layers[2], draft[0].layers[1]]
    return draft
  }
  const order = (page) => page.layers.map((layer) => layer.id)

  // The proposal moves the text layer down through the locked retouch layer.
  const live = makePage()
  live.layers = defaultLayers()
  live.layers[1].locked = true
  const session = createReviewSession()
  session.add(diffPages([live], swapTextBelowRetouch(live)))
  const moves = session.changes.filter((change) => change.kind === "layer" && change.field === "position")
  assert.equal(moves.length, 2)

  const result = applyAcceptedChanges({ pages: [live], session })
  assert.deepEqual(order(live), ["layer-cleanup", "layer-retouch", "layer-text"])
  assert.equal(result.applied.filter((change) => change.field === "position").length, 0)

  // With the neighbor unlocked the same proposal applies cleanly.
  const open = makePage()
  open.layers = defaultLayers()
  const openSession = createReviewSession()
  openSession.add(diffPages([open], swapTextBelowRetouch(open)))
  const openResult = applyAcceptedChanges({ pages: [open], session: openSession })
  assert.deepEqual(order(open), ["layer-cleanup", "layer-text", "layer-retouch"])
  assert.equal(openResult.applied.filter((change) => change.field === "position").length, 2)
})
