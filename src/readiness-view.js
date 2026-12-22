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

const EXPORT_PROFILES = [
  ["goc", "Bản gốc (PNG)"],
  ["webtoon-canvas", "WEBTOON Canvas"],
  ["naver", "NAVER WEBTOON"],
  ["kakaopage", "KakaoPage"],
  ["tapas", "Tapas"],
]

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
    save,
    selectPage,
    selectBox,
    byId,
    resourceBudget = null,
    clearCaches = null,
    getDiagnosticEvents = () => [],
    getProjectHealth = null,
    textOverflows = null,
  } = ui

  const valid = isCurrent(state, projects)
  const headerBlock = group("section")
  headerBlock.append(el("strong", t("readiness.title")), el("p", t("readiness.subtitle")))
  body.append(headerBlock)

  let levelFilter = "all"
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
    if (!valid()) return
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
    if (!ui.live() || !valid()) return
    const pages = state.pages ?? []
    const settings = translation?.settings?.() ?? {}

    if (!pages.length) {
      summaryLine.textContent = t("readiness.empty")
      findingsList.replaceChildren()
    } else {
      const report = evaluateChapterReadiness(pages, {
        queue: state.queue ?? [],
        settings,
        qaReviewState: qaReview?.review?.() ?? null,
        ...(typeof textOverflows === "function" ? { overflowFn: textOverflows } : {}),
      })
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
          const pageTag = item.pageIndex ? `P${item.pageIndex}` : "Chapter"
          const desc = el("p", `${badge} ${pageTag} · ${item.step}: ${item.message || item.code}`)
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
    const delta = buildTranslationDelta(pages, { settings, styleGuide: state.styleGuide ?? null, limit: 20 })
    const fonts = inspectFontCompatibility(pages, { targetLanguage: settings.target ?? "Vietnamese" })
    const health = getProjectHealth ? getProjectHealth() : null
    healthSection.replaceChildren(
      el("strong", t("readiness.section.health")),
      el(
        "p",
        `Pages: ${integrity.pageCount} (original: ${integrity.originalAvailableCount}, preview-only: ${integrity.previewOnlyCount}, missing: ${integrity.missingImageCount}) · ` +
        `Save: ${health?.saveHealth?.state ?? "unknown"} · ` +
        `OCR low/unknown: ${ocr.counts.lowConfidence}/${ocr.counts.unknownConfidence} · ` +
        `Delta unresolved: ${delta.unresolvedCount} (manual kept: ${delta.counts["manual-kept"]}) · ` +
        `Fonts: ${fonts.audit.entries.length} (${fonts.findings.length} warnings)`,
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
      : "unknown"
    budgetSection.replaceChildren(
      el("strong", t("readiness.section.budget")),
      el(
        "p",
        `Mode: ${budget.mode} · Native C#: ${budget.measured?.nativeAvailable ? "ready" : "fallback JS/Worker"} · ` +
        `Active jobs: ${budget.measured?.activeJobs ?? 0} · Cache (est.): ${cacheKb} KiB · JS Heap: ${heapMb} · ` +
        `Exact OS RAM / GPU: unknown`,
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
  for (const [id, label] of EXPORT_PROFILES) profileSelect.add(new Option(label, id))
  const dryRunOutput = el("p")
  const runDryRun = () => {
    const plan = buildExportDryRun(state.pages ?? [], { profileId: profileSelect.value })
    if (!plan.ok) {
      dryRunOutput.textContent = `${plan.code}: ${plan.error || t("readiness.empty")}`
      return
    }
    const estKb = Math.round((plan.estimatedBytes ?? 0) / 1024)
    const warningsCount = plan.warnings?.length ?? 0
    dryRunOutput.textContent =
      `${plan.profile.name} → ${plan.zipName}: ${plan.totalSlices} slices (pad=${plan.padWidth} digits), ` +
      `${warningsCount} warnings, ~${estKb} KiB est. (no files written).`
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
      const payload = buildSupportPayload({
        locale: ui.locale ?? "vi",
        processingEngine: resourceBudget?.snapshot?.()?.measured?.nativeAvailable ? "native-csharp" : "web-worker",
        resourceSummary: resourceBudget?.snapshot?.() ?? null,
        events: getDiagnosticEvents(),
      })
      const json = JSON.stringify(payload, null, 2)
      save("nixio-support-bundle.json", new Blob([json], { type: "application/json" }))
      say(t("readiness.status.supportReady", { bytes: json.length }))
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
      const next = findNextUnresolvedPage(state.pages ?? [], state.pageId)
      if (!next) {
        say(t("readiness.status.noUnresolved"))
        return
      }
      say(t("readiness.status.jumped", { page: next.pageIndex, reason: next.status }))
      focusTarget(next.pageIndex, null)
    }, true),
  )

  body.append(controls, summaryLine, findingsList, healthSection, dryRunSection, budgetSection, supportSection)
  renderReadiness()
}
