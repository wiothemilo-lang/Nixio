import assert from "node:assert/strict"
import test from "node:test"

import { SETTINGS_TAB_STORAGE_KEY, SETTINGS_TABS, setupSettings } from "../src/controllers/settings.js"

// A small DOM with real parent/child links: the controller walks childNodes for search text and
// parentElement for hidden ancestors, so text nodes and nesting have to be faithful.
const camel = (name) => name.replace(/-([a-z])/g, (_, c) => c.toUpperCase())

function text(value) {
  return { nodeType: 3, nodeValue: value, parentElement: null }
}

function element(tag, { attrs = {}, kids = [], hidden = false } = {}) {
  const listeners = new Map()
  const node = {
    tagName: tag.toUpperCase(),
    nodeType: 1,
    dataset: {},
    attributes: {},
    className: "",
    children: [],
    childNodes: [],
    parentElement: null,
    hidden,
    tabIndex: 0,
    textContent: "",
    value: "",
    setAttribute(name, value) {
      node.attributes[name] = String(value)
      if (name === "class") node.className = String(value)
      if (name === "hidden") node.hidden = value !== "false"
      if (name.startsWith("data-")) node.dataset[camel(name.slice(5))] = String(value)
    },
    getAttribute(name) { return node.attributes[name] ?? null },
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, [])
      listeners.get(type).push(handler)
    },
    dispatch(type, event = {}) {
      const full = { type, target: node, preventDefault() { full.defaultPrevented = true }, ...event }
      for (const handler of listeners.get(type) ?? []) handler(full)
      return full
    },
    append(...nodes) {
      for (const child of nodes) {
        child.parentElement = node
        node.childNodes.push(child)
        if (child.nodeType === 1) node.children.push(child)
      }
    },
    querySelector(selector) { return descendants(node).find((child) => matches(child, selector)) ?? null },
    querySelectorAll(selector) { return descendants(node).filter((child) => matches(child, selector)) },
    focus() { node.focused = true },
  }
  for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value)
  node.append(...kids)
  return node
}

function descendants(node) {
  return (node.childNodes ?? []).flatMap((child) => [child, ...descendants(child)])
}

function matches(node, selector) {
  if (node.nodeType !== 1) return false
  return selector.split(",").some((part) => {
    const trimmed = part.trim()
    const attribute = /^\[([\w-]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]+)))?\]$/.exec(trimmed)
    if (attribute) {
      const name = attribute[1]
      const value = name.startsWith("data-") ? node.dataset[camel(name.slice(5))] : node.attributes[name]
      if (value === undefined) return false
      const expected = attribute[2] ?? attribute[3] ?? attribute[4]
      return expected === undefined || value === expected
    }
    const className = /^\.([\w-]+)$/.exec(trimmed)
    if (className) return String(node.className).split(" ").includes(className[1])
    return false
  })
}

function option(label) {
  return element("option", { kids: [text(label)] })
}

function field(id, label, controlKids = []) {
  return element("label", {
    attrs: { "data-settings-item": "", class: "field", for: id },
    kids: [text(label + " "), ...controlKids],
  })
}

function buildSettings() {
  const ids = new Map()
  const el = (tag, options = {}) => {
    const node = element(tag, options)
    if (node.attributes.id) ids.set(node.attributes.id, node)
    return node
  }

  const languageItem = el("div", {
    attrs: { "data-settings-item": "", class: "settings-item" },
    kids: [
      element("span", { kids: [text("Interface language")] }),
      el("select", { attrs: { id: "locale-select" }, kids: [option("Tiếng Việt"), option("English")] }),
    ],
  })

  const geminiKey = el("div", {
    attrs: { "data-settings-item": "", class: "settings-item" },
    kids: [field("gemini-key", "API key", [el("input", { attrs: { id: "gemini-key", type: "password" } })])],
  })
  const geminiModel = field("gemini-model", "Model", [
    el("select", { attrs: { id: "gemini-model" }, kids: [option("Auto"), option("3.1 Flash-Lite")] }),
  ])
  const geminiFields = el("div", { attrs: { id: "gemini-fields", class: "settings-subgroup" }, kids: [geminiKey, geminiModel] })

  const openaiUrl = field("llm-base-url", "Base URL", [el("input", { attrs: { id: "llm-base-url", type: "url" } })])
  const openaiFields = el("div", { attrs: { id: "openai-fields", class: "settings-subgroup" }, hidden: true, kids: [openaiUrl] })

  const provider = field("translation-provider", "Translation source", [
    el("select", { attrs: { id: "translation-provider" }, kids: [option("Gemini API"), option("OpenAI-compatible")] }),
  ])

  const effort = el("div", {
    attrs: { "data-settings-item": "", class: "settings-item" },
    kids: [
      element("span", { kids: [text("AI reasoning effort")] }),
      el("select", { attrs: { id: "chat-effort" } }),
    ],
  })

  const generalGroup = el("div", { attrs: { class: "settings-group" }, kids: [languageItem] })
  const aiGroup = el("div", { attrs: { class: "settings-group" }, kids: [provider, geminiFields, openaiFields] })
  const modelGroup = el("div", { attrs: { class: "settings-group" }, kids: [effort] })
  const catalogue = el("details", {
    attrs: { "data-settings-item": "", class: "view-section settings-catalogue" },
    kids: [element("summary", { kids: [text("Models & custom providers")] })],
  })

  const versionValue = el("span", { attrs: { id: "settings-version" } })
  const aboutItem = el("div", {
    attrs: { "data-settings-item": "", class: "settings-item" },
    kids: [element("span", { kids: [text("Version")] }), versionValue],
  })
  const aboutGroup = el("div", { attrs: { class: "settings-group" }, kids: [aboutItem] })

  const generalPage = el("section", { attrs: { "data-settings-page": "general" }, kids: [generalGroup] })
  const aiPage = el("section", { attrs: { "data-settings-page": "ai" }, hidden: true, kids: [aiGroup, modelGroup, catalogue] })
  const aboutPage = el("section", { attrs: { "data-settings-page": "about" }, hidden: true, kids: [aboutGroup] })

  const tabs = SETTINGS_TABS.map((tab) => el("button", {
    attrs: {
      "data-settings-tab": tab,
      role: "tab",
      id: "settings-tab-" + tab,
      "aria-selected": tab === "general" ? "true" : "false",
    },
    kids: [element("span", { kids: [text(tab)] })],
  }))

  const tablist = el("div", { attrs: { class: "settings-tabs", role: "tablist" }, kids: tabs })
  const emptyNote = el("p", { attrs: { id: "settings-search-empty" }, hidden: true })
  const search = el("input", { attrs: { id: "settings-search", type: "search" } })
  const pages = el("div", { attrs: { class: "view-body settings-pages" }, kids: [generalPage, aiPage, aboutPage, ...["editor", "processing"].map(name => el("section", { attrs: { "data-settings-page": name }, hidden: true }))] })
  const root = el("section", { attrs: { "data-sidebar-view": "settings" }, kids: [search, tablist, emptyNote, pages] })

  const doc = {
    querySelector: (selector) => (selector === '[data-sidebar-view="settings"]' ? root : root.querySelector(selector)),
    querySelectorAll: (selector) => descendants(root).filter((node) => matches(node, selector)),
  }
  const byId = (id) => ids.get(id) ?? null
  const items = descendants(root).filter((node) => node.nodeType === 1 && node.attributes["data-settings-item"] !== undefined)
  return { doc, byId, root, ids, tabs, items, search }
}

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    snapshot: () => Object.fromEntries(map),
  }
}

const page = (doc, name) => doc.querySelector(`[data-settings-page="${name}"]`)
const tab = (doc, name) => doc.querySelector(`[data-settings-tab="${name}"]`)

test("the first tab is selected by default and the other pages stay hidden", () => {
  const { doc, byId } = buildSettings()
  const settings = setupSettings({ byId, doc, storage: memoryStorage() })
  assert.equal(settings.activeTab, "general")
  assert.equal(page(doc, "general").hidden, false)
  assert.equal(page(doc, "ai").hidden, true)
  assert.equal(page(doc, "about").hidden, true)
  assert.equal(tab(doc, "general").getAttribute("aria-selected"), "true")
  assert.equal(tab(doc, "ai").getAttribute("aria-selected"), "false")
})

test("a saved tab is restored and selection persists for the next launch", () => {
  const storage = memoryStorage({ [SETTINGS_TAB_STORAGE_KEY]: "about" })
  const { doc, byId } = buildSettings()
  const settings = setupSettings({ byId, doc, storage })
  assert.equal(settings.activeTab, "about")
  assert.equal(page(doc, "about").hidden, false)
  assert.equal(page(doc, "general").hidden, true)

  settings.selectTab("ai")
  assert.equal(storage.getItem(SETTINGS_TAB_STORAGE_KEY), "ai")
  assert.equal(page(doc, "ai").hidden, false)
  assert.equal(tab(doc, "ai").tabIndex, 0)
  assert.equal(tab(doc, "general").tabIndex, -1)
})

test("an unknown stored tab falls back to general", () => {
  const storage = memoryStorage({ [SETTINGS_TAB_STORAGE_KEY]: "nonsense" })
  const { doc, byId } = buildSettings()
  const settings = setupSettings({ byId, doc, storage })
  assert.equal(settings.activeTab, "general")
})

test("arrow keys move through every settings category in DOM order", () => {
  const { doc, byId } = buildSettings()
  const settings = setupSettings({ byId, doc, storage: memoryStorage() })
  for (let index = 0; index < SETTINGS_TABS.length - 1; index++) {
    tab(doc, SETTINGS_TABS[index]).dispatch("keydown", { key: "ArrowDown" })
    assert.equal(page(doc, SETTINGS_TABS[index + 1]).hidden, false)
    assert.equal(settings.activeTab, SETTINGS_TABS[index + 1])
  }
  tab(doc, "about").dispatch("keydown", { key: "Home" })
  assert.equal(settings.activeTab, "general")
  tab(doc, "general").dispatch("keydown", { key: "End" })
  assert.equal(settings.activeTab, "about")
})

test("search filters items across every page and hides pages without matches", () => {
  const { doc, byId, search, items } = buildSettings()
  setupSettings({ byId, doc, storage: memoryStorage() })
  search.value = "reasoning"
  search.dispatch("input")

  const effort = items.find((node) => descendants(node).some((n) => n.nodeValue === "AI reasoning effort"))
  assert.ok(effort, "the effort item exists")
  assert.equal(effort.hidden, false)
  const language = items.find((node) => descendants(node).some((n) => n.nodeValue === "Interface language"))
  assert.equal(language.hidden, true)
  assert.equal(page(doc, "ai").hidden, false)
  assert.equal(page(doc, "general").hidden, true)
  assert.equal(page(doc, "about").hidden, true)
  assert.equal(doc.querySelector(".settings-tabs").hidden, true)
  assert.equal(byId("settings-search-empty").hidden, true)
})

test("select options count as searchable text", () => {
  const { doc, byId, search, items } = buildSettings()
  setupSettings({ byId, doc, storage: memoryStorage() })
  search.value = "openai-compatible"
  search.dispatch("input")
  const provider = items.find((node) => descendants(node).some((n) => n.nodeValue === "Translation source "))
  assert.equal(provider.hidden, false)
  assert.equal(page(doc, "ai").hidden, false)
})

test("settings search accepts Vietnamese without accents and keeps kana voicing distinct", () => {
  const { doc, byId, search } = buildSettings()
  byId("locale-select").append(option("Đổi giao diện"), option("グレー"))
  setupSettings({ byId, doc, storage: memoryStorage() })
  const find = query => {
    search.value = query
    search.dispatch("input")
    return byId("settings-search-empty").hidden
  }
  assert.equal(find("DOI   giao dien"), true)
  assert.equal(find("Tiếng Việt"), true)
  assert.equal(find("グレー"), true)
  assert.equal(find("クレー"), false)
})

test("changing a nonempty query reopens matching groups after the previous filter hid them", () => {
  const { doc, byId, search } = buildSettings()
  setupSettings({ byId, doc, storage: memoryStorage() })
  for (const query of ["missing-query", "language", "reasoning", "language"]) {
    search.value = query
    search.dispatch("input")
    assert.equal(byId("settings-search-empty").hidden, query !== "missing-query")
    assert.equal(page(doc, "general").hidden, query !== "language")
    assert.equal(page(doc, "ai").hidden, query !== "reasoning")
  }
})

test("items inside a provider-hidden subgroup never keep a page alive", () => {
  const { doc, byId, search } = buildSettings()
  setupSettings({ byId, doc, storage: memoryStorage() })
  // The provider switch owns #openai-fields: Gemini is active, so the block is hidden.
  search.value = "base url"
  search.dispatch("input")
  assert.equal(page(doc, "ai").hidden, true)
  assert.equal(byId("settings-search-empty").hidden, false)
})

test("a query with no matches shows the empty note and clearing restores the tab layout", () => {
  const { doc, byId, search } = buildSettings()
  const settings = setupSettings({ byId, doc, storage: memoryStorage({ [SETTINGS_TAB_STORAGE_KEY]: "ai" }) })
  search.value = "zzz-no-match"
  search.dispatch("input")
  assert.equal(byId("settings-search-empty").hidden, false)
  assert.equal(page(doc, "ai").hidden, true)

  search.value = ""
  search.dispatch("input")
  assert.equal(byId("settings-search-empty").hidden, true)
  assert.equal(doc.querySelector(".settings-tabs").hidden, false)
  assert.equal(page(doc, "ai").hidden, false)
  assert.equal(page(doc, "general").hidden, true)
  assert.equal(settings.activeTab, "ai")
})

test("the about page shows the running version", () => {
  const { doc, byId } = buildSettings()
  setupSettings({ byId, doc, storage: memoryStorage(), version: "9.9.9" })
  assert.equal(byId("settings-version").textContent, "9.9.9")
})

test("the settings window opens modally, focuses search and restores its trigger on close", () => {
  const { doc, byId, root, ids, search } = buildSettings()
  const trigger = { focus() { this.focused = true } }
  doc.activeElement = trigger
  ids.set("settings-dialog", root)
  const close = element("button")
  ids.set("close-settings", close)
  root.open = false
  root.showModal = () => { root.open = true }
  root.close = () => { root.open = false; root.dispatch("close") }
  const settings = setupSettings({ byId, doc, storage: memoryStorage() })
  settings.open()
  assert.equal(root.open, true)
  assert.equal(search.focused, true)
  close.dispatch("click")
  assert.equal(root.open, false)
  assert.equal(trigger.focused, true)
})
