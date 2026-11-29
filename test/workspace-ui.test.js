import assert from "node:assert/strict"
import test from "node:test"
import {
  WORKSPACE_BOUNDS,
  WORKSPACE_PREFS_KEY,
  activeToolProfile,
  defaultWorkspacePrefs,
  deriveQaRowMeta,
  normalizeWorkspacePrefs,
  readWorkspacePrefs,
  summarizeChatConfig,
  writeWorkspacePrefs,
} from "../src/workspace-ui.js"

function memoryStorage() {
  const map = new Map()
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
  }
}

test("workspace preferences clamp widths, persist cleanly, and recover from corrupt storage", () => {
  const storage = memoryStorage()
  assert.deepEqual(readWorkspacePrefs(storage), defaultWorkspacePrefs())

  const saved = writeWorkspacePrefs({
    sidebarCollapsed: true,
    inspectorCollapsed: false,
    chatWide: true,
    sidebarWidth: 999,
    inspectorWidth: 12,
  }, storage)

  assert.equal(saved.sidebarCollapsed, true)
  assert.equal(saved.inspectorCollapsed, false)
  assert.equal(saved.chatWide, true)
  assert.equal(saved.sidebarWidth, WORKSPACE_BOUNDS.sidebarMax)
  assert.equal(saved.inspectorWidth, WORKSPACE_BOUNDS.inspectorMin)
  assert.deepEqual(readWorkspacePrefs(storage), saved)

  storage.setItem(WORKSPACE_PREFS_KEY, "{broken-json")
  assert.deepEqual(readWorkspacePrefs(storage), defaultWorkspacePrefs())
  assert.deepEqual(normalizeWorkspacePrefs(null), defaultWorkspacePrefs())
})

test("activeToolProfile classifies tools into workstation groups and contextual controls", () => {
  assert.deepEqual(activeToolProfile("text"), {
    tool: "text",
    group: "navigation",
    showBrush: false,
    showColor: false,
    showOpacity: false,
    showSoftness: false,
    showCloneHint: false,
    hasBrushOptions: false,
  })

  assert.equal(activeToolProfile("bubble").group, "detection")
  assert.equal(activeToolProfile("region").group, "detection")
  assert.equal(activeToolProfile("wand").group, "detection")
  assert.equal(activeToolProfile("wand").showBrush, false)
  assert.equal(activeToolProfile("erase").showBrush, true)
  assert.equal(activeToolProfile("erase").hasBrushOptions, true)

  const paint = activeToolProfile("paint")
  assert.equal(paint.group, "retouch")
  assert.equal(paint.showBrush, true)
  assert.equal(paint.showColor, true)
  assert.equal(paint.showOpacity, true)
  assert.equal(paint.showSoftness, true)
  assert.equal(paint.showCloneHint, false)

  const clone = activeToolProfile("clone")
  assert.equal(clone.group, "retouch")
  assert.equal(clone.showCloneHint, true)
  assert.equal(clone.showOpacity, true)
  assert.equal(clone.showColor, false)

  const eyedropper = activeToolProfile("eyedropper")
  assert.equal(eyedropper.showBrush, false)
  assert.equal(eyedropper.showColor, true)
  assert.equal(eyedropper.hasBrushOptions, true)
})

test("summarizeChatConfig reports active safety and mode flags concisely", () => {
  assert.deepEqual(summarizeChatConfig({ allowEdits: true, reviewChanges: true }), ["edits-review"])
  assert.deepEqual(summarizeChatConfig({ allowEdits: true, reviewChanges: false, allowWeb: true }), ["edits-direct", "web"])
  assert.deepEqual(summarizeChatConfig({ allowEdits: false, planMode: true }), ["plan", "readonly"])
})

test("deriveQaRowMeta distinguishes unresolved findings from resolved decisions", () => {
  assert.deepEqual(deriveQaRowMeta({ severity: "error" }, null), {
    severity: "error",
    state: "open",
    resolved: false,
  })
  assert.deepEqual(deriveQaRowMeta({ severity: "warning" }, { state: "ignored" }), {
    severity: "warning",
    state: "ignored",
    resolved: true,
  })
  assert.deepEqual(deriveQaRowMeta({ severity: "unknown" }, { state: "open" }), {
    severity: "info",
    state: "open",
    resolved: false,
  })
})
