/**
 * Pure change-review UI state for the agent panel (extracted from src/controllers/chat.js, swarm P1-5).
 *
 * Owns everything that answers the review-surface questions that used to live inline in the
 * controller as closure state plus inline decision code:
 *
 * - "What apply/undo bookkeeping exists for AI edits?" — `createAiApplyLog` owns the cross-card
 *   list of applied AI batches (newest last), which batch is latest, and the undo-latest decision
 *   with its NOTHING_TO_UNDO / UNDO_REFUSED reasons. `createAppliedBatchLog` owns one review
 *   card's own undo stack (which batches that card can still undo).
 * - "How do accept/reject/apply decisions flow?" — `createReviewDecisionFlow` owns the apply
 *   decision (the F-9 cross-project PROJECT_MISMATCH refusal before any side effect, the busy
 *   refusal, the one-checkpoint-per-successful-batch rule, and the pinned origin projectId every
 *   decision is recorded under) and the reject decision. `planAcceptIds` owns the accept plan:
 *   which ids a bulk action targets, when the confirm threshold (reviewConfirmThreshold = 20,
 *   still owned by src/agent-review.js) requires a second click, and the rejectOthers flag a
 *   partial accept carries.
 * - "What does the review card decide to show?" — the pure display decisions: badge text
 *   (`reviewBadgeDecision`), card state (`reviewCardStateDecision`), which rows are actionable
 *   (`isOpenChange`, `refreshedRowDecision`, `initialRowCheckState`), which ids a bulk action
 *   applies to (`selectedOpenChanges`, `acceptAllTargetIds`), and the button/undo affordances
 *   (`reviewAffordanceDecision`, `undoBatchRefusal`, `isUndoableApply`).
 *
 * DOM creation, event wiring and status strings stay in the controller (contract §1); the review
 * engine (src/agent-review.js) is read-only here — this module wraps its UI state, it does not
 * move it. No DOM references, no main.js import, no global event bus; every side effect
 * (status, checkpoint, snapshots, storage, engine calls) is injected as an object.
 */
import { reviewActionLabel, reviewNeedsConfirmation } from "./agent-review.js"

// --- AI-apply bookkeeping (cross-card) ---------------------------------------------------------

/**
 * The applied-AI-batch list shared by every review card, newest last. The agent's undo tool goes
 * through the same token-checked path as a card's Undo button, so it refuses once anything else
 * was edited; once the newest batch is undone, the one applied before it becomes the candidate.
 * Entries are `{ batch, undo, count }`; `undo` is the execution closure the controller injects.
 */
export function createAiApplyLog() {
  const entries = []

  function remember(entry) {
    entries.push(entry)
  }

  function forget(batch) {
    const index = entries.findIndex((entry) => entry.batch === batch)
    if (index >= 0) entries.splice(index, 1)
  }

  // Undo-latest decision: nothing applied yet, or the newest batch's own undo refuses (its token
  // no longer matches the editor history), or the newest batch is undone and forgotten.
  function undoLatest() {
    const latest = entries.at(-1)
    if (!latest) return { ok: false, reason: "NOTHING_TO_UNDO" }
    if (!latest.undo()) return { ok: false, reason: "UNDO_REFUSED" }
    forget(latest.batch)
    return { ok: true, count: latest.count }
  }

  return Object.freeze({ remember, forget, undoLatest })
}

/** One review card's own undo stack: the apply outcomes this card can still walk back. */
export function createAppliedBatchLog() {
  const batches = []

  function remember(outcome) {
    batches.push(outcome)
  }

  function contains(batch) {
    return batches.includes(batch)
  }

  function latest() {
    return batches.at(-1) ?? null
  }

  function forget(batch) {
    const index = batches.indexOf(batch)
    if (index >= 0) batches.splice(index, 1)
  }

  function size() {
    return batches.length
  }

  return Object.freeze({ remember, contains, latest, forget, size })
}

// --- Review decision flow ------------------------------------------------------------------------

/** The projectId a review's decisions are recorded under: its pinned origin, falsy stays falsy. */
function decisionProjectId(review) {
  return review?.projectId ?? null
}

/**
 * The accept/reject/apply decision flow, with every side effect injected by the controller.
 * Owns the order of decisions exactly as the controller's inline code had them: the cross-project
 * refusal is decided before any side effect (F-9), then the busy refusal, then the apply itself.
 */
export function createReviewDecisionFlow({
  getProjectId = () => null,
  isBusy = () => false,
  onBusy = () => {},
  commitLiveForm = () => {},
  takeSnapshot = () => null,
  getPages = () => [],
  getGlossaryField = () => null,
  setStatus = () => {},
  t = (key) => key,
  checkpoint = () => null,
  render = () => {},
  recordDecisions = () => {},
  applyChanges = () => ({ applied: [], rejected: [], conflicted: [] }),
  rejectChanges = () => [],
} = {}) {
  // Single recording entry point: decisions always land under the review's pinned origin
  // projectId (falsy origin stays memory-only in the session store), never the open project.
  function rememberDecisions(applied, rejected, projectId) {
    recordDecisions(applied, rejected, projectId)
  }

  // Applies the changes the user picked as ONE named history action, and remembers what was
  // refused so a later turn cannot quietly propose the same thing again.
  function applyReviewChanges(review, ids, { rejectOthers = true } = {}) {
    // A review callback can outlive its project (detached card DOM or unnotified projectId change).
    // Refuse before touching pages, form state or rejection memory; switching back re-enables it.
    const refusal = reviewApplyRefusal(review, getProjectId())
    if (refusal) {
      setStatus(t(refusal.statusKey, refusal.statusParams))
      return { applied: [], rejected: [], conflicted: [], refused: true, reason: refusal.reason }
    }
    if (isBusy()) {
      onBusy()
      return { applied: [], rejected: [], conflicted: [] }
    }
    commitLiveForm()
    const before = takeSnapshot()
    const outcome = applyChanges({
      pages: getPages(),
      session: review,
      ids,
      glossaryField: getGlossaryField(),
      rejectOthers,
      projectId: decisionProjectId(review),
    })
    if (outcome.applied.length) {
      // One checkpoint per successful apply batch; an empty batch creates none (contract §8).
      outcome.actionToken = checkpoint(before, { label: reviewActionLabel(outcome.applied, outcome.rejected), kind: "ai" })
      render()
    }
    rememberDecisions(outcome.applied, outcome.rejected, decisionProjectId(review))
    return outcome
  }

  // Reject decision: mark the chosen open rows rejected through the engine and remember the
  // refusal under the review's pinned origin. Status text and re-render stay with the controller,
  // except a cross-project refusal which never reaches the engine or rejection memory (F-10).
  function rejectIds(review, ids) {
    // Same cross-project refusal as applyReviewChanges: a detached card's Reject button must not
    // record decisions into a project that is no longer open (F-10).
    const refusal = reviewApplyRefusal(review, getProjectId())
    if (refusal) {
      setStatus(t(refusal.statusKey, refusal.statusParams))
      return { kind: "refused", refused: true, reason: refusal.reason }
    }
    const rejected = rejectChanges(review, ids)
    if (!rejected.length) return { kind: "none" }
    rememberDecisions([], rejected, decisionProjectId(review))
    return { kind: "rejected", rejected, count: rejected.length }
  }

  return Object.freeze({ applyReviewChanges, rejectIds, rememberDecisions })
}

// --- Pure plan and display decisions --------------------------------------------------------------

/** A row is actionable while its change is still open (pending or accepted). */
export function isOpenChange(change) {
  return change?.status === "pending" || change?.status === "accepted"
}

/** The checkbox state a row starts with when the card is first rendered. */
export function initialRowCheckState(change) {
  return { checked: change.status !== "rejected" && !change.blocked, disabled: change.status === "applied" }
}

/** The per-row decisions a refresh applies: status, actionability, conflict note, checkbox. */
export function refreshedRowDecision(change) {
  const status = change?.status ?? "rejected"
  const open = isOpenChange(change)
  return {
    status,
    open,
    conflictHidden: !change?.conflict,
    checkboxDisabled: !open,
    uncheck: status === "rejected",
    actionsDisabled: !open,
  }
}

/** The open changes a bulk action applies to: actionable rows the user still has ticked. */
export function selectedOpenChanges(changes, isChecked) {
  return (changes ?? []).filter((change) => isOpenChange(change) && isChecked(change))
}

/** Accept-all targets every row except the ones the user already refused once (blocked). */
export function acceptAllTargetIds(changes) {
  return (changes ?? []).filter((change) => !change.blocked).map((change) => change.id)
}

/**
 * The accept plan for a set of ids: nothing chosen, a required confirmation (with the exact
 * status key/params the confirm bar shows), or the apply to run. `rejectOthers` is false for a
 * partial accept so unticked rows stay open for a later decision.
 */
export function planAcceptIds(changes, ids, { partial = false, confirmed = false } = {}) {
  const wanted = new Set(ids)
  const chosen = (changes ?? []).filter((change) => wanted.has(change.id) && change.status !== "applied" && change.status !== "rejected")
  if (!chosen.length) return { kind: "none" }
  const check = reviewNeedsConfirmation(chosen)
  if (check.required && !confirmed) {
    return {
      kind: "confirm",
      ids,
      partial,
      check,
      textKey: check.removals ? "agent.review.confirmRemovals" : "agent.review.confirmMany",
      textParams: { count: check.count, pages: check.pages, removals: check.removals },
    }
  }
  return { kind: "apply", ids: chosen.map((change) => change.id), rejectOthers: !partial }
}

/** An apply outcome is remembered for undo only when it applied rows and minted a token. */
export function isUndoableApply(outcome) {
  return Boolean(outcome?.applied?.length && outcome?.actionToken)
}

/**
 * The F-9 cross-project refusal decision: a review whose pinned origin projectId is not the
 * currently open project is refused before any side effect. The status count is the open rows,
 * falling back to the whole change list (then 0) — pinned from the controller's inline code.
 */
export function reviewApplyRefusal(review, currentProjectId) {
  if (!review || review.projectId === currentProjectId) return null
  const changes = review.changes ?? []
  const openCount = changes.filter((change) => change.status !== "applied" && change.status !== "rejected").length
  return {
    reason: "PROJECT_MISMATCH",
    statusKey: "agent.review.conflicts",
    statusParams: { count: openCount || changes.length || 0 },
  }
}

/** Undo eligibility for one card batch: tracked by this card, and the origin project still open. */
export function undoBatchRefusal({ batch, tracked, reviewProjectId, currentProjectId }) {
  if (!batch) return "NO_BATCH"
  if (!tracked) return "NOT_TRACKED"
  if (reviewProjectId !== currentProjectId) return "PROJECT_MISMATCH"
  return null
}

/** Which badge the card shows for a summary; `undone` pins the just-undone badge while empty. */
export function reviewBadgeDecision(summary, { undone = false } = {}) {
  if (undone && !summary.applied) return { key: "agent.review.badge.undone", params: {} }
  if (summary.pending) return { key: "agent.review.badge.pending", params: { count: summary.pending } }
  if (summary.applied && !summary.rejected) return { key: "agent.review.badge.applied", params: { count: summary.applied } }
  return { key: "agent.review.badge.mixed", params: { applied: summary.applied, rejected: summary.rejected } }
}

/** The card's dataset.state; an undone card keeps "undone" until something is applied again. */
export function reviewCardStateDecision(summary, currentState) {
  if (currentState === "undone" && !summary.applied) return "undone"
  return summary.applied && !summary.pending ? "applied" : summary.pending ? "pending" : "resolved"
}

/**
 * The bulk/undo affordances after a refresh. The two selection buttons are decided by the ticked
 * open rows alone (they overwrite the bulk decision), exactly like the controller's inline code.
 */
export function reviewAffordanceDecision(summary, { selectedCount = 0, appliedBatchCount = 0, hasUndoAction = false } = {}) {
  return {
    acceptAllDisabled: !summary.pending,
    rejectAllDisabled: !summary.pending,
    applyDisabled: selectedCount === 0,
    rejectSelectedDisabled: selectedCount === 0,
    undoHidden: appliedBatchCount === 0 || !hasUndoAction,
  }
}

// --- F-7 overflow marker + persistent review strip (Phase 2 dock slice 1) ------------------------

/**
 * The box as it would be once the open proposals land: the live box overlaid with every still-open
 * staged field for the same box. The F-7 marker measures THIS staged box (the staged after-text
 * plus any staged size/font/geometry), never the current live text. Rejected and applied rows are
 * left out: a rejected proposal will never land, and an applied one is already part of the live
 * box. Mirrors applyOne's write rule (`after === undefined` deletes the field).
 */
export function stagedBoxAfterOpenChanges(review, page, box) {
  const staged = { ...box }
  for (const change of review?.changes ?? []) {
    if (change?.kind !== "modified" || !change.field) continue
    if (change.pageId !== page?.id || change.boxId !== box?.id) continue
    if (change.status !== "pending" && change.status !== "accepted") continue
    if (change.after === undefined) delete staged[change.field]
    else staged[change.field] = change.after
  }
  return staged
}

/**
 * The overflow/fit marker one proposal row shows (F-7). `measure` is the controller's measurement
 * of the STAGED after-text: true/false when canvas 2d measurement ran, null when it is unavailable
 * (headless/test DOMs where getContext("2d") is missing) or the box cannot be resolved. Only
 * dialogue-text proposals (a modified text field or an added box) carry a marker, and a dead
 * (rejected) proposal shows none; an unmeasurable row shows the honest "not checked" marker — a
 * fit result is never fabricated.
 */
export function rowOverflowDecision(change, measure) {
  const dialogueText = change?.kind === "added" || (change?.kind === "modified" && change.field === "text")
  if (!dialogueText || change.status === "rejected") return null
  if (measure === null || measure === undefined) {
    return { state: "unknown", key: "agent.review.overflow.unknown", params: {} }
  }
  return measure
    ? { state: "overflow", key: "agent.review.overflow.yes", params: {} }
    : { state: "fit", key: "agent.review.overflow.no", params: {} }
}

/**
 * The persistent review strip's content. Null when the session has no open work — the strip
 * appears only while review work exists. `overflowing`/`unknown` count the open dialogue-text rows
 * whose staged after-text still overflows / could not be measured: the strip states the overflow
 * count when any row overflows and says "not checked" when any row could not be measured, so it
 * never claims a fit it did not verify. The full card stays the expanded detail view behind the
 * strip's "View changes" button.
 */
export function reviewStripDecision(summary, { overflowing = 0, unknown = 0 } = {}) {
  const open = (summary?.pending ?? 0) + (summary?.accepted ?? 0)
  if (!open) return null
  const notes = []
  if (overflowing > 0) notes.push({ state: "overflow", key: "agent.review.strip.overflowCount", params: { count: overflowing } })
  if (unknown > 0) notes.push({ state: "unknown", key: "agent.review.overflow.unknown", params: {} })
  return {
    open,
    summaryKey: "agent.review.strip.summary",
    summaryParams: { count: open },
    notes,
    viewKey: "agent.review.strip.view",
  }
}
