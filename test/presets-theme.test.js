import assert from "node:assert/strict"
import test from "node:test"
import {
  DEFAULT_STARTER_PRESETS,
  GLOBAL_PRESETS_KEY,
  MAX_GLOBAL_PRESETS,
  loadGlobalPresets,
  mergePresets,
  parsePresetsJson,
  saveGlobalPresets,
  serializePresetsJson,
  validatePreset,
} from "../src/presets.js"
import {
  applyTheme,
  loadTheme,
  loadThemePreference,
  nextThemePreference,
  normalizeTheme,
  normalizeThemePreference,
  resolveTheme,
  saveTheme,
  saveThemePreference,
  THEME_STORAGE_KEY,
  watchSystemTheme,
} from "../src/theme.js"

test("the theme preference is dark, light or system and system follows the OS setting", () => {
  const map = new Map()
  const storage = { getItem: (key) => map.get(key) ?? null, setItem: (key, value) => map.set(key, String(value)) }
  const prefersDark = (matches) => () => ({ matches, addEventListener() {}, removeEventListener() {} })
  assert.equal(normalizeThemePreference("sepia"), "system")
  assert.equal(loadThemePreference(storage), "system", "no stored choice follows the system")
  assert.equal(resolveTheme("system", prefersDark(true)), "dark")
  assert.equal(resolveTheme("system", prefersDark(false)), "light")
  assert.equal(resolveTheme("light", prefersDark(true)), "light")
  assert.equal(saveThemePreference("system", storage), "system")
  assert.equal(storage.getItem(THEME_STORAGE_KEY), "system")
  assert.deepEqual(["dark", "light", "system"].map(nextThemePreference), ["light", "system", "dark"])
  let seen = null
  const listeners = []
  const stop = watchSystemTheme((theme) => { seen = theme }, () => ({
    matches: true,
    addEventListener: (_type, handler) => listeners.push(handler),
    removeEventListener: () => listeners.pop(),
  }))
  listeners[0]()
  assert.equal(seen, "dark")
  stop()
  assert.equal(listeners.length, 0)
})

function memoryStorage() {
  const map = new Map()
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null },
    setItem(k, v) { map.set(k, String(v)) },
    removeItem(k) { map.delete(k) },
  }
}

test("global presets seed starter defaults, persist updates, and merge cleanly", () => {
  const storage = memoryStorage()
  const initial = loadGlobalPresets(storage)
  assert.equal(initial.length, DEFAULT_STARTER_PRESETS.length)
  assert.equal(initial[0].name, "Thoại thường")

  const custom = {
    name: "Hộp tường thuật",
    style: { size: 22, font: "Georgia", color: "#111111", align: "left", rotation: 0, fill: true, fillColor: "#f7f4e9" },
  }
  const merged = mergePresets(initial, [
    custom,
    { name: "thoại thường", style: { ...initial[0].style, size: 30 } },
    { name: "", style: initial[0].style },
  ])
  assert.equal(merged.length, DEFAULT_STARTER_PRESETS.length + 1)
  assert.equal(merged[0].style.size, 30)
  assert.equal(merged.at(-1).name, "Hộp tường thuật")

  saveGlobalPresets(merged, storage)
  assert.ok(storage.getItem(GLOBAL_PRESETS_KEY))
  const reloaded = loadGlobalPresets(storage)
  assert.equal(reloaded.length, merged.length)
  assert.equal(reloaded[0].style.size, 30)

  // Explicitly saving empty array keeps it empty (does not re-seed defaults).
  saveGlobalPresets([], storage)
  assert.deepEqual(loadGlobalPresets(storage), [])
  assert.equal(validatePreset({ name: "Bad", style: { size: 9999 } }), null)
})

test("corrupt or non-list preset storage recovers the starter presets instead of an empty picker", () => {
  const storage = memoryStorage()
  storage.setItem(GLOBAL_PRESETS_KEY, "{broken")
  assert.equal(loadGlobalPresets(storage).length, DEFAULT_STARTER_PRESETS.length)
  storage.setItem(GLOBAL_PRESETS_KEY, JSON.stringify({ presets: DEFAULT_STARTER_PRESETS }))
  assert.equal(loadGlobalPresets(storage).length, DEFAULT_STARTER_PRESETS.length)
})

test("saving past the preset cap returns the truncated list callers must adopt", () => {
  const storage = memoryStorage()
  const style = { size: 22, font: "Georgia", color: "#111111", align: "left", rotation: 0, fill: true, fillColor: "#f7f4e9" }
  const presets = Array.from({ length: MAX_GLOBAL_PRESETS + 1 }, (_, i) => ({ name: `Mẫu ${i + 1}`, style }))

  const saved = saveGlobalPresets(presets, storage)
  assert.equal(saved.length, MAX_GLOBAL_PRESETS, "the 61st preset cannot be persisted")
  assert.equal(saved.at(-1).name, `Mẫu ${MAX_GLOBAL_PRESETS}`)
  assert.equal(JSON.parse(storage.getItem(GLOBAL_PRESETS_KEY)).length, MAX_GLOBAL_PRESETS)

  // Callers that keep the return value stay in sync with storage after reload.
  const reloaded = loadGlobalPresets(storage)
  assert.equal(reloaded.length, saved.length)
  assert.equal(reloaded.at(-1).name, saved.at(-1).name)
})

test("serializePresetsJson and parsePresetsJson round-trip and reject invalid payloads", () => {
  const json = serializePresetsJson(DEFAULT_STARTER_PRESETS)
  const parsed = parsePresetsJson(json)
  assert.equal(parsed.length, DEFAULT_STARTER_PRESETS.length)
  assert.equal(parsed[3].name, "SFX (Viền + Bóng)")

  // Supports bare array format too.
  const bare = parsePresetsJson(JSON.stringify([DEFAULT_STARTER_PRESETS[0]]))
  assert.equal(bare.length, 1)

  assert.throws(() => parsePresetsJson("not json"), /JSON hợp lệ/)
  assert.throws(() => parsePresetsJson(JSON.stringify({ version: 1 })), /presets/)
  assert.throws(() => parsePresetsJson(JSON.stringify({ presets: [{ name: "" }] })), /hợp lệ/)
})

test("theme helpers normalize, persist, and apply dark/light mode to DOM", () => {
  const storage = memoryStorage()
  assert.equal(normalizeTheme("dark"), "dark")
  assert.equal(normalizeTheme("unknown"), "light")

  saveTheme("dark", storage)
  assert.equal(storage.getItem(THEME_STORAGE_KEY), "dark")
  assert.equal(loadTheme(storage), "dark")
  // A resolved theme is a rendering result, never a stored preference: "system" must stay "system"
  // so the interface keeps following the OS.
  saveTheme("system", storage)
  assert.equal(storage.getItem(THEME_STORAGE_KEY), "system")
  assert.equal(loadThemePreference(storage), "system")
  saveTheme("dark", storage)

  let metaContent = ""
  const fakeDoc = {
    documentElement: { dataset: {} },
    querySelector(selector) {
      if (selector === 'meta[name="theme-color"]') {
        return { setAttribute(_attr, value) { metaContent = value } }
      }
      return null
    },
  }
  applyTheme("dark", fakeDoc)
  assert.equal(fakeDoc.documentElement.dataset.theme, "dark")
  // The browser chrome colour follows the IDE title bar of the redesigned shell.
  assert.equal(metaContent, "#18181b")

  applyTheme("light", fakeDoc)
  assert.equal(fakeDoc.documentElement.dataset.theme, "light")
  assert.equal(metaContent, "#f3f3f5")
})
