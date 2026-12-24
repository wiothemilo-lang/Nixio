// H02 + H04: Plan-to-Execution State Machine & Read-First Adaptive Planning.
// Binds structured multi-step plans to project identity, input revision, and cost budget so
// resumption verifies live state and never replays side effects after drift or permission revoke.

export const PLAN_STEP_STATES = Object.freeze([
  "pending",
  "running",
  "done",
  "failed",
  "skipped",
  "stale",
])

/**
 * Assesses whether an incoming user prompt needs a multi-step plan ceremony or should run
 * directly with local diagnostics (H04 read-first adaptive planning).
 */
export function assessTaskComplexity(userMessage, { pageCount = 1, selectedBoxCount = 0 } = {}) {
  const text = String(userMessage ?? "").trim()
  const lower = text.toLowerCase()
  const multiPageSignals = /\b(cả chương|toàn chương|all pages|whole chapter|tất cả trang|batch|hàng loạt|preflight|qc|continuity|export|workflow)\b/i.test(lower)
  const simpleQuestion = text.length < 90 && !multiPageSignals && pageCount <= 2 && selectedBoxCount <= 2
  const recommendsPlan = multiPageSignals || pageCount >= 5 || text.length > 260
  return {
    complexity: simpleQuestion ? "simple" : recommendsPlan ? "complex" : "moderate",
    skipPlanCeremony: simpleQuestion,
    recommendLocalDiagnosticsFirst: recommendsPlan,
    recommendedOrder: recommendsPlan
      ? ["local-read-diagnostics", "submit-or-confirm-plan", "bounded-parallel-reads", "serial-staged-writes", "review-preview"]
      : ["direct-scoped-read", "minimal-staged-edit"],
  }
}

export function createExecutionPlan({
  id = `plan-${crypto.randomUUID().slice(0, 8)}`,
  title = "",
  projectId = null,
  inputRevision = 0,
  budgetLimitUsd = 0,
  steps = [],
} = {}) {
  const cleanSteps = (steps ?? []).slice(0, 24).map((step, index) => ({
    index,
    id: String(step?.id ?? `step-${index + 1}`),
    title: String(step?.title ?? `Step ${index + 1}`).slice(0, 160),
    kind: ["read", "write", "approval", "verify"].includes(step?.kind) ? step.kind : "read",
    requiresApproval: Boolean(step?.requiresApproval || step?.kind === "write"),
    expectedTool: step?.expectedTool ? String(step.expectedTool) : null,
    status: "pending",
    hasSideEffects: step?.kind === "write",
    resultSummary: null,
    errorCode: null,
  }))

  return {
    id,
    title: String(title || "Execution Plan").slice(0, 160),
    projectId,
    inputRevision: Number(inputRevision) || 0,
    budgetLimitUsd: Number(budgetLimitUsd) || 0,
    approved: false,
    status: "draft", // draft | approved | running | paused | completed | blocked | stale | cancelled
    cursor: 0,
    steps: cleanSteps,
  }
}

export function approveExecutionPlan(plan) {
  if (!plan || plan.status === "stale" || plan.status === "cancelled") return { ok: false, code: "PLAN_NOT_APPROVABLE" }
  plan.approved = true
  if (plan.status === "draft") plan.status = "approved"
  return { ok: true, plan }
}

export function transitionPlanStep(plan, stepIndex, nextStatus, { summary = null, errorCode = null } = {}) {
  if (!plan || !PLAN_STEP_STATES.includes(nextStatus)) return { ok: false, code: "INVALID_STATUS" }
  const step = plan.steps[stepIndex]
  if (!step) return { ok: false, code: "STEP_NOT_FOUND" }
  if (step.status === "done" && nextStatus !== "done" && step.hasSideEffects) {
    return { ok: false, code: "NO_SIDE_EFFECT_REPLAY" }
  }
  step.status = nextStatus
  if (summary !== null) step.resultSummary = String(summary).slice(0, 240)
  if (errorCode !== null) step.errorCode = String(errorCode)
  if (nextStatus === "done" || nextStatus === "skipped") {
    plan.cursor = Math.max(plan.cursor, stepIndex + 1)
  }
  if (plan.steps.every((s) => s.status === "done" || s.status === "skipped")) {
    plan.status = "completed"
  } else if (nextStatus === "failed") {
    plan.status = "paused"
  } else if (nextStatus === "stale") {
    plan.status = "stale"
  } else if (nextStatus === "running") {
    plan.status = "running"
  }
  return { ok: true, step }
}

/**
 * Validates whether a paused or approved plan may resume against current runtime facts.
 * Stops cleanly if project switched, revision drifted, permissions were revoked, or budget shrank.
 */
export function validatePlanResumption(plan, {
  currentProjectId = null,
  currentRevision = 0,
  allowEdits = true,
  currentBudgetLimitUsd = 0,
} = {}) {
  if (!plan) return { ok: false, code: "PLAN_MISSING", nextStepIndex: -1 }
  if (!plan.approved) return { ok: false, code: "PLAN_NOT_APPROVED", nextStepIndex: -1 }
  if (plan.status === "cancelled") return { ok: false, code: "PLAN_CANCELLED", nextStepIndex: -1 }
  if (plan.status === "stale") return { ok: false, code: "STALE_REVISION", nextStepIndex: -1 }
  if (plan.projectId !== currentProjectId) {
    plan.status = "stale"
    return { ok: false, code: "PROJECT_SWITCHED", nextStepIndex: -1 }
  }
  if (plan.inputRevision !== currentRevision) {
    plan.status = "stale"
    return { ok: false, code: "STALE_REVISION", nextStepIndex: -1 }
  }
  const tightenedFromUnlimited = plan.budgetLimitUsd === 0 && currentBudgetLimitUsd > 0
  const tightenedBelowPlan = plan.budgetLimitUsd > 0 && currentBudgetLimitUsd > 0 && currentBudgetLimitUsd < plan.budgetLimitUsd
  if (tightenedFromUnlimited || tightenedBelowPlan) {
    plan.status = "blocked"
    return { ok: false, code: "BUDGET_CHANGED", nextStepIndex: -1 }
  }
  const nextIdx = plan.steps.findIndex((s) => s.status === "pending" || s.status === "failed")
  if (nextIdx < 0) return { ok: true, code: "ALREADY_COMPLETE", nextStepIndex: -1 }
  const nextStep = plan.steps[nextIdx]
  if (nextStep.kind === "write" && !allowEdits) {
    plan.status = "blocked"
    return { ok: false, code: "PERMISSION_REVOKED", nextStepIndex: -1 }
  }
  return { ok: true, code: null, nextStepIndex: nextIdx, nextStep }
}
