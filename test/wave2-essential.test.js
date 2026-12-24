import assert from "node:assert/strict"
import test from "node:test"
import { evaluateChapterReadiness, filterReadinessFindings, READINESS_LEVELS } from "../src/readiness.js"
import { createQueueMonitor, explainJobError } from "../src/queue-monitor.js"
import {
  compareNaturalFileNames,
  createImportSessionStore,
  inspectSourceBatch,
  reorderImportItems,
  selectedImportFiles,
  toggleImportItem,
} from "../src/source-import.js"
import {
  buildSafeRepairedCopy,
  compareRecoverySnapshots,
  createSaveHealthTracker,
  diagnoseProjectBlob,
  inspectPageSourceIntegrity,
} from "../src/project-health.js"
import {
  filterNavigatorPages,
  findNextUnresolvedPage,
  selectNavigatorRange,
  virtualWindow,
} from "../src/chapter-navigator.js"
import {
  applyScopedChangePreview,
  buildScopedChangePreview,
  setScopedRowExcluded,
} from "../src/scoped-preview.js"
import {
  applyOcrCorrections,
  buildOcrReviewLedger,
  preserveManualTextOnOcrRerun,
} from "../src/ocr-review.js"
import {
  applyDeltaResolutions,
  buildTranslationDelta,
  exportUnresolvedDelta,
  selectBulkDeltaAccept,
} from "../src/translation-delta.js"
import { defaultLayers, setLayerLocked } from "../src/layers.js"
import { projectSettingIds, writeProject } from "../src/project.js"

function pngBytes(tag = 1) {
  return new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, tag, 1, 2, 3, 4])
}

function makePage(id, name, extra = {}) {
  return {
    id,
    name,
    image: { naturalWidth: 800, naturalHeight: 1200 },
    originalImage: { naturalWidth: 800, naturalHeight: 1200 },
    file: new File([pngBytes(1)], name, { type: "image/png" }),
    boxes: [],
    unplaced: [],
    retouchStrokes: [],
    layers: defaultLayers(),
    ...extra,
  }
}

test("E01: evaluateChapterReadiness separates blockers, warnings, and unknown (incomplete cleanup != PASS)", () => {
  const pages = [
    makePage("p1", "01.png", {
      boxes: [
        { id: "b1", text: "Hello", x: 0.1, y: 0.1, w: 0.2, h: 0.1, size: 24, font: "MissingFont", cleanup: true },
      ],
    }),
    makePage("p2", "02.png", {
      originalImage: null,
      file: null,
      unplaced: [{ id: "u1", text: "Pending line" }],
      boxes: [
        { id: "b2", text: "Low OCR", x: 0.1, y: 0.1, w: 0.2, h: 0.1, size: 24, font: "Arial", ocrConfidence: 42 },
      ],
    }),
    makePage("p3", "03.png", {
      boxes: [
        { id: "b3", text: "Overlap A", x: 0.1, y: 0.1, w: 0.3, h: 0.2, size: 24, font: "Arial" },
        { id: "b4", text: "Overlap B", x: 0.12, y: 0.12, w: 0.3, h: 0.2, size: 24, font: "Arial" },
      ],
    }),
    makePage("p4", "04.png", { translationJob: { state: "error", error: "503" } }),
    makePage("p5", "05.png", { boxes: [{ id: "b5", text: "Clean", x: 0.2, y: 0.2, w: 0.2, h: 0.1, size: 24, font: "Arial", ocrConfidence: 95 }] }),
  ]

  const report = evaluateChapterReadiness(pages, {
    overflowFn: (_page, box) => box.id === "b1",
    cleanupCoverageByPageId: new Map([["p1", { incomplete: true }]]),
  })

  assert.equal(report.pageCount, 5)
  assert.equal(report.canExportWithoutOverride, false)
  assert.equal(report.pages[0].steps.overflow, READINESS_LEVELS.BLOCKER)
  assert.equal(report.pages[0].steps.mask, READINESS_LEVELS.UNKNOWN)
  assert.equal(report.pages[1].steps.source, READINESS_LEVELS.UNKNOWN)
  assert.equal(report.pages[1].steps.ocr, READINESS_LEVELS.WARNING)
  assert.equal(report.pages[1].steps.unplaced, READINESS_LEVELS.WARNING)
  assert.equal(report.pages[2].steps.order, READINESS_LEVELS.WARNING)
  assert.equal(report.pages[3].steps.export, READINESS_LEVELS.BLOCKER)
  assert.equal(report.pages[4].overall, READINESS_LEVELS.READY)

  // Untouched Nixio page (image + file, no originalImage yet) must report source READY, not UNKNOWN
  const untouched = makePage("p6", "06.png", { originalImage: null, boxes: [{ id: "b6", text: "OK", x: 0.2, y: 0.2, w: 0.2, h: 0.1, size: 24, font: "Arial", ocrConfidence: 95 }] })
  const untouchedReport = evaluateChapterReadiness([untouched], { overflowFn: () => false })
  assert.equal(untouchedReport.pages[0].steps.source, READINESS_LEVELS.READY)
  assert.equal(untouchedReport.pages[0].overall, READINESS_LEVELS.READY)

  const blockersOnly = filterReadinessFindings(report, { level: "blockers" })
  assert.ok(blockersOnly.total >= 2)
  assert.equal(blockersOnly.items.every((f) => f.level === READINESS_LEVELS.BLOCKER), true)
})

test("E02: queue-monitor computes ETA only after >=2 samples, isolates cancel, and retries only failed pages", async () => {
  let clock = 1000
  const monitor = createQueueMonitor({ now: () => clock })
  let cancelledId = null
  const jobId = monitor.register({
    kind: "translate-chapter",
    stage: "Dịch trang",
    projectId: "proj-1",
    snapshotRevision: 5,
    pageIds: ["p1", "p2", "p3"],
    onCancel: async (id) => { cancelledId = id },
  })
  const jobB = monitor.register({
    kind: "file-export",
    stage: "Xuất ZIP",
    projectId: "proj-1",
    snapshotRevision: 5,
    pageIds: ["p1"],
  })

  monitor.start(jobId)
  monitor.recordStep(jobId, { pageId: "p1", status: "done", durationMs: 2000 })
  // Only 1 sample -> ETA must stay null
  assert.equal(monitor.get(jobId).etaSeconds, null)
  clock += 2000
  monitor.recordStep(jobId, { pageId: "p2", status: "failed", errorCode: "WORKER_CRASHED" })
  monitor.fail(jobId, "WORKER_CRASHED")
  assert.match(explainJobError("WORKER_CRASHED"), /Tiến trình/)

  // Stale revision rejected
  assert.equal(monitor.planFailedRetry(jobId, { projectId: "proj-1", currentRevision: 6 }).code, "STALE_REVISION")
  // Matching revision retries ONLY failed/unstarted pages, never completed p1
  const retry = monitor.planFailedRetry(jobId, { projectId: "proj-1", currentRevision: 5 })
  assert.equal(retry.ok, true)
  assert.deepEqual(retry.skippedDonePageIds, ["p1"])
  assert.deepEqual(retry.pageIds, ["p2", "p3"])

  // Cancelling jobB does not disturb anything else and never flips to done
  monitor.start(jobB)
  assert.equal(await monitor.cancel(jobB), true)
  assert.equal(monitor.get(jobB).state, "cancelled")
  assert.equal(monitor.complete(jobB), false)
  assert.equal(cancelledId, null)
})

test("E03: source-import natural sorts, fingerprints duplicates, rejects corrupt/oversize, and isolates opaque sessions", async () => {
  assert.deepEqual(
    ["page 10.png", "page 2.png", "page 1.png"].sort(compareNaturalFileNames),
    ["page 1.png", "page 2.png", "page 10.png"],
  )
  const f1 = new File([pngBytes(1)], "ch1_10.png", { type: "image/png" })
  const f2 = new File([pngBytes(2)], "ch1_2.png", { type: "image/png" })
  const dupBytes = new File([pngBytes(2)], "ch1_2_copy.png", { type: "image/png" })
  const bad = new File([new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11])], "broken.png", { type: "image/png" })
  const plan = await inspectSourceBatch([f1, f2, dupBytes, bad], { existingPageCount: 48, maxPages: 50 })

  assert.equal(plan.items[0].name, "broken.png")
  assert.equal(plan.items[0].valid, false)
  assert.equal(plan.items[1].name, "ch1_2.png")
  assert.equal(plan.items[2].name, "ch1_2_copy.png")
  assert.equal(plan.items[2].duplicateContent, true)
  assert.equal(plan.items[3].name, "ch1_10.png")
  assert.equal(plan.invalidCount, 1)
  // Only 2 remaining slots out of 50 -> 3rd valid file is excluded by limit
  assert.equal(plan.includedCount, 2)

  const toggled = toggleImportItem(plan.items, plan.items[2].id, false, 2)
  const reordered = reorderImportItems(toggled, 1, 3)
  assert.equal(selectedImportFiles(reordered).length, 1)

  const sessions = createImportSessionStore()
  const sid = sessions.create("proj-A", plan)
  assert.equal(sessions.inspect(sid, "proj-A").ok, true)
  assert.equal(sessions.inspect(sid, "proj-B").code, "OUT_OF_SCOPE")
  sessions.dispose(sid)
  assert.equal(sessions.inspect(sid, "proj-A").code, "NOT_AVAILABLE")
})

test("E04 & E13: project-health detects source integrity, late save race, recovery relation, and corrupt blob repair", async () => {
  const integrity = inspectPageSourceIntegrity([
    makePage("p1", "01.png"),
    makePage("p2", "02.png", { originalImage: null, file: null }),
  ])
  assert.equal(integrity.pages[0].status, "source-intact")
  assert.equal(integrity.pages[1].status, "preview-only")

  const tracker = createSaveHealthTracker()
  tracker.syncSession({ projectId: "proj-1", generation: 1, revision: 3 })
  // Late write from revision 2 cannot mark revision 3 saved
  assert.equal(tracker.markVerified({ projectId: "proj-1", generation: 1, revision: 2 }), false)
  assert.equal(tracker.status().dirty, true)
  assert.equal(tracker.markVerified({ projectId: "proj-1", generation: 1, revision: 3 }, { backupKept: true }), true)
  assert.equal(tracker.status().state, "backup-kept")
  assert.equal(tracker.status().dirty, false)
  assert.equal(tracker.status().chatPersistenceSeparate, true)

  const compared = compareRecoverySnapshots([
    { id: "s1", projectId: "proj-1", generation: 1, revision: 4 },
    { id: "s2", projectId: "proj-2", generation: 1, revision: 1 },
  ], { projectId: "proj-1", generation: 1, revision: 3 })
  assert.equal(compared[0].relation, "newer-than-current")
  assert.equal(compared[0].recommendedAction, "open-as-copy")
  assert.equal(compared[1].relation, "different-project")

  const badDiag = await diagnoseProjectBlob(new Blob(["NOT_A_PROJECT"]))
  assert.equal(badDiag.valid, false)

  const goodBlob = writeProject({
    projectId: crypto.randomUUID(),
    pages: [makePage("p1", "01.png")],
    settings: Object.fromEntries(projectSettingIds.map((id) => [id, ""])),
    queue: [],
    currentPage: 0,
    fit: true,
  })
  const goodDiag = await diagnoseProjectBlob(goodBlob)
  assert.equal(goodDiag.valid, true)
  assert.equal(goodDiag.pageCount, 1)
  const repaired = await buildSafeRepairedCopy(goodBlob)
  assert.equal(repaired.ok, true)
  assert.equal(repaired.keptPages, 1)
})

test("E05: chapter-navigator filters non-destructively, virtualizes 50+ pages, and jumps to unresolved", () => {
  const pages = Array.from({ length: 50 }, (_, i) => makePage(`p${i + 1}`, `Ch1_${String(i + 1).padStart(2, "0")}.png`, {
    boxes: i % 5 === 0 ? [] : [{ id: `b${i}`, text: "Ok" }],
    unplaced: i === 12 ? [{ id: "u1", text: "Missing" }] : [],
  }))
  const beforeOrder = pages.map((p) => p.id)
  const qaOnly = filterNavigatorPages(pages, { statusFilter: "qa" })
  assert.equal(qaOnly.length, 1)
  assert.equal(qaOnly[0].pageIndex, 13)
  assert.deepEqual(pages.map((p) => p.id), beforeOrder, "filtering never mutates underlying page order")

  const byNum = filterNavigatorPages(pages, { query: "25" })
  assert.equal(byNum.some((e) => e.pageIndex === 25), true)

  const win = virtualWindow(50, { scrollTop: 520, viewportHeight: 300, itemHeight: 52, overscan: 2 })
  assert.ok(win.start >= 8 && win.end <= 20)
  assert.equal(win.totalHeight, 2600)

  const next = findNextUnresolvedPage(pages, "p1")
  assert.equal(next.pageIndex, 6)
  const range = selectNavigatorRange(filterNavigatorPages(pages), "p2", "p5")
  assert.deepEqual(range, ["p2", "p3", "p4", "p5"])
})

test("E06: scoped-preview respects locked layers, preserved Keep/manual decisions, exclusions, conflicts, and single Undo", () => {
  const p1 = makePage("p1", "01.png", {
    boxes: [
      { id: "b1", text: "One", font: "Arial", size: 20 },
      { id: "b2", text: "Keep me", font: "Arial", size: 20 },
      { id: "b3", text: "Exclude me", font: "Arial", size: 20 },
    ],
  })
  const p2 = makePage("p2", "02.png", {
    boxes: [{ id: "b4", text: "Locked page", font: "Arial", size: 20 }],
  })
  setLayerLocked(p2.layers.find((l) => l.kind === "text"), true)

  let preview = buildScopedChangePreview([p1, p2], {
    projectId: "proj-1",
    revision: 1,
    scope: "all",
    operation: "replace-font",
    params: { fromFont: "Arial", toFont: "Mali" },
    protectedBoxDecisions: { b2: "keep" },
  })
  assert.equal(preview.totalMatching, 2) // b1 and b3; b2 preserved, b4 locked
  assert.equal(preview.blockedCount, 2)

  preview = setScopedRowExcluded(preview, "p1:b3", true)
  // User modifies b1 after preview -> conflict must prevent overwriting
  p1.boxes[0].font = "Georgia"
  let checkpoints = 0
  const conflicted = applyScopedChangePreview([p1, p2], preview, { projectId: "proj-1", checkpoint: () => checkpoints++ })
  assert.equal(conflicted.applied, 0)
  assert.equal(conflicted.conflicts.length, 1)
  assert.equal(checkpoints, 0)

  // Rebuild preview and apply cleanly in one checkpoint
  const fresh = buildScopedChangePreview([p1, p2], {
    projectId: "proj-1",
    revision: 2,
    scope: "selected",
    selectedPageIds: new Set(["p1"]),
    operation: "clamp-size",
    params: { min: 24, max: 30 },
    protectedBoxDecisions: { b2: "keep" },
  })
  const applied = applyScopedChangePreview([p1, p2], fresh, { projectId: "proj-1", checkpoint: () => checkpoints++ })
  assert.equal(applied.ok, true)
  assert.equal(applied.applied, 2)
  assert.equal(checkpoints, 1)
  assert.equal(p1.boxes[0].size, 24)
  assert.equal(p1.boxes[1].size, 20, "Keep decision box untouched")
})

test("E07: ocr-review tracks unknown confidence, invalidates translationStamp on source edit, and preserves manual rerun text", () => {
  const page = makePage("p1", "01.png", {
    boxes: [
      { id: "b1", text: "剣", x: 0.1, y: 0.1, w: 0.2, h: 0.1, ocrConfidence: 55, translationStamp: { source: "剣", signature: "s1" } },
      { id: "b2", text: "Manual", x: 0.4, y: 0.1, w: 0.2, h: 0.1 },
    ],
  })
  const ledger = buildOcrReviewLedger([page], { glossary: "剣 = Kiếm" })
  assert.equal(ledger.counts.lowConfidence, 1)
  assert.equal(ledger.counts.unknownConfidence, 1)
  assert.equal(ledger.items[0].suggestions[0].target, "Kiếm")

  let checkpoints = 0
  const applied = applyOcrCorrections(page, [{ boxId: "b1", sourceText: "魔剣", updateBoxText: true }], { checkpoint: () => checkpoints++ })
  assert.equal(applied.ok, true)
  assert.equal(applied.applied, 1)
  assert.equal(checkpoints, 1)
  assert.equal(page.boxes[0].translationStamp, undefined)
  assert.equal(page.boxes[0].ocrManualEdited, true)

  const rerun = preserveManualTextOnOcrRerun(page.boxes, [{ boxId: "b1", text: "OCR overwrite" }, { boxId: "b2", text: "Fresh" }])
  assert.equal(rerun[0].text, "魔剣")
  assert.equal(rerun[0].preservedManual, true)
  assert.equal(rerun[1].text, "Fresh")
})

test("E08: translation-delta detects glossary/source changes, preserves #224 Keep/manual during bulk accept, and exports unresolved", () => {
  const page = makePage("p1", "01.png", {
    boxes: [
      {
        id: "b1",
        text: "Bản sửa tay",
        script: { source: "こんにちは", speaker: "A", notes: "giữ xưng hô", status: "manual" },
      },
      {
        id: "b2",
        text: "Cũ",
        script: { source: "剣", speaker: "B", notes: "note riêng", status: "translated" },
        translationStamp: { source: "剣", glossaryHash: "old-hash" },
      },
      {
        id: "b3",
        text: "Mờ",
        script: { source: "ありがとう", speaker: "C", notes: "", status: "draft" },
      },
    ],
  })
  const incomingByBoxId = {
    b1: { source: "こんにちは", text: "Bulk override" },
    b2: { source: "剣", text: "Kiếm mới" },
    b3: { source: "ありがとう", text: "Cảm ơn (fuzzy)", fuzzy: true },
  }
  const delta = buildTranslationDelta([page], {
    settings: { glossary: "剣 = Kiếm mới" },
    incomingByBoxId,
    decisionsByBoxId: { b1: "keep" },
  })
  assert.equal(delta.counts["manual-kept"], 1)
  assert.equal(delta.counts["changed-glossary"], 1)
  assert.equal(delta.counts.new, 1)

  const bulk = selectBulkDeltaAccept(delta.rows, { b1: "keep" })
  assert.equal(bulk.accepted, 1)
  assert.equal(bulk.preserved, 1)
  assert.equal(bulk.skippedFuzzy, 1)
  assert.equal(bulk.decisions.b1, "keep")
  assert.equal(bulk.decisions.b2, "accept-proposed")

  let checkpoints = 0
  const result = applyDeltaResolutions([page], delta.rows, bulk.decisions, { checkpoint: () => checkpoints++ })
  assert.equal(result.applied, 1)
  assert.equal(checkpoints, 1)
  assert.equal(page.boxes[0].text, "Bản sửa tay")
  assert.equal(page.boxes[1].text, "Kiếm mới")
  assert.equal(page.boxes[1].script.notes, "note riêng")

  const csv = exportUnresolvedDelta(delta, "csv")
  assert.match(csv, /^pageIndex,pageName,boxId/)

  // Regression: bulk accept preserves object-form manualText decisions (#224) and real translationStamp terms
  const p2 = makePage("p2", "02.png", {
    boxes: [{
      id: "m1",
      text: "Tay cũ",
      script: { source: "剣", speaker: "A", notes: "", status: "translated" },
      translationStamp: { hash: "h1", source: "剣", output: "Tay cũ", terms: [{ source: "剣", target: "Kiếm cũ" }] },
    }],
  })
  const d2 = buildTranslationDelta([p2], {
    settings: { glossary: "剣 = Kiếm mới" },
    incomingByBoxId: { m1: { source: "剣", text: "Kiếm mới" } },
  })
  assert.equal(d2.rows[0].state, "changed-glossary")
  const preservedObj = selectBulkDeltaAccept(d2.rows, { m1: { manualText: "Tự viết riêng" } })
  assert.equal(preservedObj.preserved, 1)
  assert.deepEqual(preservedObj.decisions.m1, { manualText: "Tự viết riêng" })
})

test("Second-pass regressions (E01/E04/E06/E08): tuple glossary stamps, scoped-preview project.js parity, truncated & v5 comic salvage, strict readiness", async () => {
  const { recordBoxTranslation } = await import("../src/incremental-translation.js")
  const { writeProject, readProject, projectSettingIds } = await import("../src/project.js")

  // 1. E08: real recordBoxTranslation() tuple terms classify as approved (not false changed-glossary) and empty script.source falls back cleanly
  const settings = { source: "Japanese", target: "Vietnamese", glossary: "師匠 = Sư phụ", notes: "" }
  const pDelta = makePage("pd", "01.png", {
    boxes: [{ id: "b1", text: "Sư phụ ơi!", script: { source: "", speaker: "", notes: "", status: "translated" } }],
  })
  recordBoxTranslation(pDelta.boxes[0], { source: "師匠！", settings, page: pDelta })
  const freshDelta = buildTranslationDelta([pDelta], { settings })
  assert.equal(freshDelta.rows[0].state, "approved")
  assert.equal(freshDelta.rows[0].source, "師匠！")

  // Accepting a proposed translation settles subsequent delta checks to approved
  pDelta.boxes[0].translationStamp.glossaryHash = "old"
  const staleDelta = buildTranslationDelta([pDelta], {
    settings,
    incomingByBoxId: { b1: { source: "師匠！", text: "Sư phụ!" } },
  })
  assert.equal(staleDelta.rows[0].state, "changed-glossary")
  const appliedDelta = applyDeltaResolutions([pDelta], staleDelta.rows, { b1: "accept-proposed" }, { settings })
  assert.equal(appliedDelta.applied, 1)
  const settledDelta = buildTranslationDelta([pDelta], { settings })
  assert.equal(settledDelta.rows[0].state, "approved")

  // 2. E06: scoped-preview aligns with src/project.js schema (produces savable .khungthoai)
  const pScoped = makePage("ps", "01.png", {
    file: new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], "01.png", { type: "image/png" }),
    boxes: [{
      id: "sb1", text: "Hello", x: 0.1, y: 0.1, w: 0.3, h: 0.12,
      size: 24, font: "Arial", color: "#111111", align: "center", rotation: 0, fill: true,
    }],
  })
  const scopedPid = crypto.randomUUID()
  const prev = buildScopedChangePreview([pScoped], {
    projectId: scopedPid,
    revision: 1,
    scope: "all",
    operation: "apply-preset",
    params: {
      style: {
        cleanup: true,
        cleanupMode: "content-aware",
        fillShape: "speech",
        warp: "arcDown",
        warpAmount: 80,
        shadowBlur: 35,
        tailX: -18,
        tailY: 95,
      },
    },
  })
  assert.equal(prev.rows.length, 1)
  const applyScopedRes = applyScopedChangePreview([pScoped], prev, { projectId: scopedPid, currentRevision: 1 })
  assert.equal(applyScopedRes.ok, true)
  assert.equal(applyScopedRes.applied, 1)
  assert.equal(pScoped.boxes[0].cleanupMode, "content-aware")
  assert.equal(pScoped.boxes[0].fillShape, "speech")
  assert.equal(pScoped.boxes[0].warp, "arcDown")
  assert.equal(pScoped.boxes[0].warpAmount, 50)
  assert.equal(pScoped.boxes[0].shadowBlur, 24)
  assert.equal(pScoped.boxes[0].tailX, -18)
  assert.equal(pScoped.boxes[0].tailY, 95)
  const savedBlob = writeProject({
    projectId: crypto.randomUUID(),
    pages: [pScoped],
    queue: [],
    settings: Object.fromEntries(projectSettingIds.map((id) => [id, ""])),
    currentPage: 0,
    fit: true,
  })
  const reopened = await readProject(savedBlob)
  assert.equal(reopened.pages[0].boxes[0].fillShape, "speech")

  // 3. E04/E13: diagnoseProjectBlob + buildSafeRepairedCopy handle truncated archives & v5 comicLayout panel artwork
  const pngA = new File([new Uint8Array(64).fill(1)], "01.png", { type: "image/png" })
  const panelArt = new File([new Uint8Array(48).fill(2)], "panel.png", { type: "image/png" })
  const pngB = new File([new Uint8Array(64).fill(3)], "02.png", { type: "image/png" })
  const validComic = writeProject({
    projectId: crypto.randomUUID(),
    pages: [
      {
        name: "01.png", file: pngA, boxes: [], unplaced: [],
        comicLayout: {
          width: 1200,
          height: 1800,
          panels: [{ x: 60, y: 60, width: 1080, height: 800, zoom: 1, panX: 0.5, panY: 0.5, artwork: panelArt }],
        },
      },
      { name: "02.png", file: pngB, boxes: [], unplaced: [] },
    ],
    queue: [],
    settings: Object.fromEntries(projectSettingIds.map((id) => [id, ""])),
    currentPage: 0,
    fit: true,
  })
  const validDiag = await diagnoseProjectBlob(validComic)
  assert.equal(validDiag.valid, true)
  assert.equal(validDiag.issues.length, 0)
  // Truncate page 2 bytes -> buildSafeRepairedCopy salvages page 1 + its panel artwork cleanly without throwing
  const truncated = validComic.slice(0, validComic.size - 20)
  const repaired = await buildSafeRepairedCopy(truncated)
  assert.equal(repaired.ok, true)
  assert.equal(repaired.keptPages, 1)
  assert.equal(repaired.droppedPages, 1)
  const salvagedRead = await readProject(repaired.file)
  assert.equal(salvagedRead.pages.length, 1)
  assert.equal(salvagedRead.pages[0].comicLayout.panels[0].artwork.size, 48)

  // 4. E01: empty box.font is a blocker, partial OCR is UNKNOWN, and open QA warnings block canExportWithoutOverride
  const pReady = makePage("pr", "01.png", {
    file: pngA,
    boxes: [
      { id: "rb1", text: "日本語が残っている", x: 0.1, y: 0.1, w: 0.3, h: 0.1, size: 22, font: "", ocrConfidence: 95 },
      { id: "rb2", text: "Xin chào", x: 0.1, y: 0.3, w: 0.3, h: 0.1, size: 22, font: "Arial" },
    ],
  })
  const rReport = evaluateChapterReadiness([pReady], {
    settings: { source: "Japanese", target: "Vietnamese" },
    overflowFn: () => false,
  })
  assert.equal(rReport.pages[0].steps.fonts, "blocker")
  assert.equal(rReport.pages[0].steps.ocr, "unknown")
  assert.equal(rReport.canExportWithoutOverride, false)
  // Even with valid fonts and measured OCR, untranslated source QA warning blocks canExportWithoutOverride
  pReady.boxes[0].font = "Arial"
  pReady.boxes[1].ocrConfidence = 95
  const qaBlockReport = evaluateChapterReadiness([pReady], {
    settings: { source: "Japanese", target: "Vietnamese" },
    overflowFn: () => false,
    fontAudit: { entries: [], fallback: [], loading: [] },
  })
  assert.equal(qaBlockReport.counts.blockers, 0)
  assert.equal(qaBlockReport.canExportWithoutOverride, false)
})
