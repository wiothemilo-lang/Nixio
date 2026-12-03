import { loadPersonalPreferences, savePersonalPreferences, personalPreferenceDefaults } from "../personal-preferences.js"

export function setupPersonalization({ byId, doc = globalThis.document, storage, t, onChange = () => {} }) {
  const shared = { preferences: loadPersonalPreferences(storage) }
  const fields = Object.keys(personalPreferenceDefaults).map(key => [key, byId(`preference-${key}`)])
  let initialized = false
  function apply(preferences) {
    if (!initialized || shared.preferences.brushSize !== preferences.brushSize) byId("brush-size").value = preferences.brushSize
    initialized = true
    shared.preferences = preferences
    doc.documentElement.dataset.interfaceSize = preferences.interfaceSize
    doc.documentElement.dataset.canvasPattern = preferences.canvasPattern
    for (const [key, field] of fields) field.value = preferences[key]
    onChange(preferences)
  }
  function persist(value) {
    const { preferences, saved } = savePersonalPreferences(value, storage)
    apply(preferences)
    byId("personal-preferences-status").textContent = t(saved ? "settings.personal.saved" : "settings.personal.unsaved")
  }
  for (const [key, field] of fields) field.addEventListener("change", () => {
    if (!field.checkValidity()) return
    persist({ ...shared.preferences, [key]: field.type === "number" ? field.valueAsNumber : field.value })
  })
  byId("reset-personal-preferences").addEventListener("click", () => persist(personalPreferenceDefaults))
  apply(shared.preferences)
  return { read: () => shared.preferences }
}
