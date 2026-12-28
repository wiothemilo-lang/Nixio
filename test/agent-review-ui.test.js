import assert from "node:assert/strict"
import test from "node:test"
import {
  acceptAllTargetIds,
  createAiApplyLog,
  createAppliedBatchLog,
  createReviewDecisionFlow,
  initialRowCheckState,
  isOpenChange,
  isUndoableApply,
  planAcceptIds,
  refreshedRowDecision,
  reviewAffordanceDecision,
  reviewApplyRefusal,
  reviewBadgeDecision,
  reviewCardStateDecision,
  reviewStripDecision,
  rowOverflowDecision,
  selectedOpenChanges,
  stagedBoxAfterOpenChanges,
  undoBatchRefusal,
} from "../src/agent-review-ui.js"
import { createReviewSession, reviewActionLabel, reviewConfirmThreshold, reviewNeedsConfirmation } from "../src/agent-review.js"
import { translate } from "../src/i18n.js"

// Expected values in this file were recorded by running the pre-extraction code (swarm P1-5):
// the engine pins via src/agent-review.js directly, the controller pins via a fake-DOM drive of
// setupChat (13 scenarios: display, apply, undo, row-reject, 21-change confirm, F-9 refusal,
// bulk-set, reject-all) whose BEFORE/AFTER outputs are byte-identical.

const change = (id, extra = {}) => ({
  id,
  kind: "modified",
  field: "text",
  pageId: "p1",
  pageIndex: 1,
  pageName: "01.png",
  boxId: `box-${id}`,
  status: "pending",
  blocked: false,
  before: "a",
  after: "b",
  ...extra,
})
const changes = (n, extra = {}) => Array.from({ length: n }, (_, i) => change(`c${i + 1}`, extra))
const summary = (extra = {}) => ({ total: 0, pending: 0, accepted: 0, applied: 0, rejected: 0, blocked: 0, ...extra })
const t = (key, params) => translate("vi", key, params)

// --- AI-apply bookkeeping ---------------------------------------------------------------------

test("aiApplyLog: undo-latest on an empty log reports NOTHING_TO_UNDO", () => {
  const log = createAiApplyLog()
  assert.deepEqual(log.undoLatest(), { ok: false, reason: "NOTHING_TO_UNDO" })
})

test("aiApplyLog: undo-latest walks batches newest first and forgets each undone batch", () => {
  const log = createAiApplyLog()
  const calls = []
  const batchA = { id: "batch-a" }
  const batchB = { id: "batch-b" }
  log.remember({ batch: batchA, undo: () => { calls.push("a"); return true }, count: 1 })
  log.remember({ batch: batchB, undo: () => { calls.push("b"); return true }, count: 2 })

  assert.deepEqual(log.undoLatest(), { ok: true, count: 2 })
  assert.deepEqual(calls, ["b"], "the newest batch is undone first")
  assert.deepEqual(log.undoLatest(), { ok: true, count: 1 })
  assert.deepEqual(calls, ["b", "a"], "then the batch applied before it")
  assert.deepEqual(log.undoLatest(), { ok: false, reason: "NOTHING_TO_UNDO" })
})

test("aiApplyLog: a refused undo reports UNDO_REFUSED and keeps the batch as latest", () => {
  const log = createAiApplyLog()
  const batch = { id: "batch-a" }
  let attempts = 0
  log.remember({ batch, undo: () => { attempts++; return false }, count: 3 })

  assert.deepEqual(log.undoLatest(), { ok: false, reason: "UNDO_REFUSED" })
  assert.deepEqual(log.undoLatest(), { ok: false, reason: "UNDO_REFUSED" })
  assert.equal(attempts, 2, "the refused batch stays latest and is retried, not dropped")
})

test("aiApplyLog: forget removes only the entry with the matching batch identity", () => {
  const log = createAiApplyLog()
  const batchA = { id: "a" }
  const batchB = { id: "b" }
  const undone = []
  log.remember({ batch: batchA, undo: () => { undone.push("a"); return true }, count: 1 })
  log.remember({ batch: batchB, undo: () => { undone.push("b"); return true }, count: 1 })

  log.forget({ id: "unknown" })
  assert.deepEqual(log.undoLatest(), { ok: true, count: 1 })
  assert.deepEqual(undone, ["b"], "an unknown batch forgets nothing")

  log.forget(batchA)
  assert.deepEqual(log.undoLatest(), { ok: false, reason: "NOTHING_TO_UNDO" }, "batch A was forgotten while B was already undone")
})

test("appliedBatchLog: mirrors the card's own undo stack (remember/contains/latest/forget/size)", () => {
  const log = createAppliedBatchLog()
  const a = { actionToken: "t1" }
  const b = { actionToken: "t2" }
  assert.equal(log.size(), 0)
  assert.equal(log.latest(), null)
  assert.equal(log.contains(a), false)

  log.remember(a)
  log.remember(b)
  assert.equal(log.size(), 2)
  assert.equal(log.latest(), b)
  assert.equal(log.contains(a), true)

  log.forget(a)
  assert.equal(log.contains(a), false)
  assert.equal(log.size(), 1)
  assert.equal(log.latest(), b, "forgetting the older batch keeps the newest as latest")

  log.forget({ actionToken: "nope" })
  assert.equal(log.size(), 1, "forgetting an untracked batch is a no-op")
})

// --- Accept decision flow ------------------------------------------------------------------------

test("planAcceptIds: no chosen rows means none (unknown ids, or only applied/rejected rows)", () => {
  const list = [change("c1"), change("c2", { status: "applied" }), change("c3", { status: "rejected" })]
  assert.deepEqual(planAcceptIds(list, ["nope"]), { kind: "none" })
  assert.deepEqual(planAcceptIds(list, ["c2", "c3"]), { kind: "none" }, "applied and rejected rows are never chosen")
  assert.deepEqual(planAcceptIds([], ["c1"]), { kind: "none" })
})

test("planAcceptIds: below the confirm threshold a full accept applies with rejectOthers, a partial accept without", () => {
  const list = changes(2)
  assert.deepEqual(planAcceptIds(list, ["c1", "c2"]), { kind: "apply", ids: ["c1", "c2"], rejectOthers: true })
  assert.deepEqual(planAcceptIds(list, ["c1", "c2"], { partial: true }), { kind: "apply", ids: ["c1", "c2"], rejectOthers: false })
  assert.deepEqual(planAcceptIds(list, ["c1"], { partial: true }), { kind: "apply", ids: ["c1"], rejectOthers: false })
})

test("planAcceptIds: the confirm threshold is 20 — 20 changes apply on one click, 21 need confirmation", () => {
  assert.equal(reviewConfirmThreshold, 20)
  // Engine pins recorded by running reviewNeedsConfirmation on the pre-extraction code.
  assert.deepEqual(reviewNeedsConfirmation(changes(20)), { required: false, count: 20, pages: 1, boxes: 20, removals: 0 })
  assert.deepEqual(reviewNeedsConfirmation(changes(21)), { required: true, count: 21, pages: 1, boxes: 21, removals: 0 })

  assert.deepEqual(planAcceptIds(changes(20), changes(20).map((c) => c.id)).kind, "apply")
  const plan = planAcceptIds(changes(21), changes(21).map((c) => c.id))
  assert.equal(plan.kind, "confirm")
  assert.equal(plan.textKey, "agent.review.confirmMany")
  assert.deepEqual(plan.textParams, { count: 21, pages: 1, removals: 0 })
  assert.equal(plan.partial, false)
  assert.deepEqual(plan.ids, changes(21).map((c) => c.id), "the confirm re-run keeps the original id set")

  const confirmed = planAcceptIds(changes(21), changes(21).map((c) => c.id), { confirmed: true })
  assert.deepEqual(confirmed, { kind: "apply", ids: changes(21).map((c) => c.id), rejectOthers: true })
})

test("planAcceptIds: any removal requires confirmation even for a single change, with the removals wording", () => {
  const list = [change("c1", { kind: "removed", field: "" })]
  assert.deepEqual(reviewNeedsConfirmation(list), { required: true, count: 1, pages: 1, boxes: 1, removals: 1 })
  const plan = planAcceptIds(list, ["c1"])
  assert.equal(plan.kind, "confirm")
  assert.equal(plan.textKey, "agent.review.confirmRemovals")
  assert.deepEqual(plan.textParams, { count: 1, pages: 1, removals: 1 })
  assert.equal(t(plan.textKey, plan.textParams), "Áp dụng 1 thay đổi, trong đó xóa 1 khung? Có thể hoàn tác bằng một bước.")
})

test("planAcceptIds: the chosen set excludes applied/rejected rows and follows the review list order", () => {
  const list = [change("c1"), change("c2", { status: "applied" }), change("c3"), change("c4", { status: "rejected" })]
  // The chosen set filters the review's changes (list order), not the requested id order.
  assert.deepEqual(planAcceptIds(list, ["c4", "c3", "c2", "c1"]), { kind: "apply", ids: ["c1", "c3"], rejectOthers: true })
})

// --- Bulk-action set statements --------------------------------------------------------------------

test("acceptAllTargetIds: accept-all targets every non-blocked row (blocked rows need an explicit tick)", () => {
  const list = [
    change("c1"),
    change("c2", { blocked: true }),
    change("c3", { status: "rejected" }),
    change("c4", { status: "applied" }),
  ]
  assert.deepEqual(acceptAllTargetIds(list), ["c1", "c3", "c4"], "only blocked rows are skipped; acceptIds filters the rest")
  assert.deepEqual(acceptAllTargetIds([]), [])
})

test("selectedOpenChanges: a bulk action applies to the open rows the user still has ticked", () => {
  const list = [
    change("c1"),
    change("c2"),
    change("c3", { status: "accepted" }),
    change("c4", { status: "applied" }),
    change("c5", { status: "rejected" }),
  ]
  const ticked = new Set(["c1", "c3", "c4", "c5"])
  const selected = selectedOpenChanges(list, (c) => ticked.has(c.id))
  assert.deepEqual(selected.map((c) => c.id), ["c1", "c3"], "unticked c2 and non-open c4/c5 are excluded")
  assert.deepEqual(selectedOpenChanges(list, () => false), [])
})

// --- Apply/reject decision flow (injected fakes) -----------------------------------------------------

function flowHarness(overrides = {}) {
  const calls = { setStatus: [], checkpoint: [], render: 0, recordDecisions: [], applyChanges: [], rejectChanges: [], commitLiveForm: 0, takeSnapshot: 0, onBusy: 0 }
  const flow = createReviewDecisionFlow({
    getProjectId: () => "project-open",
    isBusy: () => false,
    onBusy: () => { calls.onBusy++ },
    commitLiveForm: () => { calls.commitLiveForm++ },
    takeSnapshot: () => { calls.takeSnapshot++; return { snap: true } },
    getPages: () => [{ id: "p1" }],
    getGlossaryField: () => ({ id: "glossary" }),
    setStatus: (message) => calls.setStatus.push(message),
    t: (key, params) => ({ key, params }),
    checkpoint: (snapshot, meta) => { calls.checkpoint.push({ snapshot, meta }); return { id: "tok-1" } },
    render: () => { calls.render++ },
    recordDecisions: (applied, rejected, projectId) => calls.recordDecisions.push({ applied, rejected, projectId }),
    applyChanges: (args) => { calls.applyChanges.push(args); return { applied: [], rejected: [], conflicted: [] } },
    rejectChanges: (review, ids) => { calls.rejectChanges.push({ review, ids }); return [] },
    ...overrides,
  })
  return { flow, calls }
}

test("applyReviewChanges: a cross-project review is refused before any side effect (F-9 PROJECT_MISMATCH)", () => {
  const { flow, calls } = flowHarness()
  const review = { projectId: "project-origin", changes: [change("c1"), change("c2")] }
  const outcome = flow.applyReviewChanges(review, ["c1", "c2"])

  assert.deepEqual(outcome, { applied: [], rejected: [], conflicted: [], refused: true, reason: "PROJECT_MISMATCH" })
  assert.deepEqual(calls.setStatus, [{ key: "agent.review.conflicts", params: { count: 2 } }], "open rows count surfaces via the conflicts status")
  assert.equal(calls.applyChanges.length, 0, "the engine is never reached")
  assert.equal(calls.checkpoint.length, 0)
  assert.equal(calls.recordDecisions.length, 0, "no rejection memory is written")
  assert.equal(calls.commitLiveForm, 0)
  assert.equal(calls.takeSnapshot, 0)
  assert.equal(calls.render, 0)
})

test("reviewApplyRefusal: the status count is the open rows, falling back to the whole list, then 0", () => {
  // Counts recorded by running the pre-extraction inline expression verbatim.
  assert.equal(reviewApplyRefusal(null, "project-open"), null)
  assert.equal(reviewApplyRefusal({ projectId: "project-open", changes: [] }, "project-open"), null)
  assert.deepEqual(
    reviewApplyRefusal({ projectId: "other", changes: [change("c1"), change("c2", { status: "applied" })] }, "project-open").statusParams,
    { count: 1 },
  )
  assert.deepEqual(
    reviewApplyRefusal({ projectId: "other", changes: [change("c1", { status: "applied" }), change("c2", { status: "applied" })] }, "project-open").statusParams,
    { count: 2 },
    "no open rows falls back to the whole change list",
  )
  assert.deepEqual(reviewApplyRefusal({ projectId: "other" }, "project-open").statusParams, { count: 0 })
  assert.deepEqual(reviewApplyRefusal({ projectId: "other", changes: null }, "project-open").statusParams, { count: 0 })
  assert.deepEqual(reviewApplyRefusal({ projectId: "other", changes: [] }, "project-open").statusParams, { count: 0 })
  assert.equal(reviewApplyRefusal({ projectId: "other", changes: [] }, "project-open").reason, "PROJECT_MISMATCH")
})

test("applyReviewChanges: the project refusal is decided before the busy refusal", () => {
  const { flow, calls } = flowHarness({ isBusy: () => true })
  const outcome = flow.applyReviewChanges({ projectId: "project-origin", changes: [change("c1")] }, ["c1"])
  assert.equal(outcome.refused, true)
  assert.equal(outcome.reason, "PROJECT_MISMATCH")
  assert.equal(calls.onBusy, 0, "busy is never reported when the project already mismatches")
})

test("applyReviewChanges: a busy project reports busy and applies nothing", () => {
  const { flow, calls } = flowHarness({ isBusy: () => true })
  const review = { projectId: "project-open", changes: [change("c1")] }
  const outcome = flow.applyReviewChanges(review, ["c1"])
  assert.deepEqual(outcome, { applied: [], rejected: [], conflicted: [] })
  assert.equal(calls.onBusy, 1)
  assert.equal(calls.applyChanges.length, 0)
  assert.equal(calls.recordDecisions.length, 0)
  assert.equal(calls.setStatus.length, 0)
})

test("applyReviewChanges: a successful batch mints exactly one checkpoint, renders, and records under the pinned origin", () => {
  const applied = [change("c1")]
  const rejected = [change("c2")]
  const calls = { checkpoint: [], render: 0, recordDecisions: [], applyChanges: [] }
  const flow = createReviewDecisionFlow({
    getProjectId: () => "project-origin",
    takeSnapshot: () => ({ snap: true }),
    getPages: () => [{ id: "p1" }],
    getGlossaryField: () => ({ id: "glossary" }),
    t: (key, params) => ({ key, params }),
    checkpoint: (snapshot, meta) => { calls.checkpoint.push({ snapshot, meta }); return { id: "tok-1" } },
    render: () => { calls.render++ },
    recordDecisions: (a, r, p) => calls.recordDecisions.push({ applied: a, rejected: r, projectId: p }),
    applyChanges: (args) => { calls.applyChanges.push(args); return { applied, rejected, conflicted: [] } },
  })
  const review = { projectId: "project-origin", changes: [change("c1"), change("c2")] }
  const outcome = flow.applyReviewChanges(review, ["c1", "c2"])

  assert.equal(calls.applyChanges.length, 1)
  assert.deepEqual(calls.applyChanges[0], {
    pages: [{ id: "p1" }],
    session: review,
    ids: ["c1", "c2"],
    glossaryField: { id: "glossary" },
    rejectOthers: true,
    projectId: "project-origin",
  })
  assert.equal(calls.checkpoint.length, 1, "one checkpoint per successful apply batch")
  assert.deepEqual(calls.checkpoint[0].snapshot, { snap: true })
  assert.deepEqual(calls.checkpoint[0].meta, { label: "Chấp nhận 1/2 thay đổi từ Trợ lý AI", kind: "ai" })
  assert.deepEqual(outcome.actionToken, { id: "tok-1" })
  assert.equal(calls.render, 1)
  assert.deepEqual(calls.recordDecisions, [{ applied, rejected, projectId: "project-origin" }])
  assert.equal(reviewActionLabel(applied, rejected), "Chấp nhận 1/2 thay đổi từ Trợ lý AI")
})

test("applyReviewChanges: an empty apply batch creates no checkpoint and no render, but still records decisions", () => {
  const rejected = [change("c2")]
  const calls = { checkpoint: [], render: 0, recordDecisions: [] }
  const flow = createReviewDecisionFlow({
    getProjectId: () => "project-open",
    checkpoint: (...args) => { calls.checkpoint.push(args); return { id: "tok" } },
    render: () => { calls.render++ },
    recordDecisions: (a, r, p) => calls.recordDecisions.push({ applied: a, rejected: r, projectId: p }),
    applyChanges: () => ({ applied: [], rejected, conflicted: [] }),
  })
  const outcome = flow.applyReviewChanges({ projectId: "project-open", changes: [change("c2")] }, [])
  assert.equal(calls.checkpoint.length, 0, "an empty batch creates no checkpoint (contract §8)")
  assert.equal(calls.render, 0)
  assert.equal(outcome.actionToken, undefined)
  assert.deepEqual(calls.recordDecisions, [{ applied: [], rejected, projectId: "project-open" }])
})

test("applyReviewChanges: rejectOthers passes through (default true, partial accept false)", () => {
  const seen = []
  const flow = createReviewDecisionFlow({
    getProjectId: () => "project-open",
    applyChanges: (args) => { seen.push(args.rejectOthers); return { applied: [], rejected: [], conflicted: [] } },
  })
  const review = { projectId: "project-open", changes: [change("c1")] }
  flow.applyReviewChanges(review, ["c1"])
  flow.applyReviewChanges(review, ["c1"], { rejectOthers: false })
  assert.deepEqual(seen, [true, false])
})

test("applyReviewChanges: decisions are recorded under the review's pinned origin; a falsy origin stays null", () => {
  const recorded = []
  const appliedArgs = []
  let open = "project-origin"
  const flow = createReviewDecisionFlow({
    getProjectId: () => open,
    recordDecisions: (a, r, p) => recorded.push(p),
    applyChanges: (args) => { appliedArgs.push(args.projectId); return { applied: [change("c1")], rejected: [], conflicted: [] } },
    checkpoint: () => ({ id: "tok" }),
  })
  flow.applyReviewChanges({ projectId: "project-origin", changes: [change("c1")] }, ["c1"])
  open = null
  flow.applyReviewChanges({ projectId: null, changes: [change("c1")] }, ["c1"])
  flow.applyReviewChanges(null, ["c1"])
  assert.deepEqual(recorded, ["project-origin", null, null], "falsy and missing origins stay memory-only (null), never the open project")
  assert.deepEqual(appliedArgs, ["project-origin", null, null])
})

test("applyReviewChanges: a falsy-origin review is refused while a different project is open (F-9 pin)", () => {
  const { flow, calls } = flowHarness({ getProjectId: () => "project-open" })
  const outcome = flow.applyReviewChanges({ projectId: null, changes: [change("c1")] }, ["c1"])
  assert.deepEqual(outcome, { applied: [], rejected: [], conflicted: [], refused: true, reason: "PROJECT_MISMATCH" })
  assert.deepEqual(calls.setStatus, [{ key: "agent.review.conflicts", params: { count: 1 } }])
  assert.equal(calls.applyChanges.length, 0)
  assert.equal(calls.recordDecisions.length, 0)
})

test("rejectIds: nothing rejected records nothing; a rejection is recorded under the pinned origin", () => {
  const recorded = []
  const rejectedRows = [change("c1"), change("c2")]
  const flow = createReviewDecisionFlow({
    getProjectId: () => "project-origin",
    recordDecisions: (a, r, p) => recorded.push({ applied: a, rejected: r, projectId: p }),
    rejectChanges: (review, ids) => (ids.length ? rejectedRows : []),
  })

  assert.deepEqual(flow.rejectIds({ projectId: "project-origin", changes: [] }, []), { kind: "none" })
  assert.deepEqual(recorded, [])

  const decision = flow.rejectIds({ projectId: "project-origin", changes: rejectedRows }, ["c1", "c2"])
  assert.equal(decision.kind, "rejected")
  assert.equal(decision.count, 2)
  assert.deepEqual(decision.rejected, rejectedRows)
  assert.deepEqual(recorded, [{ applied: [], rejected: rejectedRows, projectId: "project-origin" }])

  // Falsy origin is allowed while getProjectId() is still that same falsy project (F-10 guard).
  const falsyFlow = createReviewDecisionFlow({
    getProjectId: () => null,
    recordDecisions: (a, r, p) => recorded.push({ applied: a, rejected: r, projectId: p }),
    rejectChanges: (review, ids) => (ids.length ? rejectedRows : []),
  })
  const falsy = falsyFlow.rejectIds({ projectId: null, changes: rejectedRows }, ["c1"])
  assert.equal(falsy.kind, "rejected")
  assert.deepEqual(recorded.at(-1), { applied: [], rejected: rejectedRows, projectId: null })
})

test("rejectIds: a cross-project review is refused before any side effect (F-10 PROJECT_MISMATCH)", () => {
  const rejectedRow = change("c1")
  const { flow, calls } = flowHarness({
    isBusy: () => true,
    rejectChanges: (review, ids) => { calls.rejectChanges.push({ review, ids }); return [rejectedRow] },
  })
  const review = { projectId: "project-origin", changes: [change("c1"), change("c2", { status: "applied" })] }

  const decision = flow.rejectIds(review, ["c1"])
  assert.deepEqual(decision, { kind: "refused", refused: true, reason: "PROJECT_MISMATCH" })
  assert.deepEqual(calls.setStatus, [{ key: "agent.review.conflicts", params: { count: 1 } }], "status count is the open rows")
  assert.equal(calls.rejectChanges.length, 0, "engine rejectChanges never reached")
  assert.equal(calls.recordDecisions.length, 0, "no rejection memory written")
  assert.equal(calls.onBusy, 0, "project refusal is decided before the busy refusal")
  assert.equal(calls.checkpoint.length, 0)
  assert.equal(calls.render, 0)

  // Switching back to the review's origin project re-enables rejecting rows.
  const reopened = flowHarness({
    rejectChanges: () => [rejectedRow],
  })
  assert.equal(reopened.flow.rejectIds({ projectId: "project-open", changes: [change("c1")] }, ["c1"]).kind, "rejected")
})

test("rejectIds: falsy origin review is allowed only while the same falsy project is open", () => {
  const rejectedRow = change("c1")
  const allowed = flowHarness({ getProjectId: () => null, rejectChanges: () => [rejectedRow] })
  assert.equal(allowed.flow.rejectIds({ projectId: null, changes: [change("c1")] }, ["c1"]).kind, "rejected")

  const switched = flowHarness({ getProjectId: () => "project-open", rejectChanges: () => [rejectedRow] })
  const refused = switched.flow.rejectIds({ projectId: null, changes: [change("c1")] }, ["c1"])
  assert.equal(refused.reason, "PROJECT_MISMATCH")
  assert.equal(switched.calls.rejectChanges.length, 0)
})

// --- Review-card display decisions --------------------------------------------------------------------

test("reviewBadgeDecision: badge key/params per summary, with the undone pin only while nothing is applied", () => {
  // Rendered strings pinned by the pre-extraction fake-DOM drive (BEFORE snapshots).
  const cases = [
    [summary({ total: 2, pending: 2 }), {}, "agent.review.badge.pending", { count: 2 }, "2 chờ duyệt"],
    [summary({ total: 2, applied: 2 }), {}, "agent.review.badge.applied", { count: 2 }, "Đã áp dụng 2"],
    [summary({ total: 2, applied: 1, rejected: 1 }), {}, "agent.review.badge.mixed", { applied: 1, rejected: 1 }, "1 áp dụng · 1 từ chối"],
    [summary({ total: 2, rejected: 2 }), {}, "agent.review.badge.mixed", { applied: 0, rejected: 2 }, "0 áp dụng · 2 từ chối"],
    [summary({ total: 3, pending: 1, applied: 1, rejected: 1 }), {}, "agent.review.badge.pending", { count: 1 }, "1 chờ duyệt"],
    [summary({ total: 2, pending: 2 }), { undone: true }, "agent.review.badge.undone", {}, "Đã hoàn tác"],
    [summary({ total: 2, applied: 2 }), { undone: true }, "agent.review.badge.applied", { count: 2 }, "Đã áp dụng 2"],
  ]
  for (const [s, opts, key, params, rendered] of cases) {
    const decision = reviewBadgeDecision(s, opts)
    assert.deepEqual(decision, { key, params })
    assert.equal(t(decision.key, decision.params), rendered)
  }
})

test("reviewCardStateDecision: applied/pending/resolved, and an undone card keeps its state until re-applied", () => {
  assert.equal(reviewCardStateDecision(summary({ total: 2, pending: 2 }), undefined), "pending")
  assert.equal(reviewCardStateDecision(summary({ total: 2, applied: 2 }), "pending"), "applied")
  assert.equal(reviewCardStateDecision(summary({ total: 2, rejected: 2 }), "pending"), "resolved")
  assert.equal(reviewCardStateDecision(summary({ total: 3, pending: 1, applied: 1 }), "applied"), "pending")
  assert.equal(reviewCardStateDecision(summary({ total: 2, pending: 2 }), "undone"), "undone")
  assert.equal(reviewCardStateDecision(summary({ total: 2, applied: 2 }), "undone"), "applied")
})

test("reviewAffordanceDecision: bulk buttons follow pending, selection buttons follow the ticked open rows, undo follows the batch log", () => {
  // Fresh card (drive S1): everything enabled except undo.
  assert.deepEqual(reviewAffordanceDecision(summary({ total: 2, pending: 2 }), { selectedCount: 2, appliedBatchCount: 0, hasUndoAction: true }), {
    acceptAllDisabled: false, rejectAllDisabled: false, applyDisabled: false, rejectSelectedDisabled: false, undoHidden: true,
  })
  // After apply (drive S2): nothing pending, nothing ticked, one batch -> only undo stays available.
  assert.deepEqual(reviewAffordanceDecision(summary({ total: 2, applied: 2 }), { selectedCount: 0, appliedBatchCount: 1, hasUndoAction: true }), {
    acceptAllDisabled: true, rejectAllDisabled: true, applyDisabled: true, rejectSelectedDisabled: true, undoHidden: false,
  })
  // Partial apply with an unticked row left open (drive S7b): the selection buttons are decided by
  // the ticked open rows alone and overwrite the bulk decision.
  assert.deepEqual(reviewAffordanceDecision(summary({ total: 3, pending: 1, applied: 2 }), { selectedCount: 0, appliedBatchCount: 1, hasUndoAction: true }), {
    acceptAllDisabled: false, rejectAllDisabled: false, applyDisabled: true, rejectSelectedDisabled: true, undoHidden: false,
  })
  // No undo action injected: undo stays hidden even with batches.
  assert.equal(reviewAffordanceDecision(summary({ total: 2, applied: 2 }), { selectedCount: 0, appliedBatchCount: 1, hasUndoAction: false }).undoHidden, true)
  assert.equal(reviewAffordanceDecision(summary({ total: 2, applied: 2 }), { selectedCount: 0, appliedBatchCount: 0, hasUndoAction: true }).undoHidden, true)
})

test("row decisions: actionable rows are the open ones; rejected rows uncheck; a missing change reads as rejected", () => {
  assert.equal(isOpenChange(change("c1")), true)
  assert.equal(isOpenChange(change("c1", { status: "accepted" })), true)
  assert.equal(isOpenChange(change("c1", { status: "applied" })), false)
  assert.equal(isOpenChange(change("c1", { status: "rejected" })), false)
  assert.equal(isOpenChange(undefined), false)

  assert.deepEqual(initialRowCheckState(change("c1")), { checked: true, disabled: false })
  assert.deepEqual(initialRowCheckState(change("c1", { status: "rejected" })), { checked: false, disabled: false })
  assert.deepEqual(initialRowCheckState(change("c1", { blocked: true })), { checked: false, disabled: false })
  assert.deepEqual(initialRowCheckState(change("c1", { status: "applied" })), { checked: true, disabled: true })

  assert.deepEqual(refreshedRowDecision(change("c1")), {
    status: "pending", open: true, conflictHidden: true, checkboxDisabled: false, uncheck: false, actionsDisabled: false,
  })
  assert.deepEqual(refreshedRowDecision(change("c1", { status: "rejected" })), {
    status: "rejected", open: false, conflictHidden: true, checkboxDisabled: true, uncheck: true, actionsDisabled: true,
  })
  assert.deepEqual(refreshedRowDecision(undefined), {
    status: "rejected", open: false, conflictHidden: true, checkboxDisabled: true, uncheck: true, actionsDisabled: true,
  })
  assert.equal(refreshedRowDecision(change("c1", { conflict: true })).conflictHidden, false)
})

test("undo decisions: a batch is undo-remembered only with applied rows and a token, and undo eligibility needs tracking plus the origin project", () => {
  assert.equal(isUndoableApply({ applied: [change("c1")], actionToken: { id: "t" } }), true)
  assert.equal(isUndoableApply({ applied: [], actionToken: { id: "t" } }), false)
  assert.equal(isUndoableApply({ applied: [change("c1")] }), false)
  assert.equal(isUndoableApply(null), false)

  const batch = { actionToken: { id: "t" } }
  assert.equal(undoBatchRefusal({ batch: null, tracked: false, reviewProjectId: "p", currentProjectId: "p" }), "NO_BATCH")
  assert.equal(undoBatchRefusal({ batch, tracked: false, reviewProjectId: "p", currentProjectId: "p" }), "NOT_TRACKED")
  assert.equal(undoBatchRefusal({ batch, tracked: true, reviewProjectId: "p-origin", currentProjectId: "p-open" }), "PROJECT_MISMATCH")
  assert.equal(undoBatchRefusal({ batch, tracked: true, reviewProjectId: "p", currentProjectId: "p" }), null)
})

// --- Engine session shape the flow wraps (read-only engine, recorded pins) ------------------------------

test("the review session summary the display decisions read keeps its shape", () => {
  const pages = [{
    id: "p1", name: "01.png", image: { naturalWidth: 800, naturalHeight: 1200 },
    boxes: [{ id: "b1", text: "Cũ", x: 0.1, y: 0.1, w: 0.3, h: 0.1, size: 24 }],
    unplaced: [],
  }]
  const session = createReviewSession({ turnId: "t1", projectId: "proj-1", pages })
  session.add([
    { id: "c1", kind: "modified", field: "text", pageId: "p1", pageIndex: 1, boxId: "b1", before: "Cũ", after: "Mới", status: "pending", blocked: false },
    { id: "c2", kind: "modified", field: "size", pageId: "p1", pageIndex: 1, boxId: "b1", before: 24, after: 32, status: "pending", blocked: false },
  ])
  session.setStatus("c2", "rejected")
  session.changes[0].blocked = true
  // Recorded from the pre-extraction engine run.
  assert.deepEqual(session.summary(), { total: 2, pending: 1, accepted: 0, applied: 0, rejected: 1, blocked: 1 })
})

// --- F-7 overflow marker + persistent review strip (Phase 2 dock slice 1) -------------------------

test("stagedBoxAfterOpenChanges: the staged box overlays only the still-open fields of the same box", () => {
  const page = { id: "p1" }
  const box = { id: "b1", text: "live", size: 24, color: "#000", uppercase: true, w: 0.2, h: 0.1 }
  const review = { changes: [
    change("c1", { boxId: "b1", field: "text", after: "staged" }),
    change("c2", { boxId: "b1", field: "size", after: 32, status: "accepted" }),
    change("c3", { boxId: "b1", field: "color", after: "#fff", status: "rejected" }),
    change("c4", { boxId: "b1", field: "uppercase", after: false, status: "applied" }),
    change("c5", { boxId: "other", field: "w", after: 0.9 }),
    change("c6", { boxId: "b1", pageId: "p2", field: "h", after: 0.9 }),
    change("c7", { boxId: "b1", kind: "added", field: "rotation", after: 45 }),
    change("c8", { boxId: "b1", field: "uppercase", after: undefined }),
    change("c9", { boxId: "b1", field: "", after: "fieldless" }),
  ] }
  const staged = stagedBoxAfterOpenChanges(review, page, box)
  assert.equal(staged.text, "staged", "an open text proposal overlays the live text")
  assert.equal(staged.size, 32, "an accepted proposal still counts as open")
  assert.equal(staged.color, "#000", "a rejected proposal never lands in the staged box")
  assert.equal(staged.w, 0.2, "another box's proposal is left out")
  assert.equal(staged.h, 0.1, "another page's proposal is left out")
  assert.equal(staged.rotation, undefined, "a non-modified change is left out")
  assert.equal(staged[""], undefined, "a modified change with no field names nothing to overlay")
  assert.equal(staged.uppercase, undefined, "an open proposal with undefined after deletes the field, like applyOne")
  assert.equal(staged.id, "b1", "the live box fields ride along")
  assert.notEqual(staged, box, "the live box itself is never mutated")

  // Missing review/page/box resolve to the plain live box instead of throwing.
  assert.deepEqual(stagedBoxAfterOpenChanges(null, page, box), box)
  assert.deepEqual(stagedBoxAfterOpenChanges(review, null, box), box)
  assert.deepEqual(stagedBoxAfterOpenChanges({ changes: null }, page, box), box)
})

test("rowOverflowDecision: dialogue-text rows show fit/overflow/not-checked; other rows and dead proposals show nothing", () => {
  // Non-dialogue-text rows never carry a marker, measurable or not.
  assert.equal(rowOverflowDecision(change("c1", { field: "size" }), true), null)
  assert.equal(rowOverflowDecision(change("c1", { kind: "removed", field: "" }), true), null)
  assert.equal(rowOverflowDecision(change("c1", { kind: "layer" }), null), null)
  assert.equal(rowOverflowDecision(null, true), null)
  assert.equal(rowOverflowDecision(undefined, undefined), null)

  // A rejected proposal is dead: no marker, even when measurement ran.
  assert.equal(rowOverflowDecision(change("c1", { status: "rejected" }), true), null)
  assert.equal(rowOverflowDecision(change("c1", { status: "rejected" }), null), null)

  // An added box is a dialogue-text proposal too.
  assert.deepEqual(rowOverflowDecision(change("c1", { kind: "added", field: "" }), null), {
    state: "unknown", key: "agent.review.overflow.unknown", params: {},
  })

  // Unmeasurable (headless DOM, unresolvable box) shows the honest not-checked marker.
  assert.deepEqual(rowOverflowDecision(change("c1"), null), {
    state: "unknown", key: "agent.review.overflow.unknown", params: {},
  })
  assert.deepEqual(rowOverflowDecision(change("c1"), undefined), {
    state: "unknown", key: "agent.review.overflow.unknown", params: {},
  })

  // Measured rows report the real result; applied rows keep the marker (staged == live then).
  assert.deepEqual(rowOverflowDecision(change("c1"), true), {
    state: "overflow", key: "agent.review.overflow.yes", params: {},
  })
  assert.deepEqual(rowOverflowDecision(change("c1"), false), {
    state: "fit", key: "agent.review.overflow.no", params: {},
  })
  assert.deepEqual(rowOverflowDecision(change("c1", { status: "applied" }), false), {
    state: "fit", key: "agent.review.overflow.no", params: {},
  })
})

test("reviewStripDecision: null without open work; otherwise the open count plus honest overflow notes", () => {
  // No open work (or no summary at all) means no strip.
  assert.equal(reviewStripDecision(summary({ pending: 0, accepted: 0 })), null)
  assert.equal(reviewStripDecision(summary({ applied: 2, rejected: 1 })), null)
  assert.equal(reviewStripDecision(null), null)
  assert.equal(reviewStripDecision(undefined), null)

  // Open work with everything measured and fitting: the plain summary, no notes.
  assert.deepEqual(reviewStripDecision(summary({ pending: 3 })), {
    open: 3,
    summaryKey: "agent.review.strip.summary",
    summaryParams: { count: 3 },
    notes: [],
    viewKey: "agent.review.strip.view",
  })
  assert.equal(reviewStripDecision(summary({ accepted: 2 })).open, 2, "accepted rows are open work too")

  // Overflowing rows are stated; unmeasurable rows are admitted as not checked; both can co-occur.
  assert.deepEqual(reviewStripDecision(summary({ pending: 3 }), { overflowing: 1 }).notes, [
    { state: "overflow", key: "agent.review.strip.overflowCount", params: { count: 1 } },
  ])
  assert.deepEqual(reviewStripDecision(summary({ pending: 3 }), { unknown: 2 }).notes, [
    { state: "unknown", key: "agent.review.overflow.unknown", params: {} },
  ])
  assert.deepEqual(
    reviewStripDecision(summary({ pending: 3 }), { overflowing: 1, unknown: 1 }).notes.map((note) => note.state),
    ["overflow", "unknown"],
  )
})
