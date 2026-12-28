import assert from "node:assert/strict"
import test from "node:test"
import {
  EXECUTION_BUDGET_PRESETS,
  HARD_MAX_STEPS,
  HARD_MAX_TOOL_CALLS,
  resolveExecutionBudget,
} from "../src/agent-harness.js"

test("hard execution budget caps stay at 24 steps and 100 tool calls", () => {
  assert.equal(HARD_MAX_STEPS, 24)
  assert.equal(HARD_MAX_TOOL_CALLS, 100)
})

test("each declared budget preset resolves to its declared step and tool call limits", () => {
  assert.deepEqual(Object.keys(EXECUTION_BUDGET_PRESETS), ["compact", "balanced", "thorough"])
  for (const [name, preset] of Object.entries(EXECUTION_BUDGET_PRESETS)) {
    assert.deepEqual(resolveExecutionBudget({ preset: name }), {
      preset: preset.id,
      maxSteps: preset.maxSteps,
      maxToolCalls: preset.maxToolCalls,
    })
  }
  assert.deepEqual(resolveExecutionBudget({ preset: "compact" }), { preset: "compact", maxSteps: 6, maxToolCalls: 20 })
  assert.deepEqual(resolveExecutionBudget({ preset: "balanced" }), { preset: "balanced", maxSteps: 10, maxToolCalls: 40 })
  assert.deepEqual(resolveExecutionBudget({ preset: "thorough" }), { preset: "thorough", maxSteps: 18, maxToolCalls: 80 })
})

test("explicit overrides above hard caps are clamped down to the hard caps", () => {
  assert.deepEqual(resolveExecutionBudget({ maxSteps: 999, maxToolCalls: 999 }), {
    preset: "balanced",
    maxSteps: 24,
    maxToolCalls: 100,
  })
  assert.deepEqual(resolveExecutionBudget({ preset: "compact", maxSteps: 25, maxToolCalls: 101 }), {
    preset: "compact",
    maxSteps: 24,
    maxToolCalls: 100,
  })
})

test("explicit overrides below the floor of one are clamped up to one", () => {
  assert.deepEqual(resolveExecutionBudget({ maxSteps: 0, maxToolCalls: 0 }), {
    preset: "balanced",
    maxSteps: 1,
    maxToolCalls: 1,
  })
  assert.deepEqual(resolveExecutionBudget({ maxSteps: -5, maxToolCalls: -10 }), {
    preset: "balanced",
    maxSteps: 1,
    maxToolCalls: 1,
  })
})

test("calling resolveExecutionBudget without options or with an unknown preset falls back to balanced", () => {
  const expected = { preset: "balanced", maxSteps: 10, maxToolCalls: 40 }
  assert.deepEqual(resolveExecutionBudget(), expected)
  assert.deepEqual(resolveExecutionBudget({}), expected)
  assert.deepEqual(resolveExecutionBudget({ preset: "nonexistent" }), expected)
})
