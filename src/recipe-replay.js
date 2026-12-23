// N12 + H-T16: Recipe timeline & explainable replay.
// Unifies workflow steps, agent replay records, QA before/after, and actual vs estimated cost
// into a human-readable redacted recipe. Offline dry-run verifies capabilities and revision match;
// never re-sends paid calls or applies historical writes automatically.

import { redactDiagnosticValue, redactSensitiveString } from "./support-bundle.js"
import { inspectPrivate } from "./production-data.js"

export const RECIPE_TIMELINE_VERSION = 1
export const MAX_RECIPE_STEPS = 120

export function buildRecipeTimeline({
  projectId = null,
  projectRevision = 0,
  steps = [],
  qaBefore = null,
  qaAfter = null,
  cost = null,
  requiredCapabilities = [],
} = {}) {
  const cleanSteps = (steps ?? []).slice(0, MAX_RECIPE_STEPS).map((step, index) => ({
    stepIndex: index + 1,
    kind: redactSensitiveString(String(step?.kind ?? "action")).slice(0, 40),
    id: redactSensitiveString(String(step?.id ?? `step-${index + 1}`)).slice(0, 80),
    toolOrRecipeId: redactSensitiveString(String(step?.toolOrRecipeId ?? step?.toolName ?? "")).slice(0, 80),
    inputRevision: Number.isInteger(step?.inputRevision) ? step.inputRevision : projectRevision,
    status: ["done", "skipped", "failed", "pending", "cancelled"].includes(step?.status) ? step.status : "done",
    changedAssetsSummary: redactSensitiveString(String(step?.changedAssetsSummary ?? "")).slice(0, 200),
    paidCall: step?.paidCall === true,
    costActualUsd: Number.isFinite(step?.costActualUsd) ? step.costActualUsd : null,
    costEstimatedUsd: Number.isFinite(step?.costEstimatedUsd) ? step.costEstimatedUsd : null,
  }))

  return {
    schema: "nixio.recipe-timeline",
    version: RECIPE_TIMELINE_VERSION,
    projectId: projectId ? String(projectId) : null,
    projectRevision: Number.isInteger(projectRevision) ? projectRevision : 0,
    requiredCapabilities: [...new Set((requiredCapabilities ?? []).map((c) => String(c).slice(0, 60)))].sort(),
    qaSummary: {
      before: qaBefore ? redactDiagnosticValue(qaBefore) : null,
      after: qaAfter ? redactDiagnosticValue(qaAfter) : null,
    },
    costSummary: {
      actualUsd: Number.isFinite(cost?.actualUsd) ? cost.actualUsd : 0,
      estimatedUsd: Number.isFinite(cost?.estimatedUsd) ? cost.estimatedUsd : 0,
      hasUnpricedCalls: Boolean(cost?.hasUnpricedCalls),
    },
    stepCount: cleanSteps.length,
    steps: cleanSteps,
    autoExecutePaidCalls: false,
    autoApplyHistoricalWrites: false,
  }
}

/**
 * Exports a strictly redacted recipe JSON (no chat history, artwork, raw dialogue text, or secrets).
 */
export function exportSafeRecipeTimeline(timeline) {
  const sanitized = redactDiagnosticValue({
    schema: "nixio.recipe-timeline",
    version: RECIPE_TIMELINE_VERSION,
    projectId: timeline?.projectId ?? null,
    projectRevision: timeline?.projectRevision ?? 0,
    requiredCapabilities: timeline?.requiredCapabilities ?? [],
    qaSummary: timeline?.qaSummary ?? { before: null, after: null },
    costSummary: timeline?.costSummary ?? { actualUsd: 0, estimatedUsd: 0, hasUnpricedCalls: false },
    steps: (timeline?.steps ?? []).slice(0, MAX_RECIPE_STEPS),
  })
  inspectPrivate(sanitized)
  return JSON.stringify(sanitized, null, 2)
}

/**
 * Dry-runs a recipe timeline against the current project & runtime capabilities.
 * Reports version mismatch, stale project/revision, missing capabilities, and steps needing
 * explicit user approval before any execution. NEVER mutates project or calls any paid API.
 */
export function dryRunRecipeTimeline(timeline, {
  currentProjectId = null,
  currentRevision = 0,
  availableCapabilities = [],
  userApprovedReplay = false,
} = {}) {
  if (!timeline || timeline.schema !== "nixio.recipe-timeline" || timeline.version !== RECIPE_TIMELINE_VERSION) {
    return { ok: false, code: "UNSUPPORTED_RECIPE_VERSION", canExecute: false, issues: [{ code: "unsupported-version" }], steps: [] }
  }
  const available = new Set(availableCapabilities ?? [])
  const issues = []
  if (timeline.projectId && currentProjectId && timeline.projectId !== currentProjectId) {
    issues.push({ level: "error", code: "PROJECT_MISMATCH" })
  }
  if (Number.isInteger(timeline.projectRevision) && timeline.projectRevision !== currentRevision) {
    issues.push({ level: "warning", code: "STALE_REVISION", expected: timeline.projectRevision, actual: currentRevision })
  }
  const missingCapabilities = (timeline.requiredCapabilities ?? []).filter((cap) => !available.has(cap))
  for (const cap of missingCapabilities) {
    issues.push({ level: "error", code: "MISSING_CAPABILITY", capability: cap })
  }
  const paidSteps = (timeline.steps ?? []).filter((s) => s.paidCall)
  if (paidSteps.length && !userApprovedReplay) {
    issues.push({ level: "warning", code: "PAID_CALLS_REQUIRE_APPROVAL", count: paidSteps.length })
  }

  const hasHardBlocker = issues.some((i) => i.level === "error")
  return {
    ok: !hasHardBlocker,
    code: hasHardBlocker ? issues.find((i) => i.level === "error").code : null,
    canExecute: !hasHardBlocker && userApprovedReplay === true,
    missingCapabilities,
    paidStepCount: paidSteps.length,
    issues,
    dryRunOnly: true,
    writesApplied: 0,
    paidCallsSent: 0,
    steps: (timeline.steps ?? []).map((s) => {
      const requiresApproval = s.paidCall || s.kind === "write"
      return {
        stepIndex: s.stepIndex,
        id: s.id,
        toolOrRecipeId: s.toolOrRecipeId,
        wouldExecute: !hasHardBlocker && (!requiresApproval || userApprovedReplay),
        requiresApproval,
      }
    }),
  }
}
