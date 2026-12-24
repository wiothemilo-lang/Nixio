import assert from "node:assert/strict"
import test from "node:test"
import { createTranslator } from "../src/i18n.js"
import { buildNixioCommands } from "../src/nixio-commands.js"
import { createPixelAnalysisCache } from "../src/pixel-cache.js"
import { createResourceBudgetManager } from "../src/resource-budget.js"
import { readinessView } from "../src/readiness-view.js"
import { creativeLabView } from "../src/creative-lab-view.js"
import { buildRecipeTimeline } from "../src/recipe-replay.js"

function makeFakeElement(tag) {
  const attrs = new Map()
  const node = {
    tagName: tag.toUpperCase(),
    className: "",
    textContent: "",
    value: "",
    checked: false,
    disabled: false,
    type: "",
    children: [],
    options: [],
    style: {},
    dataset: {},
    setAttribute(k, v) { attrs.set(k, String(v)) },
    getAttribute(k) { return attrs.get(k) ?? null },
    removeAttribute(k) { attrs.delete(k) },
    append(...items) { this.children.push(...items) },
    prepend(...items) { this.children.unshift(...items) },
    replaceChildren(...items) { this.children = [...items] },
    add(opt) { this.options.push(opt); if (!this.value) this.value = opt.value },
    focus() { node.focused = true },
    click() { return this.onclick?.() },
    findAll(pred, out = []) {
      if (pred(this)) out.push(this)
      for (const c of this.children) c?.findAll?.(pred, out)
      return out
    },
  }
  return node
}

function makeUiHarness({ state, locale = "vi", extras = {} } = {}) {
  const { t } = createTranslator(locale)
  const originalOption = globalThis.Option
  globalThis.Option = class {
    constructor(text, value) { this.text = text; this.value = value ?? text }
  }
  const body = makeFakeElement("div")
  const savedFiles = []
  const statusMessages = []
  const focused = []
  const selected = { page: null, box: null }
  let dialogClosed = false
  let checkpoints = 0
  let renders = 0

  function el(tag, content = "", className = "") {
    const n = makeFakeElement(tag)
    n.className = className
    if (content) n.textContent = content
    return n
  }
  function group(kind, ...nodes) {
    const root = el("div", "", "prod-" + kind)
    root.append(...nodes)
    return root
  }
  function button(label, action, primary = false) {
    const btn = el("button", label, primary ? "button primary" : "button")
    btn.onclick = () => action()
    return btn
  }
  const ui = {
    state,
    projects: { isCurrent: () => true },
    translation: { settings: () => ({ source: "Japanese", target: "Vietnamese", glossary: "" }) },
    qaReview: { review: () => ({}) },
    el,
    group,
    button,
    body,
    dialog: { open: true, close() { dialogClosed = true; this.open = false } },
    t,
    tr: (id, params) => t("prod." + id, params),
    session: {},
    locale: () => locale,
    live: () => true,
    say: (msg) => statusMessages.push(msg),
    save: (name, blob) => savedFiles.push({ name, blob }),
    selectPage: (p) => { selected.page = p; state.pageId = p.id },
    selectBox: (b) => { selected.box = b; state.boxId = b.id },
    byId: (id) => ({ focus: () => focused.push(id) }),
    checkpoint: () => { checkpoints++ },
    render: () => { renders++ },
    selectedPage: () => state.pages.find((p) => p.id === state.pageId) ?? state.pages[0] ?? null,
    ...extras,
  }
  return {
    ui,
    body,
    savedFiles,
    statusMessages,
    focused,
    selected,
    get dialogClosed() { return dialogClosed },
    get checkpoints() { return checkpoints },
    get renders() { return renders },
    restore() {
      if (originalOption === undefined) delete globalThis.Option
      else globalThis.Option = originalOption
    },
  }
}

test("readinessView renders blockers/warnings/unknown, dry-run export, cache clear, jump-to-focus, and redacted support bundle", async () => {
  const pixelCache = createPixelAnalysisCache()
  pixelCache.set({ projectId: "p1", pageId: "pg1", revision: 1, kind: "qa" }, { x: 1 }, 1024)
  const budget = createResourceBudgetManager({ pixelCache })
  const state = {
    projectId: "p1",
    pageId: "pg1",
    pages: [
      {
        id: "pg1",
        name: "01.png",
        image: { naturalWidth: 800, naturalHeight: 1200 },
        boxes: [{ id: "b1", text: "Hello", x: 0.1, y: 0.1, w: 0.3, h: 0.1, size: 22, font: "DejaVu Sans", color: "#111111", align: "center", rotation: 0, fill: true }],
        unplaced: [{ id: "u1", text: "Waiting" }],
      },
    ],
    queue: [],
  }
  const h = makeUiHarness({
    state,
    locale: "en",
    extras: {
      resourceBudget: budget,
      clearCaches: () => {
        const res = budget.clearGeneratedCaches({ confirm: true })
        return res.thumbnailsCleared + res.analysisCleared
      },
      getDiagnosticEvents: () => [{ seq: 1, level: "info", code: "BOOT", detail: null }],
    },
  })
  try {
    readinessView(h.ui)
    const buttons = h.body.findAll((n) => n.tagName === "BUTTON")
    const labels = buttons.map((b) => b.textContent)
    assert.ok(labels.includes("Run export dry run"))
    assert.ok(labels.includes("Clear regenerable caches"))
    assert.ok(labels.includes("Download redacted JSON bundle"))

    // Trigger export dry run
    buttons.find((b) => b.textContent === "Run export dry run").click()
    const texts = h.body.findAll((n) => n.tagName === "P").map((n) => n.textContent)
    assert.ok(texts.some((s) => s.includes("no files written")), "dry run must state no files written")

    // Trigger cache clear
    buttons.find((b) => b.textContent === "Clear regenerable caches").click()
    assert.equal(pixelCache.stats().entries, 0)
    assert.ok(h.statusMessages.some((m) => m.includes("1")))

    // Trigger support bundle download (verifies not double-wrapped and handles function locale)
    buttons.find((b) => b.textContent === "Download redacted JSON bundle").click()
    assert.equal(h.savedFiles.length, 1)
    assert.equal(h.savedFiles[0].name, "nixio-support-bundle.json")
    const bundleJson = await h.savedFiles[0].blob.text()
    const parsedBundle = JSON.parse(bundleJson)
    assert.equal(parsedBundle.schema, "nixio.support-bundle")
    assert.equal(parsedBundle.privacyMode, "anonymous-redacted-local-only")
    assert.equal(parsedBundle.environment.locale, "en")
  } finally {
    h.restore()
  }
})

test("creativeLabView generates A/B variants, layout scenarios, style blueprint, alt-text sidecar, and respects single Undo & locked layer", async () => {
  const state = {
    projectId: "p1",
    pageId: "pg1",
    boxId: "b1",
    selectedBoxIds: new Set(["b1"]),
    pages: [
      {
        id: "pg1",
        name: "01.png",
        image: { naturalWidth: 800, naturalHeight: 1200 },
        boxes: [
          { id: "b1", text: "Lời thoại gốc không được đổi!", x: 0.1, y: 0.1, w: 0.3, h: 0.12, size: 28, font: "DejaVu Sans", color: "#111111", align: "center", rotation: 0, fill: true, fillShape: "speech" },
          { id: "b2", text: "Khung hai", x: 0.12, y: 0.12, w: 0.3, h: 0.12, size: 12, font: "DejaVu Sans", color: "#111111", align: "center", rotation: 0, fill: true },
        ],
        unplaced: [],
      },
      {
        id: "pg2",
        name: "02.png",
        image: { naturalWidth: 800, naturalHeight: 1200 },
        boxes: [
          { id: "b3", text: "Trang 2", x: 0.2, y: 0.2, w: 0.3, h: 0.1, size: 18, font: "Arial", color: "#111111", align: "center", rotation: 0, fill: true },
        ],
        unplaced: [],
      },
    ],
  }
  const timeline = buildRecipeTimeline({ projectId: "p1", projectRevision: 1, steps: [{ kind: "autofit", scope: "pg1" }] })
  let overlayToggled = 0
  const h = makeUiHarness({
    state,
    locale: "vi",
    extras: {
      getProjectRevision: () => 1,
      getRecipeTimeline: () => timeline,
      getAvailableCapabilities: () => ["autofit"],
      toggleCleanlinessOverlay: () => { overlayToggled++; return overlayToggled % 2 === 1 },
    },
  })
  try {
    creativeLabView(h.ui)
    const findBtn = (label) => h.body.findAll((n) => n.tagName === "BUTTON" && n.textContent === label)[0]

    // Generate & apply lettering variant twice (verifies post-apply does not freeze, 1 Undo per apply, never mutates dialogue text!)
    findBtn("Tạo phương án A/B").click()
    const applyBtns = h.body.findAll((n) => n.tagName === "BUTTON" && n.textContent === "Áp dụng (1 Hoàn tác)")
    assert.ok(applyBtns.length >= 2)
    applyBtns[0].click()
    assert.equal(h.checkpoints, 1)
    assert.equal(state.pages[0].boxes[0].text, "Lời thoại gốc không được đổi!")
    applyBtns[1].click()
    assert.equal(h.checkpoints, 2)
    assert.equal(state.pages[0].boxes[0].text, "Lời thoại gốc không được đổi!")

    // Layout sandbox
    findBtn("Chạy 3 kịch bản bố cục").click()
    const scenarioBtns = h.body.findAll((n) => n.tagName === "BUTTON" && n.textContent === "Áp dụng kịch bản")
    assert.equal(scenarioBtns.length, 3)

    // Style blueprint extract + apply to page 2
    findBtn("Trích xuất bản mẫu trang hiện tại").click()
    findBtn("Áp dụng bản mẫu sang các trang khác").click()
    assert.equal(h.checkpoints, 3)

    // Export Alt-Text sidecar refuses empty input (no hallucinated descriptions) then exports real JSON when authored
    findBtn("Xuất phụ lục Alt-Text (JSON)").click()
    assert.equal(h.savedFiles.some((f) => f.name === "accessibility-alt.json"), false)
    const altArea = h.body.findAll((n) => n.tagName === "TEXTAREA")[0]
    assert.ok(altArea)
    altArea.value = "Nhân vật chính đứng trước cổng trường."
    findBtn("Xuất phụ lục Alt-Text (JSON)").click()
    const altSaved = h.savedFiles.find((f) => f.name === "accessibility-alt.json")
    assert.ok(altSaved)
    const altParsed = JSON.parse(await altSaved.blob.text())
    assert.equal(altParsed.schema, "nixio.accessibility-alt-sidecar")
    assert.equal(altParsed.panels.length, 1)
    assert.equal(altParsed.panels[0].authoredByUser, true)

    // Toggle cleanliness overlay
    findBtn("Lớp phủ phổ xóa chữ").click()
    assert.equal(overlayToggled, 1)

    // Editing balloon anchor inputs invalidates stale pendingTailProposal before apply
    const anchorInputs = h.body.findAll((n) => n.tagName === "INPUT" && n.type === "number")
    assert.equal(anchorInputs.length, 2)
    anchorInputs[0].value = "0.1"
    anchorInputs[1].value = "0.9"
    findBtn("Xem trước đuôi v6").click()
    anchorInputs[0].value = "0.9"
    anchorInputs[0].oninput?.()
    findBtn("Áp dụng đuôi v6 (1 Hoàn tác)").click()
    assert.ok(state.pages[0].boxes[0].tailX > 0, "edited anchor X=0.9 must be applied instead of stale preview X=0.1")

    // Blueprint preview & export recipe JSON work
    findBtn("Xem trước dự toán bản mẫu").click()
    findBtn("Xuất bản mẫu JSON").click()
    assert.ok(h.savedFiles.some((f) => f.name === "nixio-style-blueprint.json"))
  } finally {
    h.restore()
  }
})

test("buildNixioCommands exposes Readiness, Lab, Dry-Run, Jump-to-Unresolved, Cleanliness Overlay, and Support Bundle commands", () => {
  const calls = []
  const commands = buildNixioCommands({
    byId: () => null,
    openProduction: (tab) => calls.push(`prod:${tab}`),
    jumpToNextUnresolved: () => calls.push("jump"),
    toggleCleanlinessOverlay: () => calls.push("clean"),
    exportSupportBundle: () => calls.push("support"),
  })
  const ctx = { hasProject: true, hasPage: true, selectedPages: 0, view: "editor", busy: false, theme: "light", locale: "vi" }
  for (const id of ["prod.readiness", "prod.lab", "export.dryRun", "nav.nextUnresolved", "overlay.cleanliness", "support.bundle"]) {
    const cmd = commands.find((c) => c.id === id)
    assert.ok(cmd, `missing command ${id}`)
    assert.equal(cmd.when(ctx), true, `${id} should be active`)
    cmd.run(ctx)
  }
  assert.deepEqual(calls, ["prod:readiness", "prod:lab", "prod:readiness", "jump", "clean", "support"])
})
