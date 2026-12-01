import assert from "node:assert/strict"
import test from "node:test"
import {
  affectedCount,
  createTimeline,
  finishTimeline,
  normalizeTodos,
  reduceTimeline,
  resultStatus,
  summarizeTimeline,
  toolLabelKey,
  toolWarnings,
} from "../src/agent-timeline.js"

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
