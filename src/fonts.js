import { listCustomFonts, saveCustomFont } from "./web-storage.js"

export const builtInFonts = ["Arial", "Georgia", "Verdana", "Times New Roman"]
// Lettering families bundled as woff2 subsets (latin + latin-ext + vietnamese) from Google Fonts
// under OFL 1.1; the @font-face rules live in style.css and the license texts in
// src/assets/fonts/. Each family was glyph-checked for the full Vietnamese precomposed range
// (U+1EA0-U+1EF9) before inclusion; families without a Vietnamese subset (e.g. Caveat) are out.
export const bundledFonts = ["Baloo 2", "Patrick Hand", "Mali", "Be Vietnam Pro"]
// The faces bundledFonts ships, as CSS font shorthand fragments for document.fonts.load.
const bundledFontLoads = [
  '600 16px "Baloo 2"', '800 16px "Baloo 2"',
  '16px "Patrick Hand"',
  '16px "Mali"', '600 16px "Mali"',
  '16px "Be Vietnam Pro"', '700 16px "Be Vietnam Pro"',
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
const customFonts = new Set()
const fontExtensions = /\.(ttf|otf|woff2?)$/i

export function allFonts() {
  return [...builtInFonts, ...bundledFonts, ...customFonts]
}

// Loads the bundled faces so the first canvas paint measures real lettering metrics instead of
// the sans-serif fallback. The sample text matters: the faces ship as unicode-range subsets, and
// load() with empty text matches no subset, loads nothing and reports success. Failures are
// swallowed per face: a missing file degrades to the same fallback a system font miss always
// has, never to a broken editor.
const bundledFontSample =
  "AaBbCcEeGgHhIiKkMmNnOoPpRrSsTtUuXxYyĐđƠơƯưĂăÂâÊêÔôếềểễệộợứừự0123456789"

export async function ensureBundledFonts() {
  if (typeof document === "undefined" || !document?.fonts?.load) return []
  const loaded = []
  for (const face of bundledFontLoads) {
    try {
      const faces = await document.fonts.load(face, bundledFontSample)
      if (faces.length) loaded.push(face)
    } catch {
      // A face that cannot load falls back silently, exactly like an absent system font.
    }
  }
  return loaded
}

// The one place a font name is cleaned. Shared so a name can be validated without teaching the
// picker a family that is not in the project yet.
export function normalizeFontName(name) {
  if (typeof name !== "string") return null
  const clean = name.trim().replace(/[\u0000-\u001f"\\]/g, "").slice(0, 80)
  return clean || null
}

export function registerFontName(name) {
  const clean = normalizeFontName(name)
  if (!clean) return null
  if (!builtInFonts.includes(clean) && !bundledFonts.includes(clean)) customFonts.add(clean)
  return clean
}

export function psdFontName(font) {
  return psdFontMap[font] ?? (font.replace(/[^a-zA-Z0-9_-]/g, "") || "ArialMT")
}

export async function loadCustomFont(file) {
  if (!file || !fontExtensions.test(file.name)) throw new Error("Chọn tệp font TTF, OTF, WOFF hoặc WOFF2.")
  if (file.size > 15 * 1024 * 1024) throw new Error("Tệp font vượt quá 15 MB.")
  if (typeof FontFace === "undefined" || !document?.fonts) throw new Error("Trình duyệt không hỗ trợ nạp font cục bộ.")
  const family = registerFontName(file.name.replace(fontExtensions, "").replace(/[_-]+/g, " "))
  if (!family) throw new Error("Tên font không hợp lệ.")
  const buffer = await file.arrayBuffer()
  const face = new FontFace(family, buffer.slice(0))
  const loaded = await face.load()
  document.fonts.add(loaded)
  await saveCustomFont(family, buffer).catch(() => {})
  return family
}

export async function restoreCustomFonts() {
  if (typeof FontFace === "undefined" || !document?.fonts) return []
  const saved = await listCustomFonts().catch(() => [])
  const restored = []
  for (const { family, buffer } of saved) {
    const clean = registerFontName(family)
    if (!clean) continue
    try {
      const face = new FontFace(clean, buffer.slice(0))
      const loaded = await face.load()
      document.fonts.add(loaded)
      restored.push(clean)
    } catch {
      // Skip corrupt stored font entry.
    }
  }
  return restored
}
