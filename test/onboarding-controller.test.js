import assert from "node:assert/strict"
import test from "node:test"
import { setupOnboarding } from "../src/controllers/onboarding.js"
import { onboardingStorageKey } from "../src/onboarding-progress.js"

function fixture(t) {
  const nodes = new Map()
  const saved = new Map()
  const state = { pages: [], practiceMode: false }
  let locale = "vi"
  let controller
  const doc = { activeElement: null, createElement: () => element() }
  function element() {
    const listeners = new Map()
    return {
      children: [],
      hidden: false,
      value: "",
      isConnected: true,
      get childElementCount() { return this.children.length },
      append(...children) { this.children.push(...children) },
      replaceChildren(...children) { this.children = children; this.textContent = "" },
      setAttribute() {},
      addEventListener(type, listener) { listeners.set(type, listener) },
      focus() { doc.activeElement = this },
      showModal() { this.open = true },
      close() { this.open = false; listeners.get("close")?.() },
    }
  }
  const byId = (id) => {
    if (!nodes.has(id)) nodes.set(id, element())
    return nodes.get(id)
  }
  for (const [name, value] of Object.entries({
    document: doc,
    Option: class { constructor(text, value) { Object.assign(this, { text, value }) } },
    localStorage: { getItem: (key) => saved.get(key), setItem: (key, value) => saved.set(key, value) },
  })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, name)
    Object.defineProperty(globalThis, name, { configurable: true, value })
    t.after(() => {
      if (previous) Object.defineProperty(globalThis, name, previous)
      else Reflect.deleteProperty(globalThis, name)
    })
  }
  controller = setupOnboarding({
    byId, state, locale: () => locale, t: (key) => key,
    selectedPage: () => state.pages[0], selectedBox: () => null,
    status: assert.fail,
    projects: { practice: {
      start: async () => {
        state.pages = [{ boxes: [{}, { id: "sample" }] }]
        state.practiceMode = true
        controller.projectSwitched("practice")
      },
      exit: async () => {
        state.pages = []
        state.practiceMode = false
        controller.projectSwitched("practice-exit")
      },
    } },
  })
  return {
    byId, doc, state, controller, setLocale: (value) => { locale = value },
    progress: () => JSON.parse(saved.get(onboardingStorageKey)),
  }
}

test("learning search matches unaccented Vietnamese across paths and articles", async (t) => {
  const { byId, doc } = fixture(t)
  byId("empty-learning").focus()
  await byId("empty-learning").onclick()
  const list = byId("learning-list")
  const allTitles = list.children.map(({ textContent }) => textContent)
  const search = byId("learning-search")
  search.value = "truyen mau"
  search.oninput()
  const titles = () => list.children.map(({ textContent }) => textContent)
  assert.ok(titles().includes("Trang đầu tiên với truyện mẫu"))
  assert.ok(titles().includes("Thực hành với truyện mẫu"))
  assert.ok(titles().length < allTitles.length)
  search.value = "not a learning topic"
  search.oninput()
  assert.equal(list.childElementCount, 0)
  assert.equal(list.textContent, "learn.noResults")
  byId("learning-close").onclick()
  assert.equal(doc.activeElement, byId("empty-learning"))
})

test("learning reset clears preferences and preserves the current locale", async (t) => {
  const { byId, controller, setLocale, progress } = fixture(t)
  await byId("chat-learning").onclick()
  assert.equal(progress().article, "agent-permissions")
  byId("learning-goal").onchange({ target: { value: "agent" } })
  byId("learning-level").onchange({ target: { value: "experienced" } })
  byId("learning-tips").onchange({ target: { checked: false } })
  assert.equal(progress().tips, false)
  setLocale("ja")
  await controller.renderLocale()
  const beforeReset = byId("learning-list").children[0].textContent
  byId("learning-reset").onclick()
  assert.match(beforeReset, /エージェント|Agent/)
  assert.equal(progress().article, null)
  assert.equal(progress().goal, null)
  assert.equal(progress().level, null)
  assert.equal(byId("learning-tips").checked, true)
})

test("practice shows its toolbar only during the sample session", async (t) => {
  const { byId, state, progress, controller } = fixture(t)
  assert.equal(byId("practice-bar").hidden, true)
  await byId("empty-practice").onclick()
  assert.equal(state.practiceMode, true)
  assert.equal(byId("practice-bar").hidden, false)
  assert.equal(byId("undo-learning-tip").hidden, true)
  await byId("practice-exit").onclick()
  assert.equal(byId("practice-bar").hidden, true)
  state.pages = [{ boxes: [] }]
  controller.sync()
  assert.equal(byId("undo-learning-tip").hidden, false)
  state.pages[0].boxes.push({ id: "existing" })
  controller.sync()
  assert.equal(byId("undo-learning-tip").hidden, true)
  state.pages[0].boxes.length = 0
  controller.sync()
  byId("dismiss-learning-tip").onclick()
  assert.equal(byId("undo-learning-tip").hidden, true)
  assert.deepEqual(progress().dismissed, ["first-page"])
})
