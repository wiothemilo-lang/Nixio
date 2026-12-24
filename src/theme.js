export const THEME_STORAGE_KEY = "khung-thoai-theme"
export const THEME_PREFERENCES = Object.freeze(["dark", "light", "system"])

// Browser chrome colour for each resolved theme; it matches the title bar so the window edge and
// the app chrome read as one surface.
const THEME_COLORS = Object.freeze({ dark: "#18181b", light: "#f3f3f5" })

// The resolved theme is always dark or light; "system" is a preference that resolves through the
// operating system setting.
export function normalizeTheme(value) {
  return value === "dark" ? "dark" : "light"
}

export function normalizeThemePreference(value) {
  return THEME_PREFERENCES.includes(value) ? value : "system"
}

function systemPrefersDark(media = globalThis.matchMedia) {
  try {
    return typeof media === "function" && Boolean(media("(prefers-color-scheme: dark)").matches)
  } catch {
    return false
  }
}

export function resolveTheme(preference, media = globalThis.matchMedia) {
  const pref = normalizeThemePreference(preference)
  if (pref === "system") return systemPrefersDark(media) ? "dark" : "light"
  return pref
}

export function loadThemePreference(storage = globalThis.localStorage) {
  try {
    return normalizeThemePreference(storage?.getItem(THEME_STORAGE_KEY))
  } catch {
    return "system"
  }
}

export function loadTheme(storage = globalThis.localStorage) {
  return resolveTheme(loadThemePreference(storage))
}

export function saveThemePreference(preference, storage = globalThis.localStorage) {
  const normalized = normalizeThemePreference(preference)
  try {
    storage?.setItem(THEME_STORAGE_KEY, normalized)
  } catch {
    // Ignore storage errors.
  }
  return normalized
}

// `theme` may be a preference ("system") or an already resolved value. Storing the resolved theme
// pinned the interface to today's OS setting and stopped `watchSystemTheme` from following it, so
// the preference is what is persisted and the resolved theme is what is returned for the DOM.
export function saveTheme(theme, storage = globalThis.localStorage) {
  saveThemePreference(theme, storage)
  return resolveTheme(theme)
}

// Dark → light → system → dark: the title bar button walks every preference in one loop.
export function nextThemePreference(preference) {
  const order = THEME_PREFERENCES
  return order[(order.indexOf(normalizeThemePreference(preference)) + 1) % order.length]
}

// The theme only switches CSS custom properties on <html>; page canvases are painted from image
// data and never read these colours, so a theme change cannot alter exported pixels.
export function applyTheme(theme, doc = globalThis.document) {
  const normalized = normalizeTheme(theme)
  if (!doc?.documentElement) return normalized
  doc.documentElement.dataset.theme = normalized
  const meta = doc.querySelector?.('meta[name="theme-color"]')
  if (meta) meta.setAttribute("content", THEME_COLORS[normalized])
  return normalized
}

// Follows the OS setting while the preference is "system"; returns an unsubscribe function.
export function watchSystemTheme(onChange, media = globalThis.matchMedia) {
  if (typeof media !== "function") return () => {}
  try {
    const query = media("(prefers-color-scheme: dark)")
    const handler = () => onChange(query.matches ? "dark" : "light")
    query.addEventListener?.("change", handler)
    return () => query.removeEventListener?.("change", handler)
  } catch {
    return () => {}
  }
}
