// Production Workspace tab: Local Creative Lab (N01–N12).
// Non-destructive previews, explicit Measured vs Heuristic vs Unknown separation,
// single Undo checkpoint on apply, locked-layer guard, zero silent AI or network calls.

import { buildAltTextSidecar, evaluateAccessibilityProof } from "./accessibility-proof.js"
import { applyBalloonTailProposal, proposeBalloonTail } from "./balloon-assistant.js"
import { hasBalloonTail } from "./balloon.js"
import { createLayoutSandbox } from "./layout-sandbox.js"
import { applyLetteringVariant, generateLetteringVariants } from "./lettering-lab.js"
import { layerLocked, pageLayers } from "./layers.js"
import { dryRunRecipeTimeline, exportSafeRecipeTimeline } from "./recipe-replay.js"
import { analyzeVisualRhythm } from "./rhythm-map.js"
import { applySfxTreatment, generateSfxTreatments } from "./sfx-composer.js"
import { applyBlueprintPlan, extractStyleBlueprint, planBlueprintApplication } from "./style-blueprint.js"
import { lintDialogueVoice } from "./voice-studio.js"
import { isCurrent } from "./production-data.js"

function isTextLayerLocked(page) {
  const layer = pageLayers(page).find((l) => l.kind === "text")
  return Boolean(layer && layerLocked(layer))
}

export function creativeLabView(ui) {
  const {
    state,
    projects,
    translation,
    el,
    group,
    button,
    body,
    say,
    t,
    save,
    checkpoint,
    render,
    selectedPage,
    getProjectRevision = () => 0,
    getVoiceCards = () => [],
    getRecipeTimeline = null,
    getAvailableCapabilities = () => [],
    toggleCleanlinessOverlay = null,
    textOverflows = null,
  } = ui

  const valid = isCurrent(state, projects)
  const page = selectedPage?.() ?? state.pages?.[0] ?? null
  const headerBlock = group("section")
  headerBlock.append(el("strong", t("lab.title")), el("p", t("lab.subtitle")))
  body.append(headerBlock)

  if (!page || !(page.boxes?.length)) {
    body.append(el("p", t("lab.empty")))
    return
  }

  const pageIndex = Math.max(1, (state.pages ?? []).indexOf(page) + 1)

  // N01: Lettering A/B Lab
  const variantsSection = group("section")
  const variantsOut = group("section")
  const runVariants = () => {
    if (!valid()) return
    const selectedIds = state.selectedBoxIds?.size
      ? [...state.selectedBoxIds].filter((id) => page.boxes.some((b) => b.id === id))
      : page.boxes.slice(0, 12).map((b) => b.id)
    const proposal = generateLetteringVariants(page, selectedIds, {
      projectId: state.projectId ?? null,
      revision: getProjectRevision(),
      ...(typeof textOverflows === "function" ? { overflowFn: textOverflows } : {}),
    })
    variantsOut.replaceChildren()
    if (!proposal.ok) {
      variantsOut.append(el("p", proposal.code))
      return
    }
    for (const v of proposal.variants) {
      const row = group("row")
      row.append(
        el(
          "p",
          `${v.label} · [${t("lab.badge.measured")}] overflow=${v.measured.overflowCount}, avgSize=${v.measured.avgSize}px · ` +
          `[${t("lab.badge.heuristic")}] score=${v.heuristicScore} (${v.heuristicNote})`,
        ),
        button(t("lab.action.applyVariant"), () => {
          if (!valid()) return
          if (isTextLayerLocked(page)) {
            say(t("lab.status.locked"))
            return
          }
          const res = applyLetteringVariant(page, proposal, v.variantId, { checkpoint })
          if (!res.ok) {
            say(res.code === "LAYER_LOCKED" ? t("lab.status.locked") : res.code)
            return
          }
          render()
          say(t("lab.status.applied", { label: v.label, count: res.changedCount }))
        }),
      )
      variantsOut.append(row)
    }
  }
  variantsSection.append(
    el("strong", t("lab.section.variants")),
    group("row", button(t("lab.action.generateVariants"), runVariants, true)),
    variantsOut,
  )

  // N08 Style Blueprint & N10 Layout Sandbox
  const blueprintSection = group("section")
  const blueprintOut = group("section")
  let extractedBlueprint = null

  const runSandbox = () => {
    if (!valid()) return
    const sandbox = createLayoutSandbox(state.pages ?? [], {
      projectId: state.projectId ?? null,
      pageId: page.id,
      baseRevision: getProjectRevision(),
      ...(typeof textOverflows === "function" ? { overflowFn: textOverflows } : {}),
    })
    blueprintOut.replaceChildren()
    if (!sandbox.ok) {
      blueprintOut.append(el("p", sandbox.code))
      return
    }
    for (const s of sandbox.getScenarios()) {
      const row = group("row")
      row.append(
        el(
          "p",
          `${s.scenarioId} · [${t("lab.badge.measured")}] overflow=${s.score.overflowCount} (Δ${s.delta.overflowDelta}), ` +
          `collisions=${s.score.collisionCount} (Δ${s.delta.collisionDelta}), changes=${s.changeCount}`,
        ),
        button(t("lab.action.applyScenario"), () => {
          if (!valid()) return
          if (isTextLayerLocked(page)) {
            say(t("lab.status.locked"))
            return
          }
          if (!s.changeCount) {
            say(t("lab.status.noChanges"))
            return
          }
          checkpoint?.(null, { kind: "layout-sandbox", label: s.scenarioId })
          for (const c of s.changes) {
            const target = page.boxes.find((b) => b.id === c.boxId)
            if (target && c.field) target[c.field] = c.after
          }
          render()
          say(t("lab.status.applied", { label: s.scenarioId, count: s.changeCount }))
        }),
      )
      blueprintOut.append(row)
    }
    sandbox.dispose()
  }

  const runExtractBlueprint = () => {
    const res = extractStyleBlueprint(page, null, { name: `Page ${pageIndex} Blueprint` })
    if (!res.ok) {
      say(res.error || res.code)
      return
    }
    extractedBlueprint = res.blueprint
    say(t("lab.status.blueprintReady", {
      page: pageIndex,
      font: extractedBlueprint.stats.font,
      size: extractedBlueprint.stats.size,
    }))
  }

  const runApplyBlueprint = () => {
    if (!extractedBlueprint) runExtractBlueprint()
    if (!extractedBlueprint) return
    const targets = (state.pages ?? []).filter((p) => p.id !== page.id)
    const plan = planBlueprintApplication(extractedBlueprint, targets, {
      projectId: state.projectId ?? null,
      revision: getProjectRevision(),
    })
    if (!plan.ok || !plan.affectedBoxes) {
      say(t("lab.status.noChanges"))
      return
    }
    const applied = applyBlueprintPlan(targets, plan, { checkpoint })
    render()
    say(t("lab.status.applied", { label: extractedBlueprint.name, count: applied.appliedCount }))
  }

  blueprintSection.append(
    el("strong", t("lab.section.blueprint")),
    group(
      "row",
      button(t("lab.action.runSandbox"), runSandbox),
      button(t("lab.action.extractBlueprint"), runExtractBlueprint),
      button(t("lab.action.applyBlueprint"), runApplyBlueprint),
    ),
    blueprintOut,
  )

  // N02 Rhythm Map
  const rhythmSection = group("section")
  const rhythmOut = el("p")
  const runRhythm = () => {
    const map = analyzeVisualRhythm(state.pages ?? [], { profileId: "webtoon-canvas" })
    const boundaryHits = map.pages.reduce((sum, p) => sum + (p.sliceBoundaryRisks?.length ?? 0), 0)
    rhythmOut.textContent =
      `[${t("lab.badge.measured")}] ${map.pageCount} pages · slice-boundary risks: ${boundaryHits} · ` +
      `profile: ${map.profileId}`
  }
  rhythmSection.append(
    el("strong", t("lab.section.rhythm")),
    group("row", button(t("lab.action.checkRhythm"), runRhythm)),
    rhythmOut,
  )

  // N03 Voice Studio + N04 SFX Composer + N05 Balloon Tail
  const voiceSection = group("section")
  const settings = translation?.settings?.() ?? {}
  const voiceLint = lintDialogueVoice(state.pages ?? [], getVoiceCards(), {
    sourceLanguage: settings.source ?? "",
    targetLanguage: settings.target ?? "",
  })
  const activeBox = page.boxes.find((b) => b.id === state.boxId) ?? page.boxes[0]
  const sfxOut = el("p")
  const sfxPreview = generateSfxTreatments(page, activeBox)
  sfxOut.textContent =
    `Voice findings: ${voiceLint.findingCount} · Unknown speakers: ${voiceLint.unknownSpeakerCount} · ` +
    `SFX treatments for ${activeBox.id}: ${sfxPreview.ok ? sfxPreview.treatments.map((tr) => tr.level).join(", ") : sfxPreview.code}`

  const voiceActions = group("row")
  if (sfxPreview.ok && sfxPreview.treatments.length) {
    voiceActions.append(
      button("SFX Impact (1 Undo)", () => {
        if (isTextLayerLocked(page)) return say(t("lab.status.locked"))
        const impact = sfxPreview.treatments.find((item) => item.level === "impact") ?? sfxPreview.treatments[0]
        const res = applySfxTreatment(page, activeBox.id, impact, { checkpoint })
        if (res.ok) {
          render()
          say(t("lab.status.applied", { label: `SFX ${impact.level}`, count: 1 }))
        }
      }),
    )
  }
  if (hasBalloonTail(activeBox.fillShape)) {
    voiceActions.append(
      button("Propose v6 Tail", () => {
        if (isTextLayerLocked(page)) return say(t("lab.status.locked"))
        const proposal = proposeBalloonTail(page, activeBox, { x: 0.5, y: Math.min(0.95, activeBox.y + activeBox.h + 0.12) })
        if (proposal.ok) {
          applyBalloonTailProposal(page, proposal, { checkpoint })
          render()
          say(t("lab.status.applied", { label: `Tail (${proposal.direction})`, count: 1 }))
        }
      }),
    )
  }
  voiceSection.append(el("strong", t("lab.section.voice")), sfxOut, voiceActions)

  // N06/N11 Mobile & Accessibility Proof + N07 Cleanliness Spectrum Overlay
  const proofSection = group("section")
  const widthSelect = el("select")
  widthSelect.setAttribute("aria-label", t("lab.section.proof"))
  for (const w of [360, 390, 412, 768]) widthSelect.add(new Option(`${w}px`, String(w)))
  const modeSelect = el("select")
  modeSelect.setAttribute("aria-label", t("lab.action.checkAccess"))
  for (const m of ["normal", "grayscale", "high-contrast", "reduced-zoom"]) modeSelect.add(new Option(m, m))
  const accessOut = el("p")

  const runAccess = () => {
    const res = evaluateAccessibilityProof(page, {
      displayWidth: Number(widthSelect.value) || 390,
      mode: modeSelect.value,
      ...(typeof textOverflows === "function" ? { overflowFn: textOverflows } : {}),
    })
    if (!res.ok) {
      accessOut.textContent = res.error || res.code
      return
    }
    accessOut.textContent =
      `[${t("lab.badge.measured")}] ${res.displayWidth}px (${res.mode}): smallText=${res.summary.smallTextCount}, ` +
      `lowContrast=${res.summary.lowContrastCount} · [${t("lab.badge.unknown")}] contrastUnmeasured=${res.summary.unknownContrastCount}`
  }

  const exportAlt = () => {
    const entries = (state.pages ?? []).map((p, idx) => ({
      pageIndex: idx + 1,
      pageName: p.name,
      dialogueLines: (p.boxes ?? []).map((b) => b.text).filter(Boolean),
    }))
    const sidecar = buildAltTextSidecar(entries, { projectId: state.projectId ?? null })
    save("nixio-alt-text.md", new Blob([sidecar.markdown], { type: "text/markdown" }))
    say(t("lab.status.altExported"))
  }

  const proofActions = group(
    "row",
    widthSelect,
    modeSelect,
    button(t("lab.action.checkAccess"), runAccess),
    button(t("lab.action.exportAltText"), exportAlt),
  )
  if (typeof toggleCleanlinessOverlay === "function") {
    proofActions.append(button(t("lab.action.cleanOverlay"), () => {
      const enabled = toggleCleanlinessOverlay()
      say(`${t("lab.action.cleanOverlay")}: ${enabled ? "ON" : "OFF"}`)
    }))
  }
  proofSection.append(el("strong", t("lab.section.proof")), proofActions, accessOut)

  // N12 Recipe Timeline & Safe Replay
  const replaySection = group("section")
  const timeline = getRecipeTimeline?.() ?? null
  const replayInfo = el("p")
  if (!timeline) {
    replayInfo.textContent = "0 recorded recipe steps in this session."
  } else {
    const dry = dryRunRecipeTimeline(timeline, {
      currentProjectId: state.projectId ?? null,
      currentRevision: getProjectRevision(),
      availableCapabilities: getAvailableCapabilities(),
      userApprovedReplay: false,
    })
    replayInfo.textContent = `Steps: ${timeline.stepCount} · Compatible: ${dry.ok ? "yes" : dry.code} · Paid steps requiring approval: ${dry.paidStepCount}`
  }
  replaySection.append(el("strong", t("lab.section.replay")), replayInfo)
  if (timeline) {
    replaySection.append(button("Export Safe Recipe JSON", () => {
      const safeJson = exportSafeRecipeTimeline(timeline)
      save("nixio-recipe-timeline.json", new Blob([safeJson], { type: "application/json" }))
    }))
  }

  body.append(variantsSection, blueprintSection, rhythmSection, voiceSection, proofSection, replaySection)
  runRhythm()
  runAccess()
}
