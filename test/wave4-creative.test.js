import assert from "node:assert/strict"
import test from "node:test"
import { applyLetteringVariant, generateLetteringVariants } from "../src/lettering-lab.js"
import { addBeatMarker, analyzeVisualRhythm, reorderBeatMarkersForPages } from "../src/rhythm-map.js"
import { exportVoiceCardsJson, lintDialogueVoice, parseVoiceCardsJson } from "../src/voice-studio.js"
import { applySfxTreatment, generateSfxTreatments } from "../src/sfx-composer.js"
import { applyBalloonTailProposal, proposeBalloonTail } from "../src/balloon-assistant.js"
import { buildReaderProofSequence, createReaderProofController } from "../src/reader-proof.js"
import { buildCleanlinessSpectrum, isCleanlinessOverlayStale } from "../src/cleanliness-overlay.js"
import {
  applyBlueprintPlan,
  extractStyleBlueprint,
  parseStyleBlueprint,
  planBlueprintApplication,
  serializeStyleBlueprint,
} from "../src/style-blueprint.js"
import { createContinuityBoard } from "../src/continuity-board.js"
import { createLayoutSandbox } from "../src/layout-sandbox.js"
import { buildAltTextSidecar, evaluateAccessibilityProof } from "../src/accessibility-proof.js"
import { buildRecipeTimeline, dryRunRecipeTimeline, exportSafeRecipeTimeline } from "../src/recipe-replay.js"
import { defaultLayers, setLayerLocked } from "../src/layers.js"
import { FONT_STATES } from "../src/fonts.js"

function makePage(id, name, width = 800, height = 1200, boxes = []) {
  return {
    id,
    name,
    image: { naturalWidth: width, naturalHeight: height },
    boxes,
    unplaced: [],
    retouchStrokes: [],
    layers: defaultLayers(),
  }
}

test("N01: lettering-lab generates 4 variants without mutating text/live page and applies chosen subset in 1 Undo", () => {
  const page = makePage("p1", "01.png", 800, 1200, [
    { id: "b1", text: "Xin chào Việt Nam 🔥", x: 0.1, y: 0.1, w: 0.3, h: 0.12, size: 28, font: "Baloo 2", lineHeight: 1.15 },
    { id: "b2", text: "こんにちは", x: 0.5, y: 0.2, w: 0.2, h: 0.3, size: 26, font: "Arial", vertical: true },
  ])
  const lab = generateLetteringVariants(page, ["b1", "b2"], {
    projectId: "proj-1",
    revision: 4,
    overflowFn: (_p, b) => b.size > 26,
  })
  assert.equal(lab.ok, true)
  assert.equal(lab.variants.length, 4)
  assert.equal(lab.variants[0].heuristicNote, "suggestion-only")
  assert.equal(page.boxes[0].size, 28, "preview must never mutate live box")

  // Stale revision rejected
  assert.equal(applyLetteringVariant(page, lab, "compact-fit", { currentRevision: 5 }).code, "STALE_REVISION")

  // Apply only to b1 in one Undo
  let checkpoints = 0
  const applied = applyLetteringVariant(page, lab, "compact-fit", {
    boxIds: ["b1"],
    currentRevision: 4,
    checkpoint: () => checkpoints++,
  })
  assert.equal(applied.ok, true)
  assert.equal(applied.applied, 1)
  assert.equal(checkpoints, 1)
  assert.equal(page.boxes[0].text, "Xin chào Việt Nam 🔥", "dialogue text never altered")
  assert.ok(page.boxes[0].size < 28)
  assert.equal(page.boxes[1].size, 26)
})

test("N02: rhythm-map analyzes webtoon density/gutters/slice-crossings and persists reordered markers", () => {
  const p1 = makePage("p1", "01.png", 800, 4800, [
    { id: "b1", text: "Dialogue right across slice cut at 1600px", x: 0.1, y: 0.31, w: 0.4, h: 0.06 },
  ])
  const p2 = makePage("p2", "02.png", 800, 2400, [])
  let markers = addBeatMarker([], { pageId: "p1", y: 0.5, label: "Reveal", kind: "scene" })
  markers = addBeatMarker(markers, { pageId: "p2", y: 0.2, label: "Pause", kind: "pause" })

  const report = analyzeVisualRhythm([p1, p2], { profileId: "webtoon-canvas", markers })
  assert.equal(report.pageCount, 2)
  assert.equal(report.pages[0].sliceCuts.some((c) => c.crossesBox), true)
  assert.equal(report.pages[0].spacingProposals.some((p) => p.kind === "slice-crosses-dialogue" && p.draftOnly), true)
  assert.match(report.disclaimer, /does not infer narrative emotion/i)

  const reordered = reorderBeatMarkersForPages(markers, ["p2", "p1"])
  assert.equal(reordered[0].pageId, "p2")
})

test("N03: voice-studio lints character cards with quote evidence, exceptions, ambiguous alias, and explicit unknown speaker", () => {
  const cards = [
    { canonical: "Kenji", aliases: "Ken, Sư huynh", sourceLanguage: "Japanese", targetLanguage: "Vietnamese", preferredPronouns: "ta, ngươi", forbiddenPronouns: "tôi, mày", allowedExceptions: "nói đùa" },
    { canonical: "Kenta", aliases: "Ken", sourceLanguage: "Japanese", targetLanguage: "Vietnamese", preferredPronouns: "tớ" },
    { canonical: "EnglishOnly", sourceLanguage: "Korean", targetLanguage: "English", preferredPronouns: "I" },
  ]
  const json = exportVoiceCardsJson(cards)
  const roundtrip = parseVoiceCardsJson(json)
  assert.equal(roundtrip.length, 3)

  const page = makePage("p1", "01.png", 800, 1200, [
    { id: "b1", text: "Này mày đứng lại!", script: { speaker: "Kenji" } },
    { id: "b2", text: "Nói đùa thôi mà mày!", script: { speaker: "Kenji" } }, // allowed exception
    { id: "b3", text: "Ai đây?", script: { speaker: "Ken" } }, // ambiguous alias
    { id: "b4", text: "Không rõ ai nói" }, // unknown speaker
  ])
  const lint = lintDialogueVoice([page], roundtrip, { sourceLanguage: "Japanese", targetLanguage: "Vietnamese" })
  assert.equal(lint.languageSkippedCards, 1)
  assert.equal(lint.findingCount, 2) // forbidden-pronoun on b1 + ambiguous-alias on b3; b2 skipped by exception
  assert.equal(lint.unknownSpeakerCount, 1)
  assert.equal(lint.unknownSpeakerLines[0].speaker, "unknown")
})

test("N04: sfx-composer builds non-destructive treatments keeping PSD editable semantics and lock checks", () => {
  const page = makePage("p1", "01.png", 800, 1200, [
    { id: "s1", text: "BÙM CHÍU RẦM RỘ", x: 0.2, y: 0.2, w: 0.3, h: 0.15, font: "MissingFont", size: 32 },
  ])
  const res = generateSfxTreatments(page, page.boxes[0], {
    emphasis: "explosive",
    darkBackground: true,
    statusFn: () => ({ state: FONT_STATES.MISSING, fallback: true }),
  })
  assert.equal(res.ok, true)
  assert.equal(res.treatments.length, 3)
  assert.equal(res.fontDisabled, true)
  assert.equal(res.treatments[0].psdEditablePreserved, true)

  let checkpoints = 0
  assert.equal(applySfxTreatment(page, "s1", res.treatments[0], { applyLineBreaks: true, checkpoint: () => checkpoints++ }).ok, true)
  assert.equal(checkpoints, 1)
  assert.equal(page.boxes[0].warp, "arc")
  assert.equal(page.boxes[0].text, "BÙM CHÍU\nRẦM RỘ")

  setLayerLocked(page.layers.find((l) => l.kind === "text"), true)
  assert.equal(applySfxTreatment(page, "s1", res.treatments[1]).code, "LAYER_LOCKED")
})

test("N05: balloon-assistant validates anchor bounds, avoids sibling overlap, refuses missing anchor, and stays v6 compatible", () => {
  const page = makePage("p1", "01.png", 800, 1200, [
    { id: "b1", text: "Talk", x: 0.2, y: 0.1, w: 0.25, h: 0.15, fillShape: "speech", rotation: 0 },
    { id: "b2", text: "Blocker", x: 0.22, y: 0.35, w: 0.25, h: 0.15, fillShape: "rect", rotation: 0 },
    { id: "b3", text: "Shout", x: 0.6, y: 0.1, w: 0.2, h: 0.15, fillShape: "shout", rotation: 0 },
  ])
  assert.equal(proposeBalloonTail(page, page.boxes[0], null).code, "NEEDS_ANCHOR")
  assert.equal(proposeBalloonTail(page, page.boxes[0], { x: 1.4, y: 0.5 }).code, "OUT_OF_BOUNDS")
  assert.equal(proposeBalloonTail(page, page.boxes[2], { x: 0.5, y: 0.5 }).code, "UNSUPPORTED_SHAPE")

  const prop = proposeBalloonTail(page, page.boxes[0], { x: 0.32, y: 0.7 })
  assert.equal(prop.ok, true)
  assert.equal(prop.direction, "down")
  assert.equal(prop.v6Compatible, true)
  assert.equal(prop.shortenedForCollision, true)

  let checkpoints = 0
  assert.equal(applyBalloonTailProposal(page, prop, { checkpoint: () => checkpoints++ }).ok, true)
  assert.equal(checkpoints, 1)
  assert.equal(page.boxes[0].tailX, prop.proposal.tailX)
  assert.equal(page.boxes[0].tailY, prop.proposal.tailY)
})

test("N06: reader-proof follows RTL/LTR order, flags safe-area/overflow, supports reduced motion, and never mutates page", () => {
  const page = makePage("p1", "01.png", 800, 1200, [
    { id: "left", text: "Second in RTL", x: 0.02, y: 0.1, w: 0.2, h: 0.1 },
    { id: "right", text: "First in RTL", x: 0.7, y: 0.1, w: 0.2, h: 0.1 },
  ])
  const seq = buildReaderProofSequence(page, { direction: "rtl", reducedMotion: true, overflowFn: (_p, b) => b.id === "left" })
  assert.equal(seq.steps[0].boxId, "right")
  assert.equal(seq.steps[1].boxId, "left")
  assert.equal(seq.steps[0].transitionMs, 0)
  assert.ok(seq.steps[1].warnings.includes("safe-area"))
  assert.ok(seq.steps[1].warnings.includes("overflow"))

  const ctrl = createReaderProofController(seq)
  assert.equal(ctrl.play(), true)
  assert.equal(ctrl.state().current.boxId, "right")
  ctrl.next()
  assert.equal(ctrl.state().current.boxId, "left")
  ctrl.stop()
  assert.equal(ctrl.state().playing, false)
})

test("N07: cleanliness-overlay integrates qa_pixel_metrics/image_diff, marks unknown when no cleaned data, and is never exportable", async () => {
  const page = makePage("p1", "01.png", 40, 40, [
    { id: "b1", text: "Clean", x: 0.2, y: 0.2, w: 0.5, h: 0.5, cleanup: true },
  ])
  const missing = await buildCleanlinessSpectrum({ page, cleanedRgba: null, sourceRevision: 2 })
  assert.equal(missing.exportable, false)
  assert.equal(missing.incompleteCleanup, true)
  assert.equal(missing.regions[0].label, "unknown")

  const orig = new Uint8Array(40 * 40 * 4).fill(240)
  const clean = new Uint8Array(orig)
  for (let y = 10; y < 26; y++) {
    for (let x = 10; x < 26; x++) {
      const o = (y * 40 + x) * 4
      clean[o] = 120; clean[o + 1] = 120; clean[o + 2] = 120; clean[o + 3] = 255
    }
  }
  const spec = await buildCleanlinessSpectrum({
    page,
    cleanedRgba: clean,
    originalRgba: orig,
    width: 40,
    height: 40,
    sourceRevision: 2,
    nativeDeps: { native: null, worker: null },
  })
  assert.equal(spec.exportable, false)
  assert.equal(spec.regions[0].label, "seam")
  assert.ok(spec.heatmap?.data?.length > 0)
  assert.equal(isCleanlinessOverlayStale(spec, "p1", 3), true)
})

test("N08: style-blueprint derives robust width-scaled style stats without copying dialogue text or secrets", () => {
  const refPage = makePage("ref", "ref.png", 800, 1200, [
    { id: "b1", text: "Secret dialogue never copied", font: "Baloo 2", size: 24, lineHeight: 1.2, align: "center", color: "#111111", strokeWidth: 2, strokeColor: "#ffffff", bubbleFit: true },
    { id: "b2", text: "Normal", font: "Baloo 2", size: 24, lineHeight: 1.2, align: "center", color: "#111111", strokeWidth: 2, strokeColor: "#ffffff", bubbleFit: true },
    { id: "b3", text: "Outlier SFX", font: "Arial", size: 140, lineHeight: 1.0, align: "left", color: "#ff0000", strokeWidth: 8, strokeColor: "#000000", bubbleFit: false },
  ])
  const extracted = extractStyleBlueprint(refPage, null, { name: "Manga Dialogue" })
  assert.equal(extracted.ok, true)
  const json = serializeStyleBlueprint(extracted.blueprint)
  assert.equal(json.includes("Secret dialogue"), false)
  const parsed = parseStyleBlueprint(json)

  const targetPage = makePage("t1", "target.png", 1600, 2400, [
    { id: "tb1", text: "Keep target text", font: "Arial", size: 20, lineHeight: 1.15, align: "left", color: "#000000", strokeWidth: 0, strokeColor: "#ffffff", bubbleFit: false },
  ])
  const plan = planBlueprintApplication(parsed, [targetPage], { catalogueFonts: ["Baloo 2", "Arial"] })
  assert.equal(plan.ok, true)
  assert.equal(plan.changes[0].patch.size, 48, "scales proportionally from 800px ref (24px) to 1600px target (48px)")
  assert.equal(targetPage.boxes[0].size, 20, "plan does not mutate target")

  let checkpoints = 0
  assert.equal(applyBlueprintPlan([targetPage], plan, { checkpoint: () => checkpoints++ }).applied, 1)
  assert.equal(checkpoints, 1)
  assert.equal(targetPage.boxes[0].text, "Keep target text")
  assert.equal(targetPage.boxes[0].size, 48)
})

test("N09: continuity-board tracks linked chapter tags/glossary as needs-review with undoable annotations and consent gate", () => {
  const board = createContinuityBoard({ seriesId: "ser-1", sourceLanguage: "Japanese", targetLanguage: "Vietnamese" })
  board.addChapterSnapshot({
    chapterId: "ch-1",
    title: "Chapter 1",
    locale: "vi",
    tags: [{ kind: "costume", name: "Akira", value: "Red scarf", pageIndex: 2 }],
    glossary: "剣 = Kiếm",
  })
  board.addChapterSnapshot({
    chapterId: "ch-2",
    title: "Chapter 2",
    locale: "en",
    tags: [{ kind: "costume", name: "Akira", value: "Blue scarf", pageIndex: 4 }],
    glossary: "剣 = Đao",
  })
  const ann = board.addAnnotation({ chapterId: "ch-2", pageIndex: 4, text: "Check scarf color in panel 3" })
  assert.equal(ann.ok, true)
  assert.equal(board.deleteAnnotation(ann.annotation.id), true)
  assert.equal(board.undoDeleteAnnotation(), true)

  const report = board.inspect({ expectedLocale: "vi" })
  assert.equal(report.ok, true)
  assert.equal(report.externalCallsSent, 0)
  assert.equal(report.discrepancies.some((d) => d.kind === "conflicting-tag" && d.status === "needs-review"), true)
  assert.equal(report.discrepancies.some((d) => d.kind === "glossary-drift"), true)
  assert.equal(report.discrepancies.some((d) => d.kind === "locale-mismatch"), true)
  assert.equal(board.prepareVisionCropRequest({ cropConsent: false }).code, "CONSENT_REQUIRED")

  board.detachSeries()
  assert.equal(board.inspect().code, "SERIES_DETACHED")
})

test("N10: layout-sandbox tests 3 strategies without duplicating artwork, detects conflicts, and disposes cleanly", () => {
  const sharedImage = { naturalWidth: 800, naturalHeight: 1200 }
  const page = makePage("p1", "01.png", 800, 1200, [
    { id: "b1", text: "Overflowing box", x: 0.1, y: 0.1, w: 0.25, h: 0.12, size: 30, font: "Arial", lineHeight: 1.2 },
    { id: "b2", text: "Colliding box", x: 0.12, y: 0.12, w: 0.25, h: 0.12, size: 22, font: "Arial", lineHeight: 1.15 },
  ])
  page.image = sharedImage

  const sandbox = createLayoutSandbox([page], {
    projectId: "proj-1",
    pageId: "p1",
    baseRevision: 7,
    overflowFn: (_p, b) => b.size > 24,
  })
  assert.equal(sandbox.ok, true)
  const scenarios = sandbox.getScenarios()
  assert.equal(scenarios.length, 3)
  assert.equal(scenarios.find((s) => s.scenarioId === "tight-fit").delta.overflowDelta, -1)
  assert.equal(scenarios.find((s) => s.scenarioId === "resolve-collisions").delta.collisionDelta, -1)

  // Stale revision rejected
  assert.equal(sandbox.applyScenario([page], "tight-fit", { currentRevision: 8 }).code, "STALE_REVISION")

  // Apply chosen scenario via agent-review with single checkpoint
  let checkpoints = 0
  const applied = sandbox.applyScenario([page], "tight-fit", { currentRevision: 7, checkpoint: () => checkpoints++ })
  assert.equal(applied.ok, true)
  assert.ok(applied.applied > 0)
  assert.equal(checkpoints, 1)
  assert.equal(page.boxes[0].size, 24)

  sandbox.dispose()
  assert.equal(sandbox.isDisposed(), true)
  assert.equal(sandbox.applyScenario([page], "tight-fit", { currentRevision: 7 }).code, "DISPOSED")
})

test("N11: accessibility-proof evaluates display width scaling, WCAG contrast, near-transparent text, and optional alt sidecar", () => {
  const page = makePage("p1", "01.png", 800, 1200, [
    { id: "b1", text: "Tiny low contrast", x: 0.1, y: 0.1, w: 0.2, h: 0.1, size: 16, color: "#cccccc", fill: true, fillColor: "#ffffff" },
    { id: "b2", text: "No sample", x: 0.5, y: 0.5, w: 0.2, h: 0.1, size: 40, color: "#111111", fill: false },
  ])
  assert.equal(evaluateAccessibilityProof(page, { displayWidth: 50 }).code, "INVALID_DISPLAY_WIDTH")

  const proof = evaluateAccessibilityProof(page, { displayWidth: 360, mode: "reduced-zoom", textLayerOpacity: 0.25 })
  assert.equal(proof.ok, true)
  assert.equal(proof.summary.smallTextCount, 1)
  assert.equal(proof.summary.lowContrastCount, 1)
  assert.equal(proof.summary.unknownContrastCount, 1)
  assert.equal(proof.summary.transparentTextCount, 2)

  const sidecar = buildAltTextSidecar([
    { pageId: "p1", panelIndex: 1, altText: "Hero draws sword", authorized: true },
    { pageId: "p1", panelIndex: 2, altText: "Unauthorized panel", authorized: false },
  ], { projectId: "proj-1" })
  assert.equal(sidecar.payload.separateFromDefaultZip, true)
  assert.equal(sidecar.payload.panels.length, 1)
})

test("N12: recipe-replay redacts secrets, detects missing capabilities/project mismatch, and never auto-executes paid calls", () => {
  const timeline = buildRecipeTimeline({
    projectId: "proj-1",
    projectRevision: 5,
    requiredCapabilities: ["qa_pixel_metrics", "ocr"],
    steps: [
      { kind: "read", toolOrRecipeId: "inspect_chapter_readiness", changedAssetsSummary: "Checked /home/alice/file.png" },
      { kind: "translate", toolOrRecipeId: "translate_page", paidCall: true, costActualUsd: 0.02 },
    ],
    cost: { actualUsd: 0.02, estimatedUsd: 0.018 },
  })
  const exported = exportSafeRecipeTimeline(timeline)
  assert.equal(exported.includes("/home/alice"), false)

  const missingCap = dryRunRecipeTimeline(timeline, {
    currentProjectId: "proj-1",
    currentRevision: 5,
    availableCapabilities: ["qa_pixel_metrics"],
  })
  assert.equal(missingCap.ok, false)
  assert.deepEqual(missingCap.missingCapabilities, ["ocr"])
  assert.equal(missingCap.paidCallsSent, 0)
  assert.equal(missingCap.writesApplied, 0)

  const unapproved = dryRunRecipeTimeline(timeline, {
    currentProjectId: "proj-1",
    currentRevision: 5,
    availableCapabilities: ["qa_pixel_metrics", "ocr"],
    userApprovedReplay: false,
  })
  assert.equal(unapproved.ok, true)
  assert.equal(unapproved.canExecute, false)
  assert.equal(unapproved.paidCallsSent, 0)
})

test("Wave 4 audit regressions: reader-proof non-mutation, 3-digit hex & WCAG 24px large text, voice word-boundary, sandbox 0-checkpoint on conflict", () => {
  // Reader proof must NEVER mutate page.boxes in place
  const rpPage = makePage("rp", "01.png", 800, 1200, [
    { id: "left", text: "A", x: 0.1, y: 0.1, w: 0.2, h: 0.1 },
    { id: "right", text: "B", x: 0.7, y: 0.1, w: 0.2, h: 0.1 },
  ])
  const seq = buildReaderProofSequence(rpPage, { direction: "rtl" })
  assert.equal(seq.steps[0].boxId, "right")
  assert.deepEqual(rpPage.boxes.map((b) => b.id), ["left", "right"])

  // Accessibility proof expands 3-digit #fff hex and enforces WCAG 2.1 24px large text threshold
  const a11yPage = makePage("ap", "01.png", 800, 1200, [
    { id: "white-on-black", text: "Hi", x: 0.1, y: 0.1, w: 0.2, h: 0.1, size: 24, color: "#fff", fill: true, fillColor: "#000" },
    { id: "medium-gray", text: "Hi", x: 0.1, y: 0.3, w: 0.2, h: 0.1, size: 20, color: "#767676", fill: true, fillColor: "#ffffff" },
  ])
  const a11y = evaluateAccessibilityProof(a11yPage, { displayWidth: 800, mode: "high-contrast" })
  assert.equal(a11y.diagnostics[0].contrastRatio, 21)
  assert.ok(a11y.diagnostics[1].warnings.includes("low-contrast"), "high-contrast mode applies AAA threshold")

  // Voice studio uses word boundaries so "ta" does not false-positive inside "tất cả"
  const voicePage = makePage("vp", "01.png", 800, 1200, [
    { id: "v1", text: "Tôi thích tất cả mọi người.", x: 0.1, y: 0.1, w: 0.2, h: 0.1, script: { speaker: "Hero", status: "translated", notes: "", source: "" } },
    { id: "v2", text: "Ta sẽ chiến thắng!", x: 0.1, y: 0.3, w: 0.2, h: 0.1, script: { speaker: "Hero", status: "translated", notes: "", source: "" } },
  ])
  const vReport = lintDialogueVoice([voicePage], [{ canonical: "Hero", preferredPronouns: ["tôi"], forbiddenPronouns: ["ta"] }])
  assert.equal(vReport.findingCount, 1)
  assert.equal(vReport.findings[0].boxId, "v2")

  // Layout sandbox 100% conflict must not call checkpoint()
  const sbPage = makePage("sb", "01.png", 800, 1200, [
    { id: "s1", text: "A", x: 0.1, y: 0.1, w: 0.3, h: 0.15, size: 24 },
    { id: "s2", text: "B", x: 0.12, y: 0.12, w: 0.3, h: 0.15, size: 24 },
  ])
  const sb = createLayoutSandbox([sbPage], { projectId: "p1", pageId: "sb", baseRevision: 1, overflowFn: () => false })
  sbPage.boxes[1].y = 0.55 // mutate after sandbox creation so resolve-collisions conflicts
  let cpCalls = 0
  const applyRes = sb.applyScenario([sbPage], "resolve-collisions", {
    currentProjectId: "p1",
    currentRevision: 1,
    checkpoint: () => cpCalls++,
  })
  assert.equal(applyRes.code, "CONFLICT")
  assert.equal(applyRes.applied, 0)
  assert.equal(cpCalls, 0)
  sb.dispose()

  // Second-pass regressions:
  // 1. N05 rejects empty/null/boolean anchors instead of silently fabricating (0, 0)
  const speechPage = makePage("sp", "01.png", 800, 1200, [
    { id: "b1", text: "Hi", x: 0.3, y: 0.3, w: 0.3, h: 0.15, fill: true, fillShape: "speech" },
  ])
  for (const badAnchor of [{ x: "", y: 0.5 }, { x: null, y: 0.5 }, { x: false, y: 0.5 }, { x: 0.5, y: "" }]) {
    const res = proposeBalloonTail(speechPage, speechPage.boxes[0], badAnchor)
    assert.equal(res.ok, false)
    assert.equal(res.code, "NEEDS_ANCHOR")
  }

  // 2. N11 guards NaN opacity and uses separate downsampled pageRgbaWidth/Height without distorting effectivePx
  const whiteDownsampled = new Uint8ClampedArray(100 * 150 * 4).fill(255)
  const nanPage = makePage("np", "01.png", 1600, 2400, [
    { id: "low-c", text: "Hi", x: 0.1, y: 0.1, w: 0.3, h: 0.1, size: 32, color: "#cccccc", fill: false },
  ])
  const nanRes = evaluateAccessibilityProof(nanPage, {
    displayWidth: 400,
    textLayerOpacity: Number.NaN,
    pageRgba: whiteDownsampled,
    pageRgbaWidth: 100,
    pageRgbaHeight: 150,
  })
  assert.equal(nanRes.diagnostics[0].effectiveCssPx, 8, "effectiveCssPx scales against real 1600px naturalWidth, not 100px RGBA")
  assert.ok(Number.isFinite(nanRes.diagnostics[0].contrastRatio))
  assert.ok(nanRes.diagnostics[0].warnings.includes("low-contrast"))

  // 3. N10 layout-sandbox tags page 2 changes with real pageIndex === 2
  const pOne = makePage("p1", "01.png", 800, 1200, [])
  const pTwo = makePage("p2", "02.png", 800, 1200, [
    { id: "c1", text: "A", x: 0.1, y: 0.1, w: 0.3, h: 0.15, size: 24 },
    { id: "c2", text: "B", x: 0.12, y: 0.12, w: 0.3, h: 0.15, size: 24 },
  ])
  const sb2 = createLayoutSandbox([pOne, pTwo], { projectId: "p1", pageId: "p2", baseRevision: 1, overflowFn: () => false })
  const colScenario = sb2.getScenarios().find((s) => s.scenarioId === "resolve-collisions")
  assert.ok(colScenario.changes.length > 0)
  assert.equal(colScenario.changes[0].pageIndex, 2)
  sb2.dispose()

  // 4. N09 continuity board supports attachSeries() dynamically
  const dynBoard = createContinuityBoard()
  assert.equal(dynBoard.isLinked(), false)
  assert.equal(dynBoard.attachSeries("series-42"), true)
  assert.equal(dynBoard.isLinked(), true)
  assert.equal(dynBoard.seriesId(), "series-42")
  assert.equal(dynBoard.inspect().ok, true)
})
