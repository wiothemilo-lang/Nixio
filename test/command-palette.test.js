import assert from "node:assert/strict"
import test from "node:test"
import { defineCommand, RECENT_COMMANDS_KEY } from "../src/command-registry.js"
import { COMMAND_PALETTE_EVENT, formatShortcut, setupCommandPalette } from "../src/controllers/command-palette.js"
import { buildNixioCommands, nixioCommandContext, THEME_EVENT, WORKBENCH_EVENT } from "../src/nixio-commands.js"
import { messages as en } from "../locales/en.js"
import { messages as ja } from "../locales/ja.js"
import { messages as vi } from "../locales/vi.js"
import { THEME_STORAGE_KEY } from "../src/theme.js"

// Just enough DOM for the palette: elements with attributes, children, listeners, a parent chain
// for closest(), and <dialog> open/close.
function createFakeDocument() {
  const listeners = new Map()
  const dialogs = []
  const doc = {
    activeElement: null,
    documentElement: { dataset: {} },
    createElement(tag) {
      const element = fakeElement(doc, tag)
      if (tag === "dialog") dialogs.push(element)
      return element
    },
    createTextNode: (text) => ({ nodeType: 3, textContent: text }),
    querySelector(selector) {
      if (selector === "dialog[open]") return dialogs.find((dialog) => dialog.open) ?? null
      return null
    },
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, [])
      listeners.get(type).push(handler)
    },
    dispatchEvent(event) {
      for (const handler of listeners.get(event.type) ?? []) handler(event)
      return !event.defaultPrevented
    },
    dialogs,
  }
  doc.body = fakeElement(doc, "body")
  return doc
}

function fakeElement(doc, tag) {
  const listeners = new Map()
  const attributes = new Map()
  const element = {
    tagName: tag.toUpperCase(),
    children: [],
    parentElement: null,
    dataset: {},
    hidden: false,
    open: false,
    value: "",
    textContent: "",
    scrolled: 0,
    setAttribute(name, value) { attributes.set(name, String(value)) },
    getAttribute(name) { return attributes.has(name) ? attributes.get(name) : null },
    removeAttribute(name) { attributes.delete(name) },
    hasAttribute(name) { return attributes.has(name) },
    append(...nodes) {
      for (const node of nodes) {
        node.parentElement = element
        element.children.push(node)
      }
    },
    replaceChildren(...nodes) {
      element.children = []
      element.append(...nodes)
    },
    addEventListener(type, handler) {
      if (!listeners.has(type)) listeners.set(type, [])
      listeners.get(type).push(handler)
    },
    fire(type, init = {}) {
      const event = {
        type,
        target: element,
        defaultPrevented: false,
        propagationStopped: false,
        preventDefault() { event.defaultPrevented = true },
        stopPropagation() { event.propagationStopped = true },
        ...init,
      }
      for (const handler of listeners.get(type) ?? []) handler(event)
      return event
    },
    closest(selector) {
      const role = /^\[role="(.+)"\]$/.exec(selector)?.[1]
      for (let node = element; node; node = node.parentElement) {
        if (role && node.getAttribute?.("role") === role) return node
      }
      return null
    },
    showModal() { element.open = true },
    close() { element.open = false },
    focus() { doc.activeElement = element },
    scrollIntoView() { element.scrolled += 1 },
    text() {
      return element.children.map((child) => (child.text ? child.text() : child.textContent)).join("") || element.textContent
    },
  }
  return element
}

function keydown(target, key, init = {}) {
  return target.fire("keydown", { key, ...init })
}

function documentKey(doc, key, init = {}) {
  const event = {
    type: "keydown",
    key,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    altKey: false,
    defaultPrevented: false,
    preventDefault() { event.defaultPrevented = true },
    ...init,
  }
  doc.dispatchEvent(event)
  return event
}

function memoryStorage() {
  const data = new Map()
  return {
    getItem: (key) => (data.has(key) ? data.get(key) : null),
    setItem: (key, value) => data.set(key, String(value)),
    removeItem: (key) => data.delete(key),
    data,
  }
}

const t = (key, params) => (en[key] ?? key).replace("{label}", params?.label ?? "")

function setup({ context = { hasPage: true }, extra = [] } = {}) {
  const doc = createFakeDocument()
  const ran = []
  const commands = [
    defineCommand({ id: "translate.page", titleKey: "palette.cmd.translate.page", category: "translate", when: (c) => c.hasPage, run: () => ran.push("translate.page") }),
    defineCommand({ id: "edit.undo", titleKey: "palette.cmd.undo", category: "edit", shortcut: "Ctrl+Z", run: () => ran.push("edit.undo") }),
    defineCommand({ id: "view.zoomIn", titleKey: "palette.cmd.zoomIn", category: "view", run: () => ran.push("view.zoomIn") }),
    ...extra,
  ]
  const storage = memoryStorage()
  const errors = []
  const opener = fakeElement(doc, "button")
  opener.focus()
  const palette = setupCommandPalette({
    document: doc,
    t,
    storage,
    getContext: () => context,
    commands,
    isMac: false,
    onError: (error) => errors.push(error),
  })
  const dialog = doc.body.children.find((child) => child.tagName === "DIALOG")
  const [input, list, empty, hint] = dialog.children
  return { doc, palette, dialog, input, list, empty, hint, ran, storage, errors, opener }
}

test("the palette builds an accessible combobox dialog", () => {
  const { palette, dialog, input, list, hint } = setup()
  assert.equal(dialog.id, "command-palette")
  assert.equal(input.getAttribute("role"), "combobox")
  assert.equal(input.getAttribute("aria-controls"), list.id)
  assert.equal(list.getAttribute("role"), "listbox")
  palette.open()
  assert.equal(dialog.getAttribute("aria-label"), "Command palette")
  assert.equal(input.placeholder, "Type a command…")
  assert.equal(hint.textContent, en["palette.hint"])
  assert.equal(list.children.length, 3)
  const [first] = list.children
  assert.equal(first.getAttribute("role"), "option")
  assert.equal(first.getAttribute("aria-selected"), "true")
  assert.equal(input.getAttribute("aria-activedescendant"), first.id)
  assert.equal(first.children[1].textContent, "Translation")
})

test("Ctrl+Shift+P and Cmd+Shift+P toggle the palette and F1 opens it", () => {
  const { doc, palette, opener } = setup()
  const event = documentKey(doc, "P", { ctrlKey: true, shiftKey: true, code: "KeyP" })
  assert.equal(event.defaultPrevented, true)
  assert.equal(palette.isOpen, true)
  documentKey(doc, "p", { metaKey: true, shiftKey: true })
  assert.equal(palette.isOpen, false)
  assert.equal(doc.activeElement, opener, "focus returns to where the palette was opened from")
  documentKey(doc, "F1")
  assert.equal(palette.isOpen, true)
  palette.close()
  documentKey(doc, "p", { ctrlKey: true })
  documentKey(doc, "p", { ctrlKey: true, shiftKey: true, altKey: true })
  documentKey(doc, "F1", { shiftKey: true })
  assert.equal(palette.isOpen, false, "other chords are left to their owners")
})

test("the chord is ignored while another modal dialog is open", () => {
  const { doc, palette } = setup()
  const other = doc.createElement("dialog")
  other.showModal()
  const event = documentKey(doc, "P", { ctrlKey: true, shiftKey: true })
  assert.equal(palette.isOpen, false)
  assert.equal(event.defaultPrevented, false)
  assert.equal(palette.open(), false)
  other.close()
  assert.equal(palette.open(), true)
  assert.equal(palette.open(), true, "a second open keeps the palette open")
})

test("the nixio:command-palette event opens the palette with an optional query", () => {
  const { doc, palette, input } = setup()
  doc.dispatchEvent({ type: COMMAND_PALETTE_EVENT, detail: { query: "zoom" } })
  assert.equal(palette.isOpen, true)
  assert.equal(input.value, "zoom")
  assert.deepEqual(palette.results.map((r) => r.id), ["view.zoomIn"])
})

test("typing filters with highlighted matches and Enter runs the active command", () => {
  const { palette, input, list, ran, storage } = setup()
  palette.open()
  input.value = "undo"
  input.fire("input")
  assert.deepEqual(palette.results.map((r) => r.id), ["edit.undo"])
  const title = list.children[0].children[0]
  assert.equal(title.children[0].tagName, "MARK")
  assert.equal(title.text(), "Undo")
  assert.equal(list.children[0].children[2].textContent, "Ctrl+Z")
  const enter = keydown(input, "Enter")
  assert.equal(enter.defaultPrevented, true)
  assert.deepEqual(ran, ["edit.undo"])
  assert.equal(palette.isOpen, false)
  assert.deepEqual(JSON.parse(storage.getItem(RECENT_COMMANDS_KEY)), ["edit.undo"])
  palette.open()
  assert.equal(palette.results[0].id, "edit.undo", "the recent command leads an empty query")
  assert.equal(list.children[0].children[1].textContent, "Recent")
})

test("arrow keys, Home and End move the active option and wrap", () => {
  const { palette, input, list } = setup()
  palette.open()
  keydown(input, "ArrowDown")
  assert.equal(palette.activeIndex, 1)
  assert.equal(list.children[1].getAttribute("aria-selected"), "true")
  assert.ok(list.children[1].scrolled > 0)
  keydown(input, "End")
  assert.equal(palette.activeIndex, 2)
  keydown(input, "ArrowDown")
  assert.equal(palette.activeIndex, 0)
  keydown(input, "ArrowUp")
  assert.equal(palette.activeIndex, 2)
  keydown(input, "Home")
  assert.equal(palette.activeIndex, 0)
  const tab = keydown(input, "Tab")
  assert.equal(tab.defaultPrevented, true, "Tab stays trapped in the palette")
  keydown(input, "Enter", { isComposing: true })
  assert.equal(palette.isOpen, true, "Enter during IME composition does not run a command")
})

test("Escape closes without reaching document handlers", () => {
  const { palette, input, dialog } = setup()
  palette.open()
  const event = keydown(input, "Escape")
  assert.equal(event.propagationStopped, true)
  assert.equal(palette.isOpen, false)
  palette.open()
  const cancel = dialog.fire("cancel")
  assert.equal(cancel.defaultPrevented, true)
  assert.equal(palette.isOpen, false)
  palette.open()
  dialog.fire("click", { target: dialog })
  assert.equal(palette.isOpen, false, "a backdrop click closes")
})

test("hovering selects and clicking an option runs it", () => {
  const { palette, list, ran } = setup()
  palette.open()
  const option = list.children[2]
  const title = option.children[0]
  list.fire("mousemove", { target: title })
  assert.equal(palette.activeIndex, 2)
  assert.equal(list.fire("mousedown", { target: title }).defaultPrevented, true)
  list.fire("click", { target: title })
  assert.deepEqual(ran, ["view.zoomIn"])
  list.fire("click", { target: list })
  assert.deepEqual(ran, ["view.zoomIn"])
})

test("unavailable commands are hidden and an empty result explains itself", () => {
  const context = { hasPage: false }
  const { palette, input, empty } = setup({ context })
  palette.open()
  assert.ok(!palette.results.some((r) => r.id === "translate.page"))
  input.value = "qqqq"
  input.fire("input")
  assert.equal(empty.hidden, false)
  assert.equal(empty.textContent, en["palette.empty"])
  assert.equal(input.getAttribute("aria-expanded"), "false")
  assert.equal(input.getAttribute("aria-activedescendant"), null)
  keydown(input, "ArrowDown")
  assert.equal(keydown(input, "Enter").defaultPrevented, true)
})

test("a command that became unavailable or throws is reported, not run blindly", async () => {
  const context = { hasPage: true }
  const { palette, input, ran, errors } = setup({
    context,
    extra: [
      defineCommand({ id: "boom", titleKey: "boom", run: () => { throw new Error("sync") } }),
      defineCommand({ id: "later", titleKey: "later", run: () => Promise.reject(new Error("async")) }),
    ],
  })
  palette.open()
  input.value = "translate"
  input.fire("input")
  context.hasPage = false
  keydown(input, "Enter")
  assert.deepEqual(ran, [])
  context.hasPage = true
  for (const query of ["boom", "later"]) {
    palette.open()
    input.value = query
    input.fire("input")
    keydown(input, "Enter")
  }
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(errors.map((error) => error.message), ["sync", "async"])
})

test("refresh relabels an open palette after a locale switch", () => {
  const { palette, input } = setup()
  palette.refresh()
  palette.open()
  palette.refresh()
  assert.equal(input.placeholder, "Type a command…")
})

test("formatShortcut uses Mac modifier glyphs only on Mac", () => {
  assert.equal(formatShortcut("Ctrl+Shift+H", true), "⌘+⇧+H")
  assert.equal(formatShortcut("Ctrl+Z", false), "Ctrl+Z")
  assert.equal(formatShortcut("", true), "")
})

// --- Nixio catalogue -------------------------------------------------------------------------

function fakeButtons(ids, { disabled = [] } = {}) {
  const clicks = []
  const elements = new Map(ids.map((id) => [id, {
    id,
    disabled: disabled.includes(id),
    click() { clicks.push(id) },
  }]))
  return { byId: (id) => elements.get(id) ?? null, clicks, elements }
}

function catalogue(overrides = {}) {
  const doc = createFakeDocument()
  doc.documentElement.dataset.theme = "light"
  const buttons = fakeButtons(overrides.ids ?? [
    "open-project", "translate", "compare-original", "toggle-sidebar", "open-chat", "toggle-theme",
    "bulk-export", "translation-glossary",
  ], overrides)
  const location = { hash: "#editor" }
  const storage = memoryStorage()
  const exported = []
  const locales = []
  const commands = buildNixioCommands({
    byId: buttons.byId,
    document: doc,
    location,
    storage,
    matchMedia: () => ({ matches: true }),
    setLocale: (code) => locales.push(code),
    openZipExport: (pages) => exported.push(pages),
    selectedPage: () => ({ id: "p1" }),
  })
  const find = (id) => commands.find((command) => command.id === id)
  return { doc, buttons, location, storage, exported, locales, commands, find }
}

const editorContext = { hasPage: true, hasProject: true, selectedPages: 0, view: "editor", busy: false, theme: "light", locale: "vi" }

test("every catalogue title and category resolves in all three locales", () => {
  const { commands } = catalogue()
  const keys = new Set(commands.flatMap((command) => [command.titleKey, `palette.category.${command.category}`]))
  keys.add("palette.category.recent")
  for (const key of keys) {
    for (const [name, messages] of [["vi", vi], ["en", en], ["ja", ja]]) {
      assert.equal(typeof messages[key], "string", `${name} is missing ${key}`)
    }
  }
  assert.equal(new Set(commands.map((command) => command.id)).size, commands.length, "command ids are unique")
  assert.ok(Object.isFrozen(commands))
})

test("button commands follow their button's presence and disabled state", () => {
  const { find, buttons } = catalogue({ disabled: ["translate"] })
  assert.equal(find("project.open").when(editorContext), true)
  find("project.open").run()
  assert.deepEqual(buttons.clicks, ["open-project"])
  assert.equal(find("translate.page").when(editorContext), false, "a disabled button hides its command")
  buttons.elements.get("translate").disabled = false
  assert.equal(find("translate.page").when(editorContext), true)
  assert.equal(find("translate.page").when({ ...editorContext, hasPage: false }), false)
  assert.equal(find("project.save").when(editorContext), false, "a missing button hides its command")
  assert.equal(find("export.selected").when(editorContext), false)
  assert.equal(find("export.selected").when({ ...editorContext, selectedPages: 2 }), true)
})

test("export current page opens the ZIP dialog for the open page only", () => {
  const { find, exported } = catalogue()
  assert.equal(find("export.page").when({ ...editorContext, busy: true }), false)
  find("export.page").run()
  assert.deepEqual(exported, [[{ id: "p1" }]])
})

test("workbench commands dispatch the shell event when advertised and fall back otherwise", () => {
  const { doc, find, buttons } = catalogue()
  const events = []
  doc.addEventListener(WORKBENCH_EVENT, (event) => events.push(event.detail.action))
  assert.equal(find("view.zen").when(editorContext), false, "zen has no legacy fallback")
  assert.equal(find("view.toggleBottom").when(editorContext), false)
  find("view.toggleSidebar").run()
  find("view.toggleAgent").run()
  assert.deepEqual(buttons.clicks, ["toggle-sidebar", "open-chat"])
  doc.documentElement.dataset.workbenchActions = "toggle-sidebar toggle-bottom toggle-agent zen"
  for (const id of ["view.toggleSidebar", "view.toggleBottom", "view.toggleAgent", "view.zen"]) {
    assert.equal(find(id).when(editorContext), true)
    find(id).run()
  }
  assert.deepEqual(events, ["toggle-sidebar", "toggle-bottom", "toggle-agent", "zen"])
  assert.deepEqual(buttons.clicks, ["toggle-sidebar", "open-chat"])
})

test("theme commands prefer a nixio:theme handler and fall back to the header toggle", () => {
  const { doc, find, buttons, storage } = catalogue()
  // A three-state toggle (dark → light → system) still lands on the requested theme.
  const cycle = ["dark", "light", "light"]
  let step = 0
  const toggle = buttons.elements.get("toggle-theme")
  toggle.click = () => {
    buttons.clicks.push("toggle-theme")
    doc.documentElement.dataset.theme = cycle[step++ % cycle.length]
  }
  doc.documentElement.dataset.theme = "light"
  step = 2
  find("theme.dark").run()
  assert.deepEqual(buttons.clicks, ["toggle-theme", "toggle-theme"], "light → system(light) → dark")
  assert.equal(doc.documentElement.dataset.theme, "dark")
  buttons.clicks.length = 0
  toggle.click = () => {
    buttons.clicks.push("toggle-theme")
    doc.documentElement.dataset.theme = doc.documentElement.dataset.theme === "dark" ? "light" : "dark"
  }
  doc.documentElement.dataset.theme = "light"
  assert.equal(find("theme.light").when(editorContext), false, "the current theme is hidden")
  assert.equal(find("theme.dark").when(editorContext), true)
  find("theme.dark").run()
  assert.deepEqual(buttons.clicks, ["toggle-theme"])
  doc.documentElement.dataset.theme = "dark"
  storage.setItem(THEME_STORAGE_KEY, "dark")
  find("theme.system").run()
  assert.deepEqual(buttons.clicks, ["toggle-theme"], "system resolves to dark, already applied")
  assert.equal(storage.getItem(THEME_STORAGE_KEY), null, "system forgets the saved choice")
  const modes = []
  doc.addEventListener(THEME_EVENT, (event) => {
    modes.push(event.detail.mode)
    event.preventDefault()
  })
  find("theme.light").run()
  assert.deepEqual(modes, ["light"])
  assert.deepEqual(buttons.clicks, ["toggle-theme"], "a handled event skips the fallback")
})

test("language, view and glossary commands use the existing controllers", () => {
  const { find, locales, location, buttons } = catalogue()
  assert.equal(find("locale.vi").when(editorContext), false)
  find("locale.ja").run()
  assert.deepEqual(locales, ["ja"])
  assert.equal(find("view.editor").when(editorContext), false)
  find("view.library").run()
  assert.equal(location.hash, "library")
  assert.equal(find("view.editor").when({ ...editorContext, view: "library" }), true)
  find("view.editor").run()
  assert.equal(location.hash, "editor")
  const glossary = buttons.elements.get("translation-glossary")
  const details = { tagName: "DETAILS", open: false, parentElement: null }
  glossary.parentElement = details
  let focused = false
  glossary.focus = () => { focused = true }
  find("translate.glossary").run()
  assert.equal(details.open, true)
  assert.equal(focused, true)
})

test("nixioCommandContext derives availability flags from editor state", () => {
  const doc = createFakeDocument()
  doc.documentElement.dataset.theme = "dark"
  const context = nixioCommandContext({
    state: { pages: [{}], boxId: null, selectedBoxIds: new Set(["b"]), selectedPageIds: new Set(["p", "q"]) },
    selectedPage: () => null,
    projectBusy: () => true,
    locale: () => "ja",
    document: doc,
    location: { hash: "#library" },
  })
  assert.deepEqual(context, {
    hasProject: true, hasPage: false, hasSelection: true, selectedPages: 2,
    view: "library", busy: true, theme: "dark", locale: "ja",
  })
})


test("comic creation and page tone commands reuse the current editor controls", () => {
  const { find, buttons } = catalogue({ ids: ["open-comic-page", "open-page-tone"] })
  assert.equal(find("pages.create").when({ ...editorContext, hasPage: false }), true)
  assert.equal(find("image.tone").when({ ...editorContext, hasPage: false }), false)
  assert.equal(find("image.tone").when(editorContext), true)
  find("pages.create").run()
  find("image.tone").run()
  assert.deepEqual(buttons.clicks, ["open-comic-page", "open-page-tone"])
})


test("the glossary command reveals its sidebar before scrolling and focusing", () => {
  const { doc, find, buttons } = catalogue()
  const steps = []
  doc.documentElement.dataset.workbenchActions = "view-glossary"
  doc.addEventListener(WORKBENCH_EVENT, (event) => steps.push(event.detail.action))
  const field = buttons.elements.get("translation-glossary")
  field.scrollIntoView = () => steps.push("scroll")
  field.focus = () => steps.push("focus")
  find("translate.glossary").run()
  assert.deepEqual(steps, ["view-glossary", "scroll", "focus"])
})
