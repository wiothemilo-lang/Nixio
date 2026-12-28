import assert from "node:assert/strict"
import { registerHooks } from "node:module"
import test from "node:test"
import { translate } from "../src/i18n.js"
import { listProjectConversations, loadProjectChatSession, loadProjectRejections, saveProjectChatSession, saveProjectRejections } from "../src/chat-storage.js"

// Pass-through wrapper around runAgentTurn: chat.js derives runIdentity internally and only exposes
// conversationId through continuation state on capped turns, so we record the arguments it hands to
// the harness while executing the real harness unchanged.
const capturedRuns = []
const harnessHooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "../agent-harness.js" || specifier.endsWith("/src/agent-harness.js")) {
      const resolved = nextResolve(specifier, context)
      if (!resolved.url.includes("?run-identity-spy")) {
        const original = `${resolved.url}?run-identity-spy`
        const source = [
          `export * from ${JSON.stringify(original)}`,
          `import { runAgentTurn as originalRunAgentTurn } from ${JSON.stringify(original)}`,
          "export async function runAgentTurn(options) {",
          "  globalThis.__chatSwitchCapturedRuns?.push({ runIdentity: options?.runIdentity, isStale: options?.isStale, signal: options?.signal })",
          "  return originalRunAgentTurn(options)",
          "}",
        ].join("\n")
        return {
          url: `data:text/javascript;charset=utf-8,${encodeURIComponent(source)}`,
          shortCircuit: true,
        }
      }
    }
    return nextResolve(specifier, context)
  },
})
test.after(() => harnessHooks.deregister())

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
const byAriaLabel = (root, label) => findAll(root, (node) => node["aria-label"] === label)
const byButtonText = (root, text) => findAll(root, (node) => node.tagName === "BUTTON" && node.textContent === text)

function textOf(node) {
  if (!node) return ""
  if (node.nodeType === 3) return String(node.textContent || "")
  return (node.children || []).map(textOf).join("")
}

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

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

async function drain() {
  for (let i = 0; i < 20; i++) await tick()
}

const switchPendingText = () => translate("vi", "agent.session.switchPending")
const restoredStatusText = (count) => translate("vi", "agent.session.restored", { count })

async function createHarness({ prepareStorage, projectId = "project-1", pages = [] } = {}) {
  installBrowserGlobals()
  prepareStorage?.()
  capturedRuns.length = 0
  globalThis.__chatSwitchCapturedRuns = capturedRuns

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

  const replaySaves = []
  const notifications = []
  const checkpoints = []
  const state = { pages, projectId, selectedBoxIds: new Set(), boxId: null }
  const { setupChat } = await import("../src/controllers/chat.js")
  const chat = setupChat({
    state,
    byId,
    checkpoint(snapshot, meta) {
      const token = { id: `edit-${checkpoints.length + 1}`, snapshot, meta }
      checkpoints.push(token)
      return token
    },
    editorSnapshot: () => ({}),
    render() {},
    selectedPage: () => state.pages[0] ?? null,
    selectedIndex: () => 0,
    selectPage() {},
    projectBusy: () => busy,
    commitLiveForm() {},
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
    replay: {
      save(record, replayProjectId) { replaySaves.push({ record, projectId: replayProjectId }); return true },
      refresh() {},
    },
  })

  return {
    byId,
    chat,
    checkpoints,
    chips,
    fetchCalls,
    notifications,
    panel,
    replaySaves,
    state,
    runIdentities: capturedRuns,
    setBusy(value) { busy = value },
    setFetch(handler) { fetchHandler = handler },
    submit(text) {
      const input = byId("chat-input")
      if (text !== undefined) input.value = text
      byId("chat-form").onsubmit({ preventDefault() {} })
    },
    status: () => byId("chat-status").textContent,
    messages: () => byId("chat-messages").children,
    panelText: () => textOf(byId("chat-messages")),
  }
}

const aSeedHistory = [
  { role: "user", text: "Câu cũ của dự án A" },
  { role: "assistant", text: "Trả lời cũ của A" },
]
const bSeedHistory = [
  { role: "user", text: "Câu cũ của dự án B" },
  { role: "assistant", text: "Trả lời cũ của B" },
]

test("A→B switch mid-stream keeps deltas and transcript in origin A and flushes the deferred switch to B at turn end", async () => {
  const harness = await createHarness({
    prepareStorage: () => {
      saveProjectChatSession("project-1", { history: aSeedHistory, todos: [] })
      saveProjectChatSession("project-2", { history: bSeedHistory, todos: [] })
    },
  })
  assert.match(harness.panelText(), /Câu cũ của dự án A/)
  assert.equal(harness.status(), restoredStatusText(2))

  const stream = streamingResponse()
  harness.setFetch(() => stream.response())
  harness.submit("Đọc trang 1")
  await drain()
  stream.send("Phần đầu.")
  await drain()
  const streamingBubble = byClass(harness.byId("chat-messages"), "chat-msg assistant streaming")[0]
  assert.equal(streamingBubble.textContent, "Phần đầu.")

  harness.state.projectId = "project-2"
  harness.chat.syncProjectSession()

  // Mid-turn switch is deferred: B's history is NOT loaded yet, A's turn DOM stays mounted, and a
  // system notice explains why the panel still shows A's rows.
  assert.equal(byClass(harness.byId("chat-messages"), "chat-turn").length, 1)
  assert.match(harness.panelText(), /Câu cũ của dự án A/)
  const notices = byClass(harness.byId("chat-messages"), "chat-msg system")
  assert.equal(notices.length, 1)
  assert.equal(textOf(notices[0]), switchPendingText())
  assert.equal(harness.byId("chat-input").disabled, true)
  assert.equal(harness.byId("chat-stop").hidden, false)
  assert.equal(harness.status(), translate("vi", "agent.status.step", { step: 1, max: 10 }), "syncProjectSession leaves the running turn's step status alone")

  // Deltas arriving after the switch still render into A's live streaming bubble, and B's stored
  // session is untouched.
  stream.send(" Phần hai.")
  await drain()
  assert.equal(streamingBubble.textContent, "Phần đầu. Phần hai.")
  assert.deepEqual(loadProjectChatSession("project-2").history, bSeedHistory)

  stream.close()
  await drain()

  assert.equal(harness.fetchCalls.length, 1, "switching never restarts or aborts the provider call")
  assert.equal(harness.runIdentities.length, 1)
  assert.equal(harness.runIdentities[0].runIdentity.projectId, "project-1")
  assert.match(harness.runIdentities[0].runIdentity.conversationId, /^conv_project-1/)

  const savedA = loadProjectChatSession("project-1").history
  assert.equal(savedA.length, 4)
  assert.equal(savedA.at(-2).role, "user")
  assert.equal(savedA.at(-2).text, "Đọc trang 1")
  assert.deepEqual(savedA.at(-1), { role: "assistant", text: "Phần đầu. Phần hai." })
  assert.deepEqual(loadProjectChatSession("project-2").history, bSeedHistory, "no A delta or transcript lands in B's saved session")

  assert.equal(harness.replaySaves.length, 1)
  assert.equal(harness.replaySaves[0].projectId, "project-1")
  assert.equal(harness.replaySaves[0].record.status, "completed")

  // finally block flushes the deferred sync because sessionSyncPending was set: panel now shows B.
  assert.doesNotMatch(harness.panelText(), /Câu cũ của dự án A|Đọc trang 1|Phần đầu/)
  assert.match(harness.panelText(), /Câu cũ của dự án B/)
  assert.match(harness.panelText(), /Trả lời cũ của B/)
  assert.equal(byClass(harness.byId("chat-messages"), "chat-turn").length, 0)
  assert.equal(byClass(harness.byId("chat-messages"), "chat-msg system").length, 0)
  assert.equal(harness.status(), restoredStatusText(2))
  assert.equal(harness.byId("chat-input").disabled, false)
})

test("A→B→A switch mid-stream never aborts the turn and replaces the live turn DOM with A's persisted bubbles on completion", async () => {
  const harness = await createHarness({
    prepareStorage: () => {
      saveProjectChatSession("project-1", { history: aSeedHistory, todos: [] })
      saveProjectChatSession("project-2", { history: bSeedHistory, todos: [] })
    },
  })
  const stream = streamingResponse()
  harness.setFetch(() => stream.response())
  harness.submit("Câu hỏi của A")
  await drain()
  stream.send("Đang trả lời")
  await drain()

  harness.state.projectId = "project-2"
  harness.chat.syncProjectSession()
  harness.state.projectId = "project-1"
  harness.chat.syncProjectSession()

  // Even back on A, syncProjectSession defers while activeController is set: it appends a second
  // switchPending notice instead of reloading A from storage or touching the live turn.
  assert.equal(harness.state.projectId, "project-1")
  assert.equal(byClass(harness.byId("chat-messages"), "chat-turn").length, 1)
  const pendingNotices = byClass(harness.byId("chat-messages"), "chat-msg system")
  assert.equal(pendingNotices.length, 2)
  assert.ok(pendingNotices.every((node) => textOf(node) === switchPendingText()))
  assert.equal(harness.byId("chat-input").disabled, true)
  assert.equal(harness.status(), translate("vi", "agent.status.step", { step: 1, max: 10 }))

  stream.send(" tiếp")
  await drain()
  assert.equal(byClass(harness.byId("chat-messages"), "chat-msg assistant streaming")[0].textContent, "Đang trả lời tiếp")
  stream.close()
  await drain()

  assert.equal(harness.fetchCalls.length, 1, "the original run is neither aborted nor restarted")
  assert.equal(byClass(harness.byId("chat-messages"), "chat-msg error").length, 0, "no error/stopped row is rendered")
  assert.equal(harness.replaySaves.length, 1)
  assert.equal(harness.replaySaves[0].projectId, "project-1")
  assert.equal(harness.replaySaves[0].record.status, "completed")

  const savedA = loadProjectChatSession("project-1").history
  assert.equal(savedA.length, 4)
  assert.deepEqual(savedA.at(-1), { role: "assistant", text: "Đang trả lời tiếp" })
  assert.deepEqual(loadProjectChatSession("project-2").history, bSeedHistory)

  // sessionSyncPending stayed true across A→B→A, so finally calls syncProjectSession even though
  // startedIn === state.projectId: renderPersistedSession wipes the chat-turn timeline and transient
  // notices, re-renders plain bubbles from storage, and overwrites "Hoàn tất." with restored status.
  assert.equal(byClass(harness.byId("chat-messages"), "chat-turn").length, 0)
  assert.equal(byClass(harness.byId("chat-messages"), "chat-msg system").length, 0, "transient switch notices are wiped by renderPersistedSession")
  assert.match(harness.panelText(), /Câu cũ của dự án A/)
  assert.match(harness.panelText(), /Câu hỏi của A/)
  assert.match(harness.panelText(), /Đang trả lời tiếp/)
  assert.equal(byClass(harness.byId("chat-messages"), "chat-msg assistant").length, 2)
  assert.equal(harness.status(), restoredStatusText(4))
  assert.equal(harness.byId("chat-input").disabled, false)
  assert.equal(harness.runIdentities[0].isStale, undefined, "controller passes no isStale guard to runAgentTurn")
})

test("two conversations in one project keep distinct conversationIds across new, save, reopen and continue", async () => {
  // F-2 invariant (docs/agent-contracts.md §2): conversationId carries a per-conversation
  // discriminator stored additively in versioned active-session and archive records.
  const harness = await createHarness()
  harness.setFetch((index) => geminiText(index === 0 ? "Trả lời một" : index === 1 ? "Trả lời hai" : "Trả lời mở lại"))

  harness.submit("Câu hỏi đầu tiên")
  await drain()
  const firstConversationId = harness.runIdentities[0].runIdentity.conversationId
  assert.match(firstConversationId, /^conv_project-1_/)
  const sessionAfterFirst = loadProjectChatSession("project-1")
  assert.deepEqual(Object.keys(sessionAfterFirst).sort(), ["conversationId", "history", "todos", "version", "updatedAt"].sort())
  assert.equal(sessionAfterFirst.version, 1)
  assert.equal(sessionAfterFirst.conversationId, firstConversationId)
  assert.equal(sessionAfterFirst.history.length, 2)

  // "New conversation" archives #1 (keeping its conversationId) under an archive-local id
  // `conv-<base36>-<index>` and DELETES the project's active session key.
  harness.byId("chat-clear").onclick()
  assert.equal(harness.messages().length, 0)
  assert.equal(harness.byId("chat-empty").hidden, false)
  const archivedAfterClear = listProjectConversations("project-1")
  assert.equal(archivedAfterClear.length, 1)
  assert.match(archivedAfterClear[0].id, /^conv-[0-9a-z]+-0$/)
  assert.notEqual(archivedAfterClear[0].id, firstConversationId)
  assert.equal(archivedAfterClear[0].title, "Câu hỏi đầu tiên")
  assert.deepEqual(loadProjectChatSession("project-1").history, [])

  harness.submit("Câu hỏi hai")
  await drain()
  const secondConversationId = harness.runIdentities[1].runIdentity.conversationId
  assert.match(secondConversationId, /^conv_project-1_/)
  assert.notEqual(secondConversationId, firstConversationId, "second conversation gets its own discriminator")
  assert.equal(loadProjectChatSession("project-1").conversationId, secondConversationId)
  assert.deepEqual(loadProjectChatSession("project-1").history.map((m) => m.text), ["Câu hỏi hai", "Trả lời hai"])
  assert.equal(listProjectConversations("project-1").length, 1, "second conversation only lives in the active session slot")

  // Reopen #1 from history: takeProjectConversation removes #1 from archive, #2 (currently open) is
  // archived, and #1 overwrites the single active session slot of project-1.
  harness.byId("chat-history").onclick()
  const menu = harness.byId("chat-history-menu")
  assert.equal(menu.hidden, false)
  const items = menu.children.filter((node) => node.className === "agent-history-item")
  assert.equal(items.length, 1)
  items[0].onclick()

  assert.equal(menu.hidden, true)
  assert.equal(harness.status(), translate("vi", "agent.history.restored", { count: 2 }))
  assert.deepEqual(loadProjectChatSession("project-1").history.map((m) => m.text), ["Câu hỏi đầu tiên", "Trả lời một"])
  const archivedAfterReopen = listProjectConversations("project-1")
  assert.equal(archivedAfterReopen.length, 1)
  assert.equal(archivedAfterReopen[0].title, "Câu hỏi hai")

  harness.submit("Tiếp tục hội thoại một")
  await drain()
  assert.equal(harness.runIdentities[2].runIdentity.conversationId, firstConversationId, "reopened #1 continues with #1's conversationId, not #2's")
  assert.notEqual(harness.runIdentities[2].runIdentity.conversationId, secondConversationId)
  assert.equal(loadProjectChatSession("project-1").conversationId, firstConversationId)
  assert.equal(harness.runIdentities[0].runIdentity.projectId, "project-1")
  assert.equal(harness.runIdentities[1].runIdentity.projectId, "project-1")
  assert.equal(harness.runIdentities[2].runIdentity.projectId, "project-1")
  assert.deepEqual(loadProjectChatSession("project-1").history.map((m) => m.text), [
    "Câu hỏi đầu tiên",
    "Trả lời một",
    "Tiếp tục hội thoại một",
    "Trả lời mở lại",
  ])

  // Reopening #2 from the archive likewise brings back #2's own identity and transcript.
  harness.byId("chat-history").onclick()
  const itemsAfterContinue = menu.children.filter((node) => node.className === "agent-history-item")
  assert.equal(itemsAfterContinue.length, 1)
  itemsAfterContinue[0].onclick()
  assert.equal(harness.runIdentities.length, 3, "reopen itself does not run a turn")
  assert.equal(loadProjectChatSession("project-1").conversationId, secondConversationId, "reopened #2 restores #2's conversationId")
  assert.equal(loadProjectChatSession("project-1").history.length, 2)
  harness.setFetch(() => geminiText("Tiep tuc hai"))
  harness.submit("Tiep tuc hoi thoai hai")
  await drain()
  assert.equal(harness.runIdentities[3].runIdentity.conversationId, secondConversationId, "reopened #2 continues with #2's conversationId")
  assert.notEqual(harness.runIdentities[3].runIdentity.conversationId, firstConversationId)
})

test("unsaved projects with distinct runtime projectIds keep separate sessions and distinct conversationIds", async () => {
  // project.js:83 and :640 assign crypto.randomUUID() even to projects never saved to disk, so two
  // unsaved sessions normally carry distinct non-null projectIds and do not share chat storage.
  const unsavedA = "11111111-1111-4111-8111-111111111111"
  const unsavedB = "22222222-2222-4222-8222-222222222222"
  const harness = await createHarness({ projectId: unsavedA })
  harness.setFetch(() => geminiText("Trả lời unsaved A"))
  harness.submit("Ghi chú unsaved A")
  await drain()

  assert.match(harness.runIdentities[0].runIdentity.conversationId, new RegExp(`^conv_${unsavedA}_`))
  harness.state.projectId = unsavedB
  harness.chat.syncProjectSession()
  // Idle switch loads an empty session and resets status to "" (not the restored template).
  assert.equal(harness.status(), "")
  assert.equal(harness.byId("chat-empty").hidden, false)
  assert.equal(harness.messages().length, 0)

  harness.setFetch(() => geminiText("Trả lời unsaved B"))
  harness.submit("Ghi chú unsaved B")
  await drain()

  assert.match(harness.runIdentities[1].runIdentity.conversationId, new RegExp(`^conv_${unsavedB}_`))
  assert.notEqual(harness.runIdentities[0].runIdentity.conversationId, harness.runIdentities[1].runIdentity.conversationId)
  assert.deepEqual(loadProjectChatSession(unsavedA).history.map((m) => m.text), ["Ghi chú unsaved A", "Trả lời unsaved A"])
  assert.deepEqual(loadProjectChatSession(unsavedB).history.map((m) => m.text), ["Ghi chú unsaved B", "Trả lời unsaved B"])
})

test("falsy unsaved projectId (null or '') gets a non-collapsing unsaved conversationId and skips session and archive persistence", async () => {
  // F-2 invariant (docs/agent-contracts.md §2): falsy projectIds stay memory-only for storage, and
  // their conversationIds carry a per-conversation unsaved discriminator instead of conv_default.
  const seenConversationIds = []
  for (const emptyProjectId of [null, ""]) {
    const harness = await createHarness({ projectId: emptyProjectId })
    harness.setFetch(() => geminiText("Trả lời không projectId"))
    harness.submit("Câu hỏi unsaved")
    await drain()

    assert.equal(harness.runIdentities[0].runIdentity.projectId, emptyProjectId)
    const conversationId = harness.runIdentities[0].runIdentity.conversationId
    assert.match(conversationId, /^conv_unsaved_/)
    assert.notEqual(conversationId, "conv_default")
    for (const prior of seenConversationIds) assert.notEqual(conversationId, prior, "two falsy unsaved sessions never share conversationId")
    seenConversationIds.push(conversationId)
    assert.match(harness.panelText(), /Câu hỏi unsaved/)
    assert.match(harness.panelText(), /Trả lời không projectId/)
    assert.equal(harness.status(), "Hoàn tất.")
    assert.equal(globalThis.localStorage.getItem("khung-thoai-chat-sessions"), null, "nothing is persisted under a falsy projectId")
    assert.deepEqual(loadProjectChatSession(emptyProjectId).history, [])

    harness.byId("chat-clear").onclick()
    assert.deepEqual(listProjectConversations(emptyProjectId), [], "clearSession does not archive without a truthy projectId")
    assert.equal(globalThis.localStorage.getItem("khung-thoai-chat-archive"), null)
  }
})

test("two unsaved projects with falsy projectIds never share in-memory history or conversationId on switch", async () => {
  const harness = await createHarness({ projectId: null })
  harness.setFetch(() => geminiText("Tra loi unsaved mot"))
  harness.submit("Lich su unsaved mot")
  await drain()
  assert.match(harness.panelText(), /Lich su unsaved mot/)
  const firstId = harness.runIdentities[0].runIdentity.conversationId

  harness.state.projectId = ""
  harness.chat.syncProjectSession()
  assert.equal(harness.messages().length, 0, "switching unsaved sessions clears the first transcript from the panel")
  assert.doesNotMatch(harness.panelText(), /Lich su unsaved mot/)

  harness.setFetch(() => geminiText("Tra loi unsaved hai"))
  harness.submit("Lich su unsaved hai")
  await drain()
  const secondId = harness.runIdentities[1].runIdentity.conversationId
  assert.match(secondId, /^conv_unsaved_/)
  assert.notEqual(secondId, firstId)
  assert.doesNotMatch(String(harness.fetchCalls[1].init.body), /Lich su unsaved mot/, "provider request of second unsaved project does not carry first project's history")
})

test("switching away from a null-projectId turn mid-stream keeps history and replay memory-only and flushes destination cleanly", async () => {
  // F-1 invariant (docs/agent-contracts.md §2): an unsaved origin has no persistence slot, so neither
  // saveTurnSession nor replay.save may fall through to the destination project at flush time.
  const harness = await createHarness({ projectId: null })
  const stream = streamingResponse()
  harness.setFetch(() => stream.response())
  harness.submit("Ghi chú chỉ trong bộ nhớ")
  await drain()

  harness.state.projectId = "project-dest"
  harness.chat.syncProjectSession()
  stream.send("Kết quả chỉ trong DOM")
  stream.close()
  await drain()

  assert.equal(harness.runIdentities[0].runIdentity.projectId, null)
  assert.match(harness.runIdentities[0].runIdentity.conversationId, /^conv_unsaved_/)
  assert.deepEqual(harness.replaySaves, [], "no replay record is written for a falsy-origin run")
  assert.deepEqual(loadProjectChatSession("project-dest").history, [], "destination history stays empty")
  assert.deepEqual(loadProjectChatSession(null).history, [])
  assert.deepEqual(
    Object.keys(JSON.parse(globalThis.localStorage.getItem("khung-thoai-chat-sessions") ?? "{}")),
    [],
    "no session record stored under any projectId",
  )
  assert.equal(globalThis.localStorage.getItem("khung-thoai-chat-turn-records"), null, "no replay record written anywhere")
  assert.equal(byClass(harness.byId("chat-messages"), "chat-turn").length, 0)
  assert.doesNotMatch(harness.panelText(), /Ghi chú chỉ trong bộ nhớ|Kết quả chỉ trong DOM/, "deferred sync replaces unsaved transcript with destination's")
  assert.equal(harness.status(), "")
})

test("falsy ''-origin turn switched mid-stream into a seeded destination leaves destination history and archive untouched", async () => {
  const harness = await createHarness({
    projectId: "",
    prepareStorage: () => saveProjectChatSession("project-dest", { history: bSeedHistory, todos: [] }),
  })
  const stream = streamingResponse()
  harness.setFetch(() => stream.response())
  harness.submit("Không lưu xuống đích")
  await drain()

  harness.state.projectId = "project-dest"
  harness.chat.syncProjectSession()
  stream.send("Phần trả lởi tạm")
  stream.close()
  await drain()

  assert.deepEqual(loadProjectChatSession("project-dest").history, bSeedHistory)
  assert.deepEqual(harness.replaySaves, [])
  assert.equal(globalThis.localStorage.getItem("khung-thoai-chat-archive"), null)
  assert.doesNotMatch(harness.panelText(), /Không lưu xuống đích|Phần trả lởi tạm/)
  assert.match(harness.panelText(), /Câu cũ của dự án B/)
  assert.equal(harness.status(), restoredStatusText(2))
})

test("active session keeps one conversationId across save, project switch reopen and continue", async () => {
  const harness = await createHarness()
  harness.setFetch(() => geminiText("Tra loi phien A"))
  harness.submit("Cau hoi phien A")
  await drain()
  const idA = harness.runIdentities[0].runIdentity.conversationId
  assert.equal(loadProjectChatSession("project-1").conversationId, idA)

  harness.state.projectId = "project-2"
  harness.chat.syncProjectSession()
  harness.setFetch(() => geminiText("Tra loi phien B"))
  harness.submit("Cau hoi phien B")
  await drain()
  const idB = harness.runIdentities[1].runIdentity.conversationId
  assert.notEqual(idB, idA, "another project's conversation has a different conversationId")

  harness.state.projectId = "project-1"
  harness.chat.syncProjectSession()
  harness.setFetch(() => geminiText("Tra loi tiep phien A"))
  harness.submit("Tiep tuc phien A")
  await drain()
  assert.equal(harness.runIdentities[2].runIdentity.conversationId, idA, "reopened project session continues under its persisted conversationId")
  assert.equal(loadProjectChatSession("project-1").conversationId, idA)
  assert.equal(loadProjectChatSession("project-1").version, 1)
})

function reviewPage(id = "p1") {
  return {
    id,
    name: `${id}.png`,
    image: { naturalWidth: 800, naturalHeight: 1200 },
    boxes: [
      { id: `${id}-b1`, text: "Cũ 1", x: 0.1, y: 0.1, w: 0.3, h: 0.1, size: 24, font: "Arial", color: "#000000", align: "center" },
      { id: `${id}-b2`, text: "Cũ 2", x: 0.1, y: 0.3, w: 0.3, h: 0.1, size: 24, font: "Arial", color: "#000000", align: "center" },
    ],
    unplaced: [],
  }
}

const geminiBatchCalls = (calls) => Promise.resolve({
  ok: true,
  status: 200,
  headers: { get: () => "application/json" },
  json: async () => ({ candidates: [{ content: { role: "model", parts: calls.map(({ name, args }) => ({ functionCall: { name, args } })) } }] }),
})

async function proposeTwoChanges(harness, page) {
  harness.setFetch((index) => (
    index === 0
      ? geminiBatchCalls([
        { name: "update_box", args: { boxId: page.boxes[0].id, text: "Mới 1" } },
        { name: "update_box", args: { boxId: page.boxes[1].id, text: "Mới 2" } },
      ])
      : geminiText("Đã đề xuất hai thay đổi.")
  ))
  harness.submit("Sửa hai khung")
  await drain()
  const card = byClass(harness.byId("chat-messages"), "chat-review-card").at(-1)
  assert.ok(card, "turn rendered a review card")
  assert.equal(byClass(card, "chat-review-item").length, 2)
  return card
}

const rejectRowButton = (card, index) => byAriaLabel(byClass(card, "chat-review-item")[index], translate("vi", "agent.review.rejectOne"))[0]
const acceptRowButton = (card, index) => byAriaLabel(byClass(card, "chat-review-item")[index], translate("vi", "agent.review.acceptOne"))[0]
const acceptAllButton = (card) => byButtonText(card, translate("vi", "agent.review.acceptAll"))[0]
const rejectionsRaw = () => globalThis.localStorage.getItem("khung-thoai-ai-rejections")

test("F-9: late review decisions after an A→B switch never write B rejections, touch pages, checkpoint, or alter B records", async () => {
  const pagesA = [reviewPage("pa")]
  const pagesB = [reviewPage("pb")]
  const harness = await createHarness({
    projectId: "project-a",
    pages: pagesA,
    prepareStorage: () => {
      saveProjectChatSession("project-2", { history: bSeedHistory, todos: [] })
      saveProjectRejections("project-2", [{ key: "b-existing", value: "b-value" }])
    },
  })
  const card = await proposeTwoChanges(harness, pagesA[0])
  const replayCountAfterTurn = harness.replaySaves.length
  assert.ok(replayCountAfterTurn > 0 && harness.replaySaves.every((entry) => entry.projectId === "project-a"))

  harness.state.projectId = "project-2"
  harness.state.pages = pagesB
  harness.chat.syncProjectSession()
  assert.equal(byClass(harness.byId("chat-messages"), "chat-review-card").length, 0, "switch unmounted A's review card")
  const bRejectionsBefore = loadProjectRejections("project-2")
  const rejectionsMapBefore = JSON.parse(rejectionsRaw())

  // Late reject on a detached row button is also refused while B is open (F-10 rejectIds guard).
  rejectRowButton(card, 0).click()
  assert.equal(harness.status(), translate("vi", "agent.review.conflicts", { count: 2 }), "late reject refused with open-row count 2")
  assert.deepEqual(loadProjectRejections("project-a"), [], "refused late reject writes no origin rejections")
  assert.deepEqual(loadProjectRejections("project-2"), bRejectionsBefore, "B rejection storage unchanged by late reject")
  assert.deepEqual(JSON.parse(rejectionsRaw()), rejectionsMapBefore, "whole rejection store untouched")
  assert.equal(pagesA[0].boxes[0].text, "Cũ 1", "reject never writes pages")

  // Late apply on the still-pending row and accept-all are refused while B is open.
  acceptRowButton(card, 1).click()
  assert.equal(harness.status(), translate("vi", "agent.review.conflicts", { count: 2 }), "refusal reason surfaced via status with both rows still open")
  acceptAllButton(card).click()
  assert.equal(pagesA[0].boxes[0].text, "Cũ 1")
  assert.equal(pagesA[0].boxes[1].text, "Cũ 2", "origin pages untouched while another project is open")
  assert.equal(pagesB[0].boxes[0].text, "Cũ 1")
  assert.equal(pagesB[0].boxes[1].text, "Cũ 2", "destination pages untouched")
  assert.equal(harness.checkpoints.length, 0, "no checkpoint recorded for refused applies")
  assert.deepEqual(loadProjectRejections("project-2"), bRejectionsBefore)
  assert.deepEqual(loadProjectChatSession("project-2").history, bSeedHistory, "B session history untouched")
  assert.equal(harness.replaySaves.length, replayCountAfterTurn, "no extra replay writes after turn end")
})

test("F-9: normal review decisions in the origin project still write origin rejections and apply with one checkpoint", async () => {
  const pageA = reviewPage("pa")
  const harness = await createHarness({ projectId: "project-a", pages: [pageA] })
  const card = await proposeTwoChanges(harness, pageA)

  rejectRowButton(card, 0).click()
  assert.equal(loadProjectRejections("project-a").length, 1, "origin rejection persisted in origin storage")
  assert.deepEqual(loadProjectRejections("project-2"), [])

  acceptRowButton(card, 1).click()
  assert.equal(pageA.boxes[1].text, "Mới 2", "apply in origin updates origin pages")
  assert.equal(pageA.boxes[0].text, "Cũ 1")
  assert.equal(harness.checkpoints.length, 1)
  assert.equal(loadProjectRejections("project-a").length, 1, "unrelated rejection memory kept")
})

test("F-9: A→B→A switch back re-enables applying the origin review on origin pages", async () => {
  const pagesA = [reviewPage("pa")]
  const pagesB = [reviewPage("pb")]
  const harness = await createHarness({ projectId: "project-a", pages: pagesA })
  const card = await proposeTwoChanges(harness, pagesA[0])

  harness.state.projectId = "project-2"
  harness.state.pages = pagesB
  harness.chat.syncProjectSession()
  acceptAllButton(card).click()
  assert.equal(pagesA[0].boxes[0].text, "Cũ 1")
  assert.equal(harness.checkpoints.length, 0)

  harness.state.projectId = "project-a"
  harness.state.pages = pagesA
  harness.chat.syncProjectSession()
  acceptAllButton(card).click()
  assert.deepEqual(pagesA[0].boxes.map((box) => box.text), ["Mới 1", "Mới 2"], "apply succeeds once origin A is open again")
  assert.deepEqual(pagesB[0].boxes.map((box) => box.text), ["Cũ 1", "Cũ 2"])
  assert.equal(harness.checkpoints.length, 1)
  assert.deepEqual(loadProjectRejections("project-2"), [], "nothing written to B rejection storage")
})

test("F-9: falsy-origin review rejections stay memory-only after switching to a saved project and apply is refused", async () => {
  for (const emptyOrigin of [null, ""]) {
    const pagesUnsaved = [reviewPage("pu")]
    const pagesDest = [reviewPage("pd")]
    const harness = await createHarness({ projectId: emptyOrigin, pages: pagesUnsaved })
    const card = await proposeTwoChanges(harness, pagesUnsaved[0])

    harness.state.projectId = "project-dest"
    harness.state.pages = pagesDest
    harness.chat.syncProjectSession()

    rejectRowButton(card, 0).click()
    assert.deepEqual(loadProjectRejections("project-dest"), [], "late rejection did not write destination storage")
    assert.equal(rejectionsRaw(), null, "falsy-origin rejection never touches rejection storage key")

    acceptAllButton(card).click()
    // Row 0 was not rejected (cross-project reject is refused since F-10), so both rows are open.
    assert.equal(harness.status(), translate("vi", "agent.review.conflicts", { count: 2 }))
    assert.deepEqual(pagesUnsaved[0].boxes.map((box) => box.text), ["Cũ 1", "Cũ 2"])
    assert.deepEqual(pagesDest[0].boxes.map((box) => box.text), ["Cũ 1", "Cũ 2"])
    assert.equal(harness.checkpoints.length, 0)
    assert.equal(rejectionsRaw(), null)
  }
})

test("F-10: a late reject on a detached A card after switching to B is refused before any side effect", async () => {
  const pagesA = [reviewPage("pa")]
  const pagesB = [reviewPage("pb")]
  const harness = await createHarness({
    projectId: "project-a",
    pages: pagesA,
    prepareStorage: () => {
      saveProjectRejections("project-2", [{ key: "b-only-key", value: "b-only-value" }])
    },
  })
  const card = await proposeTwoChanges(harness, pagesA[0])

  harness.state.projectId = "project-2"
  harness.state.pages = pagesB
  harness.chat.syncProjectSession()
  const bRejectionsBefore = loadProjectRejections("project-2")
  const rejectionsMapBefore = JSON.parse(rejectionsRaw())

  rejectRowButton(card, 0).click()
  assert.equal(harness.status(), translate("vi", "agent.review.conflicts", { count: 2 }), "refusal status surfaced, not rejected count")
  assert.deepEqual(loadProjectRejections("project-a"), [], "A slot neither polluted with B entries nor written by refused reject")
  assert.deepEqual(loadProjectRejections("project-2"), bRejectionsBefore, "B rejections unchanged")
  assert.deepEqual(JSON.parse(rejectionsRaw()), rejectionsMapBefore, "whole rejection store unchanged")

  // Bulk reject-selected on the detached card is refused too.
  rejectSelectedButton(card).click()
  assert.deepEqual(JSON.parse(rejectionsRaw()), rejectionsMapBefore, "reject-selected also refused cross-project")
  assert.deepEqual(loadProjectRejections("project-a"), [])
})

const rejectSelectedButton = (card) => byButtonText(card, translate("vi", "agent.review.rejectSelected"))[0]

test("F-10: a legitimate decision for A while B's session log is in memory never merges B's rejections into A or B", async () => {
  const pagesA = [reviewPage("pa")]
  const pagesB = [reviewPage("pb")]
  const harness = await createHarness({
    projectId: "project-a",
    pages: pagesA,
    prepareStorage: () => {
      saveProjectRejections("project-a", [{ key: "a-existing-key", value: "a-existing-value" }])
      saveProjectRejections("project-2", [{ key: "b-only-key", value: "b-only-value" }])
    },
  })
  const card = await proposeTwoChanges(harness, pagesA[0])

  // Switch A→B loads B's rejections into the session's in-memory log; then projectId changes back to
  // A without notifying the session (the unnotified projectId change the F-9 guard comment names).
  harness.state.projectId = "project-2"
  harness.state.pages = pagesB
  harness.chat.syncProjectSession()
  harness.state.projectId = "project-a"
  harness.state.pages = pagesA

  rejectRowButton(card, 0).click()

  const savedA = loadProjectRejections("project-a")
  assert.ok(savedA.some((entry) => entry.key === "a-existing-key"), "A's own prior rejection kept")
  assert.ok(savedA.some((entry) => entry.pageId === "pa" && entry.boxId === "pa-b1"), "A's new rejection saved under A")
  assert.ok(!savedA.some((entry) => entry.key === "b-only-key"), "B's loaded rejection never leaks into A's stored log")
  assert.deepEqual(loadProjectRejections("project-2").map((entry) => entry.key), ["b-only-key"], "B's slot untouched by A's decision")
})
