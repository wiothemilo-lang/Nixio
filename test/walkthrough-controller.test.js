import assert from "node:assert/strict"
import test from "node:test"
import { createWalkthrough } from "../src/controllers/walkthrough.js"

const rect = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height })

function events() {
  const listeners = new Map()
  return {
    addEventListener(type, listener, capture) {
      listeners.set(type, [...listeners.get(type) ?? [], { listener, capture }])
    },
    removeEventListener(type, listener, capture) {
      listeners.set(type, listeners.get(type).filter((entry) => entry.listener !== listener || entry.capture !== capture))
    },
    emit(type, properties = {}) {
      const event = {
        defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true },
        stopPropagation() {},
        ...properties,
      }
      for (const { listener } of listeners.get(type) ?? []) listener(event)
      return event
    },
    listenerCount: () => [...listeners.values()].reduce((total, group) => total + group.length, 0),
  }
}

function fixture() {
  const frames = new Map()
  const observers = []
  const progress = []
  const targets = new Map()
  const state = {}
  let sequence = 0
  let locale = "vi"
  const makeElement = (tag) => ({
    ...events(),
    tag,
    style: {},
    dataset: {},
    attributes: new Map(),
    children: [],
    rect: rect(50, 40, 30, 20),
    overflowX: "visible",
    overflowY: "visible",
    visibility: "visible",
    clientLeft: 0,
    clientTop: 0,
    scrollCalls: 0,
    setAttribute(name, value) { this.attributes.set(name, value) },
    getAttribute(name) { return this.attributes.get(name) ?? null },
    removeAttribute(name) { this.attributes.delete(name) },
    append(...elements) {
      this.children.push(...elements)
      for (const element of elements) element.parentElement = this
    },
    remove() {
      this.parentElement.children = this.parentElement.children.filter((element) => element !== this)
      this.parentElement = null
    },
    get isConnected() { return this === doc.body || Boolean(this.parentElement?.isConnected) },
    get clientWidth() { return this.rect.width },
    get clientHeight() { return this.rect.height },
    getBoundingClientRect() {
      if (this.tag === "section") return rect(0, 0, Math.min(336, parseFloat(this.style.maxWidth)), 200)
      return this.rect
    },
    getClientRects() { return this.closest("[hidden]") ? [] : [this.getBoundingClientRect()] },
    focus() { doc.activeElement = this },
    matches(selector) {
      if (selector === ":disabled") return Boolean(this.disabled)
      return selector.split(", ").includes(this.tag)
    },
    contains(child) { return child === this || this.children.some((element) => element.contains(child)) },
    closest() {
      for (let node = this; node; node = node.parentElement) {
        if (node.hidden || node.inert || node.getAttribute("aria-hidden") === "true") return node
      }
      return null
    },
    querySelectorAll(selector) {
      return this.children.flatMap((child) => [
        ...(child.matches(selector) ? [child] : []),
        ...child.querySelectorAll(selector),
      ])
    },
    scrollIntoView(options) {
      this.scrollCalls += 1
      assert.equal(options.block, "nearest")
      this.onScroll?.()
    },
  })
  const win = {
    ...events(),
    innerWidth: 1366,
    innerHeight: 768,
    visualViewport: { ...events() },
    getComputedStyle: (element) => element,
    requestAnimationFrame(callback) {
      frames.set(++sequence, callback)
      return sequence
    },
    cancelAnimationFrame: (id) => frames.delete(id),
    ResizeObserver: class {
      constructor(callback) {
        this.schedule = callback
        this.targets = new Set()
        observers.push(this)
      }
      observe(target) { this.targets.add(target) }
      unobserve(target) { this.targets.delete(target) }
      disconnect() { this.targets.clear() }
    },
  }
  const doc = {
    body: makeElement("body"),
    documentElement: {},
    createElement: makeElement,
    querySelector: () => doc.dialog,
    defaultView: win,
  }
  const origin = makeElement("button")
  doc.body.append(origin)
  origin.focus()
  const walkthrough = createWalkthrough({
    document: doc,
    t: (key, params) => params ? `${locale}: ${params.current}/${params.total}` : `${locale}: ${key}`,
    resolveTarget: (id) => targets.get(id),
    getState: () => state,
    onProgress: (entry) => progress.push(entry),
  })
  const addTarget = (id, tag = "button", parent = doc.body) => {
    const element = makeElement(tag)
    parent.append(element)
    targets.set(id, element)
    return element
  }
  const find = (predicate, node = doc.body) => {
    if (predicate(node)) return node
    for (const child of node.children) {
      const match = find(predicate, child)
      if (match) return match
    }
  }
  return {
    walkthrough, progress, frames, observers, addTarget, origin, state, doc, win,
    flush() {
      for (const [id, callback] of [...frames]) {
        frames.delete(id)
        callback()
      }
    },
    setLocale(value) { locale = value },
    element: (className) => find((element) => element.className?.split(" ").includes(className)),
    button: (key) => find((element) => element.tag === "button" && element.textContent === `${locale}: walkthrough.${key}`),
  }
}

const overview = { id: "overview", titleKey: "overview.title", descriptionKey: "overview.body", target: "workspace" }
const edit = {
  id: "edit", title: "Edit text", description: "Type a translation.", target: "editor",
  required: (state) => state.boxSelected,
  complete: (event, state) => event.kind === "edit" && event.page === state.activePage,
  validate: (state) => Boolean(state.translation?.trim()),
}
const saved = {
  id: "saved", title: "Save the project", description: "Save changes.",
  complete: (event) => event.kind === "saved" && event.success,
}
const tutorial = { id: "first-page", steps: [overview, edit, saved] }

test("starts on the live target, follows keyboard navigation, and restores focus on Escape", () => {
  const f = fixture()
  const workspace = f.addTarget("workspace")
  f.walkthrough.start(tutorial)
  f.flush()
  assert.deepEqual(f.progress, [{ tutorialId: "first-page", stepId: "overview", status: "active" }])
  const panel = f.element("walkthrough-panel")
  assert.equal(panel.getAttribute("aria-label"), "vi: walkthrough.label: vi: overview.title")
  assert.equal(f.doc.activeElement, panel)
  assert.equal(f.button("previous").disabled, true)
  assert.equal(f.element("walkthrough-spotlight").style.left, "46px")
  f.button("focusTarget").emit("click")
  assert.equal(f.doc.activeElement, workspace)
  assert.equal(panel.emit("keydown", { key: "ArrowRight" }).defaultPrevented, true)
  assert.equal(f.progress.at(-1).stepId, "edit")
  assert.equal(panel.emit("keydown", { key: "ArrowLeft" }).defaultPrevented, true)
  assert.equal(f.progress.at(-1).stepId, "overview")
  panel.focus()
  assert.equal(panel.emit("keydown", { key: "Escape" }).defaultPrevented, true)
  assert.equal(f.progress.at(-1).status, "paused")
  assert.equal(f.element("walkthrough"), undefined)
  assert.equal(f.doc.activeElement, f.origin)
})

test("advances only after successful actions validated against current application state", () => {
  const f = fixture()
  const editor = f.addTarget("editor", "textarea")
  f.walkthrough.start(tutorial, { stepId: "edit" })
  assert.equal(f.walkthrough.next(), false)
  assert.equal(f.walkthrough.record({ kind: "edit", page: "first" }), false)
  Object.assign(f.state, { boxSelected: true, activePage: "second", translation: " " })
  assert.equal(f.walkthrough.record({ kind: "edit", page: "second" }), false)
  f.state.translation = "Hello"
  assert.equal(f.walkthrough.record({ kind: "edit", page: "first" }), false)
  editor.focus()
  assert.equal(f.walkthrough.record({ kind: "edit", page: "second" }), true)
  assert.equal(f.doc.activeElement, editor)
  assert.equal(f.progress.at(-1).stepId, "saved")
  assert.equal(f.walkthrough.record({ kind: "saved", success: false }), false)
  assert.equal(f.walkthrough.previous(), true)
  f.state.translation = ""
  f.walkthrough.refresh()
  assert.equal(f.button("next").disabled, true)
  f.state.translation = "Hello"
  f.walkthrough.refresh()
  assert.equal(f.walkthrough.next(), true)
  assert.equal(f.walkthrough.record({ kind: "saved", success: true }), true)
  assert.equal(f.progress.at(-1).status, "completed")
  assert.equal(f.doc.activeElement, editor)
  assert.equal(f.walkthrough.record({ kind: "saved", success: true }), false)
})

test("pauses, resumes, skips and restarts with only active listeners and observers", () => {
  const f = fixture()
  f.addTarget("workspace")
  for (let run = 0; run < 3; run += 1) {
    f.walkthrough.start(tutorial, { stepId: "edit" })
    f.flush()
    assert.equal(f.win.listenerCount(), 3)
    assert.equal(f.win.visualViewport.listenerCount(), 2)
    f.walkthrough.pause()
    assert.equal(f.win.listenerCount(), 0)
    assert.equal(f.win.visualViewport.listenerCount(), 0)
    assert.equal(f.frames.size, 0)
    assert.equal(f.observers.at(-1).targets.size, 0)
    assert.equal(f.walkthrough.resume(), true)
    assert.equal(f.progress.at(-1).stepId, "edit")
    assert.equal(f.walkthrough.restart(), true)
    assert.equal(f.progress.at(-1).stepId, "overview")
    assert.equal(f.win.listenerCount(), 3)
    f.doc.dialog = {}
    assert.equal(f.win.emit("keydown", { key: "Escape" }).defaultPrevented, false)
    f.doc.dialog = undefined
    assert.equal(f.walkthrough.skip(), true)
    assert.equal(f.progress.at(-1).status, "skipped")
    assert.equal(f.walkthrough.resume(), false)
    assert.equal(f.frames.size, 0)
  }
  f.walkthrough.start(tutorial, { stepId: "no-longer-present" })
  assert.equal(f.progress.at(-1).stepId, "overview")
  f.walkthrough.destroy()
  assert.equal(f.walkthrough.restart(), false)
  assert.equal(f.win.listenerCount(), 0)
})

test("restarting can recognize existing state only when an action explicitly opts in", () => {
  const f = fixture()
  const alreadyOpen = {
    ...overview,
    complete: (event) => event.kind === "opened",
    satisfied: (state) => Boolean(state.isOpen),
  }
  const practice = { id: "practice", steps: [alreadyOpen, edit] }
  f.walkthrough.start(practice)
  assert.equal(f.walkthrough.next(), false)
  f.state.isOpen = true
  f.walkthrough.restart()
  assert.equal(f.walkthrough.next(), true)
  Object.assign(f.state, { boxSelected: true, translation: "Hello" })
  assert.equal(f.walkthrough.next(), false)
})

test("repositions on resize and scroll, with no dimming for a hidden or missing target", () => {
  const f = fixture()
  const side = f.addTarget("side", "aside")
  side.rect = rect(5, 30, 200, 260)
  side.overflowY = "auto"
  const workspace = f.addTarget("workspace", "button", side)
  workspace.rect = rect(20, 345, 40, 24)
  workspace.onScroll = () => { workspace.rect = rect(20, 246, 40, 24) }
  side.hidden = true
  f.walkthrough.start(tutorial)
  f.flush()
  const panel = f.element("walkthrough-panel")
  assert.equal(f.element("walkthrough-spotlight").hidden, true)
  assert.equal(f.element("walkthrough-fallback").textContent, "vi: walkthrough.unavailable")
  assert.equal(workspace.scrollCalls, 0)
  side.hidden = false
  f.observers.at(-1).schedule()
  f.flush()
  assert.equal(f.element("walkthrough-spotlight").hidden, false)
  assert.equal(workspace.scrollCalls, 1)
  assert.equal(f.element("walkthrough-fallback").hidden, true)
  assert.deepEqual([panel.style.left, panel.style.top], ["12px", "286px"])
  Object.assign(f.win.visualViewport, { width: 360, height: 360, offsetTop: 6, offsetLeft: 8 })
  f.win.emit("resize")
  f.win.emit("scroll")
  assert.equal(f.frames.size, 1)
  f.flush()
  assert.equal(panel.style.maxWidth, "336px")
  assert.deepEqual([panel.style.left, panel.style.top], ["20px", "30px"])
  assert.equal(workspace.scrollCalls, 1)
  workspace.remove()
  f.walkthrough.refresh()
  f.flush()
  assert.equal(f.element("walkthrough-spotlight").hidden, true)
  assert.equal(f.element("walkthrough-fallback").hidden, false)
})

test("can rerender active locale text and runs preparation only when requested", async () => {
  const f = fixture()
  let preparations = 0
  const step = {
    ...overview,
    fallbackKey: "overview.fallback",
    prepare: {
      label: "Open the workspace",
      run: async () => {
        preparations += 1
        if (preparations === 1) throw new Error("Unavailable")
        f.addTarget("workspace")
      },
    },
    illustration: { src: "example.svg", altKey: "overview.alt" },
  }
  f.walkthrough.start({ ...tutorial, steps: [step, edit] })
  f.flush()
  assert.equal(preparations, 0)
  assert.equal(f.element("walkthrough-fallback").textContent, "vi: overview.fallback")
  assert.equal(f.element("walkthrough-illustration").getAttribute("src"), "example.svg")
  f.setLocale("ja")
  f.walkthrough.refresh({ ...tutorial, steps: [{ ...step, description: "説明", descriptionKey: undefined }, edit] })
  f.flush()
  assert.equal(f.element("walkthrough-fallback").textContent, "ja: overview.fallback")
  assert.equal(f.element("walkthrough-illustration").alt, "ja: overview.alt")
  assert.equal(f.element("walkthrough-panel").children.find((element) => element.textContent === "説明").tag, "p")
  const prepare = f.element("walkthrough-actions").children[0]
  prepare.emit("click")
  await Promise.resolve()
  assert.equal(f.element("walkthrough-error").textContent, "ja: walkthrough.prepareFailed")
  prepare.emit("click")
  await Promise.resolve()
  f.flush()
  assert.equal(preparations, 2)
  assert.equal(f.element("walkthrough-error").hidden, true)
  assert.equal(f.element("walkthrough-spotlight").hidden, false)
  f.walkthrough.next()
  assert.equal(f.element("walkthrough-illustration").getAttribute("src"), null)
})
