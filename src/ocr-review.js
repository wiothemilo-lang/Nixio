// E07 + H-T06: OCR quality review & correction ledger.
// Displays explicit `unknown` when confidence was never measured, compares raw OCR vs edited text,
// offers strictly local glossary/dictionary suggestions without fabricating OCR, invalidates
// translation stamps when source text changes, and preserves manual edits across reruns.

import { parseTerminologyGraph } from "./terminology-graph.js"
import { sourceTextOf } from "./translation-memory.js"
import { layerLocked, pageLayers } from "./layers.js"

export const OCR_REVIEW_FILTERS = Object.freeze(["all", "low-confidence", "unknown", "missing-order"])
export const DEFAULT_LOW_CONFIDENCE_THRESHOLD = 70

function normalizeText(value) {
  return String(value ?? "").normalize("NFC").trim()
}

function buildLocalSuggestions(text, glossaryTerms) {
  const clean = normalizeText(text)
  if (!clean || !glossaryTerms.length) return []
  const lower = clean.toLowerCase()
  const suggestions = []
  for (const term of glossaryTerms) {
    const candidates = [term.source, ...(term.aliases ?? [])].map(normalizeText).filter(Boolean)
    for (const candidate of candidates) {
      const cLower = candidate.toLowerCase()
      if (cLower === lower || lower.includes(cLower)) {
        suggestions.push({
          source: term.source,
          target: term.target,
          matchedForm: candidate,
          kind: "glossary",
        })
        break
      }
    }
    if (suggestions.length >= 5) break
  }
  return suggestions
}

export function classifyOcrConfidence(confidence, lowThreshold = DEFAULT_LOW_CONFIDENCE_THRESHOLD) {
  if (typeof confidence !== "number" || !Number.isFinite(confidence)) return "unknown"
  if (confidence < lowThreshold) return "low"
  if (confidence < 85) return "medium"
  return "high"
}

/**
 * Builds a bounded OCR quality review ledger across selected pages.
 */
export function buildOcrReviewLedger(pages = [], {
  pageIndex = null,
  filter = "all",
  lowThreshold = DEFAULT_LOW_CONFIDENCE_THRESHOLD,
  glossary = "",
  limit = 100,
} = {}) {
  const list = Array.isArray(pages) ? pages : []
  const terms = parseTerminologyGraph(glossary ?? "").terms ?? []
  const activeFilter = OCR_REVIEW_FILTERS.includes(filter) ? filter : "all"

  const entries = []
  let lowCount = 0
  let unknownCount = 0
  let missingOrderCount = 0

  for (let pIdx = 0; pIdx < list.length; pIdx++) {
    if (Number.isInteger(pageIndex) && pIdx + 1 !== pageIndex) continue
    const page = list[pIdx]
    const boxes = Array.isArray(page.boxes) ? page.boxes : []
    for (let bi = 0; bi < boxes.length; bi++) {
      const box = boxes[bi]
      const confidence = typeof box.ocrConfidence === "number" && Number.isFinite(box.ocrConfidence)
        ? Math.round(box.ocrConfidence * 10) / 10
        : null
      const bucket = classifyOcrConfidence(confidence, lowThreshold)
      const rawOcrText = typeof box.ocrRawText === "string"
        ? box.ocrRawText
        : typeof box.script?.source === "string"
          ? box.script.source
          : sourceTextOf(box)
      const currentText = String(box.text ?? "")
      const hasValidRect = Number.isFinite(box.x) && Number.isFinite(box.y) && Number.isFinite(box.w) && Number.isFinite(box.h) && box.w > 0 && box.h > 0
      const missingOrder = !hasValidRect
      const manualEdited = Boolean(box.ocrManualEdited || (rawOcrText && normalizeText(rawOcrText) !== normalizeText(currentText)))

      if (bucket === "low") lowCount++
      if (bucket === "unknown") unknownCount++
      if (missingOrder) missingOrderCount++

      if (activeFilter === "low-confidence" && bucket !== "low") continue
      if (activeFilter === "unknown" && bucket !== "unknown") continue
      if (activeFilter === "missing-order" && !missingOrder) continue

      entries.push({
        pageId: page.id,
        pageIndex: pIdx + 1,
        pageName: page.name ?? "",
        boxId: box.id,
        boxIndex: bi,
        confidence,
        confidenceBucket: bucket,
        language: box.ocrLanguage ?? page.ocrLanguage ?? "unknown",
        rawOcrText,
        currentText,
        manualEdited,
        missingOrder,
        suggestions: buildLocalSuggestions(rawOcrText || currentText, terms),
      })
    }
  }

  const cap = Math.max(1, Math.min(200, Math.trunc(limit) || 100))
  return {
    filter: activeFilter,
    lowThreshold,
    counts: {
      total: entries.length,
      lowConfidence: lowCount,
      unknownConfidence: unknownCount,
      missingOrder: missingOrderCount,
    },
    truncated: entries.length > cap,
    items: entries.slice(0, cap),
  }
}

/**
 * Applies user OCR source corrections in a single Undo checkpoint.
 * Changing source text invalidates any stale `translationStamp` and marks `ocrManualEdited = true`
 * so subsequent OCR reruns preserve manual corrections.
 */
export function applyOcrCorrections(page, corrections = [], { checkpoint = null } = {}) {
  if (!page) return { ok: false, code: "PAGE_MISSING", applied: 0 }
  const textLayer = pageLayers(page).find((l) => l.kind === "text")
  if (!textLayer || layerLocked(textLayer)) {
    return { ok: false, code: "LAYER_LOCKED", applied: 0 }
  }
  const updates = []
  for (const edit of corrections ?? []) {
    const box = (page.boxes ?? []).find((b) => b.id === edit.boxId)
    if (!box) continue
    const nextSource = String(edit.sourceText ?? "").trim()
    if (!nextSource) continue
    const prevSource = box.script?.source ?? box.ocrRawText ?? box.text ?? ""
    if (prevSource === nextSource && (edit.updateBoxText !== true || box.text === nextSource)) continue
    updates.push({ box, nextSource, updateBoxText: edit.updateBoxText === true })
  }
  if (!updates.length) return { ok: true, code: null, applied: 0 }

  checkpoint?.()
  for (const { box, nextSource, updateBoxText } of updates) {
    if (box.ocrRawText === undefined) box.ocrRawText = box.script?.source ?? box.text ?? ""
    box.script = { ...(box.script ?? { speaker: "", status: "draft", notes: "" }), source: nextSource }
    box.ocrManualEdited = true
    if (updateBoxText) box.text = nextSource
    // Source text changed: invalidate translation stamp so incremental translation flags it stale.
    delete box.translationStamp
  }
  return { ok: true, code: null, applied: updates.length }
}

/**
 * Merges a fresh OCR rerun onto a page while strictly preserving boxes with manual text edits.
 */
export function preserveManualTextOnOcrRerun(existingBoxes = [], freshLines = []) {
  const manualById = new Map(
    (existingBoxes ?? [])
      .filter((b) => b.ocrManualEdited)
      .map((b) => [b.id, b]),
  )
  return (freshLines ?? []).map((line) => {
    const manual = line.boxId ? manualById.get(line.boxId) : null
    if (!manual) return { ...line, preservedManual: false }
    return {
      ...line,
      text: manual.text,
      source: manual.script?.source ?? line.text,
      preservedManual: true,
    }
  })
}
