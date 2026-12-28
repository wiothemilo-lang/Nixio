import assert from "node:assert/strict"
import test from "node:test"
import { translate } from "../src/i18n.js"
import { providerLabel } from "../src/provider-registry.js"

// Characterisation of the contract §10 page-12 three-frame finish-line scenario against the real
// chat controller. Every golden value below is pinned from current behavior at branch base; target
// gaps are marked DELIBERATE CHANGE rather than worked around.

const MODEL_ID = "gemini-2.5-flash"
// Contract §10 prompt intent ("Shorten the dialogue so it fits the bubble, keep the forms of
// address and the font size unchanged"), written in Vietnamese like the existing controller tests.
const SHORTEN_PROMPT = "Rút ngắn ba khung đã chọn cho vừa bong bóng, giữ nguyên xưng hô và cỡ chữ"

const ORIGINAL = {
  b1: "お前はもう逃げられないぞ、覚悟しろよ",
  b2: "俺は絶対に諦めない、必ず勝つんだからな",
  b3: "本当にそれでいいのか、よく考えてみろよ",
  b4: "私のせりふは選択されていないからそのままにして",
  p13box: "次のページのせりふは絶対に変わらない",
}

const SHORTENED = {
  b1: "お前、覚悟しろ",
  b2: "俺は諦めない",
  b3: "それでいいのか？",
}

function dialogueBox(id, text, { size, font, color, align, x }) {
  return { id, text, x, y: 0.1, w: 0.2, h: 0.07, size, font, color, align }
}

function makePage(id, pageNumber, boxes) {
  return {
    id,
    name: `${String(pageNumber).padStart(2, "0")}.png`,
    image: { naturalWidth: 1600, naturalHeight: 2400 },
    boxes,
    unplaced: [],
  }
}

// Pages p1..p11 are lightweight real chapter siblings so p12 sits at 1-based page index 12 and its
// review labels read "Tr.12" rather than colliding with box ids on other pages.
function createPage12Chapter() {
  const pages = []
  for (let n = 1; n <= 11; n++) {
    pages.push(makePage(`p${n}`, n, []))
  }
  const p12 = makePage("p12", 12, [
    dialogueBox("b1", ORIGINAL.b1, { size: 28, font: "Noto Sans JP", color: "#111111", align: "center", x: 0.05 }),
    dialogueBox("b2", ORIGINAL.b2, { size: 24, font: "Noto Serif JP", color: "#222222", align: "left", x: 0.35 }),
    dialogueBox("b3", ORIGINAL.b3, { size: 32, font: "Noto Sans JP", color: "#333333", align: "right", x: 0.65 }),
    dialogueBox("b4", ORIGINAL.b4, { size: 20, font: "Noto Serif JP", color: "#444444", align: "center", x: 0.2 }),
  ])
  const p13 = makePage("p13", 13, [
    dialogueBox("p13-box", ORIGINAL.p13box, { size: 26, font: "Noto Sans JP", color: "#000000", align: "center", x: 0.1 }),
  ])
  pages.push(p12, p13)
  return pages
}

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
const byButtonLabel = (root, label) =>
  findAll(root, (node) => node.tagName === "BUTTON" && String(node.textContent || "").trim() === label)
const byAriaLabel = (root, label) => findAll(root, (node) => node["aria-label"] === label)

function textOf(node) {
  if (!node) return ""
  if (node.nodeType === 3) return String(node.textContent || "")
  return (node.children || []).map(textOf).join("")
}

const reviewLabelText = (row) => findAll(row, (node) => node.className === "chat-review-label")[0]?.textContent ?? ""
const reviewTargetText = (row) => findAll(row, (node) => node.className === "agent-review-target")[0]?.textContent ?? ""
const rowCheckboxes = (row) => findAll(row, (node) => node.className === "chat-review-check")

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
const geminiBatchCalls = (calls) =>
  geminiJson(calls.map(({ name, args }) => ({ functionCall: { name, args } })))

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

async function drain(ticks = 16) {
  for (let i = 0; i < ticks; i++) await tick()
}

async function waitForReviewCard(harness, expectedRows) {
  for (let i = 0; i < 400; i++) {
    if (harness.reviewCard() && harness.reviewRows().length === expectedRows) {
      await drain()
      return
    }
    await tick()
  }
  throw new Error(`Review card with ${expectedRows} rows did not render; status=${harness.status()}`)
}

const boxById = (page, boxId) => page.boxes.find((box) => box.id === boxId)

function snapshotPages(pages) {
  return structuredClone(pages.map((page) => ({ id: page.id, boxes: page.boxes })))
}

async function createHarness(t, { pages = createPage12Chapter() } = {}) {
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

  let currentIndex = 11
  const fetchCalls = []
  let fetchHandler = () => geminiText("Phản hồi")
  globalThis.fetch = (url, init) => {
    fetchCalls.push({ url, init })
    return fetchHandler(fetchCalls.length - 1, init)
  }

  const state = {
    pages,
    projectId: "project-1",
    pageId: "p12",
    selectedBoxIds: new Set(["b1", "b2", "b3"]),
    boxId: "b1",
  }
  const checkpoints = []
  const undoTokens = []
  const notifications = []
  const selectedPages = []
  let renderCount = 0

  // A functional undoAction spy: it records the exact token(s) passed and restores the box state
  // captured by the checkpoint with that token, like the editor's history stack does.
  const undoAction = (token) => {
    undoTokens.push(token)
    const entry = checkpoints.find((item) => item.token.id === token?.id)
    if (!entry) return false
    for (const savedPage of entry.snapshot.pages) {
      const livePage = state.pages.find((page) => page.id === savedPage.id)
      if (!livePage) continue
      for (const savedBox of savedPage.boxes) {
        const liveBox = livePage.boxes.find((box) => box.id === savedBox.id)
        if (liveBox) Object.assign(liveBox, structuredClone(savedBox))
      }
    }
    renderCount++
    return true
  }

  const { setupChat } = await import("../src/controllers/chat.js")
  const chat = setupChat({
    state,
    byId,
    checkpoint(snapshot, meta) {
      const token = { id: `edit-${checkpoints.length + 1}` }
      checkpoints.push({ snapshot, meta, token })
      return token
    },
    editorSnapshot: () => ({ pages: snapshotPages(state.pages) }),
    render() { renderCount++ },
    selectedPage: () => state.pages[currentIndex] ?? null,
    selectedIndex: () => currentIndex,
    selectPage(page) {
      const index = state.pages.indexOf(page)
      if (index >= 0) currentIndex = index
      state.pageId = page?.id ?? null
      selectedPages.push(page?.id)
    },
    projectBusy: () => false,
    commitLiveForm: () => {},
    readTranslationSettings: () => ({
      provider: "gemini",
      model: MODEL_ID,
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
    undoAction,
  })

  return {
    byId,
    chat,
    checkpoints,
    fetchCalls,
    notifications,
    pages,
    selectedPages,
    state,
    undoTokens,
    renderCount: () => renderCount,
    p12: () => pages.find((page) => page.id === "p12"),
    p13: () => pages.find((page) => page.id === "p13"),
    selectedPage: () => state.pages[currentIndex] ?? null,
    selectedIndex: () => currentIndex,
    switchPage(pageId) {
      const index = pages.findIndex((page) => page.id === pageId)
      assert.ok(index >= 0, `page ${pageId} must exist`)
      currentIndex = index
      state.pageId = pageId
      state.boxId = null
      state.selectedBoxIds = new Set()
    },
    setFetch(handler) { fetchHandler = handler },
    submit(text) {
      const input = byId("chat-input")
      if (text !== undefined) input.value = text
      byId("chat-form").onsubmit({ preventDefault() {} })
    },
    status: () => byId("chat-status").textContent,
    reviewCard() {
      return byClass(byId("chat-messages"), "chat-review-card").at(-1)
    },
    reviewRows() {
      const card = this.reviewCard()
      return card ? byClass(card, "chat-review-item") : []
    },
  }
}

// The simulated provider's first answer emits one update_box call per selected frame (b1, b2, b3)
// with shortened text and the box's UNCHANGED font size; the second answer is final prose.
function installShortenProvider(harness, { extraCalls = [] } = {}) {
  const calls = [
    { name: "update_box", args: { boxId: "b1", pageIndex: 12, text: SHORTENED.b1, size: 28 } },
    { name: "update_box", args: { boxId: "b2", pageIndex: 12, text: SHORTENED.b2, size: 24 } },
    { name: "update_box", args: { boxId: "b3", pageIndex: 12, text: SHORTENED.b3, size: 32 } },
    ...extraCalls,
  ]
  const providerCalls = []
  harness.setFetch((index) => {
    if (index === 0) {
      providerCalls.push(...calls)
      return geminiBatchCalls(calls)
    }
    return geminiText("Đã rút ngắn ba khung đã chọn, giữ nguyên cỡ chữ và xưng hô.")
  })
  return { calls, providerCalls }
}

test("page-12 fixture selects b1..b3 and the target bars name the frames, the scope and the model (F-8)", async (t) => {
  const harness = await createHarness(t)
  assert.equal(harness.pages.length, 13)
  assert.equal(harness.selectedPage().id, "p12")
  assert.equal(harness.selectedIndex(), 11)
  assert.deepEqual(harness.p12().boxes.map((box) => box.id), ["b1", "b2", "b3", "b4"])
  assert.equal(harness.p13().boxes.length, 1)
  assert.deepEqual([...harness.state.selectedBoxIds], ["b1", "b2", "b3"])

  // F-8 scope/model visibility (DELIBERATE CHANGE per docs/agent-contracts.md §10, flipped in
  // Phase 2 dock slice 2): the bars previously rendered only "Tr.12 · 12.png / 3 khung đã chọn" —
  // a page label plus a bare count, with no frame identities and no model (the model rode only on
  // the composer controls and the provider request URL). Now a multi-selection names the frames
  // themselves ("Khung 1, 2, 3" — the same 1-based names the review rows use), and the transcript
  // turn bar additionally names the model that will run the turn, appended last. The composer
  // context bar deliberately keeps no model part: the model already rides its own controls there,
  // and test/chat-controller.test.js pins that bar's exact parts. Expectations for the new keys
  // go through translate() so the pin holds both before and after the orchestrator commits the
  // locale strings (a missing key falls back to the key itself on both sides).
  const frameList = translate("vi", "agent.target.frameList", { list: "1, 2, 3" })
  const modelPart = translate("vi", "agent.target.model", {
    model: providerLabel({ provider: "gemini", model: MODEL_ID }, "badge"),
  })

  const targetBar = byClass(harness.byId("chat-panel"), "agent-context-target")[0]
  assert.ok(targetBar, "the composer context target bar is rendered")
  assert.equal(targetBar.title, `Tr.12 · 12.png / ${frameList}`)
  assert.deepEqual(targetBar.children.map((node) => node.textContent), ["Tr.12 · 12.png", frameList])
  assert.equal(targetBar["aria-label"], "Ngữ cảnh Agent")

  installShortenProvider(harness)
  harness.submit(SHORTEN_PROMPT)
  await waitForReviewCard(harness, 3)

  const turn = byClass(harness.byId("chat-messages"), "chat-turn").at(-1)
  const turnTarget = byClass(turn, "agent-turn-target")[0]
  assert.ok(turnTarget, "each transcript turn renders an agent-turn-target header")
  // Scalar properties only (textContent/title/length): a failing deepEqual on fake-DOM nodes hangs
  // the runner inspecting cyclic parentNode graphs.
  assert.equal(turnTarget.children.length, 3, "page + frame identities + model")
  assert.deepEqual(turnTarget.children.map((node) => node.textContent), ["Tr.12 · 12.png", frameList, modelPart])
  assert.equal(turnTarget.title, ["Tr.12 · 12.png", frameList, modelPart].join(" / "))
  assert.doesNotMatch(turnTarget.title, /b4|Khung 4|4 khung/, "the unselected fourth frame is never named")

  // The user bubble still carries only the prompt; the model name reaches the sender on the turn
  // bar itself and on the provider request URL, not inside the message text.
  const userBubble = byClass(harness.byId("chat-messages"), "chat-msg user").at(-1)
  assert.match(textOf(userBubble), new RegExp(SHORTEN_PROMPT))
  assert.doesNotMatch(textOf(userBubble), new RegExp(MODEL_ID))
  const requestUrl = String(harness.fetchCalls[0].url)
  assert.match(requestUrl, new RegExp(MODEL_ID.replace(".", "\\.")), "model travels on the provider request URL")
})

test("shorten proposals stage 3 text-only rows on b1..b3 with no live writes or checkpoints, plus honest overflow markers", async (t) => {
  const harness = await createHarness(t)
  const beforePages = snapshotPages(harness.pages)
  const image12 = harness.p12().image
  const { providerCalls } = installShortenProvider(harness)

  harness.submit(SHORTEN_PROMPT)
  await waitForReviewCard(harness, 3)

  // Provider made exactly two round trips: one batched tool response and one final text answer.
  assert.equal(harness.fetchCalls.length, 2)
  assert.deepEqual(providerCalls.map((call) => call.name), ["update_box", "update_box", "update_box"])
  assert.deepEqual(providerCalls.map((call) => call.args.boxId), ["b1", "b2", "b3"])
  assert.ok(providerCalls.every((call) => call.args.pageIndex === 12), "no tool call may target p13")
  assert.ok(!providerCalls.some((call) => call.args.boxId === "b4" || call.args.boxId === "p13-box"))
  const secondBody = String(harness.fetchCalls[1].init?.body ?? "")
  assert.equal(secondBody.split("functionResponse").length - 1, 3, "all three tool results go back to the model")

  // Nothing written to live pages, no history entry, no retarget of the editor's page.
  assert.deepEqual(snapshotPages(harness.pages), beforePages, "live state is untouched before apply")
  assert.equal(harness.checkpoints.length, 0, "no checkpoint before approval")
  assert.equal(harness.selectedPage().id, "p12")
  assert.equal(harness.p12().image, image12)

  const card = harness.reviewCard()
  assert.equal(byClass(card, "chat-badge")[0].textContent, "3 chờ duyệt")
  assert.equal(byClass(card, "agent-review-scope")[0].textContent, "3 thay đổi · 1 trang · 3 khung")
  const groups = byClass(card, "agent-review-group")
  assert.equal(groups.length, 1, "all proposals group under one page section")
  assert.equal(byClass(groups[0], "agent-review-group-title")[0].textContent, "Tr.12 · 12.png")

  const rows = harness.reviewRows()
  assert.deepEqual(rows.map((row) => row.dataset.status), ["pending", "pending", "pending"])
  assert.deepEqual(rows.map((row) => row.dataset.kind), ["modified", "modified", "modified"])
  const expected = [
    ["b1", ORIGINAL.b1, SHORTENED.b1, "Khung 1"],
    ["b2", ORIGINAL.b2, SHORTENED.b2, "Khung 2"],
    ["b3", ORIGINAL.b3, SHORTENED.b3, "Khung 3"],
  ]
  for (let i = 0; i < rows.length; i++) {
    const [, oldText, newText, frameLabel] = expected[i]
    assert.equal(reviewLabelText(rows[i]), `Tr.12 · Nội dung: ${oldText} → ${newText}`)
    assert.equal(reviewTargetText(rows[i]), `${frameLabel} · ${oldText}`)
    const checkbox = rowCheckboxes(rows[i])[0]
    assert.equal(checkbox.checked, true)
    assert.match(checkbox["aria-label"], new RegExp(frameLabel.replace(" ", "\\s*")))
    assert.ok(byClass(rows[i], "agent-diff")[0], "text rows render a word diff")
    // Font size unchanged in every proposal: size was passed unchanged so diffPages emits no size
    // row (3 rows total, all text), and no style category appears on any row.
    assert.doesNotMatch(reviewLabelText(rows[i]), /Cỡ chữ|Phông chữ/)
  }
  assert.deepEqual(
    byClass(card, "agent-review-cat").map((node) => node.textContent),
    [translate("vi", "agent.review.cat.text"), translate("vi", "agent.review.cat.text"), translate("vi", "agent.review.cat.text")],
  )

  // F-7 overflow marker (DELIBERATE CHANGE per docs/agent-contracts.md §10, flipped in Phase 2
  // dock slice 1): each dialogue-text proposal row now carries an overflow/fit indicator computed
  // from the STAGED after-text via textOverflows — previously rows showed only the old/new diff
  // with no measurement at all. This fake DOM has no canvas 2d context (getContext is missing),
  // so measurement is unavailable and every marker must show the honest "Not checked" state
  // rather than a fabricated fit result. The pin asserts scalar properties only: a failing
  // deepEqual on fake-DOM nodes hangs the runner inspecting cyclic parentNode graphs.
  for (const row of rows) {
    assert.deepEqual(row.children.map((node) => node.className), ["chat-review-check", "agent-review-main", "agent-review-row-actions"])
  }
  const markers = findAll(card, (node) => node.className === "agent-review-overflow")
  assert.equal(markers.length, 3, "each dialogue-text proposal row carries exactly one overflow marker")
  for (const marker of markers) {
    assert.equal(marker.hidden, false)
    assert.equal(marker.dataset.state, "unknown", "headless DOM cannot measure canvas text: honest not-checked state")
    assert.equal(marker.textContent, translate("vi", "agent.review.overflow.unknown"))
  }
})

test("keep two drop one applies exactly two boxes in one checkpoint and one undo restores exactly those two", async (t) => {
  const harness = await createHarness(t)
  const original = snapshotPages(harness.pages)
  installShortenProvider(harness)
  harness.submit(SHORTEN_PROMPT)
  await waitForReviewCard(harness, 3)

  const card = harness.reviewCard()
  const rows = harness.reviewRows()
  // Drop b3's row using the review card's per-row reject icon button.
  byAriaLabel(rows[2], "Từ chối thay đổi này")[0].click()

  assert.equal(rows[2].dataset.status, "rejected")
  assert.equal(rowCheckboxes(rows[2])[0].checked, false)
  assert.deepEqual(snapshotPages(harness.pages), original, "rejecting alone writes nothing to live pages")
  assert.equal(harness.checkpoints.length, 0)

  // Two kept text edits are below reviewConfirmThreshold (20) and non-deleting, so "Áp dụng mục đã
  // chọn" applies immediately on ONE click without opening the extra confirm bar.
  const applyButton = byButtonLabel(card, "Áp dụng mục đã chọn")[0]
  assert.equal(applyButton.disabled, false)
  applyButton.click()

  assert.equal(byClass(card, "agent-review-confirm")[0].hidden, true, "single apply confirmation is enough")
  assert.equal(harness.checkpoints.length, 1, "the kept pair lands as exactly one checkpoint")
  assert.equal(harness.checkpoints[0].meta.kind, "ai")
  assert.equal(harness.checkpoints[0].meta.label, "Chấp nhận 2 thay đổi từ Trợ lý AI")

  const p12 = harness.p12()
  const p13 = harness.p13()
  assert.equal(boxById(p12, "b1").text, SHORTENED.b1)
  assert.equal(boxById(p12, "b2").text, SHORTENED.b2)
  assert.equal(boxById(p12, "b3").text, ORIGINAL.b3, "the dropped box stays at its original text")
  assert.equal(boxById(p12, "b4").text, ORIGINAL.b4, "the unselected fourth frame is untouched")
  assert.equal(boxById(p13, "p13-box").text, ORIGINAL.p13box, "p13 is untouched")
  for (const [index, page] of harness.pages.entries()) {
    for (let b = 0; b < page.boxes.length; b++) {
      const liveBox = page.boxes[b]
      const origBox = original[index].boxes[b]
      assert.equal(liveBox.size, origBox.size, `size unchanged on ${liveBox.id}`)
      assert.equal(liveBox.font, origBox.font, `font unchanged on ${liveBox.id}`)
      assert.equal(liveBox.color, origBox.color, `color unchanged on ${liveBox.id}`)
      assert.equal(liveBox.align, origBox.align, `align unchanged on ${liveBox.id}`)
    }
  }
  assert.deepEqual(rows.map((row) => row.dataset.status), ["applied", "applied", "rejected"])
  assert.equal(byClass(card, "chat-badge")[0].textContent, "2 áp dụng · 1 từ chối")

  // One undo through the review card's undo button.
  const undoButton = byButtonLabel(card, "Hoàn tác")[0]
  assert.equal(undoButton.hidden, false)
  undoButton.click()

  assert.deepEqual(harness.undoTokens, [{ id: "edit-1" }], "undoAction was called once with the batch token")
  assert.deepEqual(snapshotPages(harness.pages), original, "both applied boxes restored to exact original state and nothing else changed")
  assert.deepEqual(rows.map((row) => row.dataset.status), ["pending", "pending", "rejected"], "only the two undone rows reopen")
  assert.equal(card.dataset.state, "undone")
  assert.equal(undoButton.hidden, true)
  assert.equal(harness.checkpoints.length, 1, "undo consumes editor history rather than creating a new checkpoint")
})

test("switching selectedPage() to p13 before applying does not retarget the batch off p12", async (t) => {
  const harness = await createHarness(t)
  const original = snapshotPages(harness.pages)
  installShortenProvider(harness)
  harness.submit(SHORTEN_PROMPT)
  await waitForReviewCard(harness, 3)

  harness.switchPage("p13")
  assert.equal(harness.selectedPage().id, "p13")
  assert.equal(harness.selectedIndex(), 12)
  assert.deepEqual(snapshotPages(harness.pages), original, "switching pages itself writes nothing")

  byButtonLabel(harness.reviewCard(), "Áp dụng mục đã chọn")[0].click()

  // Current behavior satisfies the contract §2/§10 target here: applyAcceptedChanges resolves each
  // change by change.pageId inside state.pages (and session.matchesPage pins page.image identity),
  // so the apply lands on origin page p12, not the newly selected p13.
  const p12 = harness.p12()
  assert.equal(boxById(p12, "b1").text, SHORTENED.b1)
  assert.equal(boxById(p12, "b2").text, SHORTENED.b2)
  assert.equal(boxById(p12, "b3").text, SHORTENED.b3)
  assert.equal(boxById(p12, "b4").text, ORIGINAL.b4)
  assert.equal(boxById(harness.p13(), "p13-box").text, ORIGINAL.p13box)
  for (let b = 0; b < 4; b++) {
    assert.equal(p12.boxes[b].size, original[11].boxes[b].size)
    assert.equal(p12.boxes[b].font, original[11].boxes[b].font)
  }
  assert.equal(harness.checkpoints.length, 1)
  assert.equal(harness.checkpoints[0].meta.label, "Chấp nhận 3 thay đổi từ Trợ lý AI")
  assert.deepEqual(harness.reviewRows().map((row) => row.dataset.status), ["applied", "applied", "applied"])
})

test("persistent review strip summarizes open work at the composer boundary and View changes expands the card", async (t) => {
  const harness = await createHarness(t)
  installShortenProvider(harness)
  harness.submit(SHORTEN_PROMPT)
  await waitForReviewCard(harness, 3)

  const panel = harness.byId("chat-panel")
  const strip = byClass(panel, "agent-review-strip")[0]
  assert.ok(strip, "the persistent strip is wired at the chat-log/composer boundary")
  assert.equal(strip.hidden, false, "the strip appears while review work is open")

  // The full card hides behind the strip until the reader asks for the detail view.
  const card = harness.reviewCard()
  assert.equal(card.hidden, true, "a card with open work is collapsed behind the strip")

  // Headless DOM: canvas measurement is unavailable, so the strip says "not checked" instead of
  // claiming an overflow count it did not measure (F-7 honesty).
  const summary = byClass(strip, "agent-review-strip-summary")[0]
  assert.equal(summary.textContent, translate("vi", "agent.review.strip.summary", { count: 3 }))
  const notes = byClass(strip, "agent-review-strip-note")
  assert.equal(notes.length, 1)
  assert.equal(notes[0].dataset.state, "unknown")
  assert.equal(notes[0].textContent, translate("vi", "agent.review.overflow.unknown"))

  // "View changes" expands the full card inline in the timeline.
  const viewBtn = findAll(strip, (node) => node.tagName === "BUTTON")[0]
  assert.equal(viewBtn.textContent, translate("vi", "agent.review.strip.view"))
  viewBtn.click()
  assert.equal(card.hidden, false, "View changes expands the full card")

  // Resolving every row hides the strip; the resolved card shows inline as the timeline record.
  byButtonLabel(card, "Từ chối tất cả")[0].click()
  assert.deepEqual(harness.reviewRows().map((row) => row.dataset.status), ["rejected", "rejected", "rejected"])
  assert.equal(strip.hidden, true, "the strip appears only while review work exists")
  assert.equal(card.hidden, false, "a resolved card shows inline as the record of what was decided")
})
