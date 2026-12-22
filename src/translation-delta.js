// E08 + H-T05: Translation review delta dashboard.
// Classifies each dialogue line into new / stale / approved / conflicting-source / changed-glossary /
// manual-kept based on existing translation stamps, glossary, style guide, notes & speaker metadata.
// Strictly preserves #224 Keep/manual decisions during bulk operations and never auto-accepts fuzzy TM.

import { boxTextStamp } from "./qa-review.js"
import { sourceTextOf } from "./translation-memory.js"
import { translationSignature } from "./translation.js"
import { layerLocked, pageLayers } from "./layers.js"

export const DELTA_STATES = Object.freeze([
  "new",
  "stale",
  "approved",
  "conflicting-source",
  "changed-glossary",
  "manual-kept",
])

function normalize(value) {
  return String(value ?? "").normalize("NFC").trim()
}

function glossaryDigest(glossary) {
  return boxTextStamp(normalize(glossary))
}

function styleDigest(styleGuide) {
  return boxTextStamp(JSON.stringify(styleGuide ?? null))
}

/**
 * Classifies every dialogue box across pages (or one page) with exact delta status and reason.
 */
export function buildTranslationDelta(pages = [], {
  pageIndex = null,
  settings = {},
  styleGuide = null,
  seriesRevision = "",
  incomingByBoxId = null,
  decisionsByBoxId = null,
  stateFilter = "all",
  limit = 120,
} = {}) {
  const list = Array.isArray(pages) ? pages : []
  const currentSig = translationSignature(settings)
  const currentGlossaryHash = glossaryDigest(settings.glossary ?? "")
  const currentStyleHash = styleDigest(styleGuide)
  const currentNotes = normalize(settings.notes ?? "")

  const rows = []
  const counts = Object.fromEntries(DELTA_STATES.map((s) => [s, 0]))

  for (let pIdx = 0; pIdx < list.length; pIdx++) {
    if (Number.isInteger(pageIndex) && pIdx + 1 !== pageIndex) continue
    const page = list[pIdx]
    const boxes = Array.isArray(page.boxes) ? page.boxes : []
    for (let bi = 0; bi < boxes.length; bi++) {
      const box = boxes[bi]
      const id = box.exchangeId || box.id
      const stamp = box.translationStamp ?? null
      const currentSource = normalize(box.script?.source ?? stamp?.source ?? sourceTextOf(box))
      const currentText = String(box.text ?? "")
      const incoming = incomingByBoxId?.get?.(id) ?? incomingByBoxId?.[id] ?? null
      const priorDecision = decisionsByBoxId?.get?.(id) ?? decisionsByBoxId?.[id] ?? null

      let deltaState = "new"
      let reason = "no-translation-stamp"

      if (priorDecision === "keep" || priorDecision === "manual" || box.script?.status === "manual") {
        deltaState = "manual-kept"
        reason = "user-manual-decision-preserved"
      } else if (incoming && incoming.source !== undefined && normalize(incoming.source) !== currentSource && currentSource) {
        deltaState = "conflicting-source"
        reason = "incoming-source-differs-from-live"
      } else if (!stamp) {
        deltaState = box.script?.status === "approved" ? "approved" : "new"
        reason = deltaState === "approved" ? "marked-approved" : "untranslated-or-new"
      } else if (stamp.source && currentSource && normalize(stamp.source) !== currentSource) {
        deltaState = "conflicting-source"
        reason = "source-text-changed"
      } else if (stamp.glossaryHash && stamp.glossaryHash !== currentGlossaryHash) {
        deltaState = "changed-glossary"
        reason = "glossary-updated"
      } else if (stamp.styleHash && stamp.styleHash !== currentStyleHash) {
        deltaState = "stale"
        reason = "style-guide-updated"
      } else if (stamp.notes !== undefined && normalize(stamp.notes) !== currentNotes) {
        deltaState = "stale"
        reason = "translation-notes-updated"
      } else if (stamp.seriesRevision !== undefined && seriesRevision && stamp.seriesRevision !== seriesRevision) {
        deltaState = "changed-glossary"
        reason = "series-profile-updated"
      } else if (stamp.speaker !== undefined && normalize(stamp.speaker) !== normalize(box.script?.speaker ?? "")) {
        deltaState = "stale"
        reason = "speaker-changed"
      } else if (stamp.signature && stamp.signature !== currentSig) {
        deltaState = "stale"
        reason = "settings-signature-changed"
      } else {
        deltaState = "approved"
        reason = "up-to-date"
      }

      counts[deltaState]++
      if (stateFilter !== "all" && deltaState !== stateFilter) continue

      rows.push({
        id,
        boxId: box.id,
        pageId: page.id,
        pageIndex: pIdx + 1,
        pageName: page.name ?? "",
        boxIndex: bi,
        state: deltaState,
        reason,
        source: currentSource,
        previousDraft: stamp?.target ?? box.script?.base ?? null,
        currentText,
        proposedText: incoming?.text ?? null,
        speaker: box.script?.speaker ?? "",
        notes: box.script?.notes ?? "",
        decision: priorDecision ?? null,
        fuzzyCandidate: incoming?.fuzzy === true,
      })
    }
  }

  const cap = Math.max(1, Math.min(250, Math.trunc(limit) || 120))
  return {
    stateFilter,
    counts,
    total: rows.length,
    unresolvedCount: rows.filter((r) => r.state !== "approved" && r.state !== "manual-kept").length,
    truncated: rows.length > cap,
    rows: rows.slice(0, cap),
  }
}

/**
 * Bulk-selects incoming translations ONLY for rows that are eligible and NEVER overwrites
 * #224 preserved `keep` / `manual` decisions or fuzzy-only suggestions.
 */
export function selectBulkDeltaAccept(rows = [], existingDecisions = {}) {
  const next = { ...existingDecisions }
  let accepted = 0
  let preserved = 0
  let skippedFuzzy = 0

  for (const row of rows) {
    const current = next[row.id] ?? row.decision
    if (current === "keep" || current === "manual" || row.state === "manual-kept") {
      preserved++
      continue
    }
    if (row.fuzzyCandidate) {
      skippedFuzzy++
      continue
    }
    if (row.proposedText && row.state !== "conflicting-source") {
      next[row.id] = "accept-proposed"
      accepted++
    }
  }
  return { decisions: next, accepted, preserved, skippedFuzzy }
}

/**
 * Applies chosen per-line translation delta decisions in one Undo checkpoint.
 * Preserves edited notes when source is unchanged, refuses locked text layers, and never mutates
 * rows whose decision is `keep` or `manual`.
 */
export function applyDeltaResolutions(pages = [], rows = [], decisions = {}, { checkpoint = null } = {}) {
  const pageById = new Map((pages ?? []).map((p) => [p.id, p]))
  const writes = []
  const skipped = []

  for (const row of rows) {
    const choice = decisions[row.id]
    if (!choice || choice === "keep" || choice === "manual") {
      skipped.push({ id: row.id, reason: choice || "unchanged" })
      continue
    }
    const page = pageById.get(row.pageId)
    if (!page) { skipped.push({ id: row.id, reason: "page-missing" }); continue }
    const textLayer = pageLayers(page).find((l) => l.kind === "text")
    if (!textLayer || layerLocked(textLayer)) {
      skipped.push({ id: row.id, reason: "layer-locked" })
      continue
    }
    const box = (page.boxes ?? []).find((b) => b.id === row.boxId)
    if (!box) { skipped.push({ id: row.id, reason: "box-missing" }); continue }

    const nextText = typeof choice === "object" && typeof choice.manualText === "string"
      ? choice.manualText
      : choice === "accept-proposed"
        ? row.proposedText
        : null
    if (!nextText || !nextText.trim()) {
      skipped.push({ id: row.id, reason: "empty-text" })
      continue
    }
    writes.push({ box, nextText: nextText.trim(), manual: typeof choice === "object" })
  }

  if (!writes.length) return { ok: true, applied: 0, skipped }
  checkpoint?.()
  for (const { box, nextText, manual } of writes) {
    box.text = nextText
    if (box.script) {
      // Preserve existing user notes & speaker intact.
      box.script = { ...box.script, status: manual ? "manual" : "approved" }
    } else if (manual) {
      box.script = { source: "", speaker: "", notes: "", status: "manual" }
    }
  }
  return { ok: true, applied: writes.length, skipped }
}

/**
 * Exports unresolved delta lines as JSON or formula-safe CSV.
 */
export function exportUnresolvedDelta(delta, format = "json") {
  const unresolved = (delta?.rows ?? []).filter((r) => r.state !== "approved" && r.state !== "manual-kept")
  if (format === "csv") {
    const quote = (v) => '"' + String(v ?? "").replace(/^(?='|\s*[=+@\-\t\r])/, "'").replaceAll('"', '""') + '"'
    const header = ["pageIndex", "pageName", "boxId", "state", "reason", "speaker", "source", "currentText", "notes"]
    const lines = [
      header.join(","),
      ...unresolved.map((r) => header.map((col) => quote(r[col])).join(",")),
    ]
    return lines.join("\r\n")
  }
  return JSON.stringify({
    version: 1,
    unresolvedCount: unresolved.length,
    rows: unresolved.map(({ pageIndex, pageName, boxId, state, reason, speaker, source, currentText, notes }) => ({
      pageIndex, pageName, boxId, state, reason, speaker, source, currentText, notes,
    })),
  }, null, 2)
}
