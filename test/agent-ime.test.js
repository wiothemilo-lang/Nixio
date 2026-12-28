import assert from "node:assert/strict"
import test from "node:test"

// Characterisation tests for the IME (Input Method Editor) guards in the chat controller
// (swarm P2-4b dock slice 4b). Vietnamese Telex and Japanese IME users confirm candidate
// selections with Enter; the guard must never let that Enter send the chat, pick a model,
// or save an edit. The guards live at four keydown sites in src/controllers/chat.js:
// composer input (~1306), model search input (~666), message edit textarea (~2576), and
// the ask-user custom answer input (~1474). These tests pin the existing behavior — they
// do not change it.
//
// The fake-DOM harness mirrors test/chat-controller.test.js: keyboard events are plain
// objects dispatched through the element's listener map, and a send is detected via
// form.requestSubmit() setting form.submitted.

function fakeElement(tag = "div") {
  const listeners = new Map()
  const element = {
    tagName: String(tag).toUpperCase(),
    nodeType: 1,
    children: [],
    parentNode: null,
    dataset: {},
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false } },
    value: "",
    checked: false,
    disabled: false,
    hidden: false,
    open: false,
    textContent: "",
    title: "",
    href: "",
    target: "",
    rel: "",
    type: "",
    scrollTop: 0,
    scrollHeight: 0,
    focused: false,
    onclick: null,
    append(...nodes) {
      for (const node of nodes) {
        if (node && typeof node === "object") node.parentNode = element
        element.children.push(node)
      }
    },
    insertBefore(node, before) {
      const index = element.children.indexOf(before)
      element.children.splice(index < 0 ? element.children.length : index, 0, node)
      if (node && typeof node === "object") node.parentNode = element
      return node
    },
    replaceChildren(...nodes) {
      element.children = []
      element.append(...nodes)
    },
    appendChild(node) { element.append(node); return node },
    addEventListener(type, handler) { listeners.set(type, handler) },
    removeEventListener(type) { listeners.delete(type) },
    dispatch(type, event) { return listeners.get(type)?.(event) },
    dispatchEvent(event) { return listeners.get(event?.type)?.(event) },
    setAttribute(name, value) { element[name] = String(value) },
    getAttribute(name) { return element[name] ?? null },
    removeAttribute(name) { delete element[name] },
    contains(node) {
      for (let cursor = node; cursor; cursor = cursor.parentNode) if (cursor === element) return true
      return false
    },
    querySelectorAll() { return [] },
    querySelector() { return null },
    focus() { element.focused = true; globalThis.document.activeElement = element },
    remove() {
      const parent = element.parentNode
      if (!parent) return
      const index = parent.children.indexOf(element)
      if (index >= 0) parent.children.splice(index, 1)
      element.parentNode = null
    },
    click() { if (!element.disabled) element.onclick?.() },
    requestSubmit() { element.submitted = true },
  }
  return element
}

function findAll(root, predicate, found = []) {
  for (const child of root.children || []) {
    if (predicate(child)) found.push(child)
    findAll(child, predicate, found)
  }
  return found
}

const byClass = (root, className) => findAll(root, (node) => node.className === className)

function installBrowserGlobals(t) {
  const store = new Map()
  const documentListeners = new Map()
  const previous = {
    document: globalThis.document,
    localStorage: globalThis.localStorage,
    Option: globalThis.Option,
    fetch: globalThis.fetch,
    requestAnimationFrame: globalThis.requestAnimationFrame,
    cancelAnimationFrame: globalThis.cancelAnimationFrame,
  }
  globalThis.document = {
    createElement: (tag) => fakeElement(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
    querySelectorAll: () => [],
    querySelector: () => null,
    activeElement: null,
    addEventListener(type, handler) { documentListeners.set(type, handler) },
    removeEventListener(type) { documentListeners.delete(type) },
    dispatch(type, event) { return documentListeners.get(type)?.(event) },
  }
  globalThis.localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
  }
  globalThis.Option = class {
    constructor(text, value) { this.text = text; this.value = value }
  }
  delete globalThis.requestAnimationFrame
  delete globalThis.cancelAnimationFrame
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key]
      else globalThis[key] = value
    }
  })
  return store
}

function geminiJson(parts) {
  return Promise.resolve({
    ok: true,
    status: 200,
    headers: { get: (name) => (String(name).toLowerCase() === "content-type" ? "application/json" : null) },
    json: async () => ({ candidates: [{ content: { role: "model", parts } }] }),
  })
}

const geminiText = (text) => geminiJson([{ text }])

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

async function drain(ticks = 16) {
  for (let i = 0; i < ticks; i++) await tick()
}

async function createHarness(t) {
  installBrowserGlobals(t)
  const elements = new Map()
  const byId = (id) => {
    if (!elements.has(id)) elements.set(id, fakeElement(id))
    return elements.get(id)
  }
  const panel = byId("chat-panel")
  panel.querySelectorAll = () => []
  byId("gemini-key").value = "test-key"
  byId("chat-allow-web").checked = false
  byId("chat-confirm-bulk").checked = true
  byId("chat-review-changes").checked = true

  const fetchCalls = []
  let fetchHandler = () => geminiText("Phản hồi")
  globalThis.fetch = (url, init) => {
    fetchCalls.push({ url, init })
    return fetchHandler(fetchCalls.length - 1, init)
  }

  const state = {
    pages: [],
    projectId: "project-1",
    pageId: null,
    selectedBoxIds: new Set(),
    boxId: null,
  }

  const { setupChat } = await import("../src/controllers/chat.js")
  const chat = setupChat({
    state,
    byId,
    checkpoint(snapshot, meta) { return { id: "edit-1" } },
    editorSnapshot: () => ({ pages: [] }),
    render() {},
    selectedPage: () => null,
    selectedIndex: () => 0,
    selectPage() {},
    projectBusy: () => false,
    commitLiveForm: () => {},
    readTranslationSettings: () => ({
      provider: "gemini",
      model: "gemini-2.5-flash",
      source: "Japanese",
      target: "Vietnamese",
      direction: "ltr",
      notes: "",
      glossary: "",
    }),
    onSkillChange() {},
    registerFontName() {},
    renderFontOptions() {},
    notify() {},
    undoAction: () => true,
  })

  return {
    byId,
    chat,
    fetchCalls,
    panel,
    state,
    document: globalThis.document,
    setFetch(handler) { fetchHandler = handler },
    submit(text) {
      const input = byId("chat-input")
      if (text !== undefined) input.value = text
      byId("chat-form").onsubmit({ preventDefault() {} })
    },
    status: () => byId("chat-status").textContent,
  }
}

// --- IME guard: composer input (primary send guard, chat.js ~1306) ---------------------------

test("IME guard: Enter with isComposing=true does not send the chat (vi/ja IME candidate confirm)", async (t) => {
  const harness = await createHarness(t)
  const input = harness.byId("chat-input")
  const form = harness.byId("chat-form")
  input.value = "Xin chào"

  // Vietnamese Telex: user types "Xin chao" and presses Enter to confirm the candidate
  // "chào" — the IME sets isComposing=true on the Enter keydown.
  input.dispatch("keydown", { key: "Enter", isComposing: true, keyCode: 13, preventDefault() {} })
  assert.equal(form.submitted, undefined, "Enter during IME composition must not requestSubmit")

  // Japanese IME: same scenario — Enter confirms the kandji candidate, isComposing=true.
  input.dispatch("keydown", { key: "Enter", isComposing: true, keyCode: 13, preventDefault() {} })
  assert.equal(form.submitted, undefined, "Enter during IME composition must not requestSubmit (ja)")
})

test("IME guard: Enter with keyCode=229 does not send the chat (browser fallback)", async (t) => {
  const harness = await createHarness(t)
  const input = harness.byId("chat-input")
  const form = harness.byId("chat-form")
  input.value = "テスト"

  // Some browsers/IMEs (notably certain Android keyboards and older Safari) report
  // keyCode 229 instead of setting isComposing reliably during composition.
  input.dispatch("keydown", { key: "Enter", isComposing: false, keyCode: 229, preventDefault() {} })
  assert.equal(form.submitted, undefined, "Enter with keyCode 229 must not requestSubmit")
})

test("IME guard: normal Enter (not composing) still sends the chat", async (t) => {
  const harness = await createHarness(t)
  const input = harness.byId("chat-input")
  const form = harness.byId("chat-form")
  input.value = "Hello"

  input.dispatch("keydown", { key: "Enter", isComposing: false, keyCode: 13, preventDefault() {} })
  assert.equal(form.submitted, true, "normal Enter must requestSubmit")
})

test("IME guard: Shift+Enter during composition does not send (newline intent preserved)", async (t) => {
  const harness = await createHarness(t)
  const input = harness.byId("chat-input")
  const form = harness.byId("chat-form")
  input.value = "Line 1"

  // Even with Shift held, an IME composition Enter must not send.
  input.dispatch("keydown", { key: "Enter", isComposing: true, keyCode: 13, shiftKey: true, preventDefault() {} })
  assert.equal(form.submitted, undefined, "Shift+Enter during IME composition must not requestSubmit")
})

test("IME guard: Enter after compositionend sends normally (composition session ended)", async (t) => {
  const harness = await createHarness(t)
  const input = harness.byId("chat-input")
  const form = harness.byId("chat-form")
  input.value = "Đã xong"

  // Simulate the IME session ending: compositionend fires, then the user presses Enter
  // again to actually send. isComposing is false and keyCode is 13.
  input.dispatch("compositionend", {})
  input.dispatch("keydown", { key: "Enter", isComposing: false, keyCode: 13, preventDefault() {} })
  assert.equal(form.submitted, true, "Enter after compositionend must requestSubmit")
})

// --- IME guard: model search input (chat.js ~666) --------------------------------------------

test("IME guard: Enter with isComposing=true in model search does not pick a model", async (t) => {
  const harness = await createHarness(t)
  const searchInput = harness.byId("chat-model-search")
  const modelPopover = harness.byId("chat-model-popover")
  const modelPickerBtn = harness.byId("chat-model-picker-btn")

  // Open the model popover first.
  modelPickerBtn.click()
  assert.equal(modelPopover.hidden, false, "model popover opens on picker button click")

  // User types in the search field with an IME and presses Enter to confirm a candidate.
  let prevented = false
  searchInput.dispatch("keydown", {
    key: "Enter",
    isComposing: true,
    keyCode: 13,
    preventDefault() { prevented = true },
  })
  assert.equal(prevented, false, "IME Enter must not be preventDefault-ed (guard returns early)")
  assert.equal(modelPopover.hidden, false, "model popover stays open during IME composition")
})

test("IME guard: Enter with keyCode=229 in model search does not pick a model", async (t) => {
  const harness = await createHarness(t)
  const searchInput = harness.byId("chat-model-search")
  const modelPopover = harness.byId("chat-model-popover")
  const modelPickerBtn = harness.byId("chat-model-picker-btn")

  modelPickerBtn.click()
  assert.equal(modelPopover.hidden, false)

  searchInput.dispatch("keydown", {
    key: "Enter",
    isComposing: false,
    keyCode: 229,
    preventDefault() {},
  })
  assert.equal(modelPopover.hidden, false, "model popover stays open with keyCode 229")
})

// --- IME guard: ask-user custom answer input (chat.js ~1484) -----------------------------------

// Drives the agent into an ask_user tool call so the interactive question card (with the custom
// answer input) renders inside the active turn, and returns that input. The second fetch answers
// once the turn continues after the user's reply.
async function openAskCustomInput(harness) {
  harness.setFetch((index) => {
    if (index === 0) {
      return geminiJson([{ functionCall: { name: "ask_user", args: { question: "Chọn cách xưng hô?" } } }])
    }
    return geminiText("Đã ghi nhận câu trả lời")
  })
  harness.submit("Hỏi tôi trước khi dịch")
  await drain()
  const card = byClass(harness.byId("chat-messages"), "chat-ask-card")[0]
  assert.ok(card, "ask_user renders the interactive question card")
  const customRow = byClass(card, "chat-ask-custom")[0]
  assert.ok(customRow, "the card offers a custom answer input")
  const input = customRow.children.find((node) => node.tagName === "INPUT")
  assert.ok(input, "the custom row contains the text input")
  return input
}

test("IME guard: Enter with keyCode=229 in the ask-user custom input does not submit the answer", async (t) => {
  const harness = await createHarness(t)
  const input = await openAskCustomInput(harness)
  input.value = "Chưa xong"

  // Safari/WebKit fires compositionend before the confirming keydown: isComposing is already
  // false while keyCode is still 229, so the candidate-confirm Enter must not submit a partial answer.
  let prevented = false
  input.dispatch("keydown", {
    key: "Enter",
    isComposing: false,
    keyCode: 229,
    preventDefault() { prevented = true },
  })
  assert.equal(prevented, false, "keyCode 229 Enter must not be preventDefault-ed (guard returns early)")
  assert.equal(input.disabled, false, "submitCustom did not run — the ask card stays open")
  await drain()
  assert.equal(harness.fetchCalls.length, 1, "the turn still waits for an answer — no follow-up fetch")
})

test("IME guard: normal Enter in the ask-user custom input submits the answer", async (t) => {
  const harness = await createHarness(t)
  const input = await openAskCustomInput(harness)
  input.value = "Anh"

  input.dispatch("keydown", { key: "Enter", isComposing: false, keyCode: 13, preventDefault() {} })
  assert.equal(input.disabled, true, "submitCustom ran — finish() disables the card controls")
  await drain()
  assert.equal(harness.fetchCalls.length, 2, "the answer went back to the model — the turn continued")
})

// --- Escape chain: popovers before panel (chat.js ~2709-2731) ---------------------------------

test("Escape chain: model popover open → Escape closes popover, panel stays open", async (t) => {
  const harness = await createHarness(t)
  const panel = harness.panel
  const modelPopover = harness.byId("chat-model-popover")
  const modelPickerBtn = harness.byId("chat-model-picker-btn")

  panel.hidden = false
  modelPickerBtn.click()
  assert.equal(modelPopover.hidden, false, "popover is open")

  harness.document.dispatch("keydown", { key: "Escape" })
  assert.equal(modelPopover.hidden, true, "Escape closes the model popover first")
  assert.equal(panel.hidden, false, "panel stays open — the popover took Escape first")
})

test("Escape chain: no popover open → Escape closes the panel", async (t) => {
  const harness = await createHarness(t)
  const panel = harness.panel

  panel.hidden = false
  harness.document.dispatch("keydown", { key: "Escape" })
  assert.equal(panel.hidden, true, "Escape closes the panel when no popover is open")
})

test("Escape chain: popover closed by first Escape, panel closed by second Escape", async (t) => {
  const harness = await createHarness(t)
  const panel = harness.panel
  const modelPopover = harness.byId("chat-model-popover")
  const modelPickerBtn = harness.byId("chat-model-picker-btn")

  panel.hidden = false
  modelPickerBtn.click()
  assert.equal(modelPopover.hidden, false)

  // First Escape: closes the popover.
  harness.document.dispatch("keydown", { key: "Escape" })
  assert.equal(modelPopover.hidden, true)
  assert.equal(panel.hidden, false)

  // Second Escape: no popover left, so the panel closes.
  harness.document.dispatch("keydown", { key: "Escape" })
  assert.equal(panel.hidden, true, "second Escape closes the panel")
})

test("Escape chain: more menu open → Escape closes more menu before panel", async (t) => {
  const harness = await createHarness(t)
  const panel = harness.panel
  const moreBtn = harness.byId("chat-more")
  const moreMenu = harness.byId("chat-more-menu")

  panel.hidden = false
  moreBtn.click()
  assert.equal(moreMenu.hidden, false, "more menu opens on button click")

  harness.document.dispatch("keydown", { key: "Escape" })
  assert.equal(moreMenu.hidden, true, "Escape closes the more menu first")
  assert.equal(panel.hidden, false, "panel stays open")
})

test("Escape chain: Escape on a closed panel changes nothing", async (t) => {
  const harness = await createHarness(t)
  const panel = harness.panel

  panel.hidden = true
  harness.document.dispatch("keydown", { key: "Escape" })
  assert.equal(panel.hidden, true, "Escape on a closed panel is a no-op")
})

test("Escape chain: an open dialog owns Escape — panel stays open", async (t) => {
  const harness = await createHarness(t)
  const panel = harness.panel

  panel.hidden = false
  const dialog = fakeElement("dialog")
  harness.document.querySelector = (selector) => (selector === "dialog[open]" ? dialog : null)

  harness.document.dispatch("keydown", { key: "Escape" })
  assert.equal(panel.hidden, false, "a modal dialog owns Escape while open")
})

// --- Progress/status consolidation pins (P2-4b item B) ----------------------------------------

// A fetch that never resolves keeps the turn active so during-run visibility can be asserted.
function hangingFetch(init) {
  return new Promise((resolve, reject) => {
    const signal = init?.signal
    if (!signal) return
    const abort = () => reject(Object.assign(new Error("Aborted"), { name: "AbortError" }))
    if (signal.aborted) abort()
    else signal.addEventListener("abort", abort, { once: true })
  })
}

test("consolidation: during an active run with progress, #chat-status is hidden and #chat-progress is visible", async (t) => {
  const harness = await createHarness(t)
  const statusEl = harness.byId("chat-status")
  const progressEl = harness.byId("chat-progress")

  // First fetch returns a tool call (so the timeline gets tool rows and the progress line
  // gains content); the second fetch hangs, keeping the turn active.
  harness.setFetch((index, init) => {
    if (index === 0) {
      return geminiJson([{ functionCall: { name: "read_frame", args: { pageIndex: 1 } } }])
    }
    return hangingFetch(init)
  })
  harness.submit("Read the page")
  await drain()

  // The turn is still active (second fetch hanging) and the progress line has content.
  assert.equal(progressEl.hidden, false, "#chat-progress is visible during the run")
  assert.equal(statusEl.hidden, true, "#chat-status is hidden while the progress line is visible")

  // Stop the turn — settlement must revert to the plain-text status.
  harness.byId("chat-stop").click()
  await drain()
  assert.equal(statusEl.hidden, false, "#chat-status is visible again after the run ends")
  assert.equal(progressEl.hidden, true, "#chat-progress is hidden after the run ends")
})

test("consolidation: setStatus still updates #chat-status textContent even while hidden during a run", async (t) => {
  const harness = await createHarness(t)
  const statusEl = harness.byId("chat-status")

  harness.setFetch((index, init) => {
    if (index === 0) {
      return geminiJson([{ functionCall: { name: "read_frame", args: { pageIndex: 1 } } }])
    }
    return hangingFetch(init)
  })
  harness.submit("Read the page")
  await drain()

  // During the run, #chat-status is hidden but setStatus (called on step/tool events) must
  // still update its textContent so the latest status shows when the run ends.
  assert.equal(statusEl.hidden, true, "#chat-status is hidden during the run")
  const textDuringRun = statusEl.textContent
  assert.notEqual(textDuringRun, "", "status textContent is still updated while hidden")

  harness.byId("chat-stop").click()
  await drain()
  assert.equal(statusEl.hidden, false, "#chat-status is visible after stop")
})
