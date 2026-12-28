import assert from "node:assert/strict"
import test from "node:test"
import { planProgressLine } from "../src/agent-transcript.js"

// Pins for the pure progress-line decision (swarm P2-3 dock slice 3). The plan feeds the
// status-row progress line during a run: headline segment counts plus the expanded-body grouping.
// The grouping itself is groupTimelineTools from agent-timeline.js, so these pins assert the
// progress line agrees with the transcript timeline about what folds into a read cluster.
// No percentage is ever produced: the harness emits no percent-complete signal.

function tool(overrides = {}) {
  return {
    id: "t1",
    name: "read_frame",
    category: "read",
    status: "ok",
    args: {},
    durationMs: 12,
    summary: "",
    error: "",
    warnings: [],
    approvalRequired: false,
    ...overrides,
  }
}

const read = (id, overrides = {}) => tool({ id, ...overrides })
const write = (id, overrides = {}) => tool({ id, name: "update_box", category: "write", ...overrides })

test("planProgressLine: no tool rows yet means no line at all", () => {
  assert.equal(planProgressLine([]), null)
  assert.equal(planProgressLine(null), null)
  assert.equal(planProgressLine(undefined), null)
  assert.equal(planProgressLine("nope"), null)
  assert.equal(planProgressLine([null, undefined, 42]), null, "non-object entries are dropped")
})

test("planProgressLine: completed read-only calls without warnings or approval count as reads", () => {
  const plan = planProgressLine([read("a"), read("b"), read("c")])
  assert.equal(plan.reads, 3)
  assert.equal(plan.writes, 0)
  assert.equal(plan.errors, 0)
  assert.equal(plan.questions, 0)
  assert.equal(plan.running, null)
})

test("planProgressLine: a read with warnings, an approval, a non-ok status or a write category never folds into reads", () => {
  const plan = planProgressLine([
    read("a", { warnings: [{ code: "blocked", count: 1 }] }),
    read("b", { approvalRequired: true }),
    read("c", { status: "error" }),
    read("d", { category: "write" }),
    read("e"),
  ])
  assert.equal(plan.reads, 1, "only the clean completed read counts")
  assert.equal(plan.writes, 1, "the write-category row keeps its own segment")
  assert.equal(plan.errors, 1, "the error row keeps its own segment")
})

test("planProgressLine: writes, errors and questions are counted as their own segments", () => {
  const plan = planProgressLine([
    write("w1"),
    write("w2", { status: "running" }),
    read("e1", { status: "error" }),
    read("e2", { status: "denied" }),
    read("e3", { status: "timed_out" }),
    tool({ id: "q1", name: "ask_user", category: "interaction", status: "ok" }),
  ])
  assert.equal(plan.writes, 2, "write category counts regardless of status")
  assert.equal(plan.errors, 3, "error, denied and timed_out all count as errors")
  assert.equal(plan.questions, 1, "ask_user calls count as questions")
  assert.equal(plan.reads, 0, "the ask_user row is an interaction, never an eligible read")
})

test("planProgressLine: the headline names the most recent running or pending tool", () => {
  const plan = planProgressLine([
    read("a", { status: "running" }),
    read("b", { status: "ok" }),
    read("c", { status: "pending" }),
  ])
  assert.deepEqual(plan.running, { id: "c", name: "read_frame" }, "the last running row wins under parallelism")
  assert.equal(planProgressLine([read("a")]).running, null)
})

test("planProgressLine: consecutive eligible reads cluster like the transcript timeline does", () => {
  const plan = planProgressLine([read("a"), read("b"), read("c"), write("w"), read("d")])
  const kinds = plan.items.map((item) => item.kind)
  assert.deepEqual(kinds, ["group", "tool", "tool"], "3+ consecutive reads cluster; the write and the single read stay individual")
  assert.deepEqual(plan.items[0].tools.map((t) => t.id), ["a", "b", "c"])
  assert.equal(plan.items[1].tool.id, "w")
  assert.equal(plan.items[2].tool.id, "d")
})

test("planProgressLine: a write or an error breaks a read run instead of folding into it", () => {
  const plan = planProgressLine([read("a"), read("b"), write("w"), read("c"), read("d"), read("e")])
  assert.deepEqual(plan.items.map((item) => item.kind), ["tool", "tool", "tool", "group"])
  assert.deepEqual(plan.items[3].tools.map((t) => t.id), ["c", "d", "e"])
  assert.equal(plan.reads, 5, "the headline still totals every eligible read")
})

test("planProgressLine: runs of one or two eligible reads stay individual rows, exactly like groupTimelineTools", () => {
  const plan = planProgressLine([read("a"), read("b")])
  assert.deepEqual(plan.items.map((item) => item.kind), ["tool", "tool"])
  assert.equal(plan.reads, 2)
})

test("planProgressLine: the model carries no fabricated percentage", () => {
  const plan = planProgressLine([read("a"), write("w", { status: "running" })])
  assert.deepEqual(Object.keys(plan).sort(), ["errors", "items", "questions", "reads", "running", "writes"])
  assert.equal("percent" in plan, false)
  assert.equal("progress" in plan, false)
})
