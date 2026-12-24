import assert from "node:assert/strict"
import test from "node:test"

import { setupShortcuts } from "../src/controllers/shortcuts.js"

function installDom({ openDialog = false, hash = "" } = {}) {
  const listeners = {}
  regions.clear()
  globalThis.document = {
    addEventListener(type, handler) { (listeners[type] ??= []).push(handler) },
    querySelector(selector) {
      return selector === "dialog[open]" && openDialog ? { open: true } : null
    },
    getElementById: (id) => regions.get(id) ?? null,
  }
  globalThis.window = { addEventListener() {} }
  globalThis.location = { hash }
  return listeners
}

const regions = new Map()

function liveRegion(id = "live-region") {
  const node = { id, textContent: "" }
  regions.set(id, node)
  return node
}

function keyEvent(key, { target, ctrlKey = false, metaKey = false, shiftKey = false, altKey = false, repeat = false } = {}) {
  return {
    key, target, ctrlKey, metaKey, shiftKey, altKey, repeat,
    defaultPrevented: false,
    stopped: false,
    preventDefault() { this.defaultPrevented = true },
    stopPropagation() { this.stopped = true },
  }
}

const plainTarget = { closest: () => null }
const buttonTarget = {
  closest(selector) {
    return selector === "button, [role='button'], a[href]" ? {} : null
  },
}
const inputTarget = {
  closest(selector) {
    return selector === "input, textarea, select, [contenteditable]" ? {} : null
  },
}
const handleTarget = (handle) => ({
  closest(selector) {
    return selector === ".resize-handle" ? { dataset: { handle } } : null
  },
})
const rotateTarget = {
  closest(selector) {
    return selector === ".rotate-handle" ? {} : null
  },
}

function makeDeps(overrides = {}) {
  const calls = {
    space: [], restored: [], deleted: 0, duplicated: 0, rendered: 0, checkpoints: [],
    resized: [], rotated: [], find: 0, shortcutsDialog: 0, focused: [], geometry: 0,
  }
  const state = {
    pages: [{ id: "p1", name: "page-1", image: { naturalWidth: 100, naturalHeight: 100 }, boxes: [{ id: "b1", x: 0.5, y: 0.5, w: 0.2, h: 0.2 }] }],
    pageId: "p1",
    boxId: "b1",
    selectedBoxIds: new Set(["b1"]),
    splitCompare: false,
    compareOriginal: false,
  }
  const fields = new Map()
  const field = (id) => {
    if (!fields.has(id)) fields.set(id, { id, value: "", open: false, focus() { calls.focused.push(id) } })
    return fields.get(id)
  }
  const deps = {
    state,
    byId: field,
    stage: {},
    pageCanvas: { width: 100, height: 100 },
    gestures: {
      setSpaceHeld(value) { calls.space.push(value) },
      getSpaceHeld() { return calls.space.at(-1) === true },
    },
    dialogs: {
      openFind() { calls.find++ },
      openShortcuts() { calls.shortcutsDialog++ },
    },
    selectedPage: () => state.pages[0],
    selectedBox: () => state.pages[0].boxes[0],
    projectBusy: () => false,
    editorSnapshot: () => structuredClone({ pages: state.pages, boxId: state.boxId, settings: {} }),
    commitLiveForm() {},
    formEditing: () => false,
    recordNudge(snapshot) { calls.checkpoints.push(snapshot) },
    recordResize(snapshot) { calls.resized.push(snapshot) },
    recordRotate(snapshot) { calls.rotated.push(snapshot) },
    syncGeometry() { calls.geometry++ },
    renderCanvas() { calls.rendered++ },
    restoreHistory(direction) { calls.restored.push(direction) },
    duplicateSelectedBox() { calls.duplicated++ },
    deleteSelectedBoxes() { calls.deleted++ },
    ...overrides,
  }
  return { deps, calls, state, field }
}

function press(listeners, event) {
  for (const handler of listeners.keydown ?? []) handler(event)
}

function release(listeners, event) {
  for (const handler of listeners.keyup ?? []) handler(event)
}

test("space activates focused buttons instead of being stolen by the pan shortcut", () => {
  const listeners = installDom()
  const { deps, calls } = makeDeps()
  setupShortcuts(deps)

  const onButton = keyEvent(" ", { target: buttonTarget })
  press(listeners, onButton)
  assert.equal(onButton.defaultPrevented, false, "button keeps its native Space activation")
  assert.deepEqual(calls.space, [], "pan mode must not start")

  const onStage = keyEvent(" ", { target: plainTarget })
  press(listeners, onStage)
  assert.equal(onStage.defaultPrevented, true)
  assert.deepEqual(calls.space, [true], "space still pans from the canvas")

  const inInput = keyEvent(" ", { target: inputTarget })
  press(listeners, inInput)
  assert.equal(inInput.defaultPrevented, false)
  assert.deepEqual(calls.space, [true])
})

test("destructive shortcuts do not fire while a modal dialog is open", () => {
  const listeners = installDom({ openDialog: true })
  const { deps, calls, state } = makeDeps()
  setupShortcuts(deps)

  const del = keyEvent("Delete", { target: plainTarget })
  press(listeners, del)
  assert.equal(del.defaultPrevented, false)
  assert.equal(calls.deleted, 0, "Delete must not remove boxes behind a dialog")

  const undo = keyEvent("z", { target: plainTarget, ctrlKey: true })
  press(listeners, undo)
  assert.equal(undo.defaultPrevented, false)
  assert.deepEqual(calls.restored, [], "Ctrl+Z must not undo behind a dialog")

  const nudge = keyEvent("ArrowLeft", { target: plainTarget })
  press(listeners, nudge)
  assert.equal(nudge.defaultPrevented, false)
  assert.equal(calls.rendered, 0, "arrows must not move boxes behind a dialog")

  const find = keyEvent("h", { target: plainTarget, ctrlKey: true })
  press(listeners, find)
  assert.equal(find.defaultPrevented, false)
  assert.equal(calls.find, 0)
  assert.equal(state.boxId, "b1")
})

test("shortcuts still work when no dialog is open", () => {
  const listeners = installDom()
  const { deps, calls, state } = makeDeps()
  setupShortcuts(deps)

  const del = keyEvent("Backspace", { target: plainTarget })
  press(listeners, del)
  assert.equal(del.defaultPrevented, true)
  assert.equal(calls.deleted, 1)

  const undo = keyEvent("z", { target: plainTarget, ctrlKey: true })
  press(listeners, undo)
  assert.deepEqual(calls.restored, ["undo"])

  const help = keyEvent("?", { target: plainTarget })
  press(listeners, help)
  assert.equal(calls.shortcutsDialog, 1)

  const nudge = keyEvent("ArrowLeft", { target: plainTarget })
  press(listeners, nudge)
  assert.equal(nudge.defaultPrevented, true)
  assert.equal(calls.rendered, 1, "arrow keys still nudge the selected box")
  assert.equal(state.pages[0].boxes[0].x, 0.49) // 1px of a 100px-wide image
  release(listeners, keyEvent("ArrowLeft", { target: plainTarget }))
})

test("a held arrow key is one history entry that announces the geometry it ended on", () => {
  const listeners = installDom()
  const region = liveRegion()
  const { deps, calls, state } = makeDeps()
  setupShortcuts(deps)

  press(listeners, keyEvent("ArrowRight", { target: plainTarget }))
  press(listeners, keyEvent("ArrowRight", { target: plainTarget, repeat: true }))
  assert.equal(calls.checkpoints.length, 0, "the run is recorded only when it ends")
  assert.equal(region.textContent, "", "no step is announced on its own")

  release(listeners, keyEvent("ArrowRight", { target: plainTarget }))
  assert.equal(calls.checkpoints.length, 1, "the whole run is one history entry")
  assert.ok(Math.abs(state.pages[0].boxes[0].x - 0.52) < 1e-9)
  assert.equal(region.textContent, "Khung ở X 52, Y 50, rộng 20, cao 20 px.")
})

test("Shift nudges ten pixels and an idle run commits without a key up", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const listeners = installDom()
  const { deps, calls, state } = makeDeps()
  const shortcuts = setupShortcuts(deps)

  press(listeners, keyEvent("ArrowDown", { target: plainTarget, shiftKey: true }))
  assert.ok(Math.abs(state.pages[0].boxes[0].y - 0.6) < 1e-9, "Shift moves 10 px of a 100 px page")
  assert.equal(shortcuts.hasPendingNudge(), true)

  t.mock.timers.tick(600)
  assert.equal(shortcuts.hasPendingNudge(), false)
  assert.equal(calls.checkpoints.length, 1)
})

test("a focused resize handle resizes the box and records one entry per run", () => {
  const listeners = installDom()
  const { deps, calls, state } = makeDeps()
  setupShortcuts(deps)

  press(listeners, keyEvent("ArrowRight", { target: handleTarget("e") }))
  const box = state.pages[0].boxes[0]
  assert.ok(Math.abs(box.w - 0.21) < 1e-9, "the east edge grows by one pixel")
  assert.equal(box.x, 0.5, "the opposite edge stays put")
  assert.equal(calls.resized.length, 0)

  release(listeners, keyEvent("ArrowRight", { target: handleTarget("e") }))
  assert.equal(calls.resized.length, 1)
  assert.equal(calls.checkpoints.length, 0, "a resize is not recorded as a nudge")

  press(listeners, keyEvent("ArrowRight", { target: handleTarget("e"), shiftKey: true }))
  assert.ok(Math.abs(box.w - 0.31) < 1e-9, "Shift resizes ten pixels from the same handle")
  release(listeners, keyEvent("ArrowRight", { target: handleTarget("e"), shiftKey: true }))
  assert.equal(calls.resized.length, 2, "a second run is a second entry")
})

test("a multi-selection moves together from the keyboard", () => {
  const listeners = installDom()
  const { deps, state } = makeDeps()
  state.pages[0].boxes.push({ id: "b2", x: 0.2, y: 0.2, w: 0.1, h: 0.1 })
  state.selectedBoxIds.add("b2")
  setupShortcuts(deps)

  press(listeners, keyEvent("ArrowRight", { target: plainTarget }))
  const [first, second] = state.pages[0].boxes
  assert.ok(Math.abs(first.x - 0.51) < 1e-9)
  assert.ok(Math.abs(second.x - 0.21) < 1e-9, "both selected boxes take the same step")
  release(listeners, keyEvent("ArrowRight", { target: plainTarget }))
})

test("the rotate handle turns the box in 15 degree steps", () => {
  const listeners = installDom()
  const { deps, calls, state, field } = makeDeps()
  setupShortcuts(deps)

  press(listeners, keyEvent("ArrowRight", { target: rotateTarget }))
  assert.equal(state.pages[0].boxes[0].rotation, 15)
  assert.equal(field("box-rotation").value, 15, "the inspector field follows the keyboard")

  press(listeners, keyEvent("ArrowRight", { target: rotateTarget, shiftKey: true }))
  assert.equal(state.pages[0].boxes[0].rotation, 60)

  release(listeners, keyEvent("ArrowRight", { target: rotateTarget }))
  assert.equal(calls.rotated.length, 1)
  assert.equal(calls.geometry, 2, "each step rewrites the geometry fields")
})

test("Escape cancels the run without writing a history entry", () => {
  const listeners = installDom()
  const region = liveRegion()
  const { deps, calls, state } = makeDeps()
  setupShortcuts(deps)

  press(listeners, keyEvent("ArrowRight", { target: plainTarget }))
  press(listeners, keyEvent("ArrowRight", { target: plainTarget, repeat: true }))
  const escape = keyEvent("Escape", { target: plainTarget })
  press(listeners, escape)

  assert.equal(escape.defaultPrevented, true)
  assert.equal(state.pages[0].boxes[0].x, 0.5, "the box goes back to where the run started")
  assert.equal(calls.checkpoints.length, 0)
  assert.equal(region.textContent, "Đã huỷ thao tác khung bằng phím.")

  const idle = keyEvent("Escape", { target: plainTarget })
  press(listeners, idle)
  assert.equal(idle.defaultPrevented, false, "Escape without a run keeps its other meaning")
})

test("G opens and focuses the geometry fields but never interrupts typing", () => {
  const listeners = installDom()
  const { deps, calls, field } = makeDeps()
  setupShortcuts(deps)

  const typed = keyEvent("g", { target: inputTarget })
  press(listeners, typed)
  assert.equal(typed.defaultPrevented, false, "a g typed into a field stays a g")
  assert.deepEqual(calls.focused, [])

  const shortcut = keyEvent("g", { target: plainTarget })
  press(listeners, shortcut)
  assert.equal(shortcut.defaultPrevented, true)
  assert.equal(field("box-geometry").open, true, "the fields are revealed before they take focus")
  assert.deepEqual(calls.focused, ["box-x"])
})

test("Escape clears the page selection and Ctrl+A inside the page list selects all (#74)", () => {
  const listeners = installDom()
  const { deps } = makeDeps()
  const pageListTarget = { closest: (selector) => (selector === "#pages" ? {} : null) }
  const selection = {
    size: 2,
    cleared: 0,
    selectedAll: 0,
    count() { return this.size },
    clear() { this.cleared++; this.size = 0 },
    selectAll() { this.selectedAll++ },
    owns: (target) => target === pageListTarget,
  }
  setupShortcuts({ ...deps, pageSelection: selection })

  const escape = keyEvent("Escape", { target: pageListTarget })
  press(listeners, escape)
  assert.equal(escape.defaultPrevented, true)
  assert.equal(selection.cleared, 1)
  assert.equal(selection.size, 0)

  const secondEscape = keyEvent("Escape", { target: pageListTarget })
  press(listeners, secondEscape)
  assert.equal(secondEscape.defaultPrevented, false, "nothing left to clear")
  assert.equal(selection.cleared, 1)

  selection.size = 1
  const selectAll = keyEvent("a", { target: pageListTarget, ctrlKey: true })
  press(listeners, selectAll)
  assert.equal(selectAll.defaultPrevented, true)
  assert.equal(selection.selectedAll, 1)

  const outside = keyEvent("a", { target: plainTarget, ctrlKey: true })
  press(listeners, outside)
  assert.equal(outside.defaultPrevented, false, "Ctrl+A outside the page list keeps its native meaning")
  assert.equal(selection.selectedAll, 1)
})

test("arrow keys nudge the selected box while the canvas itself holds focus", () => {
  const listeners = installDom()
  const stage = { closest: () => null }
  const { deps, calls, state } = makeDeps({ stage })
  setupShortcuts(deps)
  const before = { ...state.pages[0].boxes[0] }

  // The canvas walks pages with these keys only while nothing is selected, so a box that was
  // just drawn or clicked keeps its keyboard geometry instead of losing the page.
  const left = keyEvent("ArrowLeft", { target: stage })
  press(listeners, left)
  assert.equal(left.defaultPrevented, true, "the nudge claims the key")
  assert.ok(state.pages[0].boxes[0].x < before.x, "the box moved left")
  assert.equal(state.pages[0].boxes[0].y, before.y)
  release(listeners, keyEvent("ArrowLeft", { target: stage }))
  assert.equal(calls.checkpoints.length, 1, "the step is recorded as one nudge")

  const up = keyEvent("ArrowUp", { target: stage, shiftKey: true })
  press(listeners, up)
  assert.ok(state.pages[0].boxes[0].y < before.y, "Shift+ArrowUp moves the box up")
})

test("Escape abandons a pointer drag that is still in progress", () => {
  const listeners = installDom()
  let cancelled = 0
  const { deps } = makeDeps({
    gestures: {
      setSpaceHeld() {},
      getSpaceHeld() { return false },
      cancelGesture() { cancelled++ ; return true },
    },
  })
  setupShortcuts(deps)
  const escape = keyEvent("Escape", { target: plainTarget })
  press(listeners, escape)
  assert.equal(cancelled, 1, "the drag is rolled back")
  assert.equal(escape.defaultPrevented, true)
})


test("editor keys do not act while the Library view is open", () => {
  const listeners = installDom({ hash: "#library" })
  const { deps, calls, state } = makeDeps()
  setupShortcuts(deps)
  // Focus sits on a Library button; the editor keeps its selection behind the hidden view.
  const libraryButton = { closest: () => null }

  const del = keyEvent("Delete", { target: libraryButton })
  press(listeners, del)
  assert.equal(del.defaultPrevented, false)
  assert.equal(calls.deleted, 0, "Delete in the Library must not remove the selected frame")
  assert.equal(state.pages[0].boxes.length, 1)

  const back = keyEvent("Backspace", { target: libraryButton })
  press(listeners, back)
  assert.equal(calls.deleted, 0, "Backspace in the Library must not remove the selected frame")

  const duplicate = keyEvent("d", { target: libraryButton, metaKey: true })
  press(listeners, duplicate)
  assert.equal(calls.duplicated, 0, "Cmd+D in the Library must not duplicate the frame")

  const undo = keyEvent("z", { target: libraryButton, ctrlKey: true })
  press(listeners, undo)
  assert.deepEqual(calls.restored, [], "Ctrl+Z in the Library must not touch history")

  const nudge = keyEvent("ArrowLeft", { target: libraryButton })
  press(listeners, nudge)
  assert.equal(nudge.defaultPrevented, false)
  assert.equal(calls.rendered, 0, "arrows in the Library must not move the frame")
  assert.equal(state.pages[0].boxes[0].x, 0.5)

  const pan = keyEvent(" ", { target: libraryButton })
  press(listeners, pan)
  assert.deepEqual(calls.space, [], "Space in the Library must not start panning")

  const compare = keyEvent("\\", { target: libraryButton })
  press(listeners, compare)
  assert.equal(compare.defaultPrevented, false)
  assert.equal(calls.rendered, 0, "the compare toggle must not fire in the Library")

  const geometry = keyEvent("g", { target: libraryButton })
  press(listeners, geometry)
  assert.deepEqual(calls.focused, [], "the geometry shortcut must not steal focus in the Library")

  // Global shortcuts keep working in the Library.
  const find = keyEvent("f", { target: libraryButton, ctrlKey: true })
  press(listeners, find)
  assert.equal(calls.find, 1)
  const help = keyEvent("?", { target: libraryButton })
  press(listeners, help)
  assert.equal(calls.shortcutsDialog, 1)
})

test("editor keys work again after returning from the Library", () => {
  const listeners = installDom({ hash: "#library" })
  const { deps, calls } = makeDeps()
  setupShortcuts(deps)
  const target = { closest: () => null }

  press(listeners, keyEvent("Delete", { target }))
  assert.equal(calls.deleted, 0)

  globalThis.location.hash = ""
  const del = keyEvent("Delete", { target })
  press(listeners, del)
  assert.equal(del.defaultPrevented, true)
  assert.equal(calls.deleted, 1, "back in the editor the same key deletes again")
})

test("space on a summary toggles its section instead of panning", () => {
  const listeners = installDom()
  const { deps, calls } = makeDeps()
  setupShortcuts(deps)
  const summaryTarget = {
    closest(selector) {
      return selector === "summary" ? {} : null
    },
  }

  const onSummary = keyEvent(" ", { target: summaryTarget })
  press(listeners, onSummary)
  assert.equal(onSummary.defaultPrevented, false, "a summary keeps its native Space toggle")
  assert.deepEqual(calls.space, [], "pan mode must not start from a summary")

  const onStage = keyEvent(" ", { target: plainTarget })
  press(listeners, onStage)
  assert.equal(onStage.defaultPrevented, true)
  assert.deepEqual(calls.space, [true], "space still pans from the canvas")
})
