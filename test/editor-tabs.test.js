import assert from "node:assert/strict"
import test from "node:test"
import {
  EDITOR_TABS_KEY,
  closeOtherTabs,
  closeTab,
  closeTabsToRight,
  editorTabLimit,
  emptyTabs,
  moveTab,
  normalizeTabs,
  openTab,
  readTabs,
  reconcileTabs,
  writeTabs,
} from "../src/editor-tabs.js"

function memoryStorage() {
  const map = new Map()
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
  }
}

test("opening a page adds a tab after the active one, reopening only activates it", () => {
  let tabs = emptyTabs()
  tabs = openTab(tabs, "a")
  tabs = openTab(tabs, "b")
  tabs = openTab(openTab(tabs, "a"), "c")
  assert.deepEqual(tabs, { open: ["a", "c", "b"], active: "c" })
  assert.deepEqual(openTab(tabs, "b"), { open: ["a", "c", "b"], active: "b" })
  assert.deepEqual(openTab(tabs, ""), tabs)
})

test("the strip never grows past its limit and keeps the tab just opened", () => {
  let tabs = emptyTabs()
  for (let index = 0; index < editorTabLimit + 3; index++) tabs = openTab(tabs, `p${index}`)
  assert.equal(tabs.open.length, editorTabLimit)
  assert.equal(tabs.active, `p${editorTabLimit + 2}`)
  assert.ok(tabs.open.includes(tabs.active))
})

test("closing the active tab activates its neighbour; closing others keeps only one", () => {
  const tabs = { open: ["a", "b", "c"], active: "b" }
  assert.deepEqual(closeTab(tabs, "b"), { open: ["a", "c"], active: "c" })
  assert.deepEqual(closeTab({ open: ["a", "b"], active: "b" }, "b"), { open: ["a"], active: "a" })
  assert.deepEqual(closeTab(tabs, "a"), { open: ["b", "c"], active: "b" })
  assert.deepEqual(closeTab(tabs, "zz"), tabs)
  assert.deepEqual(closeTab({ open: ["a"], active: "a" }, "a"), { open: [], active: null })
  assert.deepEqual(closeOtherTabs(tabs, "c"), { open: ["c"], active: "c" })
  assert.deepEqual(closeTabsToRight(tabs, "a"), { open: ["a"], active: "a" })
  assert.deepEqual(closeTabsToRight(tabs, "b"), { open: ["a", "b"], active: "b" })
})

test("tabs reorder by drag and follow the pages that still exist", () => {
  const tabs = { open: ["a", "b", "c"], active: "a" }
  assert.deepEqual(moveTab(tabs, "a", 2), { open: ["b", "c", "a"], active: "a" })
  assert.deepEqual(moveTab(tabs, "c", -5), { open: ["c", "a", "b"], active: "a" })
  assert.deepEqual(reconcileTabs(tabs, ["b", "c"], null), { open: ["b", "c"], active: "c" })
  assert.deepEqual(reconcileTabs(tabs, ["a", "b", "c", "d"], "d"), { open: ["a", "d", "b", "c"], active: "d" })
})

test("normalizeTabs drops duplicates and unknown shapes", () => {
  assert.deepEqual(normalizeTabs(null), emptyTabs())
  assert.deepEqual(normalizeTabs({ open: ["a", "a", 3, "b"], active: "x" }), { open: ["a", "b"], active: "b" })
})

test("tab sets persist per project in local storage and survive corrupt data", () => {
  const storage = memoryStorage()
  writeTabs("project-1", { open: ["a", "b"], active: "a" }, storage)
  writeTabs("project-2", { open: ["z"], active: "z" }, storage)
  assert.deepEqual(readTabs("project-1", storage), { open: ["a", "b"], active: "a" })
  assert.deepEqual(readTabs("project-2", storage), { open: ["z"], active: "z" })
  assert.deepEqual(readTabs("", storage), emptyTabs())
  storage.setItem(EDITOR_TABS_KEY, "{oops")
  assert.deepEqual(readTabs("project-1", storage), emptyTabs())
})
