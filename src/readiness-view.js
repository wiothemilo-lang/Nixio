// Production Workspace tab: Chapter Readiness, Source Integrity, Export Dry-Run,
// Local Resource Budget, and Redacted Support Bundle (E01, E04/E13, E05, E07, E08, E09, E10, E12, E16).

import { findNextUnresolvedPage } from "./chapter-navigator.js"
import { buildExportDryRun } from "./export-verify.js"
import { inspectFontCompatibility } from "./font-rehearsal.js"
import { buildOcrReviewLedger } from "./ocr-review.js"
import { inspectPageSourceIntegrity } from "./project-health.js"
import { evaluateChapterReadiness, filterReadinessFindings } from "./readiness.js"
import { buildSupportPayload } from "./support-bundle.js"
import { buildTranslationDelta } from "./translation-delta.js"
import { isCurrent } from "./production-data.js"

const EXPORT_PROFILES = (t) => [
  ["goc", t("readiness.profile.goc")],
  ["webtoon-canvas", "WEBTOON Canvas"],
  ["naver", "NAVER WEBTOON"],
  ["kakaopage", "KakaoPage"],
  ["tapas", "Tapas"],
]

function buildStatusMapFromReport(report) {
  const map = new Map()
  for (const p of report?.pages ?? []) {
    map.set(p.pageId, {
      hasBlockers: (p.blockerCount ?? 0) > 0,
      hasQaIssues: (p.warningCount ?? 0) > 0,
    })
  }
  return map
}

export function readinessView(ui) {
  const {
    state,
    projects,
    translation,
    qaReview,
    el,
    group,
    button,
    body,
    say,
    t,
    tr,
    save,
    selectPage,
    selectBox,
    byId,
    resourceBudget = null,
    clearCaches = null,
    getDiagnosticEvents = () => [],
    getProjectHealth = null,
    getNativeCapabilities = () => null,
    appVersion = null,
    textOverflows = null,
  } = ui

  const localizedSaveState = (raw) => {
    if (raw === "saved") return t("readiness.save.saved")
    if (raw === "pending") return t("readiness.save.pending")
    return t("readiness.save.unknown")
  }
  const localizedBudgetMode = (raw) =>
    raw === "low-spec" ? t("readiness.budgetMode.low-spec") : t("readiness.budgetMode.standard")
  const localizedNavStatus = (raw) => {
    if (raw === "qa") return t("readiness.navStatus.qa")
    if (raw === "draft") return t("readiness.navStatus.draft")
    return t("readiness.navStatus.done")
  }

  const valid = isCurrent(state, projects)
  const headerBlock = group("section")
  headerBlock.append(el("strong", t("readiness.title")), el("p", t("readiness.subtitle")))
  body.append(headerBlock)

  let levelFilter = "all"
  let latestStatusMap = null
  const controls = group("row")
  const levelSelect = el("select")
  levelSelect.setAttribute("aria-label", t("readiness.title"))
  for (const [val, key] of [
    ["all", "readiness.filter.all"],
    ["blockers", "readiness.filter.blockers"],
    ["warning", "readiness.filter.warning"],
    ["unknown", "readiness.filter.unknown"],
  ]) {
    levelSelect.add(new Option(t(key), val))
  }

  const summaryLine = el("p")
  const findingsList = group("section")
  const healthSection = group("section")
  const dryRunSection = group("section")
  const budgetSection = group("section")
  const supportSection = group("section")

  function focusTarget(pageIndex, boxId) {
    if (!valid()) {
      say(tr("stale"))
      return
    }
    const page = state.pages?.[pageIndex - 1]
    if (!page) return
    ui.dialog.close()
    selectPage(page)
    if (boxId) {
      const box = page.boxes?.find((b) => b.id === boxId)
      if (box) selectBox(box)
    }
    byId("stage")?.focus?.({ preventScroll: true })
  }

  function renderReadiness() {
    if (!ui.live()) return
    if (!valid()) {
      say(tr("stale"))
      return
    }
    const pages = state.pages ?? []
    const settings = translation?.settings?.() ?? {}

    if (!pages.length) {
      latestStatusMap = null
      summaryLine.textContent = t("readiness.empty")
      findingsList.replaceChildren()
    } else {
      const report = evaluateChapterReadiness(pages, {
        queue: state.queue ?? [],
        settings,
        qaReviewState: qaReview?.review?.() ?? null,
        ...(typeof textOverflows === "function" ? { overflowFn: textOverflows } : {}),
      })
      latestStatusMap = buildStatusMapFromReport(report)
      summaryLine.textContent = t("readiness.summary", {
        blockers: report.counts.blockers,
        warnings: report.counts.warnings,
        unknown: report.counts.unknown,
        pages: report.pageCount,
      })

      const filtered = filterReadinessFindings(report, { level: levelFilter, limit: 60 })
      findingsList.replaceChildren()
      if (!filtered.items.length) {
        findingsList.append(el("p", t("readiness.allClear")))
      } else {
        for (const item of filtered.items) {
          const row = group("row")
          const badge = `[${String(item.level || "info").toUpperCase()}]`
          const pageTag = item.pageIndex
            ? t("readiness.pageTag", { page: item.pageIndex })
            : t("readiness.chapterTag")
          const detailText = item.detail || item.message || item.code
          const desc = el("p", `${badge} ${pageTag} · ${item.step}: ${detailText}`)
          row.append(desc)
          if (item.pageIndex) {
            row.append(button(t("readiness.jump"), () => focusTarget(item.pageIndex, item.boxId ?? null)))
          }
          findingsList.append(row)
        }
      }
    }

    // E04/E13 Project & Source Integrity + E07 OCR + E08 Translation Delta + E09 Font Audit
    const integrity = inspectPageSourceIntegrity(pages)
    const ocr = buildOcrReviewLedger(pages, { glossary: settings.glossary ?? "", limit: 20 })
    const delta = buildTranslationDelta(pages, {
      settings,
      styleGuide: settings.styleGuide ?? state.styleGuide ?? null,
      limit: 20,
    })
    const fonts = inspectFontCompatibility(pages)
    const health = getProjectHealth ? getProjectHealth() : null
    healthSection.replaceChildren(
      el("strong", t("readiness.section.health")),
      el(
        "p",
        t("readiness.healthSummary", {
          pages: integrity.pageCount,
          original: integrity.originalAvailableCount,
          previewOnly: integrity.previewOnlyCount,
          missing: integrity.missingImageCount,
          saveState: localizedSaveState(health?.saveHealth?.state),
          ocrLow: ocr.counts.lowConfidence,
          ocrUnknown: ocr.counts.unknownConfidence,
          deltaUnresolved: delta.unresolvedCount,
          manualKept: delta.counts["manual-kept"],
          fonts: fonts.audit.entries.length,
          fontWarnings: fonts.findings.length,
        }),
      ),
    )

    // E12 Resource Budget & Engine Telemetry
    const budget = resourceBudget?.snapshot?.() ?? {
      mode: "standard",
      measured: { activeJobs: 0, decodedPages: pages.length, nativeAvailable: false },
      estimated: { totalCacheBytes: 0, jsHeapBytes: null },
      unknown: { exactSystemRamBytes: true, gpuMemoryBytes: true },
    }
    const cacheKb = Math.round((budget.estimated?.totalCacheBytes ?? 0) / 1024)
    const heapMb = Number.isFinite(budget.estimated?.jsHeapBytes)
      ? `${(budget.estimated.jsHeapBytes / (1024 * 1024)).toFixed(1)} MiB`
      : t("readiness.unknownValue")
    budgetSection.replaceChildren(
      el("strong", t("readiness.section.budget")),
      el(
        "p",
        t("readiness.budgetSummary", {
          mode: localizedBudgetMode(budget.mode),
          nativeState: budget.measured?.nativeAvailable ? t("readiness.nativeReady") : t("readiness.nativeFallback"),
          activeJobs: budget.measured?.activeJobs ?? 0,
          cacheKb,
          heap: heapMb,
        }),
      ),
      button(t("readiness.action.clearCaches"), () => {
        const cleared = clearCaches ? clearCaches() : 0
        say(t("readiness.status.clearedCaches", { count: cleared }))
        renderReadiness()
      }),
    )
  }

  // E10 Export Dry-Run controls
  const profileSelect = el("select")
  profileSelect.setAttribute("aria-label", t("readiness.section.dryRun"))
  for (const [id, label] of EXPORT_PROFILES(t)) profileSelect.add(new Option(label, id))
  const dryRunOutput = el("p")
  const runDryRun = () => {
    const plan = buildExportDryRun(state.pages ?? [], { profileId: profileSelect.value })
    if (!plan.ok) {
      dryRunOutput.textContent = `${plan.code}: ${plan.error || t("readiness.empty")}`
      return
    }
    const estKb = Math.round((plan.estimatedBytes ?? 0) / 1024)
    const warningsCount = plan.warnings?.length ?? 0
    dryRunOutput.textContent = t("readiness.dryRunSummary", {
      profile: plan.profile.name,
      zipName: plan.zipName,
      slices: plan.totalSlices,
      pad: plan.padWidth,
      warnings: warningsCount,
      estKb,
    })
  }
  dryRunSection.append(
    el("strong", t("readiness.section.dryRun")),
    group("row", profileSelect, button(t("readiness.action.dryRun"), runDryRun)),
    dryRunOutput,
  )

  // E16 Redacted Support Bundle controls
  supportSection.append(
    el("strong", t("readiness.section.support")),
    button(t("readiness.action.supportBundle"), () => {
      const activeLocale = typeof ui.locale === "function" ? ui.locale() : (ui.locale ?? "vi")
      const built = buildSupportPayload({
        appVersion: appVersion || "unknown",
        locale: activeLocale,
        processingEngine: resourceBudget?.snapshot?.()?.measured?.nativeAvailable ? "native-csharp" : "web-worker",
        nativeCapabilities: getNativeCapabilities?.() ?? null,
        resourceSummary: resourceBudget?.snapshot?.() ?? null,
        events: getDiagnosticEvents(),
      })
      save("nixio-support-bundle.json", new Blob([built.json], { type: "application/json" }))
      say(t("readiness.status.supportReady", { bytes: built.byteLength }))
    }),
  )

  levelSelect.onchange = () => {
    levelFilter = levelSelect.value
    renderReadiness()
  }

  controls.append(
    levelSelect,
    button(t("readiness.action.refresh"), () => renderReadiness()),
    button(t("readiness.action.nextUnresolved"), () => {
      const next = findNextUnresolvedPage(state.pages ?? [], state.pageId, latestStatusMap)
      if (!next) {
        say(t("readiness.status.noUnresolved"))
        return
      }
      say(t("readiness.status.jumped", { page: next.pageIndex, reason: localizedNavStatus(next.status) }))
      focusTarget(next.pageIndex, null)
    }, true),
  )

  body.append(controls, summaryLine, findingsList, healthSection, dryRunSection, budgetSection, supportSection)
  renderReadiness()
}
