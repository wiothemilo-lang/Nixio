import assert from "node:assert/strict"
import test from "node:test"
import { setupAgentPreview } from "../src/controllers/agent-preview.js"

const messages = {
  "agent.preview.title": "Visual change preview",
  "agent.preview.current": "Current",
  "agent.preview.proposed": "Proposed",
  "agent.preview.close": "Close",
  "agent.preview.loading": "Preparing preview…",
  "agent.preview.failed": "Unable to prepare preview.",
}

function fakeDocument() {
  const doc = { activeElement: null, created: [] }
  doc.createElement = (tag) => {
    const attributes = new Map()
    const listeners = new Map()
    const element = {
      tagName: tag.toUpperCase(),
      children: [],
      parentElement: null,
      hidden: false,
      open: false,
      textContent: "",
      width: 300,
      height: 150,
      setAttribute(name, value) { attributes.set(name, String(value)) },
      getAttribute(name) { return attributes.get(name) ?? null },
      append(...children) {
        for (const child of children) {
          child.parentElement = element
          element.children.push(child)
        }
      },
      remove() {
        if (element.parentElement) {
          element.parentElement.children = element.parentElement.children.filter((child) => child !== element)
          element.parentElement = null
        }
      },
      addEventListener(name, listener) {
        if (!listeners.has(name)) listeners.set(name, [])
        listeners.get(name).push(listener)
      },
      fire(type) {
        const event = { type, defaultPrevented: false, preventDefault() { event.defaultPrevented = true } }
        for (const listener of listeners.get(type) ?? []) listener(event)
        return event
      },
      showModal() { element.open = true },
      close() {
        element.open = false
        element.fire("close")
      },
      focus() { doc.activeElement = element },
      get isConnected() {
        for (let parent = element; parent; parent = parent.parentElement) {
          if (parent === doc.body) return true
        }
        return false
      },
    }
    doc.created.push(element)
    return element
  }
  doc.body = doc.createElement("body")
  doc.getElementById = (id) => doc.created.find((element) => element.id === id && element.isConnected) ?? null
  return doc
}

function fixture(renderer) {
  const doc = fakeDocument()
  const opener = doc.createElement("button")
  doc.body.append(opener)
  opener.focus()
  const calls = []
  const image = Object.freeze({ naturalWidth: 1200, naturalHeight: 1800 })
  const page = Object.freeze({ id: "page", name: "current", image, boxes: Object.freeze([]) })
  const proposedPage = Object.freeze({ ...page, name: "proposed" })
  const state = { busy: false, projectId: "project" }
  const controller = setupAgentPreview({
    byId: (id) => doc.getElementById(id),
    document: doc,
    t: (key) => messages[key],
    projectBusy: () => state.busy,
    currentProjectId: () => state.projectId,
    drawPage(canvas, target) {
      calls.push({ canvas, page: target })
      canvas.width = image.naturalWidth
      canvas.height = image.naturalHeight
      canvas.painted = target.name
      return renderer?.(canvas, target) ?? null
    },
  })
  const request = { projectId: "project", page, proposedPage }
  return {
    doc, opener, state, calls, controller, request,
    open: () => controller.open(request),
    get ui() {
      const dialog = doc.getElementById("agent-preview")
      if (!dialog) return null
      const [header, target, controls, status, canvas] = dialog.children
      const [heading, closeButton] = header.children
      return { dialog, heading, target, status, canvas, closeButton, current: controls.children[0], proposed: controls.children[1] }
    },
  }
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

const settle = () => new Promise((resolve) => setImmediate(resolve))

test("preview opens a localized modal with the supplied proposed page and one shared canvas", () => {
  const f = fixture()
  assert.equal(f.open(), true)
  const { ui } = f
  assert.equal(ui.dialog.parentElement, f.doc.body)
  assert.equal(ui.dialog.open, true)
  assert.equal(ui.dialog.getAttribute("aria-modal"), "true")
  assert.equal(ui.dialog.getAttribute("aria-labelledby"), ui.heading.id)
  assert.equal(ui.dialog.getAttribute("aria-describedby"), ui.target.id)
  assert.equal(ui.target.textContent, f.request.page.name)
  assert.equal(ui.heading.textContent, messages["agent.preview.title"])
  assert.equal(ui.current.textContent, messages["agent.preview.current"])
  assert.equal(ui.proposed.textContent, messages["agent.preview.proposed"])
  assert.equal(ui.closeButton.textContent, messages["agent.preview.close"])
  assert.equal(ui.canvas.getAttribute("role"), "img")
  assert.equal(ui.canvas.getAttribute("aria-label"), messages["agent.preview.proposed"])
  assert.equal(ui.canvas.getAttribute("data-i18n-aria-label"), "agent.preview.proposed")
  assert.equal(ui.proposed.getAttribute("aria-pressed"), "true")
  assert.equal(ui.current.getAttribute("aria-pressed"), "false")
  assert.equal(f.doc.activeElement, ui.proposed)
  assert.equal(ui.status.hidden, true)
  assert.equal(ui.canvas.hidden, false)
  assert.equal(ui.dialog.getAttribute("aria-busy"), "false")
  assert.equal(f.doc.created.filter((element) => element.tagName === "CANVAS").length, 1)
  assert.equal(f.calls[0].page, f.request.proposedPage)
  assert.equal(f.calls[0].page.image, f.request.page.image)
  f.controller.close()
})

test("current and proposed switches render supplied page references without cloning assets or allocating canvases", () => {
  const f = fixture()
  f.open()
  const { ui } = f
  ui.current.fire("click")
  assert.equal(ui.canvas.painted, "current")
  assert.equal(ui.canvas.getAttribute("aria-label"), messages["agent.preview.current"])
  assert.equal(ui.current.getAttribute("aria-pressed"), "true")
  assert.equal(ui.proposed.getAttribute("aria-pressed"), "false")
  ui.proposed.fire("click")
  assert.equal(ui.canvas.painted, "proposed")
  assert.deepEqual(f.calls.map((call) => call.page), [f.request.proposedPage, f.request.page, f.request.proposedPage])
  assert.ok(f.calls.every((call) => call.canvas === ui.canvas))
  assert.equal(f.doc.created.filter((element) => element.tagName === "CANVAS").length, 1)
  f.controller.close()
})

test("busy projects, mismatched projects and missing page snapshots cannot open a preview", () => {
  const f = fixture()
  f.state.busy = true
  assert.equal(f.open(), false)
  f.state.busy = false
  f.state.projectId = "different-project"
  assert.equal(f.open(), false)
  f.state.projectId = "project"
  assert.equal(f.controller.open({ ...f.request, page: null }), false)
  assert.equal(f.controller.open({ ...f.request, proposedPage: null }), false)
  assert.equal(f.controller.open({ ...f.request, projectId: "" }), false)
  assert.equal(f.calls.length, 0)
  assert.equal(f.ui, null)
  assert.equal(f.doc.created.filter((element) => element.tagName === "CANVAS").length, 0)
})

test("pending cleanup shows localized loading and repaints once cleanup has completed", async () => {
  const pending = deferred()
  let complete = false
  const f = fixture(() => complete ? null : pending.promise)
  f.open()
  const { ui } = f
  assert.equal(ui.canvas.hidden, true)
  assert.equal(ui.status.hidden, false)
  assert.equal(ui.status.textContent, messages["agent.preview.loading"])
  assert.equal(ui.status.getAttribute("role"), "status")
  assert.equal(ui.status.getAttribute("aria-live"), "polite")
  assert.equal(ui.dialog.getAttribute("aria-busy"), "true")
  complete = true
  pending.resolve()
  await settle()
  assert.equal(f.calls.length, 2)
  assert.equal(f.calls[1].page, f.request.proposedPage)
  assert.equal(ui.canvas.hidden, false)
  assert.equal(ui.status.hidden, true)
  assert.equal(ui.dialog.getAttribute("aria-busy"), "false")
  f.controller.close()
})

test("a stale pending render cannot redraw or change the selected preview after rapid switches", async () => {
  const pending = deferred()
  const f = fixture((_canvas, page) => page.name === "proposed" ? pending.promise : null)
  f.open()
  const { ui } = f
  ui.current.fire("click")
  ui.proposed.fire("click")
  ui.current.fire("click")
  const count = f.calls.length
  pending.resolve()
  await settle()
  assert.equal(f.calls.length, count)
  assert.equal(ui.canvas.painted, "current")
  assert.equal(ui.current.getAttribute("aria-pressed"), "true")
  assert.equal(ui.canvas.hidden, false)
  assert.equal(ui.status.hidden, true)
  f.controller.close()
})

test("closing a pending preview releases its canvas, removes the dialog and restores focus without repainting", async () => {
  const pending = deferred()
  const f = fixture(() => pending.promise)
  f.open()
  const { ui } = f
  f.controller.close()
  assert.equal(ui.dialog.open, false)
  assert.equal(ui.dialog.isConnected, false)
  assert.equal(ui.canvas.width, 1)
  assert.equal(ui.canvas.height, 1)
  assert.equal(f.doc.activeElement, f.opener)
  assert.equal(f.ui, null)
  pending.resolve()
  await settle()
  assert.equal(f.calls.length, 1)
  assert.equal(ui.canvas.width, 1)
  assert.equal(ui.canvas.height, 1)
  f.controller.close()
})

test("a pending render from a closed dialog cannot update a reopened preview", async () => {
  const pending = deferred()
  let waiting = true
  const f = fixture(() => waiting ? pending.promise : null)
  f.open()
  const old = f.ui
  f.controller.close()
  waiting = false
  f.open()
  const current = f.ui
  pending.reject(new Error("private native path"))
  await settle()
  assert.equal(f.calls.length, 2)
  assert.notEqual(old.canvas, current.canvas)
  assert.equal(old.canvas.width, 1)
  assert.equal(current.canvas.width, 1200)
  assert.equal(current.canvas.hidden, false)
  assert.equal(current.status.hidden, true)
  assert.equal(current.dialog.open, true)
  old.dialog.fire("close")
  assert.equal(current.dialog.open, true)
  f.controller.close()
})

test("synchronous rendering failures show only localized failure text and release incomplete pixels", () => {
  let failing = true
  const f = fixture(() => {
    if (failing) throw new Error("/private/native/path: credential value")
  })
  f.open()
  const { ui } = f
  assert.equal(ui.status.textContent, messages["agent.preview.failed"])
  assert.equal(ui.status.hidden, false)
  assert.equal(ui.canvas.hidden, true)
  assert.equal(ui.canvas.width, 1)
  assert.equal(ui.canvas.height, 1)
  assert.equal(ui.dialog.getAttribute("aria-busy"), "false")
  failing = false
  ui.current.fire("click")
  assert.equal(ui.canvas.hidden, false)
  assert.equal(ui.status.hidden, true)
  f.controller.close()
})

test("asynchronous rendering failures show localized text without exposing rejected errors", async () => {
  const pending = deferred()
  const f = fixture(() => pending.promise)
  f.open()
  pending.reject(new Error("/private/native/path: credential value"))
  await settle()
  assert.equal(f.ui.status.textContent, messages["agent.preview.failed"])
  assert.equal(f.ui.canvas.hidden, true)
  assert.equal(f.ui.canvas.width, 1)
  assert.equal(f.ui.dialog.getAttribute("aria-busy"), "false")
  f.controller.close()
})

test("repeated renderer promises are bounded rather than creating an endless repaint loop", async () => {
  const f = fixture(() => Promise.resolve())
  f.open()
  await settle()
  assert.equal(f.calls.length, 2)
  assert.equal(f.ui.status.textContent, messages["agent.preview.failed"])
  assert.equal(f.ui.canvas.hidden, true)
  assert.equal(f.ui.canvas.width, 1)
  f.controller.close()
})

test("changing projects or becoming busy blocks switching an already open preview", () => {
  for (const change of [(state) => { state.projectId = "other" }, (state) => { state.busy = true }]) {
    const f = fixture()
    f.open()
    const { ui } = f
    change(f.state)
    ui.current.fire("click")
    assert.equal(f.ui, null)
    assert.equal(ui.canvas.width, 1)
    assert.equal(f.calls.length, 1)
    assert.equal(f.doc.activeElement, f.opener)
  }
})

test("pending cleanup cannot redraw after a project change or a new busy operation", async () => {
  for (const change of [(state) => { state.projectId = "other" }, (state) => { state.busy = true }]) {
    const pending = deferred()
    const f = fixture(() => pending.promise)
    f.open()
    const { ui } = f
    change(f.state)
    pending.resolve()
    await settle()
    assert.equal(f.ui, null)
    assert.equal(ui.canvas.width, 1)
    assert.equal(f.calls.length, 1)
  }
})

test("rejected cleanup also closes the preview if its project is no longer active", async () => {
  const pending = deferred()
  const f = fixture(() => pending.promise)
  f.open()
  f.state.projectId = "other"
  pending.reject(new Error("private error"))
  await settle()
  assert.equal(f.ui, null)
  assert.equal(f.doc.activeElement, f.opener)
})

test("close button, Escape and native dialog close all release resources and restore focus", () => {
  for (const exit of [
    (ui) => ui.closeButton.fire("click"),
    (ui) => assert.equal(ui.dialog.fire("cancel").defaultPrevented, true),
    (ui) => ui.dialog.close(),
  ]) {
    const f = fixture()
    f.open()
    const { ui } = f
    exit(ui)
    assert.equal(f.ui, null)
    assert.equal(ui.canvas.width, 1)
    assert.equal(ui.canvas.height, 1)
    assert.equal(f.doc.activeElement, f.opener)
  }
})

test("reopening replaces the old page references and keeps only one attached preview canvas", () => {
  const f = fixture()
  f.open()
  const old = f.ui
  const next = { ...f.request.proposedPage, name: "replacement" }
  assert.equal(f.controller.open({ ...f.request, proposedPage: next }), true)
  assert.equal(old.canvas.width, 1)
  assert.equal(old.dialog.isConnected, false)
  assert.equal(f.calls.at(-1).page, next)
  assert.equal(f.ui.canvas.painted, "replacement")
  assert.equal(f.doc.created.filter((element) => element.tagName === "CANVAS" && element.isConnected).length, 1)
  f.controller.close()
  assert.equal(f.doc.activeElement, f.opener)
})

test("closing does not restore focus to a removed opener", () => {
  const f = fixture()
  f.open()
  f.opener.remove()
  f.doc.body.focus()
  f.controller.close()
  assert.equal(f.doc.activeElement, f.doc.body)
})
