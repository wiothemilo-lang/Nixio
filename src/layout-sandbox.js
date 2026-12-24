// N10 + H-T17: Scenario sandbox for layout decisions.
// Clones editable page metadata (sharing immutable page images/Files via clonePagesForDraft)
// to test 3 deterministic layout strategies, compares overflow/collision/density metrics,
// invalidates automatically when base revision changes, and applies chosen subset via agent-review.

import { clamp, textOverflows } from "./canvas.js"
import { applyAcceptedChanges, clonePagesForDraft, createReviewSession, diffPages } from "./agent-review.js"
import { layerLocked, pageLayers } from "./layers.js"
import { firstPriorCollisions } from "./spatial-index.js"

function textLayerLocked(page) {
  const layers = pageLayers(page).filter((l) => l.kind === "text")
  return !layers.length || layers.some((l) => layerLocked(l))
}

function scorePageLayout(page, overflowFn) {
  const boxes = page.boxes ?? []
  let overflowCount = 0
  let totalArea = 0
  for (const box of boxes) {
    let ov = false
    try { ov = Boolean(overflowFn(page, box)) } catch { ov = false }
    if (ov) overflowCount++
    totalArea += (box.w || 0) * (box.h || 0)
  }
  const collisionCount = firstPriorCollisions(boxes, 0.08).size
  return {
    boxCount: boxes.length,
    overflowCount,
    collisionCount,
    coverageRatio: Math.round(totalArea * 1000) / 1000,
  }
}

function runStrategy(draftPage, strategyId, targetIds, overflowFn) {
  const targets = (draftPage.boxes ?? []).filter((b) => !targetIds || targetIds.has(b.id))
  if (strategyId === "tight-fit") {
    for (const box of targets) {
      let guard = 0
      while (guard < 12 && box.size > 12) {
        let ov = false
        try { ov = Boolean(overflowFn(draftPage, box)) } catch { ov = false }
        if (!ov) break
        box.size = Math.max(12, box.size - 2)
        guard++
      }
      box.lineHeight = clamp(Math.min(box.lineHeight ?? 1.15, 1.1), 0.9, 1.8)
    }
  } else if (strategyId === "expand-bubbles") {
    for (const box of targets) {
      let ov = false
      try { ov = Boolean(overflowFn(draftPage, box)) } catch { ov = false }
      if (!ov) continue
      const growW = Math.min(0.06, 0.98 - (box.x + box.w))
      const growH = Math.min(0.05, 0.98 - (box.y + box.h))
      if (growW > 0) box.w = Math.round((box.w + growW) * 1000) / 1000
      if (growH > 0) box.h = Math.round((box.h + growH) * 1000) / 1000
    }
  } else if (strategyId === "resolve-collisions") {
    const collisions = firstPriorCollisions(draftPage.boxes ?? [], 0.08)
    for (const [targetIdx, priorIdx] of collisions) {
      const box = draftPage.boxes[targetIdx]
      const prior = draftPage.boxes[priorIdx]
      if (!box || !prior || (targetIds && !targetIds.has(box.id))) continue
      // Shift colliding box down within safe page bounds if room exists, else shift right/left.
      const shiftY = prior.y + prior.h + 0.015
      if (shiftY + box.h <= 0.98) {
        box.y = Math.round(shiftY * 1000) / 1000
      } else {
        const shiftX = prior.x + prior.w + 0.015
        if (shiftX + box.w <= 0.98) box.x = Math.round(shiftX * 1000) / 1000
      }
    }
  }
}

/**
 * Creates a lightweight disposable layout sandbox sharing immutable artwork references.
 */
export function createLayoutSandbox(pages = [], {
  projectId = null,
  pageId,
  boxIds = null,
  baseRevision = 0,
  overflowFn = textOverflows,
} = {}) {
  const pageIndex = (pages ?? []).findIndex((p) => p.id === pageId)
  if (pageIndex < 0) return { ok: false, code: "PAGE_MISSING" }
  const livePage = pages[pageIndex]
  const locked = textLayerLocked(livePage)
  const targetSet = Array.isArray(boxIds) && boxIds.length ? new Set(boxIds) : null

  const baselineScore = scorePageLayout(livePage, overflowFn)
  let disposed = false
  let scenarios = ["tight-fit", "expand-bubbles", "resolve-collisions"].map((strategyId) => {
    const cloned = clonePagesForDraft([livePage])
    const draftPage = cloned[0]
    if (!locked) runStrategy(draftPage, strategyId, targetSet, overflowFn)
    const score = scorePageLayout(draftPage, overflowFn)
    const changes = diffPages([livePage], [draftPage], { toolName: "layout_sandbox", toolCallId: strategyId })
      .map((change) => ({ ...change, pageIndex: pageIndex + 1 }))
    return {
      scenarioId: strategyId,
      score,
      delta: {
        overflowDelta: score.overflowCount - baselineScore.overflowCount,
        collisionDelta: score.collisionCount - baselineScore.collisionCount,
        coverageDelta: Math.round((score.coverageRatio - baselineScore.coverageRatio) * 1000) / 1000,
      },
      changeCount: changes.length,
      changes,
    }
  })

  const proposalId = `sandbox-${crypto.randomUUID()}`

  return {
    ok: true,
    proposalId,
    projectId,
    pageId,
    baseRevision,
    locked,
    baselineScore,
    getScenarios() {
      if (disposed) return []
      return scenarios.map(({ changes, ...rest }) => ({ ...rest, changes: changes.map((c) => ({ ...c })) }))
    },
    isDisposed() {
      return disposed
    },
    /**
     * Stages and applies a user-chosen subset of changes from a scenario through `agent-review`.
     * Refuses stale revisions, disposed sandboxes, locked layers, and user-modified conflict rows.
     */
    applyScenario(livePages, scenarioId, {
      currentProjectId = projectId,
      currentRevision = baseRevision,
      selectedChangeIds = null,
      checkpoint = null,
    } = {}) {
      if (disposed) return { ok: false, code: "DISPOSED", applied: 0, conflicts: [] }
      if (currentProjectId !== projectId) return { ok: false, code: "PROJECT_MISMATCH", applied: 0, conflicts: [] }
      if (currentRevision !== baseRevision) return { ok: false, code: "STALE_REVISION", applied: 0, conflicts: [] }
      const targetLivePage = (livePages ?? []).find((p) => p.id === pageId)
      if (!targetLivePage) return { ok: false, code: "PAGE_MISSING", applied: 0, conflicts: [] }
      if (textLayerLocked(targetLivePage)) return { ok: false, code: "LAYER_LOCKED", applied: 0, conflicts: [] }
      const scenario = scenarios.find((s) => s.scenarioId === scenarioId)
      if (!scenario) return { ok: false, code: "SCENARIO_NOT_FOUND", applied: 0, conflicts: [] }
      const idFilter = Array.isArray(selectedChangeIds) ? new Set(selectedChangeIds) : null
      const chosen = (idFilter ? scenario.changes.filter((c) => idFilter.has(c.id)) : scenario.changes)
        .map((c) => ({ ...c, status: "accepted" }))
      if (!chosen.length) return { ok: true, code: null, applied: 0, conflicts: [] }

      // Probe against a draft copy first so a 100%-conflicting apply never records a bogus Undo checkpoint.
      const probePages = clonePagesForDraft([targetLivePage])
      const probeSession = createReviewSession({ projectId, pages: probePages })
      probeSession.add(chosen.map((c) => ({ ...c })))
      const probe = applyAcceptedChanges({
        pages: probePages,
        session: probeSession,
        projectId: currentProjectId,
      })
      if (!probe.applied.length) {
        return {
          ok: probe.conflicted.length === 0,
          code: probe.conflicted.length ? "CONFLICT" : null,
          applied: 0,
          conflicts: probe.conflicted,
        }
      }

      const session = createReviewSession({ projectId, pages: livePages })
      session.add(chosen)
      checkpoint?.()
      const result = applyAcceptedChanges({
        pages: livePages,
        session,
        projectId: currentProjectId,
      })
      return {
        ok: result.applied.length > 0 || result.conflicted.length === 0,
        code: result.conflicted.length ? "CONFLICT" : null,
        applied: result.applied.length,
        conflicts: result.conflicted,
      }
    },
    dispose() {
      disposed = true
      scenarios = []
    },
  }
}
