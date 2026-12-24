// E01: Chapter readiness & actionable preflight evaluation.
// Strictly separates blockers, warnings, and unknown (unmeasured !== PASS), preserves
// incompleteCleanup semantics and existing QA decisions, and provides stable focus targets.

import { textOverflows } from "./canvas.js"
import { auditPagesFonts, FONT_STATES, normalizeFontName } from "./fonts.js"
import { layerLocked, pageLayers } from "./layers.js"
import { lintChapter } from "./linter.js"
import { attachQaReviewState, mergeQaRuns } from "./qa-review.js"
import { firstPriorCollisions } from "./spatial-index.js"
import { lintStyleGuide } from "./style-guide.js"
import { translationSignature } from "./translation.js"

export const READINESS_STEPS = Object.freeze([
  "source",
  "ocr",
  "unplaced",
  "fonts",
  "overflow",
  "order",
  "mask",
  "export",
])

export const READINESS_LEVELS = Object.freeze({
  READY: "ready",
  WARNING: "warning",
  BLOCKER: "blocker",
  UNKNOWN: "unknown",
})

function worstLevel(levels) {
  if (levels.includes(READINESS_LEVELS.BLOCKER)) return READINESS_LEVELS.BLOCKER
  if (levels.includes(READINESS_LEVELS.WARNING)) return READINESS_LEVELS.WARNING
  if (levels.includes(READINESS_LEVELS.UNKNOWN)) return READINESS_LEVELS.UNKNOWN
  return READINESS_LEVELS.READY
}

function stableFindingId(pageId, boxId, step, code, index) {
  return ["ready", pageId || "chapter", boxId || "-", step, code, index].join(":")
}

/**
 * Evaluates chapter readiness per page and per production step without mutating state
 * or retiring existing QA decisions.
 */
export function evaluateChapterReadiness(pages = [], {
  queue = [],
  settings = {},
  fontAudit = null,
  lintResult = null,
  qaReviewState = null,
  cleanupCoverageByPageId = null,
  overflowFn = textOverflows,
  ocrLowThreshold = 70,
  exportProfile = null,
} = {}) {
  const list = Array.isArray(pages) ? pages.filter(Boolean) : []
  const audit = fontAudit ?? auditPagesFonts(list)
  const lint = lintResult ?? mergeQaRuns([
    lintChapter(list, {
      glossaryText: settings.glossary ?? "",
      sourceLanguage: settings.source ?? "Japanese",
      targetLanguage: settings.target ?? "Vietnamese",
      maxIssues: 200,
    }),
    lintStyleGuide(list, settings.styleGuide, { maxIssues: 200 }),
  ])
  const signature = translationSignature(settings)
  const fallbackFamilies = new Set((audit.fallback ?? []).map((e) => normalizeFontName(e.family)))
  const loadingFamilies = new Set((audit.loading ?? []).map((e) => normalizeFontName(e.family)))
  const reviewedIssues = attachQaReviewState(lint.issues ?? [], qaReviewState)
  const qaTruncated = Boolean(lint.truncated || (Number.isFinite(lint.total) && (lint.issues?.length ?? 0) < lint.total))

  const findings = []
  const pageSummaries = []
  const stepTotals = Object.fromEntries(
    READINESS_STEPS.map((step) => [step, { blockers: 0, warnings: 0, unknown: 0, ready: 0 }]),
  )

  let findingSeq = 0
  function pushFinding({ pageId = null, pageIndex = 0, boxId = null, boxIndex = -1, step, level, code, detail = "", actionHint = "" }) {
    findingSeq++
    const id = stableFindingId(pageId, boxId, step, code, findingSeq)
    const entry = {
      id,
      pageId,
      pageIndex,
      boxId,
      boxIndex,
      step,
      level,
      code,
      detail,
      actionHint,
    }
    findings.push(entry)
    return entry
  }

  if (Array.isArray(queue) && queue.length > 0) {
    stepTotals.unplaced.warnings++
    pushFinding({
      step: "unplaced",
      level: READINESS_LEVELS.WARNING,
      code: "chapter-queue-unplaced",
      detail: String(queue.length),
      actionHint: "place-unplaced",
    })
  }
  if (qaTruncated) {
    stepTotals.export.unknown++
    pushFinding({
      step: "export",
      level: READINESS_LEVELS.UNKNOWN,
      code: "qa-results-truncated",
      detail: `${lint.issues?.length ?? 0}/${lint.total ?? 0}`,
      actionHint: "review-qa",
    })
  }

  const lintByPage = new Map()
  for (const issue of reviewedIssues) {
    const bucket = lintByPage.get(issue.pageIndex) ?? []
    bucket.push(issue)
    lintByPage.set(issue.pageIndex, bucket)
  }

  for (let pIdx = 0; pIdx < list.length; pIdx++) {
    const page = list[pIdx]
    const pageIndex = pIdx + 1
    const boxes = Array.isArray(page.boxes) ? page.boxes : []
    const unplaced = Array.isArray(page.unplaced) ? page.unplaced : []
    const steps = {}
    const pageFindings = []
    const record = (item) => {
      const f = pushFinding({ pageId: page.id, pageIndex, ...item })
      pageFindings.push(f)
      return f
    }

    // 1. Source integrity: untouched Nixio pages carry page.image (+ page.file); originalImage is
    // only attached after raw-cleanup/tone replaces page.image in the current session.
    const hasImage = Boolean(page.image?.naturalWidth && page.image?.naturalHeight)
    const hasFile = Boolean(page.file && (page.file.size ?? 0) > 0)
    const hasOriginalFileWithoutImage = Boolean(page.originalFile && !page.originalImage?.naturalWidth)
    if (!hasImage) {
      steps.source = READINESS_LEVELS.BLOCKER
      record({ step: "source", level: READINESS_LEVELS.BLOCKER, code: "missing-image", actionHint: "reimport-source" })
    } else if (!hasFile && !page.originalImage?.naturalWidth) {
      steps.source = READINESS_LEVELS.UNKNOWN
      record({ step: "source", level: READINESS_LEVELS.UNKNOWN, code: "preview-only-source", actionHint: "keep-source-backup" })
    } else if (hasOriginalFileWithoutImage) {
      steps.source = READINESS_LEVELS.UNKNOWN
      record({ step: "source", level: READINESS_LEVELS.UNKNOWN, code: "original-not-in-session", actionHint: "keep-source-backup" })
    } else {
      steps.source = READINESS_LEVELS.READY
    }

    // 2. OCR quality (unmeasured boxes must never silently report READY)
    const ocrBoxes = boxes.filter((b) => typeof b.ocrConfidence === "number" && Number.isFinite(b.ocrConfidence))
    const lowOcrBoxes = ocrBoxes.filter((b) => b.ocrConfidence < ocrLowThreshold)
    const unmeasuredOcrCount = boxes.length - ocrBoxes.length
    if (lowOcrBoxes.length) {
      steps.ocr = READINESS_LEVELS.WARNING
      for (const box of lowOcrBoxes) {
        record({
          step: "ocr",
          boxId: box.id,
          boxIndex: boxes.indexOf(box),
          level: READINESS_LEVELS.WARNING,
          code: "low-ocr-confidence",
          detail: String(Math.round(box.ocrConfidence)),
          actionHint: "review-ocr",
        })
      }
    }
    if (unmeasuredOcrCount > 0) {
      if (!lowOcrBoxes.length) steps.ocr = READINESS_LEVELS.UNKNOWN
      record({
        step: "ocr",
        level: READINESS_LEVELS.UNKNOWN,
        code: "ocr-confidence-unmeasured",
        detail: String(unmeasuredOcrCount),
        actionHint: "review-ocr",
      })
    } else if (!lowOcrBoxes.length) {
      steps.ocr = READINESS_LEVELS.READY
    }

    // 3. Unplaced dialogue
    if (unplaced.length > 0) {
      steps.unplaced = READINESS_LEVELS.WARNING
      record({
        step: "unplaced",
        level: READINESS_LEVELS.WARNING,
        code: "page-unplaced-dialogue",
        detail: String(unplaced.length),
        actionHint: "place-unplaced",
      })
    } else {
      steps.unplaced = READINESS_LEVELS.READY
    }

    // 4. Fonts & glyphs (empty/unspecified font families are blockers, matching font-rehearsal)
    const pageMissingFontBoxes = boxes.filter((b) => !normalizeFontName(b?.font))
    const pageFallbackBoxes = boxes.filter((b) => {
      const fam = normalizeFontName(b?.font)
      return fam && fallbackFamilies.has(fam)
    })
    const pageLoadingBoxes = boxes.filter((b) => {
      const fam = normalizeFontName(b?.font)
      return fam && loadingFamilies.has(fam)
    })
    if (pageMissingFontBoxes.length || pageFallbackBoxes.length) {
      steps.fonts = READINESS_LEVELS.BLOCKER
      for (const box of pageMissingFontBoxes) {
        record({
          step: "fonts",
          boxId: box.id,
          boxIndex: boxes.indexOf(box),
          level: READINESS_LEVELS.BLOCKER,
          code: "font-missing",
          detail: "",
          actionHint: "rehearse-font",
        })
      }
      for (const box of pageFallbackBoxes) {
        const normFont = normalizeFontName(box.font)
        const entry = (audit.fallback ?? []).find((e) => normalizeFontName(e.family) === normFont)
        const failed = entry?.status?.state === FONT_STATES.FAILED
        record({
          step: "fonts",
          boxId: box.id,
          boxIndex: boxes.indexOf(box),
          level: READINESS_LEVELS.BLOCKER,
          code: failed ? "font-failed" : "font-missing",
          detail: normFont || String(box.font ?? ""),
          actionHint: "rehearse-font",
        })
      }
    } else if (pageLoadingBoxes.length) {
      steps.fonts = READINESS_LEVELS.UNKNOWN
      record({
        step: "fonts",
        level: READINESS_LEVELS.UNKNOWN,
        code: "font-loading",
        detail: normalizeFontName(pageLoadingBoxes[0].font),
        actionHint: "wait-fonts",
      })
    } else {
      steps.fonts = READINESS_LEVELS.READY
    }

    // 5. Text overflow (unmeasured errors stay UNKNOWN, never silently PASS)
    let overflowCount = 0
    let overflowUnmeasured = 0
    for (let bi = 0; bi < boxes.length; bi++) {
      const box = boxes[bi]
      let overflows = false
      let unmeasured = false
      try { overflows = Boolean(overflowFn(page, box)) } catch { unmeasured = true }
      if (unmeasured) {
        overflowUnmeasured++
        record({
          step: "overflow",
          boxId: box.id,
          boxIndex: bi,
          level: READINESS_LEVELS.UNKNOWN,
          code: "overflow-unmeasured",
          actionHint: "inspect-layout",
        })
      } else if (overflows) {
        overflowCount++
        record({
          step: "overflow",
          boxId: box.id,
          boxIndex: bi,
          level: READINESS_LEVELS.BLOCKER,
          code: "text-overflow",
          detail: String(box.text ?? "").slice(0, 60),
          actionHint: "autofit-box",
        })
      }
    }
    steps.overflow = overflowCount > 0
      ? READINESS_LEVELS.BLOCKER
      : overflowUnmeasured > 0
        ? READINESS_LEVELS.UNKNOWN
        : READINESS_LEVELS.READY

    // 6. Reading order & layout collisions
    const collisions = firstPriorCollisions(boxes, 0.08)
    if (collisions.size > 0) {
      steps.order = READINESS_LEVELS.WARNING
      for (const [targetIdx, priorIdx] of collisions) {
        record({
          step: "order",
          boxId: boxes[targetIdx]?.id ?? null,
          boxIndex: targetIdx,
          level: READINESS_LEVELS.WARNING,
          code: "layout-collision",
          detail: `#${priorIdx + 1}`,
          actionHint: "inspect-layout",
        })
      }
    } else {
      steps.order = READINESS_LEVELS.READY
    }

    // 7. Cleanup masks & incomplete scan semantics (unmeasured !== PASS)
    const cleanupBoxes = boxes.filter((b) => b.cleanup)
    const cleanupCoverage = cleanupCoverageByPageId?.get?.(page.id) ?? cleanupCoverageByPageId?.[page.id] ?? null
    if (!cleanupBoxes.length) {
      steps.mask = READINESS_LEVELS.READY
    } else if (!cleanupCoverage || cleanupCoverage.incomplete === true) {
      steps.mask = READINESS_LEVELS.UNKNOWN
      record({
        step: "mask",
        level: READINESS_LEVELS.UNKNOWN,
        code: "cleanup-unmeasured",
        detail: String(cleanupBoxes.length),
        actionHint: "run-proof-scan",
      })
    } else if ((cleanupCoverage.flaggedCount ?? 0) > 0) {
      steps.mask = READINESS_LEVELS.WARNING
      record({
        step: "mask",
        level: READINESS_LEVELS.WARNING,
        code: "cleanup-seam-or-residue",
        detail: String(cleanupCoverage.flaggedCount),
        actionHint: "inspect-cleanup",
      })
    } else {
      steps.mask = READINESS_LEVELS.READY
    }

    // 8. Export & translation readiness
    const exportLevels = []
    if (page.translationJob?.state === "error") {
      exportLevels.push(READINESS_LEVELS.BLOCKER)
      record({
        step: "export",
        level: READINESS_LEVELS.BLOCKER,
        code: "translation-error",
        detail: String(page.translationJob.error ?? ""),
        actionHint: "retry-translation",
      })
    } else if (page.translationJob?.state === "pending" || page.translationJob?.state === "running") {
      exportLevels.push(READINESS_LEVELS.WARNING)
      record({
        step: "export",
        level: READINESS_LEVELS.WARNING,
        code: page.translationJob.state === "running" ? "translation-running" : "translation-pending",
        actionHint: "resume-translation",
      })
    } else if (page.translationJob?.state === "done" && page.translationJob.signature && page.translationJob.signature !== signature) {
      exportLevels.push(READINESS_LEVELS.WARNING)
      record({
        step: "export",
        level: READINESS_LEVELS.WARNING,
        code: "translation-outdated",
        actionHint: "review-translation-delta",
      })
    }
    for (const issue of lintByPage.get(pageIndex) ?? []) {
      if (issue.state && issue.state !== "open") continue
      if (issue.severity === "info") continue
      const level = issue.severity === "error" ? READINESS_LEVELS.BLOCKER : READINESS_LEVELS.WARNING
      exportLevels.push(level)
      record({
        step: "export",
        boxId: issue.boxId ?? null,
        boxIndex: issue.boxIndex ?? -1,
        level,
        code: `qa-${issue.type}`,
        detail: issue.message || issue.detail || "",
        actionHint: "review-qa",
      })
    }
    const lockedText = pageLayers(page).some((l) => l.kind === "text" && layerLocked(l))
    steps.export = exportLevels.length ? worstLevel(exportLevels) : READINESS_LEVELS.READY

    for (const step of READINESS_STEPS) {
      const lv = steps[step]
      if (lv === READINESS_LEVELS.BLOCKER) stepTotals[step].blockers++
      else if (lv === READINESS_LEVELS.WARNING) stepTotals[step].warnings++
      else if (lv === READINESS_LEVELS.UNKNOWN) stepTotals[step].unknown++
      else stepTotals[step].ready++
    }

    const overall = worstLevel(Object.values(steps))
    pageSummaries.push({
      pageId: page.id,
      pageIndex,
      pageName: page.name,
      overall,
      steps,
      lockedText,
      blockerCount: pageFindings.filter((f) => f.level === READINESS_LEVELS.BLOCKER).length,
      warningCount: pageFindings.filter((f) => f.level === READINESS_LEVELS.WARNING).length,
      unknownCount: pageFindings.filter((f) => f.level === READINESS_LEVELS.UNKNOWN).length,
    })
  }

  const blockerCount = findings.filter((f) => f.level === READINESS_LEVELS.BLOCKER).length
  const warningCount = findings.filter((f) => f.level === READINESS_LEVELS.WARNING).length
  const unknownCount = findings.filter((f) => f.level === READINESS_LEVELS.UNKNOWN).length
  // Match export preflight (`qaBlockingFindings`): open QA warnings/errors and truncated QA require
  // an explicit export override.
  const openQaBlockingCount = reviewedIssues.filter(
    (issue) => (!issue.state || issue.state === "open") && (issue.severity === "error" || issue.severity === "warning"),
  ).length
  const chapterLevels = [
    ...pageSummaries.map((p) => p.overall),
    ...findings.filter((f) => !f.pageId).map((f) => f.level),
  ]

  return {
    pageCount: list.length,
    exportProfileId: exportProfile?.id ?? null,
    overall: list.length === 0 ? READINESS_LEVELS.UNKNOWN : worstLevel(chapterLevels),
    canExportWithoutOverride: blockerCount === 0 && openQaBlockingCount === 0 && !qaTruncated && list.length > 0,
    counts: {
      blockers: blockerCount,
      warnings: warningCount,
      unknown: unknownCount,
      readyPages: pageSummaries.filter((p) => p.overall === READINESS_LEVELS.READY).length,
    },
    stepTotals,
    pages: pageSummaries,
    findings,
  }
}

export function filterReadinessFindings(report, { level = "all", step = "all", pageIndex = null, limit = 100, offset = 0 } = {}) {
  const all = Array.isArray(report?.findings) ? report.findings : []
  const filtered = all.filter((f) => {
    if (level === "blockers" && f.level !== READINESS_LEVELS.BLOCKER) return false
    if (level !== "all" && level !== "blockers" && f.level !== level) return false
    if (step !== "all" && f.step !== step) return false
    if (Number.isInteger(pageIndex) && f.pageIndex !== pageIndex) return false
    return true
  })
  const start = Math.max(0, Math.trunc(offset) || 0)
  const cap = Math.max(1, Math.min(200, Math.trunc(limit) || 100))
  return {
    total: filtered.length,
    offset: start,
    limit: cap,
    truncated: start + cap < filtered.length,
    items: filtered.slice(start, start + cap),
  }
}
