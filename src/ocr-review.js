// E07 + H-T06: OCR quality review & correction ledger.
// Displays explicit `unknown` when confidence was never measured, compares raw OCR vs edited source,
// offers strictly local glossary suggestions via terminology-graph word boundaries without
// fabricating OCR, invalidates translation stamps on source changes, and preserves manual edits.

import { layerLocked, pageLayers } from "./layers.js"
import { overlapScore } from "./placement.js"
import { parseTerminologyGraph, resolveTerms } from "./terminology-graph.js"
import { sourceTextOf } from "./translation-memory.js"

export const OCR_REVIEW_FILTERS = Object.freeze(["all", "low-confidence", "unknown", "missing-order"])
export const DEFAULT_LOW_CONFIDENCE_THRESHOLD = 70
const MAX_SOURCE_TEXT_LENGTH = 16000

function normalizeText(value) {
  return String(value ?? "").normalize("NFC").trim()
}

function buildLocalSuggestions(text, glossaryGraph) {
  const clean = normalizeText(text)
  if (!clean || !glossaryGraph?.terms?.length) return []
  const hits = resolveTerms(glossaryGraph, clean, { limit: 5 })
  return hits.slice(0, 5).map((hit) => ({
    source: hit.source,
    target: hit.target,
    matchedForm: hit.matched ?? hit.source,
    kind: "glossary",
  }))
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
  const list = Array.isArray(pages) ? pages.filter(Boolean) : []
  const glossaryGraph = glossary ? parseTerminologyGraph(String(glossary)) : null
  const activeFilter = OCR_REVIEW_FILTERS.includes(filter) ? filter : "all"

  const entries = []
  let totalBoxes = 0
  let lowCount = 0
  let unknownCount = 0
  let missingOrderCount = 0

  for (let pIdx = 0; pIdx < list.length; pIdx++) {
    if (Number.isInteger(pageIndex) && pIdx + 1 !== pageIndex) continue
    const page = list[pIdx]
    const boxes = Array.isArray(page.boxes) ? page.boxes : []
    for (let bi = 0; bi < boxes.length; bi++) {
      const box = boxes[bi]
      if (!box) continue
      totalBoxes++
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
      // Compare raw OCR text against edited source (never against translated target text),
      // so machine-translated boxes are not falsely marked as manually edited OCR.
      const sourceNow = typeof box.script?.source === "string" && box.script.source
        ? box.script.source
        : (box.translationStamp?.source ?? currentText)
      const manualEdited = Boolean(
        box.ocrManualEdited ||
        box.script?.status === "manual" ||
        (typeof box.ocrRawText === "string" && normalizeText(box.ocrRawText) !== normalizeText(sourceNow)),
      )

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
        suggestions: buildLocalSuggestions(rawOcrText || currentText, glossaryGraph),
      })
    }
  }

  const cap = Math.max(1, Math.min(200, Math.trunc(limit) || 100))
  return {
    filter: activeFilter,
    lowThreshold,
    counts: {
      total: entries.length,
      totalBoxes,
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
  const textLayers = pageLayers(page).filter((l) => l.kind === "text")
  if (!textLayers.length || textLayers.some((l) => layerLocked(l))) {
    return { ok: false, code: "LAYER_LOCKED", applied: 0 }
  }
  const updates = []
  for (const edit of corrections ?? []) {
    const box = (page.boxes ?? []).find((b) => b.id === edit.boxId)
    if (!box) continue
    const nextSource = String(edit.sourceText ?? "").trim()
    if (!nextSource || nextSource.length > MAX_SOURCE_TEXT_LENGTH) continue
    const prevSource = box.script?.source ?? box.ocrRawText ?? box.text ?? ""
    if (prevSource === nextSource && (edit.updateBoxText !== true || box.text === nextSource)) continue
    updates.push({ box, nextSource, updateBoxText: edit.updateBoxText === true })
  }
  if (!updates.length) return { ok: true, code: null, applied: 0 }

  checkpoint?.()
  for (const { box, nextSource, updateBoxText } of updates) {
    if (box.ocrRawText === undefined) box.ocrRawText = box.script?.source ?? box.text ?? ""
    box.script = {
      speaker: String(box.script?.speaker ?? ""),
      status: String(box.script?.status || "draft"),
      notes: String(box.script?.notes ?? ""),
      source: nextSource,
    }
    box.ocrManualEdited = true
    if (updateBoxText) box.text = nextSource
    // Source text changed: invalidate translation stamp so incremental translation flags it stale.
    delete box.translationStamp
  }
  return { ok: true, code: null, applied: updates.length }
}

function lineNormalizedRect(line) {
  if (Array.isArray(line?.box) && line.box.length === 4) {
    const [l, t, r, b] = line.box
    if ([l, t, r, b].every(Number.isFinite) && r > l && b > t) {
      const scale = Math.max(l, t, r, b) > 1.5 ? 1000 : 1
      return { x: l / scale, y: t / scale, w: (r - l) / scale, h: (b - t) / scale }
    }
  }
  if ([line?.x, line?.y, line?.w, line?.h].every(Number.isFinite) && line.w > 0 && line.h > 0) {
    return { x: line.x, y: line.y, w: line.w, h: line.h }
  }
  return null
}

/**
 * Merges a fresh OCR rerun onto a page while strictly preserving boxes with manual text edits.
 * Matches by explicit `boxId` first, then by spatial overlap for real OCR lines `{ text, box: [l,t,r,b] }`.
 */
export function preserveManualTextOnOcrRerun(existingBoxes = [], freshLines = []) {
  const manualBoxes = (existingBoxes ?? []).filter(
    (b) => b && (b.ocrManualEdited || b.script?.status === "manual"),
  )
  const manualById = new Map(manualBoxes.map((b) => [b.id, b]))
  return (freshLines ?? []).map((line) => {
    let manual = line?.boxId ? manualById.get(line.boxId) ?? null : null
    if (!manual) {
      const rect = lineNormalizedRect(line)
      if (rect) {
        let bestScore = 0.35
        for (const candidate of manualBoxes) {
          if (![candidate.x, candidate.y, candidate.w, candidate.h].every(Number.isFinite)) continue
          const score = overlapScore(rect, candidate)
          if (score > bestScore) {
            bestScore = score
            manual = candidate
          }
        }
      }
    }
    if (!manual) return { ...line, preservedManual: false }
    return {
      ...line,
      text: manual.text,
      source: manual.script?.source ?? line.text,
      preservedManual: true,
    }
  })
}
