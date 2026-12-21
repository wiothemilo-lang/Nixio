import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import test from "node:test"
import { createQaReviewStore, qaExportOverrideNote } from "../src/qa-review.js"

const main = await readFile(new URL("../src/main.js", import.meta.url), "utf8")
const gestures = await readFile(new URL("../src/controllers/gestures.js", import.meta.url), "utf8")

const desktopCalls = { tasks: [], cancelled: [] }

function fakeElement(tag = "div") {
  const listeners = new Map()
  const element = {
    tagName: tag.toUpperCase(),
    children: [],
    dataset: {},
    style: { setProperty() {} },
    classList: { add() {}, remove() {}, toggle() {}, contains() { return false } },
    value: "",
    checked: false,
    open: false,
    hidden: false,
    textContent: "",
    href: "",
    target: "",
    rel: "",
    focused: false,
    selected: false,
    scrolled: false,
    append(...nodes) { element.children.push(...nodes) },
    replaceChildren(...nodes) { element.children = nodes },
    addEventListener(type, handler) { listeners.set(type, handler) },
    dispatch(type, event) { return listeners.get(type)?.(event) },
    removeEventListener() {},
    setAttribute(name, value) { element[name] = value },
    getAttribute(name) { return element[name] },
    removeAttribute() {},
    querySelectorAll() { return [] },
    querySelector() { return null },
    focus() { element.focused = true },
    select() { element.selected = true },
    showModal() { element.open = true },
    close() { element.open = false },
    scrollIntoView() { element.scrolled = true },
    remove() {},
    click() { element.onclick?.() },
    getBoundingClientRect() { return { left: 0, top: 0, width: 100, height: 100 } },
    closest() { return null },
    contains() { return false },
    insertBefore() {},
    cloneNode() { return fakeElement(tag) },
    requestSubmit() { element.submitted = true },
    getContext() { return { putImageData() {}, drawImage() {}, getImageData: () => ({ data: new Uint8ClampedArray(4) }), measureText: (text) => ({ width: String(text).length * 8 }) } },
  }
  return element
}

function createById() {
  const elements = new Map()
  const byId = (id) => {
    if (!elements.has(id)) elements.set(id, fakeElement(id))
    return elements.get(id)
  }
  return { byId, elements }
}

const liveRegions = new Map()

function liveRegion(id) {
  if (!liveRegions.has(id)) liveRegions.set(id, { id, textContent: "" })
  return liveRegions.get(id)
}

function installBrowserGlobals() {
  globalThis.document = {
    createElement: (tag) => fakeElement(tag),
    createTextNode: (text) => ({ textContent: text }),
    querySelectorAll: () => [],
    querySelector: () => fakeElement(),
    addEventListener() {},
    visibilityState: "visible",
    getElementById: (id) => (id === "live-region" || id === "live-region-alert" ? liveRegion(id) : null),
  }
  globalThis.localStorage = { getItem: () => null, setItem() {}, removeItem() {} }
  globalThis.location = { hash: "" }
  globalThis.window = {
    addEventListener() {},
    confirm: () => true,
    open: () => null,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
  }
  globalThis.Option = class { constructor(text, value) { this.text = text; this.value = value } }
  globalThis.ImageData = class {
    constructor(data, width, height) { this.data = data; this.width = width; this.height = height }
  }
  globalThis.requestAnimationFrame = () => 0
  globalThis.cancelAnimationFrame = () => {}
  globalThis.khungThoaiDesktop = {
    native: async () => ({ result: {} }),
    onTask(handler) { desktopCalls.tasks.push(handler) },
    cancelTask(id) { desktopCalls.cancelled.push(id) },
    projectBegin: async () => null,
  }
}

installBrowserGlobals()
const { addLayer, defaultLayers, layerLimit, removeLayer } = await import("../src/layers.js")
const controllers = (name) => import(`../src/controllers/${name}.js`)

const baseArguments = (byId, state) => ({
  state,
  byId,
  status() {},
  checkpoint() {},
  render() {},
  renderPages() {},
  selectedPage: () => null,
  selectedBox: () => null,
  projectBusy: () => false,
  commitLiveForm() {},
  notify() {},
  listButton(label, onClick) {
    const button = fakeElement("button")
    button.textContent = label
    button.onclick = onClick
    return button
  },
  selectPage() {},
  selectBox() {},
  readTranslationSettings: () => ({}),
  isNativeReady: () => false,
})

test("task panel renders native progress, hides cancel for finished work, and keeps every active row", async () => {
  const { byId } = createById()
  const { setupTasks } = await controllers("tasks")
  setupTasks(byId)
  assert.equal(desktopCalls.tasks.length, 1)
  const emit = desktopCalls.tasks[0]
  const panel = byId("task-panel")
  const list = byId("task-list")

  emit({ id: "a", operation: "ocr", stage: "đọc chữ", progress: 40, state: "running" })
  assert.equal(panel.hidden, false)
  assert.equal(list.children.length, 1)
  // #107: the task panel is a visual list, so its state changes are also announced.
  assert.equal(liveRegion("live-region").textContent, "ocr: đọc chữ.")
  const row = list.children[0]
  assert.equal(row.children[0].textContent, "ocr · đọc chữ")
  assert.equal(row.children[1].value, 40)
  assert.equal(row.children[1].getAttribute("aria-label"), "ocr · đọc chữ")
  const cancel = row.children.find((child) => child.tagName === "BUTTON")
  assert.ok(cancel, "running tasks expose a cancel button")
  cancel.click()
  assert.deepEqual(desktopCalls.cancelled, ["a"])
  emit({ id: "a", operation: "ocr", stage: "vẫn đang đọc", progress: 55, state: "running" })
  assert.equal(liveRegion("live-region").textContent, "ocr: đọc chữ.", "progress ticks stay silent")

  emit({ id: "a", operation: "ocr", stage: "xong", progress: 100, state: "done" })
  assert.equal(list.children[0].children.length, 2, "finished tasks drop the cancel button")
  assert.equal(liveRegion("live-region").textContent, "ocr: xong.")
  emit({ id: "b", operation: "redraw", stage: "hết bộ nhớ", progress: 10, state: "error" })
  assert.equal(liveRegion("live-region-alert").textContent, "redraw: hết bộ nhớ.", "errors are assertive")

  for (let index = 0; index < 11; index++) {
    emit({ id: `job-${index}`, operation: "redraw", stage: "chạy", progress: index, state: "running" })
  }
  assert.equal(list.children.length, 11, "every active task remains cancellable")
  assert.ok(list.children.every(row => row.children[2]?.tagName === "BUTTON"))
})

test("old active tasks outlive history and a failed cancel can be retried", async () => {
  const { byId } = createById()
  const { setupTasks } = await controllers("tasks")
  let count
  setupTasks(byId, { onActivity: n => { count = n } })
  const emit = desktopCalls.tasks.at(-1)
  const update = (id, state) => emit({ id, operation: "ocr", stage: id, state, progress: Infinity })
  update("old", "running")
  for (let i = 0; i < 15; i++) update(String(i), "done")
  assert.equal(byId("task-panel").hidden, false)
  assert.equal(count, 1)
  const rows = () => byId("task-list").children
  assert.equal(rows().length, 10)
  assert.equal(rows()[0].children[1].value, 0)
  const api = globalThis.khungThoaiDesktop
  const original = api.cancelTask
  const attempts = []
  try {
    for (const cancel of [async () => false, async () => { throw Error() }]) {
      api.cancelTask = id => { attempts.push(id); return cancel() }
      rows()[0].children[2].click()
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(rows()[0].children[2].textContent, "Hủy")
    }
    assert.deepEqual(attempts, ["old", "old"])
  } finally {
    api.cancelTask = original
  }
  update("old", "done")
  update("old", "running")
  update("old", "error")
  assert.equal(count, 0)
  assert.equal(byId("task-panel").hidden, true)
})

test("a cancel press keeps the caret on the button and the panel leaves once the work ends", async () => {
  const { byId } = createById()
  const { setupTasks } = await controllers("tasks")
  setupTasks(byId)
  const emit = desktopCalls.tasks.at(-1)
  const panel = byId("task-panel")
  const list = byId("task-list")
  desktopCalls.cancelled.length = 0
  const cancelButton = () => list.children[0].children.find((child) => child.tagName === "BUTTON")

  emit({ id: "a", operation: "ocr", stage: "đọc chữ", progress: 10, state: "running" })
  globalThis.document.activeElement = cancelButton()

  emit({ id: "a", operation: "ocr", stage: "đang đọc", progress: 55, state: "running" })
  assert.equal(cancelButton().focused, true, "the progress tick must not drop the caret out of the panel")

  cancelButton().click()
  assert.deepEqual(desktopCalls.cancelled, ["a"], "one press cancels the task once")
  assert.equal(cancelButton().textContent, "Đang hủy…")
  assert.equal(cancelButton().getAttribute("aria-disabled"), "true")
  cancelButton().click()
  assert.deepEqual(desktopCalls.cancelled, ["a"], "a second press must not queue another cancellation")

  emit({ id: "a", operation: "ocr", stage: "xong", progress: 100, state: "done" })
  assert.equal(panel.hidden, true, "the panel hides when nothing is running or queued")
  assert.equal(list.children[0].children.length, 2)
  globalThis.document.activeElement = null
})

test("find and replace renders matches, jumps to boxes, and reports replacements", async () => {
  const { byId } = createById()
  const { setupDialogs } = await controllers("dialogs")
  const state = {
    pages: [{
      id: "p1",
      name: "page-1",
      boxes: [{ id: "b1", text: "Anh trai" }],
      unplaced: [{ text: "anh" }],
    }],
  }
  const events = []
  let busy = false
  const api = setupDialogs({
    ...baseArguments(byId, state),
    status: (message, error) => events.push(["status", message, error]),
    checkpoint: () => events.push(["checkpoint"]),
    render: () => events.push(["render"]),
    selectPage: (page) => events.push(["page", page.id]),
    selectBox: (box) => events.push(["box", box.id]),
    projectBusy: () => busy,
    commitLiveForm: () => events.push(["commit"]),
  })
  const dialog = byId("find-replace-dialog")
  const query = byId("find-query")
  const results = byId("find-results")

  api.openFind()
  assert.equal(dialog.open, true)
  assert.equal(query.focused, true)
  assert.equal(query.selected, true)
  assert.equal(byId("find-summary").textContent, "Nhập từ khóa để tìm trong toàn bộ chương.")
  assert.equal(results.children.length, 0)
  assert.deepEqual(events, [["commit"]])

  query.value = "anh"
  api.renderFindResults()
  assert.equal(byId("find-summary").textContent, "Tìm thấy 1 kết quả trong 1 mục.")
  assert.equal(results.children.length, 1)
  const matchButton = results.children[0].children[0]
  assert.match(matchButton.textContent, /^Trang 1 · Anh trai/)
  matchButton.click()
  assert.equal(dialog.open, false)
  assert.deepEqual(events.slice(-2), [["page", "p1"], ["box", "b1"]])

  byId("find-unplaced").checked = true
  api.renderFindResults()
  assert.equal(byId("find-summary").textContent, "Tìm thấy 2 kết quả trong 2 mục.")
  results.children[1].children[0].click()
  assert.equal(byId("queue-section").scrolled, true, "unplaced matches scroll the queue into view")

  byId("replace-text").value = "Em"
  query.value = "Anh"
  events.length = 0
  byId("replace-all-btn").onclick()
  assert.deepEqual(events.slice(0, 3), [["commit"], ["checkpoint"], ["render"]])
  assert.equal(state.pages[0].boxes[0].text, "Em trai")
  assert.equal(state.pages[0].unplaced[0].text, "Em")
  assert.deepEqual(events.at(-1), ["status", "Đã thay 2 vị trí trong 2 mục.", undefined])

  events.length = 0
  query.value = ""
  query.focused = false
  byId("replace-all-btn").onclick()
  assert.deepEqual(events, [], "validation errors render inside the dialog, not the status bar")
  assert.equal(byId("find-error").textContent, "Hãy nhập nội dung cần tìm.")
  assert.equal(query.getAttribute("aria-invalid"), "true")
  assert.equal(query.focused, true)

  query.value = "anh"
  query.oninput()
  assert.equal(byId("find-error").textContent, "")

  busy = true
  events.length = 0
  api.openFind()
  byId("replace-all-btn").onclick()
  assert.deepEqual(events, [
    ["status", "Hãy chờ tác vụ hiện tại hoàn tất.", true],
    ["status", "Hãy chờ tác vụ hiện tại hoàn tất.", true],
  ], "busy projects explain why find and replace did nothing")
  assert.equal(byId("open-shortcuts").onclick, api.openShortcuts)
})

test("the find dialog ships an in-dialog alert region for validation errors", async () => {
  const html = await readFile(new URL("../index.html", import.meta.url), "utf8")
  const dialog = html.slice(
    html.indexOf('id="find-replace-dialog"'),
    html.indexOf('id="shortcuts-dialog"'),
  )
  assert.match(dialog, /<p id="find-error"[^>]*role="alert"/)
  assert.match(html, /id="open-find"[^>]*Ctrl\+H \/ Ctrl\+F/)
})

test("chat setup exposes its panel controls and resolves the active skill", async () => {
  const { byId } = createById()
  const state = { pages: [] }
  const { setupChat } = await controllers("chat")
  const api = setupChat({
    ...baseArguments(byId, state),
    editorSnapshot: () => ({}),
    selectedIndex: () => 0,
    onSkillChange() {},
    registerFontName() {},
    renderFontOptions() {},
    restoreHistory() {},
  })
  assert.deepEqual(Object.keys(api).sort(), [
    "close", "getActiveSkill", "open", "rankComics", "readSearchConfig",
    "refreshContext", "refreshModelBadge", "refreshWelcome", "syncProjectSession",
  ])
  assert.equal(typeof api.getActiveSkill().id, "string")
  api.open()
  api.close()
})

test("export setup binds the script exporter and ignores exports without pages", async () => {
  const { byId } = createById()
  const state = { pages: [], exporting: false, openingProject: false }
  const statuses = []
  const { setupExports } = await controllers("export")
  setupExports({ ...baseArguments(byId, state), status: (message, error) => statuses.push([message, error]) })
  const scriptButton = byId("export-script")
  assert.equal(typeof scriptButton.onclick, "function")
  scriptButton.onclick()
  assert.deepEqual(statuses, [])
})

// Nixio #76. The board is driven through the dialog the user actually sees: the QA check opens it,
// each row carries its own state select and note, the filters narrow the list, and applying a
// suggestion edits the box before the re-run retires the row.
function qaRowControls(byId, findingId, tag) {
  const stack = [...byId("preflight-issues").children]
  while (stack.length) {
    const node = stack.shift()
    if (!node) continue
    if (node.dataset?.qaFinding === findingId && node.tagName === tag) return node
    if (Array.isArray(node.children)) stack.push(...node.children)
  }
  return null
}

function qaButton(byId, label) {
  const stack = [...byId("preflight-issues").children]
  while (stack.length) {
    const node = stack.shift()
    if (!node) continue
    if (node.tagName === "BUTTON" && node.textContent === label) return node
    if (Array.isArray(node.children)) stack.push(...node.children)
  }
  return null
}

test("the QA board stores a note with its state, filters rows, and applies the punctuation fix", async () => {
  const { byId } = createById()
  const box = (id, text) => ({
    id, text, x: .1, y: .1, w: .5, h: .25,
    size: 24, font: "Arial", color: "#171717", align: "center", rotation: 0, fill: true,
  })
  const page = {
    id: "p1",
    name: "01.png",
    image: { naturalWidth: 800, naturalHeight: 1200 },
    boxes: [box("b1", ""), box("b2", "Chào bạn  , đi thôi....")],
    unplaced: [],
  }
  const state = { pages: [page], queue: [], exporting: false, openingProject: false }
  const events = []
  const store = createQaReviewStore()
  const { setupExports } = await controllers("export")
  setupExports({
    ...baseArguments(byId, state),
    status: (message, error) => events.push(["status", message, error]),
    checkpoint: (snapshot, meta) => events.push(["checkpoint", meta?.kind]),
    render: () => events.push(["render"]),
    readTranslationSettings: () => ({}),
    qaReview: store,
  })

  byId("check-export").onclick()
  assert.equal(byId("preflight-dialog").open, true)
  assert.equal(byId("preflight-issues").children.length, 2)
  assert.equal(byId("qa-summary").textContent, "2 mục QA · 2 chờ xử lý · 0 đã xử lý · hiện 2")
  assert.equal(byId("qa-filter-state").value, "all")
  assert.match(byId("preflight-issues").children[0].children[0].textContent, /^01\.png · Cảnh báo — Khung thoại bị trống/)

  const emptyRow = byId("preflight-issues").children[0]
  const stateSelect = qaRowControls(byId, "1:0:empty_or_placeholder", "SELECT")
  const noteInput = qaRowControls(byId, "1:0:empty_or_placeholder", "INPUT")
  assert.equal(stateSelect.value, "open")

  // Ignoring a finding without a reason is refused in the row, not in the status bar.
  stateSelect.value = "ignored"
  stateSelect.onchange()
  assert.equal(emptyRow.children[2].textContent, "Bỏ qua một mục QA cần lý do.")
  assert.equal(store.size, 0)

  noteInput.value = "Trang bìa, không cần thoại"
  noteInput.onchange()
  assert.equal(emptyRow.children[2].textContent, "")
  assert.equal(store.entry("1:0:empty_or_placeholder").state, "ignored")
  assert.equal(store.entry("1:0:empty_or_placeholder").note, "Trang bìa, không cần thoại")
  assert.equal(byId("qa-summary").textContent, "2 mục QA · 1 chờ xử lý · 1 đã xử lý · hiện 2")

  byId("qa-filter-state").value = "ignored"
  byId("qa-filter-state").onchange()
  assert.equal(byId("preflight-issues").children.length, 1)
  assert.equal(byId("qa-summary").textContent, "2 mục QA · 1 chờ xử lý · 1 đã xử lý · hiện 1")

  byId("qa-filter-state").value = "all"
  byId("qa-filter-state").onchange()
  byId("qa-filter-severity").value = "info"
  byId("qa-filter-severity").onchange()
  assert.equal(byId("preflight-issues").children.length, 1)
  assert.equal(qaButton(byId, "Áp dụng & tiếp").textContent, "Áp dụng & tiếp")

  events.length = 0
  qaButton(byId, "Áp dụng & tiếp").onclick()
  assert.equal(page.boxes[1].text, "Chào bạn, đi thôi...")
  assert.deepEqual(events.slice(0, 2), [["checkpoint", "qa"], ["render"]])
  assert.equal(store.entry("1:1:punctuation_spacing"), null)
  assert.equal(byId("preflight-issues").children.length, 1, "the fixed row is retired by the re-run")
  assert.match(byId("preflight-issues").children[0].children[0].textContent, /bị trống nội dung/)
  assert.deepEqual(events.at(-1), ["status", "Đã sửa khung và đánh dấu mục QA là đã xử lý.", undefined])

  byId("close-preflight").onclick()
  assert.equal(byId("preflight-dialog").open, false)
})

test("applying a glossary quick fix repairs the term without discarding the sentence", async () => {
  const { byId } = createById()
  const box = {
    id: "b1", text: "五条先生, mọi người ở đâu vậy?", x: .1, y: .1, w: .5, h: .25,
    size: 24, font: "Arial", color: "#171717", align: "center", rotation: 0, fill: true,
  }
  const conflict = { ...box, id: "b2", text: "Thầy và Gojo-kun cùng cười" }
  const page = { id: "p1", name: "01.png", image: { naturalWidth: 800, naturalHeight: 1200 }, boxes: [box, conflict], unplaced: [] }
  const state = { pages: [page], queue: [], exporting: false, openingProject: false }
  const { setupExports } = await controllers("export")
  setupExports({
    ...baseArguments(byId, state),
    readTranslationSettings: () => ({
      glossary: "五条悟 = Gojo Satoru\n@alias 五条先生\n先生 = Thầy\n@pos honorific\n@conflict 悟君\n悟君 = Gojo-kun",
      source: "Japanese", target: "Vietnamese",
    }),
    qaReview: createQaReviewStore(),
  })
  byId("check-export").onclick()
  const rows = byId("preflight-issues").children
  // The alias row offers the fix; the register conflict has none, because which address form is
  // wrong depends on who is speaking.
  const rowText = (row) => row.children[0].textContent
  const aliasRow = rows.find((row) => /Thuật ngữ "五条先生"/.test(rowText(row)))
  const conflictRow = rows.find((row) => /Xung đột xưng hô/.test(rowText(row)))
  assert.ok(aliasRow && conflictRow)
  const fixOf = (row) => row.children[1].children.find((node) => node.tagName === "BUTTON")
  assert.equal(fixOf(aliasRow)?.textContent, "Áp dụng & tiếp")
  assert.equal(fixOf(conflictRow), undefined)

  // The bare target used to overwrite the balloon with "Gojo Satoru".
  fixOf(aliasRow).onclick()
  assert.equal(page.boxes[0].text, "Gojo Satoru, mọi người ở đâu vậy?")
  assert.equal(page.boxes[1].text, "Thầy và Gojo-kun cùng cười")
})

test("a whole-page pass keeps the unplaced lines that other features left on the page", async () => {
  const { matchDialogue, toCoordinates, toRectangle } = await import("../src/placement.js")
  const { makeBox } = await import("../src/canvas.js")
  const start = main.indexOf("function applyTranslation(")
  assert.ok(start > 0)
  const apply = new Function(
    "state", "matchDialogue", "makeBox", "toCoordinates", "toRectangle",
    main.slice(start, main.indexOf("\n}\n", start) + 3) + "\nreturn applyTranslation",
  )({ defaultFont: "Arial" }, matchDialogue, makeBox, toCoordinates, toRectangle)
  const page = {
    image: { naturalWidth: 1000, naturalHeight: 1400 },
    // Left by local OCR for a balloon that already had a box.
    unplaced: [{ id: "L1", text: "Dòng OCR chưa đặt", source: "未配置のOCR" }],
    boxes: [],
  }
  const line = (id, text, box) => ({ id, text, source: "-src-" + id, box })

  // One line lands in a new box, one has no box of its own: the OCR line stays in the queue.
  assert.equal(apply(page, [line("1", "Xin chào", [100, 100, 400, 200]), line("2", "Không có vị trí")], null), 1)
  assert.equal(page.boxes.length, 1)
  assert.deepEqual(page.unplaced.map(({ text }) => text), ["Dòng OCR chưa đặt", "Không có vị trí"])

  // A pass that reads nothing leaves those lines alone.
  apply(page, [], null)
  assert.deepEqual(page.unplaced.map(({ text }) => text), ["Dòng OCR chưa đặt", "Không có vị trí"])

  // The same dialogue coming from the model replaces the OCR copy instead of doubling it, and
  // disappears from the queue once it is placed in a box.
  const fresh = { image: { naturalWidth: 1000, naturalHeight: 1400 }, unplaced: [{ id: "L1", text: "Dòng OCR chưa đặt" }], boxes: [] }
  assert.equal(apply(fresh, [line("3", "Dòng OCR chưa đặt", [500, 100, 800, 200])], null), 1)
  assert.equal(fresh.boxes.length, 1)
  assert.deepEqual(fresh.unplaced, [])

  // A line the model could not place is queued once, next to the OCR line it did not read.
  const pending = { image: { naturalWidth: 1000, naturalHeight: 1400 }, unplaced: [{ id: "L1", text: "Dòng khác" }], boxes: [] }
  apply(pending, [line("4", "Không có vị trí")], null)
  apply(pending, [line("5", "Không có vị trí")], null)
  assert.deepEqual(pending.unplaced.map(({ text }) => text), ["Dòng khác", "Không có vị trí"])
})

test("the preflight board runs the style guide too and tells a page's open findings apart", async () => {
  const { byId } = createById()
  const box = (id, text) => ({
    id, text, x: .1, y: .1, w: .5, h: .25,
    size: 24, font: "Arial", color: "#171717", align: "center", rotation: 0, fill: true,
  })
  const quoted = { id: "p1", name: "01.png", image: { naturalWidth: 800, naturalHeight: 1200 }, boxes: [box("b1", "Câu bình thường, ổn.")], unplaced: [] }
  const shouting = { id: "p2", name: "02.png", image: { naturalWidth: 800, naturalHeight: 1200 }, boxes: [box("b2", "ĐỪNG ĐI VỘI QUÁ!")], unplaced: [] }
  const state = { pages: [quoted, shouting], queue: [], exporting: false, openingProject: false }
  let revision = 1
  const store = createQaReviewStore()
  const { setupExports } = await controllers("export")
  const api = setupExports({
    ...baseArguments(byId, state),
    readTranslationSettings: () => ({
      glossary: "", source: "Japanese", target: "Vietnamese",
      styleGuide: { quotes: "curly", casing: "sentence", sfx: "translate" },
    }),
    qaReview: store,
    revision: () => revision,
  })

  // The guide's casing rule is on the board with the linter's own checks, as a row that can be
  // triaged and that leads back to its box.
  byId("check-export").onclick()
  const rows = byId("preflight-issues").children
  assert.equal(rows.length, 1)
  assert.match(rows[0].children[0].textContent, /^02\.png · Cảnh báo — /)
  assert.match(rows[0].children[0].textContent, /viết hoa toàn bộ/)
  assert.equal(api.collectProblems().findings.length, 1, "the Problems panel runs the same checks")
  assert.equal(byId("qa-filter-type").children.length, 2, "the type filter offers the checks that have a row")

  // Page status: the shouting page has an open finding, the quiet page has none.
  assert.equal(api.openIssues(shouting), 1)
  assert.equal(api.openIssues(quoted), 0)

  // Settling the row clears the page; the counts only recompute once the inputs changed.
  const select = rows[0].children[1].children.find((node) => node.tagName === "SELECT")
  select.value = "accepted"
  select.onchange()
  assert.equal(api.openIssues(shouting), 0)
  revision++
  assert.equal(api.openIssues(shouting), 0)

  // An edit that brings the text in line removes the finding itself.
  shouting.boxes[0].text = "Đừng đi vội quá!"
  revision++
  assert.equal(api.openIssues(shouting), 0)
  // The accepted decision still covers that exact line; a different violation at the same
  // position is a new finding.
  shouting.boxes[0].text = "ĐỪNG ĐI VỘI QUÁ!"
  revision++
  assert.equal(api.openIssues(shouting), 0)
  shouting.boxes[0].text = "ĐỪNG LÀM VẬY!"
  revision++
  assert.equal(api.openIssues(shouting), 1, "a changed text is linted again")
})

test("a triage decision marks the project dirty and keeps the caret in the row it changed (#review)", async () => {
  const { byId } = createById()
  const page = {
    id: "p1",
    name: "01.png",
    image: { naturalWidth: 800, naturalHeight: 1200 },
    boxes: [{
      id: "b1", text: "", x: .1, y: .1, w: .5, h: .25,
      size: 24, font: "Arial", color: "#171717", align: "center", rotation: 0, fill: true,
    }],
    unplaced: [],
  }
  const state = { pages: [page], queue: [], exporting: false, openingProject: false }
  const store = createQaReviewStore()
  let changed = 0
  const { setupExports } = await controllers("export")
  setupExports({
    ...baseArguments(byId, state),
    readTranslationSettings: () => ({}),
    qaReview: store,
    changed: () => { changed++ },
  })
  // The board looks up the control it just painted the way the real DOM would.
  byId("preflight-issues").querySelectorAll = (selector) => {
    const wanted = /^\[data-qa-finding="(.*)"\]$/.exec(selector)?.[1]
    const found = []
    const stack = [...byId("preflight-issues").children]
    while (stack.length) {
      const node = stack.shift()
      if (!node) continue
      if (node.dataset?.qaFinding === wanted) found.push(node)
      if (Array.isArray(node.children)) stack.push(...node.children)
    }
    return found
  }

  byId("check-export").onclick()
  const id = "1:0:empty_or_placeholder"
  const select = qaRowControls(byId, id, "SELECT")
  assert.equal(changed, 0, "opening the board changes nothing")
  globalThis.document.activeElement = select
  select.value = "fixed"
  select.onchange()
  globalThis.document.activeElement = null

  assert.equal(store.entry(id).state, "fixed")
  // The decision records the text of the box it was taken on, so a later delete cannot slide it onto
  // whatever box inherits the position.
  assert.match(store.entry(id).boxStamp, /^[0-9a-f]{8}$/)
  assert.equal(changed, 1, "a decision is an unsaved change")
  const repainted = qaRowControls(byId, id, "SELECT")
  assert.notEqual(repainted, select, "the board repainted the row")
  assert.equal(repainted.value, "fixed")
  assert.equal(repainted.focused, true, "the caret stays on the control the user just used")
})

test("an open warning gates the export and continuing records the override as a decision", async () => {
  const { byId } = createById()
  const page = {
    id: "p1",
    name: "01.png",
    image: { naturalWidth: 800, naturalHeight: 1200 },
    boxes: [{
      id: "b1", text: "", x: .1, y: .1, w: .5, h: .25,
      size: 24, font: "Arial", color: "#171717", align: "center", rotation: 0, fill: true,
    }],
    unplaced: [],
  }
  const state = { pages: [page], queue: [], exporting: false, openingProject: false }
  const store = createQaReviewStore()
  let changed = 0
  const { setupExports } = await controllers("export")
  setupExports({
    ...baseArguments(byId, state),
    readTranslationSettings: () => ({}),
    qaReview: store,
    changed: () => { changed++ },
  })

  byId("check-export").onclick()
  assert.equal(byId("continue-export").textContent, "Duyệt cảnh báo & xuất")
  assert.equal(changed, 0, "opening the board changes nothing")
  byId("continue-export").onclick()
  assert.equal(store.entry("1:0:empty_or_placeholder").state, "accepted")
  assert.equal(store.entry("1:0:empty_or_placeholder").note, qaExportOverrideNote)
  // Regression for #140: the override has to mark the project dirty or the acceptances are never saved.
  assert.equal(changed, 1, "recording the override is an unsaved change")
  assert.equal(byId("preflight-dialog").open, false)

  // The decision is visible the next time the board opens, so the gate no longer counts the row.
  byId("check-export").onclick()
  assert.equal(byId("continue-export").textContent, "Vẫn xuất")
  assert.equal(byId("qa-summary").textContent, "1 mục QA · 0 chờ xử lý · 1 đã xử lý · hiện 1")
})

test("gesture setup tracks pressed space and updates the zoom label", async () => {
  const { byId } = createById()
  const state = { pages: [] }
  const { setupGestures } = await controllers("gestures")
  const api = setupGestures({
    ...baseArguments(byId, state),
    stage: fakeElement(),
    overlays: fakeElement(),
    pageCanvas: fakeElement(),
    viewport: fakeElement(),
    editorSnapshot: () => ({}),
    toggleSelectBox() {},
    addBox() {},
    freezeCleanup() {},
    rectStyle: () => ({}),
    paintPreview() {},
    renderCleanupOverlay() {},
    renderCanvas() {},
    renderInspector() {},
    changePage() {},
  })
  assert.equal(api.getSpaceHeld(), false)
  api.setSpaceHeld(true)
  assert.equal(api.getSpaceHeld(), true)
  api.updateZoomDisplay()
  assert.equal(byId("zoom-level").textContent, "100%")
  state.zoom = 1.5
  api.updateZoomDisplay()
  assert.equal(byId("zoom-level").textContent, "150%")
  assert.equal(api.abortGesture(), null)
  api.cancelPendingPaint()
})

test("split compare handle takes focus on drag and adjusts the curtain from keys", async () => {
  const { byId } = createById()
  const state = { pages: [], splitPos: 50 }
  const { setupGestures } = await controllers("gestures")
  setupGestures({
    ...baseArguments(byId, state),
    stage: fakeElement(),
    overlays: fakeElement(),
    pageCanvas: fakeElement(),
    viewport: fakeElement(),
    editorSnapshot: () => ({}),
    toggleSelectBox() {},
    addBox() {},
    freezeCleanup() {},
    rectStyle: () => ({}),
    paintPreview() {},
    renderCleanupOverlay() {},
    renderCanvas() {},
    renderInspector() {},
    changePage() {},
  })
  const handle = byId("split-handle")

  const pointerEvent = {
    pointerId: 1, clientX: 62,
    defaultPrevented: false, stopped: false,
    preventDefault() { this.defaultPrevented = true },
    stopPropagation() { this.stopped = true },
  }
  handle.dispatch("pointerdown", pointerEvent)
  assert.equal(handle.focused, true, "dragging the curtain moves focus to the handle")
  assert.equal(state.splitPos, 62, "pointer position maps to curtain percent")
  assert.equal(handle.getAttribute("aria-valuenow"), "62")
  assert.equal(handle.getAttribute("aria-valuetext"), "Rèm ở 62%")

  const keyEvent = (key, shiftKey = false) => ({
    key, shiftKey,
    defaultPrevented: false, stopped: false,
    preventDefault() { this.defaultPrevented = true },
    stopPropagation() { this.stopped = true },
  })
  const right = keyEvent("ArrowRight")
  handle.dispatch("keydown", right)
  assert.equal(state.splitPos, 64)
  assert.equal(right.stopped, true, "handle keys must not bubble to page/document handlers")
  const up = keyEvent("ArrowUp", true)
  handle.dispatch("keydown", up)
  assert.equal(state.splitPos, 54, "Shift+Arrow jumps 10%")
  handle.dispatch("keydown", keyEvent("End"))
  assert.equal(state.splitPos, 100)
  handle.dispatch("keydown", keyEvent("Home"))
  assert.equal(state.splitPos, 0)
})

test("OCR setup wires its dialog controls and stops without a selected page", async () => {
  const { byId } = createById()
  const state = { pages: [] }
  const { setupOcr } = await controllers("ocr")
  setupOcr({ ...baseArguments(byId, state), notifyOverflowIfAny() {} })
  assert.equal(typeof byId("preview-ocr").onclick, "function")
  assert.equal(typeof byId("run-local-ocr").onclick, "function")
  assert.equal(typeof byId("cancel-ocr").onclick, "function")
  await byId("run-local-ocr").onclick()
  assert.equal(state.processingNative, undefined)
  byId("cancel-ocr").onclick()
  assert.equal(byId("ocr-review").open, false)
})

test("OCR review announces its result because the dialog leaves the status line inert", async () => {
  const { byId } = createById()
  const state = { pages: [], processingNative: false }
  const page = {
    id: "p1",
    name: "1.png",
    boxes: [],
    unplaced: [],
    image: { naturalWidth: 100, naturalHeight: 100 },
  }
  const statuses = []
  const previousNative = globalThis.khungThoaiDesktop.native
  globalThis.khungThoaiDesktop.native = async () => ({
    result: { lines: [{ text: "Xin chào", confidence: 90, box: [100, 100, 400, 200] }] },
  })
  const { setupOcr } = await controllers("ocr")
  setupOcr({
    ...baseArguments(byId, state),
    selectedPage: () => page,
    status: (message, error) => statuses.push([message, error]),
    notifyOverflowIfAny() {},
  })
  byId("direction").value = "rtl"

  await byId("run-local-ocr").onclick()
  globalThis.khungThoaiDesktop.native = previousNative

  assert.equal(byId("ocr-review").open, true)
  assert.equal(statuses.some(([, error]) => error), false, "the review path reports success instead of an error")
  assert.equal(
    liveRegion("live-region").textContent,
    "Đã nhận dạng 1 vùng chữ trên máy. Sửa nội dung trước khi đặt lên trang.",
  )
})

test("OCR review ignores stale project switches and skips empty apply checkpoints", async () => {
  const { byId } = createById()
  const page = {
    id: "p1",
    name: "1.png",
    boxes: [],
    unplaced: [],
    image: { naturalWidth: 100, naturalHeight: 100 },
  }
  const state = { projectId: "proj-1", pages: [page], processingNative: false }
  let checkpoints = 0
  let releaseNative
  const previousNative = globalThis.khungThoaiDesktop.native
  globalThis.khungThoaiDesktop.native = () => new Promise((resolve) => {
    releaseNative = () => resolve({
      result: { lines: [{ text: "   ", confidence: 80, box: [100, 100, 300, 200] }] },
    })
  })
  const { setupOcr } = await controllers("ocr")
  setupOcr({
    ...baseArguments(byId, state),
    selectedPage: () => page,
    checkpoint: () => { checkpoints++ },
    notifyOverflowIfAny() {},
  })
  byId("direction").value = "rtl"

  try {
    const staleRun = byId("run-local-ocr").onclick()
    state.projectId = "proj-2"
    releaseNative()
    await staleRun
    assert.equal(byId("ocr-review").open, false, "a stale OCR result must not open a dialog for the new project")

    const freshRun = byId("run-local-ocr").onclick()
    releaseNative()
    await freshRun
    assert.equal(byId("ocr-review").open, true)
    byId("apply-ocr").onclick()
    assert.equal(checkpoints, 0, "applying zero non-empty OCR lines must not push a no-op Undo entry")
  } finally {
    globalThis.khungThoaiDesktop.native = previousNative
  }
})

test("profile ZIP failure notifies with the localized message instead of the raw error code", async () => {
  const { byId } = createById()
  const page = {
    id: "p1",
    name: "1.png",
    boxes: [],
    unplaced: [],
    image: { naturalWidth: 100, naturalHeight: 100 },
  }
  const state = { pages: [page], queue: [], exporting: false, openingProject: false }
  const notifications = []
  const { setupExports } = await controllers("export")
  const api = setupExports({
    ...baseArguments(byId, state),
    notify: (entry) => notifications.push(entry),
    readTranslationSettings: () => ({}),
    exportPage: async () => { throw new Error("PROFILE_ZIP_FAILED") },
  })
  api.openZipExport([page])
  byId("zip-format").value = "profile"
  byId("zip-profile").value = "goc"
  const dialog = byId("zip-dialog")
  dialog.returnValue = "export"
  dialog.dispatch("close")
  await new Promise((resolve) => setTimeout(resolve, 25))
  assert.equal(notifications.length, 1)
  assert.equal(notifications[0].kind, "error")
  assert.notEqual(notifications[0].message, "PROFILE_ZIP_FAILED")
})

test("project setup assigns a project id and exposes dirty state helpers", async () => {
  const { byId } = createById()
  const state = { pages: [], projectId: undefined }
  const { setupProjects } = await controllers("project")
  const api = setupProjects({
    ...baseArguments(byId, state),
    projectSettings: [],
    defaultProjectSettings: {},
    history: { clear() {}, push() {} },
    openImage() {},
    selectedIndex: () => 0,
    updateFitLabel() {},
    releaseUnusedImages() {},
    hasGesture: () => false,
    onCapabilities() {},
    onProjectSwitch() {},
  })
  assert.match(state.projectId, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  assert.equal(api.ready, false)
  assert.equal(byId("native-status").getAttribute("role"), "status")
  assert.equal(byId("native-status").getAttribute("aria-live"), "polite")
  assert.equal(typeof api.changed, "function")
  assert.equal(typeof api.refreshDirty, "function")
  assert.equal(typeof byId("new-project").onclick, "function")
})

test("translation setup reads provider, endpoint, and target settings from the form", async () => {
  const { byId } = createById()
  const state = { pages: [] }
  byId("translation-provider").value = "openai"
  byId("llm-base-url").value = " http://localhost:11434/v1 "
  byId("llm-model").value = "llama"
  byId("source-language").value = "ja"
  byId("target-language").value = "vi"
  byId("translation-notes").value = " ghi chú "
  const { setupTranslation } = await controllers("translation")
  const api = setupTranslation({
    ...baseArguments(byId, state),
    renderInspector() {},
    renderCanvas() {},
    pageForScript: () => null,
    applyTranslation() {},
    onSettingsChange() {},
    notifyOverflowIfAny() {},
  })
  const settings = api.settings()
  assert.equal(settings.provider, "openai")
  assert.equal(settings.baseUrl, "http://localhost:11434/v1")
  assert.equal(settings.llmModel, "llama")
  assert.equal(settings.source, "ja")
  assert.equal(settings.target, "vi")
  assert.equal(settings.notes, "ghi chú")
  assert.equal(typeof settings.skillPrompt, "string")

  // The glossary stays one textarea; the status line reads the terminology graph out of it.
  byId("translation-glossary").value = "五条悟 = Gojo Satoru\n@alias 五条先生\n先生 = Thầy"
  assert.equal(api.refreshGlossaryStatus(), "2 thuật ngữ · 0 liên kết")
  byId("translation-glossary").value = "五条悟 = Gojo Satoru\n@bogus x"
  byId("translation-glossary").dispatch("input")
  assert.match(byId("glossary-status").textContent, /^1 thuật ngữ · 0 liên kết · 1 dòng cần xem lại: Chỉ thị "@bogus" không được hỗ trợ\.$/)
})

function setupZoom({ state, page, canvasWidth }) {
  const { byId } = createById()
  const pageCanvas = fakeElement()
  let scale = canvasWidth / page.image.naturalWidth
  const viewport = fakeElement()
  viewport.scrollLeft = 0
  viewport.scrollTop = 0
  viewport.getBoundingClientRect = () => ({ left: 0, top: 0, width: 720, height: 520 })
  pageCanvas.getBoundingClientRect = () => ({
    left: -viewport.scrollLeft,
    top: -viewport.scrollTop,
    width: Math.round(page.image.naturalWidth * scale),
    height: Math.round(page.image.naturalHeight * scale),
  })
  const renders = []
  const fitLabelSyncs = []
  return controllers("gestures").then(({ setupGestures }) => {
    const api = setupGestures({
      ...baseArguments(byId, state),
      state,
      selectedPage: () => page,
      stage: fakeElement(),
      overlays: fakeElement(),
      pageCanvas,
      viewport,
      editorSnapshot: () => ({}),
      toggleSelectBox() {},
      addBox() {},
      freezeCleanup() {},
      rectStyle: (element, rect) => rect,
      paintPreview() {},
      renderCleanupOverlay() {},
      renderCanvas() {
        scale = state.zoom ?? scale
        renders.push(state.zoom)
      },
      renderInspector() {},
      changePage() {},
      syncFitLabel() { fitLabelSyncs.push(state.fit) },
    })
    return { api, byId, viewport, pageCanvas, renders, fitLabelSyncs }
  })
}

test("a brush gesture on a full stack without a brush layer is refused and explained", async () => {
  const { byId } = createById()
  const page = {
    image: { naturalWidth: 400, naturalHeight: 600 },
    boxes: [],
    layers: defaultLayers(),
    retouchStrokes: [],
  }
  removeLayer(page, page.layers.find((layer) => layer.kind === "retouch").id)
  while (page.layers.length < layerLimit) addLayer(page, "cleanup")
  byId("cleanup-tool").value = "paint"
  byId("brush-size").value = "20"
  byId("paint-opacity").value = "100"
  byId("paint-color").value = "#ffffff"

  const statuses = []
  const stage = fakeElement()
  let captured = 0
  stage.setPointerCapture = () => { captured++ }
  const { setupGestures } = await controllers("gestures")
  setupGestures({
    ...baseArguments(byId, { pages: [] }),
    status: (message, error) => statuses.push([message, error]),
    t: (key) => "T:" + key,
    selectedPage: () => page,
    stage,
    overlays: fakeElement(),
    pageCanvas: fakeElement(),
    viewport: fakeElement(),
    editorSnapshot: () => ({}),
    toggleSelectBox() {},
    addBox() {},
    freezeCleanup() {},
    rectStyle: (element, rect) => rect,
    paintPreview() {},
    renderCleanupOverlay() {},
    renderCanvas() {},
    renderInspector() {},
    changePage() {},
  })

  stage.dispatch("pointerdown", {
    pointerId: 1, button: 0, clientX: 10, clientY: 10, preventDefault() {},
  })
  assert.deepEqual(statuses, [["T:status.retouch.noLayer", true]])
  assert.equal(captured, 0, "no drag starts when the stroke could never paint")
  assert.deepEqual(page.retouchStrokes, [])
})

async function wandSetup({ box, altKey = false }) {
  const { byId } = createById()
  const page = { image: { naturalWidth: 400, naturalHeight: 600 }, boxes: box ? [box] : [], layers: defaultLayers(), retouchStrokes: [] }
  byId("cleanup-tool").value = "wand"
  byId("wand-tolerance").value = "300"
  byId("wand-contiguous").checked = true
  const statuses = []
  const checkpoints = []
  const frozen = []
  const stage = fakeElement()
  const { setupGestures } = await controllers("gestures")
  setupGestures({
    ...baseArguments(byId, { pages: [] }),
    status: (message, error) => statuses.push([message, error]),
    checkpoint: (snapshot, meta) => checkpoints.push(meta),
    t: (key, params) => `T:${key}${params ? JSON.stringify(params) : ""}`,
    selectedPage: () => page,
    selectedBox: () => box ?? null,
    stage,
    overlays: fakeElement(),
    pageCanvas: fakeElement(),
    viewport: fakeElement(),
    editorSnapshot: () => ({ before: true }),
    toggleSelectBox() {},
    addBox() {},
    freezeCleanup(target) { frozen.push(target); target.cleanupRect ??= { x: 0, y: 0, w: .5, h: .5 } },
    rectStyle: (element, rect) => rect,
    paintPreview() {},
    renderCleanupOverlay() {},
    renderCanvas() {},
    renderInspector() {},
    changePage() {},
  })
  const click = (clientX, clientY, extra = {}) => stage.dispatch("pointerdown", {
    pointerId: 1, button: 0, clientX, clientY, altKey, preventDefault() {}, ...extra,
  })
  return { click, statuses, checkpoints, frozen }
}

test("the wand tool stores a protect stroke with clamped settings and one undo step", async () => {
  const box = { id: "b", x: .1, y: .1, w: .5, h: .5, cleanup: false }
  const { click, statuses, checkpoints, frozen } = await wandSetup({ box })
  click(30, 30)
  assert.equal(box.cleanup, true)
  assert.deepEqual(box.cleanupStrokes, [{
    mode: "erase", size: .01, points: [{ x: .3, y: .3 }], wand: { tolerance: 255, contiguous: true },
  }])
  assert.deepEqual(checkpoints, [{ label: "T:ui.tool.wand", kind: "cleanup" }])
  assert.deepEqual(frozen, [box])
  assert.deepEqual(statuses.at(-1), ["T:status.wand.protected{\"tolerance\":255}", undefined])
})

test("Alt+click with the wand adds a restore stroke instead", async () => {
  const box = { id: "b", x: .1, y: .1, w: .5, h: .5, cleanup: true, cleanupStrokes: [] }
  const { click, statuses } = await wandSetup({ box, altKey: true })
  click(30, 30)
  assert.equal(box.cleanupStrokes[0].mode, "restore")
  assert.match(statuses.at(-1)[0], /status\.wand\.added/)
  click(30, 30, { shiftKey: true })
  assert.deepEqual(box.cleanupStrokes[1].wand, { tolerance: 255, contiguous: true, invert: true })
  assert.equal(box.cleanupStrokes[1].mode, "restore")
})

test("the wand refuses clicks without a box or outside the cleanup area", async () => {
  const none = await wandSetup({ box: null })
  none.click(30, 30)
  assert.deepEqual(none.statuses, [["T:status.wand.noBox", true]])
  const box = { id: "b", x: .1, y: .1, w: .2, h: .2, cleanup: false }
  const outside = await wandSetup({ box })
  outside.click(80, 80)
  assert.deepEqual(outside.statuses, [["T:status.wand.empty", true]])
  assert.equal(box.cleanupStrokes, undefined)
  assert.equal(box.cleanup, false)
  assert.deepEqual(outside.checkpoints, [])
})

test("zoom-out follows the measured scale instead of snapping up from Fit", async () => {
  const state = { pages: [], zoom: null, fit: true }
  const page = { id: "p1", name: "page-1", boxes: [], image: { naturalWidth: 4000, naturalHeight: 6000 } }
  const { byId, renders } = await setupZoom({ state, page, canvasWidth: 720 })

  byId("zoom-out").onclick()
  assert.ok(state.zoom < 0.18, `zoom-out from the 18% fit shrinks the page, got ${state.zoom}`)
  assert.equal(renders.length, 1)
  assert.equal(state.fit, false)

  state.zoom = null
  state.fit = true
  byId("zoom-in").onclick()
  assert.equal(state.zoom, 0.25, "zoom-in still picks the next step above the measured scale")
})

test("the zoom readout shows the measured scale while the page is fitted", async () => {
  const state = { pages: [], zoom: null, fit: true }
  const page = { id: "p1", name: "page-1", boxes: [], image: { naturalWidth: 4000, naturalHeight: 6000 } }
  const { api, byId } = await setupZoom({ state, page, canvasWidth: 720 })

  api.updateZoomDisplay()
  assert.equal(byId("zoom-level").textContent, "18%", "Fit reports the real percentage, not a label")
  state.zoom = 1.25
  api.updateZoomDisplay()
  assert.equal(byId("zoom-level").textContent, "125%")
})

test("ctrl+wheel keeps the image point under the cursor after zooming", async () => {
  const state = { pages: [], zoom: null, fit: true }
  const page = { id: "p1", name: "page-1", boxes: [], image: { naturalWidth: 4000, naturalHeight: 6000 } }
  const { viewport, pageCanvas } = await setupZoom({ state, page, canvasWidth: 2000 })

  const cursor = { clientX: 1000, clientY: 500 }
  const area = pageCanvas.getBoundingClientRect()
  const before = { x: (cursor.clientX - area.left) / area.width, y: (cursor.clientY - area.top) / area.height }
  let prevented = false
  viewport.dispatch("wheel", { ...cursor, ctrlKey: true, deltaY: -100, preventDefault() { prevented = true } })

  assert.equal(prevented, true)
  assert.ok(state.zoom > 0.5, `the wheel zooms in, got ${state.zoom}`)
  const after = pageCanvas.getBoundingClientRect()
  assert.ok(Math.abs((cursor.clientX - after.left) / after.width - before.x) < 1e-9, "x anchor holds")
  assert.ok(Math.abs((cursor.clientY - after.top) / after.height - before.y) < 1e-9, "y anchor holds")
  assert.ok(viewport.scrollLeft > 0 && viewport.scrollTop > 0, "the viewport scrolls to keep the anchor")
})

test("leaving fit hands the toggle label to its owner instead of rewriting the button", async () => {
  const state = { pages: [], zoom: null, fit: true }
  const page = { id: "p1", name: "page-1", boxes: [], image: { naturalWidth: 4000, naturalHeight: 6000 } }
  const { byId, fitLabelSyncs } = await setupZoom({ state, page, canvasWidth: 720 })
  const fitButton = byId("fit-page")
  // The real button is an icon plus a label span; the owner of the button redraws that span.
  fitButton.textContent = ""

  byId("zoom-in").onclick()
  assert.equal(state.fit, false)
  assert.deepEqual(fitLabelSyncs, [false], "the zoom step asks the owner to relabel the toggle once")

  byId("zoom-in").onclick()
  assert.deepEqual(fitLabelSyncs, [false, false])

  // A step that lands on the current zoom changes nothing, so the label is not touched either.
  const before = fitLabelSyncs.length
  byId("zoom-out").onclick()
  byId("zoom-in").onclick()
  assert.equal(fitLabelSyncs.length, before + 2)
  assert.equal(fitButton.textContent, "", "the gesture never writes text into the toolbar button")
  // The editor wires the real label redraw to that hook: without it the button keeps saying "Fit".
  assert.match(main, /syncFitLabel: updateFitLabel/)
  assert.doesNotMatch(gestures, /fit-page"\)\.textContent/)
})

// The stage handler reads the chapter direction from this field on every key press.
const directions = new Map()
function byIdDirection(stage, value) {
  directions.get(stage).value = value
}

// A text-tool drag of one selected box, driven through the stage's pointer listeners.
async function moveSetup({ direction = "rtl" } = {}) {
  const { byId } = createById()
  const box = { id: "b1", x: .2, y: .2, w: .2, h: .1, rotation: 0, text: "Hello" }
  const other = { id: "b2", x: .7, y: .6, w: .2, h: .1, text: "Other" }
  const page = { image: { naturalWidth: 1000, naturalHeight: 1000 }, boxes: [box, other], layers: defaultLayers(), retouchStrokes: [] }
  byId("cleanup-tool").value = "text"
  byId("direction").value = direction
  const state = { pages: [{ boxes: [{ ...box }] }], queue: [], boxId: "b1", selectedBoxIds: new Set(["b1"]), placing: false }
  const stage = fakeElement()
  stage.setPointerCapture = () => {}
  directions.set(stage, byId("direction"))
  const pageCanvas = fakeElement()
  pageCanvas.getBoundingClientRect = () => ({ left: 0, top: 0, width: 1000, height: 1000 })
  const overlays = fakeElement()
  const checkpoints = []
  const pageChanges = []
  const windowListeners = new Map()
  const previousWindow = globalThis.window
  globalThis.window = { ...previousWindow, addEventListener(type, handler) { windowListeners.set(type, handler) } }
  const { setupGestures } = await controllers("gestures")
  const api = setupGestures({
    ...baseArguments(byId, state),
    state,
    selectedPage: () => page,
    // Like the editor: the primary box is whatever the state names right now.
    selectedBox: () => page.boxes.find((item) => item.id === state.boxId) ?? null,
    selectBox() {},
    toggleSelectBox() {},
    stage,
    overlays,
    pageCanvas,
    viewport: fakeElement(),
    editorSnapshot: () => ({ pages: [{ boxes: [{ ...box }] }], queue: [], pageId: "p1", boxId: state.boxId, selectedBoxIds: [...state.selectedBoxIds], fit: true }),
    restoreSelection(selection) { state.selectedBoxIds = new Set(selection) },
    checkpoint: (snapshot, meta) => checkpoints.push(meta),
    addBox() {},
    freezeCleanup() {},
    rectStyle() {},
    paintPreview() {},
    renderCleanupOverlay() {},
    renderCanvas() {},
    renderInspector() {},
    changePage: (delta) => pageChanges.push(delta),
  })
  const pointer = (type, pointerId, clientX = 250, clientY = 250, extra = {}) => stage.dispatch(type, {
    pointerId, button: 0, clientX, clientY, preventDefault() {},
    target: { closest: (selector) => (selector === "[data-box]" ? { dataset: { box: "b1" } } : null) },
    ...extra,
  })
  return { api, byId, box, state, stage, overlays, checkpoints, pageChanges, windowListeners, pointer }
}

test("horizontal arrows walk pages from the canvas only while nothing is selected", async () => {
  const { stage, state, pageChanges, pointer } = await moveSetup({ direction: "rtl" })
  const press = (key) => {
    const event = { key, target: stage, defaultPrevented: false, preventDefault() { this.defaultPrevented = true } }
    stage.dispatch("keydown", event)
    return event
  }
  // A box is selected: the canvas leaves the arrow to the document shortcut that nudges the box.
  let event = press("ArrowLeft")
  assert.deepEqual(pageChanges, [], "a selected box keeps the arrow for nudging")
  assert.equal(event.defaultPrevented, false, "the nudge shortcut still receives the key")
  event = press("ArrowRight")
  assert.deepEqual(pageChanges, [])
  assert.equal(event.defaultPrevented, false)

  // A click on empty canvas drops the selection; the same key now walks the pages. Right-to-left
  // reading walks forward with the left arrow, left-to-right with the right one.
  pointer("pointerdown", 1, 50, 50, { target: { closest: () => null } })
  pointer("pointerup", 1, 50, 50, { target: { closest: () => null } })
  assert.equal(state.boxId, null)
  event = press("ArrowLeft")
  assert.deepEqual(pageChanges, [1], "the left arrow is the next page in a right-to-left chapter")
  assert.equal(event.defaultPrevented, true, "the page walk claims the key")

  byIdDirection(stage, "ltr")
  event = press("ArrowRight")
  assert.deepEqual(pageChanges, [1, 1], "the right arrow is the next page in a left-to-right chapter")
  event = press("ArrowLeft")
  assert.deepEqual(pageChanges, [1, 1, -1])

  // The vertical arrows never walk pages, selected or not.
  event = press("ArrowUp")
  assert.deepEqual(pageChanges, [1, 1, -1])
  assert.equal(event.defaultPrevented, false)
})

test("a lost pointer capture rolls the drag back instead of leaving it open", async () => {
  const { api, box, state, stage, checkpoints, pointer } = await moveSetup()
  pointer("pointerdown", 1)
  pointer("pointermove", 1, 420, 330)
  assert.ok(Math.abs(box.x - .37) < 1e-9, "the box follows the pointer")
  assert.equal(api.hasGesture(), true)

  // The pointerup never arrives (window switch, dialog, removed element): capture is lost instead.
  stage.dispatch("lostpointercapture", { pointerId: 1 })
  assert.equal(api.hasGesture(), false, "the gesture no longer blocks undo, redo and autosave")
  const restored = state.pages[0].boxes[0]
  assert.deepEqual({ x: restored.x, y: restored.y, w: restored.w, h: restored.h }, { x: .2, y: .2, w: .2, h: .1 }, "the pre-drag state is back")
  assert.deepEqual(checkpoints, [], "a rolled-back drag records no history entry")
  pointer("pointerup", 1)
  assert.deepEqual(checkpoints, [], "the late pointerup has nothing left to finish")
})

test("the window losing focus mid-drag rolls the drag back too", async () => {
  const { api, box, checkpoints, windowListeners, pointer } = await moveSetup()
  pointer("pointerdown", 1)
  pointer("pointermove", 1, 420, 330)
  assert.ok(box.x > .3)
  assert.ok(windowListeners.get("blur"), "the gesture controller listens for the window blur")
  windowListeners.get("blur")()
  assert.equal(api.hasGesture(), false)
  assert.deepEqual(checkpoints, [])
})

test("a second pointer cannot start over the gesture that is already running", async () => {
  const { api, box, checkpoints, pointer } = await moveSetup()
  pointer("pointerdown", 1)
  pointer("pointermove", 1, 320, 270)
  const midDrag = { ...box }
  // A second finger lands and leaves while the first one is still down.
  pointer("pointerdown", 2, 600, 600)
  pointer("pointerup", 2, 600, 600)
  assert.equal(api.hasGesture(), true, "the first gesture still owns the canvas")
  assert.deepEqual(checkpoints, [], "the second pointer finished nothing")
  assert.deepEqual({ x: box.x, y: box.y }, { x: midDrag.x, y: midDrag.y })
  pointer("pointerup", 1)
  assert.equal(api.hasGesture(), false)
  assert.equal(checkpoints.length, 1, "the first gesture records its own move")
})

test("snap guides carry the axis attribute the stylesheet sizes them by", async () => {
  const { box, overlays, pointer } = await moveSetup()
  // Dragging toward the page centre snaps the group and asks for guide lines.
  pointer("pointerdown", 1)
  // The box centre lands on the page centre, which is a snap target on both axes.
  pointer("pointermove", 1, 450, 500)
  const guides = overlays.children.filter((node) => node.className === "snap-guide")
  assert.ok(guides.length > 0, "a snap draws its guides")
  for (const guide of guides) {
    assert.ok(["x", "y"].includes(guide.dataset.axis), "each guide names its axis for the CSS rule")
    if (guide.dataset.axis === "x") assert.match(guide.style.left, /%$/)
    else assert.match(guide.style.top, /%$/)
  }
  pointer("pointerup", 1)
  void box
})

test("the rubber band of a new box uses the class the stylesheet styles", async () => {
  const { byId, overlays, state, pointer } = await moveSetup()
  state.placing = true
  byId("cleanup-tool").value = "text"
  pointer("pointerdown", 1, 200, 200, { target: { closest: () => null } })
  pointer("pointermove", 1, 400, 300, { target: { closest: () => null } })
  const draft = overlays.children.find((node) => /draft/.test(node.className))
  assert.equal(draft?.className, "draft-rect")
  pointer("pointerup", 1, 400, 300, { target: { closest: () => null } })
})

test("the token accounting panel shows the running cost, takes a price, warns and resets", async () => {
  const { byId } = createById()
  const { setupUsage } = await controllers("usage")
  const { createUsageLedger } = await import("../src/token-accounting.js")
  const store = new Map()
  const storage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
  }
  const ledger = createUsageLedger({ storage, projectKey: () => "project-a", sessionId: "s1", now: () => 1000 })
  const notices = []
  setupUsage({ byId, ledger, notify: (notice) => notices.push(notice), pageId: () => "p1" })

  const chip = byId("chat-usage")
  assert.equal(chip.hidden, true, "nothing is shown before the first paid call")

  // An unpriced model is still counted, and the row says so.
  ledger.record({ provider: "gemini", model: "auto", pageId: "p1", tokens: { promptTokens: 1200, completionTokens: 300 } })
  assert.equal(chip.hidden, false)
  assert.match(chip.textContent, /1\.5k token/)
  assert.match(chip.textContent, /0\.0000 \$/)
  assert.match(byId("usage-summary").textContent, /Phiên này: 1\.5k token/)
  const models = byId("usage-models")
  assert.equal(models.children.length, 1)
  assert.match(models.children[0].children[0].textContent, /chưa đặt giá/)

  // Typing a price in the row stores it for the next call, and the row loses the "no price" note.
  const inputs = models.children[0].children[1].children.map((label) => label.children[0])
  inputs[0].value = "1"
  inputs[1].value = "2"
  inputs[2].value = "0.5"
  inputs[0].onchange()
  assert.equal(ledger.snapshot().prices["gemini:auto"].inputPerMTok, 1)
  assert.doesNotMatch(byId("usage-models").children[0].children[0].textContent, /chưa đặt giá/)
  ledger.record({ provider: "gemini", model: "auto", pageId: "p1", tokens: { promptTokens: 1000, completionTokens: 100 } })
  // 1000 input at 1 $/M plus 100 output at 2 $/M.
  assert.match(chip.textContent, /2\.6k token · 0\.0012 \$/)

  // The budget input drives the ledger, and crossing the threshold raises one warning.
  byId("usage-budget-limit").value = "0.001"
  byId("usage-budget-limit").onchange()
  assert.equal(ledger.snapshot().budget.limitUsd, 0.001)
  ledger.record({ provider: "gemini", model: "auto", pageId: "p1", tokens: { promptTokens: 1000 } })
  const budgetNotice = notices.find((notice) => notice.key === "usage-budget")
  assert.ok(budgetNotice, "the threshold crossing is announced")
  assert.equal(budgetNotice.kind, "error")
  assert.match(budgetNotice.message, /Lượt gọi AI tiếp theo sẽ bị chặn/)
  assert.equal(ledger.gate().blocked, true)

  // Reset clears the spend but keeps the price table and the limit.
  byId("usage-reset").onclick()
  const snapshot = ledger.snapshot()
  assert.equal(snapshot.totals.calls, 0)
  assert.equal(snapshot.prices["gemini:auto"].outputPerMTok, 2)
  assert.equal(snapshot.budget.limitUsd, 0.001)
  assert.equal(ledger.gate().blocked, false)
  assert.equal(chip.hidden, false, "a configured budget keeps the chip visible at zero spend")
  assert.equal(notices.at(-1).key, "usage-reset")
})

test("a box translation books its usage per page, and a spent budget refuses the next batch", async () => {
  const { byId } = createById()
  const page = {
    id: "p1",
    name: "01.png",
    file: { name: "01.png", type: "image/png", size: 100 },
    boxes: [{ id: "b1", text: "こんにちは" }],
    unplaced: [],
  }
  const state = { pages: [page], pageId: "p1", translating: false }
  byId("translation-provider").value = "gemini"
  byId("gemini-model").value = "gemini-3.1-flash-lite"
  // The credential inputs are cleared when the vault scope binds at setup, so the key is typed after it.
  byId("source-language").value = "Japanese"
  byId("target-language").value = "Vietnamese"
  byId("direction").value = "rtl"

  const { createUsageLedger } = await import("../src/token-accounting.js")
  const store = new Map()
  const ledger = createUsageLedger({
    storage: {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => store.set(key, String(value)),
    },
    projectKey: () => "project-a",
    sessionId: "s1",
    now: () => 1000,
  })

  const statuses = []
  const notices = []
  const originalFetch = globalThis.fetch
  const originalFileReader = globalThis.FileReader
  globalThis.FileReader = class {
    readAsDataURL() {
      this.result = "data:image/png;base64,AAAA"
      queueMicrotask(() => this.onload())
    }
  }
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({
      candidates: [{
        finishReason: "STOP",
        content: { parts: [{ text: JSON.stringify({ lines: [{ id: "B1", text: "Xin chào" }] }) }] },
      }],
      usageMetadata: { promptTokenCount: 1500, candidatesTokenCount: 20 },
    }),
  })
  try {
    const { setupTranslation } = await controllers("translation")
    setupTranslation({
      ...baseArguments(byId, state),
      selectedPage: () => page,
      renderInspector() {},
      renderCanvas() {},
      pageForScript: () => null,
      applyTranslation() {},
      onSettingsChange() {},
      notifyOverflowIfAny() {},
      status: (message) => statuses.push(message),
      notify: (notice) => notices.push(notice),
      usageLedger: ledger,
    })
    // The vault scope binds during setup and clears both key fields, so the key is typed after it.
    byId("gemini-key").value = "test-key"

    // The user's price table decides what this call costs: 1500 input tokens at 1000 $/M.
    ledger.setPrice("gemini", "gemini-3.1-flash-lite", { inputPerMTok: 1000, outputPerMTok: 0, cachedPerMTok: 0 })
    await byId("translate-boxes").onclick()
    assert.equal(page.boxes[0].text, "Xin chào")
    const afterBox = ledger.snapshot({ pageId: "p1" })
    assert.equal(afterBox.totals.calls, 1)
    assert.equal(afterBox.totals.totalTokens, 1520)
    assert.equal(afterBox.page.totalTokens, 1520)
    assert.equal(afterBox.models[0].model, "gemini-3.1-flash-lite")
    assert.equal(afterBox.totals.costUsd, 1.5)
    assert.equal(afterBox.totals.unpricedCalls, 0)
    // A limit the next call cannot afford refuses the whole batch before any page is sent.
    ledger.setBudget({ limitUsd: 0.000001, warnPercent: 80 })
    const callsBefore = ledger.snapshot().totals.calls
    await byId("translate-all").onclick()
    assert.equal(ledger.snapshot().totals.calls, callsBefore, "a refused batch books nothing")
    assert.match(statuses.at(-1), /hạn mức chi phí AI/)
    assert.ok(notices.some((notice) => notice.key === "usage-budget-stop"))
  } finally {
    globalThis.fetch = originalFetch
    globalThis.FileReader = originalFileReader
  }
})

test("export preflight audits fonts only on selected pages, offers fix-or-continue, and explains PSD text-layer font requirements", async () => {
  const { resetFontTrackingForTests, registerFontName, ensureBundledFonts } = await import("../src/fonts.js")
  resetFontTrackingForTests()
  registerFontName("Chapter Hand")
  const { byId } = createById()
  const box = (id, font, text = "Xin chào") => ({
    id, text, x: .1, y: .1, w: .6, h: .25,
    size: 20, font, color: "#171717", align: "center", rotation: 0, fill: true,
  })
  const pageWithMissing = {
    id: "p1", name: "01.png",
    image: { naturalWidth: 800, naturalHeight: 1200 },
    boxes: [box("b1", "Chapter Hand"), box("b2", "Chapter Hand")],
    unplaced: [],
  }
  const pageClean = {
    id: "p2", name: "02.png",
    image: { naturalWidth: 800, naturalHeight: 1200 },
    boxes: [box("b3", "Arial")],
    unplaced: [],
  }
  const state = { pages: [pageWithMissing, pageClean], queue: [], exporting: false, openingProject: false }
  const pngButton = fakeElement("button")
  pngButton.dataset.export = "png"
  const psdButton = fakeElement("button")
  psdButton.dataset.export = "psd"
  const prevQuerySelectorAll = globalThis.document.querySelectorAll
  globalThis.document.querySelectorAll = (selector) => (selector === "[data-export]" ? [pngButton, psdButton] : [])
  let activePage = pageWithMissing
  const fixCalls = []
  const reloadCalls = []
  const { setupExports } = await controllers("export")
  try {
    const api = setupExports({
      ...baseArguments(byId, state),
      selectedPage: () => activePage,
      reloadFont: (family) => reloadCalls.push(family),
      onFixFonts: () => fixCalls.push("fix"),
      qaReview: createQaReviewStore(),
    })

    // Problems panel groups the missing font across boxes and links to the first affected box.
    const problems = api.collectProblems()
    const fontIssue = problems.pageIssues.find((issue) => issue.family === "Chapter Hand")
    assert.ok(fontIssue)
    assert.equal(fontIssue.kind, "font-missing")
    assert.equal(fontIssue.pageCount, 1)
    assert.equal(fontIssue.boxCount, 2)
    assert.equal(fontIssue.page, pageWithMissing)
    assert.equal(fontIssue.box, pageWithMissing.boxes[0])
    assert.equal(fontIssue.reloadable, true)
    assert.equal(api.openIssues(pageWithMissing), 1)
    assert.equal(api.openIssues(pageClean), 0)

    // Single-page PSD export on the missing-font page opens preflight with two clear choices and PSD note.
    psdButton.onclick()
    assert.equal(byId("preflight-dialog").open, true)
    assert.equal(byId("close-preflight").textContent, "Quay lại xử lý font")
    assert.equal(byId("continue-export").textContent, "Tiếp tục xuất")
    assert.equal(byId("preflight-font-note").hidden, false)
    assert.match(byId("preflight-font-note").textContent, /PSD có lớp chữ chỉnh sửa được/)
    assert.match(byId("preflight-font-note").textContent, /Chapter Hand/)

    // Clicking the inline reload button inside preflight delegates to reloadFont(family).
    const reloadBtn = byId("preflight-issues").children[0].children[1]
    assert.equal(reloadBtn.dataset.fontReload, "Chapter Hand")
    reloadBtn.onclick()
    assert.deepEqual(reloadCalls, ["Chapter Hand"])

    // Choosing "Quay lại xử lý font" closes preflight without exporting and routes to the Problems panel.
    byId("close-preflight").onclick()
    assert.equal(byId("preflight-dialog").open, false)
    assert.deepEqual(fixCalls, ["fix"])

    // Single-page PNG export on the page WITHOUT the missing font does NOT open preflight for missing fonts.
    activePage = pageClean
    pngButton.onclick()
    assert.equal(byId("preflight-dialog").open, false, "unaffected page skips missing-font preflight")

    // ZIP dialog shows the PSD font hint only when PSD with text layers is selected.
    api.openZipExport([pageClean])
    byId("zip-format").value = "psd"
    byId("zip-format").dispatch("change")
    assert.equal(byId("zip-psd-font-note").hidden, false)
    byId("zip-format").value = "png"
    byId("zip-format").dispatch("change")
    assert.equal(byId("zip-psd-font-note").hidden, true)

    // Exporting ZIP of only the unaffected page skips missing-font warning, while exporting both opens preflight.
    api.openZipExport([pageWithMissing, pageClean])
    byId("zip-format").value = "psd"
    byId("zip-dialog").returnValue = "export"
    byId("zip-dialog").dispatch("close")
    assert.equal(byId("preflight-dialog").open, true)
    assert.equal(byId("preflight-font-note").hidden, false)
    assert.equal(byId("close-preflight").textContent, "Quay lại xử lý font")
    assert.equal(byId("continue-export").textContent, "Tiếp tục xuất")
    byId("close-preflight").onclick()

    // While startup bundled fonts are still loading, export waits before concluding.
    let releaseBundled
    const gate = new Promise((resolve) => { releaseBundled = resolve })
    const prevFonts = globalThis.document.fonts
    globalThis.document.fonts = {
      load: async (face) => {
        await gate
        return [{ family: face, status: "loaded" }]
      },
    }
    const bundledPage = {
      id: "p3", name: "03.png",
      image: { naturalWidth: 800, naturalHeight: 1200 },
      boxes: [box("b4", "Baloo 2")],
      unplaced: [],
    }
    state.pages = [bundledPage]
    activePage = bundledPage
    const startup = ensureBundledFonts()
    const exportWait = pngButton.onclick()
    assert.equal(byId("preflight-dialog").open, false, "preflight waits for startup font load")
    releaseBundled()
    await startup
    await exportWait
    assert.equal(byId("preflight-dialog").open, false, "bundled font loaded cleanly so no warning is shown")
    globalThis.document.fonts = prevFonts
  } finally {
    globalThis.document.querySelectorAll = prevQuerySelectorAll
    resetFontTrackingForTests()
  }
})

test("partial export of page 5 and disjoint ZIP (pages 2 and 5) preserve chapter coordinates, jumps, and out-of-scope QA decisions", async () => {
  const { resetFontTrackingForTests } = await import("../src/fonts.js")
  resetFontTrackingForTests()
  const { byId } = createById()
  const makeBox = (id, text) => ({
    id, text, x: .1, y: .1, w: .6, h: .25,
    size: 20, font: "Arial", color: "#171717", align: "center", rotation: 0, fill: true,
  })
  const makePage = (num, boxes) => ({
    id: `p${num}`,
    name: `0${num}.png`,
    image: { naturalWidth: 800, naturalHeight: 1200 },
    boxes,
    unplaced: [],
  })
  // 5-page chapter: same warning type (empty box + casing) on page 1 and page 5, plus untranslated text on page 2.
  const pages = [
    makePage(1, [makeBox("b1", ""), makeBox("b1b", "ĐỪNG ĐI!")]),
    makePage(2, [makeBox("b2", "こんにちは bạn")]),
    makePage(3, [makeBox("b3", "Trang ba ổn.")]),
    makePage(4, [makeBox("b4", "Trang bốn ổn.")]),
    makePage(5, [makeBox("b5", ""), makeBox("b5b", "Chào bạn  , đi thôi....")]),
  ]
  const state = { projectId: "proj-5", pages, queue: [], exporting: false, openingProject: false }
  const pngButton = fakeElement("button")
  pngButton.dataset.export = "png"
  const prevQuerySelectorAll = globalThis.document.querySelectorAll
  globalThis.document.querySelectorAll = (selector) => (selector === "[data-export]" ? [pngButton] : [])
  const jumps = []
  let activePage = pages[4]
  const store = createQaReviewStore()
  const { setupExports } = await controllers("export")
  try {
    const api = setupExports({
      ...baseArguments(byId, state),
      selectedPage: () => activePage,
      selectPage: (page) => jumps.push(["page", page.id]),
      selectBox: (box) => jumps.push(["box", box.id]),
      readTranslationSettings: () => ({
        glossary: "", source: "Japanese", target: "Vietnamese",
        styleGuide: { casing: "sentence" },
      }),
      qaReview: store,
    })

    // Record QA decisions on page 1 and page 2 from a full-chapter check first.
    byId("check-export").onclick()
    assert.equal(byId("preflight-dialog").open, true)
    const p1EmptySelect = qaRowControls(byId, "1:0:empty_or_placeholder", "SELECT")
    const p1EmptyNote = qaRowControls(byId, "1:0:empty_or_placeholder", "INPUT")
    assert.ok(p1EmptySelect && p1EmptyNote)
    p1EmptySelect.value = "ignored"
    p1EmptyNote.value = "Trang bìa không cần chữ"
    p1EmptyNote.onchange()
    byId("close-preflight").onclick()
    assert.equal(store.entry("1:0:empty_or_placeholder")?.state, "ignored")

    // Export ONLY page 5: finding must keep ID 5:0:empty_or_placeholder (not 1:0), page 1's decision must stay untouched!
    activePage = pages[4]
    pngButton.onclick()
    assert.equal(byId("preflight-dialog").open, true)
    const page5EmptySelect = qaRowControls(byId, "5:0:empty_or_placeholder", "SELECT")
    assert.ok(page5EmptySelect, "page 5 empty box keeps real chapter id 5:0:empty_or_placeholder")
    assert.equal(qaRowControls(byId, "1:0:empty_or_placeholder", "SELECT"), null, "page 1 is not in page-5 export scope")
    assert.equal(store.entry("1:0:empty_or_placeholder")?.state, "ignored", "page 1 decision is preserved")
    assert.deepEqual(
      byId("qa-filter-page").children.map((o) => o.value),
      ["all", "5"],
      "page filter shows real chapter page 5",
    )

    // Clicking the finding row jumps to page 5 / box b5 (not page 1 / b1!).
    const page5Row = byId("preflight-issues").children.find((row) =>
      row.children[0]?.textContent?.startsWith("05.png · Cảnh báo"),
    )
    assert.ok(page5Row)
    page5Row.children[0].onclick()
    assert.deepEqual(jumps.slice(-2), [["page", "p5"], ["box", "b5"]])

    // Re-open page 5 export, apply punctuation suggestion on page 5, and verify page 1 decision still survives.
    pngButton.onclick()
    const fixBtn = qaButton(byId, "Áp dụng & tiếp")
    assert.ok(fixBtn)
    fixBtn.onclick()
    assert.equal(pages[4].boxes[1].text, "Chào bạn, đi thôi...")
    assert.equal(store.entry("1:0:empty_or_placeholder")?.state, "ignored", "applying suggestion on page 5 keeps page 1 decision")

    // Continuing page-5 export records accepted ONLY for page 5's open warning, leaving page 1's ignored decision intact.
    byId("continue-export").onclick()
    assert.equal(store.entry("5:0:empty_or_placeholder")?.state, "accepted")
    assert.equal(store.entry("1:0:empty_or_placeholder")?.state, "ignored")
    assert.equal(store.entry("2:0:untranslated_source"), null, "page 2 was outside scope and was not accepted")

    // Disjoint ZIP export of pages 2 and 5: page 2 keeps index 2 (not 1), jumps to page 2 / b2, and keeps page 1's decision.
    jumps.length = 0
    api.openZipExport([pages[1], pages[4]])
    byId("zip-format").value = "png"
    byId("zip-dialog").returnValue = "export"
    byId("zip-dialog").dispatch("close")
    assert.equal(byId("preflight-dialog").open, true)
    assert.ok(qaRowControls(byId, "2:0:untranslated_source", "SELECT"), "page 2 keeps real chapter id 2:0:untranslated_source")
    assert.equal(store.entry("1:0:empty_or_placeholder")?.state, "ignored")
    assert.equal(store.entry("5:0:empty_or_placeholder")?.state, "accepted")
    const page2Row = byId("preflight-issues").children.find((row) =>
      row.children[0]?.textContent?.startsWith("02.png · Cảnh báo"),
    )
    assert.ok(page2Row)
    page2Row.children[0].onclick()
    assert.deepEqual(jumps.slice(-2), [["page", "p2"], ["box", "b2"]])
  } finally {
    globalThis.document.querySelectorAll = prevQuerySelectorAll
    resetFontTrackingForTests()
  }
})

test("export lifecycle drops stale requests when project switches, closes, or is superseded while waiting for fonts", async () => {
  const { resetFontTrackingForTests, registerFontName, ensureBundledFonts } = await import("../src/fonts.js")
  resetFontTrackingForTests()
  registerFontName("Missing Hand")
  const { byId } = createById()
  const makeBox = (id, text, font = "Arial") => ({
    id, text, x: .1, y: .1, w: .6, h: .25,
    size: 20, font, color: "#171717", align: "center", rotation: 0, fill: true,
  })
  const pageA = {
    id: "pa1", name: "a1.png",
    image: { naturalWidth: 800, naturalHeight: 1200 },
    boxes: [makeBox("ba1", "", "Missing Hand")],
    unplaced: [],
  }
  const pageB = {
    id: "pb1", name: "b1.png",
    image: { naturalWidth: 800, naturalHeight: 1200 },
    boxes: [makeBox("bb1", "Dự án B sạch.")],
    unplaced: [],
  }
  const state = { projectId: "proj-a", pages: [pageA], queue: [], exporting: false, openingProject: false }
  const pngButton = fakeElement("button")
  pngButton.dataset.export = "png"
  const prevQuerySelectorAll = globalThis.document.querySelectorAll
  const prevFonts = globalThis.document.fonts
  globalThis.document.querySelectorAll = (selector) => (selector === "[data-export]" ? [pngButton] : [])
  let activePage = pageA
  let changedCalls = 0
  const store = createQaReviewStore()
  const { setupExports } = await controllers("export")

  try {
    const api = setupExports({
      ...baseArguments(byId, state),
      selectedPage: () => activePage,
      qaReview: store,
      changed: () => { changedCalls++ },
    })

    // Hold bundled startup font load pending while Project A requests export.
    let releaseFonts
    let gate = new Promise((resolve) => { releaseFonts = resolve })
    globalThis.document.fonts = {
      load: async (face) => {
        await gate
        return [{ family: face, status: "loaded" }]
      },
    }
    const startup1 = ensureBundledFonts()
    const staleExportPromise = pngButton.onclick()

    // Switch to Project B (with its own QA decision) before fonts finish loading!
    state.projectId = "proj-b"
    state.pages = [pageB]
    activePage = pageB
    store.replace({ version: 1, entries: [{ id: "1:0:empty_or_placeholder", state: "ignored", note: "Quyết định dự án B", updatedAt: 10 }] })
    api.cancelPending()

    releaseFonts()
    await startup1
    await staleExportPromise
    assert.equal(byId("preflight-dialog").open, false, "stale Project A export never opens dialog over Project B")
    assert.equal(store.entry("1:0:empty_or_placeholder")?.note, "Quyết định dự án B", "Project B QA decisions stay untouched")
    assert.equal(changedCalls, 0, "stale export never marks Project B dirty")

    // Superseded request while waiting for fonts: request 1 (pageA) is replaced by request 2 (pageA2).
    resetFontTrackingForTests()
    registerFontName("Missing Hand")
    const pageA2 = {
      id: "pa2", name: "a2.png",
      image: { naturalWidth: 800, naturalHeight: 1200 },
      boxes: [makeBox("ba2", "", "Arial")],
      unplaced: [],
    }
    state.projectId = "proj-a"
    state.pages = [pageA, pageA2]
    store.clear()
    gate = new Promise((resolve) => { releaseFonts = resolve })
    const startup2 = ensureBundledFonts()

    activePage = pageA
    const firstReq = pngButton.onclick()
    activePage = pageA2
    const secondReq = pngButton.onclick()
    releaseFonts()
    await startup2
    await Promise.all([firstReq, secondReq])
    assert.equal(byId("preflight-dialog").open, true, "second request opens preflight for page 2")
    assert.ok(qaRowControls(byId, "2:0:empty_or_placeholder", "SELECT"), "preflight shows superseded winner (page 2)")
    assert.equal(qaRowControls(byId, "1:0:empty_or_placeholder", "SELECT"), null, "superseded page 1 request was dropped")

    // If project closes while preflight dialog is already open, clicking continue-export writes nothing and closes.
    state.projectId = "proj-closed"
    state.pages = []
    byId("continue-export").onclick()
    assert.equal(byId("preflight-dialog").open, false)
    assert.equal(store.size, 0, "stale continue-export never records QA decisions after project switch/close")
    assert.equal(changedCalls, 0)
  } finally {
    globalThis.document.querySelectorAll = prevQuerySelectorAll
    globalThis.document.fonts = prevFonts
    resetFontTrackingForTests()
  }
})

test("whole-page translation localizes its checkpoint and discards replies after edits", async (context) => {
  const { setupTranslation } = await controllers("translation")
  const { translationAdapter } = await import("../src/translation.js")
  const { translate } = await import("../src/i18n.js")
  const { byId } = createById()
  const pages = ["a", "b"].map(id => ({ id, name: id, boxes: [], unplaced: [] }))
  const state = { pages, projectId: crypto.randomUUID(), translating: false }
  const checkpoints = []
  let revision = 1
  const request = context.mock.method(translationAdapter("gemini"), "image", async () => {
    revision++
    return [{ source: "original", text: "late" }]
  })
  const applyTranslation = context.mock.fn()
  byId("translation-provider").value = "gemini"
  const api = setupTranslation({
    ...baseArguments(byId, state),
    t: (key, params) => translate("en", key, params),
    checkpoint: (_, entry) => checkpoints.push(entry),
    projectVersion: () => ({ generation: 1, revision }),
    selectedPage: () => pages[0],
    renderInspector() {},
    renderCanvas() {},
    applyTranslation,
  })
  byId("gemini-key").value = "test"
  assert.equal(await api.translatePages(pages), false)
  assert.deepEqual(checkpoints, [{ label: "Translate 2 pages", kind: "translate" }])
  assert.equal(request.mock.callCount(), 1)
  assert.equal(applyTranslation.mock.callCount(), 0)
  assert.equal(pages[1].translationJob.state, "pending")
  assert.equal(state.translating, false)
})

test("late box replies respect project generation, page edits and changed provider settings", async () => {
  const { setupTranslation } = await controllers("translation")
  const { translationAdapter } = await import("../src/translation.js")
  const adapter = translationAdapter("gemini")
  const original = adapter.boxes
  try {
    for (const change of ["switch", "reopen", "edit", "settings", "lock", "series"]) {
      const { byId } = createById()
      const box = { id: "b", text: "source" }
      const page = { id: "p", name: "page", boxes: [box], unplaced: [] }
      const state = { pages: [page], projectId: crypto.randomUUID(), translating: false }
      const series = { version: 1, id: crypto.randomUUID(), title: "Series", source: "ja", target: "vi", direction: "rtl",
        notes: "", glossary: "source = text", typography: "", summary: "", characters: [] }
      const storage = globalThis.localStorage
      byId("source-language").value = series.source
      byId("target-language").value = series.target
      if (change === "series") globalThis.localStorage = {
        ...storage, getItem: key => key === "nixio.chapter.1." + state.projectId ? series.id :
          key === "nixio.series.1." + series.id ? JSON.stringify(series) : null,
      }
      let generation = 1
      let revision = 0
      let locked = false
      const calls = []
      byId("translation-provider").value = "gemini"
      const api = setupTranslation({
        ...baseArguments(byId, state),
        projectVersion: () => ({ generation, revision }),
        textLayerLocked: () => locked,
        selectedPage: () => page,
        renderInspector() {},
        renderCanvas() {},
        usageLedger: { record: call => calls.push(call) },
      })
      byId("gemini-key").value = "test"
      let dispatches = 0
      adapter.boxes = async (_, boxes, settings) => {
        dispatches++
        if (change === "switch") state.projectId = "two"
        if (change === "reopen") generation++
        if (change === "edit") {
          box.text = "manual"
          revision++
        }
        if (change === "settings") byId("target-language").value = "other"
        if (change === "lock") locked = true
        if (change === "series") series.glossary = "source = different"
        settings.onUsage({ tokens: 10 })
        return [{ boxId: "b", source: "source", text: "late" }]
      }
      try {
        assert.equal(await api.translateChangedBoxes([page]), false, change)
      } finally {
        globalThis.localStorage = storage
      }
      assert.equal(dispatches, 1, change)
      assert.equal(box.text, change === "edit" ? "manual" : "source")
      assert.equal(calls.length, ["switch", "reopen"].includes(change) ? 0 : 1)
      assert.equal(state.translating, false)
    }
  } finally {
    adapter.boxes = original
  }
})

test("workflow translation validates credentials first and rejects partial results atomically", async t => {
  const { setupTranslation } = await controllers("translation")
  const { translationAdapter } = await import("../src/translation.js")
  const { byId } = createById()
  const boxes = ["a", "b"].map(id => ({ id, text: id }))
  const page = { id: "p", name: "p.png", boxes, unplaced: [] }
  const state = { pages: [page], projectId: crypto.randomUUID() }
  byId("translation-provider").value = "gemini"
  let blocked = true
  const api = setupTranslation({ ...baseArguments(byId, state), renderInspector() {},
    usageLedger: { gate: () => ({ blocked }) } })
  const reserve = t.mock.fn()
  const adapter = t.mock.method(translationAdapter("gemini"), "boxes", async (_, boxes, settings) => {
    await settings.beforeDispatch()
    return [{ boxId: boxes[0].id, source: "a", text: "late" }]
  })
  const run = () => api.translateChangedBoxes([page], { singleAttempt: true, beforeDispatch: reserve })
  await assert.rejects(run(), /budget/)
  blocked = false
  assert.equal(await run(), false)
  assert.equal(reserve.mock.callCount(), 0)
  assert.equal(adapter.mock.callCount(), 0)
  byId("gemini-key").value = "test"
  assert.equal(await run(), false)
  assert.equal(reserve.mock.callCount(), 1)
  assert.deepEqual(boxes.map(b => b.text), ["a", "b"])
  assert.equal(boxes[0].translationStamp, undefined)
  assert.equal(page.translationJob, undefined)
})

test("a locked second page does not undo the first page job and memory-only jobs need no key", async t => {
  const { setupTranslation } = await controllers("translation")
  const { translationAdapter } = await import("../src/translation.js")
  const { recordBoxTranslation } = await import("../src/incremental-translation.js")
  const { byId } = createById()
  const pages = ["a", "b"].map(id => ({ id, name: id, boxes: [{ id, text: "source" }], unplaced: [] }))
  const state = { pages, projectId: crypto.randomUUID() }
  byId("translation-provider").value = "gemini"
  const api = setupTranslation({ ...baseArguments(byId, state), renderInspector() {}, textLayerLocked: page => page === pages[1] })
  const adapter = t.mock.method(translationAdapter("gemini"), "image", async () => [])
  byId("gemini-key").value = "test"
  assert.equal(await api.translatePages(pages), false)
  assert.equal(adapter.mock.callCount(), 1)
  assert.equal(pages[0].translationJob.state, "done")
  assert.equal(pages[1].translationJob.state, "error")
  byId("gemini-key").value = ""
  pages[0].translationJob.signature = "old"
  recordBoxTranslation(pages[0].boxes[0], { source: "source", page: pages[0], settings: api.settings() })
  assert.equal(await api.translateChangedBoxes([pages[0]], { singleAttempt: true, beforeDispatch: assert.fail }), true)
  assert.notEqual(pages[0].translationJob.signature, "old")
})

test("workflow export rechecks fresh warnings and only records approved QA findings", async () => {
  const { byId } = createById()
  const page = { id: "p1", name: "one.png", image: { naturalWidth: 800, naturalHeight: 1200 },
    boxes: [{ id: "b1", text: "", x: .1, y: .1, w: .5, h: .25, size: 24, font: "Arial",
      color: "#171717", align: "center", rotation: 0, fill: true }], unplaced: [] }
  const state = { pages: [page], queue: [], exporting: false }
  const store = createQaReviewStore()
  let changes = 0
  const { setupExports } = await controllers("export")
  const api = setupExports({ ...baseArguments(byId, state), qaReview: store, changed: () => { changes++ } })
  const valid = () => true
  const decline = () => { throw Error("declined") }
  await assert.rejects(api.preflightWorkflow(decline, valid), /declined/)
  assert.equal(changes, 0)
  await api.preflightWorkflow(() => {}, valid)
  const decision = store.entry("1:0:empty_or_placeholder")
  assert.equal(decision.state, "accepted")
  assert.equal(decision.note, qaExportOverrideNote)
  assert.equal(changes, 1)
  page.boxes[0].font = "Missing Session Font"
  page.boxes[0].text = "Updated"
  let seen
  await assert.rejects(api.exportWorkflow(message => { seen = message; decline() }, valid), /declined/)
  assert.match(seen, /Missing Session Font/)
  assert.equal(state.exporting, false)
  assert.equal(changes, 1)
})

test("a model the local catalog does not list blocks AI requests until a listed model is chosen", async (t) => {
  const { setupTranslation } = await controllers("translation")
  const { translationAdapter } = await import("../src/translation.js")
  const { byId } = createById()
  const box = { id: "b", text: "source" }
  const page = { id: "p", name: "page", boxes: [box], unplaced: [] }
  const state = { pages: [page], projectId: crypto.randomUUID(), translating: false }
  byId("translation-provider").value = "gemini"
  // The project was opened from another machine: its model stays selectable but is marked
  // unavailable, exactly like the option the project controller preserves on open.
  const select = byId("gemini-model")
  select.options = [
    { value: "auto", dataset: {} },
    { value: "gemini-9-custom", dataset: { unavailableModel: "true" } },
  ]
  select.value = "gemini-9-custom"
  const statuses = []
  const api = setupTranslation({
    ...baseArguments(byId, state),
    status: (text, isError) => statuses.push({ text, isError: Boolean(isError) }),
    renderInspector() {},
  })
  byId("gemini-key").value = "test"
  const adapter = t.mock.method(translationAdapter("gemini"), "boxes", async (_, boxes) =>
    boxes.map((entry) => ({ boxId: entry.id, source: entry.text, text: "translated" })))

  // The preserved model is marked unavailable: the job refuses before any provider call.
  assert.equal(await api.translateChangedBoxes([page]), false)
  assert.equal(adapter.mock.callCount(), 0)
  assert.equal(box.text, "source")
  assert.equal(page.translationJob, undefined)
  assert.equal(statuses.at(-1).isError, true)
  assert.match(statuses.at(-1).text, /gemini-9-custom/)
  assert.match(statuses.at(-1).text, /không có trong danh mục/)

  // Choosing a listed model unblocks the same job.
  select.value = "auto"
  assert.equal(await api.translateChangedBoxes([page]), true)
  assert.equal(adapter.mock.callCount(), 1)
  assert.equal(box.text, "translated")
})
