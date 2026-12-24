import assert from "node:assert/strict"
import test from "node:test"
import { renderMarkdownInto } from "../src/agent-markdown.js"
import { supportsReasoningEffort } from "../src/reasoning-effort.js"
import { BUDGET_PRESET_STORAGE_KEY, TOOL_MANAGER_STORAGE_KEY, setupToolManager } from "../src/controllers/tool-manager.js"

function makeFakeDom() {
  const createEl = (tag) => {
    const el = {
      tagName: String(tag).toUpperCase(),
      className: "",
      textContent: "",
      dataset: {},
      attributes: new Map(),
      children: [],
      listeners: new Map(),
      hidden: false,
      disabled: false,
      checked: false,
      value: "",
      append(...nodes) {
        for (const n of nodes) this.children.push(n)
      },
      replaceChildren(...nodes) {
        this.children = [...nodes]
      },
      setAttribute(name, val) {
        this.attributes.set(name, String(val))
      },
      getAttribute(name) {
        return this.attributes.get(name) ?? null
      },
      addEventListener(type, fn) {
        const list = this.listeners.get(type) ?? []
        list.push(fn)
        this.listeners.set(type, list)
      },
      dispatch(type) {
        for (const fn of this.listeners.get(type) ?? []) fn({ target: this })
      },
    }
    return el
  }
  return {
    createElement: createEl,
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
  }
}

function collectText(node) {
  if (!node) return ""
  if (node.nodeType === 3) return node.textContent
  if (node.children?.length) return node.children.map(collectText).join("")
  return node.textContent || ""
}

function findAll(node, pred, out = []) {
  if (!node) return out
  if (pred(node)) out.push(node)
  for (const child of node.children ?? []) findAll(child, pred, out)
  return out
}

test("renderMarkdownInto renders headings, lists, tables, code blocks with copy, and blocks non-https XSS links", async () => {
  const prevDoc = globalThis.document
  globalThis.document = makeFakeDom()
  try {
    const root = globalThis.document.createElement("div")
    const copied = []
    const md = [
      "## Báo cáo kiểm tra",
      "",
      "Kiểm tra **font** và *bố cục* với `inspect_fonts` cùng [tài liệu](https://example.com/docs) và [xss](javascript:alert(1)).",
      "",
      "| Trang | Khung |",
      "|---|---|",
      "| 1 | b1 |",
      "",
      "- Mục 1",
      "- Mục 2",
      "",
      "> Trích dẫn <script>alert(1)</script>",
      "",
      "```json",
      "{\"ok\": true}",
      "```",
    ].join("\n")

    renderMarkdownInto(root, md, {
      onCopyCode: async (code) => {
        copied.push(code)
        return true
      },
    })

    const headings = findAll(root, (n) => n.tagName === "H4")
    assert.equal(headings.length, 1)
    assert.equal(collectText(headings[0]), "Báo cáo kiểm tra")

    const links = findAll(root, (n) => n.tagName === "A")
    assert.equal(links.length, 1, "only https:// links become anchor elements")
    assert.equal(links[0].href, "https://example.com/docs")
    assert.equal(links[0].rel, "noopener noreferrer")

    assert.equal(findAll(root, (n) => n.tagName === "SCRIPT").length, 0, "script tags never created")
    assert.equal(findAll(root, (n) => n.tagName === "TABLE").length, 1)
    assert.equal(findAll(root, (n) => n.tagName === "UL").length, 1)
    assert.equal(findAll(root, (n) => n.tagName === "BLOCKQUOTE").length, 1)

    const copyBtn = findAll(root, (n) => n.className === "agent-code-copy")[0]
    assert.ok(copyBtn)
    copyBtn.dispatch("click")
    await Promise.resolve()
    assert.deepEqual(copied, ["{\"ok\": true}"])
  } finally {
    globalThis.document = prevDoc
  }
})

test("supportsReasoningEffort only enables reasoning control for models that truly accept it", () => {
  assert.equal(supportsReasoningEffort("gemini", "gemini-2.5-pro"), true)
  assert.equal(supportsReasoningEffort("gemini", "gemini-3.5-flash-lite"), true)
  assert.equal(supportsReasoningEffort("gemini", "gemini-1.5-flash"), false)
  assert.equal(supportsReasoningEffort("openai", "gpt-5"), true)
  assert.equal(supportsReasoningEffort("openai", "deepseek-v4-pro"), true)
  assert.equal(supportsReasoningEffort("openai", "gpt-4o-mini"), false)
  assert.equal(supportsReasoningEffort("anthropic", "claude-sonnet-4-6"), true)
  assert.equal(supportsReasoningEffort("anthropic", "claude-3-haiku-20240307"), false)
})

test("setupToolManager filters tools, persists optional toggles and budget preset, and locks mandatory tools", () => {
  const prevDoc = globalThis.document
  globalThis.document = makeFakeDom()
  try {
    const store = new Map()
    const storage = {
      getItem: (k) => store.get(k) ?? null,
      setItem: (k, v) => store.set(k, String(v)),
    }
    const elements = new Map([
      ["agent-tool-search", globalThis.document.createElement("input")],
      ["agent-tool-group", Object.assign(globalThis.document.createElement("select"), { value: "all" })],
      ["agent-tool-list", globalThis.document.createElement("div")],
      ["agent-tool-count", globalThis.document.createElement("span")],
      ["agent-tool-reset", globalThis.document.createElement("button")],
      ["chat-budget-preset", Object.assign(globalThis.document.createElement("select"), { value: "balanced" })],
    ])
    const sampleTools = [
      { name: "inspect_fonts", title: "Inspect fonts", description: "Check fonts", group: "qa", category: "read", available: true, userConfigurable: true, direct: false, forceManualReview: false, approvalMode: "none" },
      { name: "ask_user", title: "Ask user", description: "Control prompt", group: "control", category: "interaction", available: true, userConfigurable: false, direct: false, forceManualReview: false, approvalMode: "none" },
    ]
    const mgr = setupToolManager({
      byId: (id) => elements.get(id) ?? null,
      inspectTools: (disabled) => sampleTools.map((tool) => ({
        ...tool,
        available: tool.userConfigurable ? !disabled.has(tool.name) : true,
        reason: tool.userConfigurable && disabled.has(tool.name) ? "disabled_by_user" : "",
      })),
      storage,
    })

    const rows = elements.get("agent-tool-list").children
    assert.equal(rows.length, 2)
    const mandatoryCheckbox = findAll(rows[1], (n) => n.tagName === "INPUT")[0]
    assert.equal(mandatoryCheckbox.disabled, true, "mandatory control tool cannot be disabled")

    // Toggle optional tool off and verify persistence.
    const fontCheckbox = findAll(rows[0], (n) => n.tagName === "INPUT")[0]
    fontCheckbox.checked = false
    fontCheckbox.dispatch("change")
    assert.equal(mgr.readDisabledTools().has("inspect_fonts"), true)
    assert.equal(store.get(TOOL_MANAGER_STORAGE_KEY), JSON.stringify(["inspect_fonts"]))

    // Filter by group.
    elements.get("agent-tool-group").value = "qa"
    elements.get("agent-tool-group").dispatch("change")
    assert.equal(elements.get("agent-tool-list").children.length, 1)

    // Reset re-enables all optional tools.
    elements.get("agent-tool-reset").dispatch("click")
    assert.equal(mgr.readDisabledTools().size, 0)

    // Execution budget preset persists.
    elements.get("chat-budget-preset").value = "thorough"
    elements.get("chat-budget-preset").dispatch("change")
    assert.equal(mgr.readBudgetPreset(), "thorough")
    assert.equal(store.get(BUDGET_PRESET_STORAGE_KEY), "thorough")
  } finally {
    globalThis.document = prevDoc
  }
})
