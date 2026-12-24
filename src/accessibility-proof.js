// N11 + H-T20: Accessibility proof view for exported comic.
// Evaluates rendered text size at declared display widths, WCAG contrast ratio against sampled
// background luminance, near-transparent text, grayscale/contrast modes, and optional user-authored
// alt-text sidecar export without altering the default ZIP archive schema.

import { textOverflows } from "./canvas.js"
import { inspectPrivate } from "./production-data.js"

export const ACCESSIBILITY_MODES = Object.freeze(["normal", "grayscale", "high-contrast", "reduced-zoom"])
export const MIN_READABLE_CSS_PX = 11
export const WCAG_AA_NORMAL_CONTRAST = 4.5
export const WCAG_AA_LARGE_CONTRAST = 3.0
export const WCAG_AAA_NORMAL_CONTRAST = 7.0
export const WCAG_AAA_LARGE_CONTRAST = 4.5
// WCAG 2.1 defines large text as 18pt (24 CSS px) regular or 14pt (18.66 CSS px) bold.
export const WCAG_LARGE_NORMAL_PX = 24
export const WCAG_LARGE_BOLD_PX = 18.66

function parseHexRgb(hex) {
  const raw = String(hex ?? "").trim()
  const full = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(raw)
  if (full) {
    return { r: parseInt(full[1], 16), g: parseInt(full[2], 16), b: parseInt(full[3], 16) }
  }
  const short = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(raw)
  if (short) {
    return {
      r: parseInt(short[1] + short[1], 16),
      g: parseInt(short[2] + short[2], 16),
      b: parseInt(short[3] + short[3], 16),
    }
  }
  return { r: 23, g: 23, b: 23 }
}

function srgbToLinear(channel) {
  const c = channel / 255
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4)
}

export function relativeLuminance({ r, g, b }) {
  return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b)
}

function toGrayscaleRgb({ r, g, b }) {
  const y = Math.round(0.2126 * r + 0.7152 * g + 0.0722 * b)
  return { r: y, g: y, b: y }
}

export function wcagContrastRatio(rgbA, rgbB) {
  const l1 = relativeLuminance(rgbA)
  const l2 = relativeLuminance(rgbB)
  const lighter = Math.max(l1, l2)
  const darker = Math.min(l1, l2)
  return Math.round(((lighter + 0.05) / (darker + 0.05)) * 100) / 100
}

function medianValue(nums) {
  const sorted = [...nums].sort((a, b) => a - b)
  return sorted[Math.floor(sorted.length / 2)]
}

function sampleBackgroundRgb(box, pageRgba, width, height) {
  if (box.fill) return parseHexRgb(box.fillColor || "#ffffff")
  if (!pageRgba || !width || !height || pageRgba.byteLength !== width * height * 4) return null
  // Sample 5 points (4 inset corners + center) and take per-channel median so a single ink stroke
  // pixel at the box midpoint does not skew background contrast.
  const coords = [
    [0.5, 0.5],
    [0.15, 0.15],
    [0.85, 0.15],
    [0.15, 0.85],
    [0.85, 0.85],
  ]
  const rs = []
  const gs = []
  const bs = []
  for (const [fx, fy] of coords) {
    const px = Math.max(0, Math.min(width - 1, Math.floor((box.x + box.w * fx) * width)))
    const py = Math.max(0, Math.min(height - 1, Math.floor((box.y + box.h * fy) * height)))
    const o = (py * width + px) * 4
    const a = pageRgba[o + 3]
    rs.push(Math.round((pageRgba[o] * a + 255 * (255 - a)) / 255))
    gs.push(Math.round((pageRgba[o + 1] * a + 255 * (255 - a)) / 255))
    bs.push(Math.round((pageRgba[o + 2] * a + 255 * (255 - a)) / 255))
  }
  return { r: medianValue(rs), g: medianValue(gs), b: medianValue(bs) }
}

/**
 * Audits comic page legibility and contrast at a declared display width.
 * Never mutates page data and never fabricates visual alt-text descriptions.
 */
export function evaluateAccessibilityProof(page, {
  displayWidth = 390,
  mode = "normal",
  textLayerOpacity = 1,
  pageRgba = null,
  pageRgbaWidth = null,
  pageRgbaHeight = null,
  overflowFn = textOverflows,
} = {}) {
  if (!page) return { ok: false, code: "PAGE_MISSING", diagnostics: [] }
  const widthPx = Number(displayWidth)
  if (!Number.isFinite(widthPx) || widthPx < 200 || widthPx > 3840) {
    return { ok: false, code: "INVALID_DISPLAY_WIDTH", error: "displayWidth must be between 200 and 3840 px." }
  }
  const activeMode = ACCESSIBILITY_MODES.includes(mode) ? mode : "normal"
  const natW = page.image?.naturalWidth || 800
  const natH = page.image?.naturalHeight || 1200
  const rgbaW = Number.isInteger(pageRgbaWidth) && pageRgbaWidth > 0 ? pageRgbaWidth : natW
  const rgbaH = Number.isInteger(pageRgbaHeight) && pageRgbaHeight > 0 ? pageRgbaHeight : natH
  const scale = (widthPx / natW) * (activeMode === "reduced-zoom" ? 0.75 : 1)
  const rawOp = textLayerOpacity === null || textLayerOpacity === undefined ? 1 : Number(textLayerOpacity)
  const opacity = Number.isFinite(rawOp) ? Math.max(0, Math.min(1, rawOp)) : 1

  const diagnostics = []
  let smallTextCount = 0
  let lowContrastCount = 0
  let unknownContrastCount = 0
  let transparentTextCount = 0
  let croppedGlyphCount = 0

  for (let i = 0; i < (page.boxes ?? []).length; i++) {
    const box = page.boxes[i]
    const effectivePx = Math.round((Number(box.size) || 24) * scale * 10) / 10
    const fgRaw = parseHexRgb(box.color || "#171717")
    const bgRgb = sampleBackgroundRgb(box, pageRgba, rgbaW, rgbaH)
    const warnings = []

    if (effectivePx < MIN_READABLE_CSS_PX) {
      smallTextCount++
      warnings.push("small-effective-text")
    }
    if (opacity < 0.35) {
      transparentTextCount++
      warnings.push("nearly-transparent-text")
    }

    let contrastRatio = null
    if (!bgRgb) {
      unknownContrastCount++
      warnings.push("contrast-unknown-no-sample")
    } else {
      // Composite foreground over background using textLayerOpacity.
      let fg = {
        r: Math.round(fgRaw.r * opacity + bgRgb.r * (1 - opacity)),
        g: Math.round(fgRaw.g * opacity + bgRgb.g * (1 - opacity)),
        b: Math.round(fgRaw.b * opacity + bgRgb.b * (1 - opacity)),
      }
      let bg = bgRgb
      if (activeMode === "grayscale") {
        fg = toGrayscaleRgb(fg)
        bg = toGrayscaleRgb(bg)
      }
      contrastRatio = wcagContrastRatio(fg, bg)
      const isLarge = effectivePx >= WCAG_LARGE_NORMAL_PX || (Boolean(box.bold) && effectivePx >= WCAG_LARGE_BOLD_PX)
      const threshold = activeMode === "high-contrast"
        ? (isLarge ? WCAG_AAA_LARGE_CONTRAST : WCAG_AAA_NORMAL_CONTRAST)
        : (isLarge ? WCAG_AA_LARGE_CONTRAST : WCAG_AA_NORMAL_CONTRAST)
      if (contrastRatio < threshold) {
        lowContrastCount++
        warnings.push("low-contrast")
      }
    }

    let overflows = false
    try { overflows = Boolean(overflowFn(page, box)) } catch { overflows = false }
    if (overflows) {
      croppedGlyphCount++
      warnings.push("cropped-or-overflowing-glyph")
    }

    diagnostics.push({
      boxId: box.id,
      boxIndex: i,
      effectiveCssPx: effectivePx,
      contrastRatio,
      textLayerOpacity: opacity,
      warnings,
    })
  }

  return {
    ok: true,
    pageId: page.id,
    pageName: page.name ?? "",
    displayWidth: widthPx,
    mode: activeMode,
    scale: Math.round(scale * 1000) / 1000,
    summary: {
      totalBoxes: diagnostics.length,
      smallTextCount,
      lowContrastCount,
      unknownContrastCount,
      transparentTextCount,
      croppedGlyphCount,
    },
    diagnostics,
  }
}

/**
 * Builds an optional separate alt-text metadata sidecar ONLY for user-authored authorized panels.
 * Never alters default export ZIP schema.
 */
export function buildAltTextSidecar(entries = [], { projectId = null } = {}) {
  const clean = []
  for (const item of entries ?? []) {
    if (!item?.authorized || typeof item.altText !== "string" || !item.altText.trim()) continue
    clean.push({
      pageId: String(item.pageId ?? ""),
      panelIndex: Math.max(1, Math.trunc(item.panelIndex) || 1),
      altText: item.altText.trim().slice(0, 600),
      authoredByUser: true,
    })
  }
  const payload = {
    schema: "nixio.accessibility-alt-sidecar",
    version: 1,
    projectId: projectId ? String(projectId) : null,
    separateFromDefaultZip: true,
    panels: clean,
  }
  inspectPrivate(payload)
  return {
    fileName: "accessibility-alt.json",
    payload,
    json: JSON.stringify(payload, null, 2),
  }
}
