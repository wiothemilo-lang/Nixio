// N04: SFX lettering composer.
// Builds on existing warp (arc/arcDown/wave), rotation, strokeWidth, shadowBlur, uppercase, and
// vertical text properties to generate deterministic non-destructive SFX treatments that retain
// full editable text and preview/export/PSD parity.

import { clamp } from "./canvas.js"
import { FONT_STATES, fontStatus } from "./fonts.js"
import { layerLocked, pageLayers } from "./layers.js"

export const SFX_EMPHASIS_LEVELS = Object.freeze(["subtle", "impact", "explosive"])

function textLayerLocked(page) {
  const layers = pageLayers(page).filter((l) => l.kind === "text")
  return !layers.length || layers.some((l) => layerLocked(l))
}

function suggestLineBreaks(text, vertical) {
  const clean = String(text ?? "").trim()
  if (!clean || vertical || clean.length <= 10 || clean.includes("\n")) return clean
  const words = clean.split(/\s+/)
  if (words.length < 2) return clean
  const mid = Math.ceil(words.length / 2)
  return words.slice(0, mid).join(" ") + "\n" + words.slice(mid).join(" ")
}

/**
 * Generates 3 deterministic SFX lettering treatments for a box without mutating it.
 */
export function generateSfxTreatments(page, box, {
  emphasis = "impact",
  darkBackground = false,
  statusFn = fontStatus,
} = {}) {
  if (!page || !box) return { ok: false, code: "BOX_MISSING", treatments: [] }
  const locked = textLayerLocked(page)
  const level = SFX_EMPHASIS_LEVELS.includes(emphasis) ? emphasis : "impact"
  const currentFont = box.font || "Baloo 2"
  const fontInfo = statusFn(currentFont)
  const fontDisabled = fontInfo.state === FONT_STATES.MISSING || fontInfo.state === FONT_STATES.FAILED

  const imgW = page.image?.naturalWidth || 800
  const imgH = page.image?.naturalHeight || 1200
  const boxPxW = Math.max(24, (box.w || 0.2) * imgW)
  const boxPxH = Math.max(24, (box.h || 0.1) * imgH)
  const tallRegion = boxPxH > boxPxW * 1.45
  const baseSize = clamp(Math.round(Math.min(boxPxW, boxPxH) * (level === "explosive" ? 0.42 : level === "impact" ? 0.34 : 0.26)), 18, 120)

  const fg = darkBackground ? "#ffffff" : "#111111"
  const stroke = darkBackground ? "#111111" : "#ffffff"
  const shadow = darkBackground ? "#000000" : "#222222"

  const treatments = [
    {
      id: `sfx-arc-${level}`,
      label: "Dynamic Arc",
      emphasis: level,
      suggestedTextLayout: suggestLineBreaks(box.text, false),
      patch: {
        size: baseSize,
        bold: true,
        italic: false,
        uppercase: true,
        vertical: false,
        rotation: level === "explosive" ? -14 : level === "impact" ? -8 : -4,
        warp: "arc",
        warpAmount: level === "explosive" ? 28 : level === "impact" ? 18 : 10,
        color: fg,
        strokeWidth: level === "explosive" ? 6 : level === "impact" ? 4 : 2,
        strokeColor: stroke,
        shadowBlur: level === "explosive" ? 8 : 4,
        shadowColor: shadow,
        fill: false,
        bubbleFit: false,
        lineHeight: 1.02,
      },
      psdEditablePreserved: true,
      psdWarpPreserved: false,
    },
    {
      id: `sfx-wave-${level}`,
      label: "Motion Wave",
      emphasis: level,
      suggestedTextLayout: suggestLineBreaks(box.text, false),
      patch: {
        size: clamp(Math.round(baseSize * 0.94), 16, 110),
        bold: true,
        italic: true,
        uppercase: true,
        vertical: false,
        rotation: level === "explosive" ? 10 : 5,
        warp: "wave",
        warpAmount: level === "explosive" ? 24 : 14,
        color: fg,
        strokeWidth: level === "explosive" ? 5 : 3,
        strokeColor: stroke,
        shadowBlur: 5,
        shadowColor: shadow,
        fill: false,
        bubbleFit: false,
        lineHeight: 1.05,
      },
      psdEditablePreserved: true,
      psdWarpPreserved: false,
    },
    {
      id: `sfx-vertical-punch-${level}`,
      label: tallRegion ? "Vertical Drop" : "Flat Impact",
      emphasis: level,
      suggestedTextLayout: String(box.text ?? "").trim(),
      patch: {
        size: clamp(Math.round(baseSize * (tallRegion ? 0.9 : 1.08)), 16, 120),
        bold: true,
        italic: false,
        uppercase: !tallRegion,
        vertical: tallRegion,
        rotation: tallRegion ? 0 : -6,
        warp: "none",
        warpAmount: 0,
        color: fg,
        strokeWidth: level === "explosive" ? 7 : 4,
        strokeColor: stroke,
        shadowBlur: level === "explosive" ? 10 : 5,
        shadowColor: shadow,
        fill: false,
        bubbleFit: false,
        lineHeight: 0.98,
      },
      psdEditablePreserved: true,
      psdWarpPreserved: true,
    },
  ]

  return {
    ok: true,
    pageId: page.id,
    boxId: box.id,
    locked,
    fontDisabled,
    fontWarning: fontDisabled ? `Font "${currentFont}" is unavailable; choose a loaded font before export.` : null,
    treatments,
  }
}

export function applySfxTreatment(page, boxId, treatment, { applyLineBreaks = false, checkpoint = null } = {}) {
  if (!page || !treatment?.patch) return { ok: false, code: "INVALID_ARGS" }
  if (textLayerLocked(page)) return { ok: false, code: "LAYER_LOCKED" }
  const box = (page.boxes ?? []).find((b) => b.id === boxId)
  if (!box) return { ok: false, code: "BOX_MISSING" }
  checkpoint?.()
  const { text: _ignoredText, ...styleOnly } = treatment.patch
  Object.assign(box, styleOnly)
  if (applyLineBreaks && treatment.suggestedTextLayout) {
    box.text = treatment.suggestedTextLayout
  }
  return { ok: true, code: null }
}
