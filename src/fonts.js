import { listCustomFonts, saveCustomFont } from "./web-storage.js"
import { hasVisibleLayer } from "./layers.js"

export const builtInFonts = ["Arial", "Georgia", "Verdana", "Times New Roman"]
// Lettering families bundled as woff2 subsets (latin + latin-ext + vietnamese) from Google Fonts
// under OFL 1.1; the @font-face rules live in style.css and the license texts in
// src/assets/fonts/. Each family was glyph-checked for the full Vietnamese precomposed range
// (U+1EA0-U+1EF9) before inclusion; families without a Vietnamese subset (e.g. Caveat) are out.
export const bundledFonts = ["Baloo 2", "Patrick Hand", "Mali", "Be Vietnam Pro"]
export const FONT_STATES = Object.freeze({
  LOADING: "loading",
  LOADED: "loaded",
  MISSING: "missing",
  FAILED: "failed",
  SYSTEM_UNVERIFIED: "system-unverified",
})
// The faces bundledFonts ships, as CSS font shorthand fragments for document.fonts.load.
const bundledFontSpecs = [
  { family: "Baloo 2", face: '600 16px "Baloo 2"' },
  { family: "Baloo 2", face: '800 16px "Baloo 2"' },
  { family: "Patrick Hand", face: '16px "Patrick Hand"' },
  { family: "Mali", face: '16px "Mali"' },
  { family: "Mali", face: '600 16px "Mali"' },
  { family: "Be Vietnam Pro", face: '16px "Be Vietnam Pro"' },
  { family: "Be Vietnam Pro", face: '700 16px "Be Vietnam Pro"' },
]
const psdFontMap = {
  Arial: "ArialMT",
  Georgia: "Georgia",
  Verdana: "Verdana",
  "Times New Roman": "TimesNewRomanPSMT",
  "Baloo 2": "Baloo2",
  "Patrick Hand": "PatrickHand",
  Mali: "Mali",
  "Be Vietnam Pro": "BeVietnamPro",
}
// Referenced custom names appear in the picker so opening a project keeps its font names intact,
// while actual runtime availability is tracked separately in `loadedFonts`, `failedFonts`, and
// `loadingFonts`.
const referencedFonts = new Set()
const loadedFonts = new Set()
const failedFonts = new Map()
const loadingFonts = new Set()
const fontListeners = new Set()
const fontExtensions = /\.(ttf|otf|woff2?)$/i

let fontRevision = 0
let customStartup = { status: "idle", promise: null }
let bundledStartup = { status: "idle", promise: null }

function notifyFontState() {
  fontRevision++
  for (const listener of fontListeners) {
    try {
      listener(fontRevision)
    } catch {
      // One failing subscriber must not block the remaining font-state listeners.
    }
  }
}

export function fontStateRevision() {
  return fontRevision
}

export function onFontStateChange(listener) {
  if (typeof listener !== "function") return () => {}
  fontListeners.add(listener)
  return () => fontListeners.delete(listener)
}

export function allFonts() {
  return [...builtInFonts, ...bundledFonts, ...referencedFonts]
}

export function referencedFontNames() {
  return [...referencedFonts]
}

// Loads the bundled faces so the first canvas paint measures real lettering metrics instead of
// the sans-serif fallback. The sample text matters: the faces ship as unicode-range subsets, and
// load() with empty text matches no subset, loads nothing and reports success. Failures are
// swallowed per face: a missing file degrades to the same fallback a system font miss always
// has, never to a broken editor.
const bundledFontSample =
  "AaBbCcEeGgHhIiKkMmNnOoPpRrSsTtUuXxYyĐđƠơƯưĂăÂâÊêÔôếềểễệộợứừự0123456789"

function hasDocumentFontLoader() {
  return typeof document !== "undefined" && typeof document?.fonts?.load === "function"
}

function stripQuotes(name) {
  return typeof name === "string" ? name.trim().replace(/^["']+|["']+$/g, "") : ""
}

function documentHasLoadingFace(family) {
  if (typeof document === "undefined" || !document?.fonts) return false
  try {
    for (const face of document.fonts) {
      if (face?.status === "loading" && stripQuotes(face.family) === family) return true
    }
  } catch {
    // Non-iterable or stubbed document.fonts implementations fall back to internal tracking.
  }
  return false
}

export function fontsStartupPending() {
  return customStartup.status === "loading" || bundledStartup.status === "loading"
}

export async function waitForStartupFonts() {
  const pending = [customStartup.promise, bundledStartup.promise].filter(Boolean)
  if (pending.length) await Promise.allSettled(pending)
}

export async function ensureBundledFonts() {
  if (bundledStartup.promise) return bundledStartup.promise
  if (!hasDocumentFontLoader()) {
    bundledStartup = { status: "ready", promise: null }
    return []
  }
  const run = (async () => {
    const loaded = []
    const okCounts = new Map()
    const failCounts = new Map()
    for (const { family, face } of bundledFontSpecs) {
      try {
        const faces = await document.fonts.load(face, bundledFontSample)
        const hasLoaded = Array.isArray(faces)
          ? faces.length > 0 && faces.every((item) => !item?.status || item.status === "loaded")
          : Boolean(faces?.length)
        if (hasLoaded) {
          loaded.push(face)
          okCounts.set(family, (okCounts.get(family) ?? 0) + 1)
        } else {
          failCounts.set(family, (failCounts.get(family) ?? 0) + 1)
        }
      } catch {
        // A face that cannot load falls back silently, exactly like an absent system font.
        failCounts.set(family, (failCounts.get(family) ?? 0) + 1)
      }
    }
    for (const family of bundledFonts) {
      const ok = okCounts.get(family) ?? 0
      const failed = failCounts.get(family) ?? 0
      if (ok > 0 && failed === 0) {
        loadedFonts.add(family)
        failedFonts.delete(family)
      } else if (!loadedFonts.has(family)) {
        failedFonts.set(family, "Bundled font failed to load")
      }
    }
    return loaded
  })()
  bundledStartup = { status: "loading", promise: run }
  notifyFontState()
  try {
    return await run
  } finally {
    bundledStartup = { status: "ready", promise: null }
    notifyFontState()
  }
}

// The one place a font name is cleaned. Shared so a name can be validated without teaching the
// picker a family that is not in the project yet.
export function normalizeFontName(name) {
  if (typeof name !== "string") return null
  const clean = name.trim().replace(/[\u0000-\u001f"\\]/g, "").slice(0, 80)
  return clean || null
}

// Records that the current project references this font name so it stays selectable in the picker.
// Does NOT mark the font as installed or loaded on this machine.
export function registerFontName(name) {
  const clean = normalizeFontName(name)
  if (!clean) return null
  if (!builtInFonts.includes(clean) && !bundledFonts.includes(clean)) referencedFonts.add(clean)
  return clean
}

export function fontSource(name) {
  const clean = normalizeFontName(name)
  if (!clean) return "custom"
  if (builtInFonts.includes(clean)) return "system"
  if (bundledFonts.includes(clean)) return "bundled"
  return "custom"
}

export function fontStatus(name) {
  const clean = normalizeFontName(name)
  if (!clean) {
    return { family: "", state: FONT_STATES.MISSING, source: "custom", fallback: true, loading: false, error: null }
  }
  const source = fontSource(clean)
  if (loadingFonts.has(clean) || documentHasLoadingFace(clean)) {
    return { family: clean, state: FONT_STATES.LOADING, source, fallback: false, loading: true, error: null }
  }
  if (loadedFonts.has(clean)) {
    return { family: clean, state: FONT_STATES.LOADED, source, fallback: false, loading: false, error: null }
  }
  if (source === "system") {
    return { family: clean, state: FONT_STATES.SYSTEM_UNVERIFIED, source, fallback: false, loading: false, error: null }
  }
  if (source === "bundled") {
    if (bundledStartup.status === "loading") {
      return { family: clean, state: FONT_STATES.LOADING, source, fallback: false, loading: true, error: null }
    }
    if (failedFonts.has(clean)) {
      return { family: clean, state: FONT_STATES.FAILED, source, fallback: true, loading: false, error: failedFonts.get(clean) }
    }
    if (bundledStartup.status === "idle") {
      // In a browser before ensureBundledFonts() runs, wait instead of falsely flagging a bundled
      // family as missing. In non-DOM runtimes without document.fonts.load, bundled faces cannot
      // be queried and stay non-blocking.
      if (hasDocumentFontLoader()) {
        return { family: clean, state: FONT_STATES.LOADING, source, fallback: false, loading: true, error: null }
      }
      return { family: clean, state: FONT_STATES.LOADED, source, fallback: false, loading: false, error: null }
    }
    if (!hasDocumentFontLoader()) {
      return { family: clean, state: FONT_STATES.LOADED, source, fallback: false, loading: false, error: null }
    }
    return { family: clean, state: FONT_STATES.MISSING, source, fallback: true, loading: false, error: null }
  }
  if (customStartup.status === "loading") {
    return { family: clean, state: FONT_STATES.LOADING, source, fallback: false, loading: true, error: null }
  }
  if (failedFonts.has(clean)) {
    return { family: clean, state: FONT_STATES.FAILED, source, fallback: true, loading: false, error: failedFonts.get(clean) }
  }
  return { family: clean, state: FONT_STATES.MISSING, source, fallback: true, loading: false, error: null }
}

export function auditPagesFonts(pages = [], { onlyVisibleText = false } = {}) {
  const byFamily = new Map()
  let hasTextBoxes = false
  for (let index = 0; index < pages.length; index++) {
    const page = pages[index]
    if (!page || !Array.isArray(page.boxes) || !page.boxes.length) continue
    if (onlyVisibleText && !hasVisibleLayer(page, "text")) continue
    for (const box of page.boxes) {
      hasTextBoxes = true
      const family = normalizeFontName(box?.font)
      if (!family) continue
      let entry = byFamily.get(family)
      if (!entry) {
        entry = {
          family,
          status: fontStatus(family),
          pages: [],
          pageMap: new Map(),
          boxCount: 0,
          firstPage: page,
          firstBox: box,
          references: [],
        }
        byFamily.set(family, entry)
      }
      let pageEntry = entry.pageMap.get(page)
      if (!pageEntry) {
        pageEntry = { page, pageIndex: index + 1, pageName: page.name ?? `Trang ${index + 1}`, boxes: [] }
        entry.pageMap.set(page, pageEntry)
        entry.pages.push(pageEntry)
      }
      pageEntry.boxes.push(box)
      entry.boxCount++
      entry.references.push({ page, pageIndex: index + 1, box })
    }
  }
  const entries = [...byFamily.values()].map(({ pageMap, ...entry }) => ({
    ...entry,
    pageCount: entry.pages.length,
  }))
  const fallback = entries.filter((entry) => entry.status.fallback)
  const loading = entries.filter((entry) => entry.status.loading)
  const unverified = entries.filter((entry) => entry.status.state === FONT_STATES.SYSTEM_UNVERIFIED)
  const loaded = entries.filter((entry) => entry.status.state === FONT_STATES.LOADED)
  return {
    pending: loading.length > 0,
    hasTextBoxes,
    entries,
    fallback,
    loading,
    unverified,
    loaded,
  }
}

export function psdFontName(font) {
  return psdFontMap[font] ?? (font.replace(/[^a-zA-Z0-9_-]/g, "") || "ArialMT")
}

const persisted = new Map()
export function fontPersistence(family) {
  return persisted.get(family)
}

export async function loadCustomFont(file, { family: targetFamily, persist = saveCustomFont } = {}) {
  if (!file || !fontExtensions.test(file.name)) throw new Error("Chọn tệp font TTF, OTF, WOFF hoặc WOFF2.")
  if (file.size > 15 * 1024 * 1024) throw new Error("Tệp font vượt quá 15 MB.")
  if (typeof FontFace === "undefined" || !document?.fonts) throw new Error("Trình duyệt không hỗ trợ nạp font cục bộ.")
  const explicitTarget = targetFamily !== undefined && targetFamily !== null
  const family = normalizeFontName(
    explicitTarget ? targetFamily : file.name.replace(fontExtensions, "").replace(/[_-]+/g, " "),
  )
  if (!family) throw new Error("Tên font không hợp lệ.")
  loadingFonts.add(family)
  notifyFontState()
  try {
    const buffer = await file.arrayBuffer()
    const face = new FontFace(family, buffer.slice(0))
    const loaded = await face.load()
    document.fonts.add(loaded)
    // Only record the family as available after FontFace.load() has succeeded.
    registerFontName(family)
    loadedFonts.add(family)
    failedFonts.delete(family)
    persisted.set(family, "session")
    try {
      if (await persist(family, buffer)) persisted.set(family, "stored")
    } catch { /* Keep the loaded face usable, and report session-only status to the caller. */ }
    return family
  } catch (error) {
    if (!loadedFonts.has(family) && (explicitTarget || referencedFonts.has(family) || bundledFonts.includes(family))) {
      failedFonts.set(family, error?.message || "FontFace load failed")
    }
    const wrapped = new Error("Không nạp được tệp font. Tệp có thể bị lỗi hoặc không đúng định dạng.")
    wrapped.code = "FONT_LOAD_FAILED"
    wrapped.family = family
    throw wrapped
  } finally {
    loadingFonts.delete(family)
    notifyFontState()
  }
}

export async function restoreCustomFonts({ onFailure } = {}) {
  if (customStartup.promise) return customStartup.promise
  if (typeof FontFace === "undefined" || !document?.fonts) {
    customStartup = { status: "ready", promise: null }
    return []
  }
  const run = (async () => {
    const saved = await listCustomFonts(onFailure).catch(() => {
      onFailure?.()
      return []
    })
    const restored = []
    for (const { family, buffer } of saved) {
      const clean = normalizeFontName(family)
      if (!clean) continue
      registerFontName(clean)
      try {
        const face = new FontFace(clean, buffer.slice(0))
        const loaded = await face.load()
        if (loadedFonts.has(clean)) continue
        persisted.set(clean, "stored")
        document.fonts.add(loaded)
        loadedFonts.add(clean)
        failedFonts.delete(clean)
        restored.push(clean)
      } catch (error) {
        onFailure?.()
        // Record the failure instead of falsely marking a corrupt stored font as available.
        if (!loadedFonts.has(clean)) failedFonts.set(clean, error?.message || "FontFace load failed")
      }
    }
    return restored
  })()
  customStartup = { status: "loading", promise: run }
  notifyFontState()
  try {
    return await run
  } finally {
    customStartup = { status: "ready", promise: null }
    notifyFontState()
  }
}

// Test-only state reset so unit tests can isolate font tracking without leaking across cases.
export function resetFontTrackingForTests() {
  referencedFonts.clear()
  persisted.clear()
  loadedFonts.clear()
  failedFonts.clear()
  loadingFonts.clear()
  customStartup = { status: "idle", promise: null }
  bundledStartup = { status: "idle", promise: null }
  notifyFontState()
}
