import assert from "node:assert/strict"
import test from "node:test"
import { translate } from "../src/i18n.js"

function fakeElement(tag = "div") {
  const listeners = new Map()
  const element = {
    tagName: String(tag).toUpperCase(),
    nodeType: 1,
    children: [],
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
    append(...nodes) { element.children.push(...nodes) },
    insertBefore(node, before) {
      const index = element.children.indexOf(before)
      element.children.splice(index < 0 ? element.children.length : index, 0, node)
    },
    replaceChildren(...nodes) { element.children = nodes },
    appendChild(node) { element.children.push(node); return node },
    addEventListener(type, handler) { listeners.set(type, handler) },
    removeEventListener(type) { listeners.delete(type) },
    dispatch(type, event) { return listeners.get(type)?.(event) },
    setAttribute(name, value) { element[name] = String(value) },
    getAttribute(name) { return element[name] },
    removeAttribute(name) { delete element[name] },
    querySelectorAll() { return [] },
    querySelector() { return null },
    focus() { element.focused = true; globalThis.document.activeElement = element },
    remove() { element.removed = true },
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
const byButtonLabel = (root, label) =>
  findAll(root, (node) => node.tagName === "BUTTON" && String(node.textContent || "").trim() === label)

function textOf(node) {
  if (!node) return ""
  if (node.nodeType === 3) return String(node.textContent || "")
  return (node.children || []).map(textOf).join("")
}

const reviewLabelText = (row) => findAll(row, (node) => node.className === "chat-review-label")[0]?.textContent ?? ""
const reviewNoteText = (row) => findAll(row, (node) => node.className === "chat-review-note")[0]?.textContent ?? ""

function installBrowserGlobals() {
  const store = new Map()
  const listeners = new Map()
  globalThis.document = {
    createElement: (tag) => fakeElement(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text) }),
    querySelectorAll: () => [],
    querySelector: () => null,
    activeElement: null,
    addEventListener(type, handler) { listeners.set(type, handler) },
    dispatch(type, event) { return listeners.get(type)?.(event) },
  }
  globalThis.localStorage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
  }
  globalThis.Option = class {
    constructor(text, value) { this.text = text; this.value = value }
  }
  return store
}

function geminiPayload(parts) {
  return Promise.resolve({
    ok: true,
    status: 200,
    headers: { get: () => "application/json" },
    json: async () => ({ candidates: [{ content: { role: "model", parts } }] }),
  })
}

const geminiText = (text) => geminiPayload([{ text }])
const geminiPlan = (plan) => geminiPayload([{ functionCall: { name: "submit_plan", args: { plan } } }])
const geminiStatus = (status) => Promise.resolve({ ok: false, status, headers: { get: () => null } })

function hangingFetch(init) {
  return new Promise((resolve, reject) => {
    const signal = init?.signal
    if (!signal) return
    const abort = () => reject(Object.assign(new Error("Aborted"), { name: "AbortError" }))
    if (signal.aborted) abort()
    else signal.addEventListener("abort", abort, { once: true })
  })
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

async function drain() {
  for (let i = 0; i < 12; i++) await tick()
}

const planMarkdown = "# Kế hoạch rà soát toàn chương\n- Bước 1: đọc lời thoại.\n- Bước 2: sửa thuật ngữ."

function sessionHistory() {
  return [
    { role: "user", text: "Nhân vật chính tên gì?" },
    { role: "assistant", text: "Nhân vật chính là Wiothemilo." },
    { role: "user", text: "Dịch trang 1 giúp mình." },
    { role: "assistant", text: "Đã dịch trang 1." },
    { role: "user", text: "Xưng hô cậu/tớ nhé." },
    { role: "assistant", text: "Đã chốt xưng hô cậu/tớ." },
  ]
}

async function createHarness({
  prepareStorage, readModelChoices, readWebKey, pages = [], replay = null, t = null, undoAction = null, previewReview = null, commitLiveForm = () => {},
} = {}) {
  installBrowserGlobals()
  prepareStorage?.()
  const elements = new Map()
  const byId = (id) => {
    if (!elements.has(id)) elements.set(id, fakeElement(id))
    return elements.get(id)
  }
  const chips = ["Tra thuật ngữ", "/autofit", "/qc", "Rà xưng hô", "Lập kế hoạch"].map((prompt) => {
    const chip = fakeElement("button")
    chip.dataset.chatPrompt = prompt
    return chip
  })
  const panel = byId("chat-panel")
  panel.querySelectorAll = (selector) => (selector === "[data-chat-prompt]" ? chips : [])
  byId("gemini-key").value = "test-key"
  byId("chat-allow-web").checked = false
  byId("chat-confirm-bulk").checked = true
  byId("chat-review-changes").checked = true

  let busy = false
  const fetchCalls = []
  let fetchHandler = (index) => geminiText(`Phản hồi ${index}`)
  globalThis.fetch = (url, init) => {
    fetchCalls.push({ url, init })
    return fetchHandler(fetchCalls.length - 1, init)
  }

  const checkpoints = []
  const notifications = []
  const restores = []
  const selectedPages = []
  const state = { pages, projectId: "project-1", selectedBoxIds: new Set(), boxId: null }
  const { setupChat } = await import("../src/controllers/chat.js")
  const chat = setupChat({
    readModelChoices, readWebKey,
    state,
    byId,
    checkpoint(snapshot, meta) { checkpoints.push({ snapshot, meta }); return { id: `edit-${checkpoints.length}` } },
    editorSnapshot: () => ({}),
    render() {},
    selectedPage: () => state.pages[0] ?? null,
    selectedIndex: () => 0,
    selectPage(page) { selectedPages.push(page?.id) },
    projectBusy: () => busy,
    commitLiveForm,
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
    notify(notification) { notifications.push(notification) },
    undoAction: undoAction ?? ((token) => { restores.push("undo"); return true }),
    previewReview,
    replay,
    ...(t ? { t } : {}),
  })

  return {
    byId,
    chat,
    chips,
    checkpoints,
    restores,
    selectedPages,
    document: globalThis.document,
    fetchCalls,
    notifications,
    panel,
    state,
    setBusy(value) { busy = value },
    setFetch(handler) { fetchHandler = handler },
    setMode(mode) { byId(`chat-mode-${mode}`).click() },
    mode() {
      return ["ask", "edit", "agent", "plan"].find((mode) => byId(`chat-mode-${mode}`).getAttribute("aria-checked") === "true")
    },
    submit(text) {
      const input = byId("chat-input")
      if (text !== undefined) input.value = text
      byId("chat-form").onsubmit({ preventDefault() {} })
    },
    status: () => byId("chat-status").textContent,
    messages: () => byId("chat-messages").children,
    planCard() {
      return byClass(byId("chat-messages"), "chat-plan-card")[0]
    },
    reviewCard() {
      return byClass(byId("chat-messages"), "chat-review-card").at(-1)
    },
    reviewRows() {
      const card = this.reviewCard()
      return card ? byClass(card, "chat-review-item") : []
    },
  }
}

function planCardControls(harness) {
  const card = harness.planCard()
  assert.ok(card, "plan card should be rendered")
  const badge = byClass(card, "chat-badge")[0]
  const execBtn = byClass(card, "button primary")[0]
  assert.ok(badge && execBtn, "plan card should expose a badge and an execute button")
  return { card, badge, execBtn }
}

test("plan execution refuses the read-only Ask mode without switching modes behind the user", async () => {
  const harness = await createHarness()
  harness.setMode("plan")
  harness.setFetch((index) => (index === 0 ? geminiPlan(planMarkdown) : geminiText("Đã gửi kế hoạch để bạn duyệt.")))

  harness.submit("/plan Rà soát toàn bộ chương")
  await drain()
  assert.equal(harness.mode(), "plan")

  const { badge, execBtn } = planCardControls(harness)
  assert.equal(badge.textContent, "Chờ duyệt")
  harness.setMode("ask")
  const fetchesBefore = harness.fetchCalls.length
  execBtn.click()
  assert.equal(harness.fetchCalls.length, fetchesBefore, "read-only refusal must not start a turn")
  assert.equal(harness.mode(), "ask", "the read-only mode stays untouched")
  assert.equal(badge.textContent, "Chờ duyệt")
  assert.equal(execBtn.disabled, false, "the plan can be executed once edits are allowed")
  assert.match(harness.status(), /quyền sửa/)
})

test("the mode selector maps onto the harness permissions and persists", async () => {
  const harness = await createHarness()
  assert.equal(harness.mode(), "agent", "a fresh install starts in Agent mode")
  harness.setMode("ask")
  assert.equal(globalThis.localStorage.getItem("khung-thoai-agent-mode"), "ask")
  harness.byId("chat-mode-trigger").click()
  assert.equal(harness.document.activeElement, harness.byId("chat-mode-ask"))
  assert.equal(harness.byId("chat-mode-agent").tabIndex, -1)
  const menu = harness.byId("chat-mode")
  const key = key => menu.dispatch("keydown", { key, target: harness.document.activeElement, preventDefault() {} })
  key("ArrowDown")
  assert.equal(harness.mode(), "ask", "navigating the menu does not grant write permissions")
  key("Enter")
  assert.equal(harness.mode(), "edit")
  assert.equal(harness.byId("chat-mode-trigger").textContent, "Chế độ: Sửa")

  const { agentModeOptions } = await import("../src/controllers/chat.js")
  assert.deepEqual(agentModeOptions("ask"), { allowEdits: false, planMode: false, scoped: false })
  assert.deepEqual(agentModeOptions("edit"), { allowEdits: true, planMode: false, scoped: true })
  assert.deepEqual(agentModeOptions("agent"), { allowEdits: true, planMode: false, scoped: false })
  assert.deepEqual(agentModeOptions("plan"), { allowEdits: false, planMode: true, scoped: false })
})

test("plan execution rejects busy projects without lying and retries after release", async () => {
  const harness = await createHarness()
  harness.setMode("plan")
  harness.setFetch((index) => (index === 0 ? geminiPlan(planMarkdown) : geminiText("Đã chạy xong các bước.")))

  harness.submit("/plan Khảo sát và lập kế hoạch")
  await drain()
  const { badge, execBtn } = planCardControls(harness)

  harness.setBusy(true)
  const fetchesBefore = harness.fetchCalls.length
  execBtn.click()
  assert.equal(harness.fetchCalls.length, fetchesBefore)
  assert.equal(badge.textContent, "Chờ duyệt", "rejected admission must not claim progress")
  assert.equal(execBtn.disabled, false, "the button stays available for a retry")
  assert.equal(harness.mode(), "plan")
  assert.match(harness.status(), /chờ tác vụ hiện tại/i)

  harness.setBusy(false)
  execBtn.click()
  assert.equal(badge.textContent, "Đang thực thi")
  assert.equal(execBtn.disabled, true)
  assert.equal(harness.mode(), "agent", "plan mode ends only after admission and hands over to Agent")

  await drain()
  assert.equal(badge.textContent, "Hoàn tất")
  assert.equal(execBtn.disabled, true)
  assert.match(String(harness.fetchCalls[2].init.body), /Kế hoạch đã được duyệt/)
})

test("failed plan execution reports failure and offers a working retry", async () => {
  const harness = await createHarness()
  harness.setMode("plan")
  harness.setFetch((index) => {
    if (index === 0) return geminiPlan(planMarkdown)
    if (index === 1) return geminiText("Đã gửi kế hoạch để bạn duyệt.")
    if (index === 2) return geminiStatus(400)
    return geminiText("Đã chạy lại kế hoạch.")
  })

  harness.submit("/plan Lập kế hoạch")
  await drain()
  const { badge, execBtn } = planCardControls(harness)

  execBtn.click()
  await drain()
  assert.equal(badge.textContent, "Thất bại")
  assert.equal(execBtn.disabled, false)
  assert.equal(execBtn.textContent, "Thử lại · Agent · Cả chương")
  assert.equal(harness.mode(), "agent")

  execBtn.click()
  assert.equal(badge.textContent, "Đang thực thi")
  await drain()
  assert.equal(badge.textContent, "Hoàn tất")
  assert.equal(execBtn.disabled, true)
  assert.equal(execBtn.textContent, "Chạy kế hoạch · Agent · Cả chương")
})

test("cancelled plan execution releases the badge and allows another attempt", async () => {
  const harness = await createHarness()
  harness.setMode("plan")
  harness.setFetch((index, init) => {
    if (index === 0) return geminiPlan(planMarkdown)
    if (index === 1) return geminiText("Đã gửi kế hoạch để bạn duyệt.")
    return hangingFetch(init)
  })

  harness.submit("/plan Lập kế hoạch")
  await drain()
  const { badge, execBtn } = planCardControls(harness)

  execBtn.click()
  assert.equal(badge.textContent, "Đang thực thi")
  await drain()
  harness.byId("chat-stop").onclick()
  await drain()
  assert.equal(badge.textContent, "Đã dừng")
  assert.equal(execBtn.disabled, false)
  assert.equal(execBtn.textContent, "Thử lại · Agent · Cả chương")
  assert.equal(harness.byId("chat-send").disabled, false)
  assert.equal(harness.byId("chat-stop").hidden, true)
})

test("a rejected plan command keeps the draft and current plan mode", async () => {
  const harness = await createHarness()
  harness.setMode("agent")
  harness.setBusy(true)
  harness.submit("/plan Rà soát chương")
  assert.equal(harness.byId("chat-input").value, "/plan Rà soát chương")
  assert.equal(harness.mode(), "agent")
  assert.equal(harness.fetchCalls.length, 0)
})

test("busy submission keeps the draft and disables every chat control", async () => {
  const harness = await createHarness()
  harness.setBusy(true)
  const input = harness.byId("chat-input")
  input.value = "Dịch lại khung 3"
  harness.submit()
  assert.equal(input.value, "Dịch lại khung 3", "rejected submissions keep the draft")
  assert.equal(harness.fetchCalls.length, 0)
  assert.match(harness.status(), /chờ tác vụ hiện tại/i)

  harness.setBusy(false)
  harness.setFetch((index, init) => hangingFetch(init))
  harness.submit()
  assert.equal(input.value, "")
  assert.equal(input.disabled, true)
  assert.equal(harness.byId("chat-send").disabled, true)
  assert.equal(harness.byId("chat-compact").disabled, true)
  assert.equal(harness.byId("chat-clear").disabled, true)
  assert.equal(harness.chips.every((chip) => chip.disabled), true)
  assert.equal(harness.byId("chat-stop").hidden, false, "stop stays reachable while work is cancellable")
  assert.equal(harness.panel.getAttribute("aria-busy"), "true")

  input.value = "Bản nháp mới"
  harness.submit()
  assert.equal(input.value, "Bản nháp mới", "a rejection never deletes newer text")

  const messageCount = harness.messages().length
  harness.chips[0].onclick()
  assert.match(harness.status(), /AI đang xử lý/)
  harness.byId("chat-clear").onclick()
  harness.byId("chat-compact").onclick()
  assert.equal(harness.messages().length, messageCount, "busy clear and compact leave the session alone")
  assert.equal(harness.fetchCalls.length, 1)

  harness.byId("chat-stop").onclick()
  await drain()
  assert.equal(harness.status(), "Đã dừng.")
  assert.equal(input.disabled, false)
  assert.equal(harness.byId("chat-send").disabled, false)
  assert.equal(harness.byId("chat-compact").disabled, false)
  assert.equal(harness.byId("chat-clear").disabled, false)
  assert.equal(harness.chips.every((chip) => chip.disabled === false), true)
  assert.equal(harness.byId("chat-stop").hidden, true)
  assert.equal(harness.panel.getAttribute("aria-busy"), "false")
  assert.equal(input.value, "Bản nháp mới")
})

test("the empty-state introduction follows the active locale", async () => {
  const { translate } = await import("../src/i18n.js")
  const harness = await createHarness({ t: (key, params) => translate("en", key, params) })
  assert.equal(harness.byId("chat-empty").hidden, false, "an empty session shows the introduction")
  const intro = harness.byId("chat-empty-intro").textContent
  assert.match(intro, /Ask about the open page/)
  assert.doesNotMatch(intro, /Hỏi về trang/)
  assert.equal(harness.messages().length, 0, "the introduction is not a transcript row")

  harness.submit("/help")
  assert.equal(harness.byId("chat-empty").hidden, true, "the first row replaces the introduction")
})

test("a project switch during AI compaction hands the panel back to the new project", async () => {
  const { loadProjectChatSession, saveProjectChatSession } = await import("../src/chat-storage.js")
  const harness = await createHarness()
  saveProjectChatSession("project-1", { history: sessionHistory(), todos: [] })
  saveProjectChatSession("project-2", { history: [{ role: "user", text: "Câu cũ của dự án 2" }], todos: [] })
  harness.chat.syncProjectSession()
  harness.setFetch((index, init) => hangingFetch(init))

  harness.submit("/compact ai")
  await drain()
  assert.equal(harness.byId("chat-stop").hidden, false)

  harness.state.projectId = "project-2"
  harness.chat.syncProjectSession()
  harness.byId("chat-stop").onclick()
  await drain()

  // The old project keeps its compacted transcript, but the panel now shows the open project's own
  // chat, so the next prompt cannot append project 1's rows to project 2.
  assert.deepEqual(loadProjectChatSession("project-1").history, sessionHistory(), "the old project's transcript is untouched")
  assert.match(textOf(harness.byId("chat-messages")), /Câu cũ của dự án 2/)
  assert.doesNotMatch(textOf(harness.byId("chat-messages")), /Nhân vật chính tên gì/)

  harness.setFetch(() => geminiText("Trả lời của dự án 2"))
  harness.submit("Câu hỏi mới")
  await drain()
  assert.deepEqual(
    loadProjectChatSession("project-2").history.map((message) => message.text),
    ["Câu cũ của dự án 2", "Câu hỏi mới", "Trả lời của dự án 2"],
  )
})

test("AI compaction disables the composer, releases on cancel, and reports failures", async () => {
  const harness = await createHarness({
    prepareStorage: () => {
      globalThis.localStorage.setItem(
        "khung-thoai-chat-sessions",
        JSON.stringify({ "project-1": { history: sessionHistory(), todos: [], updatedAt: 1 } }),
      )
    },
  })
  const input = harness.byId("chat-input")
  harness.setFetch((index, init) => hangingFetch(init))

  harness.submit("/compact ai")
  assert.equal(input.value, "")
  assert.equal(input.disabled, true, "AI compaction owns the composer")
  assert.equal(harness.byId("chat-send").disabled, true)
  assert.equal(harness.byId("chat-compact").disabled, true)
  assert.equal(harness.byId("chat-clear").disabled, true)
  assert.equal(harness.chips.every((chip) => chip.disabled), true)
  assert.equal(harness.byId("chat-stop").hidden, false)
  assert.equal(harness.panel.getAttribute("aria-busy"), "true")
  assert.equal(harness.status(), "Đang dùng AI tóm tắt ngữ cảnh…")

  harness.byId("chat-stop").onclick()
  await drain()
  assert.equal(harness.status(), "Đã dừng tóm tắt ngữ cảnh.")
  assert.equal(input.disabled, false)
  assert.equal(harness.byId("chat-send").disabled, false)
  assert.equal(harness.byId("chat-compact").disabled, false)
  assert.equal(harness.chips.every((chip) => chip.disabled === false), true)
  assert.equal(harness.panel.getAttribute("aria-busy"), "false")

  harness.setFetch(() => geminiStatus(400))
  harness.submit("/compact ai")
  await drain()
  assert.match(harness.status(), /^Không tóm tắt được bằng AI:/)
  assert.equal(input.disabled, false, "failures restore the composer")
  assert.equal(harness.byId("chat-stop").hidden, true)
  assert.equal(harness.chips.every((chip) => chip.disabled === false), true)

  const fetchesBefore = harness.fetchCalls.length
  harness.submit("/help")
  await drain()
  assert.equal(input.value, "")
  assert.equal(harness.fetchCalls.length, fetchesBefore, "slash commands stay offline and keep working")
  assert.match(textOf(harness.messages().at(-1)), /Các lệnh nhanh/)
  assert.equal(harness.byId("chat-send").disabled, false)
  assert.equal(input.disabled, false)
})

// The desktop shell owns the provider credential: chat is handed a provider and an operation, and the
// key never enters a request envelope. `providerStream` answers with the same fixed code main uses when
// nothing is stored for the scope, so both the success and the rejection path are covered here.
const CHAT_DESKTOP_SECRET = "sk-renderer-chat-must-not-travel-51bd"

function installDesktopProvider(t, { credentialError = false, answer = "Đã kiểm tra trang 1." } = {}) {
  const requests = []
  let listener = null
  const frames = [
    {
      type: "chunk",
      ticket: "t1",
      text: "data: " + JSON.stringify({ candidates: [{ content: { parts: [{ text: answer }] } }] }) + "\n\n",
    },
    { type: "end", ticket: "t1" },
  ]
  const previous = globalThis.khungThoaiDesktop
  globalThis.khungThoaiDesktop = {
    async providerRequest(envelope) {
      requests.push(JSON.parse(JSON.stringify(envelope)))
      return { ok: false, code: "ERR_PROVIDER_POLICY", message: "The buffered path is not used here." }
    },
    async providerStream(envelope) {
      requests.push(JSON.parse(JSON.stringify(envelope)))
      if (credentialError) {
        return {
          ok: false,
          code: "ERR_PROVIDER_CREDENTIAL",
          message: "No usable API key is stored for this provider and endpoint.",
        }
      }
      return { ok: true, status: 200, contentType: "sse", ticket: "t1" }
    },
    async providerActivate() {
      queueMicrotask(() => { for (const frame of frames) listener?.(frame) })
      return { ok: true, active: true }
    },
    providerCancel: () => ({ ok: true }),
    onProviderEvent(callback) {
      listener = callback
      return () => { listener = null }
    },
    async credentialStatus() {
      return { stored: true, supported: true, protection: "safeStorage", reason: null }
    },
    async credentialSave() { return { stored: true } },
    async credentialRemove() { return { removed: true } },
  }
  t.after(() => {
    if (previous === undefined) delete globalThis.khungThoaiDesktop
    else globalThis.khungThoaiDesktop = previous
  })
  return requests
}

// The password field reports every read, so "the desktop never takes the key" is a recorded fact.
function watchSecretField(element) {
  const reads = []
  let held = CHAT_DESKTOP_SECRET
  Object.defineProperty(element, "value", {
    configurable: true,
    get() { reads.push("read"); return held },
    set(next) { held = String(next ?? "") },
  })
  return reads
}

test("a desktop chat turn uses the vault and never reads or sends the password field", async (t) => {
  const harness = await createHarness()
  const requests = installDesktopProvider(t)
  const reads = watchSecretField(harness.byId("gemini-key"))

  harness.submit("Xin chào")
  await drain()

  assert.deepEqual(reads, [], "the desktop must not read the key field")
  assert.equal(harness.fetchCalls.length, 0, "a desktop turn must not fall back to the renderer fetch")
  assert.equal(requests.length, 1)
  assert.deepEqual(
    Object.keys(requests[0]).sort(),
    ["model", "operation", "payload", "provider", "requestId", "timeoutMs"],
    "the envelope names a provider, an operation and a deadline, never a key or a URL",
  )
  assert.equal(JSON.stringify(requests).includes(CHAT_DESKTOP_SECRET), false)
  assert.match(textOf(harness.messages().at(-1)), /Đã kiểm tra trang 1\./)
})

test("a desktop chat turn with no stored key reports the vault in Vietnamese", async (t) => {
  const harness = await createHarness()
  const requests = installDesktopProvider(t, { credentialError: true })
  const reads = watchSecretField(harness.byId("gemini-key"))

  harness.submit("Xin chào")
  await drain()

  assert.deepEqual(reads, [], "a missing credential is main's answer, not a reason to read the field")
  assert.equal(harness.fetchCalls.length, 0)
  assert.equal(requests.length, 1)
  const errorCard = byClass(harness.byId("chat-messages"), "chat-msg error").at(-1)
  assert.ok(errorCard, "the failed turn is reported in the transcript")
  assert.match(String(errorCard.textContent), /Chưa có khóa API Gemini trong kho bảo mật/)
  assert.equal(
    String(errorCard.textContent).includes("No usable API key"),
    false,
    "main's own wording is not shown",
  )
})

test("a finished AI turn leaves the caret in the field the user moved to", async () => {
  const harness = await createHarness()
  harness.setFetch(() => geminiText("Đã kiểm tra trang 1."))
  const input = harness.byId("chat-input")
  const editorField = harness.byId("box-text")
  harness.document.activeElement = input

  harness.submit("Rà lỗi chính tả trang 1.")
  // The user leaves the composer for the inspector while the turn is still running.
  harness.document.activeElement = editorField
  await drain()
  assert.equal(input.focused, false, "the turn must not pull the caret out of the inspector")
  assert.equal(harness.document.activeElement, editorField)
  assert.match(harness.status(), /Hoàn tất/)
})

test("the composer takes the caret back while the user stays in the panel", async () => {
  const harness = await createHarness()
  harness.setFetch(() => geminiText("Đã kiểm tra trang 1."))
  const input = harness.byId("chat-input")
  harness.panel.contains = (node) => node === input
  harness.document.activeElement = input

  harness.submit("Rà lỗi chính tả trang 1.")
  await drain()

  assert.equal(input.focused, true, "typing the next message must not need another click")
})

test("closing the chat panel hands the caret back to its toggle and Escape closes it too", async () => {
  const harness = await createHarness()
  const toggle = harness.byId("open-chat")
  const close = harness.byId("chat-close")
  const panel = harness.panel
  panel.hidden = false
  panel.contains = (node) => node === close
  harness.document.activeElement = close

  close.onclick()
  assert.equal(panel.hidden, true)
  assert.equal(toggle.getAttribute("aria-pressed"), "false")
  assert.equal(toggle.focused, true, "the × hands the caret back to the button that opened the panel")

  toggle.onclick()
  assert.equal(panel.hidden, false)
  assert.equal(harness.byId("chat-input").focused, true, "opening still moves into the composer")

  harness.document.activeElement = close
  harness.document.dispatch("keydown", { key: "Escape" })
  assert.equal(panel.hidden, true, "Escape is the keyboard twin of the ×")
  assert.equal(toggle.focused, true)
})

test("an Escape that belongs to the editor closes the panel without stealing the caret", async () => {
  const harness = await createHarness()
  const panel = harness.panel
  const editorField = harness.byId("box-text")
  panel.hidden = false
  harness.document.activeElement = editorField

  harness.document.dispatch("keydown", { key: "Escape" })
  assert.equal(panel.hidden, true)
  assert.equal(harness.byId("open-chat").focused, false, "a field outside the panel keeps the caret")

  harness.document.dispatch("keydown", { key: "Escape" })
  assert.equal(panel.hidden, true, "Escape on a closed panel changes nothing")
})

// #91: the transcript must not drag a reader back to the end while an answer streams, so the test
// drives a real SSE stream and scrolls away between two deltas.
function streamingResponse() {
  const encoder = new TextEncoder()
  let controller = null
  const body = new ReadableStream({ start(inner) { controller = inner } })
  const send = (text) => controller.enqueue(encoder.encode(
    "data: " + JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] }) + "\n\n",
  ))
  return {
    body,
    send,
    close: () => controller.close(),
    response: () => Promise.resolve({ ok: true, status: 200, headers: { get: () => "text/event-stream" }, body }),
  }
}

test("streaming follows the tail until the reader scrolls back and offers a jump control", async () => {
  const harness = await createHarness()
  const stream = streamingResponse()
  harness.setFetch(() => stream.response())
  const messages = harness.byId("chat-messages")
  const jump = harness.byId("chat-jump")
  Object.defineProperty(messages, "clientHeight", { configurable: true, get: () => 100 })
  Object.defineProperty(messages, "scrollHeight", {
    configurable: true,
    get: () => (messages.children.length ? 400 : 0),
  })

  harness.submit("Dịch trang 1")
  await drain()
  stream.send("Phần một.")
  await drain()
  assert.equal(messages.scrollTop, 400, "a reader at the tail follows the stream")

  messages.scrollTop = 0
  messages.dispatch("scroll")

  stream.send("Phần hai.")
  await drain()
  assert.equal(messages.scrollTop, 0, "a later delta must not drag the reader back")
  assert.equal(jump.hidden, false, "leaving the tail offers the jump control")

  jump.click()
  assert.equal(messages.scrollTop, 400, "the jump control returns to the newest output")
  assert.equal(jump.hidden, true)
  assert.equal(harness.byId("chat-input").focused, true)

  stream.close()
  await drain()
  assert.equal(messages.scrollTop, 400, "the finished turn keeps the tail pinned")
})

function reviewPage() {
  return {
    id: "p1",
    name: "01.png",
    image: { naturalWidth: 800, naturalHeight: 1200 },
    boxes: [{ id: "b1", text: "Cũ", x: 0.1, y: 0.1, w: 0.3, h: 0.1, size: 24, font: "Arial", color: "#000000", align: "center" }],
    unplaced: [],
  }
}

const geminiCall = (name, args) => Promise.resolve({
  ok: true,
  status: 200,
  headers: { get: () => "application/json" },
  json: async () => ({ candidates: [{ content: { role: "model", parts: [{ functionCall: { name, args } }] } }] }),
})

test("AI edits wait for per-change approval and land as one named history action", async () => {
  const page = reviewPage()
  const harness = await createHarness({ pages: [page] })
  harness.setFetch((index) => (
    index === 0
      ? geminiCall("update_box", { boxId: "b1", text: "Mới", size: 32 })
      : geminiText("Đã đề xuất thay đổi.")
  ))

  harness.submit("Đổi lời thoại khung 1")
  await drain()

  assert.equal(page.boxes[0].text, "Cũ", "nothing is written before the user approves")
  assert.equal(page.boxes[0].size, 24)
  assert.equal(harness.checkpoints.length, 0, "no history entry before approval")

  const card = harness.reviewCard()
  assert.ok(card, "the review card should be rendered")
  const rows = harness.reviewRows()
  assert.equal(rows.length, 2, "one row per changed field")
  assert.match(reviewLabelText(rows[0]), /Tr\.1 · Nội dung: Cũ → Mới/)
  assert.equal(rows[0].dataset.status, "pending")

  byButtonLabel(card, "Áp dụng mục đã chọn")[0].click()

  assert.equal(page.boxes[0].text, "Mới")
  assert.equal(page.boxes[0].size, 32)
  assert.equal(harness.checkpoints.length, 1, "the whole review is one history action")
  assert.equal(harness.checkpoints[0].meta.kind, "ai")
  assert.match(harness.checkpoints[0].meta.label, /Chấp nhận 2 thay đổi từ Trợ lý AI/)
  assert.equal(rows[0].dataset.status, "applied")
  assert.match(byClass(card, "chat-badge")[0].textContent, /Đã áp dụng 2/)
})

test("stopping a turn keeps the changes it staged before the stop for review", async () => {
  const page = reviewPage()
  const harness = await createHarness({ pages: [page] })
  // The first answer proposes an edit; the provider then keeps working until the user stops it.
  harness.setFetch((index, init) => (index === 0 ? geminiCall("update_box", { boxId: "b1", text: "Mới" }) : hangingFetch(init)))
  harness.submit("Đổi lời thoại khung 1 rồi kiểm tra tiếp")
  await drain()
  harness.byId("chat-stop").onclick()
  await drain()

  assert.match(harness.status(), /Đã dừng/)
  const card = harness.reviewCard()
  assert.ok(card, "the proposal staged before the stop is still offered")
  assert.equal(page.boxes[0].text, "Cũ", "and nothing was written by the stop")
  byButtonLabel(card, "Áp dụng mục đã chọn")[0].click()
  assert.equal(page.boxes[0].text, "Mới")
  assert.equal(harness.checkpoints.length, 1)
})

test("the agent's undo tool asks first, then undoes exactly the applied AI batch through its token", async () => {
  const page = reviewPage()
  const tokens = []
  const harness = await createHarness({ pages: [page], undoAction: (token) => { tokens.push(token); return true } })
  harness.setFetch((index) => (index === 0 ? geminiCall("update_box", { boxId: "b1", text: "Mới" }) : geminiText("Đã đề xuất.")))
  harness.submit("Đổi lời thoại khung 1")
  await drain()
  const card = harness.reviewCard()
  byButtonLabel(card, "Áp dụng mục đã chọn")[0].click()
  assert.equal(harness.reviewRows()[0].dataset.status, "applied")

  // The harness counts fetches across turns, so this turn keeps its own count.
  let undoTurnCalls = 0
  harness.setFetch(() => (undoTurnCalls++ === 0 ? geminiCall("undo_last_ai_apply", {}) : geminiText("Đã hoàn tác.")))
  harness.submit("Hoàn tác thay đổi AI vừa rồi")
  await drain()
  assert.deepEqual(tokens, [], "nothing is undone before the user approves")
  const approve = byButtonLabel(harness.byId("chat-messages"), "Chấp nhận").at(-1)
  assert.ok(approve, "the undo asks for approval")
  approve.click()
  await drain()
  assert.deepEqual(tokens, [{ id: "edit-1" }], "the undo targets the token of the applied batch")
  const rows = byClass(card, "chat-review-item")
  assert.equal(rows[0].dataset.status, "pending", "the undone rows reopen for review")
})

test("after the newest AI batch is undone, the agent's undo reaches the batch applied before it", async () => {
  const page = reviewPage()
  const tokens = []
  const harness = await createHarness({ pages: [page], undoAction: (token) => { tokens.push(token.id); return true } })
  const applyTurn = async (text) => {
    let calls = 0
    harness.setFetch(() => (calls++ === 0 ? geminiCall("update_box", { boxId: "b1", text }) : geminiText("Đã đề xuất.")))
    harness.submit(`Đổi thành ${text}`)
    await drain()
    byButtonLabel(harness.reviewCard(), "Áp dụng mục đã chọn")[0].click()
  }
  const agentUndo = async () => {
    let calls = 0
    harness.setFetch(() => (calls++ === 0 ? geminiCall("undo_last_ai_apply", {}) : geminiText("Xong.")))
    harness.submit("Hoàn tác")
    await drain()
    byButtonLabel(harness.byId("chat-messages"), "Chấp nhận").at(-1).click()
    await drain()
  }
  await applyTurn("Một")
  await applyTurn("Hai")
  await agentUndo()
  await agentUndo()
  assert.deepEqual(tokens, ["edit-2", "edit-1"], "each undo targets the next older applied batch")
})

test("rejecting a change keeps the project untouched and remembers the refusal", async () => {
  const page = reviewPage()
  const harness = await createHarness({ pages: [page] })
  let turnCalls = 0
  const propose = () => {
    turnCalls = 0
    harness.setFetch(() => (
      turnCalls++ === 0 ? geminiCall("update_box", { boxId: "b1", text: "Mới" }) : geminiText("Đã đề xuất.")
    ))
  }

  propose()
  harness.submit("Đổi lời thoại khung 1")
  await drain()
  const card = harness.reviewCard()
  byButtonLabel(card, "Từ chối tất cả")[0].click()

  assert.equal(page.boxes[0].text, "Cũ", "a rejected change keeps the live state")
  assert.equal(harness.checkpoints.length, 0, "a rejection records no history action")
  assert.match(harness.status(), /từ chối 1 thay đổi/i)
  assert.equal(harness.reviewRows()[0].dataset.status, "rejected")

  // The same proposal in a later turn is flagged instead of being raced through.
  propose()
  harness.submit("Đổi lời thoại khung 1 lần nữa")
  await drain()
  const second = harness.reviewCard()
  const row = byClass(second, "chat-review-item")[0]
  assert.equal(findAll(second, (node) => node.className === "chat-review-note").length, 1)
  assert.match(reviewNoteText(row), /trước đây/)
  assert.equal(findAll(second, (node) => node.className === "chat-review-check")[0].checked, false)
  assert.equal(page.boxes[0].text, "Cũ")

  byButtonLabel(second, "Áp dụng mục đã chọn")[0].click()
  assert.equal(page.boxes[0].text, "Cũ", "unchecked rows are still not applied")
})

test("a trusted turn applies without a click but still records every change", async () => {
  const page = reviewPage()
  const harness = await createHarness({ pages: [page] })
  harness.byId("chat-review-changes").checked = false
  harness.setFetch((index) => (
    index === 0 ? geminiCall("update_box", { boxId: "b1", text: "Mới" }) : geminiText("Đã sửa.")
  ))

  harness.submit("Đổi lời thoại khung 1")
  await drain()

  assert.equal(page.boxes[0].text, "Mới", "trusted mode applies directly")
  assert.equal(harness.checkpoints.length, 1, "still one named history action")
  assert.match(harness.checkpoints[0].meta.label, /Chấp nhận 1 thay đổi/)
  const card = harness.reviewCard()
  assert.ok(card, "the change list is recorded even when auto-applied")
  assert.equal(harness.reviewRows()[0].dataset.status, "applied")
  assert.match(byClass(card, "chat-badge")[0].textContent, /Đã áp dụng 1/)
})

test("a turn that changes nothing explains why in Vietnamese", async () => {
  const harness = await createHarness()
  harness.setFetch(() => geminiText("Khung này không tràn chữ."))
  harness.submit("Khung này có tràn chữ không?")
  await drain()

  const note = byClass(harness.byId("chat-messages"), "chat-msg system").at(-1)
  assert.match(note.textContent, /Lượt này không có thay đổi nào được áp dụng/)
  assert.match(note.textContent, /không gọi công cụ ghi nào/)

  harness.setMode("plan")
  harness.submit("/plan Lập kế hoạch rà soát")
  await drain()
  const planNote = byClass(harness.byId("chat-messages"), "chat-msg system").at(-1)
  assert.ok(planNote, "a plan-mode turn still reports its own reason")
})

test("an Escape that belongs to a dialog leaves the panel open (#review)", async () => {
  const harness = await createHarness()
  const panel = harness.panel
  panel.hidden = false
  // A modal owns Escape while it is open: closing the panel behind it would drop the dialog's host.
  const dialog = fakeElement("dialog")
  harness.document.querySelector = (selector) => (selector === "dialog[open]" ? dialog : null)
  harness.document.dispatch("keydown", { key: "Escape" })
  assert.equal(panel.hidden, false)

  harness.document.querySelector = () => null
  harness.document.dispatch("keydown", { key: "Escape" })
  assert.equal(panel.hidden, true, "with no dialog open Escape closes the panel again")
})

test("a project switch during a turn keeps the transcript in the project the turn started in (#review)", async () => {
  const { loadProjectChatSession } = await import("../src/chat-storage.js")
  const harness = await createHarness()
  const stream = streamingResponse()
  harness.setFetch(() => stream.response())
  harness.submit("Đọc trang 1")
  await drain()

  // The user opens another project while the answer is still streaming.
  harness.state.projectId = "project-2"
  harness.chat.syncProjectSession()
  // The rows above still belong to the first project: the panel says so instead of letting the new
  // project's header sit over a conversation that belongs to the other one.
  const notice = byClass(harness.byId("chat-messages"), "chat-msg system").at(-1)
  // The notice is written as text nodes, so the collector reads them, not textContent.
  assert.match(textOf(notice), /thuộc dự án vừa rời/)
  stream.send("Đã đọc trang 1.")
  stream.close()
  await drain()

  const started = loadProjectChatSession("project-1").history
  assert.ok(started.length >= 2, "the turn lands in the project it started in")
  assert.equal(started.at(-1).text, "Đã đọc trang 1.")
  assert.deepEqual(loadProjectChatSession("project-2").history, [], "nothing leaks into the project the user opened")
})

test("a replay record of a turn stays in the project the turn started in (#review)", async () => {
  const saved = []
  const harness = await createHarness({
    replay: {
      save: (record, projectId) => { saved.push({ record, projectId }); return true },
      refresh() {},
    },
  })
  const stream = streamingResponse()
  harness.setFetch(() => stream.response())
  harness.submit("Đọc trang 1")
  await drain()
  harness.state.projectId = "project-2"
  harness.chat.syncProjectSession()
  stream.send("Đã đọc trang 1.")
  stream.close()
  await drain()

  assert.ok(saved.length >= 1, "the finished turn was recorded for replay")
  assert.ok(saved.every((entry) => entry.projectId === "project-1"), "the record follows the turn, not the open project")
})

test("a project opened mid-turn gets its own chat back when the turn ends (#review)", async () => {
  const { loadProjectChatSession, saveProjectChatSession } = await import("../src/chat-storage.js")
  const harness = await createHarness()
  // A project that already has a chat of its own, loaded the way the editor loads one.
  saveProjectChatSession("project-1", { history: [{ role: "user", text: "Câu cũ của dự án 1" }], todos: [] })
  harness.chat.syncProjectSession()
  assert.match(textOf(harness.byId("chat-messages")), /Câu cũ của dự án 1/)

  const stream = streamingResponse()
  harness.setFetch(() => stream.response())
  harness.submit("Đọc trang 1")
  await drain()

  // The editor opens project 2 while the answer is still streaming, exactly like main.js does.
  harness.state.projectId = "project-2"
  harness.chat.syncProjectSession()
  stream.send("Đã đọc trang 1.")
  stream.close()
  await drain()

  // Project 1 keeps the whole exchange, and the panel stops showing it under project 2.
  assert.equal(loadProjectChatSession("project-1").history.at(-1).text, "Đã đọc trang 1.")
  assert.doesNotMatch(textOf(harness.byId("chat-messages")), /Đọc trang 1/)

  // The next prompt in project 2 starts from that project's own chat, not from project 1's.
  harness.setFetch(() => geminiText("Trả lời của dự án 2"))
  harness.submit("Câu hỏi mới")
  await drain()
  assert.deepEqual(
    loadProjectChatSession("project-2").history.map((message) => message.text),
    ["Câu hỏi mới", "Trả lời của dự án 2"],
  )
})

function twoBoxPage() {
  const page = reviewPage()
  page.boxes.push({ id: "b2", text: "Khác", x: 0.5, y: 0.5, w: 0.2, h: 0.1, size: 24, font: "Arial", color: "#000000", align: "center" })
  return page
}

const byAriaLabel = (root, label) => findAll(root, (node) => node["aria-label"] === label)

test("an @ mention becomes a chip and an Edit turn is held to the selection", async () => {
  const page = twoBoxPage()
  const harness = await createHarness({ pages: [page] })
  harness.state.selectedBoxIds = new Set(["b1"])
  harness.state.boxId = "b1"
  harness.setMode("edit")
  const input = harness.byId("chat-input")
  const menu = harness.byId("chat-mention-menu")

  input.value = "Sửa lỗi @Sel"
  input.dispatch("input")
  assert.equal(menu.hidden, false, "typing @ opens the mention menu")
  assert.deepEqual(menu.children.map((option) => option.dataset.kind), ["Selection"])
  assert.equal(input["aria-activedescendant"], "chat-mention-opt-Selection")
  input.dispatch("keydown", { key: "Enter", preventDefault() {} })
  assert.equal(menu.hidden, true)
  assert.equal(input.value, "Sửa lỗi ", "the typed token is replaced by the chip")
  const chips = findAll(harness.byId("chat-attachments"), (node) => node.className === "agent-chip")
  assert.equal(chips.length, 1)
  assert.equal(findAll(harness.byId("chat-attachments"), (node) => node.className === "agent-scope")[0].textContent, "1 khung · Trang 1")

  harness.setFetch((index) => {
    if (index === 0) return geminiCall("update_box", { boxId: "b2", text: "Ngoài phạm vi" })
    if (index === 1) return geminiCall("update_box", { boxId: "b1", text: "Mới" })
    return geminiText("Đã đề xuất.")
  })
  harness.submit()
  await drain()

  const body = String(harness.fetchCalls[0].init.body)
  assert.match(body, /mentions: @Selection @CurrentPage/)
  assert.match(body, /edit_scope: only modify boxes b1/)
  const rows = harness.reviewRows()
  assert.equal(rows.length, 1, "only the in-scope change is staged")
  assert.match(reviewLabelText(rows[0]), /Nội dung: Cũ → Mới/)
  assert.equal(page.boxes[1].text, "Khác")

  const steps = byClass(harness.byId("chat-messages"), "agent-step")
  assert.deepEqual(steps.map((step) => step.dataset.state), ["error", "ok"], "the timeline shows both real calls")
  const labels = findAll(harness.byId("chat-messages"), (node) => node.className === "agent-step-label").map((node) => node.textContent)
  assert.deepEqual(labels, ["Sửa khung", "Sửa khung"])
  const userBubble = byClass(harness.byId("chat-messages"), "chat-msg user").at(-1)
  assert.doesNotMatch(textOf(userBubble), /nixio-context/, "the context block is never shown as typed text")
  assert.equal(harness.byId("chat-attachments").children.some((node) => node.className === "agent-chip"), false, "explicit chips clear after sending")
})

test("Edit mode refuses to run without a target and keeps the draft", async () => {
  const harness = await createHarness()
  harness.setMode("edit")
  harness.submit("Sửa giúp mình")
  assert.equal(harness.fetchCalls.length, 0)
  assert.match(harness.status(), /cần một phạm vi/)
  assert.equal(harness.byId("chat-input").value, "Sửa giúp mình")
})

test("the review card asks before deleting, applies per row, reveals on canvas and undoes", async () => {
  const page = twoBoxPage()
  const harness = await createHarness({ pages: [page] })
  harness.byId("chat-confirm-bulk").checked = false
  harness.setFetch((index) => {
    if (index === 0) return geminiCall("update_box", { boxId: "b1", text: "Cũ rồi mới" })
    if (index === 1) return geminiCall("delete_box", { boxId: "b2" })
    return geminiText("Đã đề xuất.")
  })
  harness.submit("Dọn trang")
  await drain()

  const card = harness.reviewCard()
  assert.match(findAll(card, (node) => node.className === "agent-review-scope")[0].textContent, /2 thay đổi · 1 trang · 2 khung/)
  const diff = findAll(card, (node) => node.className === "agent-diff")[0]
  assert.deepEqual(diff.children.filter((node) => node.tagName === "INS").map((node) => node.textContent), [" rồi mới"])

  byButtonLabel(card, "Chấp nhận tất cả")[0].click()
  const confirm = findAll(card, (node) => node.className === "agent-review-confirm")[0]
  assert.equal(confirm.hidden, false, "a deletion needs a second click")
  assert.match(findAll(confirm, (node) => node.className === "agent-review-confirm-text")[0].textContent, /xóa 1 khung/)
  assert.equal(page.boxes.length, 2, "nothing is applied before confirming")
  byButtonLabel(card, "Hủy")[0].click()
  assert.equal(confirm.hidden, true)

  const rows = harness.reviewRows()
  byAriaLabel(rows[0], "Xem trên canvas")[0].click()
  assert.equal(harness.state.boxId, "b1", "show on canvas selects the box")
  assert.deepEqual([...harness.state.selectedBoxIds], ["b1"])

  byAriaLabel(rows[0], "Chấp nhận thay đổi này")[0].click()
  assert.equal(page.boxes[0].text, "Cũ rồi mới")
  assert.equal(rows[0].dataset.status, "applied")
  assert.equal(rows[1].dataset.status, "pending", "a per-row accept leaves the rest open")
  assert.equal(harness.checkpoints.length, 1)

  const undo = byButtonLabel(card, "Hoàn tác")[0]
  assert.equal(undo.hidden, false)
  undo.click()
  assert.deepEqual(harness.restores, ["undo"])
  assert.equal(rows[0].dataset.status, "pending", "an undone change can be reviewed again")
  assert.equal(undo.hidden, true)

  byAriaLabel(rows[1], "Từ chối thay đổi này")[0].click()
  assert.equal(rows[1].dataset.status, "rejected")
  assert.equal(page.boxes.length, 2)
  assert.equal(byButtonLabel(card, "Thử lại")[0].hidden, false, "the turn can be retried from the card")
})

test("a trusted turn still waits when the batch deletes boxes", async () => {
  const page = twoBoxPage()
  const harness = await createHarness({ pages: [page] })
  harness.byId("chat-confirm-bulk").checked = false
  harness.byId("chat-review-changes").checked = false
  harness.setFetch((index) => (index === 0 ? geminiCall("delete_box", { boxId: "b2" }) : geminiText("Đã xóa.")))
  harness.submit("Xóa khung 2")
  await drain()
  assert.equal(page.boxes.length, 2, "trusted mode skips the click, not the confirmation")
  assert.equal(harness.reviewRows()[0].dataset.status, "pending")
})

test("the lettering command keeps queue transfers in review even with automatic apply enabled", async () => {
  const page = reviewPage()
  page.unplaced = [{ id: "queued", text: "Xin chào", box: null }]
  const harness = await createHarness({ pages: [page] })
  const createElement = harness.document.createElement
  harness.document.createElement = tag => tag === "canvas"
    ? { getContext: () => ({ measureText: text => ({ width: text.length * 10 }) }) }
    : createElement(tag)
  harness.byId("chat-review-changes").checked = false
  harness.setFetch(index => index === 0
    ? geminiCall("place_unplaced_dialogue", { placements: [{ lineId: "queued", x: .5, y: .5, w: .3, h: .2 }] })
    : geminiText("Đã đề xuất dàn chữ."))

  harness.submit("/letter")
  await drain()

  assert.equal(page.boxes.length, 1)
  assert.equal(page.unplaced.length, 1)
  assert.equal(harness.checkpoints.length, 0)
  assert.match(reviewLabelText(harness.reviewRows()[0]), /Đặt câu từ hàng chờ.*Xin chào/)
  byButtonLabel(harness.reviewCard(), "Chấp nhận tất cả")[0].click()
  assert.equal(page.boxes[1].text, "Xin chào")
  assert.deepEqual(page.unplaced, [])
  assert.equal(harness.checkpoints.length, 1)
})

test("a new conversation is archived and can be reopened from the history menu", async () => {
  const harness = await createHarness()
  harness.setFetch(() => geminiText("Trả lời đầu tiên"))
  harness.submit("Câu hỏi đầu tiên")
  await drain()
  harness.byId("chat-clear").onclick()
  assert.equal(harness.messages().length, 0)

  harness.byId("chat-history").onclick()
  const menu = harness.byId("chat-history-menu")
  assert.equal(menu.hidden, false)
  assert.equal(harness.byId("chat-history")["aria-expanded"], "true")
  const items = menu.children.filter((node) => node.className === "agent-history-item")
  assert.equal(items.length, 1)
  assert.equal(findAll(items[0], (node) => node.className === "agent-history-title")[0].textContent, "Câu hỏi đầu tiên")
  items[0].onclick()
  assert.equal(menu.hidden, true)
  assert.match(textOf(harness.byId("chat-messages")), /Trả lời đầu tiên/)
  assert.match(harness.status(), /Đã mở lại hội thoại/)
})

test("suggestions fill the composer instead of sending", async () => {
  const harness = await createHarness()
  harness.chips[1].onclick()
  assert.equal(harness.byId("chat-input").value, "/autofit")
  assert.equal(harness.fetchCalls.length, 0)
})

test("the implicit page chip can be dismissed and Escape closes the mention menu first", async () => {
  const harness = await createHarness({ pages: [reviewPage()] })
  harness.chat.open()
  const attachments = harness.byId("chat-attachments")
  const implicit = attachments.children.find((node) => node.className === "agent-chip implicit")
  assert.ok(implicit, "the current page is attached implicitly")
  findAll(implicit, (node) => node.className === "agent-chip-remove")[0].onclick()
  assert.equal(attachments.children.length, 0)

  const input = harness.byId("chat-input")
  input.value = "@"
  input.dispatch("input")
  const menu = harness.byId("chat-mention-menu")
  assert.equal(menu.hidden, false)
  let prevented = false
  input.dispatch("keydown", { key: "Escape", preventDefault() { prevented = true } })
  assert.equal(prevented, true, "the panel's own Escape handler sees a handled event")
  assert.equal(menu.hidden, true)
})


test("accepting stale AI proposals preserves manual edits and reports a conflict", async () => {
  const page = reviewPage()
  const harness = await createHarness({ pages: [page] })
  harness.setFetch((index) => index === 0 ? geminiCall("update_box", { boxId: "b1", text: "AI" }) : geminiText("Đề xuất"))
  harness.submit("Sửa câu")
  await drain()
  page.boxes[0].text = "Manual"
  byAriaLabel(harness.reviewRows()[0], "Chấp nhận thay đổi này")[0].click()
  assert.equal(page.boxes[0].text, "Manual")
  assert.equal(harness.checkpoints.length, 0)
  assert.match(harness.status(), /dữ liệu đã đổi/)
  assert.equal(byClass(harness.reviewRows()[0], "chat-review-conflict")[0].hidden, false)
  assert.equal(harness.reviewRows()[0].dataset.status, "pending")
})

test("review buttons refuse busy projects and safe undo failure keeps applied rows unchanged", async () => {
  const tokens = []
  const page = reviewPage()
  const harness = await createHarness({ pages: [page], undoAction: (token) => { tokens.push(token); return false } })
  harness.setFetch((index) => index === 0 ? geminiCall("update_box", { boxId: "b1", text: "AI" }) : geminiText("Đề xuất"))
  harness.submit("Sửa câu")
  await drain()
  const accept = byAriaLabel(harness.reviewRows()[0], "Chấp nhận thay đổi này")[0]
  harness.setBusy(true)
  accept.click()
  assert.equal(page.boxes[0].text, "Cũ")
  harness.setBusy(false)
  accept.click()
  const undo = byButtonLabel(harness.reviewCard(), "Hoàn tác")[0]
  undo.click()
  assert.equal(tokens[0].id, "edit-1")
  assert.equal(harness.reviewRows()[0].dataset.status, "applied")
  assert.equal(undo.hidden, false)
  harness.notifications.at(-1).actions[0].onClick()
  assert.deepEqual(tokens[1], tokens[0], "notification addresses the same exact action")
})

test("review preview uses selected proposals without applying them to the canvas state", async () => {
  const previews = []
  const page = reviewPage()
  const harness = await createHarness({ pages: [page], previewReview: (preview) => previews.push(preview) })
  harness.setFetch((index) => index === 0 ? geminiCall("update_box", { boxId: "b1", text: "AI" }) : geminiText("Đề xuất"))
  harness.submit("Sửa câu")
  await drain()
  byButtonLabel(harness.reviewCard(), "Xem trước chỉnh sửa")[0].click()
  assert.equal(previews[0].proposedPage.boxes[0].text, "AI")
  assert.equal(page.boxes[0].text, "Cũ")
  assert.equal(harness.checkpoints.length, 0)
  assert.equal(harness.reviewRows()[0].dataset.status, "pending")
})

test("the Agent strip follows real frame and layer selection, without changing an earlier turn's context", async () => {
  const page = reviewPage()
  page.layers = [{ id: "patch", kind: "retouch", name: "背景修正" }]
  const t = (key, params) => translate("ja", key, params)
  const harness = await createHarness({ pages: [page], t })
  const [context] = byClass(harness.panel, "agent-context-target")
  assert.equal(context.getAttribute("aria-label"), t("agent.target.label"))
  harness.state.boxId = "b1"
  harness.state.selectedBoxIds.add("b1")
  harness.state.layerId = "patch"
  harness.chat.refreshContext()
  assert.deepEqual(context.children.map((part) => part.textContent), [
    t("agent.review.pageGroup", { index: 1, name: page.name }),
    t("agent.target.frame", { index: 1, text: "Cũ" }),
    t("agent.target.layer", { name: "背景修正" }),
  ])
  harness.submit("Check this frame")
  await drain()
  const [turnTarget] = byClass(harness.byId("chat-messages"), "agent-turn-target")
  harness.state.boxId = null
  harness.state.selectedBoxIds.clear()
  harness.state.layerId = "no-longer-exists"
  harness.chat.refreshContext()
  assert.equal(context.children.length, 1)
  assert.equal(turnTarget.children[1].textContent, t("agent.target.frame", { index: 1, text: "Cũ" }))
})

test("queued placements preview independently, apply atomically and undo without deciding other rows", async () => {
  const page = reviewPage()
  page.unplaced = [{ id: "first", text: "Xin chào" }, { id: "second", text: "Tạm biệt" }]
  const before = structuredClone(page)
  const previews = []
  let commits = 0
  const harness = await createHarness({
    pages: [page],
    previewReview: (preview) => previews.push(preview),
    commitLiveForm: () => { commits++ },
    undoAction: (token) => {
      assert.equal(token.id, "edit-1")
      Object.assign(page, structuredClone(before))
      return true
    },
  })
  const createElement = harness.document.createElement
  harness.document.createElement = tag => tag === "canvas"
    ? { getContext: () => ({ measureText: text => ({ width: text.length * 10 }) }) }
    : createElement(tag)
  harness.setFetch(index => index === 0
    ? geminiCall("place_unplaced_dialogue", {
      pageIndex: 1,
      placements: [
        { lineId: "first", x: .1, y: .4, w: .3, h: .15 },
        { lineId: "second", x: .55, y: .6, w: .3, h: .15 },
      ],
    })
    : geminiText("Đã đề xuất dàn chữ."))

  harness.submit("/letter")
  await drain()
  const rows = harness.reviewRows()
  assert.equal(rows.length, 2, "frame creation and dequeue are one row per line")
  assert.equal(byClass(rows[0], "agent-review-target")[0].textContent, "Chưa đặt → Khung mới")
  assert.match(reviewLabelText(rows[0]), /Xin chào/)
  assert.equal(byClass(rows[0], "agent-diff").length, 0, "the placement label already shows the line")
  assert.match(byClass(rows[0], "chat-review-check")[0].getAttribute("aria-label"), /01\.png.*Chưa đặt → Khung mới.*Xin chào/)
  const [details] = byClass(harness.byId("chat-messages"), "agent-tool-details")
  assert.equal(details.hidden, false)
  assert.equal(details.open, false)

  const commitsBeforePreview = commits
  byAriaLabel(rows[0], "Xem trước mục này")[0].click()
  const [preview] = previews
  assert.match(preview.target, /01\.png.*Chưa đặt → Khung mới/)
  assert.notEqual(preview.page, page, "the current renderer surface is also detached")
  assert.equal(preview.page.image, page.image, "decoding and image assets remain shared")
  assert.deepEqual(preview.page.unplaced, before.unplaced)
  assert.deepEqual(preview.proposedPage.boxes.map((box) => box.text), ["Cũ", "Xin chào"])
  assert.deepEqual(preview.proposedPage.unplaced.map((line) => line.id), ["second"])
  assert.deepEqual(page, before)
  assert.equal(commits, commitsBeforePreview, "preview does not finalize the live text checkpoint")
  assert.equal(harness.checkpoints.length, 0)

  byAriaLabel(rows[0], "Chấp nhận thay đổi này")[0].click()
  assert.deepEqual(page.boxes.map((box) => box.text), ["Cũ", "Xin chào"])
  assert.deepEqual(page.unplaced.map((line) => line.id), ["second"])
  assert.deepEqual(rows.map((row) => row.dataset.status), ["applied", "pending"])
  assert.equal(harness.checkpoints.length, 1)
  byButtonLabel(harness.reviewCard(), "Hoàn tác")[0].click()
  assert.deepEqual(page, before)
  assert.deepEqual(rows.map((row) => row.dataset.status), ["pending", "pending"])
  byAriaLabel(rows[1], "Từ chối thay đổi này")[0].click()
  assert.deepEqual(page, before)
  assert.deepEqual(rows.map((row) => row.dataset.status), ["pending", "rejected"])
})

test("explicit project memory survives a new conversation and is not sent from another project", async () => {
  const harness = await createHarness()
  harness.submit("/remember Call the captain Lan")
  assert.equal(harness.fetchCalls.length, 0)
  harness.submit("/clear")
  harness.submit("/memory")
  assert.match(textOf(harness.byId("chat-messages")), /Call the captain Lan/)
  harness.submit("What is the captain called?")
  await drain()
  assert.match(harness.fetchCalls.at(-1).init.body, /Call the captain Lan/)
  harness.state.projectId = "project-2"
  harness.chat.syncProjectSession()
  harness.submit("Who is the captain in this series?")
  await drain()
  assert.doesNotMatch(harness.fetchCalls.at(-1).init.body, /Call the captain Lan/)
})

test("canvas drag remains pending for review when the user enables automatic edits", async () => {
  const page = reviewPage()
  const harness = await createHarness({ pages: [page] })
  harness.byId("chat-review-changes").checked = false
  harness.setFetch((index) => index === 0
    ? geminiCall("canvas_drag_box", { boxId: "b1", fromX: .2, fromY: .15, toX: .4, toY: .15 })
    : geminiText("Đã đề xuất kéo khung."))
  harness.submit("Kéo khung thoại sang phải")
  await drain()
  assert.equal(page.boxes[0].x, .1)
  assert.equal(harness.reviewRows()[0].dataset.status, "pending")
  byButtonLabel(harness.reviewCard(), "Áp dụng mục đã chọn")[0].click()
  assert.equal(page.boxes[0].x, .3)
})

test("a custom picker selection drives a real edit tool and stays fixed while the next model is selected", async () => {
  const { catalogueChoices } = await import("../src/model-catalogue.js")
  const { loadProjectChatSession } = await import("../src/chat-storage.js")
  const page = reviewPage()
  const config = { providers: ["first", "second"].map(id => ({
    id, label: id, type: "openai", baseUrl: "https://" + id + ".example/v1",
    models: [{ id: "shared", name: "Lettering", apiId: "vendor/model", variants: ["high"], streaming: false }],
  })) }
  const harness = await createHarness({
    pages: [page],
    readModelChoices: () => catalogueChoices(config, () => null),
    readWebKey: (_, endpoint) => endpoint === config.providers[0].baseUrl ? "first-session-key" : "",
  })
  const { byId } = harness
  function choose(name) {
    harness.submit("/models")
    const search = byId("chat-model-search")
    assert.equal(harness.document.activeElement, search)
    search.value = name
    search.oninput()
    const options = findAll(byId("chat-model-list"), item => item.role === "option")
    assert.equal(options.length, 1)
    options[0].click()
  }
  choose("first")
  const effort = byId("chat-effort")
  assert.deepEqual(effort.children.map(el => el.value), ["", "high"])
  effort.value = "high"
  effort.onchange()
  const start = Promise.withResolvers()
  const resume = Promise.withResolvers()
  harness.setFetch(async index => {
    if (index === 0) {
      start.resolve()
      await resume.promise
    }
    const message = index ? { role: "assistant", content: "Đã đề xuất." } : {
      role: "assistant", content: null, tool_calls: [{
        id: "call-1", type: "function",
        function: { name: "update_box", arguments: JSON.stringify({ boxId: "b1", text: "Mới" }) },
      }],
    }
    return { ok: true, status: 200, headers: { get: () => "application/json" },
      json: async () => ({ model: "upstream/actual", choices: [{ message }] }) }
  })
  harness.submit("Đổi lời thoại")
  await start.promise
  byId("chat-model").click()
  byId("chat-model-search").value = "second"
  byId("chat-model-search").oninput()
  findAll(byId("chat-model-list"), item => item.role === "option")[0].click()
  assert.equal(effort.value, "")
  resume.resolve()
  await drain()
  assert.equal(harness.fetchCalls.length, 2)
  for (const { url, init } of harness.fetchCalls) {
    assert.equal(url, "https://first.example/v1/chat/completions")
    const payload = JSON.parse(init.body)
    assert.equal(payload.model, "vendor/model")
    assert.equal(payload.reasoning_effort, "high")
    assert.ok(payload.tools.some(tool => tool.function.name === "update_box"))
    assert.equal(new Headers(init.headers).get("authorization"), "Bearer first-session-key")
  }
  assert.ok(byClass(byId("chat-messages"), "agent-turn-target").some(row => row.textContent.includes("upstream/actual")))
  assert.equal(page.boxes[0].text, "Cũ")
  assert.match(reviewLabelText(harness.reviewRows()[0]), /Cũ → Mới/)
  assert.equal(loadProjectChatSession("project-1").selection.providerId, "second")
  choose("first")
  assert.equal(effort.value, "high")
  harness.chat.syncProjectSession()
  assert.equal(effort.value, "high")
  config.providers.shift()
  harness.chat.refreshModelBadge()
  harness.submit("Không được gửi")
  assert.match(byId("chat-status").textContent, /\/models/)
  assert.equal(harness.fetchCalls.length, 2)
})

test("running a plan from Edit keeps the selected box and never switches to Agent", async () => {
  const page = twoBoxPage()
  const h = await createHarness({ pages: [page] })
  h.setFetch(index => {
    if (index === 0) return geminiPlan(planMarkdown)
    if (index === 2) return geminiCall("update_box", { boxId: "b2", text: "Outside" })
    if (index === 3) return geminiCall("update_box", { boxId: "b1", text: "Inside" })
    return geminiText("OK")
  })
  h.submit("/plan Kiểm tra")
  await drain()
  h.state.selectedBoxIds.add("b1")
  h.setMode("edit")
  const { execBtn } = planCardControls(h)
  assert.match(execBtn.textContent, /Sửa · 1 khung · Trang 1/)
  execBtn.click()
  await drain()
  assert.equal(h.mode(), "edit")
  assert.match(h.fetchCalls[2].init.body, /edit_scope: only modify boxes b1/)
  assert.equal(h.reviewRows().length, 1)
  assert.match(reviewLabelText(h.reviewRows()[0]), /Inside/)
})

test("retry uses the original Edit scope after a selection change, and refuses a missing target", async () => {
  const page = twoBoxPage()
  const h = await createHarness({ pages: [page] })
  h.state.selectedBoxIds.add("b1")
  h.setMode("edit")
  h.setFetch(index => index === 0 ? geminiStatus(400) : geminiText("OK"))
  h.submit("Sửa khung này")
  await drain()
  const retry = byButtonLabel(h.byId("chat-messages"), "Thử lại")[0]
  h.state.selectedBoxIds = new Set(["b2"])
  retry.click()
  await drain()
  assert.match(h.fetchCalls[1].init.body, /edit_scope: only modify boxes b1/)
  page.boxes.shift()
  retry.click()
  assert.equal(h.fetchCalls.length, 2)
  assert.match(h.status(), /Chọn lại phạm vi/)
  h.state.projectId = "other"
  retry.click()
  assert.equal(h.fetchCalls.length, 2)
})

test("switching to Agent mid-request cannot turn a read-only Ask call into an edit", async () => {
  const page = reviewPage()
  const h = await createHarness({ pages: [page] })
  const wait = Promise.withResolvers()
  h.setMode("ask")
  h.setFetch(index => index === 0 ? wait.promise : geminiText("Done"))
  h.submit("Kiểm tra")
  h.setMode("agent")
  wait.resolve(geminiCall("update_box", { boxId: "b1", text: "Forbidden" }))
  await drain()
  assert.equal(h.mode(), "agent")
  assert.equal(h.reviewRows().length, 0)
  assert.equal(page.boxes[0].text, "Cũ")
  assert.doesNotMatch(h.fetchCalls[0].init.body, /"name":"update_box"/)
})

test("Edit cannot undo an AI batch affecting a different box, even through a forged call", async () => {
  const page = twoBoxPage()
  const h = await createHarness({ pages: [page] })
  h.setFetch(index => index === 0 ? geminiCall("update_box", { boxId: "b2", text: "Mới" })
    : index === 2 ? geminiCall("undo_last_ai_apply", {}) : geminiText("OK"))
  h.submit("Sửa khung 2")
  await drain()
  byButtonLabel(h.reviewCard(), "Áp dụng mục đã chọn")[0].click()
  h.state.selectedBoxIds.add("b1")
  h.setMode("edit")
  h.submit("Hoàn tác")
  await drain()
  const defs = JSON.parse(h.fetchCalls[2].init.body).tools.flatMap(group => group.functionDeclarations)
  assert.ok(!defs.some(def => def.name === "undo_last_ai_apply"))
  assert.equal(page.boxes[1].text, "Mới")
  assert.deepEqual(h.restores, [])
  assert.equal(byClass(h.byId("chat-messages"), "chat-approval-card").length, 0)
})

test("IME confirmation does not pick a mention, close the panel or submit a turn", async () => {
  const h = await createHarness({ pages: [reviewPage()] })
  h.chat.open()
  const input = h.byId("chat-input")
  input.value = "日本語 @Cur"
  input.dispatch("input")
  for (const event of [{ key: "Enter", isComposing: true }, { key: "Enter", keyCode: 229 }]) {
    input.dispatch("keydown", event)
  }
  assert.equal(input.value, "日本語 @Cur")
  assert.equal(input.submitted, undefined)
  assert.equal(h.fetchCalls.length, 0)
  assert.equal(h.panel.hidden, false)
})

test("the plan shortcut cannot bypass Ask or permanently elevate Edit", async () => {
  for (const mode of ["ask", "edit"]) {
    const h = await createHarness({ pages: [reviewPage()] })
    h.setMode(mode)
    h.setFetch(i => i === 0 ? geminiPlan(planMarkdown) : geminiText("OK"))
    h.submit("/plan Rà lỗi")
    await drain()
    assert.equal(h.mode(), mode)
    const { execBtn } = planCardControls(h)
    execBtn.click()
    await drain()
    assert.equal(h.fetchCalls.length, mode === "ask" ? 2 : 3)
    assert.equal(h.mode(), mode)
    h.submit("/plan")
    h.submit("/plan off")
    assert.equal(h.mode(), mode)
  }
})

test("review menu actions reject a project switch and cannot overwrite a conflicting edit", async () => {
  const page = reviewPage()
  const h = await createHarness({ pages: [page] })
  h.setFetch(i => i ? geminiText("OK") : geminiCall("update_box", { boxId: "b1", text: "New" }))
  h.submit("Edit")
  await drain()
  const card = h.reviewCard()
  const menu = byClass(card, "agent-review-menu").at(-1)
  const accept = byButtonLabel(menu, "Chấp nhận tất cả")[0]
  const retry = byButtonLabel(menu, "Thử lại")[0]
  h.state.projectId = "elsewhere"
  accept.click()
  retry.click()
  assert.equal(h.fetchCalls.length, 2)
  assert.equal(h.reviewRows()[0].dataset.status, "pending")
  assert.equal(page.boxes[0].text, "Cũ")
  h.state.projectId = "project-1"
  page.boxes[0].text = "User edit"
  accept.click()
  assert.equal(page.boxes[0].text, "User edit")
  assert.equal(byClass(card, "chat-review-conflict")[0].hidden, false)
  assert.equal(h.checkpoints.length, 0)
})
