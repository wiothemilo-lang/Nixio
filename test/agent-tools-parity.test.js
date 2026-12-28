import assert from "node:assert/strict"
import crypto from "node:crypto"
import test from "node:test"
import { createAgentTools, regionPath, regionPointLimit } from "../src/agent-tools.js"
import { createToolRegistry } from "../src/tool-registry.js"
import { createReviewSession } from "../src/agent-review.js"
import { webTools } from "../src/agent-web-tools.js"
import { editorTools } from "../src/agent-editor-tools.js"
import { letteringTools, boxArrangementTools } from "../src/agent-lettering-tools.js"
import { qaTools } from "../src/agent-qa-tools.js"
import { defaultLayers } from "../src/layers.js"

// Goldens below were recorded by executing createAgentTools at commit 4d6531b before the domain split.
const goldenNamesCategoriesGroups = [
  ["web_search", "web", "web"],
  ["fetch_url", "web", "web"],
  ["get_project_state", "read", "inspect"],
  ["inspect_editor_state", "read", "inspect"],
  ["update_layer", "write", "lettering"],
  ["read_edit_history", "read", "inspect"],
  ["detect_bubbles", "read", "layout"],
  ["inspect_text_layout", "read", "layout"],
  ["run_ocr", "read", "inspect"],
  ["add_retouch_stroke", "write", "lettering"],
  ["add_layer", "write", "lettering"],
  ["remove_layer", "write", "lettering"],
  ["undo_last_ai_apply", "write", "lettering"],
  ["list_boxes", "read", "inspect"],
  ["search_chapter_text", "read", "inspect"],
  ["update_box", "write", "lettering"],
  ["create_box", "write", "lettering"],
  ["delete_box", "write", "lettering"],
  ["replace_chapter_text", "write", "lettering"],
  ["query_terminology", "read", "inspect"],
  ["update_glossary", "write", "translation"],
  ["autofit_page", "write", "lettering"],
  ["todo_write", "meta", "control"],
  ["submit_plan", "plan", "control"],
  ["check_export_preflight", "read", "inspect"],
  ["lint_chapter_qa", "read", "inspect"],
  ["check_style_guide", "read", "inspect"],
  ["inspect_page_image", "read", "inspect"],
  ["navigate_page", "read", "inspect"],
  ["align_boxes", "write", "lettering"],
  ["distribute_boxes", "write", "lettering"],
  ["apply_style_preset", "write", "lettering"],
  ["ask_user", "interaction", "control"],
  ["list_chapter_pages", "read", "inspect"],
  ["read_script_excerpt", "read", "inspect"],
  ["replace_box_text_exact", "write", "lettering"],
  ["recall_output", "read", "inspect"],
  ["list_dialogue_order", "read", "layout"],
  ["fit_dialogue_boxes", "write", "lettering"],
  ["inspect_canvas", "read", "inspect"],
  ["canvas_drag_box", "write", "layout"],
  ["list_unplaced_dialogue", "read", "translation"],
  ["place_unplaced_dialogue", "write", "lettering"],
  ["batch_update_boxes", "write", "lettering"],
  ["resize_box", "write", "layout"],
  ["inspect_region", "read", "inspect"],
  ["detect_layout_collisions", "read", "layout"],
  ["inspect_fonts", "read", "qa"],
  ["inspect_qa_findings", "read", "qa"],
  ["list_style_presets", "read", "lettering"],
  ["merge_boxes", "write", "layout"],
  ["split_box", "write", "layout"],
  ["search_translation_memory", "read", "translation"],
  ["update_unplaced_dialogue", "write", "translation"],
  ["compare_page_versions", "read", "inspect"],
  ["inspect_cleanup_quality", "read", "cleanup"],
  ["preview_changes", "read", "inspect"],
  ["inspect_chapter_readiness", "read", "qa"],
  ["inspect_task_queue", "read", "inspect"],
  ["inspect_project_health", "read", "inspect"],
  ["inspect_source_import_plan", "read", "inspect"],
  ["inspect_translation_delta", "read", "translation"],
  ["inspect_ocr_review", "read", "inspect"],
  ["plan_export_dry_run", "read", "qa"],
  ["inspect_resource_budget", "read", "inspect"],
  ["propose_lettering_variants", "read", "lettering"],
  ["inspect_reading_rhythm", "read", "layout"],
  ["propose_balloon_tail", "read", "layout"],
  ["plan_style_blueprint", "read", "lettering"],
  ["inspect_continuity_board", "read", "translation"],
  ["inspect_recipe_replay", "read", "qa"],
  ["propose_layout_scenario", "read", "layout"],
  ["stage_variant_selection", "write", "lettering"],
  ["inspect_handoff_contents", "read", "inspect"],
  ["inspect_accessibility_proof", "read", "qa"],
]

const goldenHashes = {
  namesHash: "a3b685d016dbbf15c85bdc0c99fecda2cfe9ebab1c08522204607262645f9ec1",
  inspectFullHash: "1971731fc97ac914a114f42adf8cb178c7e1023cf84d90b69769f7e85f0e1ea8",
  inspectBareHash: "957bd6ac82190251b45b7a36a358d74118aaa0914651c585882ac650c355c6b0",
  definitionsHashes: ["f422c233cbbe3beb22c96a3cb413ab03e7b7ae809adba46e2e7c30dd424ab7d9", "0982c15d53f63ca1ee4df8c23cadc371f2d4bde68015d4d62c7b83e55db79d56", "3fc16f58fda5cfbdbe37f164111299007b4ac73a55e041fa7d9252d29c8d9e1d", "eff77d1c52a19c10a7cbf325a563079818fcd3a63267a3789fee8ae1bd0837e8"],
  metadataHash: "6117a591dd21b863460f153b2a9b872297b8f0eb084d775c06c993b4946ef65c",
}

function sha256(value) {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex")
}

function makeBox(id, text, extra = {}) {
  return { id, text, x: .1, y: .2, w: .3, h: .15, size: 24, font: "Arial", color: "#000000", align: "center", ...extra }
}

function makePage(id, boxes = [], extra = {}) {
  return {
    id,
    name: `${id}.png`,
    image: { naturalWidth: 800, naturalHeight: 1200 },
    boxes,
    unplaced: [],
    ...extra,
  }
}

function makeEnv({ overrides = {} } = {}) {
  const glossaryField = { value: "五条悟 = Gojo Satoru", dispatchEvent() {} }
  const state = {
    projectId: "proj-parity",
    pages: [
      makePage("p1", [makeBox("b1", "こんにちは"), makeBox("b2", "世界")], {
        layers: defaultLayers(),
      }),
      makePage("p2", [makeBox("b3", "五条悟")]),
    ],
    presets: [{ name: "Shounen", style: { size: 28 } }],
    pageId: "p1",
    boxId: null,
    selectedBoxIds: new Set(),
    queue: [],
    defaultFont: "Arial",
  }
  const calls = { checkpoint: 0, render: 0, commit: 0 }
  const build = (extra = {}) => createAgentTools({
    state,
    byId: (id) => id === "translation-glossary" ? glossaryField : null,
    selectedPage: () => state.pages.find((page) => page.id === state.pageId) ?? null,
    selectedIndex: () => state.pages.findIndex((page) => page.id === state.pageId),
    selectPage: (page) => { state.pageId = page.id },
    checkpoint: () => { calls.checkpoint++ },
    render: () => { calls.render++ },
    commitLiveForm: () => { calls.commit++ },
    readTranslationSettings: () => ({
      source: "Japanese",
      target: "Vietnamese",
      glossary: glossaryField.value,
      styleGuide: "quote_style: 「」",
    }),
    textOverflowsFn: () => false,
    autoFitBoxFn: (_page, box) => Math.max(12, box.size - 2),
    makeBoxFn: (_page, rect, text) => makeBox("made-box", text, rect),
    ...overrides,
    ...extra,
  })
  return { state, glossaryField, calls, build }
}

test("assembled catalog preserves exact order, names, categories and groups recorded pre-split", () => {
  const { build } = makeEnv({
    overrides: {
      onAskUser: async () => ({ answer: "ok" }),
      runOcr: async () => ({ lines: [] }),
      undoLastAiApply: () => ({ ok: true, count: 1 }),
    },
  })
  const full = build()
  const bare = makeEnv().build()

  assert.deepEqual(full.names(), goldenNamesCategoriesGroups.map(([name]) => name))
  assert.deepEqual(
    full.inspect().map((row) => [row.name, row.category, row.group]),
    goldenNamesCategoriesGroups,
  )
  assert.equal(goldenNamesCategoriesGroups.length, 75)

  const inspectFull = full.inspect()
  const inspectBare = bare.inspect()
  const flagSets = [
    {},
    { allowEdits: false, allowWebSearch: false, planMode: true },
    { disabledTools: full.names().slice(0, 5) },
    { planMode: true, disabledTools: ["web_search", "update_box"] },
  ]
  const approvalSamples = [{}, { mode: "replace" }, { scope: "chapter" }, { scope: "page" }]
  const metadataPerTool = full.names().map((name) => ({
    name,
    parameters: full.parametersOf(name),
    sandbox: full.sandboxOf(name),
    category: full.categoryOf(name),
    timeoutMs: full.timeoutMs(name),
    outputBudget: full.outputBudgetOf(name),
    concurrency: full.isConcurrencySafe(name),
    manualReview: full.forceManualReviewOf(name),
    approvals: approvalSamples.map((args) => full.requiresApproval(name, args)),
  }))

  assert.equal(sha256(full.names()), goldenHashes.namesHash)
  assert.equal(sha256(inspectFull), goldenHashes.inspectFullHash)
  assert.equal(sha256(inspectBare), goldenHashes.inspectBareHash)
  assert.deepEqual(flagSets.map((flags) => sha256(full.definitions(flags))), goldenHashes.definitionsHashes)
  assert.equal(sha256(metadataPerTool), goldenHashes.metadataHash)
})

test("domain factories return fresh descriptor arrays matching their catalog positions", () => {
  const { state, glossaryField } = makeEnv()
  const selectedPage = () => state.pages.find((page) => page.id === state.pageId)
  const shared = {
    state,
    selectedPage,
    selectedIndex: () => 0,
    selectPage: (page) => { state.pageId = page.id },
    checkpoint: () => {},
    render: () => {},
    commitLiveForm: () => {},
    readTranslationSettings: () => ({ glossary: glossaryField.value }),
    byId: (id) => id === "translation-glossary" ? glossaryField : null,
    textOverflowsFn: () => false,
    autoFitBoxFn: (_page, box) => box.size,
    makeBoxFn: (_page, rect, text) => makeBox("x", text, rect),
    resolvePage: (pageState, selected, pageIndex) => {
      if (Number.isInteger(pageIndex)) return { page: pageState.pages[pageIndex - 1] ?? null, index: pageIndex - 1 }
      const current = selected()
      return { page: current, index: pageState.pages.indexOf(current) }
    },
    resolveTargetPages: (pageState, selected, pageIndex) => {
      if (!Number.isInteger(pageIndex)) return { pages: pageState.pages, offset: 0 }
      const idx = pageIndex - 1
      return { pages: [pageState.pages[idx]].filter(Boolean), offset: idx }
    },
    resolveBoxIds: (page, rawIds) => [...new Set((Array.isArray(rawIds) ? rawIds : []).map(String))],
    regionPath,
    regionPointLimit,
    searchConfig: () => ({}),
    searchWebFn: async () => ({ provider: "stub", results: [] }),
    fetchWebPageFn: async () => ({ url: "https://example.com", text: "ok" }),
    liveActivity: state,
    qaReview: null,
    readEditorHistory: () => [],
    detectBubblesFn: async () => [],
    runOcr: null,
    undoLastAiApply: null,
  }

  const web = webTools(shared)
  const editor = editorTools(shared)
  const lettering = letteringTools(shared)
  const qa = qaTools(shared)
  const arrange = boxArrangementTools(shared)

  assert.deepEqual(web.map((t) => t.name), ["web_search", "fetch_url"])
  assert.deepEqual(editor.map((t) => t.name), goldenNamesCategoriesGroups.slice(2, 13).map(([n]) => n))
  assert.deepEqual(lettering.map((t) => t.name), goldenNamesCategoriesGroups.slice(13, 22).map(([n]) => n))
  assert.deepEqual(qa.map((t) => t.name), goldenNamesCategoriesGroups.slice(24, 27).map(([n]) => n))
  assert.deepEqual(arrange.map((t) => t.name), goldenNamesCategoriesGroups.slice(29, 32).map(([n]) => n))

  // Factories must own no shared mutable descriptor state across invocations.
  const again = letteringTools(shared)
  assert.notEqual(lettering, again)
  assert.notEqual(lettering[0].run, again[0].run)

  for (const [list, deps] of [[web, shared], [editor, shared], [lettering, shared], [qa, shared], [arrange, shared]]) {
    const registry = createToolRegistry(list)
    assert.equal(registry.size, list.length)
    for (const entry of list) {
      const tool = registry.get(entry.name)
      assert.equal(typeof tool.run, "function")
      assert.equal(typeof tool.category, "string")
      assert.ok(tool.parameters.type === "object")
      assert.ok(deps)
    }
  }
})

test("editorTools honors injected draft flag and regionPath for retouch strokes", async () => {
  const { state } = makeEnv()
  const selectedPage = () => state.pages[0]
  const baseDeps = {
    state,
    selectedPage,
    selectedIndex: () => 0,
    commitLiveForm: () => {},
    checkpoint: () => {},
    render: () => {},
    readTranslationSettings: () => ({ direction: "rtl" }),
    liveActivity: state,
    resolvePage: (pageState, selected, pageIndex) => {
      if (Number.isInteger(pageIndex)) return { page: pageState.pages[pageIndex - 1] ?? null, index: pageIndex - 1 }
      return { page: selected(), index: 0 }
    },
    regionPath,
    regionPointLimit,
  }
  const draftStroke = editorTools({ ...baseDeps, draft: true }).find((t) => t.name === "add_retouch_stroke")
  const liveStroke = editorTools({ ...baseDeps, draft: false }).find((t) => t.name === "add_retouch_stroke")

  const draftResult = await draftStroke.run({ mode: "paint", color: "#112233", region: { x: .2, y: .2, w: .1, h: .1 }, sizePx: 40 })
  assert.equal(draftResult.data.mode, "paint")
  const draftStrokes = state.pages[0].retouchStrokes ?? []
  assert.ok(draftStrokes.every((stroke) => stroke.proposalId))

  state.pages[0].retouchStrokes = []
  await liveStroke.run({ mode: "paint", color: "#112233", region: { x: .2, y: .2, w: .1, h: .1 }, sizePx: 40 })
  assert.ok((state.pages[0].retouchStrokes ?? []).every((stroke) => !stroke.proposalId))
})

test("extracted domains execute identically through live and staged review catalogs", async () => {
  const { state, glossaryField, build } = makeEnv({
    overrides: {
      searchWebFn: async (query) => ({ provider: "stub", results: [{ title: query, url: "https://example.com/a", snippet: "  some   text " }] }),
      fetchWebPageFn: async (url) => ({ url, title: "Example", text: "body text" }),
    },
  })
  const tools = build()

  const web = await tools.execute("web_search", { query: "gojo" })
  assert.equal(web.ok, true)
  assert.equal(web.data.results.length, 1)
  const fetched = await tools.execute("fetch_url", { url: "https://example.com/a" })
  assert.equal(fetched.ok, true)

  // Staged review must run extracted tools against the private draft state/glossary and leave live untouched.
  const session = createReviewSession({ projectId: "proj-parity", pages: state.pages })
  tools.beginReview(session)
  const beforeText = state.pages[0].boxes[0].text
  const staged = await tools.execute("update_box", { boxId: "b1", text: "こんばんは", fillShape: "speech", color: "#123456" })
  assert.equal(staged.ok, true)
  assert.equal(staged.data.staged, true)
  assert.equal(state.pages[0].boxes[0].text, beforeText)
  assert.ok(session.changes.length > 0)

  const stagedGlossary = await tools.execute("update_glossary", { entries: ["先生 = Thầy"] })
  assert.equal(stagedGlossary.ok, true)
  assert.equal(glossaryField.value, "五条悟 = Gojo Satoru")

  const stagedLayer = await tools.execute("add_layer", { kind: "retouch", name: "ink-fix" })
  assert.equal(stagedLayer.ok, true)
  const stagedStroke = await tools.execute("add_retouch_stroke", { mode: "paint", color: "#ff0000", points: [{ x: .5, y: .5 }] })
  assert.equal(stagedStroke.ok, true)
  tools.endReview()

  // Remaining inline tools and extracted QA/lettering/preset domains still resolve from the same registry.
  assert.equal((await tools.execute("autofit_page", {})).ok, true)
  assert.equal((await tools.execute("query_terminology", { term: "五条悟" })).data.term.target, "Gojo Satoru")
  assert.equal((await tools.execute("check_export_preflight", {})).ok, true)
  assert.equal((await tools.execute("lint_chapter_qa", {})).ok, true)
  assert.equal((await tools.execute("check_style_guide", {})).ok, true)
  assert.equal((await tools.execute("align_boxes", { boxIds: ["b1", "b2"], alignment: "left" })).ok, true)
  assert.equal((await tools.execute("distribute_boxes", { boxIds: ["b1", "b2"], axis: "horizontal" })).ok, false) // needs >= 3 ids
  assert.equal((await tools.execute("apply_style_preset", { presetName: "Shounen", scope: "chapter" })).data.updated, 3)
})
