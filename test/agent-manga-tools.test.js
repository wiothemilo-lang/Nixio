import assert from "node:assert/strict"
import test from "node:test"
import { applyAcceptedChanges, createReviewSession } from "../src/agent-review.js"
import { createAgentTools } from "../src/agent-tools.js"
import { registerFontName, resetFontTrackingForTests } from "../src/fonts.js"
import { defaultLayers } from "../src/layers.js"
import { createQaReviewStore } from "../src/qa-review.js"
import { validateToolArgs } from "../src/tool-registry.js"
import { createTranslationMemoryStore, translationMemoryScope } from "../src/translation-memory.js"

function makeCanvasStub() {
  const ctx = new Proxy({
    measureText: (t) => ({ width: String(t).length * 8 }),
    getImageData: (_x, _y, w, h) => ({ data: new Uint8ClampedArray(Math.max(4, w * h * 4)).fill(240) }),
    createLinearGradient: () => ({ addColorStop() {} }),
    createRadialGradient: () => ({ addColorStop() {} }),
  }, {
    get(target, prop) {
      if (prop in target) return target[prop]
      return () => {}
    },
  })
  return {
    width: 0,
    height: 0,
    getContext: () => ctx,
    toDataURL: () => "data:image/jpeg;base64,ZmFrZQ==",
  }
}

function withFakeDocument(run) {
  const prevDoc = globalThis.document
  const prevImageData = globalThis.ImageData
  globalThis.document = { createElement: () => makeCanvasStub() }
  if (typeof globalThis.ImageData === "undefined") {
    globalThis.ImageData = class ImageData {
      constructor(data, width, height) {
        this.data = data
        this.width = width
        this.height = height
      }
    }
  }
  return Promise.resolve().then(run).finally(() => {
    globalThis.document = prevDoc
    if (prevImageData === undefined) delete globalThis.ImageData
    else globalThis.ImageData = prevImageData
  })
}

function makeBox(id, overrides = {}) {
  return {
    id,
    x: 0.1,
    y: 0.1,
    w: 0.3,
    h: 0.15,
    text: "Xin chào",
    size: 24,
    font: "Arial",
    color: "#171717",
    align: "center",
    rotation: 0,
    fill: true,
    ...overrides,
  }
}

function makePage(id, name, boxes = [], overrides = {}) {
  return {
    id,
    name,
    image: { naturalWidth: 800, naturalHeight: 1200 },
    boxes,
    unplaced: [],
    retouchStrokes: [],
    layers: defaultLayers(),
    ...overrides,
  }
}

function harness({ pages = [], presets = [], qaReview = null, translationMemory = null, styleGuide = null, undoLastAiApply = null } = {}) {
  const state = {
    projectId: "proj-test",
    pages,
    queue: [],
    presets,
    pageId: pages[0]?.id ?? null,
    defaultFont: "Arial",
    selectedBoxIds: new Set(),
  }
  const tools = createAgentTools({
    state,
    byId: () => null,
    selectedPage: () => state.pages.find((p) => p.id === state.pageId) ?? state.pages[0] ?? null,
    selectedIndex: () => Math.max(0, state.pages.findIndex((p) => p.id === state.pageId)),
    checkpoint: () => {},
    render: () => {},
    readTranslationSettings: () => ({
      source: "Japanese",
      target: "Vietnamese",
      direction: "rtl",
      glossary: "五条悟 = Gojo Satoru",
      styleGuide,
    }),
    qaReview,
    translationMemory,
    undoLastAiApply,
    onApproveTool: async () => ({ approved: true }),
    textOverflowsFn: () => false,
    autoFitBoxFn: () => 18,
  })
  return { state, tools }
}

test("tool registry validates nested schemas, ranges, array bounds, and enforces userConfigurable", async () => {
  const schema = {
    type: "object",
    properties: {
      updates: {
        type: "array",
        minItems: 1,
        maxItems: 2,
        items: {
          type: "object",
          properties: {
            boxId: { type: "string", minLength: 1 },
            size: { type: "number", minimum: 8, maximum: 400 },
          },
          required: ["boxId"],
          additionalProperties: false,
        },
      },
    },
    required: ["updates"],
    additionalProperties: false,
  }
  assert.equal(validateToolArgs(schema, { updates: [] }).field, "updates")
  assert.equal(validateToolArgs(schema, { updates: [{ boxId: "b1", size: 5 }] }).field, "updates[0].size")
  assert.equal(validateToolArgs(schema, { updates: [{ boxId: "b1", unknown: 1 }] }).field, "updates[0].unknown")
  assert.equal(validateToolArgs(schema, { updates: [{ boxId: "b1", size: 24 }] }).ok, true)

  const { tools } = harness({ undoLastAiApply: async () => true })
  // Security/direct fix: undo_last_ai_apply must report needsApproval = true even with confirmBulkEdits = false.
  assert.equal(tools.needsApproval("undo_last_ai_apply", {}, { confirmBulkEdits: false }), true)
  assert.equal(tools.requiresApproval("update_glossary", { entries: ["a = b"], mode: "replace" }), true)
  assert.equal(tools.requiresApproval("update_glossary", { entries: ["a = b"], mode: "append" }), false)
  // Concurrency safety on pure read tools.
  assert.equal(tools.isConcurrencySafe("detect_bubbles"), true)
  assert.equal(tools.isConcurrencySafe("inspect_text_layout"), true)

  // Disabled tools are hidden from models and fail closed, while mandatory control tools stay locked on.
  const disabledTools = new Set(["inspect_fonts", "todo_write", "recall_output"])
  const defs = tools.definitions({ disabledTools }).map((d) => d.name)
  assert.equal(defs.includes("inspect_fonts"), false)
  assert.equal(defs.includes("todo_write"), true, "mandatory control tool cannot be disabled")
  assert.equal(defs.includes("recall_output"), true, "mandatory output recall cannot be disabled")
  const blocked = await tools.execute("inspect_fonts", {}, { disabledTools })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.reason, "disabled_by_user")

  // Mode availability: Ask mode and Plan mode expose zero write tools; inspect() reflects availability.
  const askWrites = tools.definitions({ allowEdits: false }).filter((d) => tools.categoryOf(d.name) === "write")
  const planWrites = tools.definitions({ allowEdits: true, planMode: true }).filter((d) => tools.categoryOf(d.name) === "write")
  assert.equal(askWrites.length, 0)
  assert.equal(planWrites.length, 0)
  const inventory = tools.inspect({ disabledTools })
  assert.equal(inventory.find((t) => t.name === "inspect_fonts").enabled, false)
  assert.equal(inventory.find((t) => t.name === "todo_write").userConfigurable, false)
  assert.equal(inventory.find((t) => t.name === "run_ocr").available, false)
})

test("P0 tools: batch_update_boxes (atomic + partial), resize_box (bounds + locked layer), and list_style_presets", async () => {
  const page = makePage("p1", "01.png", [
    makeBox("b1", { x: 0.1, y: 0.1, w: 0.3, h: 0.15, text: "Một" }),
    makeBox("b2", { x: 0.5, y: 0.2, w: 0.3, h: 0.15, text: "Hai" }),
  ])
  const presets = [{ name: "Thoại chính", style: { font: "Baloo 2", size: 22, color: "#111111" } }]
  const { tools } = harness({ pages: [page], presets })

  // list_style_presets exposes exact real presets.
  const presetRes = await tools.execute("list_style_presets", {})
  assert.equal(presetRes.ok, true)
  assert.equal(presetRes.data.presets[0].name, "Thoại chính")
  assert.equal(presetRes.data.presets[0].style.font, "Baloo 2")

  // batch_update_boxes in review mode: atomic failure leaves draft untouched.
  const session = createReviewSession({ projectId: "proj-test", pages: [page] })
  tools.beginReview(session)
  const atomicFail = await tools.execute("batch_update_boxes", {
    atomic: true,
    updates: [
      { boxId: "b1", text: "Sửa một", size: 28 },
      { boxId: "missing-box", text: "Lỗi" },
    ],
  })
  assert.equal(atomicFail.ok, false)
  assert.equal(session.changes.length, 0, "atomic rollback stages nothing")

  // Non-atomic batch updates valid items and reports per-item outcome.
  const partialBatch = await tools.execute("batch_update_boxes", {
    atomic: false,
    updates: [
      { boxId: "b1", text: "Sửa một", size: 28 },
      { boxId: "missing-box", text: "Lỗi" },
    ],
  })
  assert.equal(partialBatch.ok, true)
  assert.equal(partialBatch.data.proposed.updated, 1)
  assert.equal(partialBatch.data.proposed.failed, 1)
  assert.equal(page.boxes[0].text, "Một", "live state untouched before user accepts")

  // resize_box validates boundaries and stages width/height changes.
  const badResize = await tools.execute("resize_box", { boxId: "b2", x: 0.8, y: 0.1, w: 0.5, h: 0.2 })
  assert.equal(badResize.ok, false)
  const goodResize = await tools.execute("resize_box", { boxId: "b2", w: 0.4, h: 0.22 })
  assert.equal(goodResize.ok, true)
  assert.equal(goodResize.data.proposed.rect.w, 0.4)

  // Locked text layer rejects resize_box.
  page.layers.find((l) => l.kind === "text").locked = true
  tools.endReview()
  const sessionLocked = createReviewSession({ projectId: "proj-test", pages: [page] })
  tools.beginReview(sessionLocked)
  const lockedRes = await tools.execute("resize_box", { boxId: "b2", w: 0.35, h: 0.2 })
  assert.equal(lockedRes.ok, false)
  assert.match(lockedRes.error, /khóa/)
  tools.endReview()
})

test("P0 inspection tools: detect_layout_collisions, inspect_fonts, inspect_qa_findings, and inspect_region", async () => {
  resetFontTrackingForTests()
  registerFontName("Missing Comic")
  const p1 = makePage("p1", "01.png", [
    makeBox("b1", { x: 0.1, y: 0.1, w: 0.35, h: 0.2, text: "", font: "Missing Comic" }),
    makeBox("b2", { x: 0.2, y: 0.15, w: 0.35, h: 0.2, text: "ĐỪNG ĐI!", font: "Arial" }),
  ])
  const p2 = makePage("p2", "02.png", [
    makeBox("b3", { x: 0.85, y: 0.1, w: 0.2, h: 0.2, rotation: 35, text: "Chạm biên" }),
  ])
  const qaReview = createQaReviewStore()
  qaReview.set("1:0:empty_or_placeholder", { state: "ignored", note: "Trang bìa" })

  const { tools } = harness({ pages: [p1, p2], qaReview, styleGuide: { casing: "sentence" } })

  // detect_layout_collisions catches box overlap + rotated out-of-bounds.
  const collisions = await tools.execute("detect_layout_collisions", {})
  assert.equal(collisions.ok, true)
  assert.ok(collisions.data.findings.some((f) => f.kind === "box_overlap" && f.boxId === "b1" && f.otherBoxId === "b2"))
  assert.ok(collisions.data.findings.some((f) => f.kind === "out_of_bounds" && f.boxId === "b3" && f.pageIndex === 2))

  // inspect_fonts reports missing fallback font without filesystem paths.
  const fonts = await tools.execute("inspect_fonts", {})
  assert.equal(fonts.ok, true)
  assert.equal(fonts.data.fallbackCount, 1)
  assert.equal(fonts.data.fallback[0].family, "Missing Comic")
  assert.equal(fonts.data.unverifiedCount, 1)

  // inspect_qa_findings merges linter + style guide with stored decisions and real chapter coordinates.
  const qaAll = await tools.execute("inspect_qa_findings", { pageIndex: 1 })
  assert.equal(qaAll.ok, true)
  const ignoredRow = qaAll.data.findings.find((f) => f.id === "1:0:empty_or_placeholder")
  assert.equal(ignoredRow.state, "ignored")
  const blockingOnly = await tools.execute("inspect_qa_findings", { pageIndex: 1, blockingOnly: true })
  assert.equal(blockingOnly.data.findings.some((f) => f.id === "1:0:empty_or_placeholder"), false)
  assert.equal(blockingOnly.data.findings.some((f) => f.id === "1:1:casing"), true)

  // inspect_region captures cropped JPEG and refuses missing originalImage cleanly.
  await withFakeDocument(async () => {
    const region = await tools.execute("inspect_region", { x: 0.1, y: 0.1, w: 0.4, h: 0.4, source: "current" })
    assert.equal(region.ok, true)
    assert.equal(region.attachment.mimeType, "image/jpeg")
    const missingOrig = await tools.execute("inspect_region", { x: 0.1, y: 0.1, w: 0.4, h: 0.4, source: "original" })
    assert.equal(missingOrig.ok, false)
    assert.match(missingOrig.error, /ảnh gốc/)
  })
  resetFontTrackingForTests()
})

test("preview_changes with an unresolvable pageIndex fails instead of returning every change", async () => {
  const page = makePage("p1", "01.png", [
    makeBox("b1", { x: 0.5, y: 0.1, w: 0.25, h: 0.12, text: "Câu đầu", cleanup: true }),
    makeBox("b2", { x: 0.15, y: 0.12, w: 0.25, h: 0.12, text: "Câu hai" }),
  ])
  const { tools } = harness({ pages: [page], translationMemory: createTranslationMemoryStore() })
  const session = createReviewSession({ projectId: "proj-test", pages: [page] })
  tools.beginReview(session)
  await tools.execute("merge_boxes", { boxIds: ["b1", "b2"], order: "reading" }, { confirmBulkEdits: true })

  const outOfRange = await tools.execute("preview_changes", { pageIndex: 99 })
  assert.equal(outOfRange.ok, false)
  assert.match(outOfRange.error, /Không tìm thấy trang/)
  const zeroIndex = await tools.execute("preview_changes", { pageIndex: 0 })
  assert.equal(zeroIndex.ok, false)
  assert.match(zeroIndex.error, /Không tìm thấy trang/)

  const valid = await tools.execute("preview_changes", { pageIndex: 1 })
  assert.equal(valid.ok, true)
  assert.ok(valid.data.totalChanges > 0)
})

test("P1 tools: merge_boxes, split_box, search_translation_memory, update_unplaced_dialogue, compare_page_versions, inspect_cleanup_quality, preview_changes", async () => {
  const page = makePage("p1", "01.png", [
    makeBox("b1", { x: 0.5, y: 0.1, w: 0.25, h: 0.12, text: "Câu đầu", cleanup: true }),
    makeBox("b2", { x: 0.15, y: 0.12, w: 0.25, h: 0.12, text: "Câu hai" }),
    makeBox("b3", { x: 0.1, y: 0.5, w: 0.4, h: 0.3, text: "Một\nHai" }),
  ], {
    unplaced: [{ id: "u1", text: "Câu chờ cũ", source: "元のセリフ" }],
  })
  const tm = createTranslationMemoryStore()
  const scope = translationMemoryScope({ sourceLanguage: "Japanese", targetLanguage: "Vietnamese", glossary: "五条悟 = Gojo Satoru" })
  tm.record({ source: "こんにちは", target: "Xin chào" }, { scope, page: "01.png" }, { reviewed: true, now: 10 })
  tm.record({ source: "おはよう", target: "Chào buổi sáng" }, { scope, page: "01.png" }, { reviewed: false, now: 20 })

  const { state, tools } = harness({ pages: [page], translationMemory: tm })

  // search_translation_memory returns real match kinds and respects reviewedOnly.
  const tmSearch = await tools.execute("search_translation_memory", { query: "こんにちは", reviewedOnly: true })
  assert.equal(tmSearch.ok, true)
  assert.equal(tmSearch.data.results.length, 1)
  assert.equal(tmSearch.data.results[0].matchKind, "exact")
  assert.equal(tmSearch.data.results[0].target, "Xin chào")

  // Stage P1 writes inside review session: live state must stay unchanged until apply!
  const session = createReviewSession({ projectId: "proj-test", pages: [page] })
  tools.beginReview(session)

  const merged = await tools.execute("merge_boxes", { boxIds: ["b1", "b2"], order: "reading" }, { confirmBulkEdits: true })
  assert.equal(merged.ok, true)
  assert.equal(merged.data.proposed.keptBoxId, "b1", "RTL puts right-side b1 first")
  assert.equal(merged.data.proposed.text, "Câu đầu\nCâu hai")
  assert.equal(page.boxes.length, 3, "merge_boxes staged only")

  const split = await tools.execute("split_box", {
    boxId: "b3",
    segments: [{ text: "Phần 1" }, { text: "Phần 2" }],
    axis: "vertical",
  })
  assert.equal(split.ok, true)
  assert.equal(split.data.proposed.createdBoxIds.length, 1)

  const updUnplaced = await tools.execute("update_unplaced_dialogue", {
    updates: [{ lineId: "u1", text: "Câu chờ đã sửa" }],
  })
  assert.equal(updUnplaced.ok, true)
  assert.equal(page.unplaced[0].text, "Câu chờ cũ", "unplaced edit staged without mutating live queue")

  // preview_changes & compare_page_versions inspect staged draft without mutating live project.
  const preview = await tools.execute("preview_changes", {})
  assert.equal(preview.ok, true)
  assert.ok(preview.data.totalChanges > 0)
  assert.equal(preview.data.needsConfirmation, true, "merge removed a box so confirmation is required")

  const compared = await tools.execute("compare_page_versions", { left: "current", right: "draft" })
  assert.equal(compared.ok, true)
  assert.ok(compared.data.stagedChangeCount > 0)

  // inspect_cleanup_quality detects unanchored cleanup box cleanly.
  await withFakeDocument(async () => {
    const cleanup = await tools.execute("inspect_cleanup_quality", { includePreview: true })
    assert.equal(cleanup.ok, true)
    assert.equal(cleanup.data.cleanupBoxCount, 1)
    assert.ok(cleanup.data.findings.some((f) => f.anchored === false))
    assert.equal(cleanup.attachment.mimeType, "image/jpeg")
  })

  // Apply staged changes (including unplaced edit) and verify live state + provenance preserved.
  tools.endReview()
  const applied = applyAcceptedChanges({ pages: state.pages, session, projectId: "proj-test" })
  assert.equal(applied.conflicted.length, 0)
  assert.ok(applied.applied.length > 0)
  assert.equal(page.unplaced[0].text, "Câu chờ đã sửa")
  assert.equal(page.unplaced[0].source, "元のセリフ", "provenance preserved")
  assert.equal(page.boxes.some((b) => b.id === "b2"), false, "merged secondary box removed")
  assert.equal(page.boxes.some((b) => b.text === "Phần 2"), true, "split second segment created")
})
