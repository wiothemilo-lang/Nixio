import assert from "node:assert/strict"
import test from "node:test"
import { loadProjectChatSession } from "../src/chat-storage.js"
import { runAgentTurn } from "../src/agent-harness.js"
import { createAgentTools } from "../src/agent-tools.js"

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
    setAttribute(name, value) { element[name] = String(value) },
    getAttribute(name) { return element[name] },
    removeAttribute(name) { delete element[name] },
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
const byClassToken = (root, token) =>
  findAll(root, (node) => String(node.className || "").split(/\s+/).includes(token))
const byButtonLabel = (root, label) =>
  findAll(root, (node) => node.tagName === "BUTTON" && String(node.textContent || "").trim() === label)

function textOf(node) {
  if (!node) return ""
  if (node.nodeType === 3) return String(node.textContent || "")
  return String(node.textContent || "") + (node.children || []).map(textOf).join("")
}

function installBrowserGlobals(t) {
  const store = new Map()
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
    addEventListener() {},
    removeEventListener() {},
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
const geminiCall = (name, args) => geminiJson([{ functionCall: { name, args } }])
const geminiStatus = (status, headers = {}) =>
  Promise.resolve({ ok: false, status, headers: { get: (name) => headers[String(name).toLowerCase()] ?? null } })

// A Gemini SSE body the test drives frame by frame. By default the transport ignores abort on the
// body (a non-physically-cancellable source); with cancelOnSignal: true it errors the reader on
// abort the way browser fetch does.
function sseStream({ signal, cancelOnSignal = false } = {}) {
  const encoder = new TextEncoder()
  let inner = null
  const body = new ReadableStream({ start(controller) { inner = controller } })
  if (cancelOnSignal && signal) {
    const onAbort = () => inner.error(Object.assign(new Error("Aborted"), { name: "AbortError" }))
    if (signal.aborted) onAbort()
    else signal.addEventListener("abort", onAbort, { once: true })
  }
  const sendParts = (parts) => {
    inner.enqueue(encoder.encode("data: " + JSON.stringify({ candidates: [{ content: { role: "model", parts } }] }) + "\n\n"))
  }
  return {
    body,
    sendText: (text) => sendParts([{ text }]),
    close: () => inner.close(),
    response: Promise.resolve({
      ok: true,
      status: 200,
      headers: { get: (name) => (String(name).toLowerCase() === "content-type" ? "text/event-stream" : null) },
      body,
    }),
  }
}

function reviewPage() {
  return {
    id: "p1",
    name: "01.png",
    image: { naturalWidth: 800, naturalHeight: 1200 },
    boxes: [{ id: "b1", text: "Cũ", x: 0.1, y: 0.1, w: 0.3, h: 0.1, size: 24, font: "Arial", color: "#000000", align: "center" }],
    unplaced: [],
  }
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

async function drain() {
  for (let i = 0; i < 12; i++) await tick()
}

async function createHarness(t, { pages = [], replay = null } = {}) {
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

  const checkpoints = []
  const notifications = []
  const state = { pages, projectId: "project-1", selectedBoxIds: new Set(), boxId: null }
  const { setupChat } = await import("../src/controllers/chat.js")
  const chat = setupChat({
    state,
    byId,
    checkpoint(snapshot, meta) { checkpoints.push({ snapshot, meta }); return { id: `edit-${checkpoints.length}` } },
    editorSnapshot: () => ({}),
    render() {},
    selectedPage: () => state.pages[0] ?? null,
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
    notify(notification) { notifications.push(notification) },
    undoAction: () => true,
    previewReview: null,
    replay,
  })

  return {
    byId,
    chat,
    checkpoints,
    fetchCalls,
    messages: () => byId("chat-messages").children,
    notifications,
    panel,
    reviewCard: () => byClass(byId("chat-messages"), "chat-review-card").at(-1),
    reviewCards: () => byClass(byId("chat-messages"), "chat-review-card"),
    reviewRows: () => byClass(byId("chat-messages"), "chat-review-item"),
    setFetch(handler) { fetchHandler = handler },
    status: () => byId("chat-status").textContent,
    submit(text) {
      byId("chat-input").value = text
      byId("chat-form").onsubmit({ preventDefault() {} })
    },
  }
}

test("controller stop mid-SSE sequence renders late deltas before settle, drops them after settle, keeps staged work and settles once", async (t) => {
  const page = reviewPage()
  const saved = []
  const unhandled = []
  const onUnhandled = (reason) => unhandled.push(reason)
  process.on("unhandledRejection", onUnhandled)
  t.after(() => process.off("unhandledRejection", onUnhandled))

  const replay = { save: (record, projectId) => { saved.push({ record, projectId }); return true }, refresh() {} }
  const harness = await createHarness(t, { pages: [page], replay })
  const stream = sseStream()
  harness.setFetch((index) => (index === 0 ? geminiCall("update_box", { boxId: "b1", text: "Mới" }) : stream.response))

  harness.submit("Đổi lờithoại khung 1 rồi kiểm tra tiếp")
  await drain()
  assert.equal(harness.fetchCalls.length, 2, "step 1 ran update_box and step 2 opened the SSE stream")
  assert.equal(harness.byId("chat-input").disabled, true)
  assert.equal(harness.byId("chat-send").hidden, true)
  assert.equal(harness.byId("chat-stop").hidden, false)
  assert.equal(harness.panel.getAttribute("aria-busy"), "true")

  stream.sendText("Phần một. ")
  await drain()
  stream.sendText("Phần hai.")
  await drain()
  const streamingBefore = byClass(harness.byId("chat-messages"), "chat-msg assistant streaming")
  assert.equal(streamingBefore.length, 1)
  assert.equal(streamingBefore[0].textContent, "Phần một. Phần hai.")

  harness.byId("chat-stop").click()
  assert.equal(harness.status(), "Đang dừng…")
  assert.equal(harness.byId("chat-input").disabled, true, "controls stay locked until runTurn's finally block runs")

  // DELIBERATE CHANGE (see docs/agent-contracts.md §7): current behavior is that readSseEvents and
  // the harness onDelta callback do not check signal.aborted, so a transport that is not physically
  // cancelled still renders a late SSE frame into the transient streaming bubble after Stop.
  // Target is "Late deltas are dropped" (never emitted/rendered after cancellation).
  stream.sendText(" LATE_DELTA")
  await drain()
  const lateBubbles = byClass(harness.byId("chat-messages"), "chat-msg assistant streaming")
  assert.equal(lateBubbles.length, 1)
  assert.equal(lateBubbles[0].textContent, "Phần một. Phần hai. LATE_DELTA")

  stream.close()
  await drain()

  assert.equal(harness.status(), "Đã dừng.")
  assert.equal(byClass(harness.byId("chat-messages"), "chat-msg assistant streaming").length, 0, "streaming preview removed on catch")
  const errors = byClass(harness.byId("chat-messages"), "chat-msg error")
  assert.equal(errors.length, 1)
  assert.equal(errors[0].textContent, "Đã dừng lượt xử lý của AI.")
  assert.equal(byClassToken(errors[0], "agent-inline-retry").length, 1)
  assert.equal(textOf(harness.byId("chat-messages")).includes("LATE_DELTA"), false, "late delta absent from settled transcript")
  assert.equal(textOf(harness.byId("chat-messages")).includes("Phần một."), false, "partial assistant text not committed as an answer")
  assert.match(textOf(harness.byId("chat-messages")), /Đổi lờithoại khung 1 rồi kiểm tra tiếp/, "user prompt stays in transcript")

  assert.equal(harness.byId("chat-input").disabled, false)
  assert.equal(harness.byId("chat-send").disabled, false)
  assert.equal(harness.byId("chat-send").hidden, false)
  assert.equal(harness.byId("chat-stop").hidden, true)
  assert.equal(harness.panel.getAttribute("aria-busy"), "false")

  assert.ok(harness.reviewCard(), "staged review card is kept after stop")
  assert.equal(harness.reviewRows().length, 1)
  assert.equal(page.boxes[0].text, "Cũ", "staged change is not auto-applied on stop")

  assert.equal(saved.length, 1, "turn persisted to replay exactly once")
  assert.equal(saved[0].projectId, "project-1")
  assert.equal(saved[0].record.status, "stopped")
  assert.match(saved[0].record.error, /đã dừng lượt này\./)
  assert.equal(saved[0].record.steps.length, 1, "completed step 1 is preserved in the replay record")
  assert.equal(saved[0].record.tools.length, 1)
  assert.equal(saved[0].record.tools[0].name, "update_box")
  assert.equal(saved[0].record.tools[0].ok, true)
  assert.deepEqual(loadProjectChatSession("project-1").history, [], "aborted turn does not save partial assistant history")

  const settledText = textOf(harness.byId("chat-messages"))
  harness.byId("chat-stop").click()
  await drain()
  assert.equal(harness.status(), "Đã dừng.")
  assert.equal(textOf(harness.byId("chat-messages")), settledText, "no second settle or late DOM mutation")
  assert.equal(saved.length, 1)
  assert.deepEqual(unhandled, [], "no unhandled promise rejections")

  byButtonLabel(harness.reviewCard(), "Áp dụng mục đã chọn")[0].click()
  assert.equal(page.boxes[0].text, "Mới", "staged change from before stop can still be applied")
  assert.equal(harness.checkpoints.length, 1)
  assert.equal(harness.status(), "Đã áp dụng 1 thay đổi.")
  assert.equal(saved.length, 1)
})

test("controller stop on a signal-cancelling SSE stream drops partial preview and ignores pending animation frames", async (t) => {
  const saved = []
  const replay = { save: (record) => { saved.push(record); return true }, refresh() {} }
  const harness = await createHarness(t, { replay })
  const rafCallbacks = new Map()
  let nextRaf = 1
  globalThis.requestAnimationFrame = (cb) => { const id = nextRaf++; rafCallbacks.set(id, cb); return id }
  globalThis.cancelAnimationFrame = (id) => rafCallbacks.delete(id)

  let stream = null
  harness.setFetch((_index, init) => {
    stream = sseStream({ signal: init?.signal, cancelOnSignal: true })
    return stream.response
  })

  harness.submit("Dịch trang 1")
  await drain()
  stream.sendText("Phần đang gõ dở")
  await drain()
  assert.equal(byClass(harness.byId("chat-messages"), "chat-msg assistant streaming").length, 0, "rAF preview not flushed yet")
  assert.equal(rafCallbacks.size, 1, "one preview frame scheduled")

  harness.byId("chat-stop").click()
  await drain()

  assert.equal(harness.status(), "Đã dừng.")
  assert.equal(rafCallbacks.size, 0, "clearStreamPreview cancelled the pending rAF")
  assert.equal(byClass(harness.byId("chat-messages"), "chat-msg assistant streaming").length, 0)
  assert.equal(byClass(harness.byId("chat-messages"), "chat-msg assistant").length, 0, "no final assistant bubble for an aborted turn")
  assert.equal(byClass(harness.byId("chat-messages"), "chat-msg error").length, 1)
  assert.equal(byClass(harness.byId("chat-messages"), "chat-msg error")[0].textContent, "Đã dừng lượt xử lý của AI.")
  assert.equal(harness.byId("chat-input").disabled, false)
  assert.equal(harness.byId("chat-send").disabled, false)
  assert.equal(harness.byId("chat-stop").hidden, true)
  assert.equal(harness.panel.getAttribute("aria-busy"), "false")
  assert.equal(saved.length, 1)
  assert.equal(saved[0].status, "stopped")
  assert.deepEqual(saved[0].steps, [], "step was aborted before its reply completed")
  assert.deepEqual(loadProjectChatSession("project-1").history, [])

  const settledText = textOf(harness.byId("chat-messages"))
  for (const cb of [...rafCallbacks.values()]) cb(0)
  rafCallbacks.clear()
  stream.body.cancel().catch(() => {})
  await drain()
  assert.equal(textOf(harness.byId("chat-messages")), settledText, "UI text unchanged after abort resolves")
  assert.equal(saved.length, 1)
})

test("runAgentTurn withLlmRetry retries a failed step-2 provider call without re-executing the step-1 write", async (t) => {
  const previousFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = previousFetch })

  const page = reviewPage()
  const state = { pages: [page], queue: [] }
  const checkpoints = []
  const tools = createAgentTools({
    state,
    byId: (id) => (id === "translation-glossary" ? { value: "", dispatchEvent() {} } : null),
    selectedPage: () => state.pages[0],
    selectedIndex: () => 0,
    checkpoint: (snapshot, meta) => { checkpoints.push(meta) },
    render: () => {},
    readTranslationSettings: () => ({ source: "Japanese", target: "Vietnamese", direction: "ltr", notes: "", glossary: "" }),
  })

  let requests = 0
  globalThis.fetch = (url, init) => {
    requests++
    if (requests === 1) return geminiCall("update_box", { boxId: "b1", text: "Mới" })
    if (requests === 2) return geminiStatus(503, { "retry-after": "0.02" })
    return geminiText("Đã sửa xong.")
  }

  const events = []
  const result = await runAgentTurn({
    userMessage: "Sửa khung b1",
    settings: { provider: "gemini", key: "test-key", model: "gemini-test-fixed" },
    tools,
    allowEdits: true,
    confirmBulkEdits: false,
    stream: false,
    maxRetries: 1,
    onEvent: (event) => events.push(event),
  })

  assert.equal(result.status, "completed")
  assert.equal(result.answer, "Đã sửa xong.")
  assert.equal(requests, 3, "step 1 + failed step 2 attempt + retried step 2")
  assert.equal(result.retriesUsed, 1)
  assert.equal(events.filter((event) => event.type === "retry").length, 1)
  assert.equal(result.steps, 2)
  assert.equal(result.toolTrace.length, 1, "update_box ran in one tool batch only")
  assert.equal(result.toolTrace[0].name, "update_box")
  assert.equal(result.toolTrace[0].ok, true)
  assert.equal(page.boxes[0].text, "Mới")
  assert.equal(checkpoints.length, 1, "completed write from step 1 was not checkpointed a second time")
})

test("controller inline retry after a failed turn re-sends the prompt without prior tool history and re-dispatches the write", async (t) => {
  const page = reviewPage()
  const saved = []
  const replay = { save: (record, projectId) => { saved.push({ record, projectId }); return true }, refresh() {} }
  const harness = await createHarness(t, { pages: [page], replay })
  const prompt = "Đổi lờithoại khung 1"

  // Turn 1 stages update_box in step 1, then fails with a non-retryable 400 in step 2.
  const turnOneBodies = []
  harness.setFetch((index, init) => {
    turnOneBodies.push(JSON.parse(init.body))
    return index === 0 ? geminiCall("update_box", { boxId: "b1", text: "Mới" }) : geminiStatus(400)
  })
  harness.submit(prompt)
  await drain()

  assert.equal(harness.status(), "Gặp lỗi.")
  assert.equal(page.boxes[0].text, "Cũ")
  assert.equal(harness.reviewCards().length, 1, "failed turn still renders its staged review card")
  assert.equal(saved.length, 1)
  assert.equal(saved[0].record.status, "failed")
  assert.equal(saved[0].record.tools.filter((tool) => tool.name === "update_box" && tool.ok).length, 1)

  const retryBtn = byClassToken(harness.byId("chat-messages"), "agent-inline-retry")[0]
  assert.ok(retryBtn, "failed turn renders the inline retry button")
  assert.equal(retryBtn.textContent, "Thử lại")

  // DELIBERATE CHANGE (see docs/agent-contracts.md §7): current behavior is that inline retry
  // (chat.js:2802) starts a brand-new turn with `chatHistory`, which was never updated for the failed
  // turn, so the model never sees the completed write's functionResponse. When the model re-issues
  // the write, the pipeline dispatches update_box a second time and stages a second proposal.
  // Target: "Retry/Continue must keep ... completed operations; a write command whose result is
  // undetermined is never resent without a state check."
  const bodies = []
  let turnTwoCalls = 0
  harness.setFetch((_index, init) => {
    bodies.push(JSON.parse(init.body))
    turnTwoCalls++
    return turnTwoCalls === 1 ? geminiCall("update_box", { boxId: "b1", text: "Mới" }) : geminiText("Xong.")
  })
  const callsBeforeRetry = harness.fetchCalls.length
  retryBtn.click()
  await drain()

  assert.equal(turnTwoCalls, 2, "retry started a fresh turn and called the provider for its steps")
  assert.equal(harness.fetchCalls.length, callsBeforeRetry + 2)
  assert.equal(harness.status(), "Hoàn tất (2 bước · 1 công cụ).")
  assert.equal(bodies.length, 2)
  const responsesIn = (contents) => contents.flatMap((entry) => entry.parts || []).filter((part) => part.functionResponse)
  assert.equal(responsesIn(turnOneBodies[1].contents).length, 1, "turn 1 step 2 saw the staged update_box response")
  assert.equal(responsesIn(bodies[0].contents).length, 0, "retry turn 2 step 1 starts from chatHistory without failed turn's functionResponse")
  assert.equal(responsesIn(bodies[1].contents).length, 1, "retry turn 2 step 2 carries the newly executed update_box response")

  assert.equal(saved.length, 2)
  assert.equal(saved[1].record.tools.filter((tool) => tool.name === "update_box" && tool.ok).length, 1, "update_box executed again in turn 2")
  assert.equal(harness.reviewCards().length, 2, "two separate review cards hold the duplicated write proposal")
  assert.equal(harness.reviewRows().length, 2)
  assert.equal(page.boxes[0].text, "Cũ")
  assert.equal(harness.checkpoints.length, 0)
})
