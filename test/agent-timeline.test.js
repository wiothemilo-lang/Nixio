import assert from "node:assert/strict"
import test from "node:test"
import {
  affectedCount,
  createTimeline,
  extractToolTarget,
  finishTimeline,
  groupTimelineTools,
  normalizeTodos,
  reduceTimeline,
  resultStatus,
  summarizeTimeline,
  toolLabelKey,
  toolWarnings,
} from "../src/agent-timeline.js"
import {
  TOOL_ABORTED_BEFORE_DISPATCH,
  TOOL_APPROVAL_REJECTED,
  TOOL_SKIPPED_BUDGET,
  TOOL_TIMED_OUT,
} from "../src/agent-pipeline.js"

const fold = (events, start = createTimeline()) => events.reduce((timeline, event, index) => reduceTimeline(timeline, event, index * 10), start)

test("tool rows exist only for real start/end events and carry the outcome", () => {
  const timeline = fold([
    { type: "step", step: 1, maxSteps: 10 },
    { type: "tool_start", id: "c1", name: "list_boxes", args: { pageIndex: 2 } },
    { type: "tool_end", id: "c1", name: "list_boxes", ok: true, summary: "Trang 2: 3 khung", durationMs: 12, data: { boxes: [{}, {}, {}] } },
    { type: "tool_start", id: "c2", name: "update_box", args: { boxId: "b1" } },
    { type: "tool_end", id: "c2", name: "update_box", ok: false, error: "Không tìm thấy khung", durationMs: 4 },
  ])
  assert.equal(timeline.step, 1)
  assert.equal(timeline.maxSteps, 10)
  assert.equal(timeline.tools.length, 2)
  assert.deepEqual(
    timeline.tools.map(({ id, status, affected, durationMs }) => ({ id, status, affected, durationMs })),
    [
      { id: "c1", status: "ok", affected: 3, durationMs: 12 },
      { id: "c2", status: "error", affected: null, durationMs: 4 },
    ],
  )
  assert.equal(timeline.tools[1].error, "Không tìm thấy khung")
  assert.deepEqual(summarizeTimeline(timeline), { tools: 2, ok: 1, errors: 1, running: 0, warnings: 0, todosDone: 0, todosTotal: 0 })
})

test("a duplicate start for a pre-dispatch failure does not add a second row", () => {
  const timeline = fold([
    { type: "tool_start", id: "c1", name: "update_box" },
    { type: "tool_start", id: "c1", name: "update_box" },
    { type: "tool_end", id: "c1", name: "update_box", ok: false, error: "Missing required argument" },
  ])
  assert.equal(timeline.tools.length, 1)
  assert.equal(timeline.tools[0].status, "error")
})

test("an end without a start still lands as a row", () => {
  const timeline = fold([{ type: "tool_end", id: "x", name: "fetch_url", ok: true, durationMs: 3 }])
  assert.equal(timeline.tools[0].status, "ok")
})

test("todos, notices, usage and budget come straight from their events", () => {
  const timeline = fold([
    { type: "todos", todos: [{ content: "Đọc trang", status: "completed" }, { content: "Sửa", status: "in_progress" }, { content: "bad", status: "weird" }] },
    { type: "retry", attempt: 1, maxRetries: 2, delayMs: 800 },
    { type: "guard", toolName: "list_boxes", count: 3, level: "warn" },
    { type: "compacted", reason: "overflow", foldedMessages: 4 },
    { type: "pruned", charsSaved: 1200 },
    { type: "usage", budget: { percent: 40 } },
    { type: "delta", text: "ignored" },
    { type: "budget", message: "Vượt hạn mức" },
  ])
  assert.deepEqual(timeline.todos, [{ content: "Đọc trang", status: "completed" }, { content: "Sửa", status: "in_progress" }])
  assert.deepEqual(timeline.notices.map((notice) => notice.kind), ["retry", "guard", "compacted", "pruned", "budget"])
  assert.deepEqual(timeline.usage, { percent: 40 })
  assert.equal(timeline.status, "budget")
  const summary = summarizeTimeline(timeline)
  assert.equal(summary.todosDone, 1)
  assert.equal(summary.todosTotal, 2)
  assert.equal(summary.warnings, 2, "guard and budget notices count as warnings")
})

test("staged writes report their change count and refused repeats", () => {
  const event = { ok: true, approvalRequired: true, data: { staged: true, blocked: 1, changes: [{}, {}] } }
  assert.equal(affectedCount(event), 2)
  assert.deepEqual(toolWarnings(event), [{ code: "approval" }, { code: "blocked", count: 1 }])
  assert.deepEqual(toolWarnings({ data: { staged: true, changes: [] } }), [{ code: "noChange" }])
  assert.equal(affectedCount({ data: { replacedItems: 5 } }), 5)
  assert.equal(affectedCount({ data: "text" }), null)
})

test("finishing marks still-running calls as interrupted", () => {
  const running = fold([{ type: "tool_start", id: "c1", name: "web_search" }])
  const stopped = finishTimeline(running, { status: "cancelled", elapsedMs: 900 })
  assert.equal(stopped.status, "cancelled")
  assert.equal(stopped.elapsedMs, 900)
  assert.equal(stopped.tools[0].status, "interrupted")
  assert.equal(finishTimeline(running, { status: "running" }).status, "completed", "a finished turn is never left running")
})

test("harness results map onto timeline statuses", () => {
  assert.equal(resultStatus({ status: "completed" }), "completed")
  assert.equal(resultStatus({ stalled: true, status: "stalled" }), "stalled")
  assert.equal(resultStatus({ status: "capped" }), "capped")
  assert.equal(resultStatus({ budgetBlocked: true }), "budget")
  assert.equal(resultStatus(null, { cancelled: true }), "cancelled")
  assert.equal(resultStatus(null, { failed: true }), "failed")
  assert.deepEqual(normalizeTodos(null), [])
  assert.equal(toolLabelKey("update_box"), "agent.tool.update_box")
})

test("timeline distinguishes denied, cancelled, timed_out and skipped statuses, extracts targets and groups read clusters", () => {
  const timeline = fold([
    { type: "tool_start", id: "r1", name: "list_boxes", category: "read", args: { pageIndex: 1 } },
    { type: "tool_end", id: "r1", name: "list_boxes", category: "read", ok: true, summary: "ok", durationMs: 2, data: { pageIndex: 1 } },
    { type: "tool_start", id: "r2", name: "inspect_fonts", category: "read", args: { pageIndex: 1 } },
    { type: "tool_end", id: "r2", name: "inspect_fonts", category: "read", ok: true, summary: "ok", durationMs: 3, data: { pageIndex: 1 } },
    { type: "tool_start", id: "r3", name: "detect_layout_collisions", category: "read", args: { pageIndex: 2 } },
    { type: "tool_end", id: "r3", name: "detect_layout_collisions", category: "read", ok: true, summary: "ok", durationMs: 4, data: { pageIndex: 2 } },
    { type: "tool_start", id: "w1", name: "delete_box", category: "write", args: { pageIndex: 2, boxId: "b5" } },
    { type: "tool_end", id: "w1", name: "delete_box", category: "write", ok: false, code: TOOL_APPROVAL_REJECTED, error: "Từ chối", durationMs: 5 },
    { type: "tool_start", id: "w2", name: "web_search", category: "web", args: { query: "x" } },
    { type: "tool_end", id: "w2", name: "web_search", category: "web", ok: false, code: TOOL_TIMED_OUT, error: "Hết giờ", durationMs: 18000 },
    { type: "tool_start", id: "w3", name: "list_boxes", category: "read", args: {} },
    { type: "tool_end", id: "w3", name: "list_boxes", category: "read", ok: false, code: TOOL_SKIPPED_BUDGET, error: "Bỏ qua", durationMs: 0 },
    { type: "tool_start", id: "w4", name: "list_boxes", category: "read", args: {} },
    { type: "tool_end", id: "w4", name: "list_boxes", category: "read", ok: false, code: TOOL_ABORTED_BEFORE_DISPATCH, error: "Hủy", durationMs: 0 },
  ])
  assert.deepEqual(
    timeline.tools.slice(3).map((t) => t.status),
    ["denied", "timed_out", "skipped", "cancelled"],
  )
  assert.deepEqual(extractToolTarget(timeline.tools[3]), { pageIndex: 2, pageId: null, boxId: "b5" })
  const grouped = groupTimelineTools(timeline.tools)
  assert.equal(grouped[0].kind, "group")
  assert.equal(grouped[0].tools.length, 3)
  assert.equal(grouped[1].kind, "tool")
  assert.equal(grouped[1].tool.status, "denied", "denied rows are never collapsed into a read group")
})
