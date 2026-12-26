// Production Workspace tab: Local Creative Lab (N01–N12).
// Non-destructive previews, explicit Measured vs Heuristic vs Unknown separation,
// single Undo checkpoint on apply, locked-layer guard, zero silent AI or network calls.

import { buildAltTextSidecar, evaluateAccessibilityProof } from "./accessibility-proof.js"
import { applyBalloonTailProposal, proposeBalloonTail } from "./balloon-assistant.js"
import { hasBalloonTail } from "./balloon.js"
import { analyzeImageRegionsAsync } from "./image-processing.js"
import { createLayoutSandbox } from "./layout-sandbox.js"
import { applyLetteringVariant, generateLetteringVariants } from "./lettering-lab.js"
import { layerLocked, layerVisible, pageLayers } from "./layers.js"
import { buildReaderProofSequence } from "./reader-proof.js"
import { dryRunRecipeTimeline, exportSafeRecipeTimeline } from "./recipe-replay.js"
import { analyzeVisualRhythm } from "./rhythm-map.js"
import { applySfxTreatment, generateSfxTreatments } from "./sfx-composer.js"
import { applyBlueprintPlan, extractStyleBlueprint, planBlueprintApplication, serializeStyleBlueprint } from "./style-blueprint.js"
import { lintDialogueVoice } from "./voice-studio.js"

function samplePageRgba(page, maxDim = 640) {
  if (!page?.image?.naturalWidth || !page?.image?.naturalHeight) return null
  if (typeof document === "undefined") return null
  try {
    const natW = page.image.naturalWidth
    const natH = page.image.naturalHeight
    const scale = Math.min(1, maxDim / Math.max(natW, natH))
    const width = Math.max(1, Math.round(natW * scale))
    const height = Math.max(1, Math.round(natH * scale))
    const canvas = document.createElement("canvas")
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext("2d")
    if (!ctx) return null
    ctx.drawImage(page.image, 0, 0, width, height)
    return { data: ctx.getImageData(0, 0, width, height).data, width, height }
  } catch {
    return null
  }
}

function isTextLayerLocked(page) {
  const layers = pageLayers(page).filter((l) => l.kind === "text")
  return !layers.length || layers.some((l) => layerLocked(l))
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
    tr,
    save,
    session,
    checkpoint,
    render,
    selectedPage,
    getProjectRevision = () => 0,
    getVoiceCards = () => [],
    getRecipeTimeline = null,
    getAvailableCapabilities = () => [],
    pixelCache = null,
    toggleCleanlinessOverlay = null,
    textOverflows = null,
  } = ui

  const page = selectedPage?.() ?? state.pages?.[0] ?? null
  const initialProjectId = state.projectId
  const initialGeneration = projects?.generation ?? 0
  // Track project identity & generation rather than revision so repeated single-Undo applies inside
  // the Creative Lab do not self-freeze on the very next click; each proposal checks its own revision.
  const sameProjectAndPage = () =>
    state.projectId === initialProjectId &&
    (projects?.generation ?? 0) === initialGeneration &&
    (state.pages ?? []).includes(page)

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
    if (!sameProjectAndPage()) { say(tr("stale")); return }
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
          t("lab.variantRow", {
            label: v.label,
            measured: t("lab.badge.measured"),
            overflow: v.measured.overflowCount,
            density: v.measured.meanDensity,
            legibility: v.measured.meanLegibilityProxy,
            heuristic: t("lab.badge.heuristic"),
            score: v.heuristicScore,
            note: v.heuristicNote,
          }),
        ),
        button(t("lab.action.applyVariant"), () => {
          if (!sameProjectAndPage()) { say(tr("stale")); return }
          if (isTextLayerLocked(page)) {
            say(t("lab.status.locked"))
            return
          }
          const res = applyLetteringVariant(page, proposal, v.variantId, {
            currentRevision: getProjectRevision(),
            checkpoint: () => checkpoint?.(null, { kind: "lettering-lab", label: v.label }),
          })
          if (!res.ok) {
            say(res.code === "LAYER_LOCKED" ? t("lab.status.locked") : res.code === "STALE_REVISION" ? tr("stale") : res.code)
            return
          }
          // Refresh proposal revision after successful apply so trying another variant stays smooth.
          proposal.revision = getProjectRevision()
          render()
          say(t("lab.status.applied", { label: v.label, count: res.applied }))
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
  const blueprintInfo = el("p")
  let extractedBlueprint = null
  let pendingBlueprintPlan = null
  let activeSandbox = null
  let rhythmToken = 0
  if (session) {
    session.viewCleanup = () => {
      rhythmToken++
      activeSandbox?.dispose?.()
      activeSandbox = null
    }
  }

  const runSandbox = () => {
    if (!sameProjectAndPage()) { say(tr("stale")); return }
    activeSandbox?.dispose?.()
    activeSandbox = createLayoutSandbox(state.pages ?? [], {
      projectId: state.projectId ?? null,
      pageId: page.id,
      baseRevision: getProjectRevision(),
      ...(typeof textOverflows === "function" ? { overflowFn: textOverflows } : {}),
    })
    blueprintOut.replaceChildren()
    if (!activeSandbox.ok) {
      blueprintOut.append(el("p", activeSandbox.code))
      activeSandbox = null
      return
    }
    const sandboxRef = activeSandbox
    for (const s of sandboxRef.getScenarios()) {
      const row = group("row")
      row.append(
        el(
          "p",
          t("lab.scenarioRow", {
            id: s.scenarioId,
            measured: t("lab.badge.measured"),
            overflow: s.score.overflowCount,
            overflowDelta: s.delta.overflowDelta,
            collisions: s.score.collisionCount,
            collisionDelta: s.delta.collisionDelta,
            changes: s.changeCount,
          }),
        ),
        button(t("lab.action.applyScenario"), () => {
          if (!sameProjectAndPage()) { say(tr("stale")); return }
          if (isTextLayerLocked(page)) {
            say(t("lab.status.locked"))
            return
          }
          if (!s.changeCount) {
            say(t("lab.status.noChanges"))
            return
          }
          const applied = sandboxRef.applyScenario(state.pages ?? [], s.scenarioId, {
            currentProjectId: state.projectId ?? null,
            currentRevision: getProjectRevision(),
            checkpoint: () => checkpoint?.(null, { kind: "layout-sandbox", label: s.scenarioId }),
          })
          if (!applied.ok) {
            say(applied.code === "LAYER_LOCKED" ? t("lab.status.locked") : applied.code === "STALE_REVISION" ? tr("stale") : applied.code)
            return
          }
          render()
          say(t("lab.status.applied", { label: s.scenarioId, count: applied.applied }))
        }),
      )
      blueprintOut.append(row)
    }
  }

  const runExtractBlueprint = () => {
    if (!sameProjectAndPage()) { say(tr("stale")); return }
    const res = extractStyleBlueprint(page, null, { name: t("lab.blueprintName", { page: pageIndex }) })
    if (!res.ok) {
      say(res.error || res.code)
      return
    }
    extractedBlueprint = res.blueprint
    pendingBlueprintPlan = null
    const refPx = Math.round(extractedBlueprint.stats.sizeToWidthRatio * extractedBlueprint.referenceWidth)
    say(t("lab.status.blueprintReady", {
      page: pageIndex,
      font: extractedBlueprint.stats.font,
      size: refPx,
    }))
    runPreviewBlueprint()
  }

  const runPreviewBlueprint = () => {
    if (!sameProjectAndPage()) { say(tr("stale")); return }
    if (!extractedBlueprint) {
      const res = extractStyleBlueprint(page, null, { name: t("lab.blueprintName", { page: pageIndex }) })
      if (!res.ok) { say(res.error || res.code); return }
      extractedBlueprint = res.blueprint
    }
    const targets = (state.pages ?? []).filter((p) => p.id !== page.id)
    const plan = planBlueprintApplication(extractedBlueprint, targets, {
      projectId: state.projectId ?? null,
      revision: getProjectRevision(),
    })
    pendingBlueprintPlan = plan
    const warnSuffix = plan.fontWarning
      ? t("lab.blueprintFontWarning", { font: extractedBlueprint.stats.font })
      : ""
    blueprintInfo.textContent = t("lab.blueprintPreview", {
      count: plan.affectedBoxes ?? 0,
      locked: plan.lockedSkipped ?? 0,
      warning: warnSuffix,
    })
  }

  const runExportBlueprint = () => {
    if (!sameProjectAndPage()) { say(tr("stale")); return }
    if (!extractedBlueprint) runExtractBlueprint()
    if (!extractedBlueprint) return
    const json = serializeStyleBlueprint(extractedBlueprint)
    save("nixio-style-blueprint.json", new Blob([json], { type: "application/json" }))
    say(t("lab.status.blueprintExported"))
  }

  const runApplyBlueprint = () => {
    if (!sameProjectAndPage()) { say(tr("stale")); return }
    if (!extractedBlueprint) runExtractBlueprint()
    if (!extractedBlueprint) return
    const targets = (state.pages ?? []).filter((p) => p.id !== page.id)
    const plan = pendingBlueprintPlan && pendingBlueprintPlan.revision === getProjectRevision()
      ? pendingBlueprintPlan
      : planBlueprintApplication(extractedBlueprint, targets, {
          projectId: state.projectId ?? null,
          revision: getProjectRevision(),
        })
    if (!plan.ok || !plan.affectedBoxes) {
      say(t("lab.status.noChanges"))
      return
    }
    const applied = applyBlueprintPlan(targets, plan, {
      currentProjectId: state.projectId ?? null,
      currentRevision: getProjectRevision(),
      checkpoint: () => checkpoint?.(null, { kind: "style-blueprint", label: extractedBlueprint.name }),
    })
    if (!applied.ok) {
      say(applied.code === "STALE_REVISION" ? tr("stale") : applied.code)
      return
    }
    pendingBlueprintPlan = null
    render()
    say(t("lab.status.applied", { label: extractedBlueprint.name, count: applied.applied }))
  }

  blueprintSection.append(
    el("strong", t("lab.section.blueprint")),
    group(
      "row",
      button(t("lab.action.runSandbox"), runSandbox),
      button(t("lab.action.extractBlueprint"), runExtractBlueprint),
      button(t("lab.action.previewBlueprint"), runPreviewBlueprint),
      button(t("lab.action.applyBlueprint"), runApplyBlueprint),
      button(t("lab.action.exportBlueprint"), runExportBlueprint),
    ),
    blueprintInfo,
    blueprintOut,
  )

  // N02 Rhythm Map
  const rhythmSection = group("section")
  const rhythmOut = el("p")
  const runRhythm = async () => {
    const token = ++rhythmToken
    const pages = state.pages ?? []
    const regionAnalysisByPageId = new Map()
    for (const p of pages.slice(0, 8)) {
      if (!p?.image?.naturalWidth || !p?.image?.naturalHeight) continue
      const descriptor = {
        projectId: state.projectId ?? "",
        pageId: p.id,
        revision: getProjectRevision(),
        kind: "region",
        paramsHash: `${p.image.naturalWidth}x${p.image.naturalHeight}`,
      }
      let region = pixelCache?.get?.(descriptor) ?? null
      if (!region) {
        const sampled = samplePageRgba(p, 512)
        if (sampled) {
          try {
            region = await analyzeImageRegionsAsync(sampled.data, sampled.width, sampled.height, { stride: 2 })
            pixelCache?.set?.(descriptor, region, 4096)
          } catch { region = null }
        }
      }
      if (region) regionAnalysisByPageId.set(p.id, region)
    }
    if (token !== rhythmToken || !ui.live()) return
    const map = analyzeVisualRhythm(pages, { profileId: "webtoon-canvas", regionAnalysisByPageId })
    const boundaryHits = map.pages.reduce(
      (sum, p) => sum + (p.sliceCuts ?? []).filter((cut) => cut.crossesBox).length,
      0,
    )
    rhythmOut.textContent = t("lab.rhythmSummary", {
      measured: t("lab.badge.measured"),
      pages: map.pageCount,
      crossings: boundaryHits,
      profile: map.profileId,
    })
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
  sfxOut.textContent = t("lab.voiceSummary", {
    findings: voiceLint.findingCount,
    unknown: voiceLint.unknownSpeakerCount,
    boxId: activeBox.id,
    treatments: sfxPreview.ok ? sfxPreview.treatments.map((item) => item.label).join(", ") : sfxPreview.code,
  })

  const voiceActions = group("row")
  if (sfxPreview.ok && sfxPreview.treatments.length) {
    const sfxSelect = el("select")
    sfxSelect.setAttribute("aria-label", t("lab.sfxTreatmentSelect"))
    for (const item of sfxPreview.treatments) {
      sfxSelect.add(new Option(item.label, item.id))
    }
    voiceActions.append(
      sfxSelect,
      button(t("lab.action.applySfx"), () => {
        if (!sameProjectAndPage()) { say(tr("stale")); return }
        if (isTextLayerLocked(page)) { say(t("lab.status.locked")); return }
        const chosen = sfxPreview.treatments.find((item) => item.id === sfxSelect.value) ?? sfxPreview.treatments[0]
        const res = applySfxTreatment(page, activeBox.id, chosen, {
          checkpoint: () => checkpoint?.(null, { kind: "sfx-composer", label: chosen.label }),
        })
        if (res.ok) {
          render()
          say(t("lab.status.applied", { label: chosen.label, count: 1 }))
        }
      }),
    )
    if (sfxPreview.fontWarning) {
      voiceSection.append(el("p", t("lab.sfxFontWarning", { warning: sfxPreview.fontWarning })))
    }
  }
  const tailOut = el("p")
  let pendingTailProposal = null
  if (activeBox.fill && hasBalloonTail(activeBox.fillShape)) {
    // Explicit user-entered speaker anchor inputs — never auto-assign speaker position.
    const anchorXInput = el("input")
    anchorXInput.type = "number"
    anchorXInput.min = "0"
    anchorXInput.max = "1"
    anchorXInput.step = "0.05"
    anchorXInput.value = String(Math.round((activeBox.x + activeBox.w / 2) * 100) / 100)
    anchorXInput.setAttribute("aria-label", t("lab.tailAnchorX"))
    const anchorYInput = el("input")
    anchorYInput.type = "number"
    anchorYInput.min = "0"
    anchorYInput.max = "1"
    anchorYInput.step = "0.05"
    anchorYInput.value = String(Math.round(Math.min(0.95, activeBox.y + activeBox.h + 0.12) * 100) / 100)
    anchorYInput.setAttribute("aria-label", t("lab.tailAnchorY"))
    const clearPendingTail = () => { pendingTailProposal = null }
    anchorXInput.oninput = clearPendingTail
    anchorYInput.oninput = clearPendingTail
    const readAnchor = () => ({
      x: anchorXInput.value.trim(),
      y: anchorYInput.value.trim(),
    })
    voiceActions.append(
      anchorXInput,
      anchorYInput,
      button(t("lab.action.previewTail"), () => {
        if (!sameProjectAndPage()) { say(tr("stale")); return }
        const proposal = proposeBalloonTail(
          page,
          activeBox,
          readAnchor(),
          { revision: getProjectRevision() },
        )
        if (!proposal.ok) {
          pendingTailProposal = null
          tailOut.textContent = proposal.error || proposal.code
          return
        }
        pendingTailProposal = proposal
        tailOut.textContent = t("lab.tailPreview", {
          direction: proposal.direction,
          tailX: proposal.proposal.tailX,
          tailY: proposal.proposal.tailY,
        })
      }),
      button(t("lab.action.applyTail"), () => {
        if (!sameProjectAndPage()) { say(tr("stale")); return }
        if (isTextLayerLocked(page)) { say(t("lab.status.locked")); return }
        const currentRev = getProjectRevision()
        const proposal = pendingTailProposal && pendingTailProposal.revision === currentRev
          ? pendingTailProposal
          : proposeBalloonTail(page, activeBox, readAnchor(), { revision: currentRev })
        if (!proposal.ok) {
          say(proposal.error || proposal.code)
          return
        }
        const applied = applyBalloonTailProposal(page, proposal, {
          currentRevision: currentRev,
          checkpoint: () => checkpoint?.(null, { kind: "balloon-tail", label: proposal.direction }),
        })
        if (!applied.ok) {
          say(applied.code === "LAYER_LOCKED" ? t("lab.status.locked") : applied.code === "STALE_REVISION" ? tr("stale") : applied.code)
          return
        }
        pendingTailProposal = null
        render()
        say(t("lab.status.applied", { label: t("lab.tailLabel", { direction: proposal.direction }), count: 1 }))
      }),
    )
  }
  voiceSection.append(el("strong", t("lab.section.voice")), sfxOut, voiceActions, tailOut)

  // N06/N11 Mobile Reader & Accessibility Proof + N07 Cleanliness Spectrum Overlay
  const proofSection = group("section")
  const widthSelect = el("select")
  widthSelect.setAttribute("aria-label", t("lab.section.proof"))
  for (const w of [360, 390, 412, 768]) widthSelect.add(new Option(`${w}px`, String(w)))
  const modeSelect = el("select")
  modeSelect.setAttribute("aria-label", t("lab.action.checkAccess"))
  for (const m of ["normal", "grayscale", "high-contrast", "reduced-zoom"]) {
    modeSelect.add(new Option(t(`lab.mode.${m}`), m))
  }
  const accessOut = el("p")
  const readerOut = el("p")

  const altInput = el("textarea")
  altInput.rows = 2
  altInput.placeholder = t("lab.altNoteLabel", { page: pageIndex })
  altInput.setAttribute("aria-label", t("lab.altNoteLabel", { page: pageIndex }))

  const runAccess = () => {
    const displayWidth = Number(widthSelect.value) || 390
    const textLayer = pageLayers(page).find((l) => l.kind === "text")
    const effectiveOpacity = textLayer && !layerVisible(textLayer) ? 0 : (textLayer?.opacity ?? 1)
    const needsBgSample = (page.boxes ?? []).some((b) => !b.fill)
    const sampled = needsBgSample ? samplePageRgba(page, 640) : null
    const res = evaluateAccessibilityProof(page, {
      displayWidth,
      mode: modeSelect.value,
      textLayerOpacity: effectiveOpacity,
      pageRgba: sampled?.data ?? null,
      pageRgbaWidth: sampled?.width ?? null,
      pageRgbaHeight: sampled?.height ?? null,
      ...(typeof textOverflows === "function" ? { overflowFn: textOverflows } : {}),
    })
    if (!res.ok) {
      accessOut.textContent = res.error || res.code
    } else {
      accessOut.textContent = t("lab.accessSummary", {
        measured: t("lab.badge.measured"),
        width: res.displayWidth,
        mode: t(`lab.mode.${res.mode}`),
        smallText: res.summary.smallTextCount,
        lowContrast: res.summary.lowContrastCount,
        unknown: t("lab.badge.unknown"),
        unmeasured: res.summary.unknownContrastCount,
      })
    }

    const seq = buildReaderProofSequence(page, {
      direction: settings.direction ?? "rtl",
      viewportWidth: displayWidth,
      ...(typeof textOverflows === "function" ? { overflowFn: textOverflows } : {}),
    })
    const warningCount = seq.steps.reduce((sum, step) => sum + step.warnings.length, 0)
    readerOut.textContent = t("lab.readerProofSummary", {
      measured: t("lab.badge.measured"),
      direction: seq.direction,
      steps: seq.steps.length,
      seconds: Math.round((seq.totalDurationEstimateMs ?? 0) / 100) / 10,
      warnings: warningCount,
    })
  }

  const exportAlt = () => {
    const note = altInput.value.trim()
    if (!note) {
      say(t("lab.status.altEmpty"))
      return
    }
    const sidecar = buildAltTextSidecar(
      [{ pageId: page.id, panelIndex: 1, altText: note, authorized: true }],
      { projectId: state.projectId ?? null },
    )
    save(sidecar.fileName, new Blob([sidecar.json], { type: "application/json" }))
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
      say(t("lab.status.overlayState", {
        label: t("lab.action.cleanOverlay"),
        state: enabled ? t("lab.state.on") : t("lab.state.off"),
      }))
    }))
  }
  proofSection.append(el("strong", t("lab.section.proof")), proofActions, accessOut, readerOut, altInput)

  // N12 Recipe Timeline & Safe Replay
  const replaySection = group("section")
  const timeline = getRecipeTimeline?.() ?? null
  const replayInfo = el("p")
  if (!timeline) {
    replayInfo.textContent = t("lab.replayEmpty")
  } else {
    const dry = dryRunRecipeTimeline(timeline, {
      currentProjectId: state.projectId ?? null,
      currentRevision: getProjectRevision(),
      availableCapabilities: getAvailableCapabilities(),
      userApprovedReplay: false,
    })
    replayInfo.textContent = t("lab.replaySummary", {
      steps: timeline.stepCount,
      compat: dry.ok ? t("lab.replayCompatible") : dry.code,
      paid: dry.paidStepCount,
    })
  }
  replaySection.append(el("strong", t("lab.section.replay")), replayInfo)
  if (timeline) {
    replaySection.append(button(t("lab.action.exportRecipe"), () => {
      const safeJson = exportSafeRecipeTimeline(timeline)
      save("nixio-recipe-timeline.json", new Blob([safeJson], { type: "application/json" }))
      say(t("lab.status.recipeExported"))
    }))
  }

  body.append(variantsSection, blueprintSection, rhythmSection, voiceSection, proofSection, replaySection)
  runRhythm()
  runAccess()
}
