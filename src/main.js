import { setupProduction } from "./production-workspace.js"
import { setupPersonalization } from "./controllers/personalization.js"
import { setupComicPage } from "./controllers/comic-page.js"
import { setupScanGeometry } from "./controllers/scan-geometry.js"
import { setupPageTone } from "./controllers/page-tone.js"
import { normalizeEffort } from "./reasoning-effort.js"
import { autoFitBox, clamp, drawPage, makeBox, resetMeasureContext, scanSourceImage, syncCanvasSize, textOverflows } from "./canvas.js"
import { filenameStem, groupDialogue, isImageFile, readDialogueFile, saveFile } from "./io.js"
import { readPsdPageAsync } from "./image-processing.js"
import { isPsdFile, psdHeader } from "./psd-import.js"
import { setupLibrary } from "./library.js"
import { assignDialogue, importedScriptSlots, localLetteringLimit, matchDialogue, openBubbleSlots, queuePlacements, reusableScriptBoxes, toCoordinates, toRectangle } from "./placement.js"
import { releaseRedraw } from "./redraw.js"
import { releaseRetouchLayers } from "./retouch.js"
import { cleanupFeatherLimit, projectPageLimit as pageLimit, projectSettingIds, projectStyle } from "./project.js"
import {
  exportProfilePresets,
  loadGlobalExportProfileId,
  rememberExportProfileId,
  resolveExportProfile,
} from "./export-presets.js"
import { detectLetteringBubbles } from "./bubble-processing.js"
import {
  loadGlobalPresets,
  MAX_GLOBAL_PRESETS,
  mergePresets,
  parsePresetsJson,
  PRESET_RESET_DEFAULTS,
  saveGlobalPresets,
  serializePresetsJson,
} from "./presets.js"
import { applyTheme, loadTheme } from "./theme.js"
import { activeToolProfile } from "./workspace-ui.js"
import { formatDate, formatTime, isMessage, msg } from "./i18n.js"
import { holdFocus } from "./focus.js"
import { compareMode, toggleCompare } from "./compare.js"
import {
  duplicatePage,
  moveSelectedPages,
  pageRangeIds,
  rangeAnchorId,
  selectAllPageIds,
  selectedPages,
  togglePageId,
} from "./page-selection.js"
import { outlineMarks, showsTransformHandles } from "./selection.js"
import {
  clampRect, geometryPixels, resizeHandleLabel, resizeHandles, rotationHandleLabel,
} from "./keyboard-geometry.js"
import { applyBoxText, boxLabel, boxTextError } from "./box-text.js"
import { BALLOON_TAIL_LIMIT, hasBalloonTail, isBalloonShape, resolveTail, tailHandleLabel, tailHandlePosition } from "./balloon.js"
import { createTranslationMemoryStore } from "./translation-memory.js"
import { createQaReviewStore } from "./qa-review.js"

import { checkUndoToken, copyEditor, EditHistory, HISTORY_HEAD, HISTORY_START } from "./history.js"
import { cleanupRectangle, paintCleanupMask } from "./cleanup.js"
import { translationLabel, translationSignature } from "./translation.js"
import { createResumePendingReader } from "./incremental-translation.js"
import {
  allFonts,
  auditPagesFonts,
  ensureBundledFonts,
  loadCustomFont,
  fontPersistence,
  onFontStateChange,
  registerFontName,
  restoreCustomFonts,
  waitForStartupFonts,
} from "./fonts.js"
import { alignBoxes, distributeBoxes, duplicateBox, reorderBox } from "./tools.js"
import { cleanRawPageImage, cleanRawPixels, cleanupStrengthPercent, despeckleRadius } from "./raw-cleanup.js"
import { createNotificationCenter } from "./notifications.js"
import { setupUpdates } from "./controllers/updates.js"

import { defaultLayers, layerLocked, pageLayers } from "./layers.js"
import { setupTasks } from "./controllers/tasks.js"
import { setupOnboarding } from "./controllers/onboarding.js"
import { tutorialEditEvent } from "./onboarding-progress.js"
import { setupProjects } from "./controllers/project.js"
import { setupTranslation } from "./controllers/translation.js"
import { setupOcr } from "./controllers/ocr.js"
import { setupExports } from "./controllers/export.js"
import { setupDialogs } from "./controllers/dialogs.js"
import { setupLayers } from "./controllers/layers.js"
import { setupGestures } from "./controllers/gestures.js"
import { setupShortcuts } from "./controllers/shortcuts.js"
import { setupChat } from "./controllers/chat.js"
import { setupModelBar } from "./controllers/model-bar.js"
import { setupAgentPreview } from "./controllers/agent-preview.js"
import { setupUsage } from "./controllers/usage.js"
import { setupReplay } from "./controllers/replay.js"
import { setupLocale } from "./controllers/locale.js"
import { setupWorkbench } from "./controllers/workbench.js"
import { announce } from "./live-region.js"
import { CREDENTIAL_SETTINGS_CODES, migrateLegacyCredentials } from "./credential-settings.js"
import { createUsageLedger } from "./token-accounting.js"
import { setupCommandPalette } from "./controllers/command-palette.js"
import { setupSettingsModels } from "./controllers/settings-models.js"
import { setupSettings } from "./controllers/settings.js"
import { setupLocalAgentSettings } from "./controllers/local-agent-settings.js"
import { buildNixioCommands, nixioCommandContext } from "./nixio-commands.js"
import { findNextUnresolvedPage } from "./chapter-navigator.js"
import { buildCleanlinessSpectrum } from "./cleanliness-overlay.js"
import { createContinuityBoard } from "./continuity-board.js"
import { nativeCapabilities } from "./native.js"
import { createPixelAnalysisCache } from "./pixel-cache.js"
import { createQueueMonitor } from "./queue-monitor.js"
import { evaluateChapterReadiness } from "./readiness.js"
import { buildRecipeTimeline } from "./recipe-replay.js"
import { createResourceBudgetManager } from "./resource-budget.js"
import { linkedSeries } from "./series.js"
import { buildSupportPayload, createDiagnosticLog } from "./support-bundle.js"
import { inspectPageSourceIntegrity } from "./project-health.js"
import { APP_VERSION } from "./updater.js"
import { proofImage } from "./visual-proof.js"

const history = new EditHistory()
const ownedUrls = new Map()
const pixelCache = createPixelAnalysisCache()
const diagnosticLog = createDiagnosticLog()
const queueMonitor = createQueueMonitor()
const continuityBoard = createContinuityBoard()
let cachedNativeCaps = null
let cleanlinessOverlayOn = false
let cleanlinessOverlayToken = 0
const recipeSteps = []
let productionWorkspace = null
// One translation memory per editing session: opening or creating a project replaces it, and the
// project manifest is where its pairs are saved.
const translationMemory = createTranslationMemoryStore()
// The QA triage decisions are per project for the same reason: a reopened file restores the board
// exactly as it was left, and a new project starts with an empty one.
const qaReview = createQaReviewStore()
const byId = (id) => document.getElementById(id)
const stage = byId("stage")
const overlays = byId("overlays")
const pageCanvas = byId("page-canvas")
const viewport = byId("viewport")
const form = byId("box-form")
const editorStatus = byId("status")
const exportButtons = [...document.querySelectorAll("[data-export]")]
const state = {
  pages: [], presets: loadGlobalPresets(), pageId: null, boxId: null, selectedBoxIds: new Set(),
  selectedPageIds: new Set(), pageAnchorId: null,
  queue: [], placing: false, fit: true, zoom: null, compareOriginal: false, splitCompare: false,
  compareRestore: "edit", splitPos: 50, cloneSource: null, layerId: null, stroke: null,
  exporting: false, importing: false, translating: false, importingScript: false,
  openingProject: false, processingNative: false, savingProject: false,
  styleGuide: null, defaultFont: "Arial", templateId: null,
}
const projectSettings = projectSettingIds.map(byId)
// The export profile select lists the shipped platform profiles, and a new project starts from the
// profile the user picked last (saved globally, then overridden by whatever a project stores).
const exportProfileField = byId("export-profile")
exportProfileField?.replaceChildren(...exportProfilePresets.map(({ id, name }) => new Option(name, id)))
if (exportProfileField) exportProfileField.value = loadGlobalExportProfileId()
const defaultProjectSettings = projectSettings.map(({ value }) => value)
const exportProfileIndex = exportProfileField ? projectSettings.indexOf(exportProfileField) : -1
// A settings edit is named by the visible label the user actually changed, so the timeline reads
// "Đổi cài đặt Hướng đọc" instead of a generic name.
const settingLabels = new Map(projectSettings.map((field) => [
  field.id,
  document.querySelector(`label[for="${field.id}"]`)?.firstChild?.textContent.trim() || field.id,
]))
let previewRedraw
let cleanRawController = null
let syncLayers = () => {}
let pagesListSignature = ""
let compareCanvasSource = null
const pageThumbnails = new WeakMap()

// Sidebar thumbnails render at 28x38 CSS px; downscaling large scans once into a WeakMap avoids
// pinning dozens of full-resolution manga bitmaps inside the sidebar DOM.
function pageThumbnailSrc(page) {
  const image = page?.image
  if (!image?.naturalWidth || !image.naturalHeight || image.naturalWidth <= 160) return page?.url ?? ""
  const cached = pageThumbnails.get(image)
  if (cached) return cached
  try {
    const targetW = 64
    const targetH = Math.max(1, Math.min(128, Math.round((image.naturalHeight / image.naturalWidth) * targetW)))
    const canvas = document.createElement("canvas")
    canvas.width = targetW
    canvas.height = targetH
    canvas.getContext("2d").drawImage(image, 0, 0, targetW, targetH)
    const dataUrl = canvas.toDataURL("image/png")
    pageThumbnails.set(image, dataUrl)
    return dataUrl
  } catch {
    return page?.url ?? ""
  }
}
// The export summary describes the selected profile; a project switch can change that selection
// without a change event, so onProjectSwitch runs the summary refresh once the export UI exists.
let syncExportProfileSummary = () => {}
let cancelPendingExports = () => {}

// #79: the interface locale is applied before any text is rendered. `t` is the only way a message
// reaches the screen, and a switch re-renders the status line and the theme label in place.
let refreshLocaleViews = () => {}
let onboarding
const i18n = setupLocale({
  byId,
  onChange: () => {
    workbench?.refreshLocale()
    refreshStatus()
    refreshLocaleViews()
  },
})
const t = (key, params) => i18n.t(key, params)

// The saved theme (dark, light or system) is applied before the first paint; the workbench owns
// the theme controls from then on.
applyTheme(loadTheme())
// The IDE shell (src/controllers/workbench.js) is created once every controller it drives exists;
// render paths call it through this optional reference until then.
let workbench = null
const effortSelect = byId("chat-effort")
const effortStorageKey = "khung-thoai-chat-effort"
try {
  effortSelect.value = normalizeEffort(localStorage.getItem(effortStorageKey))
} catch {
  // The preference remains usable for this session if storage is unavailable.
}
effortSelect.onchange = () => {
  try { localStorage.setItem(effortStorageKey, normalizeEffort(effortSelect.value)) } catch {}
}
let nativeReady = false
let nativeLanguages = []
let formEditSnapshot = null
let shortcuts = null
// Set once the translation controller exists: `render()` also runs before it is created, and the
// panel reads the store through this hook so the page on screen and its suggestions stay in step.
let syncTranslationMemory = () => {}

// One live form session is one action, so its deferred checkpoint keeps a name the timeline and
// the one-click undo can show instead of the generic fallback.
const FORM_EDIT_META = { label: "Sửa khung thoại", kind: "form" }
// A held arrow key is one action too: the debounced checkpoint carries the name of the whole nudge.
const NUDGE_META = { label: "Đẩy khung bằng phím", kind: "nudge" }
// The same rule for the other keyboard geometry gestures, so the timeline names the keys that made
// the change instead of calling every one of them a nudge.
const RESIZE_META = { label: "Co giãn khung bằng phím", kind: "gesture" }
const ROTATE_META = { label: "Xoay khung bằng phím", kind: "gesture" }
// Timeline chips: every kind a checkpoint records today gets a short label, so a row never shows a
// bare kind next to its own specific name.
const historyKindLabels = {
  form: "Khung", box: "Khung", gesture: "Bàn vẽ", nudge: "Phím", page: "Trang", "raw-cleanup": "Raw",
  preset: "Mẫu", template: "Mẫu", settings: "Cài đặt", translate: "Dịch", ocr: "OCR", ai: "AI",
  find: "Tìm", retouch: "Cọ", cleanup: "Nền", layout: "Canh", script: "Kịch bản", text: "Chữ", layer: "Lớp",
  qa: "QA",
}
const alignLabels = { left: "trái", centerX: "giữa ngang", right: "phải", top: "trên", centerY: "giữa dọc", bottom: "dưới" }
const distributeLabels = { horizontal: "ngang", vertical: "dọc" }

const selectedPage = () => state.pages.find((page) => page.id === state.pageId)
const selectedBox = () => selectedPage()?.boxes.find((box) => box.id === state.boxId)
// Every export and the slice dialog read the profile from the project setting, falling back to the
// global default when the field is missing.
function activeExportProfile() {
  try {
    return resolveExportProfile(byId("export-profile")?.value || loadGlobalExportProfileId())
  } catch {
    return resolveExportProfile()
  }
}
const selectedIndex = () => state.pages.findIndex((page) => page.id === state.pageId)

function editorSnapshot() {
  return copyEditor({
    pages: state.pages, queue: state.queue, presets: state.presets,
    pageId: state.pageId, boxId: state.boxId,
    // The group travels with the playhead, so undoing an action made inside a multi-selection
    // restores that selection instead of collapsing it to its primary box.
    selectedBoxIds: [...state.selectedBoxIds],
    styleGuide: state.styleGuide, fit: state.fit,
    defaultFont: state.defaultFont, templateId: state.templateId,
    // A triage decision is project data an action can change, so undoing "Áp gợi ý QA" has to put
    // the decision back with the text instead of leaving the finding marked fixed.
    qaReview: qaReview.snapshot(),
    settings: Object.fromEntries(projectSettings.map(({ id, value }) => [id, value])),
  })
}

function commitNudgeCheckpoint() {
  return shortcuts ? shortcuts.commitNudge() : false
}

// The open form edit and the pending nudge are both actions of their own, so every path that
// moves the playhead or starts a new action finalizes them first: a delayed nudge timer must never
// record a snapshot taken before a jump on top of the action that jump produced.
function commitLiveFormCheckpoint() {
  commitNudgeCheckpoint()
  if (!formEditSnapshot) return false
  const before = formEditSnapshot
  formEditSnapshot = null
  checkpoint(before, FORM_EDIT_META)
  return true
}

function releaseUnusedImages() {
  const snapshots = [state, ...history.snapshots()]
  const used = new Set()
  for (const { pages } of snapshots) {
    for (const { url, originalUrl } of pages) {
      if (url) used.add(url)
      if (originalUrl) used.add(originalUrl)
    }
  }
  for (const url of ownedUrls.keys()) {
    if (!used.has(url)) releasePageImage({ url })
  }
}

function checkpoint(snapshot, meta) {
  // A pending nudge owns the state before the newest action, so it is finalized before anything
  // else is recorded: its delayed timer then has nothing left to record.
  commitNudgeCheckpoint()
  if (!snapshot) {
    if (formEditSnapshot) {
      const pending = formEditSnapshot
      formEditSnapshot = null
      projects.changed()
      const token = history.record(pending, { ...FORM_EDIT_META, ...meta })
      syncProjectActions()
      return token
    }
    snapshot = editorSnapshot()
  }
  projects.changed()
  if (meta?.kind) {
    recipeSteps.push({
      kind: String(meta.kind),
      toolOrRecipeId: String(meta.kind),
      inputRevision: projects.revision,
      changedAssetsSummary: String(meta.label || state.pageId || "chapter"),
    })
    if (recipeSteps.length > 100) recipeSteps.shift()
  }
  const token = history.record(snapshot, meta)
  if (onboarding?.isActive() && ["gesture", "nudge", "resize"].includes(meta?.kind)) {
    const box = selectedBox()
    const before = snapshot.pages.find(({ id }) => id === state.pageId)?.boxes.find(({ id }) => id === box?.id)
    if (before && (before.x !== box.x || before.y !== box.y || before.w !== box.w || before.h !== box.h)) {
      onboarding.record("layout-changed")
    }
  }
  syncProjectActions()
  return token
}

function syncSelectionAfterRestore(selection = []) {
  const page = selectedPage()
  state.selectedBoxIds.clear()
  if (page && state.boxId && page.boxes.some((box) => box.id === state.boxId)) {
    state.selectedBoxIds.add(state.boxId)
    // Only members that still exist on the page come back: an undone delete restores its boxes,
    // while a selection recorded on another page leaves nothing to restore here.
    if (selection.includes(state.boxId)) {
      for (const box of page.boxes) {
        if (selection.includes(box.id)) state.selectedBoxIds.add(box.id)
      }
    }
  } else {
    state.boxId = null
  }
}

function restoreHistory(direction) {
  if (projectBusy() || gestures.hasGesture()) return
  commitLiveFormCheckpoint()
  const snapshot = history[direction](editorSnapshot())
  if (!snapshot) return
  applyHistorySnapshot(snapshot)
  status(direction === "undo" ? msg("status.undo") : msg("status.redo"))
}

// Undo, redo and a timeline jump all apply a snapshot through one path so selection, project
// settings and asset release stay identical no matter how the playhead moved.
function applyHistorySnapshot(snapshot) {
  const { settings, qaReview: review, selectedBoxIds, ...editor } = snapshot
  projects.changed()
  if (review) qaReview.replace(review)
  Object.assign(state, editor, { placing: false })
  updateFitLabel()
  syncSelectionAfterRestore(selectedBoxIds)
  projectSettings.forEach((field) => { field.value = settings[field.id] })
  render()
  releaseUnusedImages()
}

function pendingHistoryEdit() {
  return Boolean(formEditSnapshot || shortcuts?.hasPendingNudge())
}

// A notification's one-click undo must hit the exact action it describes. Once unrelated
// edits, timeline moves or an in-flight edit take over, it refuses instead of rewinding them.
function undoCleanupAction(token) {
  const check = checkUndoToken(history, token, {
    busy: projectBusy(),
    gesturing: gestures.hasGesture(),
    pending: pendingHistoryEdit(),
  })
  if (!check.ok) {
    status(check.message, true)
    notify({
      kind: "warning",
      title: t("notify.undoFailed.title"),
      message: check.message,
      key: "clean-raw-undo",
    })
    return false
  }
  restoreHistory("undo")
  return true
}

// A row names the state right after its action, while jump() addresses the boundary before an
// action, so the target always comes from the next chronological entry of the unfiltered list.
function historyJumpTarget(rows, row) {
  return rows[row.index + 1]?.id ?? HISTORY_HEAD
}

// A click names its row by the action id captured when the row was drawn, and the target is
// resolved again against the timeline as it stands now. Resolving it from an older list would let
// HISTORY_HEAD point past a checkpoint recorded since the render, restoring a state the user did
// not ask for. A row whose entry was cut by a branch or evicted by the cap resolves to null.
function historyTargetFor(actionId) {
  const rows = history.entries()
  const row = rows.find((item) => item.id === actionId)
  return row ? { id: historyJumpTarget(rows, row), label: row.label } : null
}

// Pending form and nudge edits are committed before the target is resolved, so the jump lands on
// the boundary of the action the user clicked, not on the state the pending edit created.
function jumpToHistoryRow(actionId) {
  if (!prepareHistoryJump()) return false
  const target = historyTargetFor(actionId)
  if (!target) {
    status(msg("status.history.missing"), true)
    syncHistoryPanel()
    return false
  }
  return jumpHistory(target.id, target.label)
}

// The state before the oldest action has no row of its own, so the panel offers it directly.
function jumpToHistoryStart() {
  if (!prepareHistoryJump()) return false
  return jumpHistory(HISTORY_START, "")
}

function historyTime(at) {
  const date = new Date(at)
  const time = formatTime(i18n.locale, date, { hour: "2-digit", minute: "2-digit", second: "2-digit" })
  if (date.toDateString() === new Date().toDateString()) return time
  return `${formatDate(i18n.locale, date, { day: "2-digit", month: "2-digit" })} ${time}`
}

function prepareHistoryJump() {
  if (projectBusy()) {
    status(msg("status.history.busy"), true)
    return false
  }
  if (gestures.hasGesture()) {
    status(msg("status.history.gesture"), true)
    return false
  }
  // A form edit or nudge that is still open becomes its own named action before the playhead
  // moves, so a jump never drops what the user just typed and never leaves a delayed timer
  // pointing at a state from before the jump.
  commitLiveFormCheckpoint()
  return true
}

function jumpHistory(id, label = "") {
  const result = history.jump(id, editorSnapshot())
  if (!result.ok) {
    status(
      result.reason === "current" ? msg("status.history.same") : msg("status.history.gone"),
      result.reason !== "current",
    )
    syncHistoryPanel()
    return false
  }
  applyHistorySnapshot(result.snapshot)
  status(
    id === HISTORY_HEAD
      ? msg("status.history.head")
      : label
        ? msg("status.history.after", { label })
        : msg("status.history.start"),
  )
  return true
}

// The panel lists every named action oldest first, marks where the playhead sits and keeps each
// row's jump target independent of the search text: filtering only hides rows, it never
// retargets one, because every target comes from the unfiltered timeline.
function syncHistoryPanel() {
  const list = byId("history-list")
  if (!list || byId("history-panel").hidden) return
  const focused = document.activeElement?.dataset?.historyId ?? ""
  const rows = history.entries()
  const shown = history.entries({ query: byId("history-search").value })
  const applied = rows.filter((row) => row.applied).length
  const current = rows[applied - 1]

  byId("history-current").textContent = !rows.length
    ? "Chưa có thao tác nào."
    : current
      ? `Hiện tại: sau "${current.label}"`
      : "Đang ở mốc lịch sử cũ nhất."
  byId("history-count").textContent = !rows.length
    ? ""
    : shown.length === rows.length
      ? `${rows.length} thao tác`
      : `${shown.length}/${rows.length} thao tác khớp`
  // The oldest boundary has no row of its own, so the direct control reports whether it is already
  // where the playhead sits.
  byId("history-start").disabled = !rows.length || applied === 0
  const empty = byId("history-empty")
  empty.hidden = shown.length > 0
  empty.textContent = rows.length
    ? `Không tìm thấy thao tác khớp "${byId("history-search").value.trim()}".`
    : "Chưa có thao tác nào để hoàn tác."

  list.replaceChildren(...shown.map((row) => {
    const delta = applied - (row.index + 1)
    const button = document.createElement("button")
    button.type = "button"
    button.className = "history-entry"
    button.dataset.historyId = row.id
    if (!row.applied) button.dataset.undone = "true"
    if (!delta) {
      button.setAttribute("aria-current", "true")
      button.disabled = true
    }
    button.setAttribute("aria-label", delta
      ? `${row.label} lúc ${historyTime(row.at)}: ${delta > 0 ? `hoàn tác ${delta} thao tác` : `làm lại ${-delta} thao tác`}`
      : `${row.label} lúc ${historyTime(row.at)}: trạng thái hiện tại`)
    button.onclick = () => jumpToHistoryRow(row.id)

    const label = document.createElement("span")
    label.className = "history-entry-label"
    label.textContent = row.label
    const meta = document.createElement("span")
    meta.className = "history-entry-meta"
    const time = document.createElement("time")
    time.dateTime = new Date(row.at).toISOString()
    time.textContent = historyTime(row.at)
    meta.append(time)
    if (historyKindLabels[row.kind]) {
      const kind = document.createElement("span")
      kind.className = "history-entry-kind"
      kind.textContent = historyKindLabels[row.kind]
      meta.append(kind)
    }
    const move = document.createElement("span")
    move.className = "history-entry-move"
    move.textContent = delta > 0 ? `hoàn tác ${delta}` : delta < 0 ? `làm lại ${-delta}` : "hiện tại"
    meta.append(move)
    button.append(label, meta)
    const li = document.createElement("li")
    li.append(button)
    return li
  }))

  if (!focused) return
  const restored = list.querySelector(`[data-history-id="${focused}"]:not(:disabled)`)
  ;(restored ?? byId("history-search")).focus()
}

// The timeline lives in the bottom panel's History tab; `focus: false` is used when the panel tab
// itself drives the change, so switching tabs does not move the caret into the search box.
function toggleHistoryPanel(open = byId("history-panel").hidden, { focus = true } = {}) {
  const panel = byId("history-panel")
  const button = byId("history-toggle")
  panel.hidden = !open
  button.setAttribute("aria-expanded", String(open))
  workbench?.onHistoryToggle(open)
  if (open) {
    syncHistoryPanel()
    if (focus) byId("history-search").focus()
  } else if (focus) {
    button.focus()
  }
}

// Enter jumps to the newest matching action that is not the current state: the search narrows
// which action is chosen, never what that action means. Pending edits are committed first, so the
// choice is made on the timeline the panel is about to show.
function jumpToNewestMatch() {
  if (!prepareHistoryJump()) return false
  const rows = history.entries()
  const applied = rows.filter((row) => row.applied).length
  const row = history.entries({ query: byId("history-search").value })
    .filter((item) => applied !== item.index + 1)
    .at(-1)
  if (!row) {
    syncHistoryPanel()
    return status(msg("status.history.noTarget"), true)
  }
  return jumpHistory(historyJumpTarget(rows, row), row.label)
}

byId("history-toggle").onclick = () => toggleHistoryPanel()
byId("history-close").onclick = () => toggleHistoryPanel(false)
byId("history-start").onclick = () => jumpToHistoryStart()
byId("history-search").addEventListener("input", syncHistoryPanel)

// Arrow keys walk the named timeline, Enter jumps, Escape closes the panel and hands focus back
// to the toolbar button that opened it. The panel owns its keys, including undo and redo: while
// the timeline holds focus the search box must not swallow Ctrl+Z as a text edit.
byId("history-panel").addEventListener("keydown", (event) => {
  if (event.key === "Escape") {
    event.preventDefault()
    return toggleHistoryPanel(false)
  }
  if ((event.ctrlKey || event.metaKey) && ["z", "y"].includes(event.key.toLowerCase())) {
    event.preventDefault()
    event.stopPropagation()
    return restoreHistory(event.key.toLowerCase() === "y" || event.shiftKey ? "redo" : "undo")
  }
  if (event.key === "Enter" && event.target === byId("history-search")) {
    event.preventDefault()
    return jumpToNewestMatch()
  }
  // The search box keeps its native caret keys: Home/End and the horizontal arrows belong to the
  // text field, so editing a query never turns into a focus jump inside the list.
  if (event.target === byId("history-search") && ["Home", "End", "ArrowLeft", "ArrowRight"].includes(event.key)) return
  const steps = { ArrowDown: 1, ArrowUp: -1 }
  if (!(event.key in steps) && event.key !== "Home" && event.key !== "End") return
  const buttons = [...byId("history-list").querySelectorAll(".history-entry:not(:disabled)")]
  if (!buttons.length) return
  event.preventDefault()
  const from = buttons.indexOf(event.target)
  const next = event.key === "Home" ? 0
    : event.key === "End" ? buttons.length - 1
      : from < 0 ? (steps[event.key] > 0 ? 0 : buttons.length - 1)
        : from + steps[event.key]
  buttons[clamp(next, 0, buttons.length - 1)].focus()
})

function renderFontOptions() {
  const select = byId("box-font")
  const current = select.value
  select.replaceChildren(...allFonts().map((name) => new Option(name, name)))
  if ([...select.options].some((option) => option.value === current)) select.value = current
}

let pendingReloadFamily = null

function countOverflowingBoxesForFont(family) {
  let count = 0
  for (const page of state.pages) {
    for (const box of page.boxes) {
      if (family && box.font !== family) continue
      try {
        if (textOverflows(page, box)) count++
      } catch {
        // Ignore canvas measurement errors.
      }
    }
  }
  return count
}

function reloadFontForFamily(family) {
  const input = byId("font-reload-file")
  if (!input || !family || projectBusy()) return
  pendingReloadFamily = family
  input.dataset.targetFamily = family
  input.click()
}

byId("font-file").onchange = async (event) => {
  const file = event.target.files[0]
  event.target.value = ""
  if (!file || projectBusy()) return
  try {
    const target = selectedBox()
    const generation = projects.generation
    const family = await loadCustomFont(file)
    resetMeasureContext()
    renderFontOptions()
    const box = selectedBox()
    if (box && target === box && projects.generation === generation && !projectBusy() && !textLayerLocked(selectedPage())) {
      commitLiveFormCheckpoint()
      checkpoint(undefined, { label: "Đổi phông chữ khung", kind: "form" })
      box.font = family
      byId("box-font").value = family
    }
    render()
    workbench?.refreshProblems?.()
    exportUi?.refreshOpenPreflight?.()
    if (fontPersistence(family) === "session") status(msg("prod.sessionFont", { family }), true)
    else status(msg("status.font.loaded", { family: family }))
  } catch (error) {
    workbench?.refreshProblems?.()
    exportUi?.refreshOpenPreflight?.()
    status(
      error?.code === "FONT_LOAD_FAILED" && error.family
        ? msg("status.font.loadFailed", { family: error.family })
        : error.message,
      true,
    )
  }
}

const fontReloadFile = byId("font-reload-file")
if (fontReloadFile) {
  fontReloadFile.onchange = async (event) => {
    const file = event.target.files?.[0]
    const family = pendingReloadFamily || fontReloadFile.dataset.targetFamily || ""
    event.target.value = ""
    pendingReloadFamily = null
    delete fontReloadFile.dataset.targetFamily
    if (!file || !family || projectBusy()) return
    try {
      const loadedFamily = await loadCustomFont(file, { family })
      resetMeasureContext()
      renderFontOptions()
      render()
      workbench?.refreshProblems?.()
      exportUi?.refreshOpenPreflight?.()
      const overflowCount = countOverflowingBoxesForFont(loadedFamily)
      if (fontPersistence(family) === "session") status(msg("prod.sessionFont", { family }), true)
      else if (overflowCount > 0) {
        status(msg("status.font.reloadedOverflow", { family: loadedFamily, count: overflowCount }), true)
        notifyOverflowIfAny(selectedPage(), loadedFamily)
      } else {
        status(msg("status.font.reloaded", { family: loadedFamily }))
      }
    } catch (error) {
      workbench?.refreshProblems?.()
      exportUi?.refreshOpenPreflight?.()
      status(
        error?.code === "FONT_LOAD_FAILED"
          ? msg("status.font.loadFailed", { family })
          : error.message,
        true,
      )
    }
  }
}

byId("undo").onclick = () => restoreHistory("undo")
byId("redo").onclick = () => restoreHistory("redo")

for (const field of projectSettings) {
  field.addEventListener("input", () => { projects.changed() })
  let before
  field.addEventListener("focus", () => { before = editorSnapshot() })
  field.addEventListener("change", () => {
    if (before && before.settings[field.id] !== field.value) {
      checkpoint(before, { label: `Đổi cài đặt ${settingLabels.get(field.id) ?? field.id}`, kind: "settings" })
    }
    before = editorSnapshot()
    if (field === exportProfileField && !state.practiceMode) rememberExportProfileId(field.value, defaultProjectSettings, exportProfileIndex)
    syncTranslationActions()
  })
}

let statusDescriptor = null

// A msg() descriptor renders in the active locale and is remembered, so a locale switch redraws
// the line the user is reading instead of leaving it in the previous language.
function status(message, error = false) {
  statusDescriptor = isMessage(message) ? message : null
  editorStatus.textContent = statusDescriptor ? t(statusDescriptor.key, statusDescriptor.params) : String(message ?? "")
  editorStatus.toggleAttribute("data-error", error)
}

function refreshStatus() {
  if (statusDescriptor) editorStatus.textContent = t(statusDescriptor.key, statusDescriptor.params)
}

function listButton(text, onClick, label = text) {
  const button = document.createElement("button")
  button.type = "button"
  button.textContent = text
  button.setAttribute("aria-label", label)
  button.onclick = onClick
  return button
}

let pendingFontWarning = false

function reportFontRestoreFailure() {
  // Font recovery belongs to lettering. Do not replace the status of a
  // library session that has not opened the editor yet.
  pendingFontWarning = location.hash === "#library"
  if (!pendingFontWarning) status(msg("prod.restoreFont"), true)
}

function setView() {
  const library = location.hash === "#library"
  byId("editor").hidden = library
  byId("library").hidden = !library
  if (!library && pendingFontWarning) reportFontRestoreFailure()
  document.querySelectorAll("nav a[data-view]").forEach((link) => {
    if ((link.dataset.view === "library") === library) link.setAttribute("aria-current", "page")
    else link.removeAttribute("aria-current")
  })
}
window.addEventListener("hashchange", setView)
if (typeof matchMedia === "function") {
  matchMedia("(max-width: 640px)").addEventListener("change", syncToolControls)
}
// Responsive CSS sizes the titlebar independently. The measured height keeps the shell grid
// and overlay offsets in sync after switching between one and two rows.
const appHeader = document.querySelector(".app-header")
if (appHeader && typeof ResizeObserver === "function") {
  const syncHeaderHeight = () => {
    document.documentElement.style.setProperty("--header-h", `${appHeader.offsetHeight}px`)
  }
  new ResizeObserver(syncHeaderHeight).observe(appHeader)
  syncHeaderHeight()
}
setView()

// Nixio #106: the page toolbar changes its index silently, so a page change is announced with the
// name the page list shows instead of only its position.
function pageAnnouncement() {
  const index = selectedIndex()
  return index < 0
    ? t("status.page.none")
    : t("status.page.position", { index: index + 1, total: state.pages.length, name: state.pages[index].name })
}

function selectPage(page, { preserveSelection = false } = {}) {
  commitLiveFormCheckpoint()
  const aborted = gestures.abortGesture()
  if (aborted) {
    const { settings, selectedBoxIds, ...editor } = aborted
    Object.assign(state, editor)
    syncSelectionAfterRestore(selectedBoxIds)
    updateFitLabel()
    page = state.pages.find((item) => item.id === page?.id)
  }
  state.pageId = page?.id ?? null
  state.pageAnchorId = state.pageId
  if (!preserveSelection) state.selectedPageIds.clear()
  state.boxId = null
  state.selectedBoxIds.clear()
  state.placing = false
  state.cloneSource = null
  render()
  announce(pageAnnouncement())
}

function changePage(delta) {
  const page = state.pages[selectedIndex() + delta]
  if (page) selectPage(page)
}

// Bulk page selection (#74): the set is additive UI state — the primary page keeps feeding the
// inspector while the set names what a bulk action touches. Nothing here is checkpointed; only the
// actions below record history.
function selectedPagesInOrder() {
  return selectedPages(state.pages, state.selectedPageIds)
}

function togglePageSelection(page) {
  state.selectedPageIds = togglePageId(state.selectedPageIds, page.id)
  state.pageAnchorId = page.id
  renderPages()
}

function shiftSelectPage(page) {
  commitLiveFormCheckpoint()
  const anchor = rangeAnchorId(state.pages, state.pageAnchorId, state.pageId)
  const ids = pageRangeIds(state.pages, anchor, page.id)
  state.selectedPageIds = new Set(ids)
  state.pageAnchorId = page.id
  // Shift-range moves the primary with the click so the inspector follows, without collapsing
  // the range the way a plain selectPage would.
  selectPage(page, { preserveSelection: true })
}

function pageNameClick(page, event) {
  if (event.ctrlKey || event.metaKey) return togglePageSelection(page)
  if (event.shiftKey) return shiftSelectPage(page)
  selectPage(page)
}

function selectAllPages() {
  state.selectedPageIds = selectAllPageIds(state.pages)
  renderPages()
  status(`Đã chọn cả ${state.pages.length} trang.`)
}

function clearPageSelection() {
  if (!state.selectedPageIds.size) return
  state.selectedPageIds.clear()
  renderPages()
  status("Đã bỏ chọn trang.")
}

// Space on a focused page name toggles that page's membership, the keyboard twin of Ctrl+click.
// The name button keeps Enter for plain navigation; Space is claimed before the native click.
byId("pages").addEventListener("keydown", (event) => {
  if (event.key !== " " || event.repeat) return
  const name = event.target.closest?.(".page-name")
  if (!name || !byId("pages").contains(name)) return
  const page = state.pages.find((item) => item.id === name.dataset.pageId)
  if (!page) return
  event.preventDefault()
  togglePageSelection(page)
})

function movePage(index, delta) {
  if (projectBusy()) return
  const target = index + delta
  if (target < 0 || target >= state.pages.length) return
  commitLiveFormCheckpoint()
  checkpoint(undefined, { label: `Đổi thứ tự trang ${state.pages[index].name}`, kind: "page" })
  const [page] = state.pages.splice(index, 1)
  state.pages.splice(target, 0, page)
  renderPages()
  const button = document.getElementById("move-" + page.id + "-" + delta)
  const fallback = document.getElementById("move-" + page.id + "-" + -delta)
  ;(button && !button.disabled ? button : fallback)?.focus()
}

function removePage(index) {
  if (projectBusy()) return
  commitLiveFormCheckpoint()
  checkpoint(undefined, { label: `Bỏ trang ${state.pages[index]?.name ?? ""}`, kind: "page" })
  const [page] = state.pages.splice(index, 1)
  if (!page) return
  if (page.id === state.pageId) selectPage(state.pages[Math.min(index, state.pages.length - 1)])
  else renderPages()
  // The removed row took its buttons with it: the caret stays in the page list, on the page that
  // took the removed one's place.
  if (document.activeElement === document.body) {
    const names = byId("pages").querySelectorAll(".page-name")
    const target = names[Math.min(index, names.length - 1)] ?? byId("open-comic-page")
    target?.focus?.()
  }
  status(msg("status.page.removed", { name: page.name }))
}

// Every bulk action refuses while a task runs: a half-applied batch would be worse than a clear
// refusal, and each action still goes through the same checkpoint path as its single-page twin so
// undo, redo and the dirty marker stay correct.
function refuseWhileBusy() {
  if (!projectBusy()) return false
  status("Hãy chờ tác vụ hiện tại hoàn tất rồi thao tác trên nhiều trang.", true)
  return true
}

function removeSelectedPages() {
  if (refuseWhileBusy()) return
  const pages = selectedPagesInOrder()
  if (!pages.length) return status("Hãy chọn trang cần xóa.", true)
  const first = state.pages.indexOf(pages[0])
  commitLiveFormCheckpoint()
  checkpoint(undefined, { label: `Bỏ ${pages.length} trang`, kind: "page" })
  const ids = new Set(pages.map((page) => page.id))
  state.pages = state.pages.filter((page) => !ids.has(page.id))
  state.selectedPageIds.clear()
  if (ids.has(state.pageId)) selectPage(state.pages[Math.min(first, state.pages.length - 1)])
  else renderPages()
  status(`Đã bỏ ${pages.length} trang.`)
}

function duplicateSelectedPages() {
  if (refuseWhileBusy()) return
  const pages = selectedPagesInOrder()
  if (!pages.length) return status("Hãy chọn trang cần nhân bản.", true)
  if (state.pages.length + pages.length > pageLimit) {
    return status(`Nhân bản sẽ vượt giới hạn ${pageLimit} trang.`, true)
  }
  commitLiveFormCheckpoint()
  checkpoint(undefined, { label: `Nhân bản ${pages.length} trang`, kind: "page" })
  const copies = new Map(pages.map((page) => [page.id, duplicatePage(page)]))
  state.pages = state.pages.flatMap((page) => {
    const copy = copies.get(page.id)
    return copy ? [page, copy] : [page]
  })
  state.selectedPageIds = new Set(copies.values().map((page) => page.id))
  renderPages()
  status(`Đã nhân bản ${pages.length} trang.`)
}

function moveSelectedPagesBy(delta) {
  if (refuseWhileBusy()) return
  if (!state.selectedPageIds.size) return status("Hãy chọn trang cần di chuyển.", true)
  const next = moveSelectedPages(state.pages, state.selectedPageIds, delta)
  if (!next) {
    return status(delta < 0 ? "Các trang đã chọn đang ở đầu danh sách." : "Các trang đã chọn đang ở cuối danh sách.")
  }
  commitLiveFormCheckpoint()
  checkpoint(undefined, {
    label: `Dời ${state.selectedPageIds.size} trang ${delta < 0 ? "lên" : "xuống"}`,
    kind: "page",
  })
  state.pages = next
  renderPages()
}

function projectBusy() {
  return state.openingProject || state.importing || state.importingScript || state.translating || state.exporting || state.processingNative || state.savingProject
}

function syncProjectActions() {
  byId("undo").disabled = projectBusy() || !history.past.length
  byId("redo").disabled = projectBusy() || !history.future.length
  byId("open-project").disabled = projectBusy()
  byId("save-project").disabled = projectBusy()
  for (const id of ["practice-save-copy", "practice-reset", "practice-exit"]) {
    byId(id).disabled = projectBusy()
  }
  byId("new-project").disabled = projectBusy()
  byId("open-comic-page").disabled = projectBusy() || state.pages.length >= pageLimit
  byId("empty-create-comic").disabled = byId("open-comic-page").disabled
  byId("open-templates").disabled = projectBusy()
  byId("open-find").disabled = projectBusy()
  byId("open-style-guide").disabled = projectBusy()
  byId("recent-projects-button").disabled = projectBusy()
  byId("images").disabled = projectBusy()
  byId("script-file").disabled = projectBusy()
  byId("open-script-file").disabled = byId("script-file").disabled
  syncHistoryPanel()
  syncLayers()
}

let chat
let modelBar = null
// The settings screen's model catalogue (src/controllers/settings-models.js); the composer reads it
// through `readModelChoices` once both controllers exist.
let settingsModels = null
// The settings view shell (src/controllers/settings.js): tabs, filter, About version.
let settingsView = null
let localAgentSettings = null
// The resume button re-reads on every render, and a full walk costs a citation check per stamped
// box, so both render paths share one memo. The revision token names the project generation
// alongside the revision because a project switch resets the revision to zero.
const readResumePending = createResumePendingReader()
const resumeRevisionToken = () => `${projects.generation}:${projects.revision}`
function syncTranslationActions() {
  const settings = translation.settings()
  // One glossary stringify per sync instead of one per page label.
  const signature = translationSignature(settings)
  byId("resume-translation").disabled = projectBusy() || !readResumePending(state.pages, settings, resumeRevisionToken())
  byId("pages").querySelectorAll(".page-job").forEach((element, index) => {
    const page = state.pages[index]
    element.dataset.state = page.translationJob?.state ?? "pending"
    element.textContent = translationLabel(page, settings, signature)
  })
  syncTranslationMemory()
  chat?.refreshModelBadge()
  modelBar?.refresh()
}

function syncToolControls() {
  const toolRail = byId("tool-rail")
  if (toolRail && typeof matchMedia === "function") {
    toolRail.setAttribute("aria-orientation", matchMedia("(max-width: 640px)").matches ? "horizontal" : "vertical")
  }
  const select = byId("cleanup-tool")
  const tool = select.value
  const page = selectedPage()
  const hasRetouch = Boolean(page?.retouchStrokes?.length)
  const profile = activeToolProfile(tool)
  const isBrushTool = profile.showBrush
  const activeLabel = byId("active-tool-label")
  const toolText = select.selectedOptions?.[0]?.textContent || tool
  if (activeLabel) activeLabel.textContent = toolText
  const statusTool = byId("status-meta-tool")
  if (statusTool) statusTool.textContent = toolText
  document.querySelectorAll("#tool-rail .rail-btn").forEach((btn) => {
    btn.setAttribute("aria-pressed", String(btn.dataset.tool === tool))
  })
  if (byId("brush-size-field")) byId("brush-size-field").hidden = !isBrushTool
  byId("paint-color-field").hidden = tool !== "paint"
  byId("paint-opacity-field").hidden = !["paint", "clone", "inpaint", "retouch-erase"].includes(tool)
  if (byId("clone-seamless-field")) byId("clone-seamless-field").hidden = tool !== "clone"
  const eyedropperHidden = tool !== "eyedropper" || !byId("eyedropper-readout").textContent
  byId("eyedropper-readout").hidden = eyedropperHidden
  byId("wand-tolerance-field").hidden = tool !== "wand"
  byId("wand-contiguous-field").hidden = tool !== "wand"
  const hasVisibleBrushControls = isBrushTool || tool === "paint" || tool === "wand" || !eyedropperHidden
  if (byId("cleanup-sep-brush")) byId("cleanup-sep-brush").hidden = !hasVisibleBrushControls
  byId("clean-raw").disabled = projectBusy() || !page
  byId("open-page-tone").disabled = byId("clean-raw").disabled
  byId("open-scan-geometry").disabled = byId("clean-raw").disabled
  byId("edit-comic-panels").disabled = projectBusy() || !page?.comicLayout
  const cleanAllBtn = byId("clean-raw-all")
  if (cleanAllBtn) {
    // Write the label span, not the button: the icon stays and the label can collapse to icon-only.
    const label = cleanAllBtn.querySelector?.(".tb-label") ?? cleanAllBtn
    const labelKey = cleanRawController ? "ide.toolbar.stopClean" : "ide.toolbar.cleanChapter"
    label.setAttribute("data-i18n", labelKey)
    label.textContent = t(labelKey)
    cleanAllBtn.disabled = cleanRawController ? false : (projectBusy() || !state.pages.length)
  }
  const detectBtn = byId("detect-bubbles")
  if (detectBtn) detectBtn.disabled = projectBusy() || !page
  byId("undo-retouch").hidden = !hasRetouch
  byId("clear-retouch").hidden = !hasRetouch
  byId("undo-retouch").disabled = projectBusy() || !hasRetouch
  byId("clear-retouch").disabled = projectBusy() || !hasRetouch
}

function renderPages() {
  const restoreFocus = holdFocus(byId("pages"))
  projects.refreshDirty()
  // Undo, project switches and page removal can leave ids behind; the set only ever names pages
  // that exist right now.
  for (const id of state.selectedPageIds) {
    if (!state.pages.some((page) => page.id === id)) state.selectedPageIds.delete(id)
  }
  const current = selectedIndex()
  const count = state.pages.length
  const settings = translation.settings()
  // One glossary stringify per render instead of one per page per label/status read.
  const signature = translationSignature(settings)
  if (!state.importing && !state.openingProject && !state.processingNative) releaseUnusedImages()
  byId("page-count").textContent = count + " / " + pageLimit
  byId("page-indicator").textContent = current === -1 ? "Chưa có trang" : `Trang ${current + 1} / ${count}`
  byId("prev-page").disabled = current <= 0
  byId("next-page").disabled = current < 0 || current >= count - 1
  byId("apply-script").disabled = current < 0 || projectBusy()
  byId("export-script").disabled = !count || projectBusy()
  byId("translate-boxes").disabled = current < 0 || !(selectedPage()?.boxes.length) || projectBusy()
  byId("translate").disabled = current < 0 || projectBusy()
  byId("align-script").disabled = current < 0 || projectBusy()
  byId("translate-all").disabled = !count || projectBusy()
  byId("fit-page").disabled = current < 0
  byId("zoom-in").disabled = current < 0
  byId("fit-width").disabled = current < 0
  byId("zoom-out").disabled = current < 0
  byId("compare-original").disabled = current < 0
  if (byId("split-compare")) byId("split-compare").disabled = current < 0
  byId("add-box").disabled = current < 0 || projectBusy()
  byId("autofit-page").disabled = current < 0 || !(selectedPage()?.boxes.length) || projectBusy()
  byId("export-all").disabled = !count || projectBusy()
  exportButtons.forEach((button) => { button.disabled = current < 0 || projectBusy() })
  syncProjectActions()
  syncToolControls()
  byId("box-form").inert = projectBusy()
  projectSettings.forEach((field) => { field.disabled = state.translating || state.openingProject })
  byId("resume-translation").disabled = projectBusy() || !readResumePending(state.pages, settings, resumeRevisionToken())
  byId("stop-translation").disabled = !state.translating
  renderPresets()
  byId("check-export").disabled = projectBusy()
  byId("preview-ocr").disabled = projectBusy() || current < 0 || !nativeReady
  byId("run-local-ocr").disabled = projectBusy() || current < 0 || !nativeLanguages.length
  byId("cleanup-expand").disabled = projectBusy()
  byId("cleanup-feather").disabled = projectBusy()
  if (byId("cleanup-mode")) byId("cleanup-mode").disabled = projectBusy()
  if (byId("open-webtoon")) byId("open-webtoon").disabled = projectBusy() || !count
  const sidebarEl = document.querySelector(".sidebar")
  if (sidebarEl) sidebarEl.dataset.hasPages = String(count > 0)
  const busy = projectBusy()
  const nextPagesSig = JSON.stringify([
    current,
    busy,
    state.pages.map((page) => [
      page.id,
      page.name,
      page.url ?? "",
      state.selectedPageIds.has(page.id),
      page.translationJob?.state ?? "pending",
      translationLabel(page, settings, signature),
      workbench?.pageStatus(page, signature).status ?? "",
    ]),
    i18n.locale,
  ])
  if (nextPagesSig !== pagesListSignature) {
    pagesListSignature = nextPagesSig
    byId("pages").replaceChildren(...state.pages.map((page, index) => {
      const li = document.createElement("li")
      li.dataset.pageName = page.name
      if (state.selectedPageIds.has(page.id)) li.classList.add("page-selected")
      if (current === index) li.dataset.current = "true"
      const check = document.createElement("input")
      check.type = "checkbox"
      check.className = "page-check"
      check.checked = state.selectedPageIds.has(page.id)
      check.setAttribute("aria-label", `Chọn ${page.name} để thao tác hàng loạt`)
      check.dataset.focusKey = "page-check:" + page.id
      check.onchange = () => togglePageSelection(page)
      const thumb = document.createElement("img")
      thumb.className = "page-thumb"
      thumb.alt = ""
      thumb.loading = "lazy"
      thumb.decoding = "async"
      const thumbSrc = pageThumbnailSrc(page)
      if (thumbSrc) thumb.src = thumbSrc
      const button = listButton(`${index + 1}. ${page.name}`, (event) => pageNameClick(page, event))
      button.className = "page-name"
      button.dataset.focusKey = "page:" + page.id
      button.dataset.pageId = page.id
      if (current === index) button.setAttribute("aria-current", "true")
      const up = listButton("↑", () => movePage(index, -1), "Đưa lên " + page.name)
      up.disabled = index === 0 || busy
      up.id = "move-" + page.id + "--1"
      up.dataset.focusKey = "page-up:" + page.id
      const down = listButton("↓", () => movePage(index, 1), "Đưa xuống " + page.name)
      down.disabled = index === count - 1 || busy
      down.id = "move-" + page.id + "-1"
      down.dataset.focusKey = "page-down:" + page.id
      const remove = listButton("×", () => removePage(index), "Bỏ " + page.name)
      remove.disabled = busy
      remove.dataset.focusKey = "page-remove:" + page.id
      const job = document.createElement("span")
      job.className = "page-job"
      job.dataset.state = page.translationJob?.state ?? "pending"
      job.textContent = translationLabel(page, settings, signature)
      // The production state is a dot with a spoken label and a tooltip, never colour alone.
      const pageState = workbench?.pageStatus(page, signature)
      const dot = document.createElement("span")
      dot.className = "page-status"
      dot.dataset.status = pageState?.status ?? "empty"
      dot.setAttribute("role", "img")
      dot.setAttribute("aria-label", pageState?.label ?? "")
      dot.title = pageState?.label ?? ""
      li.append(check, thumb, button, dot, up, down, remove, job)
      return li
    }))
    restoreFocus()
  }
  workbench?.applyPageFilter()
  syncPageBulkBar()
}

// The bulk bar stays reachable even with nothing selected so select-all/clear are always one Tab
// away; the five actions only arm once the set names at least one page and no task is running.
function syncPageBulkBar() {
  const bar = byId("page-bulk-bar")
  if (!bar) return
  const selected = state.selectedPageIds.size
  const busy = projectBusy()
  bar.hidden = !state.pages.length
  bar.dataset.hasSelection = String(selected > 0)
  byId("page-bulk-count").textContent = selected
    ? `Đã chọn ${selected} trang`
    : "Chọn trang để thao tác hàng loạt."
  const armed = selected > 0 && !busy
  for (const id of ["bulk-translate", "bulk-duplicate", "bulk-export", "bulk-delete"]) {
    byId(id).disabled = !armed
  }
  byId("bulk-move-up").disabled = !armed || !moveSelectedPages(state.pages, state.selectedPageIds, -1)
  byId("bulk-move-down").disabled = !armed || !moveSelectedPages(state.pages, state.selectedPageIds, 1)
  byId("bulk-select-all").disabled = selected === state.pages.length
  byId("bulk-clear").disabled = !selected
}

function rectStyle(element, rect) {
  for (const [name, value] of Object.entries({ left: rect.x, top: rect.y, width: rect.w, height: rect.h })) {
    element.style[name] = value * 100 + "%"
  }
  element.style.transform = rect.rotation ? `rotate(${rect.rotation}deg)` : ""
}

function paintPreview(page) {
  // Compare mode hides every layer; otherwise the layer stack decides what shows and in what order.
  const showLayers = !state.compareOriginal
  const pending = drawPage(pageCanvas, page, { showCleanup: showLayers, showText: showLayers })
  if (!pending) {
    previewRedraw = null
    return
  }
  if (previewRedraw === pending) return
  previewRedraw = pending
  const complete = () => {
    if (previewRedraw !== pending) return
    previewRedraw = null
    if (selectedPage() === page) paintPreview(page)
  }
  pending.then(complete, complete)
}

function syncSplitCompare(page) {
  const active = Boolean(page && state.splitCompare && !state.compareOriginal)
  const compareCanvas = byId("compare-canvas")
  const handle = byId("split-handle")
  const splitBtn = byId("split-compare")
  if (splitBtn) splitBtn.setAttribute("aria-pressed", String(active))
  stage.classList.toggle("split-comparing", active)
  stage.style.setProperty("--split-pos", `${state.splitPos}%`)
  if (!compareCanvas || !handle) return
  compareCanvas.hidden = !active
  handle.hidden = !active
  handle.setAttribute("aria-valuenow", String(Math.round(state.splitPos)))
  handle.setAttribute("aria-valuetext", `Rèm ở ${Math.round(state.splitPos)}%`)
  if (active && page?.image) {
    // The left pane is the original scan: a raw-cleaned page keeps it in `originalImage`, while the
    // working `image` is the cleaned copy and would make the comparison show the same scan twice.
    const source = scanSourceImage(page, { showCleanup: false })
    const w = source.naturalWidth
    const h = source.naturalHeight
    if (compareCanvasSource !== source || compareCanvas.width !== w || compareCanvas.height !== h) {
      compareCanvas.width = w
      compareCanvas.height = h
      compareCanvas.getContext("2d").drawImage(source, 0, 0)
      compareCanvasSource = source
    }
  } else if (compareCanvasSource || compareCanvas.width > 1 || compareCanvas.height > 1) {
    compareCanvasSource = null
    compareCanvas.width = 1
    compareCanvas.height = 1
  }
}

// Fit shows the whole page inside the canvas area and never upscales; a tall webtoon strip fits
// its width instead, since fitting its height would shrink the text past reading size. Before the
// first layout (or while the canvas is hidden) the former 720px cap is the fallback.
const FIT_MARGIN = 24
const STRIP_ASPECT = 2.5

function fitStageWidth(page, { widthOnly = false } = {}) {
  const natural = page.image.naturalWidth
  const box = viewport.getBoundingClientRect()
  const width = box.width - FIT_MARGIN * 2
  const height = box.height - FIT_MARGIN * 2
  if (!(width > 80 && height > 80)) return Math.min(natural, 720)
  const strip = page.image.naturalHeight / natural > STRIP_ASPECT
  const scale = widthOnly || strip ? width / natural : Math.min(width / natural, height / page.image.naturalHeight)
  return Math.max(120, Math.floor(natural * Math.min(scale, widthOnly ? Infinity : 1)))
}

function applyStageWidth(page) {
  const fitted = state.fit && !state.zoom
  const stageWidth = state.zoom
    ? Math.max(120, Math.round(page.image.naturalWidth * state.zoom))
    : fitted ? fitStageWidth(page) : page.image.naturalWidth
  stage.style.width = stageWidth + "px"
  stage.style.maxWidth = fitted ? "100%" : "none"
  stage.style.flexShrink = fitted ? "1" : "0"
}

// Splitter drags and window resizes change the canvas size; a fitted page follows with a width
// update only (overlays are positioned in percent), once per frame.
if (typeof ResizeObserver === "function") {
  let fitFrame = 0
  new ResizeObserver(() => {
    if (fitFrame || !state.fit || state.zoom) return
    fitFrame = requestAnimationFrame(() => {
      fitFrame = 0
      const page = selectedPage()
      if (!page || !state.fit || state.zoom) return
      applyStageWidth(page)
      gestures.updateZoomDisplay()
    })
  }).observe(viewport)
}

function renderCanvas() {
  const restoreFocus = holdFocus(overlays)
  gestures.cancelPendingPaint()
  const page = selectedPage()
  const tool = byId("cleanup-tool").value
  stage.hidden = !page
  byId("canvas-empty").hidden = Boolean(page)
  byId("add-box").setAttribute("aria-pressed", String(state.placing))
  byId("compare-original").setAttribute("aria-pressed", String(state.compareOriginal))
  stage.classList.toggle("placing", state.placing)
  stage.classList.toggle("panning", tool === "pan" || gestures.getSpaceHeld())
  stage.classList.toggle("eyedropper", tool === "eyedropper")
  stage.classList.toggle("bubble", tool === "bubble")
  stage.classList.toggle("cleaning", tool !== "text" && tool !== "pan" && tool !== "eyedropper" && tool !== "bubble")
  if (!page) {
    previewRedraw = null
    releaseRetouchLayers()
    overlays.replaceChildren()
    pageCanvas.width = 1
    pageCanvas.height = 1
    syncSplitCompare(null)
    gestures.updateZoomDisplay()
    return
  }
  applyStageWidth(page)
  // The zoom readout reports the measured scale, so it has to run after the stage is resized.
  gestures.updateZoomDisplay()
  paintPreview(page)

  overlays.replaceChildren(...page.boxes.map((box) => {
    const outline = document.createElement("div")
    outline.className = "outline"
    outline.setAttribute("role", "button")
    outline.setAttribute("tabindex", "0")
    outline.setAttribute("aria-label", boxLabel(box))
    outline.dataset.box = box.id
    outline.dataset.focusKey = "box:" + box.id
    // The primary keeps its own marker inside a multi-selection, so the group highlight never hides
    // which box the inspector edits.
    const marks = outlineMarks({ id: box.id, boxId: state.boxId, selectedIds: state.selectedBoxIds })
    if (marks.primary) outline.setAttribute("aria-current", "true")
    if (marks.multi) outline.classList.add("multi-selected")
    outline.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault()
        selectBox(box)
      }
    })
    rectStyle(outline, box)
    if (showsTransformHandles({ marks, tool, placing: state.placing, compareOriginal: state.compareOriginal })) {
      // The handles are the keyboard's resize controls: each is a focusable button named after the
      // edge it moves, and its stable focus key keeps focus on the same handle across a rebuild.
      for (const handle of resizeHandles) {
        const dot = document.createElement("span")
        dot.className = "resize-handle"
        dot.dataset.handle = handle
        dot.dataset.focusKey = `handle:${box.id}:${handle}`
        dot.setAttribute("role", "button")
        dot.setAttribute("tabindex", "0")
        dot.setAttribute("aria-label", resizeHandleLabel(handle))
        dot.title = `${resizeHandleLabel(handle)} — mũi tên để co giãn 1 px (Shift: 10 px)`
        outline.append(dot)
      }
      const rot = document.createElement("span")
      rot.className = "rotate-handle"
      rot.dataset.focusKey = `rotate:${box.id}`
      rot.setAttribute("role", "button")
      rot.setAttribute("tabindex", "0")
      rot.setAttribute("aria-label", rotationHandleLabel())
      rot.title = "Kéo để xoay (giữ Shift theo nấc 15°); mũi tên trái/phải khi đang chọn: xoay 15°"
      outline.append(rot)
      // The tail handle pins the balloon tail tip: it sits outside the outline for a long tail and
      // is a focusable button so the arrow keys move the tip without a mouse.
      if (hasBalloonTail(box.fillShape) && box.fill) {
        const tailDot = document.createElement("span")
        tailDot.className = "tail-handle"
        tailDot.dataset.focusKey = `tail:${box.id}`
        tailDot.setAttribute("role", "button")
        tailDot.setAttribute("tabindex", "0")
        tailDot.setAttribute("aria-label", tailHandleLabel())
        const position = tailHandlePosition(box)
        tailDot.style.left = position.left + "%"
        tailDot.style.top = position.top + "%"
        tailDot.title = "Kéo để đổi hướng đuôi bóng; mũi tên để dịch chuyển 1 px (Shift: 10 px)"
        outline.append(tailDot)
      }
    }
    return outline
  }))
  renderCleanupOverlay()
  renderCleanlinessOverlay()
  gestures.renderCloneMarker()
  restoreFocus()
  syncSplitCompare(page)
}

function freezeCleanup(box) {
  if (box.cleanupRect) return
  const { x, y, w, h } = cleanupRectangle(box)
  box.cleanupRect = { x, y, w, h }
}

function renderCleanupOverlay() {
  const canvas = byId("cleanup-overlay")
  const box = selectedBox()
  const tool = byId("cleanup-tool").value
  if (!box || !["region", "erase", "restore", "wand"].includes(tool)) {
    if (canvas.width > 1 || canvas.height > 1) {
      canvas.width = 1
      canvas.height = 1
    }
    overlays.querySelector(".cleanup-region")?.remove()
    return
  }
  syncCanvasSize(canvas, pageCanvas.width, pageCanvas.height)
  // The old unconditional width/height assignment doubled as the frame clear; with the guarded
  // resize above the clear must be explicit so strokes never accumulate across pointermoves.
  canvas.getContext("2d").clearRect(0, 0, canvas.width, canvas.height)
  const rect = cleanupRectangle(box)
  const left = Math.floor(rect.x * canvas.width)
  const top = Math.floor(rect.y * canvas.height)
  const mask = document.createElement("canvas")
  mask.width = Math.max(1, Math.ceil((rect.x + rect.w) * canvas.width) - left)
  mask.height = Math.max(1, Math.ceil((rect.y + rect.h) * canvas.height) - top)
  paintCleanupMask(mask, box, selectedPage().image, left, top)
  const context = mask.getContext("2d")
  context.globalCompositeOperation = "source-in"
  context.fillStyle = "#ed9f24"
  context.fillRect(0, 0, mask.width, mask.height)
  canvas.getContext("2d").drawImage(mask, left, top)
  const outline = document.createElement("div")
  outline.className = "outline cleanup-region"
  rectStyle(outline, rect)
  overlays.querySelector(".cleanup-region")?.remove()
  overlays.append(outline)
}

function renderPresets() {
  const select = byId("style-preset")
  const value = select.value
  select.replaceChildren(...state.presets.map((preset, index) => new Option(preset.name, index)))
  if (state.presets[Number(value)]) select.value = value
  byId("save-preset").disabled = !selectedBox() || projectBusy()
  byId("apply-preset").disabled = !state.presets.length || !state.pages.length || projectBusy()
  byId("delete-preset").disabled = !state.presets.length || projectBusy()
  if (byId("export-presets")) byId("export-presets").disabled = !state.presets.length
  if (byId("import-presets")) byId("import-presets").disabled = projectBusy()
}

byId("save-preset").onclick = () => {
  const box = selectedBox()
  const name = byId("preset-name").value.trim()
  if (!box || projectBusy()) return
  if (!name) return status(msg("status.preset.needName"), true)
  commitLiveFormCheckpoint()
  checkpoint(undefined, { label: `Lưu mẫu dàn chữ "${name}"`, kind: "preset" })
  const preset = { name, style: projectStyle(box) }
  const index = state.presets.findIndex((item) => item.name.toLowerCase() === name.toLowerCase())
  if (index < 0) state.presets.push(preset)
  else state.presets[index] = preset
  if (!state.practiceMode) state.presets = saveGlobalPresets(state.presets)
  renderPresets()
  const savedIndex = state.presets.findIndex((item) => item.name.toLowerCase() === name.toLowerCase())
  byId("style-preset").value = String(savedIndex >= 0 ? savedIndex : 0)
  status(savedIndex >= 0
    ? msg("status.preset.saved", { name })
    : msg("status.preset.full", { max: MAX_GLOBAL_PRESETS }))
}

byId("apply-preset").onclick = () => {
  const preset = state.presets[Number(byId("style-preset").value)]
  if (!preset || projectBusy()) return
  commitLiveFormCheckpoint()
  const scope = byId("preset-scope").value
  const page = selectedPage()
  const boxes = scope === "chapter"
    ? state.pages.flatMap((p) => p.boxes)
    : scope === "page"
      ? (page?.boxes ?? [])
      : state.selectedBoxIds.size > 1 && page
        ? page.boxes.filter((b) => state.selectedBoxIds.has(b.id))
        : [selectedBox()].filter(Boolean)
  if (!boxes.length) return status(msg("status.preset.needBox"), true)
  checkpoint(undefined, { label: `Áp dụng mẫu "${preset.name}" cho ${boxes.length} khung`, kind: "preset" })
  boxes.forEach((box) => Object.assign(box, PRESET_RESET_DEFAULTS, preset.style))
  render()
  status(msg("status.preset.applied", { count: boxes.length }))
}

byId("delete-preset").onclick = () => {
  if (projectBusy() || !state.presets.length) return
  const raw = byId("style-preset").value
  const index = raw === "" ? -1 : Number(raw)
  if (!Number.isInteger(index) || index < 0 || index >= state.presets.length) return
  commitLiveFormCheckpoint()
  checkpoint(undefined, { label: `Xóa mẫu dàn chữ "${state.presets[index]?.name ?? ""}"`, kind: "preset" })
  state.presets.splice(index, 1)
  if (!state.practiceMode) saveGlobalPresets(state.presets)
  renderPresets()
}

byId("export-presets")?.addEventListener("click", () => {
  if (!state.presets.length) return status(msg("status.preset.none"), true)
  const json = serializePresetsJson(state.presets)
  saveFile(new Blob([json], { type: "application/json;charset=utf-8" }), "nixio-presets.json")
  status(msg("status.preset.exported", { count: state.presets.length }))
})

byId("import-presets")?.addEventListener("click", () => {
  if (!projectBusy()) byId("presets-file")?.click()
})

byId("presets-file")?.addEventListener("change", async (event) => {
  const file = event.target.files[0]
  event.target.value = ""
  if (!file || projectBusy()) return
  try {
    const imported = parsePresetsJson(await file.text())
    commitLiveFormCheckpoint()
    checkpoint(undefined, { label: `Nhập ${imported.length} mẫu dàn chữ`, kind: "preset" })
    state.presets = mergePresets(state.presets, imported)
    if (!state.practiceMode) saveGlobalPresets(state.presets)
    for (const preset of imported) registerFontName(preset.style.font)
    renderFontOptions()
    renderPresets()
    status(msg("status.preset.imported", { imported: imported.length, total: state.presets.length }))
  } catch (error) {
    status(msg("status.preset.importFailed", { error: error.message }), true)
  }
})

byId("reset-cleanup").onclick = () => {
  const box = selectedBox()
  if (!box || projectBusy()) return
  commitLiveFormCheckpoint()
  checkpoint(undefined, { label: "Xóa vùng xoá nền của khung", kind: "cleanup" })
  delete box.cleanupRect
  delete box.cleanupStrokes
  delete box.cleanupExpand
  delete box.cleanupFeather
  delete box.cleanupMode
  freezeCleanup(box)
  render()
}

byId("cleanup-mode")?.addEventListener("change", () => {
  const box = selectedBox()
  if (!box || projectBusy()) return
  commitLiveFormCheckpoint()
  checkpoint(undefined, { label: "Đổi chế độ xoá chữ nền", kind: "cleanup" })
  const mode = byId("cleanup-mode").value
  if (mode === "content-aware") {
    box.cleanup = true
    box.cleanupMode = "content-aware"
    freezeCleanup(box)
  } else {
    delete box.cleanupMode
  }
  render()
  status(
    mode === "content-aware"
      ? msg("status.cleanupMode.contentAware")
      : msg("status.cleanupMode.auto"),
  )
})

byId("undo-retouch").onclick = () => {
  const page = selectedPage()
  if (!page?.retouchStrokes?.length || projectBusy()) return
  // A locked layer keeps its strokes, so "the last stroke" is the last one that may be removed.
  if (layers.undoLastStroke(page)) status(msg("status.retouch.undo"))
  else status(t("status.retouch.allLocked"), true)
}

byId("clear-retouch").onclick = () => {
  const page = selectedPage()
  if (!page?.retouchStrokes?.length || projectBusy()) return
  if (layers.clearStrokes(page)) status(msg("status.retouch.cleared"))
  else status(t("status.retouch.allLocked"), true)
}

// The scan the page arrived with is kept before a cleaned copy replaces it, so the original is one
// action away instead of a whole undo chain.
function replaceScan(page, decoded) {
  if (!page.originalFile) {
    page.originalFile = page.file
    page.originalImage = page.image
    page.originalUrl = page.url
  }
  page.file = decoded.file
  page.image = decoded.image
  page.url = decoded.url
}

function restoreOriginalScan() {
  const page = selectedPage()
  if (!page?.originalFile || projectBusy()) return
  commitLiveFormCheckpoint()
  checkpoint(undefined, { label: `Lấy lại ảnh gốc trang ${page.name}`, kind: "raw-cleanup" })
  page.file = page.originalFile
  page.image = page.originalImage
  page.url = page.originalUrl
  delete page.originalFile
  delete page.originalImage
  delete page.originalUrl
  render()
  status("Đã trả trang về ảnh quét gốc trước khi làm sạch raw.")
}

async function runCleanRawSingle(page, options = { strength: 0.7, denoise: true, sharpen: true }) {
  if (!page || projectBusy()) return
  const projectId = state.projectId
  const sourceImage = page.image
  commitLiveFormCheckpoint()
  state.processingNative = true
  renderPages()
  status(msg("status.raw.running"))
  let decoded = null
  try {
    const { file, engine } = await cleanRawPageImage(page, options)
    if (state.projectId !== projectId || !state.pages.includes(page) || page.image !== sourceImage) return
    decoded = await openImage(file)
    if (state.projectId !== projectId || !state.pages.includes(page) || page.image !== sourceImage) {
      releasePageImage(decoded)
      return
    }
    const token = checkpoint(undefined, { label: `Làm sạch raw trang ${page.name}`, kind: "raw-cleanup" })
    replaceScan(page, decoded)
    decoded = null
    render()
    status(msg("status.raw.done", { engine: engine === "native-cs" ? "C#" : engine === "js-worker" ? "Web Worker" : "JS" }))
    notify({
      kind: "success",
      title: t("notify.raw.done.title"),
      message: t("notify.raw.done.message", { page: page.name, engine: engine === "native-cs" ? t("notify.raw.engineNative") : "JS" }),
      key: `clean-raw-${page.id}`,
      actions: [{ label: t("notify.action.undo"), onClick: () => undoCleanupAction(token) }],
    })
  } catch (error) {
    if (decoded) releasePageImage(decoded)
    status(msg("status.raw.failed", { error: error.message }), true)
  } finally {
    state.processingNative = false
    render()
  }
}

async function runCleanRawChapter(options = { strength: 0.7, denoise: true, sharpen: true }) {
  if (cleanRawController) {
    cleanRawController.abort()
    return
  }
  if (!state.pages.length || projectBusy()) return
  const projectId = state.projectId
  const targets = [...state.pages]
  commitLiveFormCheckpoint()
  cleanRawController = new AbortController()
  state.processingNative = true
  renderPages()
  const total = targets.length
  let cleaned = 0
  let engineLabel = "JS"
  let token = null
  let recorded = false
  try {
    for (let i = 0; i < targets.length; i++) {
      if (cleanRawController.signal.aborted || state.projectId !== projectId) break
      const page = targets[i]
      if (!state.pages.includes(page)) continue
      const sourceImage = page.image
      status(msg("status.raw.chapterRunning", { index: i + 1, total: total, name: page.name }))
      const { file, engine } = await cleanRawPageImage(page, options)
      if (cleanRawController.signal.aborted || state.projectId !== projectId) break
      if (!state.pages.includes(page) || page.image !== sourceImage) continue
      const decoded = await openImage(file)
      if (cleanRawController.signal.aborted || state.projectId !== projectId || !state.pages.includes(page) || page.image !== sourceImage) {
        releasePageImage(decoded)
        if (cleanRawController.signal.aborted || state.projectId !== projectId) break
        continue
      }
      if (!recorded) {
        token = checkpoint(undefined, { label: `Làm sạch raw cả chương (${total} trang)`, kind: "raw-cleanup" })
        recorded = true
      }
      replaceScan(page, decoded)
      engineLabel = engine === "native-cs" ? "C#" : engine === "js-worker" ? "Web Worker" : "JS"
      cleaned++
      if (selectedPage() === page) renderCanvas()
    }
    const stopped = cleanRawController.signal.aborted
    status(
      stopped
        ? msg("status.raw.chapterStopped", { cleaned, total })
        : msg("status.raw.chapterDone", { cleaned, total, engine: engineLabel }),
    )
    if (cleaned > 0) {
      notify({
        kind: "success",
        title: stopped ? t("notify.raw.chapter.title.stopped") : t("notify.raw.chapter.title.done"),
        message: t("notify.raw.chapter.message", { cleaned, total, engine: engineLabel }),
        key: "clean-raw-chapter",
        actions: [{ label: t("notify.action.undo"), onClick: () => undoCleanupAction(token) }],
      })
    }
  } catch (error) {
    status(msg("status.raw.chapterFailed", { cleaned: cleaned, total: total, error: error.message }), true)
  } finally {
    cleanRawController = null
    state.processingNative = false
    render()
  }
}

const rawDialog = byId("raw-cleanup-dialog")
let rawPreviewSource = null
function readRawDialogOptions() {
  const strength = clamp(cleanupStrengthPercent(byId("raw-strength")?.value) / 100, 0, 1)
  return {
    strength,
    denoise: Boolean(byId("raw-denoise")?.checked),
    sharpen: Boolean(byId("raw-sharpen")?.checked),
    despeckle: despeckleRadius(byId("raw-despeckle")?.value),
  }
}
function paintRawPreview() {
  if (!rawPreviewSource) return
  const opts = readRawDialogOptions()
  if (byId("raw-strength-val")) byId("raw-strength-val").textContent = `${Math.round(opts.strength * 100)}%`
  if (byId("raw-despeckle-val")) byId("raw-despeckle-val").textContent = String(opts.despeckle)
  const canvas = byId("raw-preview-canvas")
  const res = cleanRawPixels(rawPreviewSource.data, rawPreviewSource.width, rawPreviewSource.height, opts)
  canvas.width = rawPreviewSource.width
  canvas.height = rawPreviewSource.height
  canvas.getContext("2d").putImageData(new ImageData(res.data, rawPreviewSource.width, rawPreviewSource.height), 0, 0)
  if (byId("raw-preview-meta")) {
    byId("raw-preview-meta").textContent = `Mức đen: ${res.blackPoint} · Mức trắng: ${res.whitePoint} · ${res.grayscale ? "Khử ố vàng 3 kênh R/G/B" : "Bảo toàn màu gốc"}`
  }
}
byId("raw-strength")?.addEventListener("input", paintRawPreview)
byId("raw-denoise")?.addEventListener("change", paintRawPreview)
byId("raw-sharpen")?.addEventListener("change", paintRawPreview)
byId("raw-despeckle")?.addEventListener("input", paintRawPreview)
byId("raw-close")?.addEventListener("click", () => rawDialog?.close())
byId("raw-apply-page")?.addEventListener("click", () => {
  const opts = readRawDialogOptions()
  rawDialog?.close()
  runCleanRawSingle(selectedPage(), opts)
})
byId("raw-apply-chapter")?.addEventListener("click", () => {
  const opts = readRawDialogOptions()
  rawDialog?.close()
  runCleanRawChapter(opts)
})

byId("clean-raw").onclick = async () => {
  const page = selectedPage()
  if (!page || projectBusy()) return
  if (!rawDialog?.showModal) return runCleanRawSingle(page)
  const natW = page.image.naturalWidth
  const natH = page.image.naturalHeight
  const scale = Math.min(1, 520 / Math.max(natW, natH))
  const pw = Math.max(16, Math.round(natW * scale))
  const ph = Math.max(16, Math.round(natH * scale))
  const off = document.createElement("canvas")
  off.width = pw
  off.height = ph
  const ctx = off.getContext("2d", { willReadFrequently: true })
  ctx.drawImage(page.image, 0, 0, pw, ph)
  rawPreviewSource = { width: pw, height: ph, data: ctx.getImageData(0, 0, pw, ph).data }
  paintRawPreview()
  rawDialog.showModal()
}

byId("clean-raw-all")?.addEventListener("click", () => runCleanRawChapter(readRawDialogOptions()))

// Webtoon Vertical Stitch & Smart Slice dialog
const webtoonDialog = byId("webtoon-dialog")
byId("open-webtoon")?.addEventListener("click", () => {
  if (projectBusy() || !state.pages.length || !webtoonDialog?.showModal) return
  const count = state.pages.length
  const fromEl = byId("webtoon-stitch-from")
  const toEl = byId("webtoon-stitch-to")
  if (fromEl) { fromEl.max = String(count); fromEl.value = "1" }
  if (toEl) { toEl.max = String(count); toEl.value = String(count) }
  if (byId("webtoon-stitch-run")) byId("webtoon-stitch-run").disabled = count < 2
  if (byId("webtoon-slice-run")) byId("webtoon-slice-run").disabled = !selectedPage()
  webtoonDialog.showModal()
})
byId("webtoon-close")?.addEventListener("click", () => webtoonDialog?.close())
byId("webtoon-stitch-run")?.addEventListener("click", async () => {
  if (projectBusy() || state.pages.length < 2) return
  const from = clamp(Math.round(Number(byId("webtoon-stitch-from")?.value) || 1), 1, state.pages.length)
  const to = clamp(Math.round(Number(byId("webtoon-stitch-to")?.value) || state.pages.length), 1, state.pages.length)
  const startIdx = Math.min(from, to) - 1
  const endIdx = Math.max(from, to) - 1
  if (endIdx <= startIdx) return status(msg("status.webtoon.needPages"), true)
  const projectId = state.projectId
  const subset = state.pages.slice(startIdx, endIdx + 1)
  webtoonDialog?.close()
  commitLiveFormCheckpoint()
  state.processingNative = true
  renderPages()
  status(msg("status.webtoon.stitching", { from: startIdx + 1, to: endIdx + 1 }))
  const decoded = []
  try {
    const { stitchPagesVertically } = await import("./webtoon.js")
    const files = await stitchPagesVertically(subset, { maxPages: pageLimit - (state.pages.length - subset.length) })
    const isCurrentRange = () => {
      if (state.projectId !== projectId) return -1
      const currentStart = state.pages.indexOf(subset[0])
      if (currentStart < 0) return -1
      return subset.every((item, offset) => state.pages[currentStart + offset] === item) ? currentStart : -1
    }
    if (isCurrentRange() < 0) return
    for (const file of files) decoded.push(await openImage(file))
    const currentStart = isCurrentRange()
    if (currentStart < 0 || state.pages.length - subset.length + decoded.length > pageLimit) {
      decoded.splice(0).forEach(releasePageImage)
      return
    }
    checkpoint(undefined, { label: `Ghép dọc ${subset.length} trang`, kind: "page" })
    state.pages.splice(currentStart, subset.length, ...decoded)
    const first = decoded[0]
    decoded.length = 0
    selectPage(first)
    status(msg("status.webtoon.stitched", { pages: subset.length, strips: files.length }))
  } catch (error) {
    decoded.splice(0).forEach(releasePageImage)
    status(msg("status.webtoon.stitchFailed", { error: error.message }), true)
  } finally {
    state.processingNative = false
    render()
  }
})
byId("webtoon-slice-run")?.addEventListener("click", async () => {
  const page = selectedPage()
  if (!page || projectBusy()) return
  const projectId = state.projectId
  const sourceImage = page.image
  const profile = activeExportProfile()
  const targetHeight = clamp(
    Math.round(Number(byId("webtoon-slice-height")?.value) || profile.maxSliceHeight),
    600,
    4000,
  )
  webtoonDialog?.close()
  commitLiveFormCheckpoint()
  state.processingNative = true
  renderPages()
  status(msg("status.webtoon.slicing", { name: page.name }))
  const decoded = []
  try {
    const { smartSlicePageImage } = await import("./webtoon.js")
    const files = await smartSlicePageImage(page, { targetHeight, profile })
    if (state.projectId !== projectId || page.image !== sourceImage || state.pages.indexOf(page) < 0) return
    if (!files.length) {
      status(msg("status.webtoon.sliceUnneeded"))
      return
    }
    if (state.pages.length - 1 + files.length > pageLimit) {
      throw new Error(`Số mảnh cắt (${files.length}) sẽ vượt giới hạn ${pageLimit} trang. Hãy tăng chiều cao mục tiêu.`)
    }
    for (const file of files) decoded.push(await openImage(file))
    const idx = state.projectId === projectId && page.image === sourceImage ? state.pages.indexOf(page) : -1
    if (idx < 0 || state.pages.length - 1 + decoded.length > pageLimit) {
      decoded.splice(0).forEach(releasePageImage)
      return
    }
    checkpoint(undefined, { label: `Cắt thông minh trang ${page.name} thành ${decoded.length} trang`, kind: "page" })
    state.pages.splice(idx, 1, ...decoded)
    const first = decoded[0]
    decoded.length = 0
    selectPage(first)
    status(msg("status.webtoon.sliced", { pages: files.length }))
  } catch (error) {
    decoded.splice(0).forEach(releasePageImage)
    status(msg("status.webtoon.sliceFailed", { error: error.message }), true)
  } finally {
    state.processingNative = false
    render()
  }
})

byId("detect-bubbles")?.addEventListener("click", async () => {
  const page = selectedPage()
  if (!page || projectBusy()) return
  if (textLayerLocked(page)) return status(msg("status.lettering.locked"), true)
  const direction = byId("direction").value
  const image = page.image
  const projectId = state.projectId
  state.processingNative = true
  renderPages()
  try {
    const detected = await detectLetteringBubbles(image, direction)
    if (selectedPage() !== page || page.image !== image || state.projectId !== projectId || textLayerLocked(page)) return
    if (!detected.length) {
      return status(msg("status.bubble.none"), true)
    }
    const chosen = openBubbleSlots(page.boxes, detected)
    if (!chosen.length) {
      return status(msg("status.bubble.alreadyFramed"))
    }
    commitLiveFormCheckpoint()
    checkpoint(undefined, { label: `Quét bong bóng trang ${page.name} (${chosen.length} khung)`, kind: "ocr" })
    const regions = chosen.map(rectangle => ({ box: toCoordinates(rectangle), rectangle }))
    const { assigned, unplaced } = queuePlacements(page.unplaced, regions)
    for (const region of regions) {
      const line = assigned.get(region)
      const text = line?.text ?? state.queue.shift() ?? `Thoại ${page.boxes.length + 1}`
      const box = makeLetteredBox(page, region.rectangle, text, true)
      if (line) assignDialogue(box, line)
      page.boxes.push(box)
    }
    page.unplaced = unplaced
    state.boxId = page.boxes.at(-1).id
    state.selectedBoxIds.clear()
    state.selectedBoxIds.add(state.boxId)
    render()
    status(msg("status.bubble.created", { count: chosen.length }))
  } catch { status(msg("status.bubble.failed"), true) }
  finally {
    state.processingNative = false
    render()
  }
})

byId("cleanup-tool").onchange = () => {
  state.placing = false
  syncToolControls()
  renderCanvas()
  const tool = byId("cleanup-tool").value
  if (tool === "pan") status(msg("status.tool.pan"))
  else if (tool === "bubble") status(msg("status.tool.bubble"))
  else if (tool === "wand") status(msg("status.tool.wand"))
  else if (tool === "eyedropper") status(msg("status.tool.eyedropper"))
  else if (tool === "paint") status(msg("status.tool.paint"))
  else if (tool === "clone") status(msg("status.tool.clone"))
  else if (tool === "inpaint") status(msg("status.tool.inpaint"))
  else if (tool === "retouch-erase") status(msg("status.tool.retouchErase"))
  else if (tool !== "text") status(msg("status.tool.generic"))
}
document.querySelectorAll("#tool-rail .rail-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    const select = byId("cleanup-tool")
    if (!select || select.value === btn.dataset.tool) return
    select.value = btn.dataset.tool
    select.onchange?.()
  })
  // Nixio #105: a title tooltip never opens for keyboard focus, so focusing a rail button previews the
  // same name in the pill that already names the active tool.
  btn.addEventListener("focus", () => {
    const label = byId("active-tool-label")
    if (label) label.textContent = btn.getAttribute("aria-label") || btn.title
  })
  btn.addEventListener("blur", () => syncToolControls())
})

function selectBox(box) {
  commitLiveFormCheckpoint()
  state.boxId = box.id
  state.selectedBoxIds.clear()
  state.selectedBoxIds.add(box.id)
  renderCanvas()
  renderInspector()
}

function toggleSelectBox(box) {
  commitLiveFormCheckpoint()
  if (state.selectedBoxIds.has(box.id)) {
    state.selectedBoxIds.delete(box.id)
    if (state.boxId === box.id) {
      state.boxId = [...state.selectedBoxIds].at(-1) ?? null
    }
  } else {
    state.selectedBoxIds.add(box.id)
    state.boxId = box.id
  }
  renderCanvas()
  renderInspector()
}

// The geometry fields are pixels on the page, so they are rewritten from the model whenever the
// inspector or a keyboard gesture changes the box.
function syncGeometryFields() {
  const page = selectedPage()
  const box = selectedBox()
  if (!page || !box) return
  const px = geometryPixels(box, { width: page.image.naturalWidth, height: page.image.naturalHeight })
  byId("box-x").value = px.x
  byId("box-y").value = px.y
  byId("box-w").value = px.w
  byId("box-h").value = px.h
  byId("box-rotation").value = box.rotation
}

let inspectedFrame = null

function renderInspector() {
  onboarding?.sync()
  const restoreFocus = holdFocus(byId("boxes"), byId("queue"), byId("layers-panel"))
  const page = selectedPage()
  const box = selectedBox()
  const frame = box ? page.id + ":" + box.id : null
  if (frame !== inspectedFrame) {
    inspectedFrame = frame
    byId("properties-body").scrollTop = 0
  }
  const boxes = page?.boxes ?? []
  const multiCount = state.selectedBoxIds.size
  renderPresets()
  syncToolControls()
  byId("autofit-page").disabled = !boxes.length || projectBusy()
  byId("translate-boxes").disabled = !boxes.length || projectBusy()
  byId("cleanup-inspector").hidden = !box
  byId("reset-cleanup").disabled = projectBusy()
  byId("box-count").textContent = boxes.length

  const multiPanel = byId("multi-select-panel")
  multiPanel.hidden = multiCount < 2
  if (multiCount >= 2) {
    byId("multi-select-count").textContent = `Đang chọn ${multiCount} khung (Shift+bấm để thêm/bớt).`
    multiPanel.querySelectorAll("[data-distribute]").forEach((btn) => {
      btn.disabled = multiCount < 3 || projectBusy()
    })
    multiPanel.querySelectorAll("[data-align], #multi-autofit, #multi-delete").forEach((btn) => {
      btn.disabled = projectBusy()
    })
  }

  byId("inspector-empty").hidden = Boolean(box) || multiCount >= 2
  form.hidden = !box
  if (box) {
    registerFontName(box.font)
    renderFontOptions()
    // A box the user emptied keeps an empty field, and the complaint from a rejected save belongs
    // to the box it was raised on, not to the next one.
    setBoxTextError("")
    byId("box-text").value = box.text
    byId("box-size").value = box.size
    byId("box-font").value = box.font
    byId("box-color").value = box.color
    byId("box-align").value = box.align
    document.querySelectorAll("#box-align-segmented [data-box-align]").forEach((btn) => {
      btn.setAttribute("aria-pressed", String(btn.dataset.boxAlign === (box.align || "center")))
    })
    byId("box-bold").checked = Boolean(box.bold)
    byId("box-italic").checked = Boolean(box.italic)
    byId("box-uppercase").checked = Boolean(box.uppercase)
    byId("box-vertical").checked = Boolean(box.vertical)
    byId("box-bubble-fit").checked = Boolean(box.bubbleFit)
    byId("box-warp").value = box.warp ?? "none"
    byId("box-warp-amount").value = box.warpAmount ?? 0
    byId("box-line-height").value = box.lineHeight ?? 1.15
    byId("box-stroke-width").value = box.strokeWidth ?? 0
    byId("box-stroke-color").value = box.strokeColor ?? "#ffffff"
    byId("box-shadow-blur").value = box.shadowBlur ?? 0
    byId("box-shadow-color").value = box.shadowColor ?? "#000000"
    byId("box-fill").checked = box.fill
    byId("box-fill-shape").value = box.fillShape ?? "rect"
    byId("box-fill-color").value = box.fillColor ?? "#ffffff"
    syncBalloonControls(box.fillShape ?? "rect")
    const tail = resolveTail(box)
    byId("box-tail-x").value = tail.tailX
    byId("box-tail-y").value = tail.tailY
    byId("box-cleanup").checked = Boolean(box.cleanup)
    if (byId("cleanup-mode")) byId("cleanup-mode").value = box.cleanupMode ?? "auto"
    byId("cleanup-expand").value = box.cleanupExpand ?? 0
    byId("cleanup-feather").value = box.cleanupFeather ?? 0
    const idx = boxes.findIndex((item) => item.id === box.id)
    byId("box-layer-down").disabled = idx <= 0 || projectBusy()
    byId("box-layer-up").disabled = idx < 0 || idx >= boxes.length - 1 || projectBusy()
    syncGeometryFields()
  }
  const dimsEl = byId("status-meta-dims")
  if (dimsEl) {
    const w = page?.image?.naturalWidth
    const h = page?.image?.naturalHeight
    dimsEl.hidden = !(w && h)
    if (w && h) dimsEl.textContent = `${w} × ${h} px`
  }
  const boxesEl = byId("status-meta-boxes")
  if (boxesEl) {
    boxesEl.hidden = !page
    if (page) boxesEl.textContent = t("ui.status.boxes", { count: boxes.length })
  }
  const selEl = byId("status-meta-selection")
  if (selEl) {
    const selCount = multiCount >= 2 ? multiCount : (box ? 1 : 0)
    selEl.hidden = selCount === 0
    if (selCount > 0) selEl.textContent = t("ui.status.selected", { count: selCount })
  }
  byId("boxes").replaceChildren(...boxes.map((item) => {
    const li = document.createElement("li")
    const button = listButton(boxLabel(item), (event) => {
      if (event.shiftKey) toggleSelectBox(item)
      else selectBox(item)
    })
    button.dataset.focusKey = "box-list:" + item.id
    if (box?.id === item.id || state.selectedBoxIds.has(item.id)) button.setAttribute("aria-current", "true")
    li.append(button)
    return li
  }))
  const queue = [
    ...(page?.unplaced ?? []).map((line, index) => ({
      ...line, remove: () => page.unplaced.splice(index, 1),
    })),
    ...state.queue.map((text, index) => ({ text, remove: () => state.queue.splice(index, 1) })),
  ]
  // Identical lines share their text, so the occurrence number keeps each row's key stable while
  // other rows come and go.
  const occurrences = new Map()
  const queueKey = (text) => {
    const seen = (occurrences.get(text) ?? 0) + 1
    occurrences.set(text, seen)
    return `queue:${seen}:${text}`
  }
  byId("queue-section").hidden = !queue.length
  workbench?.refreshUnplaced()
  byId("queue").replaceChildren(...queue.map((line) => {
    const li = document.createElement("li")
    const button = listButton(line.text, () => {
      if (!selectedPage() || projectBusy()) return
      commitLiveFormCheckpoint()
      checkpoint(undefined, { label: "Đặt lời thoại từ hàng chờ", kind: "box" })
      line.remove()
      addBox({ x: .32, y: .4, w: .36, h: .16 }, line.text, false, line)
      renderPages()
      stage.focus({ preventScroll: true })
    })
    button.dataset.focusKey = queueKey(line.text)
    button.disabled = !page || projectBusy()
    li.append(button)
    return li
  }))
  syncLayers()
  chat?.refreshContext?.()
  restoreFocus()
}

function render() {
  renderPages()
  renderCanvas()
  renderInspector()
  syncTranslationMemory()
  workbench?.refresh()
}

async function openImage(file) {
  const url = URL.createObjectURL(file)
  const image = new Image()
  ownedUrls.set(url, image)
  image.src = url
  try {
    await image.decode()
    if (image.naturalWidth * image.naturalHeight > 28000000) throw new Error("Ảnh vượt giới hạn kích thước.")
    return { id: crypto.randomUUID(), name: file.name, file, image, url, boxes: [], unplaced: [], retouchStrokes: [], layers: defaultLayers() }
  } catch (error) {
    releasePageImage({ url })
    throw error
  }
}

// A PSD becomes a normal page: the flattened PNG is the page image and its text layers become boxes.
// The PSD itself is not kept, so re-importing is the only way back to its layers.
async function openPsdPage(file) {
  const bytes = new Uint8Array(await file.arrayBuffer())
  psdHeader(bytes)
  const { width, height, imageData, boxes, textBaked } = await readPsdPageAsync(bytes)
  const canvas = document.createElement("canvas")
  canvas.width = width
  canvas.height = height
  canvas.getContext("2d").putImageData(new ImageData(imageData.data, width, height), 0, 0)
  const page = await openImage(await canvasPageFile(canvas, `${filenameStem(file.name)}.png`))
  page.boxes = boxes.map((box) => ({ id: crypto.randomUUID(), ...box }))
  for (const box of page.boxes) registerFontName(box.font)
  return { page, textBaked }
}

async function importPages(files, { signal, requireAll = false, comicLayout } = {}) {
  if (projectBusy() || signal?.aborted) return []
  commitLiveFormCheckpoint()
  state.importing = true
  syncProjectActions()
  const loaded = []
  const rejected = []
  const psd = { pages: 0, boxes: 0, flattened: false }
  try {
    for (const file of files) {
      const isPsd = isPsdFile(file)
      if (state.pages.length + loaded.length >= pageLimit || (!isPsd && !isImageFile(file))) {
        rejected.push(file.name)
        continue
      }
      try {
        if (isPsd) {
          const { page, textBaked } = await openPsdPage(file)
          loaded.push(page)
          psd.pages++
          psd.boxes += page.boxes.length
          psd.flattened ||= textBaked && page.boxes.length > 0
        } else {
          const page = await openImage(file)
          if (comicLayout) page.comicLayout = comicLayout
          loaded.push(page)
        }
      } catch {
        rejected.push(file.name)
      }
    }
    if (signal?.aborted || (requireAll && rejected.length)) return []
    if (loaded.length) checkpoint(undefined, { label: `Thêm ${loaded.length} ảnh vào chương`, kind: "page" })
    state.pages.push(...loaded)
    // Clear the importing flag before the post-import render so controls (including the layer stack)
    // render in their enabled state on the first pass instead of waiting for a second pass.
    state.importing = false
    if (loaded.length && !selectedPage()) selectPage(loaded[0])
    else render()
    if (rejected.length) {
      status(msg("status.images.addedSkipped", { added: loaded.length, skipped: rejected.length }), true)
    } else if (psd.pages) {
      status(msg(psd.flattened ? "status.psd.importedFlattened" : "status.psd.imported", { pages: psd.pages, boxes: psd.boxes }))
    } else if (loaded.length) {
      status(msg("status.images.added", { count: loaded.length }))
    }
    if (loaded.length) onboarding?.record("page-loaded")
    return loaded
  } finally {
    state.importing = false
    renderPages()
    releaseUnusedImages()
    byId("images").value = ""
  }
}
async function canvasPageFile(canvas, name) {
  const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"))
  if (!blob) throw new Error("PNG encoding failed.")
  return new File([blob], name, { type: blob.type })
}

function releasePageImage({ url }) {
  const image = ownedUrls.get(url)
  if (image) {
    releaseRedraw(image)
    releaseRetouchLayers(image)
  }
  URL.revokeObjectURL(url)
  ownedUrls.delete(url)
}

setupComicPage({
  byId, state, selectedPage, selectPage, projectBusy, pageLimit, t, msg, status, checkpoint, render,
  canvasPageFile, filenameStem, importPages, openImage, releaseImage: releasePageImage,
})
setupScanGeometry({
  byId, t, msg, status, state, selectedPage, projectBusy, render, renderPages, checkpoint, canvasPageFile,
  openImage, releaseImage: releasePageImage, filenameStem,
})

setupPageTone({
  byId, state, selectedPage, projectBusy, commitLiveFormCheckpoint,
  checkpoint, replaceScan, renderPages, render, status, msg, t,
  canvasPageFile, openImage, filenameStem, selectedPagesInOrder,
})

byId("images").onchange = (event) => importPages([...event.target.files])
const dropzone = byId("dropzone")
dropzone.ondragover = (event) => {
  event.preventDefault()
  dropzone.classList.add("dragging")
}
dropzone.ondragleave = () => dropzone.classList.remove("dragging")
dropzone.ondrop = (event) => {
  event.preventDefault()
  dropzone.classList.remove("dragging")
  importPages([...event.dataTransfer.files])
}
setupLibrary(async (files, { remote, target } = {}) => {
  if (remote && target !== state.projectId) throw new Error("importFailed")
  const pages = await importPages(files, { requireAll: remote })
  if (!pages.length) throw new Error(remote ? "importFailed" : "Không còn chỗ hoặc không đọc được ảnh.")
  selectPage(pages[0])
  location.hash = "editor"
}, {
  t,
  searchConfig: () => chat?.readSearchConfig(),
  rankComics: (query, candidates, signal) => chat?.rankComics(query, candidates, signal),
  getImportTarget: () => state.projectId,
})

byId("prev-page").onclick = () => changePage(-1)
byId("next-page").onclick = () => changePage(1)
function updateFitLabel() {
  const label = byId("fit-page").querySelector(".tb-label")
  const key = state.fit ? "ide.toolbar.fitPage" : "ide.toolbar.actualSize"
  label.setAttribute("data-i18n", key)
  label.textContent = t(key)
}
byId("fit-page").onclick = () => {
  state.zoom = null
  state.fit = !state.fit
  updateFitLabel()
  renderCanvas()
}
// Fit width is a computed zoom step, so the zoom buttons and Ctrl+wheel continue from it.
byId("fit-width").onclick = () => {
  const page = selectedPage()
  if (!page) return
  state.zoom = clamp(fitStageWidth(page, { widthOnly: true }) / page.image.naturalWidth, 0.1, 4)
  state.fit = false
  updateFitLabel()
  renderCanvas()
  viewport.scrollTop = 0
}
// Every path that switches a compare view reports the view the editor ends up in, so turning a
// toggle off names the restored view instead of claiming the edit view came back.
function compareStatus() {
  const mode = compareMode(state)
  if (mode === "original") return "Đang xem ảnh gốc (nhấn \\ để quay lại)."
  if (mode === "split") return "Đang bật thanh kéo so sánh gốc (kéo rèm hoặc nhấn Shift+\\ để tắt)."
  return "Đã quay lại bản biên tập."
}

byId("compare-original").onclick = () => {
  if (!selectedPage()) return
  Object.assign(state, toggleCompare(state, "original"))
  renderCanvas()
  status(compareStatus())
}

byId("split-compare")?.addEventListener("click", () => {
  if (!selectedPage()) return
  Object.assign(state, toggleCompare(state, "split"))
  renderCanvas()
  status(compareStatus())
})

byId("script-file").onchange = async (event) => {
  const file = event.target.files[0]
  event.target.value = ""
  if (!file || projectBusy()) return
  state.importingScript = true
  syncProjectActions()
  try {
    const script = await readDialogueFile(file, { direction: byId("direction").value })
    commitLiveFormCheckpoint()
    checkpoint(undefined, { label: `Nhập kịch bản ${file.name}`, kind: "script" })
    byId("script-text").value = script
    status(msg("status.script.read", { name: file.name }))
  } catch (error) {
    status(error.message === "SCRIPT_JSON_INVALID" ? msg("status.script.invalidJson") : msg("status.script.failed", { error: error.message }), true)
  } finally {
    state.importingScript = false
    renderPages()
  }
}

function makeLetteredBox(page, rectangle, text, bubble) {
  const box = makeBox(page, rectangle, text, state.defaultFont)
  box.fill = !bubble
  box.bubbleFit = bubble
  box.size = importedFontSize(page, box)
  return box
}

function importedFontSize(page, box) {
  return textOverflows(page, box) ? autoFitBox(page, box, { max: Math.floor(box.size) }) : box.size
}

function textLayerLocked(page) {
  return layerLocked(pageLayers(page).find(layer => layer.kind === "text"))
}

function pageForScript(reference, current) {
  if (reference === null) return current
  if (typeof reference === "number") return state.pages[reference]
  return state.pages.find((page) => page.name.toLowerCase() === reference)
}

byId("apply-script").onclick = async () => {
  if (projectBusy()) return
  const current = selectedPage()
  const groups = groupDialogue(byId("script-text").value)
  if (!current || !groups.length) return status(msg("status.script.needInput"), true)
  commitLiveFormCheckpoint()
  const replaceOption = byId("script-replace-existing")
  const replaceExisting = replaceOption.checked
  replaceOption.checked = false
  const targets = groups.map(({ reference, lines }) => ({ page: pageForScript(reference, current), lines }))
  const captured = new Map()
  for (const { page, lines } of targets) {
    if (!page || textLayerLocked(page)) continue
    let entry = captured.get(page)
    if (!entry) {
      entry = { image: page.image, reusable: reusableScriptBoxes(page.boxes, replaceExisting), count: 0 }
      captured.set(page, entry)
    }
    entry.count += lines.length
  }
  const projectId = state.projectId
  const direction = byId("direction").value
  state.processingNative = true
  renderPages()
  status(msg("status.script.scanning"))
  try {
    const placements = new Map()
    for (const [page, { image, reusable, count }] of captured) {
      const detected = count > reusable.length && page.boxes.length < localLetteringLimit
        ? await detectLetteringBubbles(image, direction).catch(() => []) : []
      placements.set(page, { next: 0, slots: importedScriptSlots(page.boxes, reusable, detected, count, direction) })
    }
    if (state.projectId !== projectId || [...captured].some(([page, { image }]) => page.image !== image || !state.pages.includes(page) || textLayerLocked(page))) return

    const staged = new Map()
    const unplaced = []
    const updates = []
    let created = 0
    for (const { page, lines } of targets) {
      const placement = placements.get(page)
      if (!placement) {
        for (const line of lines) unplaced.push(line)
        continue
      }
      const added = staged.get(page) ?? []
      for (const text of lines) {
        const slot = placement.slots[placement.next++]
        if (!slot) unplaced.push(text)
        else if (slot.box) updates.push({ box: slot.box, text, size: importedFontSize(page, { ...slot.box, text }) })
        else {
          const { x, y, w, h } = slot
          added.push(makeLetteredBox(page, { x, y, w, h }, text, slot.balloon))
          created++
        }
      }
      if (added.length) staged.set(page, added)
    }
    checkpoint(undefined, { label: `Dàn kịch bản (${groups.length} nhóm thoại)`, kind: "script" })
    for (const [page, boxes] of staged) page.boxes.push(...boxes)
    for (const { box, text, size } of updates) Object.assign(box, { text, size })
    state.queue = state.queue.concat(unplaced)
    status(msg("status.script.importTypeset", { reused: updates.length, created, unplaced: unplaced.length }))
    notifyOverflowIfAny(current, "sau khi dàn kịch bản")
  } catch (error) {
    status(msg("status.script.layoutFailed", { error: error.message }), true)
  } finally {
    state.processingNative = false
    render()
  }
}

function addBox(rectangle, line, record = true, queued = null) {
  const page = selectedPage()
  if (!page || projectBusy()) return
  commitLiveFormCheckpoint()
  if (record) checkpoint(undefined, { label: "Thêm khung thoại", kind: "box" })
  const box = makeBox(page, rectangle, line, state.defaultFont)
  if (queued) assignDialogue(box, queued)
  page.boxes.push(box)
  state.boxId = box.id
  state.selectedBoxIds.clear()
  state.selectedBoxIds.add(box.id)
  state.placing = false
  renderCanvas()
  renderInspector()
  status(msg("status.box.added"))
  onboarding?.record("box-created")
}

byId("add-box").onclick = () => {
  byId("cleanup-tool").value = "text"
  syncToolControls()
  state.placing = !state.placing
  renderCanvas()
  onboarding?.sync()
  if (state.placing) {
    stage.focus()
    status(msg("status.box.placing"))
  } else {
    status(msg("status.box.placingCancelled"))
  }
}

// The inline message next to the text field, shared by the rejected save and the live edit that
// clears it again, so the field never carries a stale complaint.
function setBoxTextError(message) {
  const error = byId("box-text-error")
  if (!error) return
  error.textContent = message ?? ""
  if (message) byId("box-text").setAttribute("aria-invalid", "true")
  else byId("box-text").removeAttribute("aria-invalid")
}

// The tail rows only exist for shapes with a tail; a shout balloon points with its spikes alone.
function syncBalloonControls(shape) {
  const controls = byId("box-balloon-controls")
  if (controls) controls.hidden = !hasBalloonTail(shape)
}

function applyFormToBox(box, { requireText = false } = {}) {
  const text = byId("box-text").value
  if (requireText && boxTextError(text)) return false
  applyBoxText(box, text)
  box.font = byId("box-font").value
  box.size = clamp(Number(byId("box-size").value) || box.size, 8, 400)
  box.lineHeight = clamp(Number(byId("box-line-height").value) || 1.15, .8, 2.2)
  box.color = byId("box-color").value
  box.rotation = clamp(Number(byId("box-rotation").value) || 0, -180, 180)
  box.align = byId("box-align").value
  box.bold = byId("box-bold").checked
  box.italic = byId("box-italic").checked
  box.uppercase = byId("box-uppercase").checked
  box.vertical = byId("box-vertical").checked
  box.bubbleFit = byId("box-bubble-fit").checked
  box.warp = byId("box-warp").value
  box.warpAmount = clamp(Number(byId("box-warp-amount").value) || 0, -50, 50)
  box.strokeWidth = clamp(Number(byId("box-stroke-width").value) || 0, 0, 24)
  box.strokeColor = byId("box-stroke-color").value
  box.shadowBlur = clamp(Number(byId("box-shadow-blur").value) || 0, 0, 24)
  box.shadowColor = byId("box-shadow-color").value
  box.fill = byId("box-fill").checked
  box.fillShape = byId("box-fill-shape").value
  box.fillColor = byId("box-fill-color").value
  // A balloon shape is its background: picking one turns the fill on, or the shape would be
  // invisible while the inspector insists it is selected.
  if (isBalloonShape(box.fillShape)) {
    box.fill = true
    byId("box-fill").checked = true
  }
  const tailNow = resolveTail(box)
  const readTail = (id, fallback) => {
    const field = byId(id)
    const value = Number(field?.value)
    return field?.value.trim() && Number.isFinite(value)
      ? clamp(value, -BALLOON_TAIL_LIMIT, BALLOON_TAIL_LIMIT)
      : fallback
  }
  box.tailX = readTail("box-tail-x", tailNow.tailX)
  box.tailY = readTail("box-tail-y", tailNow.tailY)
  box.cleanup = byId("box-cleanup").checked
  // A geometry field still showing the model is left alone: rounding to whole pixels would
  // otherwise pull the box every time an unrelated field of the form is edited.
  const page = selectedPage()
  if (page) {
    const size = { width: page.image.naturalWidth, height: page.image.naturalHeight }
    const shown = geometryPixels(box, size)
    const read = (key, span) => {
      const field = byId(`box-${key}`)
      const typed = field?.value.trim()
      const value = Number(typed)
      if (!typed || !Number.isFinite(value) || value === shown[key]) return box[key]
      return value / Math.max(1, span)
    }
    Object.assign(box, clampRect({
      x: read("x", size.width), y: read("y", size.height),
      w: read("w", size.width), h: read("h", size.height),
    }))
  }
  if (box.cleanup) freezeCleanup(box)
  return true
}

function liveUpdateForm() {
  const box = selectedBox()
  const page = selectedPage()
  if (!box || !page || projectBusy()) return
  if (!formEditSnapshot) formEditSnapshot = editorSnapshot()
  const before = onboarding?.isActive() ? tutorialBoxState(box) : null
  applyFormToBox(box)
  projects.changed()
  syncBalloonControls(box.fillShape)
  const outline = overlays.querySelector('[aria-current="true"]')
  if (outline) rectStyle(outline, box)
  paintPreview(page)
  const action = before && tutorialEditEvent(before, tutorialBoxState(box))
  if (action) onboarding.record(action)
}

function tutorialBoxState(box) {
  return { id: box.id, text: box.text, size: box.size, font: box.font, align: box.align, geometry: [box.x, box.y, box.w, box.h].join() }
}

// Direction presets move the tail tip to a named compass point; a thought trail reaches further
// than a speech tail to the same landmark, so its presets scale out by the same factor.
const TAIL_DIRECTIONS = Object.freeze({
  "up-left": [-38, -95], up: [0, -110], "up-right": [38, -95],
  left: [-115, 12], right: [115, 12],
  "down-left": [-35, 95], down: [0, 110], "down-right": [35, 95],
})
document.querySelectorAll("[data-tail-dir]").forEach((button) => {
  button.onclick = () => {
    const box = selectedBox()
    if (!box || projectBusy()) return
    const direction = TAIL_DIRECTIONS[button.dataset.tailDir]
    if (!direction) return
    const factor = box.fillShape === "thought" ? 1.3 : 1
    byId("box-tail-x").value = Math.round(direction[0] * factor)
    byId("box-tail-y").value = Math.round(direction[1] * factor)
    liveUpdateForm()
  }
})
byId("box-warp").addEventListener("change", () => {
  if (byId("box-warp").value !== "none" && Number(byId("box-warp-amount").value) === 0) {
    byId("box-warp-amount").value = "20"
  }
})
form.addEventListener("input", liveUpdateForm)
form.addEventListener("change", liveUpdateForm)
byId("box-cleanup").addEventListener("input", liveUpdateForm)
byId("box-text").addEventListener("input", () => {
  if (!boxTextError(byId("box-text").value)) setBoxTextError("")
})

form.onsubmit = (event) => {
  event.preventDefault()
  const box = selectedBox()
  if (!box || projectBusy()) return
  // An empty field is a draft, not a saved box: the save refuses it, keeps the caret in the field
  // and explains why inline instead of restoring the line the user just deleted.
  const error = boxTextError(byId("box-text").value)
  if (error) {
    setBoxTextError(error)
    byId("box-text").focus()
    return
  }
  setBoxTextError("")
  if (!commitLiveFormCheckpoint()) checkpoint(undefined, { label: "Lưu khung thoại", kind: "form" })
  applyFormToBox(box, { requireText: true })
  renderPages()
  renderCanvas()
  renderInspector()
  status(msg("status.box.saved"))
}

function deleteSelectedBoxes() {
  const page = selectedPage()
  if (!page || projectBusy()) return
  const ids = state.selectedBoxIds.size ? new Set(state.selectedBoxIds) : (state.boxId ? new Set([state.boxId]) : null)
  if (!ids?.size) return
  commitLiveFormCheckpoint()
  checkpoint(undefined, { label: ids.size > 1 ? `Xóa ${ids.size} khung thoại` : "Xóa khung thoại", kind: "box" })
  const removed = page.boxes.filter((box) => ids.has(box.id)).length
  const firstIndex = page.boxes.findIndex((box) => ids.has(box.id))
  page.boxes = page.boxes.filter((box) => !ids.has(box.id))
  state.boxId = null
  state.selectedBoxIds.clear()
  renderCanvas()
  renderInspector()
  // The deleted box took its outline and handles with it. When one of them held the caret, it
  // moves on to the next box on the page instead of falling back to the top of the document.
  if (document.activeElement === document.body) {
    const next = page.boxes[Math.min(Math.max(firstIndex, 0), page.boxes.length - 1)]
    const target = (next && overlays.querySelector(`[data-box="${next.id}"]`)) || stage
    target.focus?.()
  }
  status(removed > 1 ? msg("status.box.removedMany", { count: removed }) : msg("status.box.removed"))
}

byId("delete-box").onclick = deleteSelectedBoxes
byId("multi-delete").onclick = deleteSelectedBoxes

byId("autofit-box").onclick = () => {
  const page = selectedPage()
  const box = selectedBox()
  if (!page || !box || projectBusy()) return
  commitLiveFormCheckpoint()
  checkpoint(undefined, { label: "Tự khớp cỡ chữ khung", kind: "text" })
  const previous = box.size
  const next = autoFitBox(page, box)
  box.size = next
  byId("box-size").value = next
  renderCanvas()
  renderInspector()
  status(msg("status.fit.auto", { size: next }))
  if (next !== previous) onboarding?.record("typography-changed")
}

byId("autofit-page").onclick = () => {
  const page = selectedPage()
  if (!page?.boxes.length || projectBusy()) return
  commitLiveFormCheckpoint()
  checkpoint(undefined, { label: `Tự khớp cỡ chữ trang ${page.name}`, kind: "text" })
  page.boxes.forEach((box) => { box.size = autoFitBox(page, box) })
  render()
  status(msg("status.fit.page", { count: page.boxes.length }))
}

byId("multi-autofit").onclick = () => {
  const page = selectedPage()
  if (!page || state.selectedBoxIds.size < 2 || projectBusy()) return
  commitLiveFormCheckpoint()
  checkpoint(undefined, { label: `Tự khớp cỡ chữ ${state.selectedBoxIds.size} khung đã chọn`, kind: "text" })
  const targets = page.boxes.filter((box) => state.selectedBoxIds.has(box.id))
  targets.forEach((box) => { box.size = autoFitBox(page, box) })
  render()
  status(msg("status.fit.selected", { count: targets.length }))
}

document.querySelectorAll("[data-align]").forEach((button) => {
  button.onclick = () => {
    const page = selectedPage()
    if (!page || state.selectedBoxIds.size < 2 || projectBusy()) return
    commitLiveFormCheckpoint()
    const before = editorSnapshot()
    if (!alignBoxes(page.boxes, state.selectedBoxIds, button.dataset.align)) return
    checkpoint(before, { label: `Căn ${alignLabels[button.dataset.align] ?? button.dataset.align} ${state.selectedBoxIds.size} khung`, kind: "layout" })
    render()
    status(msg("status.align.done"))
  }
})

document.querySelectorAll("[data-distribute]").forEach((button) => {
  button.onclick = () => {
    const page = selectedPage()
    if (!page || state.selectedBoxIds.size < 3 || projectBusy()) return
    commitLiveFormCheckpoint()
    const before = editorSnapshot()
    if (!distributeBoxes(page.boxes, state.selectedBoxIds, button.dataset.distribute)) return
    checkpoint(before, { label: `Chia đều khoảng cách ${distributeLabels[button.dataset.distribute] ?? ""} ${state.selectedBoxIds.size} khung`, kind: "layout" })
    render()
    status(msg("status.distribute.done"))
  }
})

function duplicateSelectedBox() {
  const page = selectedPage()
  const box = selectedBox()
  if (!page || !box || projectBusy()) return
  commitLiveFormCheckpoint()
  // A multi-selection is duplicated as a group, the same way it moves, resizes and deletes, so
  // "duplicate" never silently drops the members the user had picked.
  const group = state.selectedBoxIds.size > 1
    ? page.boxes.filter((item) => state.selectedBoxIds.has(item.id))
    : [box]
  checkpoint(undefined, { label: group.length > 1 ? `Nhân bản ${group.length} khung thoại` : "Nhân bản khung thoại", kind: "box" })
  const copies = group.map((item) => duplicateBox(item))
  page.boxes.push(...copies)
  const primary = copies[group.indexOf(box)]
  state.boxId = primary.id
  state.selectedBoxIds = new Set(copies.map((item) => item.id))
  render()
  status(group.length > 1 ? msg("status.box.duplicatedMany", { count: copies.length }) : msg("status.box.duplicated"))
}
byId("duplicate-box").onclick = duplicateSelectedBox

function moveBoxLayer(delta) {
  const page = selectedPage()
  if (!page || !state.boxId || projectBusy()) return
  commitLiveFormCheckpoint()
  const result = reorderBox(page.boxes, state.boxId, delta)
  if (!result.moved) return
  checkpoint(undefined, { label: delta > 0 ? "Đưa khung lên lớp trên" : "Đưa khung xuống lớp dưới", kind: "box" })
  page.boxes = result.boxes
  render()
  status(delta > 0 ? msg("status.zOrder.up") : msg("status.zOrder.down"))
}
byId("box-layer-up").onclick = () => moveBoxLayer(1)
byId("box-layer-down").onclick = () => moveBoxLayer(-1)

// `onPlaced` receives every box this pass wrote, so the caller that knows the translation settings
// can record which source line each box now holds and skip it on the next run.
function applyTranslation(page, lines, onPlaced) {
  const regions = page.boxes.length ? page.boxes.map((box) => ({ box: toCoordinates(box.originalBox ?? box), existing: box }))
    : lines.filter((line) => line.box).map((line) => ({ box: line.box }))
  const { placed, unplaced } = matchDialogue(lines, regions)
  // Lines other features left unplaced (OCR overlaps, an earlier alignment) survive this pass:
  // only the lines this pass itself looked at are replaced by its own result.
  const seen = new Set(lines.map((line) => line.text))
  const kept = (page.unplaced ?? []).filter((line) => !seen.has(line.text))
  for (const { line, region } of placed) {
    const box = region.existing ?? makeBox(page, toRectangle(region.box), line.text, state.defaultFont)
    box.text = line.text
    box.originalBox = toRectangle(line.box)
    if (!region.existing) {
      box.fill = false
      box.cleanup = true
      page.boxes.push(box)
    }
    onPlaced?.(box, line)
  }
  page.unplaced = [...kept, ...unplaced.map(line => ({ ...line, exchangeId: crypto.randomUUID() }))]
  return placed.length
}

byId("cleanup-expand").onchange = () => {
  const box = selectedBox()
  if (!box || projectBusy()) return
  commitLiveFormCheckpoint()
  checkpoint(undefined, { label: "Đổi độ giãn vùng xoá nền", kind: "cleanup" })
  box.cleanupExpand = clamp(Math.round(Number(byId("cleanup-expand").value) || 0), -8, 8)
  render()
}

byId("cleanup-feather").onchange = () => {
  const box = selectedBox()
  if (!box || projectBusy()) return
  commitLiveFormCheckpoint()
  checkpoint(undefined, { label: t("ui.cleanup.feather"), kind: "cleanup" })
  const feather = clamp(Math.round(Number(byId("cleanup-feather").value) || 0), 0, cleanupFeatherLimit)
  if (feather) box.cleanupFeather = feather
  else delete box.cleanupFeather
  render()
}

const notifications = createNotificationCenter({ byId, locale: () => i18n.locale, t })
// Panels that render their own copy redraw through here when the locale changes.
refreshLocaleViews = () => {
  notifications.render()
  updates.refreshLocale()
  dialogs?.renderFindResults()
  dialogs?.refreshStyleGuide?.()
  chat?.refreshWelcome?.()
  settingsModels?.render()
  modelBar?.refresh()
  localAgentSettings?.render()
  settingsView?.applyFilter()
  onboarding?.renderLocale()
}
const notify = (options) => notifications.notify(options)

// One ledger for every paid provider call in the window; the project that is open when a call lands
// is the project it is billed to.
const usageLedger = createUsageLedger({ projectKey: () => state.projectId || "unsaved" })
setupUsage({ byId, ledger: usageLedger, notify, pageId: () => state.pageId })
// Turn transcripts belong to the project that was open when the turn ran, so the panel reads them the
// same way the chat session is restored. A session with no file yet shares the "unsaved" bucket the
// usage ledger already uses.
const replay = setupReplay({ byId, projectId: () => state.projectId || "unsaved", notify, t })
replay.refresh()

function notifyOverflowIfAny(page, sourceLabel = "") {
  if (!page?.boxes?.length) return
  let overflowCount = 0
  for (const box of page.boxes) {
    try {
      if (textOverflows(page, box)) overflowCount++
    } catch {
      // Ignore canvas measurement errors.
    }
  }
  if (!overflowCount) return
  notify({
    kind: "warning",
    title: t("notify.overflow.title", { count: overflowCount }),
    message: t("notify.overflow.message", { page: page.name, source: sourceLabel ? ` (${sourceLabel})` : "", over: overflowCount, total: page.boxes.length }),
    key: `overflow-${page.id}`,
    actions: [
      {
        label: t("notify.action.autofitPage"),
        primary: true,
        onClick: () => {
          if (selectedPage() !== page) selectPage(page)
          byId("autofit-page")?.click()
        },
      },
    ],
  })
}

window.addEventListener("offline", () => {
  notify({
    kind: "warning",
    title: t("notify.offline.title"),
    message: t("notify.offline.message"),
    key: "network-state",
  })
})
window.addEventListener("online", () => {
  notify({
    kind: "success",
    title: t("notify.online.title"),
    message: t("notify.online.message"),
    key: "network-state",
  })
})

// Nixio #60: the legacy LLM record is sanitized before any settings writer exists, and the promise is
// handed to the translation controller so a write that lands mid-migration waits instead of putting
// the plaintext keys back on disk. A storage failure is reported and startup continues.
const credentialMigration = migrateLegacyCredentials()
const MIGRATION_NOTICES = new Set([
  CREDENTIAL_SETTINGS_CODES.MIGRATION_APPLIED,
  CREDENTIAL_SETTINGS_CODES.MIGRATION_CLEANED,
  CREDENTIAL_SETTINGS_CODES.MIGRATION_REENTRY,
  CREDENTIAL_SETTINGS_CODES.STORAGE_UNAVAILABLE,
  CREDENTIAL_SETTINGS_CODES.CONFIG_CORRUPT,
])

credentialMigration.then(
  (outcome) => {
    // An up-to-date install and a missing record say nothing: only the answers that changed something,
    // need a key again, or failed to read storage are worth a status line.
    if (!outcome || !MIGRATION_NOTICES.has(outcome.code)) return
    status(outcome.message, outcome.code !== CREDENTIAL_SETTINGS_CODES.MIGRATION_APPLIED)
  },
  // The helper reports its own failures, so a rejection here would be a defect rather than a state to
  // explain; it must not stop the editor from opening.
  () => {},
)

const shared = {
  state, byId, status, t, locale: () => i18n.locale, checkpoint, renderPages, renderInspector,
  renderCanvas, render, selectedPage, selectedBox, projectBusy, notify, notifyOverflowIfAny,
}
const gestures = setupGestures({
  ...shared, stage, overlays, pageCanvas, viewport, editorSnapshot,
  readPreferences: () => personalization.read(),
  syncFitLabel: updateFitLabel,
  restoreSelection: syncSelectionAfterRestore,
  commitLiveForm: commitLiveFormCheckpoint, selectBox, toggleSelectBox,
  addBox, freezeCleanup, rectStyle, paintPreview, renderCleanupOverlay, changePage,
})
const translation = setupTranslation({
  ...shared,
  textLayerLocked,
  projectVersion: () => ({ generation: projects.generation, revision: projects.revision }),
  pageForScript,
  applyTranslation,
  translationMemory,
  configWritesReady: credentialMigration,
  usageLedger,
  onSettingsChange: () => {
    syncTranslationActions()
    chat?.refreshModelBadge()
    settingsModels?.refresh()
  },
})
syncTranslationMemory = () => translation.syncMemory()
async function inspectOpenedProjectFonts(projectId) {
  await waitForStartupFonts()
  if (state.projectId !== projectId) return
  resetMeasureContext()
  renderFontOptions()
  if (selectedPage()) render()
  const audit = auditPagesFonts(state.pages)
  workbench?.refreshProblems?.()
  if (audit.fallback.length) workbench?.revealBottom("problems")
}

const projects = setupProjects({
  ...shared, projectSettings, defaultProjectSettings, history, openImage,
  selectPage, selectedIndex, updateFitLabel, releaseUnusedImages,
  hasGesture: () => gestures.hasGesture(),
  onCapabilities: (ready, languages) => {
    nativeReady = ready
    nativeLanguages = languages
    if (!ready) {
      cachedNativeCaps = null
    } else {
      nativeCapabilities().then((caps) => { cachedNativeCaps = caps }).catch(() => { cachedNativeCaps = null })
    }
  },
  commitLiveForm: commitLiveFormCheckpoint,
  registerFontName,
  renderFontOptions,
  translationMemory,
  qaReview,
  onProjectSaved: () => onboarding?.record("project-saved"),
  onProjectSwitch: ({ reason } = {}) => {
    recipeSteps.length = 0
    pixelCache.clear()
    cleanlinessOverlayOn = false
    continuityBoard.detachSeries()
    onboarding?.projectSwitched(reason)
    cancelPendingExports()
    chat?.syncProjectSession()
    translation.refreshGlossaryStatus()
    syncExportProfileSummary()
    if (reason === "open") {
      inspectOpenedProjectFonts(state.projectId)
    } else {
      workbench?.refreshProblems?.()
    }
  },
})
const updates = setupUpdates({ byId, i18n, notifications, projects, status })
const dialogs = setupDialogs({
  ...shared, selectPage, selectBox, listButton, commitLiveForm: commitLiveFormCheckpoint,
  editorSnapshot, onStyleGuideChange: syncTranslationActions,
})
const recordNudge = (before) => checkpoint(before, NUDGE_META)
const recordResize = (before) => checkpoint(before, RESIZE_META)
const recordRotate = (before) => checkpoint(before, ROTATE_META)

shortcuts = setupShortcuts({
  state, byId, stage, pageCanvas, gestures, dialogs,
  selectedPage, selectedBox, projectBusy, editorSnapshot,
  commitLiveForm: commitLiveFormCheckpoint,
  formEditing: () => Boolean(formEditSnapshot),
  renderCanvas,
  syncGeometry: syncGeometryFields,
  restoreHistory, duplicateSelectedBox, deleteSelectedBoxes,
  toggleHistoryPanel,
  recordNudge, recordResize, recordRotate,
  restoreSelection: syncSelectionAfterRestore,
  pageSelection: {
    count: () => state.selectedPageIds.size,
    clear: clearPageSelection,
    selectAll: selectAllPages,
    owns: (target) => Boolean(target?.closest?.("#pages")),
  },
})
setupTasks(byId, {
  t,
  onActivity: (active) => workbench?.onTasks(active),
  onTaskUpdate: (task) => {
    if (!task?.id) return
    if (!queueMonitor.get(task.id)) {
      queueMonitor.register({
        id: task.id,
        kind: task.operation || "task",
        stage: task.stage || "",
        projectId: state.projectId ?? null,
        snapshotRevision: projects?.revision ?? 0,
        totalSteps: 100,
      })
    }
    if (task.state === "running") {
      queueMonitor.start(task.id, task.stage || "")
      queueMonitor.recordStep(task.id, { progress: task.progress, stage: task.stage || "", status: "running" })
    } else if (task.state === "done") {
      queueMonitor.complete(task.id, task.stage || "")
    } else if (task.state === "error") {
      queueMonitor.fail(task.id, "TASK_FAILED", task.stage || "")
      diagnosticLog.record("task_failed", { operation: task.operation || "task" }, "error")
    } else if (task.state === "cancelled") {
      queueMonitor.cancel(task.id)
    }
  },
})
const ocr = setupOcr(shared)
const layers = setupLayers({
  ...shared, editorSnapshot,
  onLayerTarget: () => chat?.refreshContext?.(),
  commitLiveForm: commitLiveFormCheckpoint,
  restoreOriginal: restoreOriginalScan,
})
syncLayers = layers.sync
const exportUi = setupExports({
  ...shared, selectPage, selectBox, listButton,
  qaReview,
  readTranslationSettings: translation.settings,
  isNativeReady: () => projects.ready,
  commitLiveForm: commitLiveFormCheckpoint,
  changed: () => projects.changed(),
  revision: () => projects.revision,
  reloadFont: reloadFontForFamily,
  onQaComplete: () => onboarding?.record("qa-complete"),
  onPngExported: () => onboarding?.record("png-exported"),
  onFixFonts: () => {
    workbench?.revealBottom("problems")
    workbench?.refreshProblems?.()
  },
})
syncExportProfileSummary = exportUi.syncProfileSummary
cancelPendingExports = exportUi.cancelPending
const resourceBudget = createResourceBudgetManager({
  pixelCache,
  getCapabilities: () => (nativeReady ? cachedNativeCaps : null),
  getActiveJobs: () => queueMonitor.snapshot().activeCount,
  getDecodedPageCount: () => state.pages.length,
})

function syncContinuityBoard() {
  const settings = translation?.settings?.() ?? {}
  const activeSeries = linkedSeries(state.projectId, settings)
  if (!activeSeries) {
    continuityBoard.detachSeries()
    return continuityBoard
  }
  if (continuityBoard.seriesId() !== activeSeries.id) {
    continuityBoard.attachSeries(activeSeries.id)
    continuityBoard.addChapterSnapshot({
      chapterId: state.projectId || "active-chapter",
      title: projects?.projectInfo?.()?.name || activeSeries.title,
      locale: activeSeries.target,
      glossary: settings.glossary || activeSeries.glossary || "",
      tags: (activeSeries.characters ?? []).slice(0, 60).map((c) => ({
        kind: "character",
        name: c.canonical,
        value: c.preferred || c.pronoun || c.honorific || "",
      })),
    })
  }
  return continuityBoard
}

function getProjectHealthSnapshot() {
  const info = projects?.projectInfo?.() ?? { name: "", saved: true }
  return {
    saveHealth: {
      state: info.saved ? "saved" : "pending",
      dirty: !info.saved,
      chatPersistenceSeparate: true,
    },
    sourceIntegrity: inspectPageSourceIntegrity(state.pages),
  }
}

function getCurrentRecipeTimeline() {
  if (!recipeSteps.length) return null
  return buildRecipeTimeline({
    projectId: state.projectId ?? null,
    projectRevision: projects.revision,
    steps: recipeSteps,
  })
}

function jumpToNextUnresolved() {
  const settings = translation?.settings?.() ?? {}
  const report = evaluateChapterReadiness(state.pages, {
    queue: state.queue ?? [],
    settings,
    qaReviewState: qaReview?.review?.() ?? null,
    overflowFn: textOverflows,
  })
  const statusByPageId = new Map(report.pages.map((p) => [p.pageId, {
    hasBlockers: (p.blockerCount ?? 0) > 0,
    hasQaIssues: (p.warningCount ?? 0) > 0,
  }]))
  const next = findNextUnresolvedPage(state.pages, state.pageId, statusByPageId)
  if (!next) {
    status(t("readiness.status.noUnresolved"))
    return false
  }
  const page = state.pages[next.pageIndex - 1]
  if (page) {
    selectPage(page)
    const reasonKey = next.status === "qa"
      ? "readiness.navStatus.qa"
      : next.status === "draft"
        ? "readiness.navStatus.draft"
        : "readiness.navStatus.done"
    status(t("readiness.status.jumped", { page: next.pageIndex, reason: t(reasonKey) }))
    byId("stage")?.focus?.({ preventScroll: true })
    return true
  }
  return false
}

function paintCleanlinessMarkers(outlines, regions) {
  for (const existing of outlines.querySelectorAll(".prod-cleanliness-badge")) existing.remove()
  const labelFor = (kind) => {
    if (kind === "clean") return t("lab.overlay.clean")
    if (kind === "seam") return t("lab.overlay.seam")
    if (kind === "residue") return t("lab.overlay.residue")
    if (kind === "seam-and-residue") return t("lab.overlay.seamResidue")
    if (kind === "possible-false-positive") return t("lab.overlay.screentoneRisk")
    return t("lab.overlay.unknown")
  }
  for (const region of regions ?? []) {
    const marker = document.createElement("span")
    marker.className = "prod-overlay prod-cleanliness-badge"
    marker.dataset.cleanliness = region.label || "unknown"
    marker.setAttribute("aria-hidden", "true")
    Object.assign(marker.style, {
      left: region.rect.x * 100 + "%",
      top: region.rect.y * 100 + "%",
      width: region.rect.w * 100 + "%",
      height: region.rect.h * 100 + "%",
      borderStyle: "dashed",
    })
    const tag = document.createElement("b")
    tag.textContent = labelFor(region.label)
    marker.append(tag)
    outlines.append(marker)
  }
}

function renderCleanlinessOverlay() {
  const outlines = byId("overlays")
  if (!outlines) return
  for (const existing of outlines.querySelectorAll(".prod-cleanliness-badge")) existing.remove()
  if (!cleanlinessOverlayOn) return
  const page = selectedPage()
  if (!page) return
  const cleanupBoxes = (page.boxes ?? []).filter((b) => b.cleanup)
  if (!cleanupBoxes.length) return
  const rev = projects?.revision ?? 0
  // Descriptor object, not a string key: keyOf() destructures these fields, so a string
  // would collapse every page into one shared cache slot (cross-page poisoning).
  const cacheDescriptor = {
    projectId: state.projectId ?? "",
    pageId: page.id,
    revision: rev,
    kind: "cleanliness",
    paramsHash: String(cleanupBoxes.length),
  }
  const cached = pixelCache.get(cacheDescriptor)
  if (cached?.regions) {
    paintCleanlinessMarkers(outlines, cached.regions)
    return
  }
  // Show explicit unmeasured badges immediately, then upgrade with real P02/P03 spectrum metrics.
  paintCleanlinessMarkers(outlines, cleanupBoxes.map((b) => ({
    boxId: b.id,
    rect: cleanupRectangle(b),
    label: "unknown",
  })))
  if (!page.image?.naturalWidth || !page.image?.naturalHeight) return
  const token = ++cleanlinessOverlayToken
  const sampleCanvas = document.createElement("canvas")
  proofImage(sampleCanvas, page).then(async (cleanedCanvas) => {
    if (token !== cleanlinessOverlayToken || !cleanlinessOverlayOn || selectedPage()?.id !== page.id) return
    let cleanedRgba = null
    let width = 0
    let height = 0
    if (cleanedCanvas?.width && cleanedCanvas?.height) {
      width = cleanedCanvas.width
      height = cleanedCanvas.height
      cleanedRgba = cleanedCanvas.getContext("2d").getImageData(0, 0, width, height).data
    }
    const spectrum = await buildCleanlinessSpectrum({
      page,
      cleanedRgba,
      width,
      height,
      sourceRevision: rev,
    })
    if (token !== cleanlinessOverlayToken || !cleanlinessOverlayOn || selectedPage()?.id !== page.id) return
    if (spectrum?.ok) {
      pixelCache.set(cacheDescriptor, spectrum, Math.max(256, spectrum.regions.length * 192))
      paintCleanlinessMarkers(outlines, spectrum.regions)
    }
  }).catch(() => { /* Keep explicit unknown overlay on measurement failure. */ })
}

function toggleCleanlinessOverlay() {
  cleanlinessOverlayOn = !cleanlinessOverlayOn
  renderCleanlinessOverlay()
  status(t("lab.status.overlayState", {
    label: t("lab.action.cleanOverlay"),
    state: cleanlinessOverlayOn ? t("lab.state.on") : t("lab.state.off"),
  }))
  return cleanlinessOverlayOn
}

function exportRedactedSupportBundle() {
  const built = buildSupportPayload({
    appVersion: APP_VERSION,
    locale: i18n.locale,
    processingEngine: nativeReady ? "native-csharp" : "web-worker",
    nativeCapabilities: nativeReady ? cachedNativeCaps : null,
    resourceSummary: resourceBudget.snapshot(),
    events: diagnosticLog.entries(),
  })
  saveFile(new Blob([built.json], { type: "application/json" }), "nixio-support-bundle.json")
  status(t("readiness.status.supportReady", { bytes: built.byteLength }))
  return built.payload
}

const agentPreview = setupAgentPreview({ byId, t, drawPage, projectBusy, currentProjectId: () => state.projectId })
chat = setupChat({
  ...shared,
  readEffort: () => normalizeEffort(effortSelect.value),
  editorSnapshot,
  selectedIndex,
  selectPage,
  commitLiveForm: commitLiveFormCheckpoint,
  readTranslationSettings: translation.settings,
  onSkillChange: syncTranslationActions,
  registerFontName,
  renderFontOptions,
  undoAction: undoCleanupAction,
  runOcr: ocr.recognize,
  previewReview: agentPreview.open,
  readEditorHistory: () => history.entries().slice(-20),
  usageLedger,
  replay,
  translationMemory,
  qaReview,
  getProjectRevision: () => projects.revision,
  getQueueSnapshot: (filter) => queueMonitor.snapshot(filter),
  getContinuityBoard: syncContinuityBoard,
  getProjectHealth: getProjectHealthSnapshot,
  getResourceBudget: () => resourceBudget.snapshot(),
  getRecipeTimeline: getCurrentRecipeTimeline,
  pixelCache,
  getAvailableCapabilities: () => [
    "autofit",
    "cleanup",
    ...(nativeReady ? ["native-worker"] : []),
    ...(nativeReady && nativeLanguages.length > 0 ? ["ocr"] : []),
  ],
  revealBox: ({ pageId, boxId }) => {
    const page = state.pages.find((item) => item.id === pageId)
    if (!page) return
    if (page.id !== state.pageId) selectPage(page)
    const box = page.boxes.find((item) => item.id === boxId)
    if (box) selectBox(box)
  },
  readModelChoices: (baseUrl) => settingsModels?.choicesForEndpoint(baseUrl) ?? [],
  applyModel: (model) => {
    const field = byId("llm-model")
    if (!field || field.value === model) return
    field.value = model
    field.dispatchEvent(new Event("change", { bubbles: true }))
  },
})

// Settings > Model & nhà cung cấp: the hand-editable catalogue. Applying a choice writes the same
// sidebar fields the translation controller and the agent read, so both follow one selection.
settingsModels = setupSettingsModels({
  byId,
  t,
  status,
  onApply: () => {
    syncTranslationActions()
    chat?.refreshModelBadge()
  },
})

modelBar = setupModelBar({ byId, t })

// Settings view shell: category tabs, live filter and the About version line. The controls inside
// stay owned by their own controllers (locale, theme, credentials, model catalogue).
localAgentSettings = setupLocalAgentSettings({ byId, t })
settingsView = setupSettings({ byId, onViewChange: localAgentSettings.refreshIfVisible })
const personalization = setupPersonalization({ byId, t })

// The bulk bar's five actions reuse the single-page/chapter paths: translation goes through the
// same processPages job as "Dịch cả lượt", export through the ZIP dialog's page list, and the
// page edits record one checkpoint each so undo restores the whole batch at once.
byId("bulk-translate").onclick = () => translation.translatePages(selectedPagesInOrder())
byId("bulk-duplicate").onclick = duplicateSelectedPages
byId("bulk-move-up").onclick = () => moveSelectedPagesBy(-1)
byId("bulk-move-down").onclick = () => moveSelectedPagesBy(1)
byId("bulk-export").onclick = () => exportUi.openZipExport(selectedPagesInOrder())
byId("bulk-delete").onclick = removeSelectedPages
byId("bulk-select-all").onclick = selectAllPages
byId("bulk-clear").onclick = clearPageSelection

// The IDE shell: menus, activity bar, sidebar views, splitters, bottom panel, editor tabs, status
// bar and theme. Every action it offers presses an existing button or calls a controller above.
workbench = setupWorkbench({
  byId,
  t,
  state,
  selectPage,
  selectedPage,
  projectInfo: projects.projectInfo,
  translationSignature: () => translationSignature(translation.settings()),
  setHistoryOpen: (open) => toggleHistoryPanel(open, { focus: false }),
  collectProblems: exportUi.collectProblems,
  revealProblem: exportUi.revealProblem,
  reloadFont: reloadFontForFamily,
  openIssues: exportUi.openIssues,
  openAgent: () => chat?.open(),
  importFiles: (files) => importPages(files),
  openSettings: () => settingsView.open(),
})
if (byId("empty-add-images")) byId("empty-add-images").onclick = () => byId("images").click()
if (byId("empty-open-project")) byId("empty-open-project").onclick = () => byId("open-project").click()
if (byId("empty-open-library")) byId("empty-open-library").onclick = () => { location.hash = "library" }

function syncAlignSegmented() {
  const val = byId("box-align")?.value || "center"
  document.querySelectorAll("#box-align-segmented [data-box-align]").forEach((btn) => {
    btn.setAttribute("aria-pressed", String(btn.dataset.boxAlign === val))
  })
}
byId("box-align")?.addEventListener("change", syncAlignSegmented)
document.querySelectorAll("#box-align-segmented [data-box-align]").forEach((btn) => {
  btn.onclick = () => {
    const select = byId("box-align")
    if (!select) return
    select.value = btn.dataset.boxAlign
    syncAlignSegmented()
    select.dispatchEvent(new Event("change", { bubbles: true }))
  }
})

onFontStateChange(() => {
  resetMeasureContext()
  if (!state.pages.length) return
  workbench?.refresh?.()
  workbench?.refreshProblems?.()
  exportUi?.refreshOpenPreflight?.()
})

restoreCustomFonts({ onFailure: reportFontRestoreFailure }).then((restored) => {
  if (!restored.length) return
  resetMeasureContext()
  renderFontOptions()
  if (selectedPage()) render()
})

// Bundled lettering fonts load from local woff2 subsets; repaint once they arrive so text that
// was measured against the fallback face is redrawn at its real metrics.
ensureBundledFonts().then((loaded) => {
  if (!loaded.length) return
  resetMeasureContext()
  if (selectedPage()) render()
})

render()

// Command palette (Ctrl/Cmd+Shift+P, F1): commands press the existing buttons or call the
// controllers above, so it adds no new state or guards of its own.
const commandContext = () => nixioCommandContext({ state, selectedPage, projectBusy, locale: () => i18n.locale })
const commands = buildNixioCommands({
  byId,
  setLocale: (code) => i18n.setLocale(code),
  openZipExport: (pages) => exportUi.openZipExport(pages),
  selectedPage,
  openProduction: (viewKey) => productionWorkspace?.open(viewKey),
  jumpToNextUnresolved,
  toggleCleanlinessOverlay,
  exportSupportBundle: exportRedactedSupportBundle,
})
setupCommandPalette({ document, t, getContext: commandContext, commands })
onboarding = setupOnboarding({
  byId, state, t, locale: () => i18n.locale, projects, selectedPage, selectedBox,
  openImage, releaseImage: releasePageImage, status, textOverflows,
  executeCommand: (id) => {
    const command = commands.find((entry) => entry.id === id)
    const context = commandContext()
    if (command?.when(context)) return command.run(context) ?? true
    status(t("learn.commandUnavailable"), true)
    return false
  },
})

productionWorkspace = setupProduction({
  ...shared, projects, translation, translationMemory, usageLedger, exportUi, ocr, qaReview,
  importPages, openImage, replaceScan, releasePageImage, selectPage, selectBox, textLayerLocked,
  commitLiveForm: commitLiveFormCheckpoint, pageThumbnailSrc, hasOcr: () => nativeReady && nativeLanguages.length > 0,
  resourceBudget,
  clearCaches: () => {
    const res = resourceBudget.clearGeneratedCaches({ confirm: true })
    const count = (res.thumbnailsCleared ?? 0) + (res.analysisCleared ?? 0)
    diagnosticLog.record("cache_cleared", { count })
    return count
  },
  getDiagnosticEvents: () => diagnosticLog.entries(),
  getProjectHealth: getProjectHealthSnapshot,
  getProjectRevision: () => projects.revision,
  getQueueSnapshot: (filter) => queueMonitor.snapshot(filter),
  getContinuityBoard: syncContinuityBoard,
  getRecipeTimeline: getCurrentRecipeTimeline,
  getNativeCapabilities: () => (nativeReady ? cachedNativeCaps : null),
  appVersion: APP_VERSION,
  pixelCache,
  getAvailableCapabilities: () => [
    "autofit",
    "cleanup",
    ...(nativeReady ? ["native-worker"] : []),
    ...(nativeReady && nativeLanguages.length > 0 ? ["ocr"] : []),
  ],
  toggleCleanlinessOverlay,
  textOverflows,
})
updates.start()
