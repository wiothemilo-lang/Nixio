// E08 + H-T05: Translation review delta dashboard.
// Classifies each dialogue line into new / stale / approved / conflicting-source / changed-glossary /
// manual-kept using Nixio's real incremental-translation stamps (`{ hash, source, output, terms }`),
// `boxFingerprint`, `citedGlossary`, style guide, notes & speaker metadata.
// Strictly preserves #224 Keep/manual decisions during bulk operations and never auto-accepts fuzzy TM.

import { boxFingerprint, citedGlossary, recordBoxTranslation } from "./incremental-translation.js"
import { layerLocked, pageLayers } from "./layers.js"
import { boxTextStamp } from "./qa-review.js"
import { sourceTextOf } from "./translation-memory.js"
import { translationSignature } from "./translation.js"

export const DELTA_STATES = Object.freeze([
  "new",
  "stale",
  "approved",
  "conflicting-source",
  "changed-glossary",
  "manual-kept",
])

const MAX_BOX_TEXT_LENGTH = 16000

function normalize(value) {
  return String(value ?? "").normalize("NFC").trim()
}

function glossaryDigest(glossary) {
  return boxTextStamp(normalize(glossary))
}

function styleDigest(styleGuide) {
  return boxTextStamp(JSON.stringify(styleGuide ?? null))
}

function lookupMapOrObject(container, ...keys) {
  if (!container) return null
  for (const key of keys) {
    if (!key) continue
    if (container instanceof Map) {
      if (container.has(key)) return container.get(key)
    } else if (typeof container === "object" && Object.hasOwn(container, key)) {
      return container[key]
    }
  }
  return null
}

function sameGlossaryTerms(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const ai = a[i]
    const bi = b[i]
    if (Array.isArray(ai) && Array.isArray(bi)) {
      if (ai.length !== bi.length || ai[0] !== bi[0] || ai[1] !== bi[1]) return false
    } else if (ai !== bi) {
      return false
    }
  }
  return true
}

function isProtectedDecision(decision) {
  if (decision === "keep" || decision === "manual") return true
  if (decision && typeof decision === "object" && typeof decision.manualText === "string") return true
  return false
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
  const list = Array.isArray(pages) ? pages.filter(Boolean) : []
  const effectiveSettings = {
    ...settings,
    styleGuide: styleGuide ?? settings.styleGuide ?? null,
    seriesRevision: seriesRevision || settings.seriesRevision || "",
  }
  const currentSig = translationSignature(effectiveSettings)
  const currentGlossaryHash = glossaryDigest(effectiveSettings.glossary ?? "")
  const currentStyleHash = styleDigest(effectiveSettings.styleGuide)
  const currentNotes = normalize(effectiveSettings.notes ?? "")

  const allUnresolved = []
  const rows = []
  const counts = Object.fromEntries(DELTA_STATES.map((s) => [s, 0]))

  for (let pIdx = 0; pIdx < list.length; pIdx++) {
    if (Number.isInteger(pageIndex) && pIdx + 1 !== pageIndex) continue
    const page = list[pIdx]
    const boxes = Array.isArray(page.boxes) ? page.boxes : []
    for (let bi = 0; bi < boxes.length; bi++) {
      const box = boxes[bi]
      if (!box) continue
      const id = box.exchangeId || box.id
      const stamp = box.translationStamp ?? null
      const currentSource = normalize(box.script?.source || stamp?.source || sourceTextOf(box))
      const currentText = String(box.text ?? "")
      const incoming = lookupMapOrObject(incomingByBoxId, id, box.id)
      const priorDecision = lookupMapOrObject(decisionsByBoxId, id, box.id)

      let deltaState = "new"
      let reason = "no-translation-stamp"

      if (isProtectedDecision(priorDecision) || box.script?.status === "manual") {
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
      } else if (Array.isArray(stamp.terms) && !sameGlossaryTerms(stamp.terms, citedGlossary(effectiveSettings.glossary ?? "", stamp.source ?? currentSource))) {
        deltaState = "changed-glossary"
        reason = "glossary-updated"
      } else if (stamp.glossaryHash && stamp.glossaryHash !== currentGlossaryHash) {
        deltaState = "changed-glossary"
        reason = "glossary-updated"
      } else if (typeof stamp.output === "string" && stamp.output !== currentText) {
        deltaState = "stale"
        reason = "box-text-edited-since-translation"
      } else if (typeof stamp.hash === "string" && stamp.hash && stamp.hash !== boxFingerprint({ ...box, text: stamp.source ?? currentSource }, effectiveSettings, page)) {
        deltaState = "stale"
        reason = "translation-fingerprint-changed"
      } else if (stamp.styleHash && stamp.styleHash !== currentStyleHash) {
        deltaState = "stale"
        reason = "style-guide-updated"
      } else if (stamp.notes !== undefined && normalize(stamp.notes) !== currentNotes) {
        deltaState = "stale"
        reason = "translation-notes-updated"
      } else if (stamp.seriesRevision !== undefined && effectiveSettings.seriesRevision && stamp.seriesRevision !== effectiveSettings.seriesRevision) {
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
      const row = {
        id,
        boxId: box.id,
        pageId: page.id,
        pageIndex: pIdx + 1,
        pageName: page.name ?? "",
        boxIndex: bi,
        state: deltaState,
        reason,
        source: currentSource,
        previousDraft: stamp?.output ?? stamp?.target ?? box.script?.base ?? null,
        currentText,
        proposedText: incoming?.text ?? null,
        speaker: box.script?.speaker ?? "",
        notes: box.script?.notes ?? "",
        decision: priorDecision ?? null,
        fuzzyCandidate: incoming?.fuzzy === true,
      }
      if (deltaState !== "approved" && deltaState !== "manual-kept") allUnresolved.push(row)
      if (stateFilter !== "all" && deltaState !== stateFilter) continue
      rows.push(row)
    }
  }

  const cap = Math.max(1, Math.min(250, Math.trunc(limit) || 120))
  const unresolvedCount = counts.new + counts.stale + counts["conflicting-source"] + counts["changed-glossary"]
  return {
    stateFilter,
    counts,
    total: rows.length,
    unresolvedCount,
    truncated: rows.length > cap,
    rows: rows.slice(0, cap),
    allUnresolvedRows: allUnresolved,
  }
}

/**
 * Bulk-selects incoming translations ONLY for rows that are eligible and NEVER overwrites
 * #224 preserved `keep` / `manual` / manual-text decisions or fuzzy-only suggestions.
 */
export function selectBulkDeltaAccept(rows = [], existingDecisions = {}) {
  const next = { ...(existingDecisions ?? {}) }
  let accepted = 0
  let preserved = 0
  let skippedFuzzy = 0

  for (const row of rows) {
    const current = Object.hasOwn(next, row.id) ? next[row.id] : row.decision
    if (isProtectedDecision(current) || row.state === "manual-kept") {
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
 * Preserves edited notes when source is unchanged, refuses locked text layers, protects #224
 * manual-kept lines from bulk overwrite, verifies live text hasn't drifted, and keeps stamps valid.
 */
export function applyDeltaResolutions(pages = [], rows = [], decisions = {}, { checkpoint = null, settings = null } = {}) {
  const pageById = new Map((pages ?? []).filter(Boolean).map((p) => [p.id, p]))
  const writes = []
  const skipped = []

  for (const row of rows) {
    const choice = Object.hasOwn(decisions ?? {}, row.id) ? decisions[row.id] : null
    if (!choice || choice === "keep" || choice === "manual") {
      skipped.push({ id: row.id, reason: choice || "unchanged" })
      continue
    }
    const manual = typeof choice === "object" && typeof choice.manualText === "string"
    if (!manual && row.state === "manual-kept") {
      skipped.push({ id: row.id, reason: "manual-protected" })
      continue
    }
    const page = pageById.get(row.pageId)
    if (!page) { skipped.push({ id: row.id, reason: "page-missing" }); continue }
    const textLayers = pageLayers(page).filter((l) => l.kind === "text")
    if (!textLayers.length || textLayers.some((l) => layerLocked(l))) {
      skipped.push({ id: row.id, reason: "layer-locked" })
      continue
    }
    const box = (page.boxes ?? []).find((b) => b.id === row.boxId)
    if (!box) { skipped.push({ id: row.id, reason: "box-missing" }); continue }
    if (!manual && box.script?.status === "manual") {
      skipped.push({ id: row.id, reason: "manual-protected" })
      continue
    }
    if (row.currentText !== undefined && String(box.text ?? "") !== row.currentText) {
      skipped.push({ id: row.id, reason: "live-text-changed" })
      continue
    }

    const nextText = manual
      ? choice.manualText
      : choice === "accept-proposed"
        ? row.proposedText
        : null
    const trimmed = typeof nextText === "string" ? nextText.trim() : ""
    if (!trimmed || trimmed.length > MAX_BOX_TEXT_LENGTH) {
      skipped.push({ id: row.id, reason: trimmed ? "text-too-long" : "empty-text" })
      continue
    }
    writes.push({ page, box, row, nextText: trimmed, manual })
  }

  if (!writes.length) return { ok: true, applied: 0, skipped }
  checkpoint?.()
  for (const { page, box, row, nextText, manual } of writes) {
    const preservedSource = box.script?.source || box.translationStamp?.source || row.source || ""
    box.text = nextText
    box.script = {
      source: String(preservedSource),
      speaker: String(box.script?.speaker ?? ""),
      notes: String(box.script?.notes ?? ""),
      status: manual ? "manual" : "approved",
    }
    // Refresh or clear stale translationStamp so subsequent delta checks settle to approved/manual-kept
    // and never leave outdated hash/terms/glossaryHash behind.
    if (manual) {
      delete box.translationStamp
    } else if (settings) {
      recordBoxTranslation(box, { source: preservedSource, settings, page })
    } else {
      delete box.translationStamp
    }
  }
  return { ok: true, applied: writes.length, skipped }
}

/**
 * Exports unresolved delta lines as JSON or formula-safe CSV.
 */
export function exportUnresolvedDelta(delta, format = "json") {
  const unresolved = Array.isArray(delta?.allUnresolvedRows)
    ? delta.allUnresolvedRows
    : (delta?.rows ?? []).filter((r) => r.state !== "approved" && r.state !== "manual-kept")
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
