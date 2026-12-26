import assert from "node:assert/strict"
import test from "node:test"
import JSZip from "jszip"
import {
  applyFontSubstitution,
  inspectFontCompatibility,
  inspectTextScripts,
  rehearseFontSubstitution,
} from "../src/font-rehearsal.js"
import { buildExportDryRun, verifyBuiltProfileZip } from "../src/export-verify.js"
import {
  applyPresetToSelection,
  commitGovernanceImport,
  exportGovernanceBundle,
  inspectPresetFields,
  parseGovernanceBundle,
  planGovernanceImport,
} from "../src/preset-governance.js"
import { examineProviderSafety, runApprovedConnectionTest } from "../src/provider-diagnostics.js"
import {
  createHandoffSessionStore,
  describeHandoffRole,
  inspectHandoffArchive,
} from "../src/handoff-reconcile.js"
import {
  buildSupportBundleZip,
  buildSupportPayload,
  createDiagnosticLog,
  redactSensitiveString,
} from "../src/support-bundle.js"
import { buildHandoff } from "../src/handoff.js"
import { defaultLayers, setLayerLocked } from "../src/layers.js"
import { projectSettingIds, writeProject } from "../src/project.js"
import { exportManifest, resolveExportProfile, serializeExportManifest, writeArchiveEntry } from "../src/export-presets.js"
import { FONT_STATES } from "../src/fonts.js"

function makeMinimalPng(width = 800, height = 1600) {
  const bytes = new Uint8Array(32)
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  bytes.set([0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52], 8) // IHDR chunk
  const view = new DataView(bytes.buffer)
  view.setUint32(16, width, false)
  view.setUint32(20, height, false)
  return bytes
}

function makePage(id, name, width = 800, height = 1600, extra = {}) {
  return {
    id,
    name,
    image: { naturalWidth: width, naturalHeight: height },
    file: new File([makeMinimalPng(width, height)], name, { type: "image/png" }),
    boxes: [],
    unplaced: [],
    retouchStrokes: [],
    layers: defaultLayers(),
    ...extra,
  }
}

test("E09: font-rehearsal inspects Vietnamese combining marks/JP/emoji, rehearses overflow without mutating, and applies with Undo", () => {
  const scripts = inspectTextScripts("Tiếng Việt e\u0301 こんにちは 🔥")
  assert.equal(scripts.hasVietnamese, true)
  assert.equal(scripts.hasCombiningMarks, true)
  assert.equal(scripts.hasJapaneseOrCjk, true)
  assert.equal(scripts.hasEmoji, true)
  // Math symbols U+00D7/U+00F7 are not Vietnamese text (regression: the Latin-1 range included them).
  assert.equal(inspectTextScripts("2 × 3 ÷ 4").hasVietnamese, false)
  assert.equal(inspectTextScripts("Tiếng Việt").hasVietnamese, true)

  const page = makePage("p1", "01.png", 800, 1200, {
    boxes: [
      { id: "b1", text: "Chào こんにちは 🔥", font: "MissingCustom", size: 24 },
      { id: "b2", text: "Việt Nam", font: "Baloo 2", size: 24 },
    ],
  })
  const statusFn = (fam) => fam === "MissingCustom"
    ? { state: FONT_STATES.MISSING, fallback: true }
    : { state: FONT_STATES.LOADED, fallback: false }

  const audit = inspectFontCompatibility([page], { statusFn, catalogueFonts: ["Baloo 2", "Mali", "MissingCustom"] })
  assert.equal(audit.findings.length, 1)
  assert.ok(audit.findings[0].reasons.includes("missing-font"))
  assert.equal(audit.psdNoteRequired, true)

  const badRehearsal = rehearseFontSubstitution([page], {
    fromFont: "MissingCustom",
    toFont: "UnknownNotInCatalogue",
    catalogueFonts: ["Baloo 2", "Mali"],
  })
  assert.equal(badRehearsal.ok, false)

  const rehearsal = rehearseFontSubstitution([page], {
    fromFont: "MissingCustom",
    toFont: "Mali",
    catalogueFonts: ["Baloo 2", "Mali"],
    statusFn,
    overflowFn: (_p, b) => b.font === "MissingCustom",
  })
  assert.equal(rehearsal.ok, true)
  assert.equal(rehearsal.overflowBefore, 1)
  assert.equal(rehearsal.overflowAfter, 0)
  assert.equal(rehearsal.overflowDelta, -1)
  assert.equal(page.boxes[0].font, "MissingCustom", "rehearsal must never mutate live box")

  let checkpoints = 0
  const applied = applyFontSubstitution([page], { fromFont: "MissingCustom", toFont: "Mali", checkpoint: () => checkpoints++ })
  assert.equal(applied.applied, 1)
  assert.equal(checkpoints, 1)
  assert.equal(page.boxes[0].font, "Mali")
})

test("E10: export-verify computes exact 99/100/101 padding dry-run and verifies built ZIP bytes & PNG headers", async () => {
  const pages99 = [...Array.from({ length: 24 }, (_, i) => makePage(`p${i}`, `Trang ${i + 1}`, 800, 6400)), makePage("p25", "Trang 25", 800, 4000)]
  const dry99 = buildExportDryRun(pages99, { profileId: "webtoon-canvas" })
  assert.equal(dry99.ok, true)
  assert.equal(dry99.totalSlices, 99)
  assert.equal(dry99.padWidth, 2)
  assert.equal(dry99.entries[0].fileName, "01-Trang 1.png")
  assert.equal(dry99.entries.at(-1).fileName, "99-Trang 25.png")

  const pages100 = Array.from({ length: 25 }, (_, i) => makePage(`p${i}`, `Trang ${i + 1}`, 800, 6400))
  const dry100 = buildExportDryRun(pages100, { profileId: "webtoon-canvas", customZipName: "Tap 1" })
  assert.equal(dry100.totalSlices, 100)
  assert.equal(dry100.padWidth, 3)
  assert.equal(dry100.zipName, "Tap 1.zip")
  assert.equal(dry100.entries[0].fileName, "001-Trang 1.png")
  assert.equal(dry100.entries.at(-1).fileName, "100-Trang 25.png")
  assert.equal(dry100.estimatedNote, "estimate-only")

  const pages101 = [...pages100, makePage("p26", "Trang 26", 800, 1600)]
  const dry101 = buildExportDryRun(pages101, { profileId: "webtoon-canvas" })
  assert.equal(dry101.totalSlices, 101)
  assert.equal(dry101.padWidth, 3)

  // Build real ZIP with PNG IHDR headers and verify readback
  const drySmall = buildExportDryRun([makePage("p1", "Trang 1", 800, 1600)], { profileId: "webtoon-canvas" })
  const zip = new JSZip()
  writeArchiveEntry(zip, drySmall.entries[0].fileName, makeMinimalPng(800, 1600))
  const manifest = exportManifest({
    profile: resolveExportProfile("webtoon-canvas"),
    plans: [{
      pageName: "Trang 1",
      plan: {
        targetWidth: 800,
        targetHeight: 1600,
        slices: [{ order: 1, fileName: drySmall.entries[0].fileName, canvasWidth: 800, canvasHeight: 1600, top: 0 }],
      },
    }],
  })
  writeArchiveEntry(zip, "manifest.json", serializeExportManifest(manifest))
  const zipBytes = await zip.generateAsync({ type: "uint8array" })

  const verified = await verifyBuiltProfileZip(zipBytes, drySmall)
  assert.equal(verified.ok, true)
  assert.equal(verified.verifiedSlices, 1)
  assert.equal(verified.entries[0].width, 800)
  assert.equal(verified.entries[0].height, 1600)
  assert.equal(verified.psdCompatibilityClaim, "ag-psd-readback-only")

  // Corrupt manifest with missing slice dimensions must fail verification instead of false-PASS
  const badZip = new JSZip()
  writeArchiveEntry(badZip, drySmall.entries[0].fileName, makeMinimalPng(800, 1600))
  writeArchiveEntry(badZip, "manifest.json", JSON.stringify({
    version: 1,
    profile: { id: "webtoon-canvas" },
    slices: [{ order: 1, file: drySmall.entries[0].fileName }],
  }))
  const badVerified = await verifyBuiltProfileZip(await badZip.generateAsync({ type: "uint8array" }), drySmall)
  assert.equal(badVerified.ok, false)
  assert.ok(badVerified.issues.some((i) => i.code === "invalid-manifest-dimensions"))
})

test("E11: preset-governance validates versioned schema, rejects secrets, diffs inherited/custom, and resolves conflicts without mutating", () => {
  const baseStyle = { color: "#171717", align: "center", rotation: 0, fill: false }
  const existing = [{ name: "Thoại chính", style: { ...baseStyle, font: "Baloo 2", size: 28, bold: true } }]
  const inspected = inspectPresetFields(existing[0])
  assert.ok(inspected.customCount >= 3)
  assert.ok(inspected.inheritedCount > 0)

  const json = exportGovernanceBundle([
    { name: "Thoại chính", style: { ...baseStyle, font: "Mali", size: 30, bold: true } },
    { name: "SFX mới", style: { ...baseStyle, font: "Be Vietnam Pro", size: 48, strokeWidth: 4 } },
  ], { seriesId: "series-1" })

  const bundle = parseGovernanceBundle(json)
  assert.equal(bundle.presets.length, 2)

  // Reject unsupported version and embedded secrets
  assert.throws(() => parseGovernanceBundle(JSON.stringify({ schema: "nixio.preset-governance", version: 99, presets: [] })), /UNSUPPORTED_VERSION/)
  assert.throws(() => parseGovernanceBundle(JSON.stringify({
    schema: "nixio.preset-governance",
    version: 1,
    presets: [{ name: "sk-1234567890abcdefghij", style: { ...baseStyle, font: "Arial", size: 24 } }],
  })))

  const plan = planGovernanceImport(existing, bundle)
  assert.equal(plan.conflictCount, 1)
  assert.equal(plan.newCount, 1)
  assert.ok(plan.items[0].diff.changedCount >= 2)

  // Duplicate conflict resolution preserves existing preset unchanged
  const committed = commitGovernanceImport(existing, plan, { onConflict: "duplicate" })
  assert.equal(committed.added, 1)
  assert.equal(committed.duplicated, 1)
  assert.equal(committed.presets[0].style.font, "Baloo 2")
  assert.equal(existing.length, 1, "original list never mutated")

  const page = makePage("p1", "01.png", 800, 1200, { boxes: [{ id: "b1", text: "Hi", font: "Arial", size: 20 }] })
  let checkpoints = 0
  const applied = applyPresetToSelection(page, ["b1"], committed.presets[0], { checkpoint: () => checkpoints++ })
  assert.equal(applied.applied, 1)
  assert.equal(checkpoints, 1)
  setLayerLocked(page.layers.find((l) => l.kind === "text"), true)
  assert.equal(applyPresetToSelection(page, ["b1"], committed.presets[0]).reason, "locked")
})

test("E14: provider-diagnostics blocks unavailable models across all routes and requires approval before any probe", async () => {
  const blocked = examineProviderSafety({
    settings: { provider: "openai", baseUrl: "https://api.example.com/v1", llmModel: "custom/removed", modelUnavailable: true },
    credentialStatus: { stored: true },
    usageTotals: { totalTokens: 5000, costUsd: 0.25 },
    budgetLimitUsd: 1.0,
    reservedUsd: 0.1,
  })
  assert.equal(blocked.networkRequestsSent, 0)
  assert.equal(blocked.unavailableModel, "custom/removed")
  assert.equal(blocked.routesAllowed.chat, false)
  assert.equal(blocked.routesAllowed.translate, false)
  assert.equal(blocked.routesAllowed.compactAi, false)
  assert.equal(blocked.routesAllowed.ranking, false)

  // Unapproved connection test is refused without calling transport
  let probed = 0
  const denied = await runApprovedConnectionTest({
    diagnostics: { unavailableModel: null, usage: { budgetBlocked: false } },
    userApproved: false,
    executeProbe: async () => { probed++; return { ok: true } },
  })
  assert.equal(denied.code, "APPROVAL_REQUIRED")
  assert.equal(probed, 0)

  // Approved test against unavailable model is still refused
  const blockedProbe = await runApprovedConnectionTest({
    diagnostics: blocked,
    userApproved: true,
    executeProbe: async () => { probed++; return { ok: true } },
  })
  assert.equal(blockedProbe.code, "MODEL_UNAVAILABLE")
  assert.equal(probed, 0)

  // Approved test on valid provider runs cleanly
  const ready = examineProviderSafety({
    settings: { provider: "openai", baseUrl: "http://localhost:11434/v1", llmModel: "qwen2.5:7b" },
  })
  assert.equal(ready.authState, "local-no-key-required")
  assert.equal(ready.routesAllowed.chat, true)
  const okProbe = await runApprovedConnectionTest({
    diagnostics: ready,
    userApproved: true,
    executeProbe: async () => { probed++; return { ok: true, status: 200 } },
  })
  assert.equal(okProbe.ok, true)
  assert.equal(probed, 1)

  // An empty probe resolution is a failed probe, not a success with a default status.
  const emptyProbe = await runApprovedConnectionTest({
    diagnostics: ready,
    userApproved: true,
    executeProbe: async () => { probed++; return undefined },
  })
  assert.equal(emptyProbe.ok, false)
  assert.equal(emptyProbe.code, "EMPTY_PROBE_RESULT")
  const emptyObjectProbe = await runApprovedConnectionTest({
    diagnostics: ready,
    userApproved: true,
    executeProbe: async () => { probed++; return {} },
  })
  assert.equal(emptyObjectProbe.ok, false)
  assert.equal(emptyObjectProbe.code, "EMPTY_PROBE_RESULT")
})

test("E15: handoff-reconcile inspects font-free ZIP offline, warns on full project, preserves manual decisions, and isolates sessions", async () => {
  const role = describeHandoffRole("translator")
  assert.equal(role.includesFullProject, true)
  assert.ok(role.includedFiles.includes("chapter.khungthoai"))

  const projectId = crypto.randomUUID()
  const pageId = crypto.randomUUID()
  const boxId = crypto.randomUUID()
  const page = makePage(pageId, "01.png", 800, 1200, {
    exchangeId: pageId,
    boxes: [{ id: boxId, exchangeId: boxId, text: "Local", x: 0.1, y: 0.1, w: 0.2, h: 0.1, size: 24, font: "Arial", color: "#000000", align: "center", rotation: 0, fill: false }],
  })
  const projectBlob = writeProject({
    projectId,
    pages: [page],
    settings: Object.fromEntries(projectSettingIds.map((id) => [id, ""])),
    queue: [],
    currentPage: 0,
    fit: true,
  })
  const handoffBlob = await buildHandoff("redrawer", projectBlob, { qa: { open: 1, total: 2 } })
  const inspected = await inspectHandoffArchive(handoffBlob, {
    currentState: { projectId, pages: [page], queue: [] },
    preservedDecisions: { [boxId]: "keep" },
  })
  assert.equal(inspected.ok, true)
  assert.equal(inspected.sameProject, true)
  assert.equal(inspected.safeAction, "open-as-copy")
  assert.equal(inspected.reconciliation.preservedManualCount, 1)

  const sessions = createHandoffSessionStore()
  const sid = sessions.register(projectId, inspected)
  const view = sessions.inspect(sid, projectId)
  assert.equal(view.ok, true)
  assert.equal(view.project, undefined, "raw project payload omitted from summary")
  assert.equal(sessions.inspect(sid, "other-project").code, "OUT_OF_SCOPE")
})

test("E16: support-bundle redacts nested secrets, URL query keys, and personal paths and produces deterministic ZIP", async () => {
  const red = redactSensitiveString("bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig12345 at https://tokenonly@host/api?api_key=xyz123 in /home/alice/my manga/secret.txt and C:\\Users\\Bob\\keys.json")
  assert.equal(red.includes("eyJhbGciOi"), false)
  assert.equal(red.includes("tokenonly@"), false)
  assert.equal(red.includes("xyz123"), false)
  assert.equal(red.includes("alice"), false)
  assert.equal(red.includes("Bob"), false)

  // Fail-closed provider diagnostics on missing OpenAI model & bad URL
  const badOpenAi = examineProviderSafety({
    settings: { provider: "openai", baseUrl: "http://169.254.169.254/v1", llmModel: "" },
  })
  assert.ok(badOpenAi.blockingReasons.some((r) => r.code === "MODEL_REQUIRED"))
  assert.ok(badOpenAi.blockingReasons.some((r) => r.code === "INVALID_ENDPOINT"))
  const blockedProbe = await runApprovedConnectionTest({
    diagnostics: badOpenAi,
    userApproved: true,
    executeProbe: async () => ({ ok: true }),
  })
  assert.equal(blockedProbe.ok, false)

  const log = createDiagnosticLog()
  log.record("PROVIDER_ERR", {
    nested: { apiKey: "sk-supersecret1234567890", path: "/home/wio/Nixio/private.khungthoai" },
    url: "https://example.com/v1?token=mySecretToken999",
  }, "error")

  const built = buildSupportPayload({
    appVersion: "1.4.4",
    platform: "linux",
    arch: "x64",
    events: log.entries(),
  })
  assert.equal(built.json.includes("sk-supersecret"), false)
  assert.equal(built.json.includes("/home/wio"), false)
  assert.equal(built.json.includes("mySecretToken999"), false)
  assert.equal(built.payload.privacyMode, "anonymous-redacted-local-only")

  // Two builds with identical content produce byte-identical ZIP archives (DOS epoch 1980-01-01)
  const zip1 = await buildSupportBundleZip(built)
  const zip2 = await buildSupportBundleZip(built)
  assert.deepEqual(zip1.bytes, zip2.bytes)

  // Quoted JSON & shell inline credentials must also be redacted
  const quoted = redactSensitiveString('{"api_key":"my_secret_value_12345"} api_key="another_secret_99" password=\'pass_777\'')
  assert.equal(quoted.includes("my_secret_value_12345"), false)
  assert.equal(quoted.includes("another_secret_99"), false)
  assert.equal(quoted.includes("pass_777"), false)
})
