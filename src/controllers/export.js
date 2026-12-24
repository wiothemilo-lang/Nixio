import { copyEditor } from "../history.js"
import { layersNativeFriendly } from "../layers.js"
import { exportPage, nativePageLayers, textOverflows } from "../canvas.js"
import {
  auditPagesFonts,
  FONT_STATES,
  fontStateRevision,
  fontsStartupPending,
  waitForStartupFonts,
} from "../fonts.js"
import { defaultTranslate } from "../i18n.js"
import { filenameStem, saveFile } from "../io.js"
import { translationSignature } from "../translation.js"
import { exportDialogueScript } from "../tools.js"
import { lintChapter } from "../linter.js"
import { lintStyleGuide } from "../style-guide.js"
import { deriveQaRowMeta } from "../workspace-ui.js"
import {
  buildQaBoard,
  filterQaFindings,
  mergeQaRuns,
  qaBlockingFindings,
  qaExportOverrideNote,
  qaFindingBox,
  qaReviewSeverityLabels,
  qaReviewStates,
  qaReviewStateLabels,
  qaReviewSummary,
} from "../qa-review.js"
import {
  describeExportProfile,
  exportManifest,
  exportManifestFileName,
  loadGlobalExportProfileId,
  planExportSlices,
  resolveExportProfile,
  serializeExportManifest,
  writeArchiveEntry,
} from "../export-presets.js"
import { renderExportSlices } from "../webtoon.js"
import { desktop, nativeCapabilities, saveDesktopProfileZip } from "../native.js"

export function setupExports({
  state,
  byId,
  status,
  t = defaultTranslate,
  renderPages,
  selectedPage,
  selectPage,
  selectBox,
  listButton,
  projectBusy,
  readTranslationSettings,
  isNativeReady,
  commitLiveForm,
  checkpoint,
  render,
  changed,
  // The project's edit revision: every edit bumps it, which is what tells the page-status
  // counts that the linter has to run again.
  revision = () => 0,
  qaReview,
  notify,
  reloadFont = null,
  onQaComplete,
  onPngExported,
  onFixFonts = null,
}) {
  const exportButtons = [...document.querySelectorAll("[data-export]")]
  function extensionFor(format) {
    return format === "png" ? "png" : "psd"
  }

  const profileSelect = byId("export-profile")
  function activeProfile() {
    return resolveExportProfile(profileSelect?.value || loadGlobalExportProfileId())
  }
  function syncProfileSummary() {
    const summary = byId("export-profile-summary")
    if (!summary) return
    try {
      summary.textContent = describeExportProfile(activeProfile())
    } catch (error) {
      summary.textContent = error.message
    }
  }
  profileSelect?.addEventListener("change", syncProfileSummary)
  syncProfileSummary()

  // A composed page has to come back as an image before the profile can scale and cut it. The
  // message names the reason instead of failing on an undefined global.
  async function decodePageImage(blob) {
    if (typeof createImageBitmap !== "function") {
      throw new Error(t("export.decodeUnsupported"))
    }
    return createImageBitmap(blob)
  }

  async function writeProfileEntries(pages, profile, writeEntry) {
    // The sequence pad is a batch-wide property: padding each page by its own last order made a
    // 100-slice chapter mix two- and three-digit names that no string sort can order (09, 097,
    // 098, 099, 10, 100, 11). Pass 1 measures each page's known natural dimensions (falling back
    // to a throwaway compose only when natural dimensions are missing) so Pass 2 composes and
    // encodes every page exactly once while keeping at most one decoded page image in memory.
    const measured = []
    let order = 1
    for (const [index, page] of pages.entries()) {
      let width = Number.isInteger(page.image?.naturalWidth) && page.image.naturalWidth > 0 ? page.image.naturalWidth : 0
      let height = Number.isInteger(page.image?.naturalHeight) && page.image.naturalHeight > 0 ? page.image.naturalHeight : 0
      if (!width || !height) {
        status(t("status.export.pageProfile", { index: index + 1, pages: pages.length, profile: profile.name }))
        const bitmap = await decodePageImage(await exportPage(page, "png"))
        try {
          width = bitmap.width
          height = bitmap.height
        } finally {
          bitmap.close?.()
        }
      }
      const plan = planExportSlices(profile, {
        width,
        height,
        order,
        pageName: page.name,
      })
      measured.push({ page, width, height, order })
      order += plan.slices.length
    }
    // One common width for the whole batch. At 99 slices or fewer this equals the pad every page
    // already used, so existing archives keep their exact names.
    const pad = Math.max(2, String(order - 1).length)
    const plans = []
    for (const [index, entry] of measured.entries()) {
      status(t("status.export.pageProfile", { index: index + 1, pages: pages.length, profile: profile.name }))
      const bitmap = await decodePageImage(await exportPage(entry.page, "png"))
      try {
        if (bitmap.width !== entry.width || bitmap.height !== entry.height) {
          throw new Error(t("export.profileWriteFailed"))
        }
        const plan = planExportSlices(profile, {
          width: entry.width,
          height: entry.height,
          order: entry.order,
          pad,
          pageName: entry.page.name,
        })
        await renderExportSlices(bitmap, plan, {
          writeSlice: file => writeEntry(file.name, file),
          onSlice: ({ index: sliceIndex, total, fileName, width, height }) => {
            status(t("status.export.sliceProgress", { index: index + 1, pages: pages.length, slice: sliceIndex, slices: total, file: fileName, width, height }))
          },
        })
        plans.push({ pageName: entry.page.name, plan })
      } finally {
        bitmap.close?.()
      }
    }
    await writeEntry(exportManifestFileName, serializeExportManifest(exportManifest({ profile, plans })))
    return order - 1
  }

  async function exportProfileZip(pages, profile, zipName = "") {
    // The manual dialog passes the normalized name the operator typed; automatic exports pass
    // nothing and keep the historical per-profile default.
    const name = zipName || `nixio-${profile.id}.zip`
    const capabilities = isNativeReady?.() ? await nativeCapabilities() : null
    const write = append => writeProfileEntries(pages, profile, append)
    if (capabilities?.operations?.includes("zipProfileEntry")) return saveDesktopProfileZip(name, write)
    const { default: JSZip } = await import("jszip")
    const zip = new JSZip()
    const count = await write((entry, content) => writeArchiveEntry(zip, entry, content))
    saveFile(await zip.generateAsync({ type: "blob" }), name)
    return count
  }

  async function performExport(action, summaryLabel) {
    if (state.exporting || state.openingProject) return
    state.exporting = true
    renderPages()
    try {
      const outcome = await action()
      if (outcome === false) return
      const label = typeof summaryLabel === "function" ? summaryLabel() : summaryLabel
      status(t("status.export.done"))
      if (label) {
        notify?.({
          kind: "success",
          title: t("export.doneTitle"),
          message: label,
          key: "export-done",
        })
      }
    } catch (error) {
      const detail = error.message === "PROFILE_ZIP_FAILED" ? t("export.profileWriteFailed") : error.message
      status(t("status.export.failed", { error: detail }), true)
      notify?.({
        kind: "error",
        title: t("export.failedTitle"),
        message: detail,
        key: "export-done",
      })
    } finally {
      state.exporting = false
      renderPages()
    }
  }

  const preflightDialog = byId("preflight-dialog")
  let pendingExport
  let boardFormat = null
  let boardFontAudit = null
  let boardHasFontAlert = false
  let boardPsdFontNote = ""

  function formatPsdFontNote(fontAudit) {
    if (!fontAudit?.hasTextBoxes) return ""
    const families = fontAudit.entries.map((entry) => entry.family)
    if (!families.length) return ""
    return t("export.psdFontNote", { fonts: families.join(", ") })
  }

  function collectFontIssues(fontAudit) {
    const issues = []
    for (const entry of fontAudit.fallback) {
      const failed = entry.status.state === FONT_STATES.FAILED
      issues.push({
        kind: failed ? "font-failed" : "font-missing",
        severity: "warning",
        family: entry.family,
        fontState: entry.status.state,
        page: entry.firstPage,
        box: entry.firstBox,
        pageCount: entry.pageCount,
        boxCount: entry.boxCount,
        reloadable: true,
        text: t(failed ? "fonts.issue.failed" : "fonts.issue.missing", {
          family: entry.family,
          pages: entry.pageCount,
          boxes: entry.boxCount,
        }),
      })
    }
    for (const entry of fontAudit.loading) {
      issues.push({
        kind: "font-loading",
        severity: "info",
        family: entry.family,
        fontState: FONT_STATES.LOADING,
        page: entry.firstPage,
        box: entry.firstBox,
        pageCount: entry.pageCount,
        boxCount: entry.boxCount,
        reloadable: false,
        text: t("fonts.issue.loading", {
          family: entry.family,
          pages: entry.pageCount,
          boxes: entry.boxCount,
        }),
      })
    }
    return issues
  }

  // Everything an export needs that is not a linter finding: missing/loading fonts, unplaced
  // lines, translation jobs and overflowing boxes. They carry no review state because the fix is
  // reloading a font or editing the page, not a QA triage decision.
  function collectPageIssues(pages, { fontAudit = null, onlyVisibleText = false } = {}) {
    const audit = fontAudit ?? auditPagesFonts(pages, { onlyVisibleText })
    const issues = collectFontIssues(audit)
    const settings = readTranslationSettings()
    const signature = translationSignature(settings)
    if (state.queue.length)
      issues.push({ kind: "unplaced", text: t("ide.problems.chapterUnplaced", { count: state.queue.length }) })
    for (const page of pages) {
      const prefix = page.name + " · "
      if (page.unplaced.length)
        issues.push({
          page,
          kind: "unplaced",
          text: prefix + t("ide.script.unplacedCount", { count: page.unplaced.length }),
        })
      if (page.translationJob?.state === "error")
        issues.push({
          page,
          text: prefix + t("export.issue.translationError", { error: page.translationJob.error }),
        })
      if (page.translationJob?.state === "pending")
        issues.push({ page, text: prefix + t("export.issue.translationPending") })
      if (
        page.translationJob?.state === "done" &&
        page.translationJob.signature !== signature
      ) {
        issues.push({
          page,
          text: prefix + t("export.issue.translationOutdated"),
        })
      }
      for (const box of page.boxes) {
        if (textOverflows(page, box))
          issues.push({
            page,
            box,
            text: prefix + t("export.issue.textOverflow", { text: box.text.slice(0, 70) }),
          })
      }
    }
    return issues
  }

  // The board runs every zero-token check the project defines: the glossary linter, and the
  // style guide's quote, casing and SFX rules when the project has one. The guide used to reach
  // the translation prompt only, so a quote rule could be broken on every page and the preflight
  // still said the chapter was ready.
  function lintPages(pages) {
    const settings = readTranslationSettings()
    const chapterPages = Array.isArray(state.pages) ? state.pages : pages
    return mergeQaRuns([
      lintChapter(pages, {
        chapterPages,
        glossaryText: settings.glossary ?? "",
        sourceLanguage: settings.source ?? "Japanese",
        targetLanguage: settings.target ?? "Vietnamese",
        maxIssues: 200,
      }),
      lintStyleGuide(pages, settings.styleGuide, {
        chapterPages,
        maxIssues: 200,
      }),
    ])
  }

  // --- QA triage board -------------------------------------------------------------------------
  // The board is the linter's output joined with the review decisions stored on the project. The
  // linter only runs when the box text can have changed; a decision re-renders the same run.
  const filters = { state: "all", severity: "all", page: "all", type: "all" }
  let boardLint = { total: 0, byType: {}, issues: [] }
  let board = buildQaBoard(boardLint)
  let boardPages = []
  let pageIssues = []
  let exportRequestToken = 0
  let boardSession = null

  function isSessionValid(session, { checkToken = true } = {}) {
    if (!session) return false
    if (checkToken && session.token !== exportRequestToken) return false
    if (session.projectId !== state.projectId) return false
    if (!Array.isArray(state.pages)) return false
    if (!session.pages.length) return state.pages.length === 0
    return session.pages.every((page) => state.pages.includes(page))
  }

  function findingPage(finding) {
    const page = state.pages?.[(finding?.pageIndex ?? 0) - 1] ?? null
    return page && boardPages.includes(page) ? page : null
  }

  function prepareBoard(pages, { format = null, reconcile = true } = {}) {
    commitLiveForm?.()
    const lint = lintPages(pages)
    // Re-running the linter is the only thing that expires a decision, and a capped run proves
    // nothing about the rows it did not list, so `reconcileQaReview` keeps them.
    if (reconcile) qaReview?.reconcile?.(lint)
    const onlyVisibleText = format !== null
    const fontAudit = auditPagesFonts(pages, { onlyVisibleText })
    const hasFontAlert = fontAudit.fallback.length > 0 || fontAudit.loading.length > 0
    const psdFontNote = format === "psd" ? formatPsdFontNote(fontAudit) : ""
    return {
      lint,
      issues: collectPageIssues(pages, { fontAudit, onlyVisibleText }),
      board: buildQaBoard(lint, qaReview?.review?.()),
      fontAudit,
      hasFontAlert,
      psdFontNote,
      format,
    }
  }

  // The Problems panel reads the same checks as the preflight board but never reconciles review
  // decisions: only an explicit preflight run may expire them, a glance at the panel must not.
  function collectProblems() {
    const pages = state.pages
    const lint = lintPages(pages)
    const findings = buildQaBoard(lint, qaReview?.review?.()).findings.filter((finding) => finding.state === "open")
    return { pageIssues: collectPageIssues(pages), findings }
  }

  function revealProblem(problem) {
    location.hash = "editor"
    if (problem?.finding) {
      const finding = problem.finding
      const page = state.pages[finding.pageIndex - 1]
      if (page) selectPage(page)
      const box = qaFindingBox(state.pages, finding)
      if (box) selectBox(box)
      status(finding.message)
      return
    }
    if (problem?.page) selectPage(problem.page)
    if (problem?.box) selectBox(problem.box)
    if (problem?.text) status(problem.text)
  }

  function preflightText() {
    if (boardHasFontAlert) {
      const fontCount = (boardFontAudit?.fallback?.length ?? 0) + (boardFontAudit?.loading?.length ?? 0)
      const otherCount = Math.max(0, pageIssues.length - fontCount)
      return otherCount
        ? t("preflight.fontWarningAndIssues", { fonts: fontCount, others: otherCount })
        : t("preflight.fontWarningSummary", { count: fontCount })
    }
    if (pageIssues.length) return t("preflight.otherIssues", { count: pageIssues.length })
    if (board.counts.total) return t("preflight.noIssues")
    return t("preflight.ready")
  }

  function paintBoard() {
    board = buildQaBoard(boardLint, qaReview?.review?.())
    renderFilters()
    renderRows()
    const fontNote = byId("preflight-font-note")
    if (fontNote) {
      fontNote.hidden = !boardPsdFontNote
      fontNote.textContent = boardPsdFontNote
    }
    const closeButton = byId("close-preflight")
    if (closeButton) {
      closeButton.textContent = pendingExport && boardHasFontAlert
        ? t("preflight.fixFonts")
        : t("dialog.close")
    }
    const continueButton = byId("continue-export")
    continueButton.hidden = !pendingExport
    continueButton.textContent = board.counts.blocking
      ? t("preflight.acceptWarnings")
      : boardHasFontAlert
        ? t("preflight.continueExport")
        : t("preflight.continue")
  }

  function renderFilters() {
    const selects = [
      ["qa-filter-state", "state", t("qa.filter.state"), board.options.states],
      ["qa-filter-severity", "severity", t("qa.filter.severity"), board.options.severities],
      ["qa-filter-page", "page", t("qa.filter.page"), board.options.pages],
      ["qa-filter-type", "type", t("qa.filter.type"), board.options.types],
    ]
    for (const [id, key, allLabel, options] of selects) {
      const choices = [{ value: "all", label: allLabel }, ...options]
      const select = byId(id)
      select.replaceChildren(
        ...choices.map(({ value, label }) => {
          const option = document.createElement("option")
          option.value = String(value)
          option.textContent = label
          return option
        }),
      )
      // A filter whose value no longer exists in the chapter falls back to "all", so the board can
      // never be left showing nothing without a reason.
      if (!choices.some(({ value }) => String(value) === String(filters[key]))) filters[key] = "all"
      select.value = String(filters[key])
      select.onchange = () => {
        filters[key] = select.value
        renderRows()
      }
    }
  }

  function renderRows() {
    const visible = filterQaFindings(board.findings, filters)
    byId("preflight-summary").textContent = preflightText()
    byId("qa-summary").textContent = qaReviewSummary(board.counts, visible.length)
    byId("preflight-issues").replaceChildren(
      ...pageIssues.map(pageIssueRow),
      ...visible.map(qaFindingRow),
    )
  }

  function pageIssueRow(issue) {
    const li = document.createElement("li")
    li.append(
      listButton(issue.text, () => {
        preflightDialog.close()
        location.hash = "editor"
        if (issue.page) selectPage(issue.page)
        if (issue.box) selectBox(issue.box)
        if (!issue.page)
          byId("queue-section").scrollIntoView({ block: "nearest" })
        status(issue.text)
      }),
    )
    if (issue.reloadable && issue.family && reloadFont) {
      li.className = "preflight-font-issue"
      const reload = document.createElement("button")
      reload.type = "button"
      reload.className = "button problem-action"
      reload.dataset.fontReload = issue.family
      reload.textContent = t("fonts.action.reload")
      reload.setAttribute("aria-label", t("fonts.action.reloadFor", { family: issue.family }))
      reload.onclick = () => reloadFont(issue.family)
      li.append(reload)
    }
    return li
  }

  function revealFinding(finding) {
    const valid = isSessionValid(boardSession)
    const page = valid ? findingPage(finding) : null
    const box = page ? qaFindingBox(state.pages, finding) : null
    preflightDialog.close()
    if (!valid) return
    location.hash = "editor"
    if (page) selectPage(page)
    if (box) selectBox(box)
    status(finding.message)
  }

  function qaFindingRow(finding) {
    const row = document.createElement("li")
    row.className = "qa-finding"
    const meta = deriveQaRowMeta(finding, { state: finding.state })
    row.dataset.state = meta.state
    row.dataset.severity = meta.severity
    row.dataset.resolved = String(meta.resolved)
    const severity = qaReviewSeverityLabels[finding.severity] ?? finding.severity
    row.append(
      listButton(
        t("qa.rowLabel", {
          page: finding.pageName ?? t("qa.pageName", { index: finding.pageIndex }),
          severity,
          message: finding.message,
        }),
        () => revealFinding(finding),
      ),
    )
    const stateSelect = document.createElement("select")
    stateSelect.dataset.qaFinding = finding.id
    stateSelect.setAttribute("aria-label", t("qa.stateAria", { message: finding.message }))
    for (const state of qaReviewStates) {
      const option = document.createElement("option")
      option.value = state
      option.textContent = qaReviewStateLabels[state]
      stateSelect.append(option)
    }
    stateSelect.value = finding.state
    const noteInput = document.createElement("input")
    noteInput.type = "text"
    noteInput.value = finding.note
    noteInput.placeholder = t("qa.notePlaceholder")
    noteInput.dataset.qaFinding = finding.id
    noteInput.setAttribute("aria-label", t("qa.noteAria", { message: finding.message }))
    const error = document.createElement("p")
    error.className = "qa-error"
    error.setAttribute("role", "alert")
    const save = () => {
      if (!isSessionValid(boardSession)) return
      const result = qaReview?.set?.(finding.id, {
        state: stateSelect.value,
        note: noteInput.value,
        boxStamp: finding.boxStamp,
      })
      if (result?.error) {
        error.textContent = result.error
        return
      }
      error.textContent = ""
      row.dataset.state = stateSelect.value
      // A decision is project data like any other: without this the file never turns dirty, so
      // autosave and the close guard both skip it and the triage is lost.
      changed?.()
      // The board re-renders every row, so the control the user just used is put back under the
      // caret instead of dropping focus to the document.
      const tag = document.activeElement === stateSelect ? "select" : "input"
      paintBoard()
      const control = [...byId("preflight-issues").querySelectorAll(`[data-qa-finding="${finding.id}"]`)]
        .find((element) => element.tagName.toLowerCase() === tag)
      control?.focus()
    }
    stateSelect.onchange = save
    noteInput.onchange = save
    const controls = document.createElement("div")
    controls.className = "qa-finding-controls"
    controls.append(stateSelect, noteInput)
    if (finding.suggestion) {
      controls.append(
        listButton(
          t("qa.applyNext"),
          () => applySuggestion(finding),
          t("qa.applyHint", { message: finding.message }),
        ),
      )
    }
    row.append(controls, error)
    return row
  }

  function applySuggestion(finding) {
    if (projectBusy()) return status(t("status.busy"), true)
    if (!isSessionValid(boardSession)) return
    const page = findingPage(finding)
    const box = page ? qaFindingBox(state.pages, finding) : null
    if (!box || typeof finding.suggestion !== "string" || finding.suggestion === box.text) return
    commitLiveForm?.()
    checkpoint(undefined, { label: t("qa.applyCheckpoint"), kind: "qa" })
    box.text = finding.suggestion
    qaReview?.set?.(finding.id, { state: "fixed", note: finding.note, boxStamp: finding.boxStamp })
    render()
    changed?.()
    // The box is fixed, so the next run no longer reports it: re-linting retires the row instead
    // of leaving a decision on screen for a finding that is gone.
    boardLint = lintPages(boardPages)
    qaReview?.reconcile?.(boardLint)
    paintBoard()
    status(t("status.qa.applied"))
  }

  function showBoard(session, prepared, action) {
    boardSession = session
    boardPages = session.pages
    pageIssues = prepared.issues
    boardLint = prepared.lint
    boardFormat = prepared.format ?? null
    boardFontAudit = prepared.fontAudit ?? null
    boardHasFontAlert = Boolean(prepared.hasFontAlert)
    boardPsdFontNote = prepared.psdFontNote ?? ""
    pendingExport = action ?? null
    paintBoard()
    preflightDialog.showModal()
  }

  function refreshOpenPreflight() {
    if (!preflightDialog?.open) return
    if (!boardSession || !isSessionValid(boardSession)) {
      preflightDialog.close()
      return
    }
    const prepared = prepareBoard(boardPages, { format: boardFormat })
    pageIssues = prepared.issues
    boardLint = prepared.lint
    boardFontAudit = prepared.fontAudit
    boardHasFontAlert = prepared.hasFontAlert
    boardPsdFontNote = prepared.psdFontNote
    paintBoard()
  }

  function requestExport(pages, action, options = {}) {
    if (projectBusy()) return
    const requestedPages = Array.isArray(pages) ? [...pages] : []
    if (!requestedPages.length) return
    const session = {
      token: ++exportRequestToken,
      projectId: state.projectId,
      pages: requestedPages,
    }
    const check = () => {
      if (projectBusy() || !isSessionValid(session)) return
      const prepared = prepareBoard(session.pages, options)
      const blocked = options.fontsOnly
        ? prepared.hasFontAlert
        : Boolean(prepared.issues.length || prepared.board.blocking.length)
      if (blocked) showBoard(session, prepared, action)
      else if (isSessionValid(session)) action()
    }
    // Wait for local font restore and bundled font load before deciding whether a font is missing.
    if (fontsStartupPending()) return waitForStartupFonts().then(check)
    check()
  }
  byId("check-export").onclick = () => {
    const session = {
      token: ++exportRequestToken,
      projectId: state.projectId,
      pages: [...state.pages],
    }
    const open = () => {
      if (projectBusy() || !isSessionValid(session)) return
      showBoard(session, prepareBoard(session.pages), null)
      onQaComplete?.()
    }
    if (fontsStartupPending()) return waitForStartupFonts().then(open)
    open()
  }
  byId("close-preflight").onclick = () => {
    const fixFonts = Boolean(pendingExport && boardHasFontAlert)
    preflightDialog.close()
    if (fixFonts) onFixFonts?.()
  }
  byId("continue-export").onclick = () => {
    const session = boardSession
    const action = pendingExport
    if (!session || !isSessionValid(session)) {
      preflightDialog.close()
      return
    }
    recordAcceptances(session.pages, board.findings)
    preflightDialog.close()
    action?.()
  }

  function recordAcceptances(pages, findings) {
    // An export that goes ahead with open warnings records the decision only for warnings inside
    // this review run's audited pages and active project, never for another project or outside pages.
    const scopedPageIndices = new Set(
      pages
        .map((page) => state.pages.indexOf(page) + 1)
        .filter((index) => index >= 1),
    )
    let recorded = false
    for (const finding of qaBlockingFindings(findings)) {
      if (scopedPageIndices.size && !scopedPageIndices.has(finding.pageIndex)) continue
      const result = qaReview?.set?.(finding.id, { state: "accepted", note: qaExportOverrideNote, boxStamp: finding.boxStamp })
      if (result && !result.error) recorded = true
    }
    // The override is project data: without this the file never turns dirty and the next autosave
    // skips the acceptances, so the next export blocks on warnings the user already approved.
    if (recorded) changed?.()
  }

  // A resumed export may have different fonts. Review the pages again at the point of export.
  // Keep the review read-only until every batch has been seen and the operator agrees.
  function reviewWorkflow(pages, approve) {
    const prepared = prepareBoard(pages, { format: "png", reconcile: false })
    const warnings = [...prepared.issues.map(issue => issue.text),
      ...prepared.board.blocking.map(finding =>
        [finding.pageName || finding.pageIndex, finding.message || finding.type, finding.suggestion].filter(Boolean).join(" · "))]
    for (let i = 0; i < warnings.length; i += 6) {
      const batch = warnings.slice(i, i + 6)
      approve(t("preflight.acceptWarnings") + " · " + (i + 1) + "–" + (i + batch.length) + "/" + warnings.length +
        "\n" + batch.join("\n"))
    }
    return () => recordAcceptances(pages, prepared.board.findings)
  }
  preflightDialog.addEventListener("close", () => {
    pendingExport = null
    boardSession = null
  })

  for (const button of exportButtons) {
    button.onclick = () => {
      const page = selectedPage()
      const format = button.dataset.export
      if (!page) return
      return requestExport(
        [page],
        () =>
          performExport(
            async () => {
              status(t("status.export.page"))
              const snapshot = copyEditor({ pages: [page] }).pages[0]
              saveFile(
                await exportPage(snapshot, format),
                filenameStem(page.name) + "." + extensionFor(format),
              )
              if (format === "png") onPngExported?.()
            },
            () => {
              if (format !== "psd") return null
              return formatPsdFontNote(auditPagesFonts([page], { onlyVisibleText: true })) || null
            },
          ),
        { format },
      )
    }
  }

  const zipDialog = byId("zip-dialog")
  const zipFormatSelect = byId("zip-format")
  function syncZipPsdHint() {
    const hint = byId("zip-psd-font-note")
    if (hint) hint.hidden = zipFormatSelect?.value !== "psd"
  }
  zipFormatSelect?.addEventListener("change", syncZipPsdHint)
  syncZipPsdHint()
  // The dialog snapshots its page list when it opens: the bulk bar's subset stays fixed even if
  // the selection changes while the user picks a format, and "Xuất tất cả" keeps meaning the whole
  // chapter at close time.
  let zipPages = null
  let zipProjectId = undefined
  function openZipExport(pages = null) {
    zipPages = pages ? [...pages] : null
    zipProjectId = state.projectId
    byId("zip-name").value = ""
    byId("zip-dialog-title").textContent = pages?.length
      ? t("export.zipTitleSelected", { count: pages.length })
      : t("export.zipTitleAll")
    zipDialog.returnValue = ""
    syncProfileSummary()
    syncZipPsdHint()
    zipDialog.showModal()
  }
  byId("export-all").onclick = () => openZipExport()
  zipDialog.addEventListener("close", () => {
    if (zipDialog.returnValue !== "export") {
      zipPages = null
      zipProjectId = undefined
      return
    }
    const format = byId("zip-format").value
    const requestedProjectId = zipProjectId
    const pages = zipPages ?? state.pages
    zipPages = null
    zipProjectId = undefined
    if (requestedProjectId !== state.projectId) return
    if (!pages.length || !pages.every((page) => state.pages.includes(page))) return
    const customName = byId("zip-name").value.trim()
    const nameStem = customName ? filenameStem(customName) : "nixio"
    let profile
    try {
      profile = activeProfile()
    } catch (error) {
      return status(error.message, true)
    }
    // The profile branch honours the typed name verbatim (normalized stem + ".zip"); an empty
    // field keeps the historical `nixio-<profile>.zip` default. Other formats keep their
    // `<stem>-<format>.zip` shape, and automatic exports never pass a name at all.
    const zipName = format === "profile"
      ? (customName ? `${nameStem}.zip` : `nixio-${profile.id}.zip`)
      : `${nameStem}-${format}.zip`
    let sliceCount = 0
    const run = () =>
      performExport(
        async () => {
          const snapshot = copyEditor({ pages }).pages
          if (format === "profile") {
            const result = await exportProfileZip(snapshot, profile, zipName)
            if (result === false) return false
            sliceCount = result
            return
          }
          // The native path composites one fixed order, so a stack with a reordered or translucent
          // layer is exported by the renderer instead, exactly as the canvas shows it.
          if (format === "png" && isNativeReady() && snapshot.every(layersNativeFriendly)) {
            const transfer = await desktop.projectBegin(
              "zip",
              zipName,
            )
            if (!transfer) return false
            try {
              for (const [index, page] of snapshot.entries()) {
                status(t("status.export.pngProgress", { index: index + 1, total: snapshot.length }))
                const { options, data } = await nativePageLayers(page)
                const name =
                  String(index + 1).padStart(2, "0") +
                  "-" +
                  filenameStem(page.name) +
                  ".png"
                await desktop.projectWrite(
                  transfer.id,
                  "zipPage",
                  { ...options, name },
                  data,
                )
              }
              await desktop.projectWrite(transfer.id, "fileCommit")
            } catch (error) {
              await desktop
                .projectWrite(transfer.id, "fileCancel")
                .catch(() => {})
              throw error
            }
            return
          }
          const { default: JSZip } = await import("jszip")
          const zip = new JSZip()
          for (const [index, page] of snapshot.entries()) {
            status(t("status.export.pageProgress", { index: index + 1, total: snapshot.length }))
            const name =
              String(index + 1).padStart(2, "0") + "-" + filenameStem(page.name)
            writeArchiveEntry(zip, name + "." + extensionFor(format), await exportPage(page, format))
          }
          saveFile(
            await zip.generateAsync({ type: "blob" }),
            zipName,
          )
        },
        () => {
          const base = format === "profile"
            ? t("export.summaryProfile", { slices: sliceCount, profile: profile.name })
            : t("export.summaryZip", { format: format.toUpperCase(), count: pages.length })
          if (format !== "psd") return base
          const note = formatPsdFontNote(auditPagesFonts(pages, { onlyVisibleText: true }))
          return note ? `${base} ${note}` : base
        },
      )
    // The profile decides whether full preflight runs; font fallback checks still guard every
    // selected-page archive export.
    requestExport(pages, run, { format, fontsOnly: !profile.preflight })
  })

  const exportScriptBtn = byId("export-script")
  if (exportScriptBtn) {
    exportScriptBtn.onclick = () => {
      if (projectBusy() || !state.pages.length) return
      commitLiveForm?.()
      const format = byId("export-script-format").value
      const content = exportDialogueScript(state.pages, format)
      if (!content) return status(t("status.export.noDialogue"), true)
      const mime =
        format === "json"
          ? "application/json;charset=utf-8"
          : format === "csv"
            ? "text/csv;charset=utf-8"
            : "text/plain;charset=utf-8"
      const stem = filenameStem(state.pages[0]?.name ?? "kich-ban")
      saveFile(new Blob([content], { type: mime }), `${stem}-kich-ban.${format}`)
      status(t("status.export.scriptDone", { format: format.toUpperCase() }))
    }
  }

  // Open findings per page, for the explorer's status dot and the status-bar summary. The
  // linters run only when their input changed: every edit bumps the project revision, a triage
  // decision bumps the review revision, and the glossary, the language pair and the style guide
  // are read with them.
  let openIssueCache = { key: null, counts: new WeakMap() }
  function openIssueCounts() {
    const settings = readTranslationSettings()
    const key = JSON.stringify([
      revision?.(), qaReview?.revision, fontStateRevision(), settings.glossary, settings.source, settings.target, settings.styleGuide,
    ])
    if (key !== openIssueCache.key) {
      const counts = new WeakMap()
      for (const finding of buildQaBoard(lintPages(state.pages), qaReview?.review?.()).findings) {
        if (finding.state !== "open") continue
        const page = state.pages[finding.pageIndex - 1]
        if (page) counts.set(page, (counts.get(page) ?? 0) + 1)
      }
      for (const entry of auditPagesFonts(state.pages).fallback) {
        for (const affected of entry.pages) {
          counts.set(affected.page, (counts.get(affected.page) ?? 0) + 1)
        }
      }
      openIssueCache = { key, counts }
    }
    return openIssueCache.counts
  }

  function cancelPending() {
    exportRequestToken++
    pendingExport = null
    boardSession = null
    boardPages = []
    boardLint = { total: 0, byType: {}, issues: [] }
    board = buildQaBoard(boardLint)
    pageIssues = []
    boardFormat = null
    boardFontAudit = null
    boardHasFontAlert = false
    boardPsdFontNote = ""
    zipPages = null
    zipProjectId = undefined
    if (preflightDialog?.open) preflightDialog.close()
    if (zipDialog?.open) {
      zipDialog.returnValue = ""
      zipDialog.close()
    }
  }

  return {
    openZipExport,
    syncProfileSummary,
    lintPages,
    prepareBoard,
    async preflightWorkflow(approve, valid) {
      await waitForStartupFonts()
      if (!valid() || projectBusy()) throw Error("stale")
      const accept = reviewWorkflow(state.pages, approve)
      if (!valid()) throw Error("stale")
      accept()
    },
    async exportWorkflow(approve, valid) {
      await waitForStartupFonts()
      if (!valid() || projectBusy()) throw Error("stale")
      const pages = [...state.pages]
      const accept = reviewWorkflow(pages, approve)
      if (!valid() || projectBusy()) throw Error("stale")
      state.exporting = true
      try {
        const result = await exportProfileZip(copyEditor({ pages }).pages, activeProfile())
        if (result === false) return "declined"
        if (!result) throw Error("failed")
        if (!valid()) throw Error("stale")
        accept()
        return "done"
      } finally {
        state.exporting = false
        renderPages()
      }
    },
    collectProblems,
    revealProblem,
    refreshOpenPreflight,
    cancelPending,
    openIssues: (page) => (page ? openIssueCounts().get(page) ?? 0 : 0),
  }
}
