import assert from "node:assert/strict"
import test from "node:test"
import { createReviewSession } from "../src/agent-review.js"
import { createAgentTools } from "../src/agent-tools.js"
import { createToolRegistry, DEFAULT_TOOL_TIMEOUT_MS, TOOL_CATEGORIES, validateToolArgs } from "../src/tool-registry.js"

const BUILT_IN_TOOLS = [
  "web_search", "fetch_url", "get_project_state", "inspect_editor_state", "update_layer", "read_edit_history",
  "detect_bubbles", "inspect_text_layout", "run_ocr", "add_retouch_stroke", "add_layer", "remove_layer", "undo_last_ai_apply",
  "list_boxes", "search_chapter_text",
  "update_box", "create_box", "delete_box", "replace_chapter_text", "query_terminology",
  "update_glossary", "autofit_page", "todo_write", "submit_plan", "check_export_preflight",
  "lint_chapter_qa", "check_style_guide", "inspect_page_image", "navigate_page", "align_boxes",
  "distribute_boxes", "apply_style_preset", "ask_user", "list_chapter_pages", "read_script_excerpt",
  "replace_box_text_exact", "recall_output", "list_dialogue_order", "fit_dialogue_boxes", "inspect_canvas", "canvas_drag_box",
  "list_unplaced_dialogue", "place_unplaced_dialogue",
  "batch_update_boxes", "resize_box", "inspect_region", "detect_layout_collisions",
  "inspect_fonts", "inspect_qa_findings", "list_style_presets",
  "merge_boxes", "split_box", "search_translation_memory", "update_unplaced_dialogue",
  "compare_page_versions", "inspect_cleanup_quality", "preview_changes",
  "inspect_chapter_readiness", "inspect_task_queue", "inspect_project_health", "inspect_source_import_plan",
  "inspect_translation_delta", "inspect_ocr_review", "plan_export_dry_run", "inspect_resource_budget",
  "propose_lettering_variants", "inspect_reading_rhythm", "propose_balloon_tail", "plan_style_blueprint",
  "inspect_continuity_board", "inspect_recipe_replay", "propose_layout_scenario", "stage_variant_selection",
  "inspect_handoff_contents", "inspect_accessibility_proof",
]
// Offered only when the host registers OCR or the review undo hook.
const HOST_GATED_TOOLS = ["run_ocr", "undo_last_ai_apply"]

function makeTools({ onAskUser, extraTools, pages = [], checkpoint = () => {} } = {}) {
  const state = { pages, queue: [], presets: [] }
  return createAgentTools({
    state,
    byId: () => null,
    selectedPage: () => pages[0] ?? null,
    selectedIndex: () => pages.length ? 0 : -1,
    checkpoint,
    render: () => {},
    onAskUser,
    extraTools,
  })
}

function readTool(overrides = {}) {
  return {
    name: "read_thing",
    category: "read",
    description: "Đọc một thứ.",
    parameters: { type: "object", properties: {} },
    run: async () => ({ summary: "ok", data: {} }),
    ...overrides,
  }
}

test("the registry describes all built-in tools with their categories, timeouts and sandbox needs", () => {
  const tools = makeTools({ onAskUser: async () => ({ cancelled: true }) })
  assert.deepEqual(tools.names(), BUILT_IN_TOOLS)
  assert.deepEqual(tools.definitions().map(({ name }) => name), [
    ...BUILT_IN_TOOLS.filter((name) => name !== "submit_plan" && !HOST_GATED_TOOLS.includes(name)),
  ])

  assert.deepEqual(BUILT_IN_TOOLS.map((name) => tools.categoryOf(name)), [
    "web", "web", "read", "read", "write", "read", "read", "read", "read", "write", "write", "write", "write", "read", "read", "write", "write", "write", "write", "read",
    "write", "write", "meta", "plan", "read", "read", "read", "read", "read", "write", "write", "write", "interaction", "read", "read", "write", "read", "read", "write", "read", "write", "read", "write",
    "write", "write", "read", "read", "read", "read", "read", "write", "write", "read", "write", "read", "read", "read",
    "read", "read", "read", "read", "read", "read", "read", "read", "read", "read", "read", "read", "read", "read", "read", "write", "read", "read",
  ])
  assert.equal(tools.timeoutMs("web_search"), 18000)
  assert.equal(tools.timeoutMs("ask_user"), 0)
  assert.equal(tools.timeoutMs("update_box"), DEFAULT_TOOL_TIMEOUT_MS)
  assert.equal(tools.timeoutMs("khong_ton_tai"), DEFAULT_TOOL_TIMEOUT_MS)

  assert.deepEqual(tools.sandboxOf("web_search"), { network: true, dom: false, host: [] })
  assert.deepEqual(tools.sandboxOf("inspect_page_image"), { network: false, dom: true, host: [] })
  assert.deepEqual(tools.sandboxOf("ask_user"), { network: false, dom: false, host: ["askUser"] })
  assert.deepEqual(tools.sandboxOf("lint_chapter_qa"), { network: false, dom: false, host: [] })
  assert.equal(tools.sandboxOf("khong_ton_tai"), null)
})

test("permission flags still gate the built-in tools exactly as before", () => {
  const locked = makeTools()
  const readOnly = locked.definitions({ allowEdits: false, allowWebSearch: false }).map(({ name }) => name)
  for (const name of ["web_search", "fetch_url", "update_box", "create_box", "delete_box", "place_unplaced_dialogue"]) {
    assert.equal(readOnly.includes(name), false, name)
  }
  assert.ok(readOnly.includes("get_project_state"))
  assert.ok(readOnly.includes("list_unplaced_dialogue"))

  const plan = locked.definitions({ allowEdits: true, planMode: true }).map(({ name }) => name)
  assert.ok(plan.includes("submit_plan"))
  assert.equal(plan.includes("update_box"), false)
  assert.equal(plan.includes("place_unplaced_dialogue"), false)

  // An interaction tool is only offered when the host registered its callback.
  assert.equal(locked.definitions().some(({ name }) => name === "ask_user"), false)
  const interactive = makeTools({ onAskUser: async () => ({ answer: "A" }) })
  assert.equal(interactive.definitions().some(({ name }) => name === "ask_user"), true)
})

test("a new tool appears in definitions() and keeps its declared category and timeout", async () => {
  let calls = 0
  const registry = createToolRegistry([
    readTool({
      name: "scan_sfx",
      category: "read",
      timeoutMs: 4321,
      isConcurrencySafe: true,
      sandbox: { dom: true },
      run: async (args) => { calls++; return { summary: "sfx", data: args } },
    }),
  ])
  assert.deepEqual(registry.names(), ["scan_sfx"])
  assert.deepEqual(registry.definitions().map(({ name }) => name), ["scan_sfx"])
  assert.equal(registry.categoryOf("scan_sfx"), "read")
  assert.equal(registry.timeoutMs("scan_sfx"), 4321)
  assert.equal(registry.isConcurrencySafe("scan_sfx"), true)
  assert.deepEqual(registry.sandboxOf("scan_sfx"), { network: false, dom: true, host: [] })

  const settled = await registry.dispatch("scan_sfx", { pageIndex: 2 })
  assert.deepEqual(settled, { ok: true, category: "read", summary: "sfx", data: { pageIndex: 2 } })
  assert.equal(calls, 1)
})

test("an unknown tool fails closed instead of running an unclassified handler", async () => {
  const registry = createToolRegistry([readTool()])
  assert.equal(registry.get("delete_everything"), null)
  assert.equal(registry.has("delete_everything"), false)
  assert.equal(registry.definitions().length, 1)
  // Conservative defaults for callers that only classify, never a permission grant.
  assert.equal(registry.categoryOf("delete_everything"), "read")
  assert.equal(registry.timeoutMs("delete_everything"), DEFAULT_TOOL_TIMEOUT_MS)
  assert.equal(registry.isConcurrencySafe("delete_everything"), false)
  assert.equal(registry.requiresApproval("delete_everything", {}), false)

  const missing = await registry.dispatch("delete_everything", {})
  assert.equal(missing.ok, false)
  assert.match(missing.error, /không tồn tại/)
})

test("dispatch refuses a tool the flags hide and reports a throwing handler", async () => {
  const registry = createToolRegistry([
    readTool({ name: "edit_thing", category: "write", run: async () => { throw new Error("hỏng") } }),
  ])
  const plan = await registry.dispatch("edit_thing", {}, { flags: { planMode: true } })
  assert.equal(plan.ok, false)
  assert.equal(plan.category, "write")
  assert.match(plan.error, /Chế độ Kế hoạch/)

  const readOnly = await registry.dispatch("edit_thing", {}, { flags: { allowEdits: false } })
  assert.match(readOnly.error, /thiết lập quyền/)

  const failed = await registry.dispatch("edit_thing", {}, {})
  assert.deepEqual(failed, { ok: false, category: "write", error: "hỏng" })
})

test("an extra tool joins definitions() through createAgentTools on the same terms as a built-in", async () => {
  const tools = makeTools({
    extraTools: [readTool({ name: "scan_sfx", category: "web", timeoutMs: 4000, sandbox: { network: true } })],
  })
  assert.equal(tools.names().length, BUILT_IN_TOOLS.length + 1)
  assert.equal(tools.timeoutMs("scan_sfx"), 4000)
  assert.equal(tools.definitions().some(({ name }) => name === "scan_sfx"), true)
  assert.equal(tools.definitions({ allowWebSearch: false }).some(({ name }) => name === "scan_sfx"), false)

  const settled = await tools.execute("scan_sfx", {}, { allowWebSearch: true })
  assert.equal(settled.ok, true)
  assert.equal(settled.category, "web")

  // It cannot shadow or duplicate a built-in, and it is still validated.
  assert.throws(() => makeTools({ extraTools: [readTool({ name: "list_boxes" })] }), /duplicate tool "list_boxes"/)
  assert.throws(() => makeTools({ extraTools: [readTool({ name: "broken", run: null })] }), /has no handler/)
})

test("a direct tool must be a write and keeps the flag through registration", () => {
  assert.throws(() => createToolRegistry([readTool({ direct: true })]), /direct/)
  assert.throws(() => createToolRegistry([readTool({ category: "write", direct: "yes" })]), /direct/)
  const registry = createToolRegistry([readTool({ name: "undo_thing", category: "write", direct: true })])
  assert.equal(registry.get("undo_thing").direct, true)
  assert.equal(createToolRegistry([readTool()]).get("read_thing").direct, false)
})

test("registry construction rejects entries that cannot work", () => {
  assert.throws(() => createToolRegistry([readTool(), readTool()]), /duplicate tool "read_thing"/)
  assert.throws(() => createToolRegistry([readTool({ run: undefined })]), /has no handler/)
  assert.throws(() => createToolRegistry([readTool({ name: "  " })]), /needs a name/)
  assert.throws(() => createToolRegistry([readTool({ category: "admin" })]), /unknown category "admin"/)
  assert.throws(() => createToolRegistry([readTool({ description: "" })]), /needs a description/)
  assert.throws(() => createToolRegistry([readTool({ parameters: {} })]), /JSON-schema object/)
  assert.throws(() => createToolRegistry([readTool({ timeoutMs: -1 })]), /invalid timeout/)
  assert.throws(() => createToolRegistry([readTool({ timeoutMs: "fast" })]), /invalid timeout/)
  assert.throws(() => createToolRegistry([readTool({ requiresApproval: true })]), /requiresApproval must be a function/)
  assert.throws(() => createToolRegistry([readTool({ sandbox: { shell: true } })]), /unknown sandbox need "shell"/)
  assert.throws(() => createToolRegistry([readTool({ sandbox: { host: ["teleport"] } })]), /unknown host hook "teleport"/)

  // A web tool without network access, and an interaction tool with no host hook, cannot work.
  assert.throws(
    () => createToolRegistry([readTool({ name: "lookup", category: "web" })]),
    /web tool "lookup" must declare sandbox.network/,
  )
  assert.throws(
    () => createToolRegistry([readTool({ name: "confirm", category: "interaction" })]),
    /interaction tool "confirm" must declare the host hook/,
  )
  assert.deepEqual(TOOL_CATEGORIES, ["read", "write", "web", "meta", "plan", "interaction"])
})

test("validateToolArgs names the offending field for missing, mistyped, unknown and out-of-enum arguments", () => {
  const schema = {
    type: "object",
    properties: {
      id: { type: "string" },
      count: { type: "integer" },
      mode: { type: "string", enum: ["fast", "slow"] },
    },
    required: ["id"],
    additionalProperties: false,
  }
  assert.deepEqual(validateToolArgs(schema, { id: "a", count: 2, mode: "fast" }), { ok: true })
  assert.deepEqual(validateToolArgs(schema, {}), { ok: false, field: "id", message: 'Missing required argument "id".' })
  assert.equal(validateToolArgs(schema, { id: "a", count: 1.5 }).field, "count")
  assert.equal(validateToolArgs(schema, { id: "a", mode: "other" }).field, "mode")
  assert.equal(validateToolArgs(schema, { id: "a", extra: 1 }).field, "extra")
  // Without additionalProperties:false an unknown key is tolerated.
  assert.equal(validateToolArgs({ type: "object", properties: {} }, { extra: 1 }).ok, true)
})

test("recall_output is a read-only built-in that pages spilled output and rejects unknown ids", async () => {
  const tools = makeTools()
  assert.equal(tools.categoryOf("recall_output"), "read")
  assert.equal(tools.isConcurrencySafe("recall_output"), true)
  assert.equal(tools.definitions({ allowEdits: false, allowWebSearch: false }).some(({ name }) => name === "recall_output"), true)

  const id = tools.spillStore.put("0123456789")
  const first = await tools.execute("recall_output", { id, offset: 2, limit: 4 })
  assert.equal(first.ok, true)
  assert.match(first.modelText, /^2345\n\[more available: call recall_output with id=out_1 offset=6\]$/)
  const last = await tools.execute("recall_output", { id, offset: 6, limit: 50 })
  assert.match(last.modelText, /^6789\n\[end of output\]$/)
  const missing = await tools.execute("recall_output", { id: "out_99" })
  assert.equal(missing.ok, false)
  assert.match(missing.error, /out_99/)
})

test("chapter page discovery and script excerpts use bounded offsets and original page numbers", async () => {
  const boxes = Array.from({ length: 13 }, (_, index) => ({ id: "box-" + index, text: String(index) }))
  boxes[12].translationStamp = { source: "原文" }
  const pages = [
    { id: "p1", name: "Cover.png", boxes: [] },
    ...Array.from({ length: 13 }, (_, i) => ({ id: "p-" + i, name: `Page ${i + 1}.png`, boxes })),
  ]
  const tools = makeTools({ pages })
  pages.at(-1).unplaced = [{ id: "queued", text: "To place" }]
  const first = await tools.execute("list_chapter_pages", { nameContains: "PAGE" })
  assert.equal(first.data.pages[0].pageIndex, 2)
  assert.equal(first.data.nextOffset, 12)
  const last = await tools.execute("list_chapter_pages", { nameContains: "PAGE", offset: first.data.nextOffset })
  assert.deepEqual(last.data, { total: 13, nextOffset: null, pages: [{ pageIndex: 14, name: "Page 13.png", boxCount: 13, unplacedCount: 1 }] })
  const pending = await tools.execute("list_chapter_pages", { hasUnplaced: true })
  assert.deepEqual(pending.data, { ...last.data, total: 1 })
  const read = await tools.execute("read_script_excerpt", { pageIndex: 2 })
  assert.equal(read.data.lines.length, 12)
  assert.equal(read.data.nextOffset, 12)
  const readLast = await tools.execute("read_script_excerpt", { pageIndex: 2, offset: read.data.nextOffset })
  assert.deepEqual(readLast.data.lines, [{ index: 13, boxId: "box-12", text: "12", source: "原文" }])
  assert.equal(readLast.data.nextOffset, null)
})

test("an exact script edit rejects stale or ambiguous text, honors review, and checkpoints a direct edit", async () => {
  const box = { id: "line", text: "A, A and B" }
  const pages = [{ id: "p1", name: "Page.png", boxes: [box] }]
  let checkpoints = 0
  const tools = makeTools({ pages, checkpoint: () => { checkpoints++ } })
  const args = { pageIndex: 1, boxId: box.id, oldText: "B", newText: "C" }

  assert.equal((await tools.execute("replace_box_text_exact", { ...args, oldText: "A" })).ok, false)
  assert.equal((await tools.execute("replace_box_text_exact", { ...args, oldText: "D" })).ok, false)
  assert.equal((await tools.execute("replace_box_text_exact", args, { allowEdits: false })).ok, false)
  assert.equal((await tools.execute("replace_box_text_exact", args, { planMode: true })).ok, false)
  assert.equal((await tools.execute("replace_box_text_exact", args, { forceWriteApproval: true })).ok, false)

  const session = createReviewSession()
  tools.beginReview(session)
  assert.equal((await tools.execute("replace_box_text_exact", args)).data.staged, true)
  assert.equal(box.text, "A, A and B")
  assert.equal(session.changes[0].after, "A, A and C")
  assert.equal(checkpoints, 0)

  tools.endReview()
  assert.equal((await tools.execute("replace_box_text_exact", args)).ok, true)
  assert.equal(box.text, "A, A and C")
  assert.equal(checkpoints, 1)
})
