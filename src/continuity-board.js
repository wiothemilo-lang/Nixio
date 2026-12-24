// N09 + H-T15: Visual continuity board.
// Compares author-managed character aliases, location/costume tags, and glossary changes across
// authorized linked series snapshots. Marks discrepancies strictly as "needs-review" (never
// automated truth), supports undoable user annotations, and never performs silent external calls.

import { parseTerminologyGraph } from "./terminology-graph.js"
import { inspectPrivate, string } from "./production-data.js"

export const MAX_CONTINUITY_ANNOTATIONS = 200
export const MAX_CONTINUITY_ENTRIES = 100

const norm = (value) => String(value ?? "").normalize("NFC").toLowerCase().trim()

export function createContinuityBoard({ seriesId = null, sourceLanguage = "", targetLanguage = "" } = {}) {
  let linkedSeriesId = seriesId ? String(seriesId) : null
  const snapshots = []
  const annotations = []
  const deletedUndoStack = []

  return {
    isLinked() {
      return Boolean(linkedSeriesId)
    },
    seriesId() {
      return linkedSeriesId
    },
    attachSeries(nextSeriesId) {
      const clean = nextSeriesId ? String(nextSeriesId).trim() : ""
      if (!clean) {
        linkedSeriesId = null
        return false
      }
      if (linkedSeriesId !== clean) {
        snapshots.length = 0
        annotations.length = 0
        deletedUndoStack.length = 0
        linkedSeriesId = clean
      }
      return true
    },
    detachSeries() {
      linkedSeriesId = null
      snapshots.length = 0
      annotations.length = 0
      deletedUndoStack.length = 0
    },
    addChapterSnapshot({ chapterId, title = "", locale = "", tags = [], glossary = "", pageThumbs = [] }) {
      if (!linkedSeriesId) return { ok: false, code: "SERIES_NOT_LINKED" }
      if (snapshots.length >= MAX_CONTINUITY_ENTRIES) return { ok: false, code: "LIMIT_REACHED" }
      const entry = {
        chapterId: String(chapterId || crypto.randomUUID()),
        title: string(String(title || "").trim(), 120),
        locale: String(locale || ""),
        tags: (tags ?? []).slice(0, 60).map((t) => ({
          kind: ["character", "location", "costume", "prop"].includes(t?.kind) ? t.kind : "character",
          name: String(t?.name ?? "").trim().slice(0, 80),
          value: String(t?.value ?? "").trim().slice(0, 120),
          pageIndex: Number.isInteger(t?.pageIndex) ? t.pageIndex : 1,
        })).filter((t) => t.name),
        glossary: String(glossary ?? "").slice(0, 16000),
        pageThumbs: (pageThumbs ?? []).slice(0, 20).map((p) => ({
          pageIndex: Number.isInteger(p?.pageIndex) ? p.pageIndex : 1,
          label: String(p?.label ?? "").slice(0, 60),
        })),
      }
      inspectPrivate(entry)
      snapshots.push(entry)
      return { ok: true, chapterId: entry.chapterId }
    },

    addAnnotation({ chapterId, pageIndex = 1, text, tag = "" }) {
      if (!linkedSeriesId) return { ok: false, code: "SERIES_NOT_LINKED" }
      if (annotations.length >= MAX_CONTINUITY_ANNOTATIONS) return { ok: false, code: "LIMIT_REACHED" }
      const cleanText = String(text ?? "").trim().slice(0, 400)
      if (!cleanText) return { ok: false, code: "EMPTY_TEXT" }
      const item = {
        id: `ann-${crypto.randomUUID().slice(0, 8)}`,
        chapterId: String(chapterId ?? ""),
        pageIndex: Math.max(1, Math.trunc(pageIndex) || 1),
        tag: String(tag ?? "").trim().slice(0, 60),
        text: cleanText,
        status: "needs-review",
      }
      inspectPrivate(item)
      annotations.push(item)
      return { ok: true, annotation: item }
    },

    deleteAnnotation(id) {
      const idx = annotations.findIndex((a) => a.id === id)
      if (idx < 0) return false
      const [removed] = annotations.splice(idx, 1)
      deletedUndoStack.push({ index: idx, item: removed })
      return true
    },

    undoDeleteAnnotation() {
      const last = deletedUndoStack.pop()
      if (!last) return false
      annotations.splice(Math.min(last.index, annotations.length), 0, last.item)
      return true
    },

    /**
     * Compares tags and glossary terms across linked chapters.
     * Every discrepancy is labeled `needs-review`, never declared automated truth.
     */
    inspect({ expectedLocale = "" } = {}) {
      if (!linkedSeriesId) {
        return { ok: false, code: "SERIES_DETACHED", discrepancies: [], annotations: [], externalCallsSent: 0 }
      }
      const discrepancies = []
      const seenTags = new Map()
      const seenTerms = new Map()

      for (const snap of snapshots) {
        if (expectedLocale && snap.locale && norm(snap.locale) !== norm(expectedLocale)) {
          discrepancies.push({
            id: `cont:locale:${snap.chapterId}`,
            kind: "locale-mismatch",
            status: "needs-review",
            chapterId: snap.chapterId,
            detail: `${snap.locale} != ${expectedLocale}`,
          })
        }
        for (const tag of snap.tags) {
          const key = `${tag.kind}:${norm(tag.name)}`
          const prev = seenTags.get(key)
          if (prev && norm(prev.value) !== norm(tag.value)) {
            discrepancies.push({
              id: `cont:tag:${key}:${snap.chapterId}`,
              kind: "conflicting-tag",
              status: "needs-review",
              tagKind: tag.kind,
              name: tag.name,
              previous: { chapterId: prev.chapterId, value: prev.value },
              current: { chapterId: snap.chapterId, value: tag.value, pageIndex: tag.pageIndex },
            })
          } else if (!prev) {
            seenTags.set(key, { chapterId: snap.chapterId, value: tag.value })
          }
        }

        const parsed = parseTerminologyGraph(snap.glossary).terms ?? []
        for (const term of parsed) {
          const key = norm(term.source)
          const prev = seenTerms.get(key)
          if (prev && norm(prev.target) !== norm(term.target)) {
            discrepancies.push({
              id: `cont:term:${key}:${snap.chapterId}`,
              kind: "glossary-drift",
              status: "needs-review",
              source: term.source,
              previous: { chapterId: prev.chapterId, target: prev.target },
              current: { chapterId: snap.chapterId, target: term.target },
            })
          } else if (!prev) {
            seenTerms.set(key, { chapterId: snap.chapterId, target: term.target })
          }
        }
      }

      return {
        ok: true,
        seriesId: linkedSeriesId,
        sourceLanguage,
        targetLanguage,
        chapterCount: snapshots.length,
        discrepancyCount: discrepancies.length,
        discrepancies: discrepancies.slice(0, 80),
        annotations: annotations.map((a) => ({ ...a })),
        externalCallsSent: 0,
      }
    },

    /**
     * Explicit consent gate for optional vision crop inspection (never identifies real people).
     */
    prepareVisionCropRequest({ cropConsent = false, maxCrops = 2, crops = [] } = {}) {
      if (!cropConsent) return { ok: false, code: "CONSENT_REQUIRED", crops: [] }
      return {
        ok: true,
        policy: "bounded-comic-crops-no-real-person-face-id",
        crops: (crops ?? []).slice(0, Math.min(4, Math.max(1, maxCrops))),
      }
    },
  }
}
