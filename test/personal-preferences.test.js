import assert from "node:assert/strict"
import test from "node:test"
import { personalPreferenceDefaults, normalizePersonalPreferences, loadPersonalPreferences, savePersonalPreferences, personalPreferencesKey } from "../src/personal-preferences.js"
import { setupPersonalization } from "../src/controllers/personalization.js"

test("personal preferences validate all fields and never retain provider keys or arbitrary JSON", () => {
  const value = normalizePersonalPreferences({ brushSize: 999, wheelZoomFactor: .1, interfaceSize: "large", processingEngine: "worker", bubbleTolerance: -10, bubbleInset: Infinity, key: "secret", custom: {} })
  assert.equal(value.brushSize, 200)
  assert.equal(value.wheelZoomFactor, 1.05)
  assert.equal(value.bubbleTolerance, 0)
  assert.equal(value.bubbleInset, .08)
  assert.equal(value.processingEngine, "worker")
  assert.equal(value.key, undefined)
  assert.deepEqual(normalizePersonalPreferences(null), personalPreferenceDefaults)
})

test("old bubble preferences preserve custom tolerances but restore distinct defaults", () => {
  assert.equal(normalizePersonalPreferences({ bubbleTolerance: 40 }).bubbleClickTolerance, 45)
  assert.equal(normalizePersonalPreferences({ bubbleTolerance: 60 }).bubbleClickTolerance, 60)
  assert.equal(normalizePersonalPreferences({ bubbleTolerance: 60, bubbleClickTolerance: 0 }).bubbleClickTolerance, 0)
})

test("personal preferences survive reload and recover from corrupt or unavailable storage", () => {
  const store = new Map()
  const storage = { getItem: key => store.get(key), setItem: (key, value) => store.set(key, value) }
  assert.equal(savePersonalPreferences({ brushSize: 45 }, storage).saved, true)
  assert.equal(loadPersonalPreferences(storage).brushSize, 45)
  store.set(personalPreferencesKey, "{")
  assert.deepEqual(loadPersonalPreferences(storage), personalPreferenceDefaults)
  const blocked = { getItem() { throw new Error() }, setItem() { throw new Error() } }
  assert.deepEqual(loadPersonalPreferences(blocked), personalPreferenceDefaults)
  assert.equal(savePersonalPreferences({}, blocked).saved, false)
})

test("personalization controls apply to the UI, save individually and reset without touching AI settings", () => {
  const items = new Map()
  const byId = id => {
    if (!items.has(id)) items.set(id, { value: "", type: ["brushSize", "wheelZoomFactor", "bubbleTolerance", "bubbleClickTolerance", "bubbleInset"].some(name => id.endsWith(name)) ? "number" : "select", handlers: {}, get valueAsNumber() { return Number(this.value) }, checkValidity: () => true, addEventListener(type, fn) { this.handlers[type] = fn } })
    return items.get(id)
  }
  const store = new Map()
  const storage = { getItem: key => store.get(key), setItem: (key, value) => store.set(key, value) }
  const doc = { documentElement: { dataset: {} } }
  const controller = setupPersonalization({ byId, doc, storage, t: key => key })
  byId("brush-size").value = "31"
  byId("preference-interfaceSize").value = "large"
  byId("preference-interfaceSize").handlers.change()
  assert.equal(doc.documentElement.dataset.interfaceSize, "large")
  assert.equal(byId("brush-size").value, "31", "unrelated settings preserve the current brush")
  byId("preference-brushSize").value = "55"
  byId("preference-brushSize").handlers.change()
  assert.equal(Number(byId("brush-size").value), 55)
  assert.equal(controller.read().brushSize, 55)
  assert.equal(loadPersonalPreferences(storage).brushSize, 55)
  assert.equal(store.size, 1)
  byId("reset-personal-preferences").handlers.click()
  assert.deepEqual(controller.read(), personalPreferenceDefaults)
  assert.equal(doc.documentElement.dataset.interfaceSize, "default")
})

test("blocked browser storage retains preferences for image processing in the current session", async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage")
  try {
    Object.defineProperty(globalThis, "localStorage", { configurable: true, get() { throw new Error("Blocked") } })
    const preferences = await import("../src/personal-preferences.js?blocked-storage")
    assert.equal(preferences.savePersonalPreferences({ processingEngine: "worker", bubbleTolerance: 62 }).saved, false)
    assert.equal(preferences.loadPersonalPreferences().processingEngine, "worker")
    assert.equal(preferences.loadPersonalPreferences().bubbleTolerance, 62)
  } finally {
    if (original) Object.defineProperty(globalThis, "localStorage", original)
    else delete globalThis.localStorage
  }
})
