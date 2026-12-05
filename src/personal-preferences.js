export const personalPreferencesKey = "nixio-personal-preferences-v1"
export const personalPreferenceDefaults = Object.freeze({
  interfaceSize: "default", canvasPattern: "dots", brushSize: 20, wheelZoomFactor: 1.15,
  processingEngine: "auto", bubbleTolerance: 40, bubbleClickTolerance: 45, bubbleInset: 0.08,
})
export function normalizePersonalPreferences(input = {}) {
  const source = input && typeof input === "object" ? input : {}
  const out = { ...personalPreferenceDefaults }
  for (const [key, values] of Object.entries({ interfaceSize: ["default", "large"], canvasPattern: ["dots", "plain"], processingEngine: ["auto", "worker"] })) {
    if (values.includes(source[key])) out[key] = source[key]
  }
  for (const [key, min, max, integer] of [["brushSize", 1, 200, true], ["wheelZoomFactor", 1.05, 1.35, false], ["bubbleTolerance", 0, 255, true], ["bubbleClickTolerance", 0, 255, true], ["bubbleInset", 0, 0.2, false]]) {
    if (typeof source[key] === "number" && Number.isFinite(source[key])) out[key] = Math.min(max, Math.max(min, integer ? Math.round(source[key]) : source[key]))
  }
  // Previously one customised value applied to both tools. Migrate it to the new single-click field.
  if (!Number.isFinite(source.bubbleClickTolerance) && out.bubbleTolerance !== personalPreferenceDefaults.bubbleTolerance) {
    out.bubbleClickTolerance = out.bubbleTolerance
  }
  return out
}
let sessionFallback = null

export function loadPersonalPreferences(storage) {
  if (storage === undefined && sessionFallback) return { ...sessionFallback }
  try { return normalizePersonalPreferences(JSON.parse((storage ?? globalThis.localStorage)?.getItem(personalPreferencesKey) ?? "{}")) }
  catch { return { ...personalPreferenceDefaults } }
}
export function savePersonalPreferences(value, storage) {
  const preferences = normalizePersonalPreferences(value)
  if (storage === undefined) sessionFallback = preferences
  try {
    const target = storage ?? globalThis.localStorage
    if (!target?.setItem) return { preferences, saved: false }
    target.setItem(personalPreferencesKey, JSON.stringify(preferences))
    if (storage === undefined) sessionFallback = null
    return { preferences, saved: true }
  }
  catch { return { preferences, saved: false } }
}
