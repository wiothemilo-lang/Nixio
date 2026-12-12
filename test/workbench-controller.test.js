import assert from "node:assert/strict"
import test from "node:test"

import { WORKSPACE_PREFS_KEY } from "../src/workspace-ui.js"
import { THEME_STORAGE_KEY } from "../src/theme.js"
import { EDITOR_TABS_KEY } from "../src/editor-tabs.js"
import { setupShortcuts } from "../src/controllers/shortcuts.js"

// A deliberately small DOM: elements keep their attributes, listeners and children, and the
// document answers the attribute selectors the workbench queries.
const camel = (name) => name.replace(/-([a-z])/g, (_, c) => c.toUpperCase())

function element(tag = "div", attributes = {}) {
  const listeners = new Map()
  const node = {
    tagName: tag.toUpperCase(),
    dataset: {},
    attributes: {},
    style: { setProperty(key, value) { node.style[key] = value } },
    children: [],
    hidden: false,
    disabled: false,
    textContent: "",
    title: "",
    tabIndex: 0,
    clicks: 0,
    parent: null,
    setAttribute(name, value) {
      node.attributes[name] = String(value)
      if (name.startsWith("data-")) node.dataset[camel(name.slice(5))] = String(value)
    },
    getAttribute(name) { return node.attributes[name] ?? null },
    removeAttribute(name) { delete node.attributes[name] },
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, [])
      listeners.get(type).push(handler)
    },
    dispatch(type, event = {}) {
      const full = { type, target: node, currentTarget: node, preventDefault() { full.defaultPrevented = true }, stopPropagation() {}, ...event }
      for (const handler of listeners.get(type) ?? []) handler(full)
      if (type === "click") node.onclick?.(full)
      return full
    },
    append(...nodes) {
      for (const child of nodes) child.parent = node
      node.children.push(...nodes)
    },
    replaceChildren(...nodes) {
      node.children = []
      node.append(...nodes)
    },
    querySelector(selector) { return node.querySelectorAll(selector)[0] ?? null },
    querySelectorAll(selector) { return descendants(node).filter((child) => matches(child, selector)) },
    closest(selector) {
      for (let current = node; current; current = current.parent) if (matches(current, selector)) return current
      return null
    },
    contains(other) { return descendants(node).includes(other) || other === node },
    focus() { globalThis.document.activeElement = node },
    click() {
      node.clicks++
      node.dispatch("click")
    },
    scrollIntoView() {},
    scrollTo() {},
    getBoundingClientRect() { return { left: 0, top: 0, bottom: 20, width: 100, height: 20 } },
    setPointerCapture() {},
  }
  for (const [name, value] of Object.entries(attributes)) node.setAttribute(name, value)
  return node
}

function descendants(node) {
  return node.children.flatMap((child) => [child, ...descendants(child)])
}

function matches(node, selector) {
  return selector.split(",").some((part) => {
    const attribute = /^\s*\[([\w-]+)(?:(\^?=)["']?([^"'\]]*)["']?)?\]\s*$/.exec(part)
    if (attribute) {
      const name = attribute[1]
      const value = name.startsWith("data-") ? node.dataset[camel(name.slice(5))] : node.attributes[name]
      return value !== undefined && (attribute[2] === undefined
        || (attribute[2] === "^=" ? value.startsWith(attribute[3]) : value === attribute[3]))
    }
    const id = /^\s*#([\w-]+)\s*$/.exec(part)
    if (id) return (node.attributes.id ?? node.id) === id[1]
    const className = /^\s*\.([\w-]+)\s*$/.exec(part)
    if (className) return String(node.className ?? node.attributes.class ?? "").split(" ").includes(className[1])
    return false
  })
}

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial))
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  }
}

function buildShell({ height = 1080, width = 1600, storage = memoryStorage() } = {}) {
  const body = element("body")
  const ids = new Map()
  const add = (tag, attributes = {}, parent = body) => {
    const node = element(tag, attributes)
    parent.append(node)
    if (attributes.id) ids.set(attributes.id, node)
    return node
  }
  for (const id of ["editor", "primary-sidebar", "bottom-panel", "bottom-sash", "zen-exit", "toggle-sidebar",
    "toggle-bottom-panel", "toggle-inspector", "toggle-theme", "command-center", "bottom-panel-close", "problems-refresh",
    "problems-list", "problems-summary", "bottom-problems-count", "bottom-tasks-count", "status-problems", "status-tasks",
    "status-ai", "status-ai-text", "status-lang", "status-zoom", "status-project", "status-page", "status-errors",
    "status-warnings", "explorer-project-name", "explorer-mode", "page-filter", "page-filter-empty", "pages",
    "editor-tabs", "zoom-level", "open-chat", "fit-page", "open-project", "save-project", "stage", "canvas-empty", "empty-add-images",
    "sidebar-sash", "agent-sash", "properties-sash", "local-processing", "run-local-ocr", "open-find", "source-language",
    "target-language", "bottom-pane-tasks", "bottom-pane-problems", "bottom-pane-history"]) add("div", { id })
  add("button", { id: "open-unplaced" })
  add("span", { id: "page-unplaced-count" })
  const queueSection = add("section", { id: "queue-section" }, ids.get("primary-sidebar"))
  add("h3", { id: "queue-heading" }, queueSection)
  add("ol", { id: "queue" }, queueSection)
  const chat = add("aside", { id: "chat-panel" })
  chat.hidden = true
  for (const view of ["explorer", "translate", "glossary", "settings"]) add("section", { "data-sidebar-view": view })
  for (const view of ["explorer", "translate", "glossary", "properties", "settings"]) add("button", { "data-activity": view })
  for (const tab of ["history", "problems"]) add("button", { "data-activity-bottom": tab })
  for (const tab of ["tasks", "problems", "history"]) add("button", { "data-bottom-tab": tab, id: "bottom-tab-" + tab })
  const menubar = add("nav", { id: "menubar" })
  const menu = add("div", {}, menubar)
  const trigger = add("button", { id: "menu-view-trigger", "data-menu-trigger": "", "aria-controls": "menu-view" }, menu)
  const popup = add("div", { id: "menu-view", class: "menu-popup", role: "menu" }, menu)
  popup.hidden = true
  const proxyItem = add("button", { role: "menuitem", "data-proxy": "open-find" }, popup)
  const ocrItem = add("button", { role: "menuitem", "data-proxy": "run-local-ocr", "data-proxy-requires": "local-processing" }, popup)
  const zenItem = add("button", { role: "menuitem", "data-workbench": "zen" }, popup)
  // Real markup wires several rows straight to an element id, with no data-* hook for the delegate.
  const idItem = add("button", { role: "menuitem", id: "open-templates" }, popup)
  const darkItem = add("button", { role: "menuitemradio", "data-theme-choice": "dark" }, popup)
  const glossaryLeaf = add("button", { "data-activity-target": "glossary" })
  add("button", { id: "open-settings", "data-workbench": "view-settings" })

  ids.get("local-processing").hidden = true
  ids.get("zoom-level").textContent = "93%"
  const sourceSelect = ids.get("source-language")
  sourceSelect.selectedOptions = [{ textContent: "Tiếng Nhật" }]
  const targetSelect = ids.get("target-language")
  targetSelect.selectedOptions = [{ textContent: "Tiếng Việt" }]
  ids.get("open-chat").onclick = () => { chat.hidden = !chat.hidden }

  const documentListeners = new Map()
  const shellState = { openDialog: null }
  const doc = {
    body,
    activeElement: null,
    documentElement: { dataset: {}, style: { setProperty(key, value) { doc.documentElement.style[key] = value } } },
    createElement: (tag) => element(tag),
    createElementNS: (_ns, tag) => element(tag),
    querySelector: (selector) => (selector === "dialog[open]" ? shellState.openDialog : body.querySelector(selector)),
    querySelectorAll: (selector) => {
      if (selector === "#menubar [data-menu-trigger]") return menubar.querySelectorAll("[data-menu-trigger]")
      return body.querySelectorAll(selector)
    },
    addEventListener(type, handler, capture) {
      if (!documentListeners.has(type)) documentListeners.set(type, [])
      const list = documentListeners.get(type)
      if (capture) list.unshift(handler)
      else list.push(handler)
    },
    dispatchEvent(event) {
      for (const handler of documentListeners.get(event.type) ?? []) handler(event)
      return !event.defaultPrevented
    },
    fire(type, event) {
      const full = { type, preventDefault() { full.defaultPrevented = true }, stopPropagation() {}, ...event }
      for (const handler of documentListeners.get(type) ?? []) handler(full)
      return full
    },
  }
  globalThis.document = doc
  const win = {
    innerWidth: width,
    innerHeight: height,
    location: { hash: "#editor" },
    addEventListener() {},
    requestAnimationFrame: (callback) => { callback(); return 1 },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
  }
  const byId = (id) => ids.get(id) ?? null
  return { doc, win, byId, storage, chat, trigger, popup, proxyItem, ocrItem, zenItem, darkItem, idItem, glossaryLeaf, shellState }
}

globalThis.CustomEvent = class {
  constructor(type, init = {}) {
    this.type = type
    this.detail = init.detail
    this.cancelable = Boolean(init.cancelable)
    this.defaultPrevented = false
  }
  preventDefault() { this.defaultPrevented = true }
}

const { setupWorkbench } = await import("../src/controllers/workbench.js")

function pageFixture(id, name, extra = {}) {
  return { id, name, boxes: [], ...extra }
}

function setup(options = {}) {
  const shell = buildShell(options)
  const pages = [pageFixture("p1", "001.png"), pageFixture("p2", "002.png", { translationJob: { state: "error" } })]
  const state = { projectId: "proj", pages, translating: false }
  let current = pages[0]
  const calls = { selected: [], revealed: [], history: [] }
  let workbench
  const selectPage = (page) => {
    current = page
    calls.selected.push(page?.id ?? null)
    workbench?.refresh()
  }
  workbench = setupWorkbench({
    byId: shell.byId,
    doc: shell.doc,
    win: shell.win,
    storage: shell.storage,
    t: (key, params) => (params ? `${key}:${JSON.stringify(params)}` : key),
    state,
    selectPage,
    selectedPage: () => current,
    projectInfo: () => ({ name: "Demo", saved: false }),
    translationSignature: () => "sig",
    setHistoryOpen: (open) => calls.history.push(open),
    collectProblems: () => ({
      pageIssues: [{ text: "001.png · overflow", page: pages[0] }],
      findings: [{ severity: "error", pageIndex: 2, message: "untranslated" }],
    }),
    revealProblem: (problem) => calls.revealed.push(problem),
    ...options.deps,
  })
  return { ...shell, workbench, state, calls, pages, selectPage }
}

function installEditorShortcuts(shell) {
  globalThis.window = shell.win
  const page = shell.pages[0]
  const box = { id: "b1", x: 0.5, y: 0.5, w: 0.2, h: 0.2 }
  page.image = { naturalWidth: 100, naturalHeight: 100 }
  page.boxes = [box]
  shell.state.boxId = box.id
  shell.state.selectedBoxIds = new Set([box.id])
  const calls = { rendered: 0, deleted: 0, checkpoints: 0 }
  setupShortcuts({
    state: shell.state,
    byId: shell.byId,
    stage: shell.byId("stage"),
    gestures: {},
    selectedPage: () => page,
    selectedBox: () => page.boxes.find((item) => item.id === shell.state.boxId),
    projectBusy: () => false,
    editorSnapshot: () => structuredClone({ pages: shell.pages, boxId: box.id, settings: {} }),
    formEditing: () => false,
    renderCanvas: () => calls.rendered++,
    recordNudge: () => calls.checkpoints++,
    deleteSelectedBoxes() {
      calls.deleted++
      page.boxes = []
      shell.state.boxId = null
      shell.state.selectedBoxIds.clear()
    },
  })
  return { box, calls }
}

test("consumed menu arrows navigate without moving the selected speech bubble", () => {
  const shell = setup()
  const { box, calls } = installEditorShortcuts(shell)
  const before = { ...box }
  shell.trigger.dispatch("click")
  shell.proxyItem.focus()
  const event = shell.popup.dispatch("keydown", { key: "ArrowDown", target: shell.proxyItem })
  shell.doc.fire("keydown", event)
  shell.doc.fire("keyup", event)

  assert.equal(event.defaultPrevented, true)
  assert.equal(shell.doc.activeElement, shell.zenItem)
  assert.deepEqual(box, before)
  assert.deepEqual(calls, { rendered: 0, deleted: 0, checkpoints: 0 })
})

test("consumed Delete closes an inactive tab without deleting the selected speech bubble", () => {
  const shell = setup()
  shell.selectPage(shell.pages[1])
  shell.selectPage(shell.pages[0])
  const { box, calls } = installEditorShortcuts(shell)
  const strip = shell.byId("editor-tabs")
  const target = strip.children.find((tab) => tab.dataset.pageId === "p2").children[0]
  target.focus()
  const event = target.dispatch("keydown", { key: "Delete" })
  shell.doc.fire("keydown", event)

  assert.equal(event.defaultPrevented, true)
  assert.deepEqual(strip.children.map((tab) => tab.dataset.pageId), ["p1"])
  assert.equal(shell.state.boxId, box.id)
  assert.deepEqual(shell.pages[0].boxes, [box])
  assert.deepEqual(calls, { rendered: 0, deleted: 0, checkpoints: 0 })
})

test("the shell applies stored layout preferences and keeps the bottom panel folded on short screens", () => {
  const storage = memoryStorage({
    [WORKSPACE_PREFS_KEY]: JSON.stringify({ sidebarWidth: 300, bottomCollapsed: false, sidebarView: "translate" }),
  })
  const { doc, byId } = setup({ storage, height: 768, width: 1366 })
  const root = doc.documentElement
  assert.equal(root.style["--sidebar-w"], "300px")
  assert.equal(root.dataset.sidebarView, "translate")
  assert.equal(root.dataset.agentMode, "dock")
  assert.equal(byId("bottom-panel").hidden, true, "a 768px-tall window starts with the bottom panel folded")
  assert.equal(root.dataset.workbenchActions.includes("toggle-bottom"), true)
  const views = doc.querySelectorAll("[data-sidebar-view]")
  assert.deepEqual(views.map((view) => view.hidden), [true, false, true, true])
})

test("activity items switch views, collapse the active one and keep aria-pressed in sync", () => {
  const { doc, byId, storage, glossaryLeaf } = setup()
  const [explorer, translate] = doc.querySelectorAll("[data-activity]")
  assert.equal(explorer.getAttribute("aria-pressed"), "true")
  explorer.dispatch("click")
  assert.equal(doc.documentElement.dataset.sidebarCollapsed, "true")
  assert.equal(explorer.getAttribute("aria-pressed"), "false")
  translate.dispatch("click")
  assert.equal(doc.documentElement.dataset.sidebarCollapsed, "false")
  assert.equal(translate.getAttribute("aria-pressed"), "true")
  doc.fire("click", { target: glossaryLeaf })
  assert.equal(doc.documentElement.dataset.sidebarView, "glossary")
  assert.equal(JSON.parse(storage.getItem(WORKSPACE_PREFS_KEY)).sidebarView, "glossary")
  byId("toggle-sidebar").dispatch("click")
  assert.equal(byId("toggle-sidebar").getAttribute("aria-pressed"), "false")
})

test("the title bar settings button reveals Settings from a collapsed sidebar and leaves zen", () => {
  const storage = memoryStorage({
    [WORKSPACE_PREFS_KEY]: JSON.stringify({ sidebarCollapsed: true, sidebarView: "explorer" }),
  })
  const { doc, byId } = setup({ storage })
  // Zen hides every panel; asking for Settings must therefore leave it instead of opening the view
  // behind a hidden sidebar, which is what made the button look dead.
  doc.fire("click", { target: doc.querySelector('[data-workbench="zen"]') })
  assert.equal(doc.documentElement.dataset.zen, "true")

  doc.fire("click", { target: byId("open-settings") })
  assert.equal(doc.documentElement.dataset.zen, "false")
  assert.equal(doc.documentElement.dataset.sidebarView, "settings")
  assert.equal(doc.documentElement.dataset.sidebarCollapsed, "false")
  assert.equal(doc.querySelector('[data-sidebar-view="settings"]').hidden, false)

  // A second press keeps the view open instead of collapsing it like an activity item would.
  doc.fire("click", { target: byId("open-settings") })
  assert.equal(doc.documentElement.dataset.sidebarView, "settings")
  assert.equal(doc.documentElement.dataset.sidebarCollapsed, "false")
  assert.equal(JSON.parse(storage.getItem(WORKSPACE_PREFS_KEY)).sidebarView, "settings")
})

test("the advertised glossary action reveals a collapsed sidebar without toggling it closed", () => {
  const storage = memoryStorage({
    [WORKSPACE_PREFS_KEY]: JSON.stringify({ sidebarCollapsed: true, sidebarView: "explorer" }),
  })
  const { doc, win } = setup({ storage })
  assert.ok(doc.documentElement.dataset.workbenchActions.split(" ").includes("view-glossary"))
  win.location.hash = "#library"
  for (let index = 0; index < 2; index++) {
    const event = new CustomEvent("nixio:workbench", { detail: { action: "view-glossary" }, cancelable: true })
    doc.dispatchEvent(event)
    assert.equal(event.defaultPrevented, true)
    assert.equal(win.location.hash, "editor")
    assert.equal(doc.documentElement.dataset.sidebarView, "glossary")
    assert.equal(doc.documentElement.dataset.sidebarCollapsed, "false")
    assert.equal(doc.querySelector('[data-sidebar-view="glossary"]').hidden, false)
  }
  assert.equal(JSON.parse(storage.getItem(WORKSPACE_PREFS_KEY)).sidebarView, "glossary")
})

test("the bottom panel reveals Problems with real findings and routes a row back to the editor", () => {
  const { doc, byId, calls } = setup()
  const event = new CustomEvent("nixio:workbench", { detail: { action: "toggle-bottom" }, cancelable: true })
  doc.dispatchEvent(event)
  assert.equal(event.defaultPrevented, true)
  assert.equal(byId("bottom-panel").hidden, false)
  doc.querySelectorAll("[data-activity-bottom]")[1].dispatch("click")
  assert.equal(byId("bottom-pane-problems").hidden, false)
  const rows = byId("problems-list").children
  assert.equal(rows.length, 2)
  assert.equal(byId("bottom-problems-count").textContent, "2")
  assert.match(byId("problems-summary").textContent, /ide\.problems\.summary/)
  rows[1].children[0].onclick()
  assert.equal(calls.revealed.at(-1).finding.message, "untranslated")
  byId("bottom-tab-history").dispatch("click")
  assert.deepEqual(calls.history, [true], "the History tab opens the timeline")
  byId("bottom-panel-close").dispatch("click")
  assert.equal(byId("bottom-panel").hidden, true)
  assert.deepEqual(calls.history, [true, false])
})

test("menus mirror their target controls and proxies press the real button", () => {
  const { doc, byId, trigger, popup, proxyItem, ocrItem, darkItem, storage } = setup()
  trigger.dispatch("click")
  assert.equal(popup.hidden, false)
  assert.equal(trigger.getAttribute("aria-expanded"), "true")
  assert.equal(ocrItem.hidden, true, "OCR stays hidden while the local OCR section is unavailable")
  doc.fire("click", { target: proxyItem })
  assert.equal(byId("open-find").clicks, 1)
  assert.equal(popup.hidden, true, "choosing an item closes the menu")
  doc.fire("click", { target: darkItem })
  assert.equal(doc.documentElement.dataset.theme, "dark")
  assert.equal(storage.getItem(THEME_STORAGE_KEY), "dark")
  trigger.dispatch("keydown", { key: "ArrowDown" })
  assert.equal(popup.hidden, false)
  popup.dispatch("keydown", { key: "Escape" })
  assert.equal(popup.hidden, true)
})

test("arrow keys enter the first or last item of a mouse-opened menu", () => {
  const { doc, trigger, popup, proxyItem, darkItem } = setup()
  trigger.focus()
  trigger.dispatch("click")
  assert.equal(popup.hidden, false)
  assert.equal(doc.activeElement, trigger)
  trigger.dispatch("keydown", { key: "ArrowDown" })
  assert.equal(doc.activeElement, proxyItem)
  trigger.focus()
  trigger.dispatch("keydown", { key: "ArrowUp" })
  assert.equal(doc.activeElement, darkItem)
})

test("menu actions restore trigger focus before running and preserve action-owned focus", () => {
  const { doc, byId, trigger, popup, proxyItem, darkItem } = setup()
  trigger.dispatch("keydown", { key: "ArrowDown" })
  darkItem.focus()
  doc.fire("click", { target: darkItem })
  assert.equal(popup.hidden, true)
  assert.equal(doc.activeElement, trigger)
  assert.equal(doc.documentElement.dataset.theme, "dark")

  const target = byId("open-find")
  target.onclick = () => {
    assert.equal(doc.activeElement, trigger, "focus is restored before the command opens its UI")
    target.focus()
  }
  trigger.dispatch("keydown", { key: "ArrowDown" })
  doc.fire("click", { target: proxyItem })
  assert.equal(doc.activeElement, target, "the action keeps the focus it establishes")
})

test("Escape dismisses a menu opened by click and returns focus to its trigger", () => {
  const { doc, trigger, popup } = setup()
  trigger.focus()
  trigger.dispatch("click")
  assert.equal(popup.hidden, false)
  assert.equal(doc.activeElement, trigger, "a mouse-opened menu leaves focus on the trigger")
  doc.fire("keydown", { key: "Escape" })
  assert.equal(popup.hidden, true, "Escape must close the popup while focus sits on the trigger")
  assert.equal(trigger.getAttribute("aria-expanded"), "false")
  assert.equal(doc.activeElement, trigger)
  doc.fire("keydown", { key: "Escape" })
  assert.equal(trigger.getAttribute("aria-expanded"), "false", "a second Escape is a no-op")
})

test("a menu row wired straight to an id closes the menu and leaves a dialog its focus", () => {
  const { doc, trigger, popup, idItem, shellState } = setup()
  const dialog = { id: "template-dialog" }
  const dialogField = { id: "template-name" }
  idItem.onclick = () => {
    shellState.openDialog = dialog
    doc.activeElement = dialogField
  }
  trigger.dispatch("click")
  assert.equal(popup.hidden, false)
  // A real click runs the row's own handler at the target, then bubbles to the document delegate.
  idItem.dispatch("click")
  doc.fire("click", { target: idItem })
  assert.equal(popup.hidden, true, "the menu must not stay on top of the dialog the row opened")
  assert.equal(doc.activeElement, dialogField, "the dialog keeps the focus it established")

  shellState.openDialog = null
  idItem.onclick = () => {}
  trigger.dispatch("click")
  idItem.dispatch("click")
  doc.fire("click", { target: idItem })
  assert.equal(popup.hidden, true)
  assert.equal(doc.activeElement, trigger, "without a dialog, focus returns to the menubar trigger")
})


test("theme events and the title bar button walk dark, light and system", () => {
  const { doc, byId, storage } = setup()
  const event = new CustomEvent("nixio:theme", { detail: { mode: "light" }, cancelable: true })
  doc.dispatchEvent(event)
  assert.equal(event.defaultPrevented, true)
  assert.equal(doc.documentElement.dataset.theme, "light")
  byId("toggle-theme").dispatch("click")
  assert.equal(storage.getItem(THEME_STORAGE_KEY), "system")
  assert.match(byId("toggle-theme").title, /ide\.theme\.current/)
})

test("layout shortcuts toggle panels, the Ctrl+K Z chord enters zen and Escape leaves it", () => {
  const { doc, byId } = setup()
  const key = (init) => doc.fire("keydown", { target: { closest: () => null }, ...init })
  assert.equal(key({ key: "b", ctrlKey: true }).defaultPrevented, true)
  assert.equal(doc.documentElement.dataset.sidebarCollapsed, "true")
  key({ key: "j", ctrlKey: true })
  assert.equal(byId("bottom-panel").hidden, false)
  key({ key: "i", metaKey: true })
  assert.equal(byId("chat-panel").hidden, false)
  key({ key: "k", ctrlKey: true })
  key({ key: "z" })
  assert.equal(doc.documentElement.dataset.zen, "true")
  assert.equal(byId("zen-exit").hidden, false)
  key({ key: "Escape" })
  assert.equal(doc.documentElement.dataset.zen, "false")
  key({ key: "s", ctrlKey: true })
  assert.equal(byId("save-project").clicks, 1)
  key({ key: "o", ctrlKey: true })
  assert.equal(byId("open-project").clicks, 1)
  key({ key: "m", ctrlKey: true, shiftKey: true })
  assert.equal(byId("bottom-pane-problems").hidden, false)
})

test("splitters resize from the keyboard and persist the size", () => {
  const { byId, storage, doc } = setup()
  const sash = byId("sidebar-sash")
  const event = sash.dispatch("keydown", { key: "ArrowRight", shiftKey: true })
  assert.equal(event.defaultPrevented, true)
  assert.equal(JSON.parse(storage.getItem(WORKSPACE_PREFS_KEY)).sidebarWidth, 264 + 32)
  assert.equal(sash.getAttribute("aria-valuenow"), "296")
  byId("agent-sash").dispatch("keydown", { key: "Home" })
  assert.equal(JSON.parse(storage.getItem(WORKSPACE_PREFS_KEY)).agentWidth, 720, "Home on the agent sash grows it towards the canvas")
  sash.dispatch("pointerdown", { button: 0, clientX: 100, pointerId: 1 })
  sash.dispatch("pointermove", { clientX: 140 })
  assert.equal(doc.documentElement.style["--sidebar-w"], "336px")
  sash.dispatch("pointerup", {})
  assert.equal(JSON.parse(storage.getItem(WORKSPACE_PREFS_KEY)).sidebarWidth, 336)
})

test("editor tabs follow the open page, persist per project and close from the strip", () => {
  const { workbench, byId, storage, calls } = setup()
  workbench.refresh()
  const strip = byId("editor-tabs")
  assert.equal(strip.children.length, 1)
  assert.equal(strip.children[0].dataset.pageId, "p1")
  assert.deepEqual(JSON.parse(storage.getItem(EDITOR_TABS_KEY)).proj, { open: ["p1"], active: "p1" })
  assert.equal(byId("status-page").textContent, 'ide.status.page:{"current":1,"total":2}')
  assert.equal(byId("status-errors").textContent, "1", "the failed translation job counts as an error")
  assert.equal(byId("status-lang").textContent, "Tiếng Nhật → Tiếng Việt")
  calls.selected.length = 0
  workbench.renderTabs()
  const main = strip.children[0].children[0]
  main.dispatch("click")
  assert.deepEqual(calls.selected, [], "clicking the active tab keeps the page")
})

test("closing an active tab selects its neighbour before reconciling without reopening it", () => {
  const { doc, workbench, byId, storage, calls, pages, state, selectPage } = setup()
  workbench.refresh()
  selectPage(pages[1])
  selectPage(pages[0])
  const main = byId("editor-tabs").children[0].children[0]
  main.focus()
  main.dispatch("keydown", { key: "Delete" })
  workbench.refresh()
  assert.deepEqual(JSON.parse(storage.getItem(EDITOR_TABS_KEY)).proj, { open: ["p2"], active: "p2" })
  assert.equal(calls.selected.at(-1), "p2")
  assert.deepEqual(state.pages.map((page) => page.id), ["p1", "p2"], "closing a tab does not remove its project page")
  assert.equal(doc.activeElement, byId("editor-tabs").children[0].children[0])
})

test("closing the last tab leaves an empty editor until a project page is selected again", () => {
  const { doc, workbench, byId, storage, calls, pages, state, selectPage } = setup()
  workbench.refresh()
  const main = byId("editor-tabs").children[0].children[0]
  main.focus()
  main.dispatch("keydown", { key: "Delete" })
  workbench.refresh()
  assert.deepEqual(JSON.parse(storage.getItem(EDITOR_TABS_KEY)).proj, { open: [], active: null })
  assert.equal(calls.selected.at(-1), null)
  assert.equal(byId("editor-tabs").children.length, 0)
  assert.equal(byId("status-page").textContent, "ide.status.noPage")
  assert.equal(doc.activeElement, byId("empty-add-images"))
  assert.equal(state.pages.length, 2)
  selectPage(pages[1])
  assert.deepEqual(JSON.parse(storage.getItem(EDITOR_TABS_KEY)).proj, { open: ["p2"], active: "p2" })
})

test("closing an inactive tab keeps the displayed page without selecting another page", () => {
  const { workbench, byId, storage, calls, pages, selectPage } = setup()
  workbench.refresh()
  selectPage(pages[1])
  calls.selected.length = 0
  byId("editor-tabs").children[0].children[1].onclick({ stopPropagation() {} })
  workbench.refresh()
  assert.deepEqual(JSON.parse(storage.getItem(EDITOR_TABS_KEY)).proj, { open: ["p2"], active: "p2" })
  assert.deepEqual(calls.selected, [])
})

test("Close Others and Close to the Right select the retained tab before reconciliation", () => {
  for (const action of ["ide.tabs.closeOthers", "ide.tabs.closeRight"]) {
    const { doc, workbench, byId, storage, calls, pages, state, selectPage } = setup()
    workbench.refresh()
    selectPage(pages[1])
    const first = byId("editor-tabs").children[0]
    first.dispatch("contextmenu", { clientX: 0, clientY: 0 })
    const menu = doc.body.children.find((node) => node.id === "tab-context-menu")
    menu.children.find((item) => item.textContent === action).onclick()
    workbench.refresh()
    assert.deepEqual(JSON.parse(storage.getItem(EDITOR_TABS_KEY)).proj, { open: ["p1"], active: "p1" }, action)
    assert.equal(calls.selected.at(-1), "p1", action)
    assert.equal(state.pages.length, 2)
    assert.equal(doc.activeElement, byId("editor-tabs").children[0].children[0])
  }
})

test("background tasks reveal the Tasks tab once on a tall window and update the status bar", () => {
  const { workbench, byId } = setup({ height: 1080 })
  workbench.onTasks(2)
  assert.equal(byId("bottom-panel").hidden, false)
  assert.equal(byId("bottom-pane-tasks").hidden, false)
  assert.equal(byId("status-tasks").hidden, false)
  assert.equal(byId("bottom-tasks-count").textContent, "2")
  workbench.onTasks(0)
  assert.equal(byId("status-tasks").hidden, true)
  assert.deepEqual(workbench.pageStatus({ boxes: [] }), { status: "empty", label: "ide.pageStatus.empty" })
})

test("a page with open QA findings is marked for review in the explorer and the status bar", () => {
  const done = { id: "p3", name: "003.png", boxes: [{ text: "Xin chào", cleanup: true }], translationJob: { state: "done", signature: "sig" } }
  const { workbench, byId, state } = setup({ deps: { openIssues: (page) => (page === done ? 2 : 0) } })
  state.pages.push(done)
  workbench.refresh()
  assert.deepEqual(workbench.pageStatus(done), { status: "review", label: "ide.pageStatus.review" })
  assert.equal(byId("status-warnings").textContent, "1", "the page with open findings")
  assert.equal(byId("status-errors").textContent, "1", "the failed translation page is still counted as an error")
  // Without a lookup the same page is simply finished.
  const plain = setup()
  assert.equal(plain.workbench.pageStatus(done).status, "done")
})

test("the explorer filter hides rows that do not match and reports an empty result", () => {
  const { byId, workbench } = setup()
  const list = byId("pages")
  const first = element("li")
  first.dataset.pageName = "001.png"
  const second = element("li")
  second.dataset.pageName = "cover.png"
  list.append(first, second)
  byId("page-filter").value = "cov"
  workbench.applyPageFilter()
  assert.equal(first.hidden, true)
  assert.equal(second.hidden, false)
  byId("page-filter").value = "zzz"
  workbench.applyPageFilter()
  assert.equal(byId("page-filter-empty").hidden, false)
  byId("explorer-mode").dispatch("click")
  assert.equal(list.dataset.mode, "thumbs")
})


test("the current page's queue opens from the editor and Escape returns focus", () => {
  const { workbench, pages, state, byId, doc } = setup({ width: 1100 })
  const shortcut = byId("open-unplaced")
  shortcut.isConnected = true
  workbench.refreshUnplaced()
  assert.equal(shortcut.hidden, true)
  pages[0].unplaced = [{ text: "Page dialogue" }]
  state.queue = ["Chapter dialogue"]
  workbench.refreshUnplaced()
  assert.equal(shortcut.hidden, false)
  assert.match(shortcut.getAttribute("aria-label"), /"count":2/)
  shortcut.click()
  assert.equal(doc.documentElement.dataset.sidebarView, "translate")
  assert.equal(doc.activeElement, byId("queue-heading"))
  doc.fire("keydown", { key: "Escape", target: doc.activeElement })
  assert.equal(doc.documentElement.dataset.sidebarView, "explorer")
  assert.equal(doc.documentElement.dataset.sidebarCollapsed, "false")
  assert.equal(doc.activeElement, shortcut)
})

test("unplaced issues use the script queue; other issues return to the canvas", () => {
  const { workbench, byId, calls, doc } = setup({ deps: {
    collectProblems: () => ({ pageIssues: [
      { kind: "unplaced", text: "Unplaced line" },
      { text: "Overflowing frame" },
    ], findings: [] }),
  } })
  workbench.revealBottom("problems")
  const [unplaced, overflow] = byId("problems-list").children.map((row) => row.children[0])
  unplaced.click()
  assert.equal(calls.revealed.at(-1).kind, "unplaced")
  assert.equal(doc.activeElement, byId("queue-heading"))
  overflow.click()
  assert.equal(calls.revealed.at(-1).text, "Overflowing frame")
  assert.equal(doc.activeElement, byId("stage"))
})

test("problems panel renders a reload action for missing fonts while keeping row click jumping to the box", () => {
  const reloaded = []
  const { workbench, byId, calls, doc } = setup({ deps: {
    reloadFont: (family) => reloaded.push(family),
    collectProblems: () => ({ pageIssues: [
      { kind: "font-missing", severity: "warning", family: "Chapter Hand", reloadable: true, text: 'Missing "Chapter Hand" · 2 pages, 3 boxes' },
      { kind: "font-loading", severity: "info", family: "Baloo 2", reloadable: false, text: 'Loading "Baloo 2"' },
    ], findings: [] }),
  } })
  workbench.revealBottom("problems")
  const [missingRow, loadingRow] = byId("problems-list").children
  assert.equal(missingRow.className, "problem-item-with-action")
  assert.equal(missingRow.children.length, 2)
  assert.equal(missingRow.children[0].dataset.severity, "warning")
  assert.equal(missingRow.children[1].dataset.fontReload, "Chapter Hand")

  missingRow.children[0].click()
  assert.equal(calls.revealed.at(-1).family, "Chapter Hand")
  assert.equal(doc.activeElement, byId("stage"))

  missingRow.children[1].click()
  assert.deepEqual(reloaded, ["Chapter Hand"])

  assert.equal(loadingRow.children.length, 1)
  assert.equal(loadingRow.children[0].dataset.severity, "info")
})
